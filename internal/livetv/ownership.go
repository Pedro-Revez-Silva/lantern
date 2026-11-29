package livetv

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const OwnerSetting = "LANTERN_TV_TUNER_OWNER"

var errTunerLock = errors.New("live TV tuner ownership could not be verified")

type OwnerLock struct {
	file *os.File
	path string
}

func ClaimOwner(database string) (*OwnerLock, error) {
	physical, err := filepath.EvalSymlinks(database)
	if err != nil {
		return nil, errTunerLock
	}
	path := physical + ".tv-tuners"
	fd, err := unix.Open(path, unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0600)
	if err != nil {
		return nil, errTunerLock
	}
	lock := &OwnerLock{file: os.NewFile(uintptr(fd), path), path: path}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		lock.Close()
		return nil, errors.New("another server holds the live TV tuner lock")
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
}
