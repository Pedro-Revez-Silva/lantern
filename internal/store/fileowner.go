package store

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"
)

func LockFileRecords(ctx context.Context, path string) (func(), error) {
	return lockDatabaseOwner(ctx, path, ".file-records-lock", "file record")
}

func LockBackgroundWork(ctx context.Context, path string) (func(), error) {
	return lockDatabaseOwner(ctx, path, ".background-work-lock", "background work")
}

func LockSubtitleOwner(ctx context.Context, path string) (func(), error) {
	return lockDatabaseOwner(ctx, path, ".subtitle-owner-lock", "subtitle request")
}

func lockDatabaseOwner(ctx context.Context, path, suffix, work string) (func(), error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	resolved, err := filepath.EvalSymlinks(absolute)
	if err != nil {
		return nil, err
	}
	dsn := (&url.URL{Scheme: "file", Path: resolved + suffix, RawQuery: "mode=rwc"}).String()
	db, err := sql.Open("sqlite", dsn)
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
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		release()
		return nil, fmt.Errorf("could not lock %s ownership for this database: %w", work, err)
	}
	return release, nil
}
