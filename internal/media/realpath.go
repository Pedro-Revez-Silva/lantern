package media

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

var (
	errInvalidPath = errors.New("media: path contains a NUL byte")
	errRelative    = errors.New("media: Node resolves relative paths against its own working directory")
)

func resolve(base, target string) string {
	if strings.HasPrefix(target, "/") {
		return filepath.Clean(target)
	}
	if target == "" {
		return filepath.Clean(base)
	}
	return filepath.Clean(base + "/" + target)
}

func Realpath(path string) (string, error) {
	if strings.ContainsRune(path, 0) {
		return "", errInvalidPath
	}
	if !strings.HasPrefix(path, "/") {
		return "", errRelative
	}
	p := filepath.Clean(path)
	links := map[[2]uint64]string{}
	current, pos := "/", 1
	for pos < len(p) {
		previous := current
		var base string
		if next := strings.IndexByte(p[pos:], '/'); next < 0 {
			base = previous + p[pos:]
			current = base
			pos = len(p)
		} else {
			base = previous + p[pos:pos+next]
			current = base + "/"
			pos += next + 1
		}
		var info syscall.Stat_t
		if err := syscall.Lstat(base, &info); err != nil {
			return "", err
		}
		if info.Mode&syscall.S_IFMT != syscall.S_IFLNK {
			continue
		}
		id := [2]uint64{uint64(info.Dev), info.Ino}
		target, seen := links[id]
		if !seen {
			var followed syscall.Stat_t
			if err := syscall.Stat(base, &followed); err != nil {
				return "", err
			}
			read, err := os.Readlink(base)
			if err != nil {
				return "", err
			}
			target = read
			links[id] = target
		}
		p = resolve(resolve(previous, target), p[pos:])
		current, pos = "/", 1
	}
	return p, nil
}

func inside(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, "../") && !strings.HasPrefix(rel, "/")
}

func strictlyInside(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, "../") && !strings.HasPrefix(rel, "/")
}
