package media

import (
	"os"
	"strconv"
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
	file, err := os.OpenFile(actual, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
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
