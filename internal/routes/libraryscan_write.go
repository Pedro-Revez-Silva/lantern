package routes

import (
	"database/sql"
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

func scanAdoptable(q recordingQueries, root scanRoot, configured map[string]bool) ([]media.Row, error) {
	rows, err := scanRows(q, "SELECT id,path,library_id FROM files WHERE source='library' AND present=1")
	if err != nil {
		return nil, err
	}
	var adopt []media.Row
	for _, row := range rows {
		if !configured[scanText(row, "library_id")] && root.contains(scanText(row, "path")) {
			adopt = append(adopt, row)
		}
	}
	return adopt, nil
}

func scanCombined(q recordingQueries, file scanLocated) (media.Row, error) {
	return firstRow(q, "SELECT * FROM combined_episode_sets WHERE path=? OR (device=? AND inode=?) LIMIT 1", file.verified, file.identity.device, file.identity.inode)
}

func (commit *scanCommit) validate(w scanWriter) error {
	redirects, err := scanLoadRedirects(w)
	if err != nil {
		return err
	}
	var catalog *scanCatalogue
	for _, item := range commit.items {
		if _, absorbed := redirects[item.title]; absorbed {
			return scanFail(409, "failed", fmt.Sprintf("A title in %s was consolidated during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
		}
		combined, err := scanCombined(w, item.scanLocated)
		if err != nil {
			return err
		}
		if combined != nil {
			return scanFail(409, "failed", fmt.Sprintf("A combined episode source in %s was registered during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
		}
		for _, basis := range []*scanBasis{item.basis, item.destination} {
			if basis == nil {
				continue
			}
			now, err := firstRow(w, "SELECT f.title_id,f.episode_id,b.revision"+scanBindingJoin+"WHERE f.id=?", basis.id)
			if err != nil {
				return err
			}
			if now == nil || !numberingEqual(basis.title, now["title_id"].JS()) || !numberingEqual(basis.episode, now["episode_id"].JS()) || !numberingEqual(basis.revision, now["revision"].JS()) {
				return scanFail(409, "failed", fmt.Sprintf("A file binding in %s was corrected during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
			}
		}
		if item.numberingFilename == "" {
			continue
		}
		var selected media.Row
		changed := false
		if item.coordinateMatch {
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
			changed = now == nil || scanText(now.title, "id") != item.title || !numberingEqual(now.episode["id"].JS(), item.episodeID)
			if !changed {
				selected = now.source
			}
		} else {
			selected, err = scanSeriesSource(w, item.title, item.numberingFilename)
			if err != nil {
				return err
			}
		}
		if changed || !numberingEqual(selected["id"].JS(), item.numbering.source) || !numberingEqual(selected["revision"].JS(), item.numbering.revision) {
			return scanFail(409, "failed", fmt.Sprintf("Episode numbering for a series in %s changed during the scan. Nothing in this library was changed; scan it again. %s", commit.root.label(), scanKept))
		}
	}
	return commit.validateSidecars()
}

func scanWriteSubtitles(w scanWriter, fileID string, subtitles []scanSidecar) error {
	if _, err := w.Exec("DELETE FROM subtitles WHERE file_id=?", fileID); err != nil {
		return err
	}
	for _, sub := range subtitles {
		if _, err := w.Exec("INSERT INTO subtitles VALUES (?,?,?,?,?)", digestText(fileID + ":" + sub.path)[:32], fileID, sub.path, sub.language, sub.label); err != nil {
			return err
		}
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

func (item *scanItem) write(w scanWriter, root scanRoot) error {
	const overview = "Discovered in your media library. Metadata and age classification can be added by the administrator."
	if !item.reviewed && !item.coordinateMatch {
		if _, err := w.Exec("INSERT OR IGNORE INTO titles (id,name,kind,year,duration,overview) VALUES (?,?,?,?,?,?)", item.title, item.name, item.kind(), item.year, item.probe.duration, overview); err != nil {
			return err
		}
		if item.number != nil {
			if _, err := w.Exec("INSERT OR IGNORE INTO episodes VALUES (?,?,?,?,?)", item.episodeID, item.title, item.number.season, item.number.episode, fmt.Sprintf("Episode %d", item.number.episode)); err != nil {
				return err
			}
		}
	}
	if _, err := w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,?,?,?,?,?,1,'library',?)
		ON CONFLICT(id) DO UPDATE SET present=1,duration=excluded.duration,resolution=excluded.resolution,library_id=excluded.library_id`,
		item.id, item.title, item.episodeID, item.verified, item.mime, item.probe.duration, item.probe.resolution, root.ID); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT OR IGNORE INTO catalogued_file_identities (file_id,path,device,inode,size,mtime) VALUES (?,?,?,?,?,?)", append([]any{item.id, item.verified}, item.identity.args()...)...); err != nil {
		return err
	}
	if err := item.carryBinding(w, root); err != nil {
		return err
	}
	if err := item.writeNumbering(w); err != nil {
		return err
	}
	if err := scanWriteSubtitles(w, item.id, item.subs); err != nil {
		return err
	}
	_, err := w.Exec(`INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at) VALUES (?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(path) DO UPDATE SET library_id=excluded.library_id,device=excluded.device,inode=excluded.inode,size=excluded.size,
		mtime=excluded.mtime,ok=excluded.ok,duration=excluded.duration,resolution=excluded.resolution,probed_at=excluded.probed_at`,
		item.verified, root.ID, item.identity.device, item.identity.inode, item.identity.size, item.identity.mtime, item.probe.ok,
		item.probe.duration, item.probe.resolution, item.probe.at)
	return err
}

func (commit *scanCommit) apply(w scanWriter) error {
	if err := commit.validate(w); err != nil {
		return err
	}
	adopt, err := scanAdoptable(w, commit.root, commit.configured)
	if err != nil {
		return err
	}
	for _, row := range adopt {
		if _, err := w.Exec("UPDATE files SET library_id=? WHERE id=?", commit.root.ID, row["id"].JS()); err != nil {
			return err
		}
	}
	found := map[string]bool{}
	for _, item := range commit.items {
		found[item.id] = true
	}
	for _, kept := range commit.kept {
		found[kept.id] = true
		if _, err := w.Exec("UPDATE files SET present=1 WHERE id=? AND path=?", kept.id, kept.located.verified); err != nil {
			return err
		}
		if err := scanWriteSubtitles(w, kept.id, kept.subs); err != nil {
			return err
		}
	}
	members, err := scanRows(w, "SELECT id FROM files WHERE source='library' AND present=1 AND library_id=?", commit.root.ID)
	if err != nil {
		return err
	}
	for _, member := range members {
		id := scanText(member, "id")
		if !found[id] {
			if _, err := w.Exec("UPDATE files SET present=0 WHERE id=?", id); err != nil {
				return err
			}
			commit.outcome.Missing++
		}
	}
	for _, item := range commit.items {
		if err := item.write(w, commit.root); err != nil {
			return err
		}
	}
	if err := commit.pruneProbes(w); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO settings VALUES ('last_scan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", scanISO(w.Now())); err != nil {
		return err
	}
	return writeScanOutcome(w, commit.root, commit.outcome)
}

func (commit *scanCommit) pruneProbes(w scanWriter) error {
	kept := map[string]bool{}
	for _, item := range commit.items {
		kept[item.verified] = true
	}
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
	rows, err := scanRows(w, "SELECT path,library_id FROM library_probes")
	if err != nil {
		return err
	}
	for _, row := range rows {
		path := scanText(row, "path")
		if !kept[path] && (scanText(row, "library_id") == commit.root.ID || commit.root.contains(path)) {
			if _, err := w.Exec("DELETE FROM library_probes WHERE path=?", path); err != nil {
				return err
			}
		}
	}
	return nil
}
