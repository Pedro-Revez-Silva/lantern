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

func (t *ReadTx) IndexColumns(ctx context.Context, index string) ([]string, error) {
	if leadingWord(index) != index || index == "" {
		return nil, fmt.Errorf("store: %q is not a plain index name", index)
	}
	rows, err := t.store.controlRows(ctx, t.conn, "PRAGMA index_info("+index+")")
	if err != nil {
		return nil, err
	}
	columns := make([]string, 0, len(rows))
	for _, row := range rows {
		if len(row) != 3 {
			return nil, fmt.Errorf("store: invalid column metadata for %s", index)
		}
		name, _ := row[2].(string)
		columns = append(columns, name)
	}
	return columns, nil
}

type DatabaseStats struct {
	Healthy   bool  `json:"healthy"`
	Bytes     int64 `json:"bytes"`
	FreePages int64 `json:"freePages"`
}

func (t *ReadTx) DatabaseStats(ctx context.Context) (DatabaseStats, error) {
	read := func(query string) (any, error) {
		rows, err := t.store.controlRows(ctx, t.conn, query)
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 || len(rows[0]) != 1 {
			return nil, fmt.Errorf("store: unexpected database statistics for %s", query)
		}
		return rows[0][0], nil
	}
	health, err := read("PRAGMA quick_check(1)")
	if err != nil {
		return DatabaseStats{}, err
	}
	numbers := make([]int64, 0, 3)
	for _, query := range []string{"PRAGMA page_count", "PRAGMA page_size", "PRAGMA freelist_count"} {
		value, err := read(query)
		if err != nil {
			return DatabaseStats{}, err
		}
		number, ok := value.(int64)
		if !ok {
			return DatabaseStats{}, fmt.Errorf("store: expected an integer for %s", query)
		}
		numbers = append(numbers, number)
	}
	return DatabaseStats{Healthy: health == "ok", Bytes: numbers[0] * numbers[1], FreePages: numbers[2]}, nil
}
