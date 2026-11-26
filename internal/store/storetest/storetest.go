package storetest

import (
	"context"
	"database/sql"
	_ "embed"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

//go:generate go run ./schemadump -out testdata/schema.sql -lazy testdata/lazy-schema.sql

//go:embed testdata/schema.sql
var NodeSchema string

//go:embed testdata/lazy-schema.sql
var NodeFirstUseSchema string

func NewDatabase(t testing.TB) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "lantern.sqlite")
	db := Raw(t, path)
	for _, statement := range []string{"PRAGMA journal_mode = WAL", "BEGIN", NodeSchema, "COMMIT"} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("building the test database from Node's schema: %v", err)
		}
	}
	return path
}

func Raw(t testing.TB, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func Exec(t testing.TB, db *sql.DB, statement string, args ...any) {
	t.Helper()
	if _, err := db.Exec(statement, args...); err != nil {
		t.Fatalf("%s: %v", statement, err)
	}
}

func ExecConn(t testing.TB, conn *sql.Conn, statement string, args ...any) {
	t.Helper()
	if _, err := conn.ExecContext(context.Background(), statement, args...); err != nil {
		t.Fatalf("%s: %v", statement, err)
	}
}

func CreateFirstUseTables(t testing.TB, db *sql.DB) {
	t.Helper()
	for _, statement := range []string{"BEGIN", NodeFirstUseSchema, "COMMIT"} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatalf("creating the tables Node makes on first use: %v", err)
		}
	}
}
