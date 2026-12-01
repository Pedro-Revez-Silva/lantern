package recordingcleanup

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lantern/internal/media"
)

func TestOrphanInspectionReportsThatASelectedNameWasRemovedDuringRead(t *testing.T) {
	q, _, _, _ := referenceFixture(t)
	root := t.TempDir()
	identity := strings.Repeat("a", 32)
	assets := filepath.Join(root, "assets")
	if err := os.Mkdir(assets, 0o700); err != nil {
		t.Fatal(err)
	}
	marker := []byte(`{"format":"lantern-recordings-v1","id":"` + identity + "\"}\n")
	if err := os.WriteFile(filepath.Join(root, ".owner"), marker, 0o600); err != nil {
		t.Fatal(err)
	}
	data := []byte("only the chosen pathname disappears")
	hash := media.ArchiveHash(data)
	path := filepath.Join(assets, hash+".bin")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside")
	if err := os.WriteFile(outside, data, 0o600); err != nil {
		t.Fatal(err)
	}
	a, err := LockArchive(root, identity, false)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	now := time.Now().Add(48 * time.Hour).UnixMilli()
	result, err := a.InspectOrphans(t.Context(), []string{hash}, func() int64 { return now }, func(_ context.Context, read func(Queries) error) error {
		if err := read(q); err != nil {
			return err
		}
		if _, err := os.Lstat(path); err == nil {
			return os.Remove(path)
		}
		return nil
	})
	if err != nil || len(result.Assessments) != 1 || result.Assessments[0].Reason != "changed" {
		t.Fatalf("changed file observation: %+v %v", result, err)
	}
	requireContent(t, outside, data)
}
