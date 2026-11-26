package parity

import (
	"context"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/store"
)

type RowRule struct {
	Table   string   `json:"table"`
	OrderBy []string `json:"orderBy"`
	Ignore  []string `json:"ignore"`
}

var identifier = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func prepareRows(rules []RowRule) []error {
	var problems []error
	for _, rule := range rules {
		names := append(append([]string{rule.Table}, rule.OrderBy...), rule.Ignore...)
		for _, name := range names {
			if !identifier.MatchString(name) {
				problems = append(problems, fmt.Errorf("rows %s: %q is not a plain identifier", rule.Table, name))
			}
		}
		if len(rule.OrderBy) == 0 {
			problems = append(problems, fmt.Errorf("rows %s: orderBy names the columns that order the rows", rule.Table))
		}
	}
	return problems
}

type RowResult struct {
	Rule        RowRule
	RowsA       int
	RowsB       int
	Differences []string
}

type table struct {
	columns []string
	rows    [][]any
}

func CompareRows(ctx context.Context, pathA, pathB string, rules []RowRule) ([]RowResult, error) {
	a, err := store.Open(pathA)
	if err != nil {
		return nil, err
	}
	defer a.Close()
	b, err := store.Open(pathB)
	if err != nil {
		return nil, err
	}
	defer b.Close()
	var results []RowResult
	for _, rule := range rules {
		left, errA := readTable(ctx, a, rule)
		right, errB := readTable(ctx, b, rule)
		if err := errors.Join(errA, errB); err != nil {
			return nil, fmt.Errorf("rows %s: %w", rule.Table, err)
		}
		results = append(results, RowResult{Rule: rule, RowsA: len(left.rows), RowsB: len(right.rows), Differences: diffTables(rule, left, right)})
	}
	return results, nil
}

func readTable(ctx context.Context, s *store.Store, rule RowRule) (table, error) {
	rows, err := s.Query(ctx, "SELECT * FROM "+rule.Table+" ORDER BY "+strings.Join(rule.OrderBy, ","))
	if err != nil {
		return table{}, err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return table{}, err
	}
	result := table{columns: columns}
	for rows.Next() {
		values := make([]any, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return table{}, err
		}
		result.rows = append(result.rows, values)
	}
	return result, rows.Err()
}

func diffTables(rule RowRule, a, b table) []string {
	if !slices.Equal(a.columns, b.columns) {
		return []string{fmt.Sprintf("columns differ: %v vs %v", a.columns, b.columns)}
	}
	var lines []string
	if len(a.rows) != len(b.rows) {
		lines = append(lines, fmt.Sprintf("%d rows vs %d rows", len(a.rows), len(b.rows)))
	}
	for i := range min(len(a.rows), len(b.rows)) {
		for c, column := range a.columns {
			left, right := a.rows[i][c], b.rows[i][c]
			if slices.Contains(rule.Ignore, column) {
				if (left == nil) != (right == nil) {
					lines = append(lines, fmt.Sprintf("row %d %s (ignored value): %s vs %s", i+1, column, showColumn(column, left), showColumn(column, right)))
				}
				continue
			}
			if describe(left) != describe(right) {
				lines = append(lines, fmt.Sprintf("row %d %s: %s vs %s", i+1, column, showColumn(column, left), showColumn(column, right)))
			}
		}
	}
	return lines
}

func describe(value any) string {
	switch v := value.(type) {
	case nil:
		return "NULL"
	case int64:
		return "integer " + strconv.FormatInt(v, 10)
	case float64:
		return "real " + strconv.FormatFloat(v, 'g', -1, 64)
	case string:
		return "text " + strconv.Quote(v)
	case []byte:
		return fmt.Sprintf("blob %x", v)
	}
	return fmt.Sprintf("%T %v", value, value)
}

func PrintRows(out io.Writer, results []RowResult, pathA, pathB string) int {
	fmt.Fprintf(out, "\nrows a = %s\nrows b = %s\n\n", pathA, pathB)
	different := 0
	for _, result := range results {
		verdict := "same"
		if len(result.Differences) > 0 {
			verdict = "DIFF"
			different++
		}
		ignored := ""
		if len(result.Rule.Ignore) > 0 {
			ignored = " (values of " + strings.Join(result.Rule.Ignore, ", ") + " compared as NULL or not NULL only)"
		}
		fmt.Fprintf(out, "%-4s  table %-20s a=%d rows b=%d rows%s\n", verdict, result.Rule.Table, result.RowsA, result.RowsB, ignored)
		for _, line := range result.Differences {
			fmt.Fprintf(out, "        %s\n", line)
		}
	}
	fmt.Fprintf(out, "\n%d tables, %d with differences\n", len(results), different)
	return different
}
