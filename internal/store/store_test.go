package store

import (
	"bytes"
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

	"lantern/internal/jsjson"
	"lantern/internal/store/storetest"
	"modernc.org/sqlite"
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

func setting(t *testing.T, s *Store, db *sql.DB, pragma string) int64 {
	t.Helper()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	rows, err := s.controlRows(context.Background(), conn, "PRAGMA "+pragma)
	if err != nil || len(rows) != 1 {
		t.Fatalf("PRAGMA %s: %v %v", pragma, rows, err)
	}
	value, _ := rows[0][0].(int64)
	return value
}

func TestEveryConnectionUsesNodePragmas(t *testing.T) {
	s, _ := openTest(t)
	for name, db := range map[string]*sql.DB{"read": s.read, "write": s.write} {
		if foreignKeys, busy := setting(t, s, db, "foreign_keys"), setting(t, s, db, "busy_timeout"); foreignKeys != 1 || busy != BusyTimeoutMillis {
			t.Errorf("%s connection: foreign_keys=%d busy_timeout=%d", name, foreignKeys, busy)
		}
		if want := map[string]int64{"read": 1, "write": 0}[name]; setting(t, s, db, "query_only") != want {
			t.Errorf("%s connection: query_only is not %d", name, want)
		}
	}
	mode, err := s.JournalMode(context.Background())
	if err != nil || mode != "wal" {
		t.Fatalf("journal mode %q, %v", mode, err)
	}
}

func refusedStatements(t *testing.T) []string {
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
		"DETACH DATABASE other",
		"PRAGMA user_version = 7",
		"PRAGMA journal_mode = DELETE",
		"PRAGMA writable_schema = ON",
		"PRAGMA query_only = 0",
		"PRAGMA query_only",
		"PRAGMA foreign_keys = OFF",
		"PRAGMA busy_timeout = 0",
		"PRAGMA table_info(profiles)",
		"EXPLAIN PRAGMA query_only=0",
		"EXPLAIN PRAGMA busy_timeout=0",
		"EXPLAIN SELECT 1",
		"EXPLAIN QUERY PLAN SELECT 1",
		"BEGIN",
		"BEGIN IMMEDIATE",
		"COMMIT",
		"END",
		"ROLLBACK",
		"SAVEPOINT caller",
		"RELEASE caller",
		"VALUES (1)",
		"REPLACE INTO settings (key, value) VALUES ('replace', '1')",
		"SELECT 1; DROP TABLE settings",
		"SELECT 1; SELECT 2",
	}
	for i, statement := range statements {
		statements[i] = strings.ReplaceAll(statement, "{{dir}}", directory)
	}
	return statements
}

func TestTheStatementGuardAdmitsOnlyOneDataStatement(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	before, version := schemaOf(t, raw), userVersion(t, raw)
	for _, statement := range refusedStatements(t) {
		var inRead, inWrite, inWriteQuery error
		if err := s.Read(ctx, func(tx *ReadTx) error {
			inRead = tx.QueryRow(ctx, statement).Scan(new(any))
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if err := s.Write(ctx, func(tx *Tx) error {
			_, inWrite = tx.Exec(ctx, statement)
			inWriteQuery = tx.QueryRow(ctx, statement).Scan(new(any))
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(ReleaseGap)
		attempts := map[string]error{
			"Query":                       func() error { rows, err := s.Query(ctx, statement); closeRows(rows); return err }(),
			"QueryRow":                    s.QueryRow(ctx, statement).Scan(new(any)),
			"ExecEphemeralWithoutWaiting": s.ExecEphemeralWithoutWaiting(ctx, statement),
			"ReadTx.QueryRow":             inRead,
			"Tx.Exec":                     inWrite,
			"Tx.QueryRow":                 inWriteQuery,
		}
		for path, err := range attempts {
			if !errors.Is(err, ErrRefusedStatement) {
				t.Errorf("%s(%q): %v, want ErrRefusedStatement", path, statement, err)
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
	var counted int
	if err := s.QueryRow(ctx, "WITH n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<3) SELECT COUNT(*) FROM n").Scan(&counted); err != nil || counted != 3 {
		t.Fatalf("WITH: %d %v", counted, err)
	}
	err := s.Write(ctx, func(tx *Tx) error {
		statements := []string{
			"INSERT INTO settings (key, value) VALUES ('go-test', 'created; dropped');",
			"WITH v AS (SELECT 'with') UPDATE settings SET value=(SELECT * FROM v) WHERE key='go-test'",
			"DELETE FROM settings WHERE key='nothing'",
			"INSERT OR REPLACE INTO settings (key, value) VALUES ('go-test', 'replaced')",
		}
		for _, statement := range statements {
			if _, err := tx.Exec(ctx, statement); err != nil {
				return fmt.Errorf("%s: %w", statement, err)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func inTransaction(t *testing.T, s *Store, db *sql.DB) bool {
	t.Helper()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := s.control(context.Background(), conn, "BEGIN"); err != nil {
		return true
	}
	if err := s.control(context.Background(), conn, "ROLLBACK"); err != nil {
		t.Fatal(err)
	}
	return false
}

func TestTheAuthorizerRefusesControlAndSchemaStatementsEvenPastTheGuard(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	before, version := schemaOf(t, raw), userVersion(t, raw)
	for _, statement := range refusedStatements(t) {
		for name, db := range map[string]*sql.DB{"read": s.read, "write": s.write} {
			_, err := db.ExecContext(ctx, statement)
			ranOnlySelects := statement == "SELECT 1; SELECT 2" || statement == "VALUES (1)" || statement == "EXPLAIN SELECT 1" ||
				statement == "EXPLAIN QUERY PLAN SELECT 1" || (name == "write" && strings.HasPrefix(statement, "REPLACE"))
			if err == nil && !ranOnlySelects {
				t.Errorf("%s connection ran %q", name, statement)
			}
		}
	}
	for name, db := range map[string]*sql.DB{"read": s.read, "write": s.write} {
		if setting(t, s, db, "foreign_keys") != 1 || setting(t, s, db, "busy_timeout") != BusyTimeoutMillis {
			t.Errorf("%s connection settings changed", name)
		}
		if inTransaction(t, s, db) {
			t.Errorf("a %s connection was left inside a transaction", name)
		}
	}
	if setting(t, s, s.read, "query_only") != 1 {
		t.Fatal("EXPLAIN PRAGMA query_only=0 or another statement turned off the read pool's protection")
	}
	if _, err := s.read.ExecContext(ctx, "INSERT INTO settings (key, value) VALUES ('after', '1')"); err == nil {
		t.Fatal("a read connection wrote a row")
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

func TestIndexColumnsUsesControlledSchemaInspection(t *testing.T) {
	path := storetest.NewDatabase(t)
	raw := storetest.Raw(t, path)
	ctx := t.Context()
	if _, err := raw.Exec("CREATE INDEX test_settings_index ON settings(value,key)"); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	err = s.Read(ctx, func(tx *ReadTx) error {
		got, err := tx.IndexColumns(ctx, "test_settings_index")
		if err != nil || !slices.Equal(got, []string{"value", "key"}) {
			t.Fatalf("index metadata %v: %v", got, err)
		}
		if _, err := tx.IndexColumns(ctx, "test_settings_index); PRAGMA query_only=0"); err == nil {
			t.Fatal("index name accepted a second statement")
		}
		var number int
		if err := tx.QueryRow(ctx, "SELECT seqno FROM pragma_index_info('test_settings_index')").Scan(&number); err == nil {
			t.Fatal("a normal query ran an index pragma")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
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

func TestAfterCommitRunsOnlyOnceTheTransactionIsDurable(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	failure := errors.New("refused")
	var calls []string
	err := s.Write(ctx, func(tx *Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('after-commit-refused', '1')"); err != nil {
			return err
		}
		tx.AfterCommit(func() { calls = append(calls, "refused") })
		return failure
	})
	if !errors.Is(err, failure) || len(calls) != 0 {
		t.Fatalf("a rolled back write ran its commit work: %v %v", err, calls)
	}
	err = s.Write(ctx, func(tx *Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('after-commit-kept', '1')"); err != nil {
			return err
		}
		tx.AfterCommit(nil)
		tx.AfterCommit(func() {
			var count int
			if err := raw.QueryRow("SELECT COUNT(*) FROM settings WHERE key='after-commit-kept'").Scan(&count); err != nil || count != 1 {
				calls = append(calls, "uncommitted")
				return
			}
			calls = append(calls, "first")
		})
		tx.AfterCommit(func() { calls = append(calls, "second") })
		if len(calls) != 0 {
			t.Fatalf("commit work ran inside the transaction: %v", calls)
		}
		return nil
	})
	if err != nil || len(calls) != 2 || calls[0] != "first" || calls[1] != "second" {
		t.Fatalf("committed write: %v %v", err, calls)
	}
}

func TestExecEphemeralWithoutWaitingNeverWaitsForAnotherWriter(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	other, err := raw.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	storetest.ExecConn(t, other, "BEGIN IMMEDIATE")
	started := time.Now()
	err = s.ExecEphemeralWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'")
	if !errors.Is(err, ErrBusy) {
		t.Fatalf("got %v, want ErrBusy", err)
	}
	if waited := time.Since(started); waited > time.Second {
		t.Fatalf("waited %s for the other writer", waited)
	}
	storetest.ExecConn(t, other, "ROLLBACK")
	if busy := setting(t, s, s.write, "busy_timeout"); busy != BusyTimeoutMillis {
		t.Fatalf("busy_timeout was not restored: %d", busy)
	}
	if err := s.ExecEphemeralWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'"); err != nil {
		t.Fatal(err)
	}
}

func TestExecEphemeralWithoutWaitingSkipsWhileAGoWriteRuns(t *testing.T) {
	s, _ := openTest(t)
	ctx := context.Background()
	err := s.Write(ctx, func(*Tx) error {
		if err := s.ExecEphemeralWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'"); !errors.Is(err, ErrBusy) {
			return errors.Join(errors.New("ExecEphemeralWithoutWaiting ran during a Go write"), err)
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
	if number.JS() != 14.0 || text.JS() != "A\uFFFDB" || !null.IsNull() || null.Truthy() || !blob.Truthy() || !bytes.Equal(blob.JS().(jsjson.Uint8Array), []byte{1, 2}) {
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

func TestQueuedWritesRunAsBurstsInArrivalOrderWithAWindowBetween(t *testing.T) {
	path := storetest.NewDatabase(t)
	fairness := Fairness{Window: 25 * time.Millisecond, BurstWrites: 4, BurstHeld: time.Second}
	s, err := OpenWith(path, Limits{WriteWait: 5 * time.Second, WriteQueue: 64, Fairness: fairness})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	ctx := context.Background()
	hold, held := make(chan struct{}), make(chan struct{})
	go s.Write(ctx, func(*Tx) error {
		close(held)
		<-hold
		return nil
	})
	<-held
	const queued = 8
	var mu sync.Mutex
	var order []int
	var starts []time.Time
	var writers sync.WaitGroup
	for i := range queued {
		writers.Add(1)
		go func() {
			defer writers.Done()
			s.Write(ctx, func(*Tx) error {
				mu.Lock()
				order = append(order, i)
				starts = append(starts, time.Now())
				mu.Unlock()
				return nil
			})
		}()
		for s.waiting.Load() != int64(i+1) {
			time.Sleep(time.Millisecond)
		}
	}
	close(hold)
	writers.Wait()
	for i, got := range order {
		if got != i {
			t.Fatalf("writers ran in order %v; a later arrival overtook a waiting one", order)
		}
	}
	for i := 1; i < queued; i++ {
		gap := starts[i].Sub(starts[i-1])
		window := i%fairness.BurstWrites == fairness.BurstWrites-1
		if window && gap < fairness.Window {
			t.Fatalf("write %d followed a full burst after %s, within the %s window", i+1, gap, fairness.Window)
		}
		if !window && gap >= fairness.Window {
			t.Fatalf("write %d inside a burst waited %s", i+1, gap)
		}
	}
}

func TestAWriteThatNobodyQueuedBehindIsFollowedByTheWholeWindow(t *testing.T) {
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

func TestAPanickingWriteRollsBackAndFreesTheWriter(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("the panic did not reach the caller")
			}
		}()
		_ = s.Write(ctx, func(tx *Tx) error {
			if _, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('panicked', '1')"); err != nil {
				return err
			}
			panic("handler bug")
		})
	}()
	done := make(chan error, 1)
	go func() {
		done <- s.Write(ctx, func(tx *Tx) error {
			_, err := tx.Exec(ctx, "INSERT INTO settings (key, value) VALUES ('after-panic', '1')")
			return err
		})
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the next write is still waiting for the writer connection")
	}
	var panicked, after int
	if err := raw.QueryRow("SELECT (SELECT COUNT(*) FROM settings WHERE key='panicked'), (SELECT COUNT(*) FROM settings WHERE key='after-panic')").Scan(&panicked, &after); err != nil {
		t.Fatal(err)
	}
	if panicked != 0 || after != 1 {
		t.Fatalf("panicked row %d, later row %d", panicked, after)
	}
}

func TestACancelledActivityTouchStillRestoresTheBusyTimeout(t *testing.T) {
	s, _ := openTest(t)
	ctx, cancel := context.WithCancel(context.Background())
	watch := observer(func(action sqlite.AuthorizerActionCode, first, second string) {
		if action == sqlite.AuthPragma && first == "busy_timeout" && second == "0" {
			cancel()
		}
	})
	s.observed.Store(&watch)
	err := s.ExecEphemeralWithoutWaiting(ctx, "UPDATE settings SET value='x' WHERE key='none'")
	s.observed.Store(nil)
	if err == nil {
		t.Fatal("the cancelled touch reported success")
	}
	if busy := setting(t, s, s.write, "busy_timeout"); busy != BusyTimeoutMillis {
		t.Fatalf("the writer was left with busy_timeout=%d", busy)
	}
}

func TestReadSeesOneSnapshot(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	storetest.Exec(t, raw, "INSERT INTO settings (key, value) VALUES ('snapshot', 'before')")
	var first, second string
	err := s.Read(ctx, func(tx *ReadTx) error {
		if err := tx.QueryRow(ctx, "SELECT value FROM settings WHERE key='snapshot'").Scan(&first); err != nil {
			return err
		}
		storetest.Exec(t, raw, "UPDATE settings SET value='after' WHERE key='snapshot'")
		return tx.QueryRow(ctx, "SELECT value FROM settings WHERE key='snapshot'").Scan(&second)
	})
	if err != nil {
		t.Fatal(err)
	}
	if first != "before" || second != "before" {
		t.Fatalf("one read transaction saw %q then %q", first, second)
	}
}

func TestTheWriteQueueIsBounded(t *testing.T) {
	path := storetest.NewDatabase(t)
	s, err := OpenWith(path, Limits{WriteWait: 300 * time.Millisecond, WriteQueue: 2, Fairness: DefaultFairness})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	holding, releaseHolder := make(chan struct{}), make(chan struct{})
	go s.Write(ctx, func(*Tx) error {
		close(holding)
		<-releaseHolder
		return nil
	})
	<-holding
	type outcome struct {
		err    error
		waited time.Duration
	}
	results := make(chan outcome, 3)
	for range 3 {
		go func() {
			started := time.Now()
			err := s.Write(ctx, func(*Tx) error { return nil })
			results <- outcome{err, time.Since(started)}
		}()
	}
	var quick, timedOut int
	for range 3 {
		result := <-results
		if !errors.Is(result.err, ErrOverloaded) {
			t.Fatalf("a queued write returned %v", result.err)
		}
		switch {
		case result.waited < 100*time.Millisecond:
			quick++
		case result.waited >= 300*time.Millisecond && result.waited < 2*time.Second:
			timedOut++
		}
	}
	close(releaseHolder)
	if quick != 1 || timedOut != 2 {
		t.Fatalf("%d refused at once and %d after the wait; want 1 and 2", quick, timedOut)
	}
	time.Sleep(ReleaseGap)
	if err := s.Write(ctx, func(*Tx) error { return nil }); err != nil {
		t.Fatalf("the store did not recover: %v", err)
	}
}
