package operations

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"
	"regexp"
	"time"

	"modernc.org/sqlite"
)

const sqliteName = "lantern.sqlite"

var archiveIdentity = regexp.MustCompile(`^[a-f0-9]{32}$`)
var assetName = regexp.MustCompile(`^[a-f0-9]{64}$`)

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func openDatabase(path, mode string) (*sql.DB, error) {
	absolute, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	dsn := (&url.URL{Scheme: "file", Path: absolute, RawQuery: "mode=" + mode + "&_pragma=busy_timeout(5000)"}).String()
	db, err := sql.Open("sqlite", dsn)
	if err == nil {
		db.SetMaxOpenConns(1)
	}
	return db, err
}

func validateDatabase(ctx context.Context, db queryer) error {
	var result string
	if err := db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return errors.New("Database integrity check failed.")
	}
	broken, err := db.QueryContext(ctx, "PRAGMA foreign_key_check")
	if err != nil {
		return err
	}
	hasBroken := broken.Next()
	if err := errors.Join(broken.Err(), broken.Close()); err != nil {
		return err
	}
	if hasBroken {
		return errors.New("Database contains broken references.")
	}
	var lantern bool
	err = db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='dvr_fragments')").Scan(&lantern)
	if err != nil {
		return err
	}
	if !lantern {
		return errors.New("This is not a supported Lantern database.")
	}
	return nil
}

func readArchiveIdentity(ctx context.Context, db queryer) (*string, error) {
	var value any
	err := db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key='recording_storage_id'").Scan(&value)
	if errors.Is(err, sql.ErrNoRows) || err == nil && value == nil {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	id, ok := value.(string)
	if !ok || !archiveIdentity.MatchString(id) {
		return nil, errors.New("Recording archive identity is invalid.")
	}
	return &id, nil
}

func sameIdentity(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

type unavailableRecording struct {
	ID    string `json:"id"`
	State string `json:"state"`
}

type archiveReferences struct {
	hashes      []string
	unavailable []unavailableRecording
}

func recordingReferences(ctx context.Context, db queryer) (archiveReferences, error) {
	refs := archiveReferences{hashes: []string{}, unavailable: []unavailableRecording{}}
	const availabilityError = "Recording media availability is invalid."
	var schemaType string
	err := db.QueryRowContext(ctx, "SELECT type FROM sqlite_master WHERE name='dvr_recording_media'").Scan(&schemaType)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return refs, err
	}
	base := "SELECT f.* FROM dvr_fragments f"
	if err == nil {
		if schemaType != "table" {
			return refs, errors.New(availabilityError)
		}
		rows, err := db.QueryContext(ctx, `SELECT m.recording_id,m.state,r.id
			FROM dvr_recording_media m LEFT JOIN dvr_recordings r ON r.id=m.recording_id ORDER BY m.recording_id`)
		if err != nil {
			return refs, err
		}
		defer rows.Close()
		seen := map[string]bool{}
		for rows.Next() {
			var id, state, existing any
			if err := rows.Scan(&id, &state, &existing); err != nil {
				return refs, err
			}
			key, ok := id.(string)
			if !ok || key == "" || existing != key || seen[key] ||
				(state != "available" && state != "hidden" && state != "purged") {
				return refs, errors.New(availabilityError)
			}
			seen[key] = true
			if state != "available" {
				refs.unavailable = append(refs.unavailable, unavailableRecording{key, state.(string)})
			}
		}
		if err := rows.Err(); err != nil {
			return refs, err
		}
		base += ` WHERE NOT EXISTS (SELECT 1 FROM dvr_tracks t WHERE t.id=f.track_id AND EXISTS
			(SELECT 1 FROM dvr_recording_media m WHERE m.recording_id=t.recording_id AND m.state='purged'))`
	}
	rows, err := db.QueryContext(ctx, "WITH live AS ("+base+`) SELECT asset hash FROM live
		UNION SELECT init_asset FROM live WHERE init_asset IS NOT NULL
		UNION SELECT key_asset FROM live WHERE key_asset IS NOT NULL ORDER BY hash`)
	if err != nil {
		return refs, err
	}
	defer rows.Close()
	for rows.Next() {
		var value any
		if err := rows.Scan(&value); err != nil {
			return refs, err
		}
		hash, ok := value.(string)
		if !ok || !assetName.MatchString(hash) {
			return refs, errors.New("An archive reference is invalid.")
		}
		refs.hashes = append(refs.hashes, hash)
	}
	return refs, rows.Err()
}

func snapshotDatabase(ctx context.Context, db *sql.DB, path string) error {
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	return conn.Raw(func(raw any) (err error) {
		source, ok := raw.(interface {
			NewBackup(string) (*sqlite.Backup, error)
		})
		if !ok {
			return errors.New("SQLite online backup is unavailable.")
		}
		destination := (&url.URL{Scheme: "file", Path: path}).String()
		backup, err := source.NewBackup(destination)
		if err != nil {
			return err
		}
		defer func() { err = errors.Join(err, backup.Finish()) }()
		for ctx.Err() == nil {
			more, err := backup.Step(128)
			if err != nil || !more {
				return err
			}
		}
		return ctx.Err()
	})
}

type restoreStep struct {
	tables    []string
	statement string
	timestamp bool
}

func sanitizeRestore(ctx context.Context, path string) error {
	db, err := openDatabase(path, "rw")
	if err != nil {
		return err
	}
	defer db.Close()
	if _, err := db.ExecContext(ctx, "PRAGMA foreign_keys=ON"); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "DELETE FROM devices"); err != nil {
		return err
	}
	tables := map[string]bool{}
	rows, err := tx.QueryContext(ctx, "SELECT name FROM sqlite_master")
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return err
		}
		tables[name] = true
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, step := range restoreSteps {
		skip := false
		for _, name := range step.tables {
			if !tables[name] {
				skip = true
				break
			}
		}
		if skip {
			continue
		}
		var args []any
		if step.timestamp {
			args = []any{time.Now().UnixMilli()}
		}
		if _, err := tx.ExecContext(ctx, step.statement, args...); err != nil {
			return fmt.Errorf("Could not reset restored database state: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return validateDatabase(ctx, db)
}
