package operations

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const maxAsset = 24 * 1048576

type checksum struct {
	Bytes  int64  `json:"bytes"`
	SHA256 string `json:"sha256"`
}

func physical(path string) (string, error) {
	current, err := filepath.EvalSymlinks(path)
	if err == nil || !errors.Is(err, os.ErrNotExist) {
		return current, err
	}
	parent := filepath.Dir(path)
	if parent == path {
		return "", err
	}
	dir, err := physical(parent)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, filepath.Base(path)), nil
}

func canonical(path string) (string, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	return physical(absolute)
}

func contains(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	return err == nil && filepath.IsLocal(rel)
}

func destinationPath(destination string, protected []string) (string, error) {
	target, err := canonical(destination)
	if err != nil {
		return "", err
	}
	for _, path := range protected {
		source, err := canonical(path)
		if err != nil {
			return "", err
		}
		if contains(source, target) || contains(target, source) {
			return "", errors.New("Choose a new destination separate from the source data.")
		}
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return "", err
	}
	return target, nil
}

func openRegular(directory *os.File, path string, maximum int64, description string) (*os.File, error) {
	at := unix.AT_FDCWD
	if directory != nil {
		at = int(directory.Fd())
	}
	fd, err := unix.Openat(at, path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	file := os.NewFile(uintptr(fd), path)
	stat, err := file.Stat()
	if err == nil && (!stat.Mode().IsRegular() || maximum >= 0 && stat.Size() > maximum) {
		err = errors.New(description)
	}
	if err != nil {
		file.Close()
		return nil, err
	}
	return file, nil
}

func readRegular(directory *os.File, path string, maximum int64) ([]byte, error) {
	const invalidFile = "Unexpected backup/archive file."
	file, err := openRegular(directory, path, maximum, invalidFile)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maximum+1))
	if err == nil && int64(len(data)) > maximum {
		return nil, errors.New(invalidFile)
	}
	return data, err
}

func writeNew(path string, data []byte) (err error) {
	return writeNewAt(nil, path, data)
}

func createNew(directory *os.File, name string) (*os.File, error) {
	if directory == nil {
		return os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	}
	fd, err := unix.Openat(int(directory.Fd()), name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: filepath.Join(directory.Name(), name), Err: err}
	}
	return os.NewFile(uintptr(fd), name), nil
}

func writeNewAt(directory *os.File, path string, data []byte) (err error) {
	target, err := createNew(directory, path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, target.Close()) }()
	if _, err := target.Write(data); err != nil {
		return err
	}
	return target.Sync()
}

func checksumFile(path, destination string) (sum checksum, err error) {
	return checksumFileAt(nil, path, nil, destination)
}

func checksumFileAt(directory *os.File, path string, targetDirectory *os.File, destination string) (sum checksum, err error) {
	source, err := openRegular(directory, path, -1, "Unexpected backup database file.")
	if err != nil {
		return sum, err
	}
	defer source.Close()
	hash := sha256.New()
	var writer io.Writer = hash
	var target *os.File
	if destination != "" {
		target, err = createNew(targetDirectory, destination)
		if err != nil {
			return sum, err
		}
		defer func() { err = errors.Join(err, target.Close()) }()
		writer = io.MultiWriter(hash, target)
	}
	bytes, err := io.Copy(writer, source)
	if err != nil {
		return sum, err
	}
	if target != nil {
		if err := target.Sync(); err != nil {
			return sum, err
		}
	}
	return checksum{bytes, hex.EncodeToString(hash.Sum(nil))}, nil
}

func archivePathError(err error, directory *os.File, name string) error {
	var pathErr *os.PathError
	if !errors.As(err, &pathErr) || pathErr.Path != name {
		return err
	}
	return &os.PathError{Op: pathErr.Op, Path: filepath.Join(directory.Name(), name), Err: pathErr.Err}
}
