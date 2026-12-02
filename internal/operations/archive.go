package operations

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const archiveFormat = "lantern-recordings-v1"

var errArchiveOwnership = errors.New("Recording archive ownership could not be verified.")
var errArchiveBusy = errors.New("The recording archive is being backed up or maintained. Try again after it finishes.")

type archiveMarker struct {
	Format string  `json:"format"`
	ID     *string `json:"id"`
}

type archiveLock struct {
	path    string
	id      *string
	root    *os.File
	marker  *os.File
	assets  *os.File
	staging *os.File
}

func matchesLockedArchiveMarker(data []byte, identity *string) bool {
	var marker archiveMarker
	if json.Unmarshal(data, &marker) != nil || marker.Format != archiveFormat || !sameIdentity(marker.ID, identity) {
		return false
	}
	var fields map[string]json.RawMessage
	return json.Unmarshal(data, &fields) == nil && len(fields) == 2 && fields["id"] != nil && fields["format"] != nil
}

func checkArchiveLayout(path string, id *string) error {
	for _, name := range []string{path, filepath.Join(path, "assets"), filepath.Join(path, "staging")} {
		info, err := os.Lstat(name)
		if err != nil {
			return err
		}
		if !info.IsDir() {
			return errors.New("Recording archive directories must not be symlinks.")
		}
	}
	data, err := readRegular(nil, filepath.Join(path, ".owner"), 4096)
	if err != nil {
		return err
	}
	value, err := jsjson.ParseWithDiagnostics(jsstring.Decode(data))
	if err != nil {
		return err
	}
	if value == nil {
		return errors.New("Cannot read properties of null (reading 'format')")
	}
	marker, ok := value.(*jsjson.Object)
	if !ok {
		return errors.New("The archive does not belong to this database.")
	}
	format, _ := marker.Get("format")
	markerID, present := marker.Get("id")
	if format != archiveFormat || !present || (id == nil && markerID != nil) || (id != nil && markerID != *id) {
		return errors.New("The archive does not belong to this database.")
	}
	return nil
}

func lockArchive(path string, id *string, mode int) (*archiveLock, error) {
	if id == nil || !archiveIdentity.MatchString(*id) {
		return nil, errArchiveOwnership
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, errArchiveOwnership
	}
	lock := &archiveLock{path: path, id: id}
	if err := lock.acquire(mode); err != nil {
		lock.close()
		return nil, err
	}
	return lock, nil
}

func openDirectory(parent *os.File, name string) (*os.File, error) {
	at := unix.AT_FDCWD
	if parent != nil {
		at = int(parent.Fd())
	}
	fd, err := unix.Openat(at, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if parent != nil {
		name = filepath.Join(parent.Name(), name)
	}
	return os.NewFile(uintptr(fd), name), nil
}

func (a *archiveLock) acquire(mode int) error {
	var err error
	a.root, err = openDirectory(nil, a.path)
	if err != nil {
		return errArchiveOwnership
	}
	a.marker, err = openRegular(a.root, ".owner", 4096, errArchiveOwnership.Error())
	if err != nil || a.check() != nil {
		return errArchiveOwnership
	}
	if err := unix.Flock(int(a.marker.Fd()), mode|unix.LOCK_NB); err != nil {
		if errors.Is(err, unix.EWOULDBLOCK) {
			return errArchiveBusy
		}
		return fmt.Errorf("Recording archive locking is unavailable: %w", err)
	}
	return a.check()
}

func (a *archiveLock) openLayout() error {
	if err := checkArchiveLayout(a.path, a.id); err != nil {
		return err
	}
	var err error
	a.assets, err = openDirectory(a.root, "assets")
	if err != nil {
		return err
	}
	a.staging, err = openDirectory(a.root, "staging")
	if err != nil {
		return err
	}
	return a.check()
}

func sameFile(file *os.File, path string) bool {
	held, err := file.Stat()
	if err != nil {
		return false
	}
	current, err := os.Lstat(path)
	return err == nil && current.Mode()&os.ModeSymlink == 0 && os.SameFile(held, current)
}

func (a *archiveLock) check() error {
	if !sameFile(a.root, a.path) || !sameFile(a.marker, filepath.Join(a.path, ".owner")) {
		return errArchiveOwnership
	}
	info, err := a.marker.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > 4096 {
		return errArchiveOwnership
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Nlink != 1 {
		return errArchiveOwnership
	}
	data := make([]byte, info.Size())
	if _, err := a.marker.ReadAt(data, 0); err != nil || !matchesLockedArchiveMarker(data, a.id) {
		return errArchiveOwnership
	}
	if a.assets != nil && !sameFile(a.assets, filepath.Join(a.path, "assets")) ||
		a.staging != nil && !sameFile(a.staging, filepath.Join(a.path, "staging")) {
		return errArchiveOwnership
	}
	return nil
}

func (a *archiveLock) close() {
	for _, file := range []*os.File{a.staging, a.assets, a.marker, a.root} {
		if file != nil {
			file.Close()
		}
	}
}
