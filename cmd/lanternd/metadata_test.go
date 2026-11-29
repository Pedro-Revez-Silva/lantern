package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestMetadataStartupAdmitsOneWriterAndOneParkedPeer(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux metadata interlock")
	}
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, owns := range []bool{true, false} {
		held, err := lockMetadataMode(path, owns)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(held)
		if second, err := lockMetadataMode(path, owns); err == nil {
			second()
			t.Fatal("a second startup with matching metadata role was accepted")
		}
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
	if second, err := lockMetadataMode(path, false); err == nil {
		second()
		t.Fatal("another parked startup matched the earlier reservation")
	}
	writer, err := lockMetadataMode(path, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(writer)
}
