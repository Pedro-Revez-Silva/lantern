package media

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

type archiveStep struct {
	Mkdir    string  `json:"mkdir"`
	Mode     *uint32 `json:"mode"`
	Write    *string `json:"write"`
	Data     string  `json:"data"`
	Symlink  string  `json:"symlink"`
	Target   string  `json:"target"`
	Truncate string  `json:"truncate"`
	Size     int64   `json:"size"`
}

type archiveCase struct {
	Name          string        `json:"name"`
	Steps         []archiveStep `json:"steps"`
	Hash          string        `json:"hash"`
	DefaultHash   string        `json:"defaultHash"`
	Identity      string        `json:"identity"`
	LibraryInside bool          `json:"libraryInside"`
	NoIdentity    bool          `json:"noIdentity"`
	NodeWrote     bool          `json:"nodeWrote"`
	Outcome       struct {
		Status  int    `json:"status"`
		Message string `json:"message"`
		Length  int    `json:"length"`
		Head    string `json:"head"`
	} `json:"outcome"`
}

func buildArchiveCase(t *testing.T, c archiveCase) (Options, queries) {
	tree := t.TempDir()
	at := func(relative string) string { return filepath.Join(tree, relative) }
	for _, step := range c.Steps {
		switch {
		case step.Mkdir != "":
			if err := os.MkdirAll(at(step.Mkdir), 0o700); err != nil {
				t.Fatal(err)
			}
			if step.Mode != nil {
				if err := os.Chmod(at(step.Mkdir), os.FileMode(*step.Mode)); err != nil {
					t.Fatal(err)
				}
			}
		case step.Write != nil:
			if err := os.MkdirAll(filepath.Dir(at(*step.Write)), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(at(*step.Write), []byte(step.Data), 0o600); err != nil {
				t.Fatal(err)
			}
		case step.Symlink != "":
			if err := os.MkdirAll(filepath.Dir(at(step.Symlink)), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Symlink(strings.ReplaceAll(step.Target, "$ROOT", tree), at(step.Symlink)); err != nil {
				t.Fatal(err)
			}
		case step.Truncate != "":
			if err := os.Truncate(at(step.Truncate), step.Size); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.MkdirAll(at("films"), 0o700); err != nil {
		t.Fatal(err)
	}
	library := at("films")
	if c.LibraryInside {
		library = tree
	}
	libraries, _ := json.Marshal([]map[string]string{{"id": "films", "name": "Films", "path": library, "kind": "movies"}})
	options := Options{Libraries: string(libraries), RecordingsRoot: at("archive"), PlaybackCacheRoot: at("playback-cache"), LiveCacheRoot: at("iptv-cache")}
	s, err := store.Open(storetest.NewDatabase(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	if !c.NoIdentity {
		storetest.Exec(t, storetest.Raw(t, s.Path()), "INSERT INTO settings VALUES ('recording_storage_id',?)", c.Identity)
	}
	return options, queries{s}
}

func TestArchiveAssetsOpenAsNodesRecordingStorageReadsThem(t *testing.T) {
	raw, err := os.ReadFile("testdata/archive.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []archiveCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) < 18 {
		t.Fatalf("only %d archive cases", len(cases))
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			options, db := buildArchiveCase(t, c)
			hash := c.Hash
			if hash == "" {
				hash = c.DefaultHash
			}
			file, err := OpenForServing(options, db, ArchiveAsset(hash))
			if c.NodeWrote {
				if !errors.Is(err, ErrArchiveUninitialised) {
					t.Fatalf("Node initialises the archive here (a write), so Go must hand the read to it; got %v", err)
				}
				return
			}
			if c.Outcome.Status != 200 {
				var refusal *Refusal
				if !errors.As(err, &refusal) || refusal.Status != c.Outcome.Status || refusal.Message != c.Outcome.Message {
					t.Fatalf("got %v, Node answers %d %q", err, c.Outcome.Status, c.Outcome.Message)
				}
				return
			}
			if err != nil {
				t.Fatalf("got %v, Node reads %d bytes", err, c.Outcome.Length)
			}
			defer file.Close()
			data, err := io.ReadAll(file)
			if err != nil {
				t.Fatal(err)
			}
			head := data
			if len(head) > 16 {
				head = head[:16]
			}
			if len(data) != c.Outcome.Length || base64.StdEncoding.EncodeToString(head) != c.Outcome.Head {
				t.Fatalf("read %d bytes starting %q, Node reads %d starting %s", len(data), head, c.Outcome.Length, c.Outcome.Head)
			}
		})
	}
}

func TestAnArchiveAssetIsRefusedWhenUnconfigured(t *testing.T) {
	_, err := OpenForServing(Options{}, emptyStore(t), ArchiveAsset(strings.Repeat("a", 64)))
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Status != 409 || refusal.Message != MessageArchiveUnconfigured {
		t.Fatalf("got %v", err)
	}
}
