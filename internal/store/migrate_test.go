package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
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

func TestSchemaMigrationCompletesNodeBootAndPreservesFirstUseState(t *testing.T) {
	ctx := t.Context()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA journal_mode=WAL"); err != nil {
		t.Fatal(err)
	}
	if err := applyBootMigrations(ctx, db); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`
		INSERT INTO settings VALUES ('jellyfin-compat:server-id','0123456789abcdef0123456789abcdef');
		INSERT INTO accounts (id,username,name,password) VALUES ('old','house','House','fixture');
	`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	_, release, err := PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	db, err = sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var id, signingKey, account, policy string
	err = db.QueryRow(`SELECT
		(SELECT value FROM settings WHERE key='jellyfin-compat:server-id'),
		(SELECT value FROM settings WHERE key='jellyfin-compat:signing-key'),
		(SELECT name FROM accounts WHERE id='old'),
		(SELECT state FROM recording_lifecycle_policy WHERE id='recordings')`).Scan(&id, &signingKey, &account, &policy)
	if err != nil {
		t.Fatal(err)
	}
	if id != "0123456789abcdef0123456789abcdef" || account != "House" || policy != "off" {
		t.Fatal("first-use migration changed existing state or failed to initialize the policy")
	}
	if !regexp.MustCompile(`^[0-9a-f]{64}$`).MatchString(signingKey) {
		t.Fatal("Jellyfin signing key is not 32 lowercase hex-encoded bytes")
	}
}

func TestSchemaMigrationRollsBackAnUnsupportedDatabase(t *testing.T) {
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
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	_, release, err := PrepareSchema(ctx, path, true)
	if err == nil {
		release()
		t.Fatal("an old database was adopted")
	}
	if !strings.Contains(err.Error(), "can_request") {
		t.Fatalf("unrecognized schema did not fail closed: %s", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("the failed upgrade changed the original database")
	}
}

func TestSchemaAdoptionUpgradesAnEarlierGoBoot(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("PRAGMA journal_mode=WAL;" + migration001); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	_, release, err := PrepareSchema(ctx, path, true)
	if err != nil {
		t.Fatal(err)
	}
	release()
	db, err = sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var count int
	if err := db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN
		('combined_episode_conversions','dvr_tuner_policy_previews','jellyfin_compat_devices')`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 3 {
		t.Fatalf("upgrade created %d of the three tested tables", count)
	}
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
var nodeSeeds = regexp.MustCompile(`(?i)\b(?:INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+(?:settings|account_sessions|request_events)\b|UPDATE\s+\$\{table\}\s+SET\s+can_record\b)`)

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
			if literal[0] == '/' || (!nodeDDL.Match(literal) && !nodeSeeds.Match(literal)) {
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
	pinned, err := os.ReadFile(filepath.Join("migrations", "005-node-sources.sha256"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(pinned)) != got {
		t.Fatalf("Node schema source changed (%d files, digest %s); add a matching numbered Go migration and record the new source digest", files, got)
	}
}

func TestSchemaOwnerSurvivesSidecarRemoval(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	_, release, err := PrepareSchema(t.Context(), path, true)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if err := os.Remove(path + ".schema-lock"); err != nil {
		t.Fatal(err)
	}
	for _, owner := range []bool{true, false} {
		if _, second, err := PrepareSchema(t.Context(), path, owner); err == nil {
			second()
			t.Errorf("schema contender with exclusive=%t acquired ownership", owner)
		}
	}
	release()
	_, next, err := PrepareSchema(t.Context(), path, true)
	if err != nil {
		t.Fatal(err)
	}
	next()
}

var (
	legacySQLMigrations = map[string]bool{
		"001-node-boot.sql":                     true,
		"002-reviewed-media-administration.sql": true,
		"003-dvr-reviewed-scheduling.sql":       true,
		"004-first-use.sql":                     true,
		"005-legacy-columns.sql":                true,
	}
	legacyDigestPattern    = regexp.MustCompile(`^00[1-5]-[a-z0-9]+(?:-[a-z0-9]+)*\.sha256$`)
	timestampSQLPattern    = regexp.MustCompile(`^(\d{14})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sql$`)
	timestampDigestPattern = regexp.MustCompile(`^(\d{14})-([a-z0-9]+(?:-[a-z0-9]+)*)\.sha256$`)
)

func validMigrationTimestamp(prefix string) bool {
	parsed, err := time.Parse("20060102150405", prefix)
	return err == nil && parsed.Year() >= 2026 && parsed.Format("20060102150405") == prefix
}

type migrationEntry struct {
	name  string
	isDir bool
}

func validateMigrationDir(entries []migrationEntry, embedded map[string]bool) []string {
	var problems []string
	sqlPrefixes := map[string]string{}
	shaPrefixes := map[string]string{}
	sorted := slices.Clone(entries)
	slices.SortFunc(sorted, func(a, b migrationEntry) int {
		return strings.Compare(a.name, b.name)
	})
	for _, entry := range sorted {
		name := entry.name
		if entry.isDir {
			problems = append(problems, fmt.Sprintf("unexpected subdirectory in migrations: %s", name))
			continue
		}
		switch {
		case strings.HasSuffix(name, ".sql"):
			var prefix string
			if legacySQLMigrations[name] {
				prefix = name[:3]
			} else if match := timestampSQLPattern.FindStringSubmatch(name); match != nil && validMigrationTimestamp(match[1]) {
				prefix = match[1]
			} else {
				problems = append(problems, fmt.Sprintf("invalid migration filename %s: use YYYYMMDDHHMMSS-slug.sql", name))
				continue
			}
			if prev, exists := sqlPrefixes[prefix]; exists {
				problems = append(problems, fmt.Sprintf("duplicate SQL migration prefix %s: %s and %s", prefix, prev, name))
			} else {
				sqlPrefixes[prefix] = name
			}
			if !embedded["migrations/"+name] {
				problems = append(problems, fmt.Sprintf("unreferenced SQL migration %s", name))
			}
		case strings.HasSuffix(name, ".sha256"):
			var prefix string
			if legacyDigestPattern.MatchString(name) {
				prefix = name[:3]
			} else if match := timestampDigestPattern.FindStringSubmatch(name); match != nil && validMigrationTimestamp(match[1]) {
				prefix = match[1]
			} else {
				problems = append(problems, fmt.Sprintf("invalid digest filename %s: use YYYYMMDDHHMMSS-slug.sha256", name))
				continue
			}
			if prev, exists := shaPrefixes[prefix]; exists {
				problems = append(problems, fmt.Sprintf("duplicate digest prefix %s: %s and %s", prefix, prev, name))
			} else {
				shaPrefixes[prefix] = name
			}
		default:
			problems = append(problems, fmt.Sprintf("unexpected file in migrations: %s", name))
		}
	}
	return problems
}

func TestMigrationFilesHaveUniqueOrderedPrefixesAndAreReferenced(t *testing.T) {
	dirEntries, err := os.ReadDir("migrations")
	if err != nil {
		t.Fatal(err)
	}
	var entries []migrationEntry
	for _, entry := range dirEntries {
		entries = append(entries, migrationEntry{name: entry.Name(), isDir: entry.IsDir()})
	}
	out, err := exec.Command("go", "list", "-json", ".").Output()
	if err != nil {
		t.Fatalf("go list -json .: %v", err)
	}
	var pkg struct {
		EmbedFiles []string `json:"EmbedFiles"`
	}
	if err := json.Unmarshal(out, &pkg); err != nil {
		t.Fatal(err)
	}
	embedded := make(map[string]bool, len(pkg.EmbedFiles))
	for _, file := range pkg.EmbedFiles {
		embedded[filepath.ToSlash(file)] = true
	}
	if problems := validateMigrationDir(entries, embedded); len(problems) > 0 {
		t.Fatalf("migration validation failed:\n%s", strings.Join(problems, "\n"))
	}
}

func TestValidateMigrationDirRejectsCollisionsBadNamesAndOrphans(t *testing.T) {
	validEmbedded := map[string]bool{
		"migrations/001-node-boot.sql":            true,
		"migrations/20261222091500-add-index.sql": true,
	}
	validEntries := []migrationEntry{
		{name: "001-node-boot.sql"},
		{name: "001-node-sources.sha256"},
		{name: "20261222091500-add-index.sql"},
	}
	if problems := validateMigrationDir(validEntries, validEmbedded); len(problems) != 0 {
		t.Fatalf("unexpected problems: %v", problems)
	}
	badEmbedded := map[string]bool{
		"migrations/006-collide.sql":             true,
		"migrations/20261222091500-a.sql":        true,
		"migrations/20261222091500-b.sql":        true,
		"migrations/20260230120000-bad-date.sql": true,
	}
	badEntries := []migrationEntry{
		{name: "006-collide.sql"},
		{name: "20261222091500-a.sql"},
		{name: "20261222091500-b.sql"},
		{name: "20260230120000-bad-date.sql"},
		{name: "20261222100000-orphan.sql"},
		{name: "stray.txt"},
		{name: "nested", isDir: true},
	}
	problems := validateMigrationDir(badEntries, badEmbedded)
	joined := strings.Join(problems, "\n")
	for _, want := range []string{
		"006-collide.sql",
		"duplicate SQL migration prefix 20261222091500",
		"20260230120000-bad-date.sql",
		"unreferenced SQL migration 20261222100000-orphan.sql",
		"stray.txt",
		"unexpected subdirectory in migrations: nested",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("missing expected error %q in:\n%s", want, joined)
		}
	}
}
