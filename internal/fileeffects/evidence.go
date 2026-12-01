package fileeffects

import (
	"errors"
	"io"
	"os"
	"strconv"

	"golang.org/x/sys/unix"
)

var ErrUnsafe = errors.New("file effects: unsafe or changed filesystem evidence")

type Identity struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
	Size   string `json:"size"`
	Mtime  string `json:"mtime"`
	Links  int    `json:"links"`
}

func IdentityOf(stat unix.Stat_t) (Identity, bool) {
	if stat.Nlink != 1 {
		return Identity{}, false
	}
	return RegularIdentity(stat)
}

func RegularIdentity(stat unix.Stat_t) (Identity, bool) {
	if stat.Mode&unix.S_IFMT != unix.S_IFREG || stat.Nlink < 1 || stat.Nlink > 65535 {
		return Identity{}, false
	}
	return Identity{
		Device: strconv.FormatUint(stat.Dev, 10),
		Inode:  strconv.FormatUint(stat.Ino, 10),
		Size:   strconv.FormatInt(stat.Size, 10),
		Mtime:  strconv.FormatInt(stat.Mtim.Nano(), 10),
		Links:  int(stat.Nlink),
	}, true
}

func Entry(dir *os.File, name string) (unix.Stat_t, error) {
	var stat unix.Stat_t
	if !component(name) {
		return stat, ErrUnsafe
	}
	err := unix.Fstatat(int(dir.Fd()), name, &stat, unix.AT_SYMLINK_NOFOLLOW)
	return stat, err
}

func Descriptor(file *os.File) (unix.Stat_t, error) {
	var stat unix.Stat_t
	err := unix.Fstat(int(file.Fd()), &stat)
	return stat, err
}

func component(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	for i := range len(name) {
		if name[i] == 0 || name[i] == '/' {
			return false
		}
	}
	return true
}

func openAt(dir *os.File, name string, flags int, mode uint32) (*os.File, error) {
	if !component(name) {
		return nil, ErrUnsafe
	}
	fd, err := unix.Openat(int(dir.Fd()), name, flags|unix.O_NOFOLLOW|unix.O_CLOEXEC, mode)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), name), nil
}

func OpenDirectory(dir *os.File, name string) (*os.File, error) {
	return openAt(dir, name, unix.O_RDONLY|unix.O_DIRECTORY, 0)
}

func OpenRead(dir *os.File, name string) (*os.File, error) {
	return openAt(dir, name, unix.O_RDONLY|unix.O_NONBLOCK, 0)
}

func CreatePrivate(dir *os.File, name string) (*os.File, error) {
	return openAt(dir, name, unix.O_WRONLY|unix.O_APPEND|unix.O_CREAT|unix.O_EXCL, 0o600)
}

func OpenAppendJournal(dir *os.File, name string) (*os.File, error) {
	return openAt(dir, name, unix.O_RDWR|unix.O_APPEND|unix.O_CREAT|unix.O_NONBLOCK, 0o600)
}

func OpenGuard(dir *os.File, name string) (*os.File, error) {
	return openAt(dir, name, unix.O_RDWR|unix.O_CREAT|unix.O_NONBLOCK, 0o600)
}

func ReadStable(dir *os.File, name string, max int64, private bool) ([]byte, error) {
	file, err := OpenRead(dir, name)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	before, err := Descriptor(file)
	if err != nil || !regular(before, private) || before.Size > max {
		return nil, ErrUnsafe
	}
	data, err := io.ReadAll(io.LimitReader(file, before.Size+1))
	if err != nil {
		return nil, err
	}
	after, err := Descriptor(file)
	if err != nil {
		return nil, err
	}
	named, err := Entry(dir, name)
	if err != nil || int64(len(data)) != before.Size || !sameEvidence(before, after, private) || !sameEvidence(before, named, private) {
		return nil, ErrUnsafe
	}
	return data, nil
}

func regular(stat unix.Stat_t, private bool) bool {
	return stat.Mode&unix.S_IFMT == unix.S_IFREG && stat.Nlink == 1 && (!private || stat.Mode&0o077 == 0)
}

func sameEvidence(before, after unix.Stat_t, private bool) bool {
	return regular(after, private) && before.Dev == after.Dev && before.Ino == after.Ino &&
		before.Size == after.Size && before.Mtim == after.Mtim && before.Ctim == after.Ctim
}
