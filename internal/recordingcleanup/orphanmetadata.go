package recordingcleanup

import (
	"database/sql"
	"errors"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/store"
)

const orphanClaimBudget = 256
const orphanTrackBudget = 64

type OrphanDecision struct {
	State  string `json:"state"`
	Reason string `json:"reason"`
}

type OrphanMetadataOwner struct {
	ID, Owner string
	Valid     func(Queries) bool
}

type OrphanAssetClock struct {
	fileeffects.Identity
	Changed, Born int64
}

func (f OrphanAssetClock) Bytes() int64 {
	bytes, _ := strconv.ParseInt(f.Size, 10, 64)
	return bytes
}

func (f OrphanAssetClock) Latest() int64 {
	mtime, _ := strconv.ParseInt(f.Mtime, 10, 64)
	return max(f.Born, f.Changed, mtime)
}

func unresolvedOrphan(reason string) OrphanDecision {
	return OrphanDecision{"unresolved", reason}
}

func protectedOrphan(reason string) OrphanDecision {
	return OrphanDecision{"protected", reason}
}

func OrphanMetadata(q Queries, hash string, asset OrphanAssetClock, now int64, owner *OrphanMetadataOwner) OrphanDecision {
	reason, err := orphanMetadata(q, hash, asset, now, owner)
	if err != nil {
		return unresolvedOrphan("reference-unknown")
	}
	return reason
}

func orphanMetadata(q Queries, hash string, asset OrphanAssetClock, now int64, owner *OrphanMetadataOwner) (OrphanDecision, error) {
	if !fileeffects.ValidHash(hash) {
		return OrphanDecision{}, ErrReference
	}
	var row int
	err := referenceRow(q, "SELECT 1 FROM settings WHERE key='recording_purge_restored'").Scan(&row)
	if err == nil {
		return protectedOrphan("restore-required"), nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return OrphanDecision{}, err
	}
	decision, err := orphanReferences(q, hash)
	if err != nil || decision.State != "" {
		return decision, err
	}
	return orphanOwnership(q, hash, asset, now, owner)
}

func orphanReferences(q Queries, hash string) (OrphanDecision, error) {
	if err := referenceIndexes(q); err != nil {
		return unresolvedOrphan("indexes-unavailable"), nil
	}
	var invalid store.Value
	err := referenceRow(q, "SELECT track_id FROM dvr_fragments INDEXED BY dvr_fragment_invalid_reference WHERE "+invalidReference+" LIMIT 1").Scan(&invalid)
	if err == nil {
		return unresolvedOrphan("reference-unknown"), nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return OrphanDecision{}, err
	}
	media, err := schemaTable(q, "dvr_recording_media")
	if err != nil {
		return OrphanDecision{}, err
	}
	seen, purged := 0, false
	for _, role := range roles {
		var after any
		for {
			raw, found, err := role.next(q, hash, after)
			if err != nil {
				return OrphanDecision{}, err
			}
			if !found {
				break
			}
			seen++
			track, ok := raw.Text()
			if !ok || seen > orphanTrackBudget {
				return unresolvedOrphan("reference-unknown"), nil
			}
			var owner, existing store.Value
			err = referenceRow(q, `SELECT t.recording_id,r.id FROM dvr_tracks t LEFT JOIN dvr_recordings r
				ON r.id=t.recording_id WHERE t.id=?`, track).Scan(&owner, &existing)
			if err != nil {
				return OrphanDecision{}, err
			}
			id, idOK := owner.Text()
			joined, joinedOK := existing.Text()
			if !idOK || !joinedOK || id != joined {
				return unresolvedOrphan("reference-unknown"), nil
			}
			if !media {
				return OrphanDecision{"referenced", "referenced"}, nil
			}
			state, err := orphanReferenceState(q, id)
			if err != nil {
				return OrphanDecision{}, err
			}
			if state != "purged" {
				return OrphanDecision{"referenced", "referenced"}, nil
			}
			purged = true
			after = track
		}
	}
	if purged {
		return protectedOrphan("purged-reference"), nil
	}
	return OrphanDecision{}, nil
}

func orphanReferenceState(q Queries, recording string) (string, error) {
	rows, err := q.Query("SELECT state FROM dvr_recording_media WHERE recording_id=? LIMIT 2", recording)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	state := "available"
	if rows.Next() {
		var raw store.Value
		if err := rows.Scan(&raw); err != nil {
			return "", err
		}
		state, _ = raw.Text()
		if (state != "available" && state != "hidden" && state != "purged") || rows.Next() {
			return "", ErrAvailability
		}
	}
	return state, rows.Err()
}

func orphanOwnership(q Queries, hash string, file OrphanAssetClock, now int64, own *OrphanMetadataOwner) (OrphanDecision, error) {
	for _, table := range []string{"media_claims", "media_claim_resources"} {
		present, err := schemaTable(q, table)
		if err != nil {
			return OrphanDecision{}, err
		}
		if !present {
			return unresolvedOrphan("claim-unknown"), nil
		}
		var found int
		err = referenceRow(q, "SELECT 1 FROM "+table+" LIMIT 1 OFFSET ?", orphanClaimBudget).Scan(&found)
		if err == nil {
			return unresolvedOrphan("claim-budget"), nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return OrphanDecision{}, err
		}
	}
	var missing int
	err := referenceRow(q, `SELECT 1 FROM media_claims c WHERE NOT EXISTS
		(SELECT 1 FROM media_claim_resources r WHERE r.claim_id=c.id) LIMIT 1`).Scan(&missing)
	if err == nil {
		return unresolvedOrphan("claim-unknown"), nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return OrphanDecision{}, err
	}
	for index, columns := range map[string][]string{
		"media_claim_resources_target":   {"scope", "target_id"},
		"media_claim_resources_library":  {"library_id"},
		"media_claim_resources_physical": {"device", "inode"},
	} {
		if err := checkIndex(q, index, columns...); err != nil {
			return unresolvedOrphan("claim-unknown"), nil
		}
	}
	if own != nil && (own.Valid == nil || !own.Valid(q)) {
		return unresolvedOrphan("claim-unknown"), nil
	}
	rows, err := q.Query(`SELECT c.id,c.owner,c.kind,c.created_at,r.scope,r.target_id,r.device,r.inode
		FROM media_claim_resources r LEFT JOIN media_claims c ON c.id=r.claim_id
		WHERE r.library_id=? OR (r.scope='library' AND r.target_id=?)
		  OR (r.library_id IS NULL AND r.scope IN ('recording','asset'))
		  OR (r.device=? AND r.inode=?) LIMIT ?`,
		api.ArchiveScopeID, api.ArchiveScopeID, file.Device, file.Inode, orphanClaimBudget+1)
	if err != nil {
		return OrphanDecision{}, err
	}
	defer rows.Close()
	for rows.Next() {
		decision, err := orphanClaimDecision(rows, hash, file, now, own)
		if err != nil || decision.State != "" {
			return decision, err
		}
	}
	return OrphanDecision{}, rows.Err()
}

func orphanClaimDecision(rows *sql.Rows, hash string, file OrphanAssetClock, now int64, own *OrphanMetadataOwner) (OrphanDecision, error) {
	var id, owner, kind, created, scope, target, device, inode store.Value
	if err := rows.Scan(&id, &owner, &kind, &created, &scope, &target, &device, &inode); err != nil {
		return OrphanDecision{}, err
	}
	if own != nil && id.JS() == own.ID && owner.JS() == own.Owner {
		return OrphanDecision{}, nil
	}
	allowed := []string{"scan", "playback", "cache", "import", "conversion", "capture", "trim", "lifecycle"}
	k, _ := kind.Text()
	t, _ := scope.Text()
	key, _ := target.Text()
	at, number := created.JS().(float64)
	if !slices.Contains(allowed, k) || !slices.Contains([]string{"library", "recording", "asset", "file"}, t) ||
		key == "" || !number || at < 0 || at > float64(now) || at != float64(int64(at)) {
		return unresolvedOrphan("claim-unknown"), nil
	}
	if k == "capture" || k == "trim" {
		return protectedOrphan("publication-pending"), nil
	}
	if t == "library" && key == api.ArchiveScopeID || t == "asset" && key == hash ||
		device.JS() == file.Device && inode.JS() == file.Inode {
		return protectedOrphan("owned"), nil
	}
	if int64(at) <= file.Latest()/1000000 {
		return protectedOrphan("claim-age"), nil
	}
	return OrphanDecision{}, nil
}
