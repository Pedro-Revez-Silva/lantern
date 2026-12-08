package media

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/unix"

	"lantern/internal/jsjson"
)

const MessageArchiveFull = "Recording storage is full. Existing recordings are preserved."

var (
	stagingName = regexp.MustCompile(`^[a-f0-9]{32}\.part$`)
	journalName = regexp.MustCompile(`^[a-f0-9]{32}\.jsonl$`)
	lifecycleID = regexp.MustCompile(`^[a-f0-9]{32}$`)
	heldName    = regexp.MustCompile(`^\.hold-[a-z0-9]{1,80}$`)
)

type ArchiveWriter struct {
	mu       sync.Mutex
	usage    int64
	revision archiveRevision
	cached   bool
}

func ArchiveHash(data []byte) string {
	digest := sha256.New()
	encoder := base64.NewEncoder(base64.StdEncoding, digest)
	_, _ = encoder.Write(data)
	_ = encoder.Close()
	return hex.EncodeToString(digest.Sum(nil))
}

func (a *ArchiveWriter) Initialize(options Options, identity string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	root, err := archiveRoot(options)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return err
	}
	dir, err := openArchiveDirectory(root)
	if err != nil {
		return err
	}
	defer dir.close()
	actual, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(dir.fd))
	if err != nil {
		return err
	}
	if err := archiveSeparate(options, actual); err != nil {
		return err
	}
	names, err := dir.names()
	if err != nil {
		return err
	}
	if !names[".owner"] {
		if len(names) != 0 {
			return &Refusal{503, MessageArchiveNotEmpty}
		}
		marker, err := archiveMarker(identity)
		if err != nil {
			return err
		}
		if err := dir.writeExclusive(".owner", []byte(marker)); err != nil {
			return err
		}
	}
	if err := dir.verifyLayout(options, identity, true); err != nil {
		return err
	}
	for _, name := range []string{"assets", "staging"} {
		err := unix.Mkdirat(dir.fd, name, 0o700)
		if err != nil && !errors.Is(err, unix.EEXIST) {
			return err
		}
	}
	if err := dir.verify(options, identity); err != nil {
		return err
	}
	return unix.Fsync(dir.fd)
}

func openArchiveDirectory(root string) (archiveDirectory, error) {
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	return archiveDirectory{fd}, err
}

func archiveMarker(identity string) (string, error) {
	quoted, err := jsjson.Marshal(identity)
	if err != nil {
		return "", err
	}
	return `{"format":"lantern-recordings-v1","id":` + string(quoted) + "}\n", nil
}

func (d archiveDirectory) writeExclusive(name string, data []byte) error {
	fd, err := unix.Openat(d.fd, name, unix.O_WRONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW|unix.O_CREAT|unix.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	if _, err := file.Write(data); err != nil {
		return err
	}
	return file.Sync()
}

func (d archiveDirectory) child(name string) (archiveDirectory, error) {
	fd, err := d.open(name, unix.O_RDONLY|unix.O_DIRECTORY)
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return archiveDirectory{}, &Refusal{503, MessageArchiveSymlinks}
	}
	return archiveDirectory{fd}, err
}

func (a *ArchiveWriter) Usage(options Options, identity string) (int64, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	root, err := archiveRoot(options)
	if err != nil {
		return 0, err
	}
	dir, err := openArchiveDirectory(root)
	if err != nil {
		return 0, err
	}
	defer dir.close()
	if err := dir.verify(options, identity); err != nil {
		return 0, err
	}
	assets, err := dir.child("assets")
	if err != nil {
		return 0, err
	}
	defer assets.close()
	staging, err := dir.child("staging")
	if err != nil {
		return 0, err
	}
	defer staging.close()
	return archiveUsage(dir, assets, staging)
}

func (a *ArchiveWriter) Publish(options Options, identity string, maximum float64, hash string, data []byte, check func() error) error {
	if len(data) > ArchiveAssetLimit {
		return &Refusal{502, "A recording fragment exceeds 24 MB."}
	}
	if !ValidAsset(hash) || ArchiveHash(data) != hash {
		return &Refusal{503, MessageAssetInvalid}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if err := check(); err != nil {
		return err
	}
	root, err := archiveRoot(options)
	if err != nil {
		return err
	}
	dir, err := openArchiveDirectory(root)
	if err != nil {
		return err
	}
	defer dir.close()
	if err := dir.verify(options, identity); err != nil {
		return err
	}
	assets, err := dir.child("assets")
	if err != nil {
		return err
	}
	defer assets.close()
	name := hash + ".bin"
	if err := assets.verifyAsset(name, data); !missing(err) {
		return err
	}
	staging, err := dir.child("staging")
	if err != nil {
		return err
	}
	defer staging.close()
	reservation := int64((len(data) + 4095) / 4096 * 4096)
	exceedsQuota := func(used int64) bool { return float64(used+reservation) > maximum }
	used, err := a.storageUsage(dir, assets, staging, exceedsQuota)
	if err != nil {
		return err
	}
	var free unix.Statfs_t
	if err := unix.Fstatfs(dir.fd, &free); err != nil {
		return err
	}
	if exceedsQuota(used) || float64(free.Bavail)*float64(free.Bsize) < float64(len(data)+64*1048576) {
		return &Refusal{507, MessageArchiveFull}
	}
	var nonce [16]byte
	_, _ = rand.Read(nonce[:])
	temp := hex.EncodeToString(nonce[:]) + ".part"
	a.cached = false
	if err := staging.writeExclusive(temp, data); err != nil {
		return err
	}
	if err := check(); err != nil {
		if removeErr := unix.Unlinkat(staging.fd, temp, 0); removeErr != nil && !missing(removeErr) {
			return errors.Join(err, removeErr)
		}
		if syncErr := unix.Fsync(staging.fd); syncErr != nil {
			return errors.Join(err, syncErr)
		}
		return err
	}
	err = unix.Linkat(staging.fd, temp, assets.fd, name, 0)
	if errors.Is(err, unix.EEXIST) {
		err = assets.verifyAsset(name, data)
	}
	if err != nil {
		return err
	}
	if err := unix.Fsync(assets.fd); err != nil {
		return err
	}
	if err := unix.Unlinkat(staging.fd, temp, 0); err != nil {
		return err
	}
	if err := unix.Fsync(staging.fd); err != nil {
		return err
	}
	info, err := assets.entry(name)
	if err != nil {
		return err
	}
	a.rememberUsage(dir, assets, staging, used+info.Blocks*512)
	return check()
}

func (d archiveDirectory) verifyAsset(name string, expected []byte) error {
	fd, err := d.open(name, unix.O_RDONLY|unix.O_NONBLOCK)
	if errors.Is(err, unix.ELOOP) {
		return &Refusal{503, MessageAssetInvalid}
	}
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Size() > ArchiveAssetLimit {
		return &Refusal{503, MessageAssetInvalid}
	}
	data, err := io.ReadAll(io.LimitReader(file, ArchiveAssetLimit+1))
	if err != nil {
		return err
	}
	if !bytes.Equal(expected, data) {
		return &Refusal{503, "A recording asset has conflicting contents."}
	}
	return nil
}

type archiveBlocks map[[2]uint64]int64

func (blocks archiveBlocks) count(dir archiveDirectory, path string) error {
	names, err := dir.names()
	if err != nil {
		return err
	}
	for name := range names {
		directory, valid := archiveUsageEntry(path, name)
		if !valid {
			return &Refusal{503, "Unexpected data in the recording archive."}
		}
		st, err := dir.entry(name)
		if missing(err) {
			continue
		}
		if err != nil {
			return err
		}
		if directory {
			if st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&0o077 != 0 {
				return &Refusal{503, "Unexpected data in the recording archive."}
			}
			child, err := dir.child(name)
			if missing(err) {
				continue
			}
			if err != nil {
				return err
			}
			err = blocks.count(child, path+"/"+name)
			child.close()
			if err != nil {
				return err
			}
		} else {
			if st.Mode&unix.S_IFMT != unix.S_IFREG {
				return &Refusal{503, "Recording archive entries must be regular files."}
			}
			blocks[[2]uint64{st.Dev, st.Ino}] = st.Blocks
		}
	}
	return nil
}

func archiveUsageEntry(path, name string) (directory, valid bool) {
	switch path {
	case "assets":
		return false, strings.HasSuffix(name, ".bin") && ValidAsset(strings.TrimSuffix(name, ".bin"))
	case "staging":
		return false, stagingName.MatchString(name)
	case "lifecycle":
		directory = name == "items" || name == "journal"
		return directory, directory || name == ".lantern-recording-purge-v1"
	case "lifecycle/journal":
		return false, journalName.MatchString(name)
	case "lifecycle/items":
		return true, lifecycleID.MatchString(name)
	}
	switch strings.Count(path, "/") {
	case 2:
		return true, lifecycleID.MatchString(name)
	case 3:
		directory = heldName.MatchString(name)
		return directory, directory || name == "main"
	case 4:
		return false, name == "entry"
	}
	return false, false
}

type archiveStamp struct {
	dev, ino uint64
	modified unix.Timespec
	changed  unix.Timespec
}

type archiveRevision struct {
	assets  archiveStamp
	staging archiveStamp
}

func (d archiveDirectory) stamp() (archiveStamp, error) {
	var info unix.Stat_t
	err := unix.Fstat(d.fd, &info)
	return archiveStamp{info.Dev, info.Ino, info.Mtim, info.Ctim}, err
}

func archiveUsageRevision(root, assets, staging archiveDirectory) (archiveRevision, bool) {
	if _, err := root.entry(archiveLifecycle); !missing(err) {
		return archiveRevision{}, false
	}
	first, aErr := assets.stamp()
	second, sErr := staging.stamp()
	return archiveRevision{first, second}, aErr == nil && sErr == nil
}

func (a *ArchiveWriter) storageUsage(root, assets, staging archiveDirectory, refuses func(int64) bool) (int64, error) {
	revision, valid := archiveUsageRevision(root, assets, staging)
	if valid && a.cached && revision == a.revision && !refuses(a.usage) {
		return a.usage, nil
	}
	return archiveUsage(root, assets, staging)
}

func (a *ArchiveWriter) rememberUsage(root, assets, staging archiveDirectory, used int64) {
	a.revision, a.cached = archiveUsageRevision(root, assets, staging)
	a.usage = used
}

func archiveUsage(root, assets, staging archiveDirectory) (int64, error) {
	blocks := archiveBlocks{}
	if err := blocks.count(assets, "assets"); err != nil {
		return 0, err
	}
	if err := blocks.count(staging, "staging"); err != nil {
		return 0, err
	}
	lifecycle, err := root.child(archiveLifecycle)
	if err == nil {
		defer lifecycle.close()
		if err := blocks.count(lifecycle, archiveLifecycle); err != nil {
			return 0, err
		}
	} else if !missing(err) {
		return 0, err
	}
	var total int64
	for _, count := range blocks {
		total += count * 512
	}
	return total, nil
}
