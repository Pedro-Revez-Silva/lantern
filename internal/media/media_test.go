package media

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

type treeSpec struct {
	Entries []struct {
		Path   string `json:"path"`
		Kind   string `json:"kind"`
		Target string `json:"target"`
		Mode   *int   `json:"mode"`
	} `json:"entries"`
	Libraries []map[string]string `json:"libraries"`
	Options   map[string]string   `json:"options"`
	Lifecycle struct {
		Held           []string `json:"held"`
		HeldByIdentity []string `json:"heldByIdentity"`
	} `json:"lifecycle"`
}

type outcome struct {
	OK      *string `json:"ok"`
	Status  *int    `json:"status"`
	Message string  `json:"message"`
	Code    *string `json:"code"`
}

type nodeCase struct {
	Path      string  `json:"path"`
	Realpath  outcome `json:"realpath"`
	MediaPath outcome `json:"mediaPath"`
	Readable  bool    `json:"readable"`
}

type nodeLibrary struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"`
	Legacy     bool     `json:"legacy"`
	Path       string   `json:"path"`
	Physical   *string  `json:"physical"`
	Online     bool     `json:"online"`
	Problem    *string  `json:"problem"`
	Exclusions []string `json:"exclusions"`
}

type nodeVariant struct {
	Libraries struct {
		Error     *string       `json:"error"`
		Libraries []nodeLibrary `json:"libraries"`
	} `json:"libraries"`
	Authorized []string   `json:"authorized"`
	Denied     []string   `json:"denied"`
	Cases      []nodeCase `json:"cases"`
}

func readJSON(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatal(err)
	}
}

func buildTree(t *testing.T, spec treeSpec) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	expand := func(value string) string { return strings.ReplaceAll(value, "$ROOT", root) }
	for _, entry := range spec.Entries {
		path := filepath.Join(root, entry.Path)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		switch entry.Kind {
		case "dir":
			err = os.MkdirAll(path, 0o755)
		case "file":
			err = os.WriteFile(path, []byte("media"), 0o644)
		case "symlink":
			err = os.Symlink(expand(entry.Target), path)
		case "hardlink":
			err = os.Link(filepath.Join(root, entry.Target), path)
		}
		if err != nil {
			t.Fatal(err)
		}
		if entry.Mode != nil {
			if err := os.Chmod(path, os.FileMode(*entry.Mode)); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.Chmod(path, 0o644) })
		}
	}
	return root
}

func errnoCode(err error) string {
	var errno syscall.Errno
	switch {
	case errors.Is(err, errInvalidPath):
		return "ERR_INVALID_ARG_VALUE"
	case errors.As(err, &errno):
		switch errno {
		case syscall.ENOENT:
			return "ENOENT"
		case syscall.ENOTDIR:
			return "ENOTDIR"
		case syscall.ELOOP:
			return "ELOOP"
		case syscall.EACCES:
			return "EACCES"
		}
	}
	return err.Error()
}

func TestFilesystemChecksMatchNode(t *testing.T) {
	var spec treeSpec
	readJSON(t, "testdata/tree.json", &spec)
	var node struct {
		Node     string                 `json:"node"`
		Variants map[string]nodeVariant `json:"variants"`
	}
	readJSON(t, "testdata/node-media.json", &node)
	root := buildTree(t, spec)
	expand := func(value string) string { return strings.ReplaceAll(value, "$ROOT", root) }
	hide := func(value string) string { return strings.ReplaceAll(value, root, "$ROOT") }
	var libraries []string
	for _, library := range spec.Libraries {
		var fields []string
		for _, key := range []string{"id", "name", "path", "kind", "quarantine"} {
			if value, ok := library[key]; ok {
				encoded, _ := json.Marshal(expand(value))
				fields = append(fields, strconv.Quote(key)+":"+string(encoded))
			}
		}
		libraries = append(libraries, "{"+strings.Join(fields, ",")+"}")
	}
	options := Options{
		Libraries:         "[" + strings.Join(libraries, ",") + "]",
		DownloadRoot:      expand(spec.Options["downloadRoot"]),
		PlaybackCacheRoot: expand(spec.Options["playbackCacheRoot"]),
		LiveCacheRoot:     expand(spec.Options["iptvCacheRoot"]),
		RecordingsRoot:    expand(spec.Options["recordingsRoot"]),
	}
	for name, want := range node.Variants {
		t.Run(name, func(t *testing.T) {
			path := storetest.NewDatabase(t)
			raw := storetest.Raw(t, path)
			if name != "plain" {
				storetest.Exec(t, raw, "CREATE TABLE IF NOT EXISTS media_file_availability(file_id TEXT PRIMARY KEY REFERENCES files(id),state TEXT NOT NULL,operation_id TEXT NOT NULL,updated_at INTEGER NOT NULL)")
				storetest.Exec(t, raw, "INSERT INTO titles (id,name,kind,year) VALUES ('t','T','movie',2000)")
				n := 0
				fileRow := func(relative string) string {
					n++
					id := "f" + strconv.Itoa(n)
					storetest.Exec(t, raw, "INSERT INTO files (id,title_id,path,mime,duration,present,source) VALUES (?,?,?,'video/mp4',1,1,'library')", id, "t", filepath.Join(root, relative))
					return id
				}
				for _, relative := range spec.Lifecycle.Held {
					storetest.Exec(t, raw, "INSERT INTO media_file_availability VALUES (?,'held','op',1)", fileRow(relative))
				}
				if name == "availability-only" {
					storetest.Exec(t, raw, "DROP TABLE IF EXISTS catalogued_file_identities")
				}
				if name == "lifecycle" {
					storetest.Exec(t, raw, "CREATE TABLE IF NOT EXISTS catalogued_file_identities (file_id TEXT NOT NULL REFERENCES files(id), path TEXT NOT NULL, device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL, PRIMARY KEY(file_id,path,device,inode,size,mtime))")
					for _, relative := range spec.Lifecycle.HeldByIdentity {
						id := fileRow(relative + ".old-name")
						storetest.Exec(t, raw, "INSERT INTO media_file_availability VALUES (?,'quarantined','op',1)", id)
						identity, err := identityOf(filepath.Join(root, relative))
						if err != nil {
							t.Fatal(err)
						}
						storetest.Exec(t, raw, "INSERT INTO catalogued_file_identities VALUES (?,?,?,?,?,?)", id, filepath.Join(root, relative+".old-name"), identity.device, identity.inode, identity.size, identity.mtime)
					}
				}
			}
			s, err := store.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			resolver := NewResolver(options, queries{s})
			config := resolver.Libraries()
			if (config.Error == nil) != (want.Libraries.Error == nil) {
				t.Fatalf("configuration error %v, Node %v", config.Error, want.Libraries.Error)
			}
			if len(config.Libraries) != len(want.Libraries.Libraries) {
				t.Fatalf("%d libraries, Node %d", len(config.Libraries), len(want.Libraries.Libraries))
			}
			for i, got := range config.Libraries {
				expected := want.Libraries.Libraries[i]
				physical := ""
				if expected.Physical != nil {
					physical = *expected.Physical
				}
				problem := ""
				if expected.Problem != nil {
					problem = *expected.Problem
				}
				var exclusions []string
				for _, x := range got.Exclusions {
					exclusions = append(exclusions, hide(x))
				}
				if got.ID != expected.ID || got.Kind != expected.Kind || got.Legacy != expected.Legacy || hide(got.Path) != expected.Path ||
					hide(got.Physical) != physical || got.Online != expected.Online || got.Problem != problem || strings.Join(exclusions, "|") != strings.Join(expected.Exclusions, "|") {
					t.Errorf("library %d: %+v, Node %+v", i, got, expected)
				}
			}
			var authorized, denied []string
			for _, r := range config.AuthorizedRoots() {
				authorized = append(authorized, hide(r))
			}
			for _, r := range options.DeniedRoots() {
				denied = append(denied, hide(r))
			}
			if strings.Join(authorized, "|") != strings.Join(want.Authorized, "|") || strings.Join(denied, "|") != strings.Join(want.Denied, "|") {
				t.Errorf("roots %v %v, Node %v %v", authorized, denied, want.Authorized, want.Denied)
			}
			for _, c := range want.Cases {
				path := filepath.Join(root, c.Path)
				if c.Path == "" {
					path = root
				} else if strings.HasSuffix(c.Path, "/") {
					path += "/"
				} else if strings.Contains(c.Path, "//") || strings.Contains(c.Path, "/./") || strings.Contains(c.Path, "/../") || strings.HasSuffix(c.Path, "/..") || strings.ContainsRune(c.Path, 0) {
					path = root + "/" + c.Path
				}
				real, err := Realpath(path)
				switch {
				case c.Realpath.OK != nil && (err != nil || hide(real) != *c.Realpath.OK):
					t.Errorf("realpath %q: %q %v, Node %q", c.Path, hide(real), err, *c.Realpath.OK)
				case c.Realpath.OK == nil && (err == nil || errnoCode(err) != *c.Realpath.Code):
					t.Errorf("realpath %q: %q %v, Node fails with %s", c.Path, hide(real), err, *c.Realpath.Code)
				}
				actual, err := resolver.MediaPath(path)
				var refusal *Refusal
				switch {
				case c.MediaPath.OK != nil && (err != nil || hide(actual) != *c.MediaPath.OK):
					t.Errorf("mediaPath %q: %q %v, Node %q", c.Path, hide(actual), err, *c.MediaPath.OK)
				case c.MediaPath.OK == nil && (!errors.As(err, &refusal) || refusal.Status != *c.MediaPath.Status || refusal.Message != c.MediaPath.Message):
					t.Errorf("mediaPath %q: %q %v, Node refuses %d %s", c.Path, hide(actual), err, *c.MediaPath.Status, c.MediaPath.Message)
				}
				if resolver.Readable(path) != c.Readable {
					t.Errorf("readable %q: %v, Node %v", c.Path, !c.Readable, c.Readable)
				}
				pointResolver := NewPointResolver(options, queries{s})
				point, pointErr := pointResolver.MediaPath(path)
				if point != actual || fmt.Sprint(pointErr) != fmt.Sprint(err) {
					t.Errorf("mediaPath %q by point lookups: %q %v, by indexes %q %v", c.Path, hide(point), pointErr, hide(actual), err)
				}
				if pointResolver.batch.lifeLoaded {
					t.Errorf("mediaPath %q by point lookups loaded every lifecycle row", c.Path)
				}
			}
		})
	}
}

type queries struct{ s *store.Store }

func (q queries) QueryRow(query string, args ...any) store.Row {
	return q.s.QueryRow(context.Background(), query, args...)
}

func (q queries) Query(query string, args ...any) (*sql.Rows, error) {
	return q.s.Query(context.Background(), query, args...)
}
