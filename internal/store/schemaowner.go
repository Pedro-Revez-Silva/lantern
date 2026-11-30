package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	"lantern/internal/dbowner"
)

func PrepareSchema(ctx context.Context, database string, owner bool) (string, func(), error) {
	path, err := canonicalDatabase(database)
	if err != nil {
		return "", nil, err
	}
	release, err := lockSchema(ctx, path, owner)
	if err != nil {
		return "", nil, err
	}
	if owner {
		if err := migrate(ctx, path); err != nil {
			release()
			return "", nil, err
		}
	}
	return path, release, nil
}

func lockSchema(ctx context.Context, database string, exclusive bool) (func(), error) {
	const scope = ".schema-lock"
	releaseDirectory, err := dbowner.Lock(database, scope, !exclusive)
	if err != nil {
		return nil, schemaLockError(err)
	}
	releaseSidecar, err := lockSchemaSidecar(ctx, database+scope, exclusive)
	if err != nil {
		releaseDirectory()
		return nil, schemaLockError(err)
	}
	return func() {
		releaseSidecar()
		releaseDirectory()
	}, nil
}

func schemaLockError(err error) error {
	return fmt.Errorf("could not lock schema ownership; stop the conflicting process and use the same LANTERN_SCHEMA_OWNER setting: %w", err)
}

func lockSchemaSidecar(ctx context.Context, path string, exclusive bool) (func(), error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_RDONLY, 0o600)
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", databaseURI(path, "rw"))
	if err != nil {
		return nil, err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		db.Close()
		return nil, err
	}
	release := func() {
		conn.Close()
		db.Close()
	}
	if err := acquireSchemaLock(ctx, conn, exclusive); err != nil {
		release()
		return nil, err
	}
	return release, nil
}

func acquireSchemaLock(ctx context.Context, conn *sql.Conn, exclusive bool) error {
	var mode string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil {
		return err
	}
	if mode != "delete" {
		return fmt.Errorf("schema ownership sidecar uses %s instead of delete journal mode", mode)
	}
	if exclusive {
		_, err := conn.ExecContext(ctx, "BEGIN EXCLUSIVE")
		return err
	}
	if _, err := conn.ExecContext(ctx, "BEGIN"); err != nil {
		return err
	}
	var objects int
	return conn.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_master").Scan(&objects)
}

func canonicalDatabase(database string) (string, error) {
	absolute, err := filepath.Abs(database)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Dir(absolute), 0o700); err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(absolute)
	if !errors.Is(err, os.ErrNotExist) {
		return resolved, err
	}
	if _, err := os.Lstat(absolute); !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("could not resolve database path %s", absolute)
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(absolute))
	return filepath.Join(parent, filepath.Base(absolute)), err
}

func databaseURI(path, mode string) string {
	return (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=" + mode}).String()
}
