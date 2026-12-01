package recordingcleanup

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/unix"

	"lantern/internal/fileeffects"
)

var (
	ErrArchiveOwnership = errors.New("Recording archive ownership could not be verified.")
	ErrArchiveBusy      = errors.New("The recording archive is being backed up or maintained. Try again after it finishes.")
	ErrLayout           = errors.New("Recording removal storage has unknown ownership; it was preserved.")
	errForeignLayout    = errors.New("Recording removal storage belongs to another archive or a newer Lantern; it was preserved.")
)

const (
	archiveMarkerName = ".owner"
	purgeMarkerName   = ".lantern-recording-purge-v1"
	assetLimit        = 24 * 1048576
)

type Archive struct {
	path, id                                     string
	root, marker, assets, layout, journal, items *os.File
	exclusive                                    bool
}

func LockArchive(path, identity string, exclusive bool) (*Archive, error) {
	if path == "" || !fileeffects.ValidID(identity) {
		return nil, ErrArchiveOwnership
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, ErrArchiveOwnership
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil || real != path {
		return nil, ErrArchiveOwnership
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, ErrArchiveOwnership
	}
	a := &Archive{path: path, id: identity, root: os.NewFile(uintptr(fd), path), exclusive: exclusive}
	if err := a.lock(); err != nil {
		a.Close()
		return nil, err
	}
	return a, nil
}

func (a *Archive) lock() error {
	var err error
	a.marker, err = fileeffects.OpenRead(a.root, archiveMarkerName)
	if err != nil || a.Check() != nil {
		return ErrArchiveOwnership
	}
	mode := unix.LOCK_SH
	if a.exclusive {
		mode = unix.LOCK_EX
	}
	if err := unix.Flock(int(a.marker.Fd()), mode|unix.LOCK_NB); err != nil {
		if errors.Is(err, unix.EWOULDBLOCK) {
			return ErrArchiveBusy
		}
		return err
	}
	return a.Check()
}

func descriptorMatches(file *os.File, named unix.Stat_t) bool {
	held, err := fileeffects.Descriptor(file)
	return err == nil && held.Dev == named.Dev && held.Ino == named.Ino &&
		held.Mode&unix.S_IFMT == named.Mode&unix.S_IFMT
}

func markerMatches(data []byte, identity string) bool {
	var fields map[string]json.RawMessage
	if json.Unmarshal(data, &fields) != nil || len(fields) != 2 {
		return false
	}
	var format, id string
	return json.Unmarshal(fields["format"], &format) == nil && format == "lantern-recordings-v1" &&
		json.Unmarshal(fields["id"], &id) == nil && id == identity
}

func (a *Archive) checkOwner() error {
	var namedRoot unix.Stat_t
	if a.root == nil || a.marker == nil || unix.Lstat(a.path, &namedRoot) != nil ||
		!descriptorMatches(a.root, namedRoot) {
		return ErrArchiveOwnership
	}
	real, err := filepath.EvalSymlinks(a.path)
	if err != nil || real != a.path {
		return ErrArchiveOwnership
	}
	namedMarker, err := fileeffects.Entry(a.root, archiveMarkerName)
	if err != nil || !descriptorMatches(a.marker, namedMarker) || namedMarker.Mode&unix.S_IFMT != unix.S_IFREG ||
		namedMarker.Nlink != 1 || namedMarker.Size < 1 || namedMarker.Size > 4096 {
		return ErrArchiveOwnership
	}
	data, err := fileeffects.ReadStable(a.root, archiveMarkerName, 4096, false)
	if err != nil || !markerMatches(data, a.id) {
		return ErrArchiveOwnership
	}
	current, err := fileeffects.Entry(a.root, archiveMarkerName)
	if err != nil || current.Dev != namedMarker.Dev || current.Ino != namedMarker.Ino ||
		current.Nlink != 1 || current.Size != namedMarker.Size || current.Mtim != namedMarker.Mtim || current.Ctim != namedMarker.Ctim {
		return ErrArchiveOwnership
	}
	return nil
}

func (a *Archive) Check() error {
	if err := a.checkOwner(); err != nil {
		return err
	}
	for _, entry := range []struct {
		parent, held *os.File
		name         string
		private      bool
	}{
		{a.root, a.assets, "assets", false},
		{a.root, a.layout, "lifecycle", true},
		{a.layout, a.journal, "journal", true},
		{a.layout, a.items, "items", true},
	} {
		if entry.held == nil {
			continue
		}
		named, err := fileeffects.Entry(entry.parent, entry.name)
		if err != nil || !descriptorMatches(entry.held, named) || entry.private && named.Mode&0o077 != 0 {
			return ErrLayout
		}
	}
	if a.layout != nil {
		return a.checkLayout()
	}
	return nil
}

func (a *Archive) checkLayout() error {
	root, err := fileeffects.Descriptor(a.root)
	if err != nil {
		return err
	}
	layout, err := fileeffects.Descriptor(a.layout)
	if err != nil || root.Dev != layout.Dev {
		return ErrLayout
	}
	if err := checkLayoutNames(a.layout); err != nil {
		return err
	}
	current, err := fileeffects.ReadStable(a.layout, purgeMarkerName, 4096, true)
	if err != nil {
		return ErrLayout
	}
	if !bytes.Equal(current, a.purgeMarker()) {
		return errForeignLayout
	}
	return nil
}

func checkLayoutNames(dir *os.File) error {
	names, err := directoryNames(dir, 4)
	if err != nil {
		return err
	}
	for _, name := range names {
		switch name {
		case purgeMarkerName:
		case "items", "journal":
			stat, err := fileeffects.Entry(dir, name)
			if err != nil || stat.Mode&unix.S_IFMT != unix.S_IFDIR || stat.Mode&0o077 != 0 {
				return ErrLayout
			}
		default:
			return ErrLayout
		}
	}
	return nil
}

func (a *Archive) purgeMarker() []byte {
	return []byte(`{"format":"lantern-recording-purge-v1","archive":"` + a.id + "\"}\n")
}

func (a *Archive) CheckStorage() error {
	if err := a.Check(); err != nil {
		return err
	}
	names, err := directoryNames(a.root, 5)
	if err != nil {
		return err
	}
	for _, name := range names {
		switch name {
		case archiveMarkerName:
		case "assets", "staging", "lifecycle":
			info, err := fileeffects.Entry(a.root, name)
			if err != nil || info.Mode&unix.S_IFMT != unix.S_IFDIR || name == "lifecycle" && info.Mode&0o077 != 0 {
				return ErrLayout
			}
		default:
			return ErrLayout
		}
	}
	return nil
}

func (a *Archive) OpenAssets() error {
	if err := a.Check(); err != nil {
		return err
	}
	if a.assets == nil {
		var err error
		a.assets, err = fileeffects.OpenDirectory(a.root, "assets")
		if err != nil {
			return err
		}
	}
	return a.Check()
}

func (a *Archive) OpenLayout(create bool) (bool, error) {
	if err := a.Check(); err != nil {
		return false, err
	}
	if create && !a.exclusive {
		return false, ErrLayout
	}

	if err := a.OpenAssets(); err != nil {
		return false, err
	}
	if a.layout == nil {
		err := a.openLifecycle(create)
		if errors.Is(err, unix.ENOENT) && !create {
			return false, nil
		}
		if err != nil {
			return false, err
		}
	}
	if err := a.checkLayout(); err != nil {
		return false, err
	}
	for _, dir := range []struct {
		name   string
		target **os.File
	}{{"journal", &a.journal}, {"items", &a.items}} {
		if *dir.target != nil {
			continue
		}
		child, err := privateDirectory(a.layout, dir.name, create)
		if errors.Is(err, unix.ENOENT) && !create {
			continue
		}
		if err != nil {
			return false, err
		}
		*dir.target = child
	}
	return true, a.Check()
}

func (a *Archive) openLifecycle(create bool) error {
	aLayout, err := privateDirectory(a.root, "lifecycle", false)
	if err == nil {
		a.layout = aLayout
		return nil
	}
	if !create || !errors.Is(err, unix.ENOENT) {
		return err
	}
	if err := unix.Mkdirat(int(a.root.Fd()), "lifecycle", 0o700); err != nil {
		return err
	}
	if err := a.root.Sync(); err != nil {
		return err
	}
	a.layout, err = privateDirectory(a.root, "lifecycle", false)
	if err != nil {
		return err
	}
	names, err := directoryNames(a.layout, 1)
	if err != nil || len(names) != 0 {
		return ErrLayout
	}
	marker, err := fileeffects.CreatePrivate(a.layout, purgeMarkerName)
	if err != nil {
		return err
	}
	_, err = marker.Write(a.purgeMarker())
	if err == nil {
		err = marker.Sync()
	}
	if err = errors.Join(err, marker.Close()); err != nil {
		return err
	}
	return a.layout.Sync()
}

func privateDirectory(parent *os.File, name string, create bool) (*os.File, error) {
	if create {
		err := unix.Mkdirat(int(parent.Fd()), name, 0o700)
		if err != nil && !errors.Is(err, unix.EEXIST) {
			return nil, err
		}
		if err == nil {
			if err := parent.Sync(); err != nil {
				return nil, err
			}
		}
	}
	dir, err := fileeffects.OpenDirectory(parent, name)
	if err != nil {
		return nil, err
	}
	stat, err := fileeffects.Descriptor(dir)
	if err != nil || stat.Mode&0o077 != 0 {
		dir.Close()
		return nil, ErrLayout
	}
	return dir, nil
}

func directoryNames(dir *os.File, count int) ([]string, error) {
	fd, err := unix.Openat(int(dir.Fd()), ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	copy := os.NewFile(uintptr(fd), dir.Name())
	defer copy.Close()
	names, err := copy.Readdirnames(count)
	if errors.Is(err, io.EOF) {
		err = nil
	}
	return names, err
}

func (a *Archive) Journals() ([]string, error) {
	if err := a.Check(); err != nil {
		return nil, err
	}
	if a.journal == nil {
		return []string{}, nil
	}
	names, err := directoryNames(a.journal, -1)
	if err != nil {
		return nil, err
	}
	for i, name := range names {
		id, found := strings.CutSuffix(name, ".jsonl")
		if !found || !fileeffects.ValidID(id) {
			return nil, ErrLayout
		}
		names[i] = id
	}
	slices.Sort(names)
	return names, nil
}

func (a *Archive) JournalFormat(operation string) (JournalFormat, error) {
	if err := a.Check(); err != nil {
		return "", err
	}
	if a.journal == nil || !fileeffects.ValidID(operation) {
		return "", ErrLayout
	}
	format, err := a.readJournalFormat(operation + ".jsonl")
	if _, supported := format.bounds(); err == nil && !supported {
		return "", errJournal
	}
	return format, err
}

func (a *Archive) PrepareItem(item JournalItem) error {
	dir, err := a.openItem(item, true)
	if err != nil {
		return err
	}
	return dir.Close()
}

func (a *Archive) ReadJournal(operation string, format JournalFormat) (*JournalState, error) {
	if err := a.Check(); err != nil {
		return nil, err
	}
	if a.journal == nil {
		return nil, os.ErrNotExist
	}
	return ReadJournal(a.journal, a.id, operation, format)
}

func (a *Archive) CreateJournal(operation string, format JournalFormat, begin any, at int64) (*Journal, error) {
	if err := a.Check(); err != nil {
		return nil, err
	}
	if a.journal == nil || !a.exclusive {
		return nil, ErrLayout
	}
	return CreateJournal(a.journal, a.id, operation, format, begin, at)
}

func (a *Archive) openItem(item JournalItem, create bool) (*os.File, error) {
	if err := a.Check(); err != nil {
		return nil, err
	}
	if !item.valid() || create && !a.exclusive {
		return nil, ErrLayout
	}
	if a.items == nil {
		return nil, os.ErrNotExist
	}
	owner, err := privateDirectory(a.items, item.Owner, create)
	if err != nil {
		return nil, err
	}
	defer owner.Close()
	return privateDirectory(owner, item.Item, create)
}

func (a *Archive) Close() {
	for _, target := range []**os.File{&a.items, &a.journal, &a.layout, &a.assets, &a.marker, &a.root} {
		if *target != nil {
			_ = (*target).Close()
			*target = nil
		}
	}
}
