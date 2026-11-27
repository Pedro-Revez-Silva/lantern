package store

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	"lantern/internal/store/storetest"
)

func TestRollbackConflictPolicyIsRefused(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	if err := s.Write(ctx, func(tx *Tx) error {
		var truth int
		if err := tx.QueryRow(ctx, "SELECT 0 OR rollback FROM (SELECT 1 AS rollback)").Scan(&truth); err != nil || truth != 1 {
			t.Errorf("ordinary use of a rollback-named column returned %d, %v", truth, err)
		}
		if _, err := tx.Exec(ctx, "INSERT INTO settings VALUES ('first', 'OR ROLLBACK')"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "INSERT OR ROLLBACK INTO settings VALUES ('first', 'duplicate')"); !errors.Is(err, ErrRefusedStatement) {
			t.Errorf("rollback conflict policy got %v", err)
		}
		if _, err := tx.Exec(ctx, "WITH v(x) AS (SELECT 'first') UPDATE Or /* policy */ Rollback settings SET key = (SELECT x FROM v)"); !errors.Is(err, ErrRefusedStatement) {
			t.Errorf("rollback conflict policy in a CTE got %v", err)
		}
		_, err := tx.Exec(ctx, "INSERT INTO settings VALUES ('last', 'kept')")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if count(t, raw, "first") != 1 || count(t, raw, "last") != 1 {
		t.Fatal("a refused statement changed the transaction")
	}
}

func TestImplicitRollbackEndsTheCallerTransaction(t *testing.T) {
	s, raw := openTest(t)
	ctx := context.Background()
	storetest.Exec(t, raw, "CREATE TABLE rollback_keys (id TEXT PRIMARY KEY ON CONFLICT ROLLBACK)")
	storetest.Exec(t, raw, "INSERT INTO rollback_keys VALUES ('existing')")
	var queryErr, execErr error
	err := s.Write(ctx, func(tx *Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO settings VALUES ('first', 'rolled back')"); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, "INSERT INTO rollback_keys VALUES ('existing') RETURNING id").Scan(new(string)); err == nil {
			t.Error("duplicate insert succeeded")
		}
		queryErr = tx.QueryRow(ctx, "SELECT 1").Scan(new(int))
		_, execErr = tx.Exec(ctx, "INSERT INTO settings VALUES ('last', 'escaped')")
		return nil
	})
	if queryErr == nil || execErr == nil || err == nil {
		t.Errorf("query error=%v, exec error=%v, write error=%v", queryErr, execErr, err)
	}
	if count(t, raw, "first") != 0 || count(t, raw, "last") != 0 {
		t.Error("a write escaped the rolled-back transaction")
	}
	if err := s.Write(ctx, func(tx *Tx) error {
		if _, err := tx.Exec(ctx, "INSERT INTO rollback_keys VALUES ('existing') ON CONFLICT DO NOTHING"); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, "SELECT value FROM settings WHERE key='missing'").Scan(new(string)); !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		_, err := tx.Exec(ctx, "INSERT INTO settings VALUES ('next', 'healthy')")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if count(t, raw, "next") != 1 {
		t.Error("an ordinary query error prevented the next write")
	}
}
