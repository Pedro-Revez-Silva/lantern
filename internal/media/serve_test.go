package media

import (
	"io"
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestServingOpensTheFileAndChecksTheOpenedDescriptor(t *testing.T) {
	root := t.TempDir()
	films := filepath.Join(root, "films")
	outside := filepath.Join(root, "outside")
	for _, dir := range []string{films, outside, filepath.Join(films, "folder.mp4")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, file := range []string{filepath.Join(films, "film.mp4"), filepath.Join(outside, "other.mp4")} {
		if err := os.WriteFile(file, []byte("video"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(outside, "other.mp4"), filepath.Join(films, "escape.mp4")); err != nil {
		t.Fatal(err)
	}
	db := emptyStore(t)
	options := Options{MediaRoot: films, PlaybackCacheRoot: filepath.Join(root, "cache"), LiveCacheRoot: filepath.Join(root, "live")}
	file, err := OpenForServing(options, db, LibraryFile(filepath.Join(films, "film.mp4")))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(file)
	file.Close()
	if string(body) != "video" {
		t.Fatalf("read %q", body)
	}
	for name, path := range map[string]string{"a directory": filepath.Join(films, "folder.mp4"), "a link out of the library": filepath.Join(films, "escape.mp4"), "a missing file": filepath.Join(films, "gone.mp4"), "a relative path": "films/film.mp4"} {
		if file, err := OpenForServing(options, db, LibraryFile(path)); err == nil {
			file.Close()
			t.Errorf("%s was opened for serving", name)
		}
	}
}

func TestAttestationUsesTheStatThatDecidedReadability(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "film.mp4")
	if err := os.WriteFile(path, []byte("video"), 0o644); err != nil {
		t.Fatal(err)
	}
	r := NewResolver(Options{MediaRoot: root, PlaybackCacheRoot: filepath.Join(root, "c1"), LiveCacheRoot: filepath.Join(root, "c2")}, emptyStore(t))
	if _, err := r.MediaPath(path); err != nil {
		t.Fatal(err)
	}
	decided, err := r.fs.identity(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("a longer replacement"), 0o644); err != nil {
		t.Fatal(err)
	}
	row := Row{}
	for key, value := range map[string]string{"device": decided.device, "inode": decided.inode, "size": decided.size, "mtime": decided.mtime} {
		row[key] = textValue(value)
	}
	if outcome, err := r.attested(path, row); err != nil || outcome != "" {
		t.Fatalf("attested %q, %v; the attestation must use the same stat that decided readability", outcome, err)
	}
}

func emptyStore(t *testing.T) queries {
	s, err := store.Open(storetest.NewDatabase(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return queries{s}
}

func textValue(text string) store.Value {
	var value store.Value
	_ = value.Scan(text)
	return value
}
