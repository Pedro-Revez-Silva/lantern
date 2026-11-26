package media

import (
	"syscall"
)

type statResult struct {
	info syscall.Stat_t
	err  error
}

type textResult struct {
	text string
	err  error
}

type filesystem struct {
	lstats   map[string]statResult
	stats    map[string]statResult
	links    map[string]textResult
	reals    map[string]textResult
	readable map[string]error
	Syscalls int
}

func newFilesystem() *filesystem {
	return &filesystem{lstats: map[string]statResult{}, stats: map[string]statResult{}, links: map[string]textResult{}, reals: map[string]textResult{}, readable: map[string]error{}}
}

func (f *filesystem) lstat(path string) (syscall.Stat_t, error) {
	if known, ok := f.lstats[path]; ok {
		return known.info, known.err
	}
	f.Syscalls++
	info, err := system{}.lstat(path)
	f.lstats[path] = statResult{info, err}
	return info, err
}

func (f *filesystem) stat(path string) (syscall.Stat_t, error) {
	if known, ok := f.stats[path]; ok {
		return known.info, known.err
	}
	f.Syscalls++
	info, err := system{}.stat(path)
	f.stats[path] = statResult{info, err}
	return info, err
}

func (f *filesystem) readlink(path string) (string, error) {
	if known, ok := f.links[path]; ok {
		return known.text, known.err
	}
	f.Syscalls++
	target, err := system{}.readlink(path)
	f.links[path] = textResult{target, err}
	return target, err
}

func (f *filesystem) realpath(path string) (string, error) {
	if known, ok := f.reals[path]; ok {
		return known.text, known.err
	}
	real, err := realpath(path, f)
	f.reals[path] = textResult{real, err}
	return real, err
}

func (f *filesystem) identity(path string) (fileIdentity, error) {
	info, err := f.stat(path)
	if err != nil {
		return fileIdentity{}, err
	}
	return identityFrom(info), nil
}

func (f *filesystem) canRead(path string) error {
	if known, ok := f.readable[path]; ok {
		return known
	}
	f.Syscalls++
	err := syscall.Access(path, 4)
	f.readable[path] = err
	return err
}

func (f *filesystem) regular(path string) bool {
	info, err := f.lstat(path)
	return err == nil && info.Mode&syscall.S_IFMT == syscall.S_IFREG
}
