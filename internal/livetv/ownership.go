package livetv

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"

	"lantern/internal/dbowner"
)

var (
	errTunerLock    = errors.New("live TV tuner ownership could not be verified")
	errDatabasePath = errors.New("TV ownership conflict: the physical TV database path could not be verified")
)

type OwnerLock struct {
	file             *os.File
	path             string
	releaseDirectory func()
}

func ClaimOwner(database string) (*OwnerLock, error) {
	return claimLock(database, ".tv-tuners", "live TV tuner")
}

func ClaimGuideWriter(database string) (*OwnerLock, error) {
	return claimLock(database, ".tv-guide-writer", "TV guide writer")
}

func claimLock(database, suffix, resource string) (*OwnerLock, error) {
	physical, err := filepath.EvalSymlinks(database)
	if err != nil {
		return nil, errDatabasePath
	}
	var file unix.Stat_t
	if err := unix.Stat(physical, &file); err != nil || file.Mode&unix.S_IFMT != unix.S_IFREG || file.Nlink != 1 {
		return nil, errDatabasePath
	}
	conflict := "TV ownership conflict: another server holds the " + resource + " lock"
	releaseDirectory, err := dbowner.Lock(physical, suffix, false)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", conflict, err)
	}
	path := physical + suffix
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0600)
	if err != nil {
		releaseDirectory()
		return nil, errTunerLock
	}
	lock := &OwnerLock{file: os.NewFile(uintptr(fd), path), path: path, releaseDirectory: releaseDirectory}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		lock.Close()
		return nil, errors.New(conflict)
	}
	if err := lock.Check(); err != nil {
		lock.Close()
		return nil, err
	}
	return lock, nil
}

func (l *OwnerLock) Check() error {
	var held, current unix.Stat_t
	if err := unix.Fstat(int(l.file.Fd()), &held); err != nil {
		return errTunerLock
	}
	if err := unix.Lstat(l.path, &current); err != nil {
		return errTunerLock
	}
	if held.Mode&unix.S_IFMT != unix.S_IFREG || held.Mode&0077 != 0 || held.Uid != uint32(os.Geteuid()) ||
		held.Nlink != 1 || held.Size != 0 || held.Dev != current.Dev || held.Ino != current.Ino {
		return errTunerLock
	}
	return nil
}

func (l *OwnerLock) Close() {
	_ = l.file.Close()
	l.releaseDirectory()
}
