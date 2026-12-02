package operations

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/recordingcleanup"
)

type orphanQueries struct {
	ctx context.Context
	tx  *sql.Tx
}

func (q orphanQueries) Query(query string, args ...any) (*sql.Rows, error) {
	return q.tx.QueryContext(q.ctx, query, args...)
}

func InspectOrphans(ctx context.Context, database, root string, hashes []string) (recordingcleanup.OrphanInspection, error) {
	var result recordingcleanup.OrphanInspection
	if err := recordingcleanup.ValidateInspectionHashes(hashes); err != nil {
		return result, err
	}
	db, err := openDatabase(database, "ro")
	if err != nil {
		return result, err
	}
	defer db.Close()
	var value any
	err = db.QueryRowContext(ctx, "SELECT value FROM settings WHERE key='recording_storage_id'").Scan(&value)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return result, err
	}
	identity, ok := value.(string)
	if !ok {
		return result, errors.New("The archive does not belong to this database.")
	}
	archive, err := recordingcleanup.LockArchive(root, identity, false)
	if err != nil {
		return result, err
	}
	defer archive.Close()
	if err := archive.OpenAssets(); err != nil {
		var errno unix.Errno
		if errors.As(err, &errno) {
			name, pathErr := filepath.Abs(filepath.Join(root, "assets"))
			if pathErr == nil {
				return result, &os.PathError{Op: "open", Path: name, Err: errno}
			}
		}
		return result, err
	}
	read := func(ctx context.Context, work func(recordingcleanup.Queries) error) error {
		tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return err
		}
		defer tx.Rollback()
		return work(orphanQueries{ctx, tx})
	}
	return archive.InspectOrphans(ctx, hashes, func() int64 { return time.Now().UnixMilli() }, read)
}
