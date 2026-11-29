package mediaproc

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strconv"

	"golang.org/x/sys/unix"
)

var ErrLifetimeBusy = errors.New("subtitle request lifetime is still held")
var ErrLifetimeUnavailable = errors.New("subtitle request lifetime could not be verified")
var lifetimeNumber = regexp.MustCompile(`^[0-9]{1,24}$`)

type LifetimeIdentity struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
}

type SubtitleLifetime struct {
	file     *os.File
	path     string
	identity LifetimeIdentity
}

func OpenSubtitleLifetime(path string, expected *LifetimeIdentity) (*SubtitleLifetime, error) {
	flags := os.O_RDWR | unix.O_NOFOLLOW | unix.O_NONBLOCK
	if expected == nil {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return nil, ErrLifetimeUnavailable
		}
		flags |= os.O_CREATE
	} else if !lifetimeNumber.MatchString(expected.Device) || !lifetimeNumber.MatchString(expected.Inode) {
		return nil, ErrLifetimeUnavailable
	}
	file, err := os.OpenFile(path, flags, 0600)
	if err != nil {
		return nil, ErrLifetimeUnavailable
	}
	lock := &SubtitleLifetime{file: file, path: path}
	identity, err := lock.inspect()
	if err != nil || expected != nil && identity != *expected {
		lock.Close()
		return nil, ErrLifetimeUnavailable
	}
	lock.identity = identity
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		lock.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, ErrLifetimeBusy
		}
		return nil, ErrLifetimeUnavailable
	}
	if err := lock.Verify(); err != nil {
		lock.Close()
		return nil, err
	}
	return lock, nil
}

func (l *SubtitleLifetime) inspect() (LifetimeIdentity, error) {
	var held, named unix.Stat_t
	if unix.Fstat(int(l.file.Fd()), &held) != nil || unix.Lstat(l.path, &named) != nil ||
		held.Mode&unix.S_IFMT != unix.S_IFREG || named.Mode&unix.S_IFMT != unix.S_IFREG ||
		held.Nlink != 1 || held.Dev != named.Dev || held.Ino != named.Ino {
		return LifetimeIdentity{}, ErrLifetimeUnavailable
	}
	return LifetimeIdentity{strconv.FormatUint(held.Dev, 10), strconv.FormatUint(held.Ino, 10)}, nil
}

func (l *SubtitleLifetime) Verify() error {
	identity, err := l.inspect()
	if err != nil || identity != l.identity {
		return ErrLifetimeUnavailable
	}
	return nil
}

func (l *SubtitleLifetime) Identity() LifetimeIdentity { return l.identity }

func (l *SubtitleLifetime) Close() { _ = l.file.Close() }
