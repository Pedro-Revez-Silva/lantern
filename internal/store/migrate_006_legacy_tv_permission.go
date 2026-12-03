package store

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
)

func migrate006LegacyTVPermission(ctx context.Context, tx *sql.Tx, before []schemaObject) error {
	const legacyColumn = "can_watch_tv INTEGER NOT NULL DEFAULT 1"
	for _, object := range before {
		if object.kind != "table" || (object.name != "accounts" && object.name != "profiles") ||
			!slices.Contains(tableDefinition(object.definition), legacyColumn) {
			continue
		}
		var hasNonDefault bool
		if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM "+object.name+
			" WHERE typeof(can_watch_tv) <> 'integer' OR can_watch_tv IS NOT 1)").Scan(&hasNonDefault); err != nil {
			return fmt.Errorf("check %s.can_watch_tv: %w", object.name, err)
		}
		if hasNonDefault {
			return fmt.Errorf("cannot remove %s.can_watch_tv: it contains values other than the legacy default 1", object.name)
		}
		if _, err := tx.ExecContext(ctx, "ALTER TABLE "+object.name+" DROP COLUMN can_watch_tv"); err != nil {
			return fmt.Errorf("remove %s.can_watch_tv: %w", object.name, err)
		}
	}
	return nil
}
