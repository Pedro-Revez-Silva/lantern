package main

import (
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestMetadataStartupAdmitsOneWriterAndMultipleParkedGoPeers(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux metadata interlock")
	}
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	writer, err := lockMetadataMode(path, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writer)
	if second, err := lockMetadataMode(path, true); err == nil {
		second()
		t.Fatal("a second metadata writer was accepted")
	}
	for range 2 {
		held, err := lockMetadataMode(path, false)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(held)
	}
}

func TestMetadataStartupReservesDatabaseBeforeCreation(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux metadata interlock")
	}
	root := t.TempDir()
	alias := filepath.Join(root, "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "library", "lantern.sqlite")
	first, err := lockMetadataMode(filepath.Join(alias, "library", "lantern.sqlite"), false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(first)
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	key := metadataPathSocket(path)
	sockets, err := os.ReadFile("/proc/net/unix")
	if err != nil || !strings.Contains(string(sockets), key+"-parked-go-") {
		t.Fatalf("no canonical reservation before file creation: %v", err)
	}
	node, err := net.Listen("unix", key+"-parked-node")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { node.Close() })
	if second, err := lockMetadataMode(path, false); err == nil {
		second()
		t.Fatal("a parked Node and a parked Go were accepted together")
	}
	writer, err := lockMetadataMode(path, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writer)
}
