package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"runtime"
	"syscall"
)

func lockMetadataMode(path string, owns bool) (net.Listener, error) {
	if runtime.GOOS != "linux" {
		if owns {
			return nil, errors.New("metadata cutover needs Linux")
		}
		return nil, nil
	}
	info, err := os.Stat(path)
	if err != nil {
		if !owns {
			return nil, nil
		}
		return nil, fmt.Errorf("metadata cutover needs an initialized database: %w", err)
	}
	role := "parked"
	if owns {
		role = "writer"
	}
	stat := info.Sys().(*syscall.Stat_t)
	address := fmt.Sprintf("@lantern-metadata-v1-%d-%d-%s", stat.Dev, stat.Ino, role)
	lease, err := net.Listen("unix", address)
	if err != nil {
		return nil, fmt.Errorf("metadata cutover cannot acquire its database ownership lock: %w", err)
	}
	return lease, nil
}
