package livetv

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTunerOwnerLocksThePhysicalDatabasePath(t *testing.T) {
	root := t.TempDir()
	database, alias := filepath.Join(root, "db.sqlite"), filepath.Join(root, "alias.sqlite")
	if err := os.WriteFile(database, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(database, alias); err != nil {
		t.Fatal(err)
	}
	owner, err := ClaimOwner(database)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(owner.Close)
	other, err := ClaimOwner(alias)
	if other != nil {
		other.Close()
	}
	if err == nil || !strings.Contains(err.Error(), "another server holds") {
		t.Fatalf("alias obtained the same tuner lease: %v", err)
	}
	hardlink := filepath.Join(root, "hardlink.sqlite")
	if err := os.Link(database, hardlink); err != nil {
		t.Fatal(err)
	}
	other, err = ClaimOwner(hardlink)
	if other != nil {
		other.Close()
	}
	if !errors.Is(err, errDatabasePath) {
		t.Fatalf("hard link obtained an independent tuner lease: %v", err)
	}
}

func TestTVOwnersSurviveSidecarRemoval(t *testing.T) {
	for _, tc := range []struct {
		suffix string
		claim  func(string) (*OwnerLock, error)
	}{
		{".tv-tuners", ClaimOwner},
		{".tv-guide-writer", ClaimGuideWriter},
	} {
		t.Run(tc.suffix, func(t *testing.T) {
			database := filepath.Join(t.TempDir(), "lantern.sqlite")
			if err := os.WriteFile(database, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			owner, err := tc.claim(database)
			if err != nil {
				t.Fatal(err)
			}
			defer owner.Close()
			if err := os.Remove(database + tc.suffix); err != nil {
				t.Fatal(err)
			}
			if second, err := tc.claim(database); err == nil {
				second.Close()
				t.Fatal("missing sidecar admitted a second TV owner")
			}
			owner.Close()
			next, err := tc.claim(database)
			if err != nil {
				t.Fatal(err)
			}
			next.Close()
		})
	}
}
