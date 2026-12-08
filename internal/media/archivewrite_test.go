package media

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestArchiveWriterPreservesQuotaAndRecognizesDirectoryChanges(t *testing.T) {
	root := t.TempDir()
	options := Options{RecordingsRoot: filepath.Join(root, "archive"), PlaybackCacheRoot: filepath.Join(root, "vod"), LiveCacheRoot: filepath.Join(root, "live")}
	identity := "0123456789abcdef0123456789abcdef"
	writer := ArchiveWriter{}
	if err := writer.Initialize(options, identity); err != nil {
		t.Fatal(err)
	}
	publish := func(text string, maximum float64) error {
		data := []byte(text)
		return writer.Publish(options, identity, maximum, ArchiveHash(data), data, func() error { return nil })
	}
	if err := publish("first", 4096); err != nil {
		t.Fatal(err)
	}
	if err := publish("first", 4096); err != nil {
		t.Fatal(err)
	}
	if err := publish("second", 4096); err == nil || !strings.Contains(err.Error(), "full") {
		t.Fatal(err)
	}
	store := filepath.Join(options.RecordingsRoot, "assets")
	if err := os.Remove(filepath.Join(store, ArchiveHash([]byte("first"))+".bin")); err != nil {
		t.Fatal(err)
	}
	if err := publish("second", 4096); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(store, ArchiveHash([]byte("second"))+".bin"))
	if err != nil || string(data) != "second" {
		t.Fatal(string(data), err)
	}
	if err := writer.Initialize(options, "other"); err == nil || !strings.Contains(err.Error(), MessageArchiveOwner) {
		t.Fatal(err)
	}
}

func TestArchiveUsageCountsAssetsRemovedRightAfterAPublish(t *testing.T) {
	root := t.TempDir()
	options := Options{RecordingsRoot: filepath.Join(root, "archive"), PlaybackCacheRoot: filepath.Join(root, "vod"), LiveCacheRoot: filepath.Join(root, "live")}
	identity := "0123456789abcdef0123456789abcdef"
	writer := ArchiveWriter{}
	if err := writer.Initialize(options, identity); err != nil {
		t.Fatal(err)
	}
	data := []byte("first")
	if err := writer.Publish(options, identity, 1<<20, ArchiveHash(data), data, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(options.RecordingsRoot, "assets", ArchiveHash(data)+".bin")); err != nil {
		t.Fatal(err)
	}
	used, err := writer.Usage(options, identity)
	if err != nil || used != 0 {
		t.Fatalf("usage after the only asset was removed: %d %v, want 0", used, err)
	}
}

func TestArchiveQuotaRecoversStagingAfterCancelledPublish(t *testing.T) {
	root := t.TempDir()
	options := Options{RecordingsRoot: filepath.Join(root, "archive"), PlaybackCacheRoot: filepath.Join(root, "vod"), LiveCacheRoot: filepath.Join(root, "live")}
	identity := "0123456789abcdef0123456789abcdef"
	var writer ArchiveWriter
	if err := writer.Initialize(options, identity); err != nil {
		t.Fatal(err)
	}
	publish := func(text string, maximum float64, check func() error) error {
		data := []byte(text)
		return writer.Publish(options, identity, maximum, ArchiveHash(data), data, check)
	}
	allow := func() error { return nil }
	if err := publish("first", 1<<20, allow); err != nil {
		t.Fatal(err)
	}
	used, err := writer.Usage(options, identity)
	if err != nil || used <= 0 {
		t.Fatalf("usage after publishing the first fragment: %d %v", used, err)
	}
	cancelled := errors.New("publication cancelled")
	checks := 0
	if err := publish("second", float64(used*2), func() error {
		checks++
		if checks == 2 {
			return cancelled
		}
		return nil
	}); !errors.Is(err, cancelled) {
		t.Fatalf("publish should stop after staging: %v", err)
	}
	if writer.cached {
		t.Fatal("cancellation after staging kept the pre-write usage cached")
	}
	staged, err := os.ReadDir(filepath.Join(options.RecordingsRoot, "staging"))
	if err != nil || len(staged) != 0 {
		t.Fatalf("cancelled publication left staging entries: %v %v", staged, err)
	}
	if current, err := writer.Usage(options, identity); err != nil || current != used {
		t.Fatalf("cancelled publication changed archive usage: %d %v, want %d", current, err, used)
	}
	if err := publish("third", float64(used*2), allow); err != nil {
		t.Fatalf("the next publication should fit after cancellation: %v", err)
	}

}
