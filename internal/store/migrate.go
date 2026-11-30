package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
)

//go:embed migrations/001-node-boot.sql
var migration001 string

//go:embed migrations/002-reviewed-media-administration.sql
var migration002 string

//go:embed migrations/003-dvr-reviewed-scheduling.sql
var migration003 string

//go:embed migrations/004-first-use.sql
var migration004 string

const upgradeWithNode = "start the Node deployment from this Lantern release with LANTERN_SCHEMA_OWNER=node to upgrade the database, then stop it before starting lanternd"

func migrate(ctx context.Context, path string) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err == nil {
		if err := file.Close(); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrExist) {
		return err
	}
	db, err := sql.Open("sqlite", databaseURI(path, "rw"))
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	actual, err := schemaObjects(ctx, conn)
	if err != nil {
		return err
	}
	var mode string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil {
		return err
	}
	var version int
	if err := conn.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return err
	}
	if version != 0 {
		return fmt.Errorf("unsupported database user_version %d", version)
	}
	if len(actual) > 0 {
		if mode != "wal" {
			return fmt.Errorf("database journal mode is %s, expected WAL; %s", mode, upgradeWithNode)
		}
		if err := adoptSchema(ctx, actual); err != nil {
			return err
		}
	} else {
		if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode=WAL").Scan(&mode); err != nil {
			return err
		}
	}
	if mode != "wal" {
		return fmt.Errorf("could not initialize WAL journal mode (SQLite selected %s)", mode)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return err
	}
	for _, statement := range []string{"PRAGMA foreign_keys=ON", "PRAGMA synchronous=FULL"} {
		if _, err := conn.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if len(actual) == 0 {
		if err := applyBootMigrations(ctx, tx); err != nil {
			return err
		}
	}
	if err := applyFirstUseMigration(ctx, tx); err != nil {
		return err
	}
	return tx.Commit()
}

func applyFirstUseMigration(ctx context.Context, tx *sql.Tx) error {
	if _, err := tx.ExecContext(ctx, migration004); err != nil {
		return fmt.Errorf("migration 004: %w", err)
	}
	for _, setting := range []struct {
		key   string
		bytes int
	}{
		{"jellyfin-compat:server-id", 16},
		{"jellyfin-compat:signing-key", 32},
		{"media_lifecycle_instance", 16},
	} {
		value := make([]byte, setting.bytes)
		rand.Read(value)
		if _, err := tx.ExecContext(ctx, "INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)", setting.key, hex.EncodeToString(value)); err != nil {
			return fmt.Errorf("migration 004: seed %s: %w", setting.key, err)
		}
	}
	return nil
}

type migrationExecutor interface {
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func applyBootMigrations(ctx context.Context, db migrationExecutor) error {
	for _, migration := range []struct{ id, script string }{
		{"001", migration001}, {"002", migration002}, {"003", migration003},
	} {
		if _, err := db.ExecContext(ctx, migration.script); err != nil {
			return fmt.Errorf("migration %s: %w", migration.id, err)
		}
	}
	return nil
}

type schemaObject struct {
	kind       string
	name       string
	table      string
	definition string
}

func schemaObjects(ctx context.Context, conn *sql.Conn) ([]schemaObject, error) {
	rows, err := conn.QueryContext(ctx, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var objects []schemaObject
	for rows.Next() {
		var object schemaObject
		if err := rows.Scan(&object.kind, &object.name, &object.table, &object.definition); err != nil {
			return nil, err
		}
		objects = append(objects, object)
	}
	return objects, rows.Err()
}

func adoptSchema(ctx context.Context, actual []schemaObject) error {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return err
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := applyBootMigrations(ctx, conn); err != nil {
		return err
	}
	expected, err := schemaObjects(ctx, conn)
	if err != nil {
		return err
	}
	found := make(map[[2]string]schemaObject, len(actual))
	for _, object := range actual {
		found[[2]string{object.kind, object.name}] = object
	}
	for _, object := range expected {
		candidate := found[[2]string{object.kind, object.name}]
		if candidate == object {
			continue
		}
		if candidate.table == object.table && object.kind == "table" &&
			slices.Equal(tableDefinition(candidate.definition), tableDefinition(object.definition)) {
			continue
		}
		return fmt.Errorf("database is missing or has a different definition for %s %s; %s", object.kind, object.name, upgradeWithNode)
	}
	return nil
}

func tableDefinition(definition string) []string {
	open, close := strings.IndexByte(definition, '('), strings.LastIndexByte(definition, ')')
	if open < 0 || close < open {
		return []string{definition}
	}
	var parts []string
	start, depth := open+1, 0
	for i := start; i < close; i++ {
		switch definition[i] {
		case '\'', '"', '`', '[':
			end := definition[i]
			if end == '[' {
				end = ']'
			}
			i = quotedEnd(definition, i+1, end) - 1
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				parts = append(parts, strings.TrimSpace(definition[start:i]))
				start = i + 1
			}
		}
	}
	parts = append(parts, strings.TrimSpace(definition[start:close]))
	slices.Sort(parts)
	return append(parts, strings.TrimSpace(definition[close+1:]))
}
