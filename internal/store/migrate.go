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
	"regexp"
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

func migrate(ctx context.Context, path string) (result error) {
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

	if _, err := conn.ExecContext(ctx, "PRAGMA locking_mode=EXCLUSIVE"); err != nil {
		return err
	}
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
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if original := info.Mode().Perm(); original != 0o600 {
		if err := os.Chmod(path, 0o600); err != nil {
			return err
		}
		defer func() {
			if result != nil {
				result = errors.Join(result, os.Chmod(path, original))
			}
		}()
	}
	if original := mode; original != "wal" {
		if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode=WAL").Scan(&mode); err != nil {
			return err
		}
		if mode != "wal" {
			return fmt.Errorf("could not initialize WAL journal mode (SQLite selected %s)", mode)
		}
		defer func() {
			if result != nil {
				var restored string
				err := conn.QueryRowContext(context.WithoutCancel(ctx), "PRAGMA journal_mode="+original).Scan(&restored)
				if err == nil && restored != original {
					err = fmt.Errorf("could not restore SQLite journal mode %s (SQLite selected %s)", original, restored)
				}
				result = errors.Join(result, err)
			}
		}()
	}
	var foreignKeys = "PRAGMA foreign_keys=ON"
	if needsLegacyRebuild(actual) {
		foreignKeys = "PRAGMA foreign_keys=OFF"
	}
	for _, statement := range []string{foreignKeys, "PRAGMA synchronous=FULL"} {
		if _, err := conn.ExecContext(ctx, statement); err != nil {
			return err
		}
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	expected, err := completeSchema(ctx)
	if err != nil {
		return err
	}
	if err := upgradeSchema(ctx, tx, actual, expected); err != nil {
		return err
	}
	if err := validateSchemaMarkers(ctx, tx); err != nil {
		return err
	}
	if err := applyFirstUseMigration(ctx, tx); err != nil {
		return err
	}
	if err := migrate006LegacyTVPermission(ctx, tx, actual); err != nil {
		return fmt.Errorf("migration 006: %w", err)
	}
	if err := validateSchema(ctx, tx, expected); err != nil {
		return err
	}
	return tx.Commit()
}

func applyFirstUseMigration(ctx context.Context, tx *sql.Tx) error {
	if err := applyGuardedColumns(ctx, tx, migration004); err != nil {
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

type migrationQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type migrationConnection interface {
	migrationExecutor
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

var columnAddition = regexp.MustCompile(`(?m)^ALTER TABLE ([a-z_]+) ADD COLUMN ([a-z_]+) [^\n]+;`)

func validateSchemaMarkers(ctx context.Context, tx *sql.Tx) error {
	var key string
	err := tx.QueryRowContext(ctx, `SELECT key FROM settings WHERE value <> '1' AND key IN (
		'recording_orphan_purge_schema','recording_orphan_schema','recording_purge_return_schema','recording_purge_schema'
	) ORDER BY key LIMIT 1`).Scan(&key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("unsupported schema marker %s", key)
}

func applyBootMigrations(ctx context.Context, db migrationExecutor) error {
	return applyMigrations(ctx, db, []numberedMigration{
		{"001", migration001}, {"002", migration002}, {"003", migration003},
	})
}

type numberedMigration struct{ id, script string }

func applyMigrations(ctx context.Context, db migrationExecutor, migrations []numberedMigration) error {
	for _, migration := range migrations {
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

func schemaObjects(ctx context.Context, db migrationQuerier) ([]schemaObject, error) {
	rows, err := db.QueryContext(ctx, "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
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

func completeSchema(ctx context.Context) ([]schemaObject, error) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if err := applyBootMigrations(ctx, conn); err != nil {
		return nil, err
	}
	if err := applyGuardedColumns(ctx, conn, migration004); err != nil {
		return nil, fmt.Errorf("migration 004: %w", err)
	}
	return schemaObjects(ctx, conn)
}

func validateSchema(ctx context.Context, db migrationQuerier, expected []schemaObject) error {
	actual, err := schemaObjects(ctx, db)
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
		return fmt.Errorf("database has an unsupported definition for %s %s", object.kind, object.name)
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
