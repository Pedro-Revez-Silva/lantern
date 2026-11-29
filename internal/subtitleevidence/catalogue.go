package subtitleevidence

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"os"

	_ "modernc.org/sqlite"
)

const MaxRecordBytes = 65536

var errCatalogueShape = errors.New("unsupported subtitle evidence catalogue schema")

type Match uint8

const (
	Missing Match = iota
	Ambiguous
	Recorded
)

type OwnerCaption struct {
	Match                         Match
	MediaFingerprint, Fingerprint any
	SHA, Data                     any
	Reported                      bool
}

type catalogueLayout struct {
	name    string
	columns []string
	needed  bool
}

var catalogueLayouts = []catalogueLayout{
	{"media", []string{"path", "fingerprint"}, true},
	{"captions", []string{"path", "fingerprint", "language", "sha", "data"}, true},
	{"rejected", []string{"path", "fingerprint", "language", "sha"}, false},
	{"feedback", []string{"path", "fingerprint", "language", "sha", "applied"}, false},
}

func ReadCatalogue(ctx context.Context, path, mediaPath string, languages []string) (map[string]OwnerCaption, error) {
	file, err := os.Stat(path)
	if err != nil || !file.Mode().IsRegular() {
		return nil, errCatalogueShape
	}
	source := url.URL{Scheme: "file", Path: path, RawQuery: "mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(250)"}
	db, err := sql.Open("sqlite", source.String())
	if err != nil {
		return nil, err
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	tables, err := readLayout(ctx, tx)
	if err != nil {
		return nil, err
	}
	fingerprints, err := ownerFingerprints(ctx, tx, mediaPath)
	if err != nil {
		return nil, err
	}
	result := make(map[string]OwnerCaption, len(languages))
	for _, language := range languages {
		switch len(fingerprints) {
		case 0:
			result[language] = OwnerCaption{Match: Missing}
		case 1:
			caption, err := ownerCaption(ctx, tx, tables, mediaPath, language, fingerprints[0])
			if err != nil {
				return nil, err
			}
			result[language] = caption
		default:
			result[language] = OwnerCaption{Match: Ambiguous}
		}
	}
	return result, nil
}

func readLayout(ctx context.Context, tx *sql.Tx) (map[string]bool, error) {
	tables := make(map[string]bool, len(catalogueLayouts))
	for _, layout := range catalogueLayouts {
		var name string
		err := tx.QueryRowContext(ctx, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", layout.name).Scan(&name)
		if errors.Is(err, sql.ErrNoRows) && !layout.needed {
			continue
		}
		if err != nil {
			return nil, err
		}
		columns, err := catalogueColumns(ctx, tx, name)
		if err != nil {
			return nil, err
		}
		for _, needed := range layout.columns {
			if !columns[needed] {
				return nil, errCatalogueShape
			}
		}
		tables[name] = true
	}
	return tables, nil
}

func catalogueColumns(ctx context.Context, tx *sql.Tx, table string) (map[string]bool, error) {
	rows, err := tx.QueryContext(ctx, "SELECT name FROM pragma_table_info(?)", table)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	columns := map[string]bool{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		columns[name] = true
	}
	return columns, rows.Err()
}

func ownerFingerprints(ctx context.Context, tx *sql.Tx, path string) ([]any, error) {
	rows, err := tx.QueryContext(ctx, `SELECT CASE WHEN length(CAST(fingerprint AS BLOB))<=128 THEN fingerprint END
		FROM media WHERE path=? LIMIT 2`, path)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []any
	for rows.Next() {
		var fingerprint any
		if err := rows.Scan(&fingerprint); err != nil {
			return nil, err
		}
		result = append(result, fingerprint)
	}
	return result, rows.Err()
}

func ownerCaption(ctx context.Context, tx *sql.Tx, tables map[string]bool, path, language string, fingerprint any) (OwnerCaption, error) {
	caption, err := ownerCaptionRow(ctx, tx, path, language, fingerprint)
	if err != nil || caption.Match != Recorded {
		return caption, err
	}
	sha, shaOK := caption.SHA.(string)
	head, headOK := caption.Fingerprint.(string)
	if !shaOK || !headOK {
		return caption, nil
	}
	tests := []struct{ table, query string }{
		{"rejected", "SELECT 1 FROM rejected WHERE path=? AND fingerprint=? AND language=? AND sha<>'' AND sha=? LIMIT 1"},
		{"feedback", "SELECT 1 FROM feedback WHERE path=? AND fingerprint=? AND language=? AND sha=? AND applied=0 LIMIT 1"},
	}
	for _, test := range tests {
		if !tables[test.table] {
			continue
		}
		var found int
		err := tx.QueryRowContext(ctx, test.query, path, head, language, sha).Scan(&found)
		if err == nil {
			caption.Reported = true
			return caption, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return caption, err
		}
	}
	return caption, nil
}

func ownerCaptionRow(ctx context.Context, tx *sql.Tx, path, language string, fingerprint any) (OwnerCaption, error) {
	rows, err := tx.QueryContext(ctx, `SELECT CASE WHEN length(CAST(fingerprint AS BLOB))<=128 THEN fingerprint END,
		CASE WHEN length(CAST(sha AS BLOB))<=128 THEN sha END,
		CASE WHEN typeof(data)='text' AND length(CAST(data AS BLOB))<=? THEN data END
		FROM captions WHERE path=? AND language=? LIMIT 2`, MaxRecordBytes, path, language)
	if err != nil {
		return OwnerCaption{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		return OwnerCaption{}, rows.Err()
	}
	caption := OwnerCaption{Match: Recorded, MediaFingerprint: fingerprint}
	if err := rows.Scan(&caption.Fingerprint, &caption.SHA, &caption.Data); err != nil {
		return OwnerCaption{}, err
	}
	if rows.Next() {
		return OwnerCaption{Match: Ambiguous}, nil
	}
	return caption, rows.Err()
}
