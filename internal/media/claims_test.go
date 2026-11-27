package media

import (
	"database/sql"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

type claimsSpec struct {
	Entries   []json.RawMessage   `json:"entries"`
	Remove    []string            `json:"remove"`
	Libraries []map[string]string `json:"libraries"`
	Options   map[string]string   `json:"options"`
	Titles    []struct{ ID, Kind string }
	Episodes  []struct {
		ID, Title      string
		Season, Number int
	}
	Files []struct {
		ID, Title, Episode, Path, Library, Source string
		Duration                                  any
	}
	SegmentSets []struct {
		ID, File, Title, Library, Download, Digest, Identity, Mtime string
		Timeline                                                    json.RawMessage
		Segments                                                    []struct {
			ID, Episode         string
			Ordinal, First, End int
		}
	} `json:"segmentSets"`
	PartsSets []struct {
		ID, Title, Episode string
		Count, At          int
		Timeline           json.RawMessage
		Members            []struct {
			Ordinal     int
			File, Mtime string
		}
	} `json:"partsSets"`
}

type nodePlayable struct {
	Kind       string  `json:"kind"`
	FileID     string  `json:"fileId"`
	SegmentID  *string `json:"segmentId"`
	PartsID    *string `json:"partsId"`
	VersionKey string  `json:"versionKey"`
	Duration   any     `json:"duration"`
	Order      float64 `json:"order"`
	Ordinal    float64 `json:"ordinal"`
}

type nodeClaims struct {
	Node    string   `json:"node"`
	Schema  []string `json:"schema"`
	Results map[string]struct {
		Readable  []string                   `json:"readable"`
		Whole     map[string]bool            `json:"whole"`
		Playables map[string]json.RawMessage `json:"playables"`
	} `json:"results"`
	Digests []struct {
		Library struct {
			ID         string   `json:"id"`
			Kind       string   `json:"kind"`
			Legacy     bool     `json:"legacy"`
			Path       string   `json:"path"`
			Physical   *string  `json:"physical"`
			Exclusions []string `json:"exclusions"`
		} `json:"library"`
		Combined string `json:"combined"`
		Parts    string `json:"parts"`
	} `json:"digests"`
	Roots []struct {
		Values []string `json:"values"`
		Digest string   `json:"digest"`
	} `json:"roots"`
}

func TestClaimDigestsMatchNode(t *testing.T) {
	var node nodeClaims
	readJSON(t, "testdata/node-claims.json", &node)
	for _, d := range node.Digests {
		library := Library{ID: d.Library.ID, Kind: d.Library.Kind, Legacy: d.Library.Legacy, Path: d.Library.Path, Exclusions: d.Library.Exclusions}
		if d.Library.Physical != nil {
			library.Physical = *d.Library.Physical
		}
		if got := libraryDigest("combined-library-v1", library); got != d.Combined {
			t.Errorf("%s combined digest %s, Node %s", library.ID, got, d.Combined)
		}
		if got := libraryDigest("episode-parts-library-v1", library); got != d.Parts {
			t.Errorf("%s parts digest %s, Node %s", library.ID, got, d.Parts)
		}
	}
	for _, r := range node.Roots {
		v := r.Values
		if got := hexDigest(digestText(v[0], v[1], v[2], v[3], v[4])); got != r.Digest {
			t.Errorf("download root %v digest %s, Node %s", v, got, r.Digest)
		}
	}
}

func claimsTree(t *testing.T, spec claimsSpec) string {
	t.Helper()
	var tree treeSpec
	for _, raw := range spec.Entries {
		var entry struct {
			Path, Kind, Target string
		}
		if err := json.Unmarshal(raw, &entry); err != nil {
			t.Fatal(err)
		}
		tree.Entries = append(tree.Entries, struct {
			Path   string `json:"path"`
			Kind   string `json:"kind"`
			Target string `json:"target"`
			Mode   *int   `json:"mode"`
		}{Path: entry.Path, Kind: entry.Kind, Target: entry.Target})
	}
	root := buildTree(t, tree)
	for _, relative := range spec.Remove {
		if err := os.Remove(filepath.Join(root, relative)); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestPlayablesMatchNode(t *testing.T) {
	var spec claimsSpec
	readJSON(t, "testdata/claims.json", &spec)
	var node nodeClaims
	readJSON(t, "testdata/node-claims.json", &node)
	root := claimsTree(t, spec)
	expand := func(value string) string { return strings.ReplaceAll(value, "$ROOT", root) }
	var libraries []string
	for _, library := range spec.Libraries {
		encoded, _ := json.Marshal(map[string]string{"id": library["id"], "name": library["name"], "path": expand(library["path"]), "kind": library["kind"]})
		libraries = append(libraries, string(encoded))
	}
	options := Options{
		Libraries:         "[" + strings.Join(libraries, ",") + "]",
		DownloadRoot:      expand(spec.Options["downloadRoot"]),
		PlaybackCacheRoot: expand(spec.Options["playbackCacheRoot"]),
		LiveCacheRoot:     expand(spec.Options["iptvCacheRoot"]),
	}
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	for _, statement := range node.Schema {
		if _, err := raw.Exec(statement); err != nil && !strings.Contains(err.Error(), "already exists") {
			t.Fatal(statement, err)
		}
	}
	seedClaims(t, raw, spec, root, options)
	s, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	for _, title := range spec.Titles {
		want := node.Results[title.ID]
		resolver := NewResolver(options, queries{s})
		rows, err := resolver.all("SELECT rowid,* FROM files WHERE title_id=? AND present=1 ORDER BY rowid", title.ID)
		if err != nil {
			t.Fatal(err)
		}
		var readable []Row
		var readableIDs []string
		for _, row := range rows {
			if resolver.Readable(row.text("path")) {
				readable = append(readable, row)
				readableIDs = append(readableIDs, row.text("id"))
			}
		}
		if !reflect.DeepEqual(readableIDs, want.Readable) {
			t.Errorf("%s readable %v, Node %v", title.ID, readableIDs, want.Readable)
		}
		for _, f := range spec.Files {
			if f.Title != title.ID {
				continue
			}
			whole, err := resolver.WholeFileAllowed(f.ID, filepath.Join(root, f.Path))
			if err != nil || whole != want.Whole[f.ID] {
				t.Errorf("%s whole file %v %v, Node %v", f.ID, whole, err, want.Whole[f.ID])
			}
			point := NewPointResolver(options, queries{s})
			whole, err = point.WholeFileAllowed(f.ID, filepath.Join(root, f.Path))
			if err != nil || whole != want.Whole[f.ID] || point.Readable(filepath.Join(root, f.Path)) != resolver.Readable(filepath.Join(root, f.Path)) {
				t.Errorf("%s whole file by point lookups %v %v, Node %v", f.ID, whole, err, want.Whole[f.ID])
			}
		}
		got, err := resolver.EpisodePlayables(title.ID, readable)
		if err != nil {
			t.Fatalf("%s: %v", title.ID, err)
		}
		if len(got) != len(want.Playables) {
			t.Errorf("%s: %d episodes with playables, Node %d", title.ID, len(got), len(want.Playables))
		}
		for episode, encoded := range want.Playables {
			var expected []nodePlayable
			if err := json.Unmarshal(encoded, &expected); err != nil {
				t.Fatal(err)
			}
			var actual []nodePlayable
			for _, p := range got[episode] {
				converted := nodePlayable{Kind: p.Kind, FileID: p.FileID, VersionKey: p.VersionKey, Duration: p.Duration, Order: p.order, Ordinal: p.ordinal}
				if math.IsNaN(p.Duration) {
					converted.Duration = "NaN"
				}
				if id, ok := p.SegmentID.(string); ok {
					converted.SegmentID = &id
				}
				if p.PartsID != "" {
					id := p.PartsID
					converted.PartsID = &id
				}
				actual = append(actual, converted)
			}
			if !reflect.DeepEqual(actual, expected) {
				t.Errorf("%s %s: %+v, Node %+v", title.ID, episode, actual, expected)
			}
		}
	}
}

func seedClaims(t *testing.T, raw *sql.DB, spec claimsSpec, root string, options Options) {
	t.Helper()
	exec := func(statement string, args ...any) { storetest.Exec(t, raw, statement, args...) }
	at := func(relative string) string { return filepath.Join(root, relative) }
	identity := func(relative, mtime string) []any {
		info, err := identityOf(at(relative))
		if err != nil {
			t.Fatal(err)
		}
		if mtime == "changed" {
			n, _ := strconv.ParseUint(info.mtime, 10, 64)
			info.mtime = strconv.FormatUint(n+1, 10)
		}
		return []any{info.device, info.inode, info.size, info.mtime}
	}
	files := map[string]struct{ path, library string }{}
	exec("INSERT INTO accounts (id,username,name,password) VALUES ('a','a','A','x')")
	exec("INSERT INTO profiles (id,account_id,name,avatar) VALUES ('p','a','P','amber')")
	for _, title := range spec.Titles {
		exec("INSERT INTO titles (id,name,kind,year) VALUES (?,?,?,2000)", title.ID, title.ID, title.Kind)
	}
	for _, e := range spec.Episodes {
		exec("INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)", e.ID, e.Title, e.Season, e.Number, e.ID)
	}
	for _, f := range spec.Files {
		source := f.Source
		if source == "" {
			source = "library"
		}
		var library any
		if f.Library != "" {
			library = f.Library
		}
		exec("INSERT INTO files (id,title_id,episode_id,path,mime,duration,present,source,library_id) VALUES (?,?,?,?,'video/x-matroska',?,1,?,?)", f.ID, f.Title, f.Episode, at(f.Path), f.Duration, source, library)
		files[f.ID] = struct{ path, library string }{f.Path, f.Library}
	}
	resolver := NewResolver(options, nil)
	library := func(id string) Library {
		for _, l := range resolver.Libraries().Libraries {
			if l.ID == id {
				return l
			}
		}
		t.Fatalf("no library %s", id)
		return Library{}
	}
	downloads := resolver.downloadRoot()
	for _, set := range spec.SegmentSets {
		file := files[set.File]
		source := set.Identity
		if source == "" {
			source = file.path
		}
		digest := strings.Repeat("f", 64)
		switch set.Digest {
		case "download":
			digest = downloads.digest
		case "library":
			digest = libraryDigest("combined-library-v1", library(set.Library))
		}
		libraryID := set.Library
		if set.Download != "" {
			libraryID = "download-origin:" + set.Download
		}
		stat := identity(source, set.Mtime)
		exec(`INSERT INTO combined_episode_sets (id,file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,contract,actor_id,actor_account_id,preview_id,evidence,eligibility,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'td',1,'p','a',?,NULL,'{}',1)`,
			append(append([]any{set.ID, set.File, set.Title, libraryID, digest, at(file.path)}, stat...), string(set.Timeline), "preview-"+set.ID)...)
		for _, segment := range set.Segments {
			exec(`INSERT INTO episode_file_segments (id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot) VALUES (?,?,?,?,?,?,?,0,1,'{}')`,
				segment.ID, set.ID, segment.Ordinal, set.Title, segment.Episode, segment.First, segment.End)
		}
		if set.Download != "" {
			exec(`INSERT INTO combined_download_imports (id,set_id,file_id,job_id,file_index,preview_id,review_digest,title_id,path,device,inode,size,mtime,root_digest,proof,proof_digest,evidence,actor_id,actor_account_id,at) VALUES (?,?,?,?,0,?,'r',?,?,?,?,?,?,?,'{}','pd','{}','p','a',1)`,
				append(append([]any{set.Download, set.ID, set.File, "job-" + set.ID, "dl-preview-" + set.ID, set.Title, at(file.path)}, stat...), digest)...)
		}
	}
	for _, set := range spec.PartsSets {
		exec(`INSERT INTO episode_part_sets (id,title_id,episode_id,count,timeline,timeline_digest,mapping,episode_snapshot,contract,actor_id,actor_account_id,review_id,review_digest,at) VALUES (?,?,?,?,?,'td','{}','{}',1,'p','a',?,'rd',?)`,
			set.ID, set.Title, set.Episode, set.Count, string(set.Timeline), "review-"+set.ID, set.At)
		for _, member := range set.Members {
			file := files[member.File]
			var rowid int64
			if err := raw.QueryRow("SELECT rowid FROM files WHERE id=?", member.File).Scan(&rowid); err != nil {
				t.Fatal(err)
			}
			exec(`INSERT INTO episode_part_members (set_id,ordinal,file_id,file_rowid,library_id,library_digest,path,device,inode,size,mtime,provenance_digest,facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,'pd','{}')`,
				append([]any{set.ID, member.Ordinal, member.File, rowid, file.library, libraryDigest("episode-parts-library-v1", library(file.library)), at(file.path)}, identity(file.path, member.Mtime)...)...)
		}
	}
}
