package media

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestPhysicalNumbersAreCanonicalAsNodesRegistryMakesThem(t *testing.T) {
	var data struct {
		Node  string
		Cases [][2]*string
	}
	raw, err := os.ReadFile("testdata/node-physical.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &data); err != nil || len(data.Cases) < 200 {
		t.Fatalf("%v %d", err, len(data.Cases))
	}
	for _, c := range data.Cases {
		in := *c[0]
		want := in
		if c[1] != nil {
			want = *c[1]
		}
		if got := CanonicalPhysical(in); got != want {
			t.Errorf("%q: %q, Node %v", in, got, c[1])
		}
	}
}

func TestAHighBitAliasIsRefusedLikeNodesSignedRows(t *testing.T) {
	var node nodeClaims
	readJSON(t, "testdata/node-claims.json", &node)
	root := t.TempDir()
	films := filepath.Join(root, "films")
	os.MkdirAll(films, 0o700)
	original := filepath.Join(films, "combined.mkv")
	alias := filepath.Join(films, "alias.mkv")
	os.WriteFile(original, []byte("x"), 0o600)
	os.WriteFile(alias, []byte("y"), 0o600)
	path := storetest.NewDatabase(t)
	db := storetest.Raw(t, path)
	for _, statement := range node.Schema {
		if _, err := db.Exec(statement); err != nil && !strings.Contains(err.Error(), "already exists") {
			t.Fatal(statement, err)
		}
	}
	device, inode := uint64(1<<63|2049), uint64(1<<63|77)
	signedDevice, signedInode := strconv.FormatInt(int64(device), 10), strconv.FormatInt(int64(inode), 10)
	storetest.Exec(t, db, "INSERT INTO accounts (id,username,name,password) VALUES ('a','u','n','scrypt:x:y')")
	storetest.Exec(t, db, "INSERT INTO profiles (id,account_id,name,avatar) VALUES ('p','a','P','amber')")
	storetest.Exec(t, db, "INSERT INTO titles (id,name) VALUES ('t','T')")
	storetest.Exec(t, db, "INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('combined','t',?,'video/x-matroska','films'),('alias','t',?,'video/x-matroska','films')", original, alias)
	storetest.Exec(t, db, `INSERT INTO combined_episode_sets (id,file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,contract,actor_id,actor_account_id,preview_id,evidence,eligibility,at) VALUES ('set','combined','t','films','d',?,?,?,'1','1','{}','td',1,'p','a','preview',NULL,'{}',1)`, original, signedDevice, signedInode)
	s, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	options := Options{Libraries: `[{"id":"films","name":"Films","path":"` + films + `","kind":"movies"}]`, PlaybackCacheRoot: filepath.Join(root, "cache"), LiveCacheRoot: filepath.Join(root, "live")}
	resolver := NewResolver(options, queries{s})
	var info syscall.Stat_t
	if err := syscall.Stat(alias, &info); err != nil {
		t.Fatal(err)
	}
	info.Dev, info.Ino = device, inode
	resolver.fs.stats[alias] = statResult{info: info}
	allowed, err := resolver.WholeFileAllowed("alias", alias)
	if err != nil || allowed {
		t.Fatalf("a link to a reviewed combined file through a high-bit device and inode stayed playable: allowed=%v %v", allowed, err)
	}
	point := NewPointResolver(options, queries{s})
	point.fs.stats[alias] = statResult{info: info}
	if allowed, err := point.WholeFileAllowed("alias", alias); err != nil || allowed {
		t.Fatalf("a high-bit alias stayed playable by point lookups: allowed=%v %v", allowed, err)
	}
	if point.batch.keys != nil || point.batch.lifeLoaded {
		t.Fatal("the point resolver loaded the catalogue-wide claim or lifecycle indexes")
	}
	var originalInfo syscall.Stat_t
	if err := syscall.Stat(original, &originalInfo); err != nil {
		t.Fatal(err)
	}
	originalInfo.Dev, originalInfo.Ino = device, inode
	attesting := NewResolver(options, queries{s})
	attesting.fs.stats[original] = statResult{info: originalInfo}
	now := identityFrom(originalInfo)
	text := func(value string) store.Value {
		var v store.Value
		v.Scan(value)
		return v
	}
	row := Row{"device": text(signedDevice), "inode": text(signedInode), "size": text(now.size), "mtime": text(now.mtime)}
	if state, err := attesting.attested(original, row); err != nil || state != "" {
		t.Fatalf("a set attested with Node's signed device and inode was read as %q: %v", state, err)
	}
	other := NewResolver(options, queries{s})
	info.Ino = 78
	other.fs.stats[alias] = statResult{info: info}
	if allowed, err := other.WholeFileAllowed("alias", alias); err != nil || !allowed {
		t.Fatalf("a different inode was refused: %v %v", allowed, err)
	}
}
