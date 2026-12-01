package librarycleanup

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
)

var (
	ErrStorageDirectory = errors.New("Recovery storage requires a private directory on the library filesystem, without symlinks.")
	ErrStorageMount     = errors.New("Recovery storage must use the same mount as the library, not separate bind mounts.")
	ErrMountIdentity    = errors.New("Recovery mount identity is unavailable.")
	ErrStorageOverlap   = errors.New("Recovery storage must be separate from all library, downloader, archive and cache roots.")
	ErrStorageHelper    = errors.New("The trusted file-move helper is unavailable.")
	ErrStorageMissing   = errors.New("Recovery storage is unavailable. Existing media and evidence are preserved.")
	mountLine           = regexp.MustCompile(`(?m)^mnt_id:[ \t]*([0-9]+)$`)
)

type RootIdentity struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
}

type Configuration struct {
	LibraryID      string
	Root           string
	SourceRoot     string
	Helper         string
	Source         RootIdentity
	Destination    RootIdentity
	ProtectedRoots []string
	Identity       string
}

func rootIdentity(stat unix.Stat_t) RootIdentity {
	return RootIdentity{strconv.FormatUint(stat.Dev, 10), strconv.FormatUint(stat.Ino, 10)}
}

func CheckConfiguration(library, source, root, helper string, protected []string) (Configuration, error) {
	out := Configuration{LibraryID: library, Root: root, SourceRoot: source, Helper: helper, ProtectedRoots: protected}
	a, err := openAbsolute(source)
	if err != nil {
		return out, storageError(err)
	}
	defer a.Close()
	b, err := openAbsolute(root)
	if err != nil {
		return out, storageError(err)
	}
	defer b.Close()
	sa, aErr := checkPath(source, a, false)
	sb, bErr := checkPath(root, b, true)
	if aErr != nil || bErr != nil || sa.Dev != sb.Dev {
		return out, ErrStorageDirectory
	}
	if err := sameMount(a, b); err != nil {
		return out, err
	}
	for _, entry := range protected {
		physical, err := filepath.EvalSymlinks(entry)
		if err != nil {
			physical = entry
		}
		if contains(root, physical) || contains(physical, root) {
			return out, ErrStorageOverlap
		}
	}
	if !absolute(helper) {
		return out, ErrStorageHelper
	}
	out.Source, out.Destination = rootIdentity(sa), rootIdentity(sb)
	binding, err := jsjson.Marshal(struct {
		LibraryID   string       `json:"libraryId"`
		Root        string       `json:"root"`
		SourceRoot  string       `json:"sourceRoot"`
		Source      RootIdentity `json:"source"`
		Destination RootIdentity `json:"destination"`
	}{library, root, source, out.Source, out.Destination})
	if err != nil {
		return out, err
	}
	out.Identity = fileeffects.Digest(binding)
	return out, nil
}

func storageError(err error) error {
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return ErrStorageDirectory
	}
	return ErrStorageMissing
}

func sameMount(a, b *os.File) error {
	original, err := mountID(a)
	if err != nil {
		return err
	}
	destination, err := mountID(b)
	if err != nil {
		return err
	}
	if original != destination {
		return ErrStorageMount
	}
	return nil
}

func mountID(file *os.File) (uint64, error) {
	path := "/proc/self/fdinfo/" + strconv.FormatUint(uint64(file.Fd()), 10)
	info, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return 0, ErrMountIdentity
	}
	defer info.Close()
	data, err := io.ReadAll(io.LimitReader(info, 4097))
	if err != nil || len(data) > 4096 {
		return 0, ErrMountIdentity
	}
	fields := mountLine.FindAllSubmatch(data, 2)
	if len(fields) != 1 {
		return 0, ErrMountIdentity
	}
	mount, err := strconv.ParseUint(string(fields[0][1]), 10, 64)
	if err != nil {
		return 0, ErrMountIdentity
	}
	return mount, nil
}

func inspectRelative(root *os.File, relative string) (fileeffects.Identity, error) {
	parent, name, location, err := locatedParent(root, relative)
	if err != nil {
		return fileeffects.Identity{}, err
	}
	if location == Missing {
		return fileeffects.Identity{}, os.ErrNotExist
	}
	if location != Matches {
		return fileeffects.Identity{}, fileeffects.ErrUnsafe
	}
	defer parent.Close()
	stat, err := fileeffects.Entry(parent, name)
	if err != nil {
		return fileeffects.Identity{}, err
	}
	identity, ok := fileeffects.RegularIdentity(stat)
	if !ok {
		return fileeffects.Identity{}, fileeffects.ErrUnsafe
	}
	return identity, nil
}

func Inspect(root, path string) (fileeffects.Identity, string, error) {
	relative, err := filepath.Rel(root, path)
	if err != nil || !validRelative(relative) || filepath.Join(root, relative) != path {
		return fileeffects.Identity{}, "", fileeffects.ErrUnsafe
	}
	dir, err := openAbsolute(root)
	if err != nil {
		return fileeffects.Identity{}, "", err
	}
	defer dir.Close()
	identity, err := inspectRelative(dir, relative)
	return identity, relative, err
}

func (j *Journal) OriginalParent(relative string) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.assertCurrent() != nil {
		return false
	}
	dir, _, _, err := locatedParent(j.source, relative)
	if err != nil || dir == nil {
		return false
	}
	return dir.Close() == nil
}

func (j *Journal) PrepareItem(item ItemKey, check Guard) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if !validKey(item) {
		return ErrEvidence
	}
	if err := check(); err != nil {
		return err
	}
	if err := j.assertCurrent(); err != nil {
		return err
	}
	if err := unix.Mkdirat(int(j.items.Fd()), item.OperationID, 0700); err != nil {
		return err
	}
	op, err := fileeffects.OpenDirectory(j.items, item.OperationID)
	if err != nil {
		return err
	}
	defer op.Close()
	if err := checkDirectoryEntry(j.items, op, item.OperationID); err != nil {
		return err
	}
	if err := unix.Mkdirat(int(op.Fd()), item.ItemID, 0700); err != nil {
		return err
	}
	child, err := fileeffects.OpenDirectory(op, item.ItemID)
	if err != nil {
		return err
	}
	defer child.Close()
	if err := checkDirectoryEntry(op, child, item.ItemID); err != nil {
		return err
	}
	return errors.Join(op.Sync(), j.items.Sync())
}
