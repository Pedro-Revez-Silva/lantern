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
	rows, err := s.pragma(ctx, "PRAGMA journal_mode")
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var mode string
	if rows.Next() {
		if err := rows.Scan(&mode); err != nil {
			return "", err
		}
	}
	return strings.ToLower(mode), rows.Err()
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
	rows, err := s.pragma(ctx, "PRAGMA table_info("+table+")")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var names []string
	for rows.Next() {
		var (
			position, notNull, primaryKey int
			name, kind                    string
			fallback                      any
		)
		if err := rows.Scan(&position, &name, &kind, &notNull, &fallback, &primaryKey); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}
