package dbowner

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

func Lock(database, scope string, shared bool) (func(), error) {
	directory := filepath.Dir(database)
	fd, err := unix.Open(directory, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open ownership directory", Path: directory, Err: err}
	}
	sum := sha256.Sum256([]byte(filepath.Base(database) + "\x00" + scope))
	start := int64(binary.BigEndian.Uint64(sum[:8]) & 0x3fff_ffff_ffff_fffe)
	if err := acquire(fd, start, shared); err != nil {
		unix.Close(fd)
		return nil, &os.PathError{Op: "lock database ownership", Path: database, Err: err}
	}
	file := os.NewFile(uintptr(fd), directory)
	return func() { file.Close() }, nil
}

func acquire(fd int, start int64, shared bool) (err error) {
	deadline := time.Now().Add(3 * time.Second)
	for {
		err = unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			break
		}
		if err != unix.EWOULDBLOCK || time.Now().After(deadline) {
			return err
		}
		time.Sleep(time.Millisecond)
	}
	defer func() { err = errors.Join(err, unix.Flock(fd, unix.LOCK_UN)) }()

	length := int64(2)
	if shared {
		length = 1
	}
	check := unix.Flock_t{Type: unix.F_WRLCK, Whence: unix.SEEK_SET, Start: start, Len: length}
	if err := unix.FcntlFlock(uintptr(fd), unix.F_OFD_GETLK, &check); err != nil {
		return err
	}
	if check.Type != unix.F_UNLCK {
		return unix.EWOULDBLOCK
	}
	if shared {
		start++
	}
	hold := unix.Flock_t{Type: unix.F_RDLCK, Whence: unix.SEEK_SET, Start: start, Len: 1}
	return unix.FcntlFlock(uintptr(fd), unix.F_OFD_SETLK, &hold)
}
