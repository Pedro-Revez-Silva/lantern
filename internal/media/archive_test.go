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
	Rename   string  `json:"rename"`
	To       string  `json:"to"`
	Copy     string  `json:"copy"`
	Remove   string  `json:"remove"`
	Replace  string  `json:"replace"`
}

type archiveCase struct {
	Name          string        `json:"name"`
	Steps         []archiveStep `json:"steps"`
	Then          []archiveStep `json:"then"`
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

func applyArchiveStep(t *testing.T, tree string, step archiveStep) {
	t.Helper()
	at := func(relative string) string { return filepath.Join(tree, relative) }
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	switch {
	case step.Mkdir != "":
		check(os.MkdirAll(at(step.Mkdir), 0o700))
		if step.Mode != nil {
			check(os.Chmod(at(step.Mkdir), os.FileMode(*step.Mode)))
		}
	case step.Write != nil:
		check(os.MkdirAll(filepath.Dir(at(*step.Write)), 0o700))
		check(os.WriteFile(at(*step.Write), []byte(step.Data), 0o600))
	case step.Symlink != "":
		check(os.MkdirAll(filepath.Dir(at(step.Symlink)), 0o700))
		check(os.Symlink(strings.ReplaceAll(step.Target, "$ROOT", tree), at(step.Symlink)))
	case step.Truncate != "":
		check(os.Truncate(at(step.Truncate), step.Size))
	case step.Rename != "":
		check(os.Rename(at(step.Rename), at(step.To)))
	case step.Copy != "":
		check(os.CopyFS(at(step.To), os.DirFS(at(step.Copy))))
	case step.Remove != "":
		check(os.RemoveAll(at(step.Remove)))
	case step.Replace != "":
		check(os.WriteFile(at(step.Replace)+".next", []byte(step.Data), 0o600))
		check(os.Rename(at(step.Replace)+".next", at(step.Replace)))
	default:
		t.Fatalf("unknown archive step %+v", step)
	}
}

func buildArchiveCase(t *testing.T, c archiveCase) (Options, queries, string) {
	tree := t.TempDir()
	at := func(relative string) string { return filepath.Join(tree, relative) }
	for _, step := range c.Steps {
		applyArchiveStep(t, tree, step)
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
	return options, queries{s}, tree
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
	transitions := 0
	for _, c := range cases {
		if len(c.Then) > 0 {
			transitions++
		}
	}
	if len(cases) < 32 || transitions < 14 {
		t.Fatalf("only %d archive cases", len(cases))
	}
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			options, db, tree := buildArchiveCase(t, c)
			hash := c.Hash
			if hash == "" {
				hash = c.DefaultHash
			}
			if len(c.Then) > 0 {
				first, err := OpenForServing(options, db, ArchiveAsset(hash))
				if err != nil {
					t.Fatalf("the read before the change failed: %v", err)
				}
				first.Close()
				for _, step := range c.Then {
					applyArchiveStep(t, tree, step)
				}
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
