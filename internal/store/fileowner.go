package store

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"

	"lantern/internal/dbowner"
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

func LockNotificationDelivery(ctx context.Context, path string) (func(), error) {
	return lockDatabaseOwner(ctx, path, ".notification-delivery-lock", "notification delivery")
}

func LockRecordingCleanup(ctx context.Context, path string) (func(), error) {
	return lockDatabaseOwner(ctx, path, ".recording-cleanup-lock", "recording cleanup")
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
	releaseDirectory, err := dbowner.Lock(resolved, suffix, false)
	if err != nil {
		return nil, fmt.Errorf("could not lock %s ownership for this database: %w", work, err)
	}
	releaseSidecar, err := lockDatabaseWriterSidecar(ctx, resolved+suffix)
	if err != nil {
		releaseDirectory()
		return nil, fmt.Errorf("could not lock %s ownership for this database: %w", work, err)
	}
	return func() {
		releaseSidecar()
		releaseDirectory()
	}, nil
}

func lockDatabaseWriterSidecar(ctx context.Context, path string) (func(), error) {
	dsn := (&url.URL{Scheme: "file", Path: path, RawQuery: "mode=rwc"}).String()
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
		return nil, err
	}
	return release, nil
}
