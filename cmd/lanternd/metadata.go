package main

import (
	"fmt"
	"net"
	"os"
	"runtime"
	"syscall"
)

func lockMetadataOwner(path string) (net.Listener, error) {
	if runtime.GOOS != "linux" {
		return nil, fmt.Errorf("metadata cutover needs Linux")
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("metadata cutover needs an initialized database: %w", err)
	}
	stat := info.Sys().(*syscall.Stat_t)
	address := fmt.Sprintf("@lantern-metadata-v1-%d-%d", stat.Dev, stat.Ino)
	lease, err := net.Listen("unix", address)
	if err != nil {
		return nil, fmt.Errorf("metadata cutover cannot acquire its database ownership lock: %w", err)
	}
	return lease, nil
}
