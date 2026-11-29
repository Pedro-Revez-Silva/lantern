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
		t.Cleanup(func() { held.Close() })
		if second, err := lockMetadataMode(path, owns); err == nil {
			second.Close()
			t.Fatal("a second startup with matching metadata role was accepted")
		}
	}
}
