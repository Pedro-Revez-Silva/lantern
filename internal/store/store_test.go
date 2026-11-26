package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"lantern/internal/store/storetest"
)

func openTest(t *testing.T) (*Store, *sql.DB) {
	t.Helper()
	path := storetest.NewDatabase(t)
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s, storetest.Raw(t, path)
}

func schemaOf(t *testing.T, raw *sql.DB) []string {
	t.Helper()
	rows, err := raw.Query("SELECT type || ' ' || name || ' ' || coalesce(sql, '') FROM sqlite_master ORDER BY rowid")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var entries []string
	for rows.Next() {
		var entry string
		if err := rows.Scan(&entry); err != nil {
			t.Fatal(err)
		}
		entries = append(entries, entry)
	}
	return entries
}

func userVersion(t *testing.T, raw *sql.DB) int {
	t.Helper()
	var version int
	if err := raw.QueryRow("PRAGMA user_version").Scan(&version); err != nil {
		t.Fatal(err)
	}
	return version
}

func TestOpenNeverCreatesADatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "absent.sqlite")
	if s, err := Open(path); err == nil {
		s.Close()
		t.Fatal("Open succeeded on a database file that does not exist")
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Open left a file behind: %v", err)
	}
}

func TestEveryConnectionUsesNodePragmas(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	for name, db := range map[string]*sql.DB{"read": s.read, "write": s.write} {
		var foreignKeys, busy, queryOnly int
		if err := db.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&foreignKeys); err != nil {
			t.Fatal(err)
		}
		if err := db.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busy); err != nil {
			t.Fatal(err)
		}
		if err := db.QueryRowContext(ctx, "PRAGMA query_only").Scan(&queryOnly); err != nil {
			t.Fatal(err)
		}
		if foreignKeys != 1 || busy != BusyTimeoutMillis {
			t.Errorf("%s connection: foreign_keys=%d busy_timeout=%d", name, foreignKeys, busy)
		}
		if want := map[string]int{"read": 1, "write": 0}[name]; queryOnly != want {
			t.Errorf("%s connection: query_only=%d, want %d", name, queryOnly, want)
		}
	}
	mode, err := s.JournalMode(ctx)
	if err != nil || mode != "wal" {
		t.Fatalf("journal mode %q, %v", mode, err)
	}
}

func schemaChanges(t *testing.T) []string {
	directory := t.TempDir()
	statements := []string{
		"CREATE TABLE go_table (a)",
		"create index go_index ON profiles(name)",
		"  -- leading comment\n CREATE TEMP TABLE go_temp (a)",
		"/* block */ CREATE VIEW go_view AS SELECT 1",
		"CREATE TRIGGER go_trigger AFTER INSERT ON profiles BEGIN SELECT 1; END",
		"ALTER TABLE profiles ADD COLUMN go_column TEXT",
		"DROP TABLE settings",
		"DROP INDEX account_sessions_account",
		"VACUUM",
		"VACUUM INTO '{{dir}}/copy.sqlite'",
		"REINDEX",
		"ANALYZE",
		"ATTACH DATABASE '{{dir}}/other.sqlite' AS other",
		"PRAGMA user_version = 7",
		"PRAGMA journal_mode = DELETE",
		"PRAGMA writable_schema = ON",
		"SELECT 1; DROP TABLE settings",
		"SELECT 1; SELECT 2",
	}
	for i, statement := range statements {
		statements[i] = strings.ReplaceAll(statement, "{{dir}}", directory)
	}
	return statements
}

func TestTheStatementGuardRefusesSchemaChanges(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	before, version := schemaOf(t, raw), userVersion(t, raw)
	for _, statement := range schemaChanges(t) {
		attempts := map[string]error{
			"Query":              func() error { rows, err := s.Query(ctx, statement); closeRows(rows); return err }(),
			"QueryRow":           s.QueryRow(ctx, statement).Scan(new(any)),
			"ExecWithoutWaiting": s.ExecWithoutWaiting(ctx, statement),
			"Tx.Exec": s.Write(ctx, func(tx *Tx) error {
				_, err := tx.Exec(ctx, statement)
				return err
			}),
		}
		for path, err := range attempts {
			if !errors.Is(err, ErrSchemaChange) {
				t.Errorf("%s(%q): %v, want ErrSchemaChange", path, statement, err)
			}
		}
	}
	if after := schemaOf(t, raw); !slices.Equal(before, after) || userVersion(t, raw) != version {
		t.Fatal("the schema changed")
	}
}

func closeRows(rows *sql.Rows) {
	if rows != nil {
		rows.Close()
	}
}

func TestTheGuardLetsOrdinaryStatementsThrough(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	var text string
	if err := s.QueryRow(ctx, "SELECT 'a; DROP TABLE settings' -- trailing ;").Scan(&text); err != nil {
		t.Fatal(err)
	}
	if text != "a; DROP TABLE settings" {
		t.Fatalf("got %q", text)
	}
	err := s.Write(ctx, func(tx *Tx) error {
		_, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('go-test', 'created; dropped');")
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestTheAuthorizerRefusesSchemaChangesEvenPastTheGuard(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	before, version := schemaOf(t, raw), userVersion(t, raw)
	refusedByEngine := 0
	statements := schemaChanges(t)
	for _, statement := range statements {
		for name, db := range map[string]*sql.DB{"read": s.read, "write": s.write} {
			_, err := db.ExecContext(ctx, statement)
			if err == nil && !strings.HasPrefix(statement, "VACUUM") && !strings.HasPrefix(statement, "SELECT") {
				t.Errorf("%s connection ran %q", name, statement)
			}
			if err != nil {
				refusedByEngine++
			}
		}
	}
	if refusedByEngine == 0 {
		t.Fatal("the authorizer refused nothing")
	}
	if after := schemaOf(t, raw); !slices.Equal(before, after) || userVersion(t, raw) != version {
		t.Fatal("the schema changed")
	}
}

func TestReadConnectionsCannotWrite(t *testing.T) {
	s, _ := openTest(t)
	_, err := s.read.ExecContext(context.Background(), "INSERT INTO settings (key, value) VALUES ('x', 'y')")
	if err == nil {
		t.Fatal("a read connection wrote a row")
	}
}

func TestWriteHoldsTheWriteLockForTheWholeTransaction(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	other, err := raw.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	storetest.ExecConn(t, other, "PRAGMA busy_timeout = 0")
	err = s.Write(ctx, func(tx *Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('held', '1')"); err != nil {
			return err
		}
		_, err := other.ExecContext(ctx, "BEGIN IMMEDIATE")
		if !IsBusy(err) {
			return errors.Join(errors.New("another connection took the write lock during a Go write"), err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestWriteRollsBackWhenTheWorkFails(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	failure := errors.New("refused")
	err := s.Write(ctx, func(tx *Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('rolled-back', '1')"); err != nil {
			return err
		}
		return failure
	})
	if !errors.Is(err, failure) {
		t.Fatalf("got %v", err)
	}
	var count int
	if err := raw.QueryRow("SELECT COUNT(*) FROM settings WHERE key='rolled-back'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("count %d, %v", count, err)
	}
}

func TestExecWithoutWaitingNeverWaitsForAnotherWriter(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	other, err := raw.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	storetest.ExecConn(t, other, "BEGIN IMMEDIATE")
	started := time.Now()
	err = s.ExecWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'")
	if !errors.Is(err, ErrBusy) {
		t.Fatalf("got %v, want ErrBusy", err)
	}
	if waited := time.Since(started); waited > time.Second {
		t.Fatalf("waited %s for the other writer", waited)
	}
	storetest.ExecConn(t, other, "ROLLBACK")
	var busy int
	if err := s.write.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busy); err != nil || busy != BusyTimeoutMillis {
		t.Fatalf("busy_timeout was not restored: %d %v", busy, err)
	}
	if err := s.ExecWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'"); err != nil {
		t.Fatal(err)
	}
}

func TestExecWithoutWaitingSkipsWhileAGoWriteRuns(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	err := s.Write(ctx, func(*Tx) error {
		if err := s.ExecWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'"); !errors.Is(err, ErrBusy) {
			return errors.Join(errors.New("ExecWithoutWaiting ran during a Go write"), err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestMissingReportsTablesAndColumns(t *testing.T) {
	s, _ := openTest(t)
	missing, err := s.Missing(context.Background(), []Table{
		{Name: "profiles", Columns: []string{"id", "preferences", "go_only"}},
		{Name: "lazily_created_by_node"},
		{Name: "devices", Columns: []string{"token"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"column profiles.go_only", "table lazily_created_by_node"}
	if !slices.Equal(missing, want) {
		t.Fatalf("got %q, want %q", missing, want)
	}
	if _, err := s.Missing(context.Background(), []Table{{Name: "profiles); DROP TABLE settings; --"}}); err == nil {
		t.Fatal("a table name with SQL in it was accepted")
	}
}

func TestValuesFollowNodeSQLiteMapping(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	var number, text, blob, null Value
	if err := s.QueryRow(ctx, "SELECT 14, CAST(x'41ff42' AS TEXT), x'0102', NULL").Scan(&number, &text, &blob, &null); err != nil {
		t.Fatal(err)
	}
	if number.JS() != 14.0 || text.JS() != "A\uFFFDB" || !null.IsNull() || null.Truthy() || !blob.Truthy() {
		t.Fatalf("got %#v %#v %#v %#v", number.JS(), text.JS(), blob.JS(), null.JS())
	}
	var tooLarge Value
	if err := s.QueryRow(ctx, "SELECT 9007199254740993").Scan(&tooLarge); err == nil {
		t.Fatal("an integer beyond 2^53 was accepted; node:sqlite throws ERR_OUT_OF_RANGE")
	}
}

func TestBackToBackGoWritesLeaveRoomForAnotherProcess(t *testing.T) {
	s, raw := openTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var writers sync.WaitGroup
	for range 4 {
		writers.Add(1)
		go func() {
			defer writers.Done()
			for ctx.Err() == nil {
				_ = s.Write(ctx, func(tx *Tx) error {
					_, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('go', '1') ON CONFLICT(key) DO UPDATE SET value=value+1")
					return err
				})
			}
		}()
	}
	other, err := raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	storetest.ExecConn(t, other, "PRAGMA busy_timeout = 5000")
	for i := range 10 {
		started := time.Now()
		if _, err := other.ExecContext(context.Background(), "INSERT INTO settings (key, value) VALUES (?, 'node')", fmt.Sprintf("other-%d", i)); err != nil {
			t.Fatalf("write %d from another connection failed after %s: %v", i, time.Since(started), err)
		}
		if waited := time.Since(started); waited > time.Second {
			t.Fatalf("write %d from another connection waited %s", i, waited)
		}
	}
	cancel()
	writers.Wait()
}

func TestWritesAreSpacedByTheReleaseGap(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	var commits []time.Time
	for range 3 {
		if err := s.Write(ctx, func(*Tx) error { return nil }); err != nil {
			t.Fatal(err)
		}
		commits = append(commits, time.Now())
	}
	for i := 1; i < len(commits); i++ {
		if gap := commits[i].Sub(commits[i-1]); gap < ReleaseGap {
			t.Fatalf("writes %d and %d were %s apart", i, i+1, gap)
		}
	}
}
