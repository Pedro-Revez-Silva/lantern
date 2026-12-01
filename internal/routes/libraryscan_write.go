package routes

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type scanWriter interface {
	recordingQueries
	Exec(string, ...any) (sql.Result, error)
	Now() int64
}

type scanOutcome struct {
	ID       string  `json:"id"`
	Name     string  `json:"name"`
	State    string  `json:"state"`
	Message  *string `json:"message"`
	Files    int     `json:"files"`
	Titles   int     `json:"titles"`
	Probed   int     `json:"probed"`
	Reused   int     `json:"reused"`
	Unprobed int     `json:"unprobed"`
	Skipped  int     `json:"skipped"`
	Missing  int     `json:"missing"`
}

type scanResult struct {
	Files     int           `json:"files"`
	Titles    int           `json:"titles"`
	Libraries []scanOutcome `json:"libraries"`
}

type scanCommit struct {
	root       scanRoot
	configured map[string]bool
	items      []*scanItem
	kept       []scanKeptSource
	outcome    scanOutcome
}

type scanKeptSource struct {
	located scanLocated
	id      string
	subs    []scanSidecar
}

func scanISO(now int64) string {
	return time.UnixMilli(now).UTC().Format("2006-01-02T15:04:05.000Z")
}

func writeScanOutcome(w scanWriter, root scanRoot, result scanOutcome) error {
	now := scanISO(w.Now())
	var success any
	if result.State == "ready" {
		success = now
	}
	message := ""
	if result.Message != nil {
		message = *result.Message
	}
	_, err := w.Exec(`INSERT INTO library_sources (id,name,kind,state,message,scanned_at,succeeded_at,discovered,probed,reused,skipped,missing)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,state=excluded.state,message=excluded.message,
		scanned_at=excluded.scanned_at,succeeded_at=COALESCE(excluded.succeeded_at,library_sources.succeeded_at),
		discovered=CASE WHEN excluded.state='ready' THEN excluded.discovered ELSE library_sources.discovered END,
		probed=CASE WHEN excluded.state='ready' THEN excluded.probed ELSE library_sources.probed END,
		reused=CASE WHEN excluded.state='ready' THEN excluded.reused ELSE library_sources.reused END,
		skipped=CASE WHEN excluded.state='ready' THEN excluded.skipped ELSE library_sources.skipped END,
		missing=CASE WHEN excluded.state='ready' THEN excluded.missing ELSE library_sources.missing END`,
		root.ID, root.Name, root.Kind, result.State, message, now, success, result.Files, result.Probed, result.Reused, result.Skipped, result.Missing)
	return err
}

func scanStrings(values []string) string {
	if len(values) == 0 {
		return "[]"
	}
	data, _ := json.Marshal(values)
	return string(data)
}

func scanAdoptable(q recordingQueries, root scanRoot, configured map[string]bool) ([]media.Row, error) {
	var libraries []string
	for id, present := range configured {
		if present {
			libraries = append(libraries, id)
		}
	}
	rows, err := scanRows(q, `SELECT id,path FROM files
		WHERE source='library' AND present=1 AND COALESCE(library_id,'') NOT IN (SELECT value FROM json_each(?))`, scanStrings(libraries))
	if err != nil {
		return nil, err
	}
	var adopt []media.Row
	for _, row := range rows {
		if root.contains(scanText(row, "path")) {
			adopt = append(adopt, row)
		}
	}
	return adopt, nil
}

func scanCombined(q recordingQueries, file scanLocated) (media.Row, error) {
	return firstRow(q, "SELECT * FROM combined_episode_sets WHERE path=? OR (device=? AND inode=?) LIMIT 1", file.verified, file.identity.device, file.identity.inode)
}

func (commit *scanCommit) validate(w scanWriter, scanID string) error {
	if err := commit.validateRetention(w, scanID); err != nil {
		return err
	}
	redirects, err := scanLoadRedirects(w)
	if err != nil {
		return err
	}
	for _, item := range commit.items {
		if _, absorbed := redirects[item.title]; absorbed {
			return scanFail(409, "failed", fmt.Sprintf("A title in %s was consolidated during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
		}
	}
	combined, err := firstRow(w, `SELECT 1 FROM temp.lantern_scan_stage s
		WHERE s.scan_id=? AND s.kept=0 AND EXISTS (
			SELECT 1 FROM combined_episode_sets c WHERE c.path=s.path OR (c.device=s.device AND c.inode=s.inode)
		) LIMIT 1`, scanID)
	if err != nil {
		return err
	}
	if combined != nil {
		return scanFail(409, "failed", fmt.Sprintf("A combined episode source in %s was registered during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
	}
	binding, err := firstRow(w, `WITH bases(id,title,episode,revision) AS (
			SELECT basis_id,basis_title,basis_episode,basis_revision FROM temp.lantern_scan_stage WHERE scan_id=? AND basis_id IS NOT NULL
			UNION ALL
			SELECT destination_id,destination_title,destination_episode,destination_revision FROM temp.lantern_scan_stage WHERE scan_id=? AND destination_id IS NOT NULL
		)
		SELECT 1 FROM bases x LEFT JOIN files f ON f.id=x.id LEFT JOIN file_binding_current b ON b.file_id=f.id
		WHERE f.id IS NULL OR +f.title_id IS NOT x.title OR +f.episode_id IS NOT x.episode OR +b.revision IS NOT x.revision LIMIT 1`, scanID, scanID)
	if err != nil {
		return err
	}
	if binding != nil {
		return scanFail(409, "failed", fmt.Sprintf("A file binding in %s was corrected during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
	}

	stale := scanFail(409, "failed", fmt.Sprintf("Episode numbering for a series in %s changed during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
	source, err := firstRow(w, `SELECT 1 FROM temp.lantern_scan_stage s
		LEFT JOIN series_sources current ON current.id=(
			SELECT x.id FROM series_sources x
			WHERE x.title_id=s.title_id AND x.kind='library' AND x.indexer_id=0
			AND (x.release_group='' OR substr(s.release_label,-length(x.release_group)-1)='-'||x.release_group)
			ORDER BY length(x.release_group) DESC LIMIT 1
		)
		WHERE s.scan_id=? AND s.release_label IS NOT NULL
		AND (+current.id IS NOT s.numbering_source OR +current.revision IS NOT s.numbering_revision) LIMIT 1`, scanID)
	if err != nil {
		return err
	}
	if source != nil {
		return stale
	}
	var catalog *scanCatalogue
	for _, item := range commit.items {
		if !item.coordinateMatch {
			continue
		}
		if catalog == nil {
			current, err := scanLoadCatalogue(w)
			if err != nil {
				return err
			}
			catalog = &current
		}
		now, err := catalog.coordinate(w, item.numberingFilename, item.numbering.coordinate)
		if err != nil {
			return err
		}
		if now == nil || scanText(now.title, "id") != item.title || !numberingEqual(now.episode["id"].JS(), item.episodeID) ||
			!numberingEqual(now.source["id"].JS(), item.numbering.source) || !numberingEqual(now.source["revision"].JS(), item.numbering.revision) {
			return stale
		}
	}
	return commit.validateSidecars()
}

func (commit *scanCommit) validateRetention(w scanWriter, scanID string) error {
	present, err := cleanupHas(w, "media_file_availability")
	if err != nil || !present {
		return err
	}
	identities, err := cleanupHas(w, "catalogued_file_identities")
	if err != nil {
		return err
	}
	retained := "SELECT 1 FROM temp.lantern_scan_stage s WHERE s.scan_id=?"
	if identities {
		retained += ` AND (
			EXISTS (SELECT 1 FROM media_file_availability a WHERE a.file_id=s.file_id AND a.state<>'available')
			OR EXISTS (SELECT 1 FROM files f JOIN media_file_availability a ON a.file_id=f.id
				WHERE f.path=s.path AND a.state<>'available')
			OR EXISTS (SELECT 1 FROM catalogued_file_identities i JOIN media_file_availability a ON a.file_id=i.file_id
				WHERE i.device=s.device AND i.inode=s.inode AND a.state NOT IN ('available','purged'))
		)`
	}
	blocked, err := cleanupExists(w, retained+" LIMIT 1", scanID)
	if err != nil {
		return err
	}
	if blocked {
		return scanFail(409, "failed", fmt.Sprintf("A file in %s became unavailable during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
	}
	return nil
}

func (item *scanItem) carryBinding(w scanWriter, root scanRoot) error {
	if item.renamedFrom == "" || !item.reviewed || item.basis == nil || item.basis.id == item.id {
		return nil
	}
	before, err := firstRow(w, "SELECT f.title_id,f.episode_id,b.revision,b.correction_id"+scanBindingJoin+"WHERE f.id=?", item.id)
	if err != nil {
		return err
	}
	if before == nil {
		return scanFail(409, "failed", "The destination media entry changed. Scan the library again.")
	}
	base := scanInt(before, "revision")
	correctionID, now := randomID(), w.Now()
	details := jsjson.NewObject()
	details.Set("carriedFrom", item.basis.id)
	details.Set("previousCorrection", before["correction_id"].JS())
	provenance, err := jsjson.Marshal(details)
	if err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT INTO file_binding_corrections (id,file_id,action,revision,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,
		carried_from,device,inode,size,mtime,origin,library_id,provenance,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		correctionID, item.id, "carry", base+1, base, before["title_id"].JS(), before["episode_id"].JS(),
		item.title, item.episodeID, item.basis.id, item.identity.device, item.identity.inode, item.identity.size,
		item.identity.mtime, "library", root.ID, string(provenance), now); err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT INTO file_binding_current (file_id,revision,title_id,episode_id,correction_id,updated_at) VALUES (?,?,?,?,?,?)
		ON CONFLICT(file_id) DO UPDATE SET revision=excluded.revision,title_id=excluded.title_id,
		episode_id=excluded.episode_id,correction_id=excluded.correction_id,updated_at=excluded.updated_at`,
		item.id, base+1, item.title, item.episodeID, correctionID, now); err != nil {
		return err
	}
	_, err = w.Exec("UPDATE files SET title_id=?,episode_id=? WHERE id=?", item.title, item.episodeID, item.id)
	return err
}

func (item *scanItem) writeNumbering(w scanWriter) error {
	if item.renamedFrom != "" && item.episodeID != nil {
		result, err := w.Exec(`INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin,actor_id,created_at)
			SELECT ?,s.source_id,s.source_revision,s.source_season,s.source_episode,s.episode_id,s.evidence,s.origin,s.actor_id,s.created_at
			FROM file_episode_sources s JOIN files f ON f.id=s.file_id WHERE f.path=? AND f.source='library' AND s.episode_id=?`,
			item.id, item.renamedFrom, item.episodeID)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if count == 1 {
			_, err = w.Exec(`INSERT OR IGNORE INTO file_episode_coordinates (file_id,source_id,source_revision,scheme,coordinate,episode_id,origin,created_at)
				SELECT ?,c.source_id,c.source_revision,c.scheme,c.coordinate,c.episode_id,c.origin,c.created_at
				FROM file_episode_coordinates c JOIN files f ON f.id=c.file_id WHERE f.path=? AND f.source='library' AND c.episode_id=?`,
				item.id, item.renamedFrom, item.episodeID)
			if err != nil {
				return err
			}
		}
	}
	source := item.numbering
	if item.episodeID == nil || source == nil {
		return nil
	}
	result, err := w.Exec(`INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin) VALUES (?,?,?,?,?,?,?,'library')`,
		item.id, source.source, source.revision, source.season, source.episode, item.episodeID, source.evidence)
	if err != nil || source.coordinate == nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil || count != 1 {
		return err
	}
	_, err = w.Exec(`INSERT OR IGNORE INTO file_episode_coordinates (file_id,source_id,source_revision,scheme,coordinate,episode_id,origin,created_at) VALUES (?,?,?,?,?,?,'library',?)`,
		item.id, source.source, source.revision, source.coordinate.Kind, source.coordinate.Value, item.episodeID, w.Now())
	return err
}

func (commit *scanCommit) apply(w scanWriter, scanID string) error {
	if err := commit.validate(w, scanID); err != nil {
		return err
	}
	adopt, err := scanAdoptable(w, commit.root, commit.configured)
	if err != nil {
		return err
	}
	if len(adopt) > 0 {
		ids := make([]string, 0, len(adopt))
		for _, row := range adopt {
			ids = append(ids, scanText(row, "id"))
		}
		if _, err := w.Exec("UPDATE files SET library_id=? WHERE id IN (SELECT value FROM json_each(?))", commit.root.ID, scanStrings(ids)); err != nil {
			return err
		}
	}
	if len(commit.kept) > 0 {
		if _, err := w.Exec(`UPDATE files SET present=1 WHERE (id,path) IN
			(SELECT file_id,path FROM temp.lantern_scan_stage WHERE scan_id=? AND kept=1)`, scanID); err != nil {
			return err
		}
	}
	missing, err := w.Exec(`UPDATE files SET present=0 WHERE source='library' AND present=1 AND library_id=?
		AND id NOT IN (SELECT file_id FROM temp.lantern_scan_stage WHERE scan_id=?)`, commit.root.ID, scanID)
	if err != nil {
		return err
	}
	missingCount, err := missing.RowsAffected()
	if err != nil {
		return err
	}
	commit.outcome.Missing = int(missingCount)

	if err := commit.pruneProbes(w, scanID); err != nil {
		return err
	}
	if err := commit.applyRows(w, scanID); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO settings VALUES ('last_scan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", scanISO(w.Now())); err != nil {
		return err
	}
	return writeScanOutcome(w, commit.root, commit.outcome)
}

func (commit *scanCommit) applyRows(w scanWriter, scanID string) error {
	const overview = "Discovered in your media library. Metadata and age classification can be added by the administrator."
	for _, step := range []struct {
		query string
		args  []any
	}{
		{`INSERT OR IGNORE INTO titles (id,name,kind,year,duration,overview)
			SELECT title_id,title_name,kind,year,duration,? FROM temp.lantern_scan_stage WHERE scan_id=? AND synthesize=1 ORDER BY seq`, []any{overview, scanID}},
		{`INSERT OR IGNORE INTO episodes
			SELECT episode_id,title_id,season,episode_number,episode_name FROM temp.lantern_scan_stage WHERE scan_id=? AND synthesize=1 AND season IS NOT NULL ORDER BY seq`, []any{scanID}},
		{`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
			SELECT file_id,title_id,episode_id,path,mime,duration,resolution,1,'library',? FROM temp.lantern_scan_stage WHERE scan_id=? AND kept=0 ORDER BY seq
			ON CONFLICT(id) DO UPDATE SET present=1,duration=excluded.duration,resolution=excluded.resolution,library_id=excluded.library_id`, []any{commit.root.ID, scanID}},
		{`INSERT OR IGNORE INTO catalogued_file_identities (file_id,path,device,inode,size,mtime)
			SELECT file_id,path,device,inode,size,mtime FROM temp.lantern_scan_stage WHERE scan_id=? AND kept=0 ORDER BY seq`, []any{scanID}},
	} {
		if _, err := w.Exec(step.query, step.args...); err != nil {
			return err
		}
	}
	for _, item := range commit.items {
		if err := item.carryBinding(w, commit.root); err != nil {
			return err
		}
		if item.renamedFrom != "" || (item.numbering != nil && item.numbering.coordinate != nil) {
			if err := item.writeNumbering(w); err != nil {
				return err
			}
		}
	}
	for _, step := range []struct {
		query string
		args  []any
	}{
		{`INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin)
			SELECT file_id,numbering_source,numbering_revision,numbering_season,numbering_episode,episode_id,numbering_evidence,'library'
			FROM temp.lantern_scan_stage WHERE scan_id=? AND plain_numbering=1 ORDER BY seq`, []any{scanID}},
		{`DELETE FROM subtitles WHERE file_id IN (SELECT file_id FROM temp.lantern_scan_stage WHERE scan_id=?)`, []any{scanID}},
		{`WITH last_stage AS (
			SELECT MAX(seq) seq FROM temp.lantern_scan_stage WHERE scan_id=? GROUP BY file_id
		)
			INSERT INTO subtitles (id,file_id,path,language,label)
			SELECT sub.value->>0,s.file_id,sub.value->>1,sub.value->>2,sub.value->>3
			FROM last_stage l JOIN temp.lantern_scan_stage s ON s.scan_id=? AND s.seq=l.seq
			CROSS JOIN json_each(s.subtitles) sub
			WHERE s.subtitles<>'[]' ORDER BY s.seq,sub.key`, []any{scanID, scanID}},
		{`INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at)
			SELECT path,?,device,inode,size,mtime,probe_ok,duration,resolution,probed_at FROM temp.lantern_scan_stage WHERE scan_id=? AND kept=0 ORDER BY seq
			ON CONFLICT(path) DO UPDATE SET library_id=excluded.library_id,device=excluded.device,inode=excluded.inode,size=excluded.size,
			mtime=excluded.mtime,ok=excluded.ok,duration=excluded.duration,resolution=excluded.resolution,probed_at=excluded.probed_at`, []any{commit.root.ID, scanID}},
	} {
		if _, err := w.Exec(step.query, step.args...); err != nil {
			return err
		}
	}
	return nil
}

func (commit *scanCommit) pruneProbes(w scanWriter, scanID string) error {
	kept := map[string]bool{}
	claimed, err := scanRows(w, "SELECT path FROM combined_episode_sets WHERE library_id=?", commit.root.ID)
	if err != nil {
		return err
	}
	for _, row := range claimed {
		kept[scanText(row, "path")] = true
	}
	retention, err := firstRow(w, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_file_availability'")
	if err != nil {
		return err
	}
	if retention != nil {
		rows, err := scanRows(w, "SELECT f.path FROM media_file_availability a JOIN files f ON f.id=a.file_id WHERE a.state<>'available' AND f.library_id=?", commit.root.ID)
		if err != nil {
			return err
		}
		for _, row := range rows {
			kept[scanText(row, "path")] = true
		}
	}
	rows, err := scanRows(w, `SELECT path,library_id FROM library_probes WHERE path NOT IN
		(SELECT path FROM temp.lantern_scan_stage WHERE scan_id=? AND kept=0)`, scanID)
	if err != nil {
		return err
	}
	var expired []string
	for _, row := range rows {
		path := scanText(row, "path")
		if !kept[path] && (scanText(row, "library_id") == commit.root.ID || commit.root.contains(path)) {
			expired = append(expired, path)
		}
	}
	if len(expired) == 0 {
		return nil
	}
	_, err = w.Exec("DELETE FROM library_probes WHERE path IN (SELECT value FROM json_each(?))", scanStrings(expired))
	return err
}
