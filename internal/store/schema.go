package store

import (
	"context"
	"fmt"
	"slices"
	"strings"
)

type Table struct {
	Name    string
	Columns []string
}

func (s *Store) JournalMode(ctx context.Context) (string, error) {
	rows, err := s.inspect(ctx, "PRAGMA journal_mode")
	if err != nil {
		return "", err
	}
	if len(rows) != 1 {
		return "", fmt.Errorf("store: PRAGMA journal_mode returned %d rows", len(rows))
	}
	mode, _ := rows[0][0].(string)
	return strings.ToLower(mode), nil
}

func (s *Store) SQLiteVersion(ctx context.Context) (string, error) {
	var version string
	err := s.QueryRow(ctx, "SELECT sqlite_version()").Scan(&version)
	return version, err
}

func (s *Store) Missing(ctx context.Context, tables []Table) ([]string, error) {
	var missing []string
	for _, table := range tables {
		columns, err := s.columns(ctx, table.Name)
		if err != nil {
			return nil, err
		}
		if len(columns) == 0 {
			missing = append(missing, "table "+table.Name)
			continue
		}
		for _, column := range table.Columns {
			if !slices.Contains(columns, column) {
				missing = append(missing, "column "+table.Name+"."+column)
			}
		}
	}
	return missing, nil
}

func (s *Store) columns(ctx context.Context, table string) ([]string, error) {
	if leadingWord(table) != table || table == "" {
		return nil, fmt.Errorf("store: %q is not a plain table name", table)
	}
	rows, err := s.inspect(ctx, "PRAGMA table_info("+table+")")
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(rows))
	for _, row := range rows {
		name, ok := row[1].(string)
		if !ok {
			return nil, fmt.Errorf("store: PRAGMA table_info(%s) returned a column name of type %T", table, row[1])
		}
		names = append(names, name)
	}
	return names, nil
}

type Column struct {
	Name, Type string
	PrimaryKey int64
}

func (t *ReadTx) TableInfo(ctx context.Context, table string) ([]Column, error) {
	if leadingWord(table) != table || table == "" {
		return nil, fmt.Errorf("store: %q is not a plain table name", table)
	}
	rows, err := t.store.controlRows(ctx, t.conn, "PRAGMA table_info("+table+")")
	if err != nil {
		return nil, err
	}
	columns := make([]Column, 0, len(rows))
	for _, row := range rows {
		name, named := row[1].(string)
		kind, typed := row[2].(string)
		key, numbered := row[5].(int64)
		if !named || !typed || !numbered {
			return nil, fmt.Errorf("store: invalid column metadata for %s", table)
		}
		columns = append(columns, Column{name, kind, key})
	}
	return columns, nil
}
