package operations

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"golang.org/x/sys/unix"

	"lantern/internal/media"
	"lantern/internal/recordingcleanup"
	"lantern/internal/store/storetest"
)

func TestRepairAndRecoverOnlyReferencedBackupAssets(t *testing.T) {
	ctx := t.Context()
	database := storetest.NewDatabase(t)
	root := t.TempDir()
	archive := filepath.Join(root, "recordings")
	assets := filepath.Join(archive, "assets")
	if err := os.MkdirAll(assets, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(archive, "staging"), 0o700); err != nil {
		t.Fatal(err)
	}
	id := "abababababababababababababababab"
	marker := filepath.Join(archive, ".owner")
	write := func(path string, value []byte) {
		t.Helper()
		if err := os.WriteFile(path, value, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write(marker, []byte(`{"format":"lantern-recordings-v1","id":"`+id+`"}`))
	data := [][]byte{[]byte("missing"), []byte("damaged"), []byte("later"), []byte("orphan")}
	hashes := make([]string, len(data))
	paths := make([]string, len(data))
	for i, value := range data {
		hashes[i] = media.ArchiveHash(value)
		paths[i] = filepath.Join(assets, hashes[i]+".bin")
		write(paths[i], value)
	}
	raw := storetest.Raw(t, database)
	storetest.Exec(t, raw, "INSERT INTO settings VALUES ('recording_storage_id',?)", id)
	storetest.Exec(t, raw, "INSERT INTO accounts (id,username,name,password) VALUES ('home','owner','Home','')")
	storetest.Exec(t, raw, "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('owner','home','Owner','amber')")
	storetest.Exec(t, raw, "INSERT INTO tv_channels (id,name,number,guide_id) VALUES ('channel','Channel',1,'guide')")
	storetest.Exec(t, raw, `INSERT INTO dvr_recordings
		(id,profile_id,channel_id,title,starts_at,ends_at,source_key,state,created_at,updated_at)
		VALUES ('recorded','owner','channel','Recorded',0,100,'source','complete',0,0)`)
	storetest.Exec(t, raw, "INSERT INTO dvr_tracks VALUES ('track','recorded',0,'video','{}')")
	insert := func(id, hash string, offset int) {
		t.Helper()
		storetest.Exec(t, raw, "INSERT INTO dvr_fragments VALUES (?,'track','run',?,?,10,?,0,NULL,NULL,NULL,0)", id, id, hash, offset)
	}
	insert("first", hashes[0], 0)
	insert("second", hashes[1], 10)
	backup := filepath.Join(root, "backup")
	if _, err := CreateBackup(ctx, database, archive, backup); err != nil {
		t.Fatal(err)
	}
	insert("third", hashes[2], 20)
	for _, i := range []int{0, 2} {
		if err := os.Remove(paths[i]); err != nil {
			t.Fatal(err)
		}
	}
	damaged := []byte("retain damaged bytes")
	write(paths[1], damaged)
	link := filepath.Join(root, "damaged-link")
	if err := os.Link(paths[1], link); err != nil {
		t.Fatal(err)
	}

	held, err := lockArchive(archive, &id, unix.LOCK_SH)
	if err != nil {
		t.Fatal(err)
	}
	_, repairErr := RepairArchive(ctx, database, archive, backup)
	_, recoveryErr := RecoverArchive(ctx, database, archive, backup, filepath.Join(root, "locked"))
	held.close()
	if !errors.Is(repairErr, errArchiveBusy) || !errors.Is(recoveryErr, errArchiveBusy) {
		t.Fatalf("shared backup lock allowed an archive mutation: %v, %v", repairErr, recoveryErr)
	}
	effectOwner, err := recordingcleanup.LockArchive(archive, id, true)
	if err != nil {
		t.Fatal(err)
	}
	_, repairErr = RepairArchive(ctx, database, archive, backup)
	_, recoveryErr = RecoverArchive(ctx, database, archive, backup, filepath.Join(root, "locked"))
	_, orphanErr := InspectOrphans(ctx, database, archive, hashes[3:])
	effectOwner.Close()
	if !errors.Is(repairErr, errArchiveBusy) || !errors.Is(recoveryErr, errArchiveBusy) ||
		!errors.Is(orphanErr, recordingcleanup.ErrArchiveBusy) {
		t.Fatalf("cleanup archive ownership allowed another operator: %v, %v, %v", repairErr, recoveryErr, orphanErr)
	}
	if _, err := os.Stat(filepath.Join(root, "locked")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("blocked recovery created a quarantine: %v", err)
	}
	if _, err := os.Stat(paths[0]); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("blocked repair published an asset: %v", err)
	}
	inspection, err := RepairArchive(ctx, database, archive, backup)
	if err != nil || !reflect.DeepEqual(inspection.Repaired, hashes[:1]) ||
		!reflect.DeepEqual(inspection.Damaged, hashes[1:2]) || !reflect.DeepEqual(inspection.Missing, hashes[2:3]) ||
		!reflect.DeepEqual(inspection.Unused, []string{hashes[3] + ".bin"}) {
		t.Fatalf("unexpected repair result: %+v, %v", inspection, err)
	}
	quarantine := filepath.Join(root, "quarantine")
	result, err := RecoverArchive(ctx, database, archive, backup, quarantine)
	if err != nil || !reflect.DeepEqual(result.Recovered, hashes[1:2]) ||
		!reflect.DeepEqual(result.Unavailable, hashes[2:3]) {
		t.Fatalf("unexpected recovery result: %+v, %v", result, err)
	}
	for path, expected := range map[string][]byte{
		paths[0]: data[0], paths[1]: data[1], paths[3]: data[3], link: damaged,
		filepath.Join(quarantine, hashes[1]+".damaged"): damaged,
	} {
		got, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(got, expected) {
			t.Errorf("%s bytes mismatch: %v", path, err)
		}
	}
	body, err := os.ReadFile(filepath.Join(quarantine, "recovery.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.Split(bytes.TrimSuffix(body, []byte("\n")), []byte("\n"))
	want := []string{"started", "preserved", "recovered", "finished"}
	if len(lines) != len(want) {
		t.Fatalf("unexpected journal length: %d", len(lines))
	}
	for i, line := range lines {
		var document struct{ Kind, At string }
		if err := json.Unmarshal(line, &document); err != nil || document.Kind != want[i] || document.At == "" {
			t.Fatalf("invalid journal entry %d: %v", i, err)
		}
	}
	if _, err := RecoverArchive(ctx, database, archive, backup, quarantine); !errors.Is(err, os.ErrExist) {
		t.Fatalf("existing quarantine was reusable: %v", err)
	}
}
