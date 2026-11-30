package operations

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"

	"lantern/internal/media"
	"lantern/internal/store/storetest"
)

func TestBackupAndRestorePreserveArchiveAndResetLiveState(t *testing.T) {
	ctx := t.Context()
	database := storetest.NewDatabase(t)
	raw := storetest.Raw(t, database)
	root := t.TempDir()
	recordings := filepath.Join(root, "recordings")
	for _, dir := range []string{recordings, filepath.Join(recordings, "assets"), filepath.Join(recordings, "staging")} {
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	const id = "12121212121212121212121212121212"
	if err := writeNew(filepath.Join(recordings, ".owner"), []byte(`{"format":"lantern-recordings-v1","id":"`+id+`"}`)); err != nil {
		t.Fatal(err)
	}
	payload := []byte("recorded fixture")
	hash := media.ArchiveHash(payload)
	file := filepath.Join(recordings, "assets", hash+".bin")
	if err := writeNew(file, payload); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, raw, "INSERT INTO settings VALUES ('recording_storage_id',?),('automation','{}')", id)
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password) VALUES ('home','owner','Home','')")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('owner','home','Owner','amber')")
	storetest.Exec(t, raw, "INSERT INTO devices (token,active_profile_id,expires_at) VALUES ('old-device','owner',0)")
	storetest.Exec(t, raw, "INSERT INTO tv_channels (id,name,number,guide_id) VALUES ('channel','Channel',1,'guide')")
	storetest.Exec(t, raw, `INSERT INTO dvr_recordings
		(id,profile_id,channel_id,title,starts_at,ends_at,source_key,state,created_at,updated_at)
		VALUES ('recorded','owner','channel','Recorded',0,100,'source','complete',0,0),
		       ('pending','owner','channel','Pending',0,100,'source','scheduled',0,0)`)
	storetest.Exec(t, raw, "INSERT INTO dvr_tracks VALUES ('track','recorded',0,'video','{}')")
	storetest.Exec(t, raw, "INSERT INTO dvr_fragments VALUES ('part','track','run','source',?,10,0,0,NULL,NULL,NULL,0)", hash)
	storetest.Exec(t, raw, "INSERT INTO dvr_progress VALUES ('recorded','owner',2,10,0,0)")
	storetest.Exec(t, raw, "INSERT INTO background_jobs (id,kind,target,state) VALUES ('job','library','default','running')")
	storetest.Exec(t, raw, "INSERT INTO job_event_retention (id,enabled,state) VALUES (1,1,'on')")
	storetest.Exec(t, raw, "CREATE TABLE dvr_recording_media (recording_id TEXT PRIMARY KEY,state TEXT NOT NULL)")
	storetest.Exec(t, raw, "INSERT INTO dvr_recording_media VALUES ('recorded','hidden')")

	if _, err := CreateBackup(ctx, database, "", filepath.Join(root, "incomplete")); err == nil || !strings.Contains(err.Error(), "provide its archive root") {
		t.Fatal(err)
	}
	marker, err := os.Open(filepath.Join(recordings, ".owner"))
	if err != nil {
		t.Fatal(err)
	}
	if err := unix.Flock(int(marker.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		marker.Close()
		t.Fatal(err)
	}
	_, err = CreateBackup(ctx, database, recordings, filepath.Join(root, "locked"))
	marker.Close()
	if !errors.Is(err, errArchiveBusy) {
		t.Fatal(err)
	}
	destination := filepath.Join(root, "backup")
	backup, err := CreateBackup(ctx, database, recordings, destination)
	if err != nil || backup.Destination != destination || backup.Assets != 1 {
		t.Fatal(backup, err)
	}
	checked, err := VerifyBackup(ctx, destination)
	if err != nil || !checked.Verified || checked.Assets != 1 {
		t.Fatal(checked, err)
	}
	doc, err := verifyBackup(ctx, destination)
	if err != nil || doc.Format != backupV2 || len(doc.RecordingMedia.Unavailable) != 1 {
		t.Fatal(doc, err)
	}
	status, err := RuntimeStatus(ctx, database, recordings, destination, 48)
	if err != nil || !status.Healthy || status.ArchiveState != "verified" || status.Archive.Referenced != 1 {
		t.Fatal(status, err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	inspect, err := InspectArchive(ctx, database, recordings)
	if err != nil || len(inspect.Missing) != 1 || inspect.Missing[0] != hash {
		t.Fatal(inspect, err)
	}
	if _, err := RestoreBackup(ctx, destination, filepath.Dir(database)); !errors.Is(err, os.ErrExist) {
		t.Fatal("restored over existing data:", err)
	}
	restoreDir := filepath.Join(root, "restored")
	restored, err := RestoreBackup(ctx, destination, restoreDir)
	if err != nil || restored.Database != filepath.Join(restoreDir, sqliteName) || restored.RecordingsRoot == nil {
		t.Fatal(restored, err)
	}
	restoredBytes, err := os.ReadFile(filepath.Join(*restored.RecordingsRoot, "assets", hash+".bin"))
	if err != nil || !bytes.Equal(restoredBytes, payload) {
		t.Fatal("restored media does not match:", err)
	}
	copy := storetest.Raw(t, restored.Database)
	for _, check := range []struct {
		query, expected string
	}{
		{"SELECT COUNT(*) FROM devices", "0"},
		{"SELECT COUNT(*) FROM settings WHERE key='automation'", "0"},
		{"SELECT state FROM background_jobs WHERE id='job'", "cancelled"},
		{"SELECT state FROM dvr_recordings WHERE id='pending'", "cancelled"},
		{"SELECT state FROM dvr_recording_media WHERE recording_id='recorded'", "hidden"},
		{"SELECT state FROM job_event_retention WHERE id=1", "off"},
		{"SELECT position FROM dvr_progress WHERE recording_id='recorded'", "2"},
	} {
		var got string
		if err := copy.QueryRow(check.query).Scan(&got); err != nil || got != check.expected {
			t.Fatal(check.query, got, err)
		}
	}
	if err := os.WriteFile(filepath.Join(destination, "assets", hash+".bin"), []byte("corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyBackup(ctx, destination); err == nil || !strings.Contains(err.Error(), "asset checksum") {
		t.Fatal(err)
	}
}

func TestVerifyAndRestoreRejectUnchecksummedWAL(t *testing.T) {
	ctx := t.Context()
	source := storetest.NewDatabase(t)
	root := t.TempDir()
	bundle := filepath.Join(root, "backup")
	if _, err := CreateBackup(ctx, source, "", bundle); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(bundle, sqliteName)
	before, err := checksumFile(path, "")
	if err != nil {
		t.Fatal(err)
	}
	db, err := openDatabase(path, "rw")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, `PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
		INSERT INTO settings(key,value) VALUES ('wal-only-fixture','committed only to WAL');`); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path + "-wal"); err != nil || info.Size() <= 32 {
		t.Fatalf("fixture did not produce a populated WAL: %v", err)
	}
	after, err := checksumFile(path, "")
	if err != nil || before != after {
		t.Fatalf("fixture changed the checksummed file: %v", err)
	}
	if _, err := VerifyBackup(ctx, bundle); err == nil || !strings.Contains(err.Error(), "WAL") {
		t.Errorf("verification did not identify an unchecksummed WAL: %v", err)
	}
	destination := filepath.Join(root, "restored")
	if _, err := RestoreBackup(ctx, bundle, destination); err == nil || !strings.Contains(err.Error(), "WAL") {
		t.Errorf("restore did not identify an unchecksummed WAL: %v", err)
	}
	if _, err := os.Stat(destination); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("invalid backup published its restore destination: %v", err)
	}
}

func TestVerifyAndRestoreRequireExactDatabaseChecksumFields(t *testing.T) {
	database := storetest.NewDatabase(t)
	root := t.TempDir()
	backup := filepath.Join(root, "backup")
	if _, err := CreateBackup(t.Context(), database, "", backup); err != nil {
		t.Fatal(err)
	}
	manifestPath := filepath.Join(backup, "manifest.json")
	data, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ field, wrong string }{
		{"bytes", "Bytes"}, {"sha256", "SHA256"}, {"format", "Format"},
		{"database", "Database"}, {"assets", "Assets"}, {"archiveId", "ArchiveId"},
	} {
		t.Run(tc.field, func(t *testing.T) {
			changed := bytes.Replace(data, []byte(`"`+tc.field+`":`), []byte(`"`+tc.wrong+`":`), 1)
			if bytes.Equal(changed, data) {
				t.Fatalf("fixture did not contain %s", tc.field)
			}
			if err := os.WriteFile(manifestPath, changed, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := VerifyBackup(t.Context(), backup); err == nil {
				t.Error("verify accepted a case-mismatched field")
			}
			destination := filepath.Join(root, tc.field)
			if _, err := RestoreBackup(t.Context(), backup, destination); err == nil {
				t.Error("restore accepted a case-mismatched field")
			}
			if _, err := os.Stat(destination); !errors.Is(err, os.ErrNotExist) {
				t.Errorf("invalid backup published its restore destination: %v", err)
			}
		})
	}
}

func TestBackupIgnoresCaseAliasesWhenExactChecksumFieldsExist(t *testing.T) {
	database := storetest.NewDatabase(t)
	backup := filepath.Join(t.TempDir(), "backup")
	if _, err := CreateBackup(t.Context(), database, "", backup); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(backup, "manifest.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	changed := bytes.Replace(data, []byte("\n  },"), []byte(",\n    \"Bytes\": -1,\n    \"SHA256\": null\n  },"), 1)
	if bytes.Equal(changed, data) {
		t.Fatal("fixture did not contain a database object")
	}
	if err := os.WriteFile(path, changed, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyBackup(t.Context(), backup); err != nil {
		t.Fatal(err)
	}
}
