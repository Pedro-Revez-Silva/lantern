package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestSchemaMigrationPreservesAnExistingDatabase(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	_, release, err := PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	release()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE first_use (value TEXT NOT NULL);
		INSERT INTO first_use VALUES ('a row from the old deployment');`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	_, release, err = PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	release()
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("adopting the database changed its bytes")
	}
}

func TestFreshSchemaCreatesDVRRulesBeforeTrimJobs(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	_, release, err := PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var order string
	err = db.QueryRowContext(ctx, `SELECT group_concat(name, ',') FROM (
		SELECT name FROM sqlite_master
		WHERE name IN ('dvr_rules', 'dvr_episode_rule_previews', 'dvr_edit_jobs', 'notification_deliveries')
		ORDER BY rowid
	)`).Scan(&order)
	if err != nil {
		t.Fatal(err)
	}
	const want = "dvr_rules,dvr_episode_rule_previews,dvr_edit_jobs,notification_deliveries"
	if order != want {
		t.Fatalf("DVR table order is %q, want %q", order, want)
	}
}

func TestSchemaMigrationRefusesAnOldDatabase(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA journal_mode=WAL; CREATE TABLE accounts(id TEXT PRIMARY KEY)"); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	_, release, err := PrepareSchema(ctx, path, true)
	if err == nil {
		release()
		t.Fatal("an old database was adopted")
	}
	if !strings.Contains(err.Error(), upgradeWithNode) {
		t.Fatalf("error lacks upgrade instructions: %s", err)
	}
}

func TestSchemaAdoptionRecognizesTheReviewedMediaMigration(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("PRAGMA journal_mode=WAL;" + migration001); err != nil {
		t.Fatal(err)
	}
	_, release, err := PrepareSchema(ctx, path, true)
	if err == nil {
		release()
		t.Fatal("adopted a database missing the reviewed media schema")
	}
	if !strings.Contains(err.Error(), upgradeWithNode) {
		t.Fatalf("error lacks upgrade instructions: %s", err)
	}
	if _, err := db.Exec(migration002); err != nil {
		t.Fatal(err)
	}
	_, release, err = PrepareSchema(ctx, path, true)
	if err == nil {
		release()
		t.Fatal("adopted a database missing the DVR review schema")
	}
	if !strings.Contains(err.Error(), upgradeWithNode) {
		t.Fatalf("error lacks upgrade instructions: %s", err)
	}
	if _, err := db.Exec(migration003); err != nil {
		t.Fatal(err)
	}
	_, release, err = PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	release()
}

func TestSchemaOwnersCannotOverlap(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	shared, err := lockSchema(ctx, path, false)
	if err != nil {
		t.Fatal(err)
	}
	second, err := lockSchema(ctx, path, false)
	if err != nil {
		shared()
		t.Fatal(err)
	}
	refused := func(exclusive bool) {
		t.Helper()
		unlock, err := lockSchema(ctx, path, exclusive)
		if err == nil {
			unlock()
			t.Fatal("a conflicting schema owner acquired the lock")
		}
	}
	refused(true)
	shared()
	second()
	exclusive, err := lockSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer exclusive()
	refused(false)
	refused(true)
}

var nodeLiterals = regexp.MustCompile("(?s)/\\*.*?\\*/|//[^\\r\\n]*|`(?:\\\\.|[^`\\\\])*`|'(?:\\\\.|[^'\\\\\\r\\n])*'|\"(?:\\\\.|[^\"\\\\\\r\\n])*\"")
var nodeDDL = regexp.MustCompile(`(?i)\b(?:CREATE\s+(?:(?:TEMP|TEMPORARY|UNIQUE|VIRTUAL)\s+)?|(?:ALTER|DROP)\s+)(?:TABLE|INDEX|TRIGGER|VIEW)\b`)

func TestBootMigrationsPinNodeSchemaSources(t *testing.T) {
	root := filepath.Join("..", "..", "src", "server")
	hash := sha256.New()
	var files int
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || filepath.Ext(path) != ".ts" {
			return err
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		included := false
		for _, literal := range nodeLiterals.FindAll(content, -1) {
			if literal[0] == '/' || !nodeDDL.Match(literal) {
				continue
			}
			fmt.Fprintf(hash, "%s\x00%s\x00", filepath.ToSlash(path), literal)
			included = true
		}
		if included {
			files++
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	got := fmt.Sprintf("%x", hash.Sum(nil))
	pinned, err := os.ReadFile(filepath.Join("migrations", "003-node-sources.sha256"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(pinned)) != got {
		t.Fatalf("Node schema source changed (%d files, digest %s); add a matching numbered Go migration and record the new source digest", files, got)
	}
}
