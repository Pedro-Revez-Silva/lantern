package recordingcleanup

import (
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"

	"lantern/internal/fileeffects"
	"lantern/internal/store"
)

var (
	ErrReference    = errors.New("An archive reference is invalid.")
	ErrAvailability = errors.New("Recording media availability is invalid.")
	ErrIndexes      = errors.New("Recording purge lookup indexes are unavailable. Restart Lantern before reviewing removal.")
	errSelection    = errors.New("Invalid recording purge selection.")
	errUnavailable  = errors.New("Recording purge selection is unavailable.")
)

const invalidReference = `
	typeof(asset)<>'text' OR length(asset)<>64 OR asset GLOB '*[^0-9a-f]*'
	OR (init_asset IS NOT NULL AND (typeof(init_asset)<>'text' OR length(init_asset)<>64 OR init_asset GLOB '*[^0-9a-f]*'))
	OR (key_asset IS NOT NULL AND (typeof(key_asset)<>'text' OR length(key_asset)<>64 OR key_asset GLOB '*[^0-9a-f]*'))`

type assetRole struct {
	column, index string
}

var roles = []assetRole{{"asset", "dvr_fragment_asset"}, {"init_asset", "dvr_fragment_init"}, {"key_asset", "dvr_fragment_key"}}

type Queries interface {
	Query(string, ...any) (*sql.Rows, error)
}

type singleReferenceRow struct {
	q     Queries
	query string
	args  []any
}

func referenceRow(q Queries, query string, args ...any) singleReferenceRow {
	return singleReferenceRow{q, query, args}
}

func (r singleReferenceRow) Scan(values ...any) error {
	rows, err := r.q.Query(r.query, r.args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	return rows.Scan(values...)
}

type PurgeGraph struct {
	Targets, Shared, Exclusive []string
}

func PurgeCandidates(q Queries, recordings []string) (PurgeGraph, error) {
	out := PurgeGraph{Targets: []string{}, Shared: []string{}, Exclusive: []string{}}
	omit := map[string]bool{}
	if len(recordings) < 1 || len(recordings) > 8 {
		return out, errSelection
	}
	args := make([]any, 0, len(recordings))
	for _, recording := range recordings {
		if recording == "" || len(recording) > 200 || omit[recording] {
			return out, errSelection
		}
		omit[recording] = true
		args = append(args, recording)
	}
	slots := strings.TrimSuffix(strings.Repeat("?,", len(args)), ",")
	var count int
	if err := referenceRow(q, "SELECT COUNT(*) FROM dvr_recordings WHERE id IN ("+slots+")", args...).Scan(&count); err != nil {
		return out, err
	}
	if count != len(args) {
		return out, errUnavailable
	}
	targets, err := selectedAssets(q, slots, args)
	if err != nil {
		return out, err
	}
	out.Targets = targets
	purged, err := purgedRecordings(q)
	if err != nil {
		return out, err
	}
	if err := referenceIndexes(q); err != nil {
		return out, err
	}
	if err := checkInvalidReferences(q, purged); err != nil {
		return out, err
	}
	protective := map[string]bool{}
	for _, hash := range targets {
		shared, err := retainedAsset(q, hash, omit, purged, protective)
		if err != nil {
			return out, err
		}
		if shared {
			out.Shared = append(out.Shared, hash)
		} else {
			out.Exclusive = append(out.Exclusive, hash)
		}
	}
	return out, nil
}

func selectedAssets(q Queries, slots string, args []any) ([]string, error) {
	rows, err := q.Query(`WITH chosen AS (SELECT f.* FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id
		WHERE t.recording_id IN (`+slots+`))
		SELECT asset AS hash FROM chosen
		UNION SELECT init_asset FROM chosen WHERE init_asset IS NOT NULL
		UNION SELECT key_asset FROM chosen WHERE key_asset IS NOT NULL ORDER BY hash`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	hashes := []string{}
	for rows.Next() {
		var value store.Value
		if err := rows.Scan(&value); err != nil {
			return nil, err
		}
		hash, ok := value.Text()
		if !ok || !fileeffects.ValidHash(hash) {
			return nil, ErrReference
		}
		hashes = append(hashes, hash)
	}
	return hashes, rows.Err()
}

func schemaTable(q Queries, name string) (bool, error) {
	var kind string
	err := referenceRow(q, "SELECT type FROM sqlite_master WHERE name=?", name).Scan(&kind)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if kind != "table" {
		return false, ErrAvailability
	}
	return true, nil
}

func purgedRecordings(q Queries) (map[string]bool, error) {
	purged := map[string]bool{}
	has, err := schemaTable(q, "dvr_recording_media")
	if err != nil || !has {
		return purged, err
	}
	rows, err := q.Query(`SELECT m.recording_id,m.state,r.id FROM dvr_recording_media m LEFT JOIN dvr_recordings r
		ON r.id=m.recording_id ORDER BY m.recording_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	seen := map[string]bool{}
	for rows.Next() {
		var id, state, existing store.Value
		if err := rows.Scan(&id, &state, &existing); err != nil {
			return nil, err
		}
		key, keyOK := id.Text()
		joined, joinedOK := existing.Text()
		status, known := state.Text()
		if !keyOK || !joinedOK || key == "" || key != joined || !known || seen[key] ||
			(status != "available" && status != "hidden" && status != "purged") {
			return nil, ErrAvailability
		}
		seen[key] = true
		if status == "purged" {
			purged[key] = true
		}
	}
	return purged, rows.Err()
}

func referenceIndexes(q Queries) error {
	var indexSQL store.Value
	if err := referenceRow(q, "SELECT sql FROM sqlite_master WHERE type='index' AND name='dvr_fragment_invalid_reference'").Scan(&indexSQL); err != nil {
		return errors.Join(ErrIndexes, err)
	}
	text, ok := indexSQL.Text()
	if !ok {
		return ErrIndexes
	}
	normalized := strings.Join(strings.Fields(text), " ")
	where := strings.Index(strings.ToLower(normalized), " where ")
	if where < 0 || normalized[where+7:] != strings.Join(strings.Fields(invalidReference), " ") {
		return ErrIndexes
	}
	if err := checkIndex(q, "dvr_fragment_invalid_reference", "track_id"); err != nil {
		return err
	}
	for _, role := range roles {
		if err := checkIndex(q, role.index, role.column, "track_id"); err != nil {
			return err
		}
	}
	return nil
}

func checkIndex(q Queries, name string, expected ...string) error {
	if view, ok := q.(interface {
		IndexColumns(string) ([]string, error)
	}); ok {
		found, err := view.IndexColumns(name)
		if err != nil {
			return err
		}
		if !slices.Equal(found, expected) {
			return ErrIndexes
		}
		return nil
	}
	rows, err := q.Query("SELECT name FROM pragma_index_info(?) ORDER BY seqno", name)
	if err != nil {
		return err
	}
	defer rows.Close()
	var found []string
	for rows.Next() {
		var name sql.NullString
		if err := rows.Scan(&name); err != nil {
			return err
		}
		found = append(found, name.String)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if !slices.Equal(found, expected) {
		return ErrIndexes
	}
	return nil
}

func trackOwner(q Queries, track string) (string, bool, error) {
	var value store.Value
	err := referenceRow(q, "SELECT recording_id FROM dvr_tracks WHERE id=?", track).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	id, ok := value.Text()
	return id, ok, err
}

func checkInvalidReferences(q Queries, purged map[string]bool) error {
	var after any
	for {
		query := "SELECT track_id FROM dvr_fragments INDEXED BY dvr_fragment_invalid_reference WHERE (" + invalidReference + ")"
		var args []any
		if after != nil {
			query += " AND track_id>?"
			args = []any{after}
		}
		var value store.Value
		err := referenceRow(q, query+" ORDER BY track_id LIMIT 1", args...).Scan(&value)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		track, ok := value.Text()
		if !ok {
			return ErrReference
		}
		owner, _, err := trackOwner(q, track)
		if err != nil {
			return err
		}
		if !purged[owner] {
			return ErrReference
		}
		after = track
	}
}

func retainedAsset(q Queries, hash string, omitted, purged, protective map[string]bool) (bool, error) {
	for _, role := range roles {
		var after any
		for {
			track, found, err := role.next(q, hash, after)
			if err != nil || !found {
				if err != nil {
					return false, err
				}
				break
			}
			id, ok := track.Text()
			if !ok {
				return true, nil
			}
			held, cached := protective[id]
			if !cached {
				owner, valid, err := trackOwner(q, id)
				if err != nil {
					return false, err
				}
				held = !valid || (!omitted[owner] && !purged[owner])
				protective[id] = held
			}
			if held {
				return true, nil
			}
			after = id
		}
	}
	return false, nil
}

func (role assetRole) next(q Queries, hash string, after any) (store.Value, bool, error) {
	var value store.Value
	query := fmt.Sprintf("SELECT track_id FROM dvr_fragments INDEXED BY %s WHERE %s IS NOT NULL AND %s=?", role.index, role.column, role.column)
	args := []any{hash}
	if after != nil {
		query += " AND track_id>?"
		args = append(args, after)
	}
	err := referenceRow(q, query+" ORDER BY track_id LIMIT 1", args...).Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return value, false, nil
	}
	return value, err == nil, err
}
