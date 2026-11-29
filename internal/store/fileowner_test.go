package store_test

import (
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/store"
)

func TestFileRecordOwnerFollowsDatabaseSymlinksAndReleasesOnClose(t *testing.T) {
	directory := t.TempDir()
	db := filepath.Join(directory, "db.sqlite")
	if err := os.WriteFile(db, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(directory, "link.sqlite")
	if err := os.Symlink(db, link); err != nil {
		t.Fatal(err)
	}
	release, err := store.LockFileRecords(t.Context(), db)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if second, err := store.LockFileRecords(t.Context(), link); err == nil {
		second()
		t.Fatal("a symlink let the second writer start")
	}
	release()
	handover, err := store.LockFileRecords(t.Context(), link)
	if err != nil {
		t.Fatal(err)
	}
	handover()
}
