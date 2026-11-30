package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
)

//go:embed migrations/005-legacy-columns.sql
var migration005 string

const (
	segmentTable = "episode_file_segments"
	bindingTable = "acquisition_downloader_bindings"
)

func upgradeSchema(ctx context.Context, tx *sql.Tx, before, expected []schemaObject) error {
	if len(before) == 0 {
		return applyBootMigrations(ctx, tx)
	}
	if err := applyGuardedColumns(ctx, tx, migration005); err != nil {
		return fmt.Errorf("migration 005: %w", err)
	}
	boot := strings.Replace(migration001, "INSERT INTO settings", "INSERT OR IGNORE INTO settings", 1)
	if err := applyGuardedColumns(ctx, tx, boot); err != nil {
		return fmt.Errorf("migration 001: %w", err)
	}
	if err := applyMigrations(ctx, tx, []numberedMigration{{"002", migration002}, {"003", migration003}}); err != nil {
		return err
	}
	if err := upgradeLegacyRebuilds(ctx, tx, before, expected); err != nil {
		return fmt.Errorf("migration 005: %w", err)
	}
	if err := backfillLegacyGrants(ctx, tx); err != nil {
		return fmt.Errorf("migration 005: restore session grants: %w", err)
	}
	_, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO request_events (id,title_id,profile_id,kind,occurred_at)
		SELECT 'initial-' || i.id,i.title_id,i.profile_id,'requested',i.requested_at FROM interests i
		WHERE NOT EXISTS (SELECT 1 FROM request_events e WHERE e.title_id=i.title_id AND e.profile_id=i.profile_id AND e.kind='requested')`)
	if err != nil {
		return fmt.Errorf("migration 005: restore request events: %w", err)
	}
	return nil
}

func applyGuardedColumns(ctx context.Context, tx migrationConnection, script string) error {
	offset := 0
	for _, match := range columnAddition.FindAllStringSubmatchIndex(script, -1) {
		if _, err := tx.ExecContext(ctx, script[offset:match[0]]); err != nil {
			return err
		}
		offset = match[1]
		table, column := script[match[2]:match[3]], script[match[4]:match[5]]
		var hasTable, hasColumn bool
		if err := tx.QueryRowContext(ctx, `SELECT
			EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?),
			EXISTS(SELECT 1 FROM pragma_table_info(?) WHERE name=?)`, table, table, column).Scan(&hasTable, &hasColumn); err != nil {
			return err
		}
		if !hasTable || hasColumn {
			continue
		}
		if _, err := tx.ExecContext(ctx, script[match[0]:match[1]]); err != nil {
			return err
		}
		if column == "can_record" {
			if _, err := tx.ExecContext(ctx, "UPDATE "+table+" SET can_record=can_request"); err != nil {
				return err
			}
		}
	}
	_, err := tx.ExecContext(ctx, script[offset:])
	return err
}

func legacyTable(object schemaObject) bool {
	switch object.name {
	case segmentTable:
		sql := strings.NewReplacer(" ", "", "\n", "", "\r", "", "\t", "", "\"", "", "`", "", "[", "", "]", "").Replace(object.definition)
		return object.kind == "table" && strings.Contains(strings.ToLower(sql), "check(ordinalin(1,2))")
	case bindingTable:
		return object.kind == "table" && !strings.Contains(object.definition, "'deluge'")
	default:
		return false
	}
}

func needsLegacyRebuild(objects []schemaObject) bool {
	return slices.ContainsFunc(objects, legacyTable)
}

func upgradeLegacyRebuilds(ctx context.Context, tx *sql.Tx, before, expected []schemaObject) error {
	for _, object := range before {
		if !legacyTable(object) {
			continue
		}
		var table schemaObject
		var indexesAndTriggers []schemaObject
		for _, candidate := range expected {
			if candidate.table != object.name {
				continue
			}
			if candidate.kind == "table" {
				table = candidate
			} else {
				indexesAndTriggers = append(indexesAndTriggers, candidate)
			}
		}
		currentObjects, err := tableAuxiliaryObjects(ctx, tx, table.name)
		if err != nil {
			return err
		}
		switch table.name {
		case segmentTable:
			legacyDefinition := strings.Replace(table.definition, "CHECK(ordinal BETWEEN 1 AND 8)", "CHECK(ordinal IN (1,2))", 1)
			if !slices.Equal(tableDefinition(legacyDefinition), tableDefinition(object.definition)) {
				return fmt.Errorf("unsupported legacy definition for %s", table.name)
			}
			if len(currentObjects) != len(indexesAndTriggers) ||
				!everySchemaObjectPresent(indexesAndTriggers, currentObjects) {
				return fmt.Errorf("unsupported indexes or triggers for %s", table.name)
			}
			if err := rebuildLegacyTable(ctx, tx, table, "episode_file_segments_v2",
				"rowid,id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot", indexesAndTriggers); err != nil {
				return err
			}
			for _, name := range []string{segmentTable, "episode_segment_progress", "episode_segment_viewings"} {
				var violations int
				if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_foreign_key_check(?)", name).Scan(&violations); err != nil {
					return err
				}
				if violations != 0 {
					return fmt.Errorf("foreign key violations in %s", name)
				}
			}
		case bindingTable:
			legacyDefinition := strings.Replace(table.definition, ",'deluge'", "", 1)
			if !slices.Equal(tableDefinition(legacyDefinition), tableDefinition(object.definition)) {
				return fmt.Errorf("unsupported legacy definition for %s", table.name)
			}
			var broken int
			if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_foreign_key_check(?)", bindingTable).Scan(&broken); err != nil {
				return err
			}
			if err := rebuildLegacyTable(ctx, tx, table, "acquisition_downloader_bindings_migrating",
				"rowid,job_id,backend,endpoint,origin,updated_at", currentObjects); err != nil {
				return err
			}
			var remaining int
			if err := tx.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_foreign_key_check(?)", bindingTable).Scan(&remaining); err != nil {
				return err
			}
			if broken != remaining {
				return fmt.Errorf("foreign key violations changed in %s", bindingTable)
			}
		}
	}
	return nil
}

func everySchemaObjectPresent(expected, actual []schemaObject) bool {
	for _, object := range expected {
		if !slices.Contains(actual, object) {
			return false
		}
	}
	return true
}

func tableAuxiliaryObjects(ctx context.Context, tx *sql.Tx, table string) ([]schemaObject, error) {
	rows, err := tx.QueryContext(ctx, `SELECT type,name,tbl_name,sql FROM sqlite_master
		WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid`, table)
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

func rebuildLegacyTable(ctx context.Context, tx *sql.Tx, table schemaObject, temporary, columns string, objects []schemaObject) error {
	create := strings.Replace(table.definition, "CREATE TABLE "+table.name, "CREATE TABLE "+temporary, 1)
	if _, err := tx.ExecContext(ctx, create); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO "+temporary+" ("+columns+") SELECT "+columns+" FROM "+table.name+" ORDER BY rowid"); err != nil {
		return err
	}
	var changed bool
	if err := tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT "+columns+" FROM "+table.name+" EXCEPT SELECT "+columns+" FROM "+temporary+")").Scan(&changed); err != nil {
		return err
	}
	if changed {
		return fmt.Errorf("rebuilding %s changed an existing row", table.name)
	}
	if _, err := tx.ExecContext(ctx, "DROP TABLE "+table.name+"; ALTER TABLE "+temporary+" RENAME TO "+table.name); err != nil {
		return err
	}
	for _, object := range objects {
		if _, err := tx.ExecContext(ctx, object.definition); err != nil {
			return err
		}
	}
	return nil
}

func backfillLegacyGrants(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `SELECT da.device_token,da.account_id,d.expires_at,
		EXISTS(SELECT 1 FROM accounts a WHERE a.id=da.account_id)
		FROM device_accounts da JOIN devices d ON d.token=da.device_token
		LEFT JOIN account_sessions s ON s.device_token=da.device_token AND s.account_id=da.account_id
		WHERE s.id IS NULL`)
	if err != nil {
		return err
	}
	defer rows.Close()
	type grant struct {
		device, account, expiry any
	}
	var missing []grant
	for rows.Next() {
		var pending grant
		var valid bool
		if err := rows.Scan(&pending.device, &pending.account, &pending.expiry, &valid); err != nil {
			return err
		}
		if !valid {
			return fmt.Errorf("grant refers to a missing account")
		}
		missing = append(missing, pending)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, pending := range missing {
		var id [16]byte
		rand.Read(id[:])
		if _, err := tx.ExecContext(ctx, "INSERT INTO account_sessions (id,device_token,account_id,expires_at) VALUES (?,?,?,?)",
			hex.EncodeToString(id[:]), pending.device, pending.account, pending.expiry); err != nil {
			return err
		}
	}
	return nil
}
