package routes

import (
	"slices"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	conversionChanged    = "This catalogue file changed since you chose it. Browse the folder again."
	conversionRecord     = "This file’s catalogue record changed since you chose it, or it has more than one. Browse the folder again."
	conversionScanned    = "Only a present file catalogued by an ordinary scan of this library, with the scan record and catalogue observation of these exact bytes, can be converted. Scan the library again and retry."
	conversionEpisode    = "Only a file catalogued as one whole episode of a series available to this profile can be converted."
	conversionAlias      = "Another catalogue record, scan record or binding correction refers to this physical file (for example after a move, a replacement or a hard link), so Lantern cannot convert it unambiguously. Nothing was changed."
	conversionHistory    = "This file’s current episode or a chosen episode already has viewing history, progress or imported history on this server. Conversion is only for items no profile has watched, so no history is ever moved to a range; nothing was changed."
	conversionPlaying    = "This file or one of these episodes is being played now. Try again after playback ends."
	conversionProvenance = "This file’s catalogue record or provenance changed since this review. Review the conversion again."
	conversionMismatch   = "This review does not match. Review the conversion again."
	conversionGone       = "This review is unavailable. Review the conversion again."
)

type conversionProvenanceRows struct {
	File         *jsjson.Object                  `json:"file"`
	Binding      *jsjson.Object                  `json:"binding"`
	Corrections  []*jsjson.Object                `json:"corrections"`
	Observations []*jsjson.Object                `json:"observations"`
	Probe        *jsjson.Object                  `json:"probe"`
	Sources      []*jsjson.Object                `json:"sources"`
	Coordinates  []*jsjson.Object                `json:"coordinates"`
	Label        jsjson.Optional[*jsjson.Object] `json:"label"`
	LabelEvents  []*jsjson.Object                `json:"labelEvents"`
	Subtitles    []*jsjson.Object                `json:"subtitles"`
	Downloads    []*jsjson.Object                `json:"downloads"`
}

func conversionObjects(s *api.Scope, statement string, value any, table string) ([]*jsjson.Object, error) {
	if table != "" {
		ready, err := tableExists(s, table)
		if err != nil || !ready {
			return []*jsjson.Object{}, err
		}
	}
	rows, err := consolidationRows(s, statement, value)
	return consolidationObjects(rows), err
}

func conversionFirst(rows []*jsjson.Object) *jsjson.Object {
	if len(rows) == 0 {
		return nil
	}
	return rows[0]
}

func readConversionProvenance(s *api.Scope, id, path string) (conversionProvenanceRows, error) {
	var p conversionProvenanceRows
	for _, input := range []struct {
		sql, table, key string
		save            func([]*jsjson.Object)
	}{
		{"SELECT rowid AS file_rowid,* FROM files WHERE id=?", "", id, func(rows []*jsjson.Object) { p.File = conversionFirst(rows) }},
		{"SELECT * FROM file_binding_current WHERE file_id=?", "", id, func(rows []*jsjson.Object) { p.Binding = conversionFirst(rows) }},
		{"SELECT * FROM file_binding_corrections WHERE file_id=? ORDER BY rowid", "", id, func(rows []*jsjson.Object) { p.Corrections = rows }},
		{"SELECT * FROM catalogued_file_identities WHERE file_id=? ORDER BY rowid", "", id, func(rows []*jsjson.Object) { p.Observations = rows }},
		{"SELECT * FROM library_probes WHERE path=?", "", path, func(rows []*jsjson.Object) { p.Probe = conversionFirst(rows) }},
		{"SELECT * FROM file_episode_sources WHERE file_id=?", "", id, func(rows []*jsjson.Object) { p.Sources = rows }},
		{"SELECT * FROM file_episode_coordinates WHERE file_id=? ORDER BY rowid", "file_episode_coordinates", id, func(rows []*jsjson.Object) { p.Coordinates = rows }},
		{"SELECT * FROM media_version_labels WHERE file_id=?", "media_version_labels", id, func(rows []*jsjson.Object) {
			if row := conversionFirst(rows); row != nil {
				p.Label = jsjson.Some(row)
			}
		}},
		{"SELECT * FROM media_version_events WHERE file_id=? ORDER BY rowid", "media_version_events", id, func(rows []*jsjson.Object) { p.LabelEvents = rows }},
		{"SELECT id,file_id,path,language,label FROM subtitles WHERE file_id=? ORDER BY id", "", id, func(rows []*jsjson.Object) { p.Subtitles = rows }},
		{"SELECT * FROM download_files WHERE file_id=? ORDER BY job_id,file_index", "download_files", id, func(rows []*jsjson.Object) { p.Downloads = rows }},
	} {
		rows, err := conversionObjects(s, input.sql, input.key, input.table)
		if err != nil {
			return p, err
		}
		input.save(rows)
	}
	return p, nil
}

func (p conversionProvenanceRows) digest() (string, error) {
	raw, err := jsjson.Marshal([]any{"combined-conversion-provenance-v1", p})
	return digestText(string(raw)), err
}

type combinedFormerBinding struct {
	TitleID     string `json:"titleId"`
	TitleName   string `json:"titleName"`
	EpisodeID   string `json:"episodeId"`
	Season      int    `json:"season"`
	Number      int    `json:"number"`
	EpisodeName string `json:"episodeName"`
}

type conversionRetained struct {
	Observations int  `json:"observations"`
	Scanned      bool `json:"scanned"`
	Corrections  int  `json:"corrections"`
	Numbering    int  `json:"numbering"`
	Downloads    int  `json:"downloads"`
	Sidecars     int  `json:"sidecars"`
	Label        any  `json:"label"`
}

func (p conversionProvenanceRows) retained() conversionRetained {
	label, _ := p.Label.Get()
	return conversionRetained{
		len(p.Observations), p.Probe != nil, len(p.Corrections), len(p.Sources) + len(p.Coordinates),
		len(p.Downloads), len(p.Subtitles), vod.Optional(label, "label"),
	}
}

type conversionSource struct {
	combinedSource
	file       media.Row
	former     combinedEpisodeSnapshot
	formerName string
	provenance conversionProvenanceRows
	digest     string
}

func (c conversionSource) binding() combinedFormerBinding {
	return combinedFormerBinding{c.former.TitleID, c.formerName, c.former.ID, c.former.Season, c.former.Number, c.former.Name}
}

func (c *combinedRoutes) conversionCandidate(s *api.Scope, id string) (conversionSource, error) {
	if err := combinedAdmin(s); err != nil {
		return conversionSource{}, err
	}
	row, err := stagedCombined(s, "candidate", id, s.Now())
	if err != nil {
		return conversionSource{}, err
	}
	return c.verifyConversion(s, row)
}

func (c *combinedRoutes) verifyConversion(s *api.Scope, row media.Row) (conversionSource, error) {
	var result conversionSource
	library, err := c.stagedLibrary(row)
	if err != nil {
		return result, err
	}
	data, err := combinedStagedData(row)
	if err != nil {
		return result, err
	}
	purpose, _ := data.Get("purpose")
	rawFileID, _ := data.Get("fileId")
	fileID, ok := rawFileID.(string)
	if purpose != "conversion" || !ok {
		return result, api.Fail(404, combinedUnavailable)
	}
	path := scanText(row, "path")
	var stat syscall.Stat_t
	if syscall.Lstat(path, &stat) != nil || stat.Mode&syscall.S_IFMT != syscall.S_IFREG {
		return result, api.Fail(409, conversionChanged)
	}
	identity := scanIdentityOf(stat)
	resolver := media.NewPointResolver(c.media, s)
	if actual, err := resolver.MediaPath(path); err != nil || actual != path || !identity.matches(row) {
		return result, api.Fail(409, conversionChanged)
	}
	if stat.Nlink != 1 {
		return result, api.Fail(409, combinedLinked)
	}
	claimed, err := firstRow(s, "SELECT 1 FROM combined_episode_sets WHERE file_id=? OR path=? OR (device=? AND inode=?) LIMIT 1",
		fileID, path, identity.device, identity.inode)
	if err != nil {
		return result, err
	}
	if claimed != nil {
		return result, api.Fail(409, combinedRegistered)
	}
	allowed, err := resolver.WholeFileAllowed(fileID, path)
	if err != nil {
		return result, err
	}
	if !allowed {
		return result, api.Fail(409, bindingPartsRegistered)
	}
	files, err := scanRows(s, "SELECT rowid AS file_rowid,* FROM files WHERE path=? LIMIT 2", path)
	if err != nil {
		return result, err
	}
	if len(files) != 1 || !jsEqual(files[0]["id"], fileID) {
		return result, api.Fail(409, conversionRecord)
	}
	file := files[0]
	if !jsEqual(file["source"], "library") || scanInt(file, "present") != 1 || !jsEqual(file["library_id"], library.ID) {
		return result, api.Fail(409, conversionScanned)
	}
	titleID := scanText(file, "title_id")
	title, err := visibleCombinedTitle(s, titleID)
	if err != nil {
		return result, err
	}
	episode, err := combinedEpisode(s, titleID, scanText(file, "episode_id"))
	if err != nil {
		return result, err
	}
	if title == nil || episode == nil || !jsEqual(title["kind"], "series") {
		return result, api.Fail(409, conversionEpisode)
	}
	if err := checkConversionEvidence(s, fileID, path, library.ID, identity); err != nil {
		return result, err
	}
	provenance, err := readConversionProvenance(s, fileID, path)
	if err != nil {
		return result, err
	}
	digest, err := provenance.digest()
	if err != nil {
		return result, err
	}
	return conversionSource{
		combinedSource: combinedSource{row, library, stat, fileID},
		file:           file, former: *episode, formerName: scanText(title, "name"), provenance: provenance, digest: digest,
	}, nil
}

func checkConversionEvidence(s *api.Scope, fileID, path, library string, identity scanIdentity) error {
	var catalogue, scan, alias bool
	err := s.QueryRow(`SELECT
		EXISTS(SELECT 1 FROM catalogued_file_identities WHERE file_id=?1 AND path=?2 AND device=?4 AND inode=?5 AND size=?6 AND mtime=?7),
		EXISTS(SELECT 1 FROM library_probes WHERE path=?2 AND library_id=?3 AND device=?4 AND inode=?5 AND size=?6 AND mtime=?7 AND ok=1),
		EXISTS(SELECT 1 FROM catalogued_file_identities WHERE file_id<>?1 AND (path=?2 OR (device=?4 AND inode=?5)))
		OR EXISTS(SELECT 1 FROM library_probes WHERE path<>?2 AND device=?4 AND inode=?5)
		OR EXISTS(SELECT 1 FROM file_binding_corrections WHERE file_id<>?1 AND device=?4 AND inode=?5)
		OR EXISTS(SELECT 1 FROM file_binding_corrections WHERE file_id=?1 AND (device<>?4 OR inode<>?5))
		OR EXISTS(SELECT 1 FROM catalogued_file_identities WHERE file_id=?1 AND NOT (path=?2 AND device=?4 AND inode=?5 AND size=?6 AND mtime=?7))`,
		fileID, path, library, identity.device, identity.inode, identity.size, identity.mtime).Scan(&catalogue, &scan, &alias)
	if err != nil {
		return err
	}
	if !catalogue || !scan {
		return api.Fail(409, conversionScanned)
	}
	if alias {
		return api.Fail(409, conversionAlias)
	}
	return nil
}

func (c *combinedRoutes) conversionUnwatched(s *api.Scope, source conversionSource, episodes []string) error {
	episodes = append(slices.Clone(episodes), source.former.ID)
	watched, err := combinedHasHistory(s, episodes, source.fileID)
	if err != nil {
		return err
	}
	if watched {
		return api.Fail(409, conversionHistory)
	}
	if c.vod != nil && c.vod.involves(s.Now(), involvementQuery{
		FileIDs: []string{source.fileID}, Paths: []string{source.path()}, EpisodeIDs: episodes,
	}) {
		return api.Fail(409, conversionPlaying)
	}
	return nil
}

type conversionCandidateFacts struct {
	combinedCandidateFacts
	FileID   string                `json:"fileId"`
	Binding  combinedFormerBinding `json:"binding"`
	Retained conversionRetained    `json:"retained"`
}

func (c *combinedRoutes) conversionFacts(s *api.Scope, row media.Row, timeline vod.ReviewedTimeline, source conversionSource) (conversionCandidateFacts, error) {
	facts, err := c.facts(s, row, timeline)
	retained := source.provenance.retained()
	facts.SidecarCaptions = retained.Sidecars
	return conversionCandidateFacts{facts, source.fileID, source.binding(), retained}, err
}

func (c *combinedRoutes) inspectConversion(r *api.Request) (api.Response, error) {
	if err := combinedRate(r); err != nil {
		return api.Response{}, err
	}
	id := combinedRequestParts(r)[1]
	var initial conversionSource
	if err := r.Read(func(s *api.Scope) error {
		var err error
		initial, err = c.conversionCandidate(s, id)
		if err != nil {
			return err
		}
		return c.conversionUnwatched(s, initial, nil)
	}); err != nil {
		return api.Response{}, err
	}
	check := func(s *api.Scope) (combinedSource, error) {
		source, err := c.conversionCandidate(s, id)
		if err != nil {
			return combinedSource{}, err
		}
		if source.digest != initial.digest {
			return combinedSource{}, api.Fail(409, conversionRecord)
		}
		return source.combinedSource, c.conversionUnwatched(s, source, nil)
	}
	claim, err := r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{initial.scope()}, func(s *api.Scope) error {
		_, err := check(s)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	timeline, err := c.claimedProbe(r, initial.combinedSource, claim, check).timeline(r.Context())
	if err != nil {
		return api.Response{}, err
	}
	data, err := jsjson.Marshal(struct {
		Purpose          string               `json:"purpose"`
		FileID           string               `json:"fileId"`
		Timeline         vod.ReviewedTimeline `json:"timeline"`
		ProvenanceDigest string               `json:"provenanceDigest"`
	}{"conversion", initial.fileID, timeline, initial.digest})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if _, err := check(&w.Scope); err != nil {
			return err
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE combined_episode_staging SET data=? WHERE id=?", string(data), id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	var facts conversionCandidateFacts
	err = r.Read(func(s *api.Scope) error {
		if err := combinedAdmin(s); err != nil {
			return err
		}
		var err error
		facts, err = c.conversionFacts(s, initial.row, timeline, initial)
		return err
	})
	return api.JSON(facts), err
}

func conversionInspectMatch(path string) bool {
	parts := combinedPathParts(path)
	return len(parts) == 2 && parts[0] == "conversions"
}
