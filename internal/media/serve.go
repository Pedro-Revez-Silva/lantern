package media

import (
	"os"
	"strconv"
	"strings"
	"syscall"
)

type Target interface {
	open(options Options, db DB) (*os.File, error)
}

type LibraryFile string

func OpenForServing(options Options, db DB, target Target) (*os.File, error) {
	return target.open(options, db)
}

func (target LibraryFile) open(options Options, db DB) (*os.File, error) {
	path := string(target)
	gone := &Refusal{404, MessageGone}
	check := NewResolver(options, db)
	actual, err := check.mediaPath(path)
	if err != nil {
		return nil, err
	}
	decided, err := check.fs.identity(actual)
	if err != nil {
		return nil, gone
	}
	file, err := os.OpenFile(actual, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, gone
	}
	refuse := func(refusal error) (*os.File, error) {
		file.Close()
		return nil, refusal
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil {
		return refuse(gone)
	}
	opened := identityFrom(info)
	if !opened.regular || opened.device != decided.device || opened.inode != decided.inode {
		return refuse(gone)
	}
	descriptor, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(int(file.Fd())))
	if err != nil || descriptor != actual {
		return refuse(gone)
	}
	for _, root := range check.deniedRoots() {
		if inside(root, descriptor) {
			return refuse(&Refusal{403, MessageOutside})
		}
	}
	for _, root := range check.readableRoots() {
		if inside(root, descriptor) {
			return file, nil
		}
	}
	return refuse(&Refusal{403, MessageOutside})
}

type DerivedFile struct {
	Directory int
	Name      string
}

func (target DerivedFile) open(Options, DB) (*os.File, error) {
	if target.Name == "" || target.Name == "." || target.Name == ".." || strings.ContainsRune(target.Name, '/') {
		return nil, &Refusal{404, MessageGone}
	}
	fd, err := syscall.Openat(target.Directory, target.Name, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return checkedDerivedFile(os.NewFile(uintptr(fd), target.Name), nil)
}

type derivedDescriptor struct{ file *os.File }

func DerivedDescriptor(file *os.File) Target {
	return derivedDescriptor{file}
}

func (target derivedDescriptor) open(Options, DB) (*os.File, error) {
	var original syscall.Stat_t
	fd := int(target.file.Fd())
	if err := syscall.Fstat(fd, &original); err != nil {
		return nil, err
	}
	file, err := os.OpenFile("/proc/self/fd/"+strconv.Itoa(fd), syscall.O_NONBLOCK|os.O_RDONLY, 0)
	if err != nil {
		return nil, err
	}
	return checkedDerivedFile(file, &original)
}

func checkedDerivedFile(file *os.File, original *syscall.Stat_t) (*os.File, error) {
	var opened syscall.Stat_t
	err := syscall.Fstat(int(file.Fd()), &opened)
	if err != nil || opened.Mode&syscall.S_IFMT != syscall.S_IFREG ||
		original != nil && (original.Dev != opened.Dev || original.Ino != opened.Ino) {
		file.Close()
		return nil, &Refusal{404, MessageGone}
	}
	return file, nil
}
