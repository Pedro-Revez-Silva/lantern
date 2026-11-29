package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
)

func lockMetadataMode(path string, owns bool) (func(), error) {
	if runtime.GOOS != "linux" || path == ":memory:" {
		if owns {
			return nil, errors.New("metadata cutover needs Linux and a persistent database")
		}
		return func() {}, nil
	}
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(absolute)
	if err != nil && owns {
		return nil, fmt.Errorf("metadata cutover needs an initialized database: %w", err)
	}
	role := "parked"
	if owns {
		role = "writer"
	}
	resolved := metadataDatabasePath(absolute, 40)
	addresses := []string{fmt.Sprintf("@lantern-metadata-path-v1-%x-%s", sha256.Sum256([]byte(resolved)), role)}
	if info != nil {
		stat := info.Sys().(*syscall.Stat_t)
		addresses = append(addresses, fmt.Sprintf("@lantern-metadata-v1-%d-%d-%s", stat.Dev, stat.Ino, role))
	}
	var leases []net.Listener
	release := func() {
		for _, lease := range leases {
			lease.Close()
		}
	}
	for _, address := range addresses {
		lease, err := net.Listen("unix", address)
		if err != nil {
			release()
			return nil, fmt.Errorf("metadata cutover cannot acquire its database ownership lock: %w", err)
		}
		leases = append(leases, lease)
	}
	return release, nil
}

func metadataDatabasePath(path string, links int) string {
	resolved, err := filepath.EvalSymlinks(path)
	if err == nil {
		return resolved
	}
	if !errors.Is(err, os.ErrNotExist) || links == 0 {
		return path
	}
	parent := filepath.Dir(path)
	if target, err := os.Readlink(path); err == nil {
		if !filepath.IsAbs(target) {
			target = filepath.Join(parent, target)
		}
		return metadataDatabasePath(target, links-1)
	}
	if parent == path {
		return path
	}
	return filepath.Join(metadataDatabasePath(parent, links), filepath.Base(path))
}
