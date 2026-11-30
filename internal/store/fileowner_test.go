package store_test

import (
	"context"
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

func TestDatabaseWritersSurviveSidecarReplacement(t *testing.T) {
	for _, tc := range []struct {
		name, suffix string
		lock         func(context.Context, string) (func(), error)
	}{
		{"file records", ".file-records-lock", store.LockFileRecords},
		{"subtitle requests", ".subtitle-owner-lock", store.LockSubtitleOwner},
		{"background work", ".background-work-lock", store.LockBackgroundWork},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := filepath.Join(t.TempDir(), "lantern.sqlite")
			if err := os.WriteFile(db, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			release, err := tc.lock(t.Context(), db)
			if err != nil {
				t.Fatal(err)
			}
			defer release()
			if err := os.Rename(db+tc.suffix, db+tc.suffix+".held"); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(db+tc.suffix, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			if second, err := tc.lock(t.Context(), db); err == nil {
				second()
				t.Fatal("replacement sidecar admitted a second writer")
			}
			release()
			next, err := tc.lock(t.Context(), db)
			if err != nil {
				t.Fatal(err)
			}
			next()
		})
	}
}
