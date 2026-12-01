package recordingcleanup

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

func archiveFixture(t *testing.T) (*Archive, string) {
	t.Helper()
	root := t.TempDir()
	id := strings.Repeat("a", 32)
	for _, name := range []string{"assets", "staging"} {
		if err := os.Mkdir(filepath.Join(root, name), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	marker := []byte(`{"format":"lantern-recordings-v1","id":"` + id + "\"}\n")
	if err := os.WriteFile(filepath.Join(root, ".owner"), marker, 0o600); err != nil {
		t.Fatal(err)
	}
	a, err := LockArchive(root, id, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	if ok, err := a.OpenLayout(true); err != nil || !ok {
		t.Fatalf("opening layout: %v", err)
	}
	return a, root
}

func recordedAsset(t *testing.T, a *Archive, root string) (JournalItem, string, []byte) {
	t.Helper()
	data := []byte("only the exact planned media")
	hash := media.ArchiveHash(data)
	path := filepath.Join(root, "assets", hash+".bin")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	found, err := a.InspectAsset(hash, nil)
	if err != nil || found.State != "ok" {
		t.Fatalf("asset inspection: %+v %v", found, err)
	}
	return JournalItem{hash, strings.Repeat("b", 32), strings.Repeat("c", 32), found.Identity}, path, data
}

func requireContent(t *testing.T, path string, expected []byte) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(data, expected) {
		t.Fatalf("file %s changed: %q, %v", path, data, err)
	}
}

func TestArchiveLockRefusesForeignOwnershipAndMarkerReplacement(t *testing.T) {
	a, root := archiveFixture(t)
	if _, err := LockArchive(root, strings.Repeat("e", 32), true); !errors.Is(err, ErrArchiveOwnership) {
		t.Fatalf("foreign ownership: %v", err)
	}
	if _, err := LockArchive(root, a.id, false); !errors.Is(err, ErrArchiveBusy) {
		t.Fatalf("backup lock did not conflict: %v", err)
	}
	old := filepath.Join(root, ".owner")
	data, err := os.ReadFile(old)
	if err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "marker")
	if err := os.Rename(old, outside); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, old); err != nil {
		t.Fatal(err)
	}
	if err := a.Check(); !errors.Is(err, ErrArchiveOwnership) {
		t.Fatalf("owner replacement not detected: %v", err)
	}
	requireContent(t, outside, data)
}

func TestArchiveRefusesChangedAndLinkedAssets(t *testing.T) {
	for name, replace := range map[string]func(string, string) error{
		"symlink":   func(path, outside string) error { return errors.Join(os.Remove(path), os.Symlink(outside, path)) },
		"hard link": func(path, outside string) error { return errors.Join(os.Remove(path), os.Link(outside, path)) },
		"same content new inode": func(path, outside string) error {
			return errors.Join(os.Rename(outside, path), os.WriteFile(outside, []byte("sentinel"), 0o600))
		},
		"changed media": func(path, _ string) error { return os.WriteFile(path, []byte("new bytes"), 0o600) },
	} {
		t.Run(name, func(t *testing.T) {
			a, root := archiveFixture(t)
			item, path, data := recordedAsset(t, a, root)
			outside := filepath.Join(t.TempDir(), "unreviewed")
			if err := os.WriteFile(outside, data, 0o600); err != nil {
				t.Fatal(err)
			}
			if err := replace(path, outside); err != nil {
				t.Fatal(err)
			}
			if name == "same content new inode" {
				data = []byte("sentinel")
			}
			found, err := a.InspectAsset(item.Hash, &item.Identity)
			if err != nil || found.State != "foreign" {
				t.Fatalf("unsafe asset accepted: %+v %v", found, err)
			}
			result, err := a.Stage(context.Background(), item, EffectOptions{Authorize: func(context.Context) error { return nil }})
			if !errors.Is(err, mediaproc.ErrEffectNotStarted) || !errors.Is(err, ErrLayout) || result.Attempted {
				t.Fatalf("unsafe file check did not refuse the move: %+v %v", result, err)
			}
			requireContent(t, outside, data)
		})
	}
}

func TestArchiveRejectsSlotTraversalAndReplacedLayout(t *testing.T) {
	a, root := archiveFixture(t)
	item, _, _ := recordedAsset(t, a, root)
	outside := t.TempDir()
	sentinel := filepath.Join(outside, "unreviewed")
	if err := os.WriteFile(sentinel, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(root, "lifecycle", "items", item.Owner)
	if err := os.Symlink(outside, parent); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "main"), []byte("outside slot"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := a.openItem(item, true); err == nil {
		t.Fatal("foreign private item accepted")
	}
	item.Owner = "../" + filepath.Base(outside)
	if _, err := a.openItem(item, true); err == nil {
		t.Fatal("parent traversal accepted")
	}
	layout := filepath.Join(root, "lifecycle")
	if err := os.Rename(layout, layout+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, layout); err != nil {
		t.Fatal(err)
	}
	if err := a.Check(); !errors.Is(err, ErrLayout) {
		t.Fatalf("replaced layout accepted: %v", err)
	}
	requireContent(t, sentinel, []byte("keep"))
	requireContent(t, filepath.Join(outside, "main"), []byte("outside slot"))
}

func TestNativeRecordingEffectsAndFreshPermission(t *testing.T) {
	helper := os.Getenv("LANTERN_TEST_RECORDING_EFFECT_HELPER")
	if helper == "" {
		t.Skip("set LANTERN_TEST_RECORDING_EFFECT_HELPER to the built lantern-media-fs helper")
	}
	a, root := archiveFixture(t)
	item, path, data := recordedAsset(t, a, root)
	runner := mediaproc.New(mediaproc.Config{})
	defer runner.Close()
	outside := filepath.Join(t.TempDir(), "unreviewed")
	if err := os.WriteFile(outside, data, 0o600); err != nil {
		t.Fatal(err)
	}
	checks := 0
	deny := errors.New("review became stale")
	options := EffectOptions{Runner: runner, Helper: helper, Authorize: func(context.Context) error {
		checks++
		if checks == 3 {
			return deny
		}
		return nil
	}}
	if report, err := a.Stage(t.Context(), item, options); !errors.Is(err, deny) || !errors.Is(err, mediaproc.ErrEffectNotStarted) || report.Attempted {
		t.Fatalf("stale review did not refuse at helper permission: %+v %v, checks %d", report, err, checks)
	}
	requireContent(t, path, data)
	options.Authorize = func(context.Context) error { return nil }

	for _, step := range []struct {
		effect               func(context.Context) (mediaproc.FileEffectReport, error)
		outcome, observation string
	}{
		{func(ctx context.Context) (mediaproc.FileEffectReport, error) { return a.Stage(ctx, item, options) }, "moved", "staged"},
		{func(ctx context.Context) (mediaproc.FileEffectReport, error) { return a.Return(ctx, item, options) }, "moved", "returned"},
		{func(ctx context.Context) (mediaproc.FileEffectReport, error) { return a.Stage(ctx, item, options) }, "moved", "staged"},
	} {
		report, err := step.effect(t.Context())
		if err != nil || report.Outcome != step.outcome || !report.Attempted || a.ObserveReturn(item) != step.observation {
			t.Fatalf("move %+v: %v; observation=%s", report, err, a.ObserveReturn(item))
		}
		requireContent(t, outside, data)
	}
	operation := strings.Repeat("d", 32)
	if report, err := a.PurgeSlot(t.Context(), item, operation, options); err != nil || report.Outcome != "purged" || !report.Attempted {
		t.Fatalf("purge %+v: %v", report, err)
	}
	if got := a.ObserveOrphanPurge(item, false); got != "unknown" {
		t.Fatalf("absence counted as successful removal: %s", got)
	}
	if got := a.ObserveOrphanPurge(item, true); got != "removed" {
		t.Fatalf("removal receipt ignored: %s", got)
	}
	requireContent(t, outside, data)
}
