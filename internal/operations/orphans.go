package operations

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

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
	identity, err := readArchiveIdentity(ctx, db)
	if err != nil {
		return result, err
	}
	if identity == nil || strings.TrimSpace(*identity) == "" {
		return result, errors.New("The archive does not belong to this database.")
	}
	archive, err := recordingcleanup.LockArchive(root, *identity, false)
	if err != nil {
		return result, err
	}
	defer archive.Close()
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
