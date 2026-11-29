package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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
	role := "writer"
	if !owns {
		var nonce [16]byte
		rand.Read(nonce[:])
		role = "parked-go-" + base64.RawURLEncoding.EncodeToString(nonce[:])
	}
	resolved := metadataDatabasePath(absolute, 40)
	keys := []string{metadataPathSocket(resolved)}
	if info != nil {
		stat := info.Sys().(*syscall.Stat_t)
		keys = append(keys, fmt.Sprintf("@lantern-metadata-v1-%d-%d", stat.Dev, stat.Ino))
	}
	var leases []net.Listener
	release := func() {
		for _, lease := range leases {
			lease.Close()
		}
	}
	for _, key := range keys {
		lease, err := net.Listen("unix", key+"-"+role)
		if err != nil {
			release()
			return nil, fmt.Errorf("metadata cutover cannot acquire its database ownership lock: %w", err)
		}
		leases = append(leases, lease)
	}
	if !owns {
		if err := refuseParkedNode(keys); err != nil {
			release()
			return nil, err
		}
	}
	return release, nil
}

func metadataPathSocket(path string) string {
	hash := sha256.Sum256([]byte(path))
	return "@lantern-metadata-path-v1-" + base64.RawURLEncoding.EncodeToString(hash[:])
}

func refuseParkedNode(keys []string) error {
	sockets, err := os.ReadFile("/proc/net/unix")
	if err != nil {
		return fmt.Errorf("metadata cutover cannot check its database ownership lock: %w", err)
	}
	for _, line := range strings.Split(string(sockets), "\n") {
		fields := strings.Fields(line)
		if len(fields) != 8 {
			continue
		}
		for _, key := range keys {
			if fields[7] == key+"-parked-node" {
				return errors.New("metadata cutover cannot acquire its database ownership lock: Node is also parked")
			}
		}
	}
	return nil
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
