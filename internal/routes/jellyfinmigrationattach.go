package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

const (
	sourceAttachmentMissing  = "This item is not an uncatalogued episode of this review."
	sourceAttachmentNotFile  = "The file is missing, not a regular file, or a link. Nothing is attached."
	sourceAttachmentAnchors  = "The files that prove this series changed in Lantern after the review. Start a new migration."
	sourceAttachmentSeries   = "Jellyfin’s series does not match exactly one Lantern series through files both hold. Consolidate it, or attach after its first episode is catalogued."
	sourceAttachmentScanning = "A library scan is running. Add these files after it finishes."
	sourceAttachmentMulti    = "Jellyfin treats this file as several episodes. Review its boundaries instead."
)

var sourceAttachmentNumbered = regexp.MustCompile(`(?i)[ ._-](?:S[0-9]{1,3}[ ._-]*E[0-9]{1,4}|[0-9]{1,3}x[0-9]{1,4})`)

type sourceAttachmentTarget struct {
	TitleID     string `json:"titleId"`
	TitleName   string `json:"titleName"`
	EpisodeID   string `json:"episodeId"`
	EpisodeName string `json:"episodeName"`
	Creates     bool   `json:"creates"`
}
type sourceAttachmentEntry struct {
	Ref        string                  `json:"ref"`
	Name       string                  `json:"sourceName"`
	Season     *int64                  `json:"season"`
	Episode    *int64                  `json:"episode"`
	File       string                  `json:"file"`
	Duration   any                     `json:"duration"`
	Resolution any                     `json:"resolution"`
	Target     *sourceAttachmentTarget `json:"target"`
	Refusal    *string                 `json:"refusal"`
}
type sourceAttachmentCaption struct {
	Path     string `json:"path"`
	Language string `json:"language"`
	Label    string `json:"label"`
}
type sourceAttachmentCheck struct {
	entry     sourceAttachmentEntry
	row       media.Row
	item      *migrationSourceItem
	path      string
	library   string
	physical  *metadataSourceFileIdentity
	subtitles []sourceAttachmentCaption
	anchors   []*jsjson.Object
}

func (h *jellyfinMigration) attachment(r *api.Request, id string, confirm bool, raw any) (any, error) {
	fields := []api.Field{{Name: "refs", Check: checkedArray(25, api.Text(api.Matches(metadataReviewID)))}}
	if confirm {
		fields = append(fields, api.Field{Name: "digest", Check: api.Text(api.Matches(migrationDigestShape))})
	}
	input, err := api.StrictShape(raw, fields...)
	if err != nil {
		return nil, err
	}
	refs, err := migrationStringValues(metadataField(input, "refs"))
	if err != nil || len(refs) == 0 {
		return nil, api.Fail(400, api.MessageInvalidFields)
	}
	var run media.Row
	var replay any
	var conf jellyfinMetadataConfig
	var rows []media.Row
	digest := migrationObjectText(input, "digest")
	err = h.read(r, func(s *api.Scope) error {
		if confirm {
			existing, err := sourceAttachmentReceipt(s, digest)
			if err != nil {
				return err
			}
			if existing != nil {
				replay = existing
				return nil
			}
		}
		var err error
		run, err = migrationInReview(s, id)
		if err != nil {
			return err
		}
		conf, err = h.configuration(s)
		return err
	})
	if err != nil || replay != nil {
		return replay, err
	}
	if conf.revision != scanText(run, "config_revision") {
		return nil, h.markStale(r, id)
	}
	if err := h.pin(r, conf, run); err != nil {
		return nil, err
	}
	wanted := []string{}
	for _, ref := range refs {
		if !slices.Contains(wanted, ref) {
			wanted = append(wanted, ref)
		}
	}
	err = h.read(r, func(s *api.Scope) error {
		matches, err := scanRows(s, `SELECT * FROM jellyfin_migration_items WHERE migration_id=? AND kind='episode' AND match='unmatched' ORDER BY rowid`, id)
		if err != nil {
			return err
		}
		for _, row := range matches {
			if slices.Contains(wanted, api.Digest(id + ":" + scanText(row, "item_id"))[:32]) {
				rows = append(rows, row)
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	libraries := []string{}
	ids := []string{}
	for _, row := range rows {
		library := scanText(row, "library_id")
		ids = append(ids, scanText(row, "item_id"))
		if !slices.Contains(libraries, library) {
			libraries = append(libraries, library)
		}
	}
	var claim *api.Claim
	if len(libraries) > 0 {
		refs := make([]api.ClaimResource, 0, len(libraries))
		for _, library := range libraries {
			refs = append(refs, api.ClaimResource{Scope: "library", ID: library, LibraryID: library})
		}
		claim, err = r.AcquireClaim(r.Context(), "import", refs, func(s *api.Scope) error {
			if err := metadataAdministrator(s); err != nil {
				return err
			}
			return sourceAttachmentScanCheck(s, libraries)
		})
		if err != nil {
			return nil, err
		}
		defer claim.Release()
	}
	server := scanText(run, "server_id")
	live, err := conf.migrationItemsByID(r.Context(), server, ids)
	if err != nil {
		return nil, err
	}
	checks := make([]sourceAttachmentCheck, 0, len(wanted))
	for _, ref := range wanted {
		index := slices.IndexFunc(rows, func(row media.Row) bool { return api.Digest(id + ":" + scanText(row, "item_id"))[:32] == ref })
		if index < 0 {
			checks = append(checks, sourceAttachmentCheck{entry: sourceAttachmentEntry{Ref: ref, Refusal: migrationPtr(sourceAttachmentMissing)}, subtitles: []sourceAttachmentCaption{}})
			continue
		}
		row := rows[index]
		checked, err := h.checkAttachment(r, conf, claim, id, ref, row, live[scanText(row, "item_id")])
		if err != nil {
			return nil, err
		}
		checks = append(checks, checked)
	}
	for i := range checks {
		e := &checks[i].entry
		if e.Target == nil || e.Refusal != nil {
			continue
		}
		var same int
		for _, other := range checks {
			if other.entry.Target != nil && other.entry.Target.EpisodeID == e.Target.EpisodeID {
				same++
			}
		}
		if same > 1 {
			e.Refusal = migrationPtr("Another file in this batch is for the same episode.")
		}
	}
	entries := make([]sourceAttachmentEntry, 0, len(checks))
	files := make([][]any, 0, len(checks))
	ok := true
	for _, c := range checks {
		entries = append(entries, c.entry)
		files = append(files, []any{migrationPtr(c.path), c.physical, c.row["fingerprint"].JS(), c.subtitles, c.anchors})
		ok = ok && c.entry.Refusal == nil
	}
	current, err := metadataDigest(migrationObject("migration", id, "entries", entries, "files", files))
	if err != nil {
		return nil, err
	}
	if !confirm {
		return migrationObject("migrationId", id, "entries", entries, "digest", current, "canConfirm", ok), nil
	}
	if digest != current {
		return nil, api.Fail(409, "These files changed since you reviewed them. Review them again; nothing was attached.")
	}
	for _, e := range entries {
		if e.Refusal != nil {
			return nil, api.Fail(409, *e.Refusal)
		}
	}
	var receipt any
	err = h.write(r, func(w *api.Writing) error {
		earlier, err := sourceAttachmentReceipt(w, digest)
		if err != nil {
			return err
		}
		if earlier != nil {
			receipt = earlier
			return nil
		}
		if claim != nil {
			if err := claim.Check(&w.Scope); err != nil {
				return err
			}
		}
		run, err := migrationInReview(w, id)
		if err != nil {
			return err
		}
		live, err := h.configuration(w)
		if err != nil {
			return err
		}
		if live.revision != scanText(run, "config_revision") {
			return api.Fail(409, migrationStale)
		}
		if err := sourceAttachmentScanCheck(w, libraries); err != nil {
			return err
		}
		for _, checked := range checks {
			title, anchors, reason, err := sourceAttachmentSeriesProof(w, id, checked.item.SeriesID, checked.library)
			if err != nil {
				return err
			}
			before, _ := migrationJSON(checked.anchors)
			after, _ := migrationJSON(anchors)
			if reason != "" || scanText(title, "id") != checked.entry.Target.TitleID || before != after {
				return api.Fail(409, sourceAttachmentAnchors)
			}
		}
		batch := randomHex(16)
		attached := make([]*jsjson.Object, 0, len(checks))
		for _, checked := range checks {
			entry, err := h.commitAttachment(w, run, batch, checked)
			if err != nil {
				return err
			}
			attached = append(attached, entry)
		}
		receipt = migrationObject("id", batch, "migrationId", id, "attached", attached, "appliedAt", w.Now(), "alreadyApplied", false)
		encoded, err := migrationJSON(receipt)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO source_episode_attachment_batches (id,migration_id,digest,receipt,actor_id,at) VALUES (?,?,?,?,?,?)",
			batch, id, digest, encoded, w.Profile.ID, w.Now())
		return err
	})
	return receipt, err
}

func sourceAttachmentReceipt(q recordingQueries, digest string) (*jsjson.Object, error) {
	row, err := migrationFirstRow(q, "SELECT receipt FROM source_episode_attachment_batches WHERE digest=?", digest)
	if err != nil || row == nil {
		return nil, err
	}
	raw, err := jsjson.Parse(scanText(row, "receipt"))
	if err != nil {
		return nil, err
	}
	receipt, ok := raw.(*jsjson.Object)
	if !ok {
		return nil, api.ErrUnproven
	}
	receipt.Set("alreadyApplied", true)
	return receipt, nil
}

func sourceAttachmentScanCheck(q recordingQueries, libraries []string) error {
	for _, library := range libraries {
		active, err := sourceRowExists(q, `SELECT 1 FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id
			WHERE c.kind='scan' AND r.scope='library' AND r.target_id=? LIMIT 1`, library)
		if err != nil {
			return err
		}
		if active {
			return api.Fail(409, sourceAttachmentScanning)
		}
	}
	return nil
}

func sourceAttachmentSeriesProof(q recordingQueries, id string, series *string, library string) (media.Row, []*jsjson.Object, string, error) {
	basis := []*jsjson.Object{}
	if series == nil {
		return nil, basis, sourceAttachmentSeries, nil
	}
	anchors, err := scanRows(q, `SELECT i.item_id,i.file_id,i.title_id,i.episode_id,f.title_id file_title,f.episode_id file_episode,
		f.present,f.library_id,b.revision binding,COALESCE(rt.title_id,f.title_id) current_file_title,COALESCE(ri.title_id,i.title_id) current_staged_title
		FROM jellyfin_migration_items i LEFT JOIN files f ON f.id=i.file_id LEFT JOIN file_binding_current b ON b.file_id=i.file_id
		LEFT JOIN title_redirects rt ON rt.old_id=f.title_id LEFT JOIN title_redirects ri ON ri.old_id=i.title_id
		WHERE i.migration_id=? AND i.kind='episode' AND i.match='exact' AND json_extract(i.snapshot,'$.seriesId')=? ORDER BY i.item_id`, id, *series)
	if err != nil {
		return nil, basis, "", err
	}
	changed := false
	titles := []string{}
	for _, row := range anchors {
		basis = append(basis, migrationObject("item", row["item_id"].JS(), "file", row["file_id"].JS(),
			"title", row["file_title"].JS(), "episode", row["file_episode"].JS(), "present", row["present"].JS(),
			"library", row["library_id"].JS(), "binding", row["binding"].JS()))
		current := scanText(row, "current_file_title")
		changed = changed || scanInt(row, "present") != 1 || scanText(row, "file_episode") != scanText(row, "episode_id") ||
			scanText(row, "library_id") != library || current != scanText(row, "current_staged_title")
		if !slices.Contains(titles, current) {
			titles = append(titles, current)
		}
	}
	if changed {
		return nil, basis, sourceAttachmentAnchors, nil
	}
	if len(titles) != 1 {
		return nil, basis, sourceAttachmentSeries, nil
	}
	title, err := migrationFirstRow(q, `SELECT * FROM titles WHERE id=? AND kind='series' AND NOT EXISTS
		(SELECT 1 FROM title_redirects WHERE old_id=titles.id)`, titles[0])
	if err != nil {
		return nil, basis, "", err
	}
	if title == nil {
		return nil, basis, sourceAttachmentSeries, nil
	}
	return title, basis, "", nil
}

func sourceAttachmentTargetOf(q recordingQueries, title media.Row, season, number int64) (*sourceAttachmentTarget, string, error) {
	series := scanText(title, "id")
	target := &sourceAttachmentTarget{TitleID: series, TitleName: scanText(title, "name")}
	existing, err := migrationFirstRow(q, "SELECT * FROM episodes WHERE title_id=? AND season=? AND number=?", series, season, number)
	if err != nil {
		return nil, "", err
	}
	if existing != nil {
		target.EpisodeID, target.EpisodeName = scanText(existing, "id"), scanText(existing, "name")
		occupied, err := sourceRowExists(q, "SELECT 1 FROM files WHERE episode_id=?", target.EpisodeID)
		if err != nil {
			return nil, "", err
		}
		if occupied {
			return nil, "That Lantern episode already has a file. Adding another version is a separate review.", nil
		}
	} else {
		target.EpisodeID = fmt.Sprintf("%s-s%de%d", series, season, number)
		target.EpisodeName = fmt.Sprintf("Episode %d", number)
		target.Creates = true
		occupied, err := sourceRowExists(q, "SELECT 1 FROM episodes WHERE id=?", target.EpisodeID)
		if err != nil {
			return nil, "", err
		}
		if occupied {
			return nil, "The episode id Lantern would use is already taken. Nothing is attached.", nil
		}
	}
	return target, "", nil
}

func (h *jellyfinMigration) checkAttachment(r *api.Request, conf jellyfinMetadataConfig, claim *api.Claim, id, ref string, row media.Row, live *migrationSourceItem) (sourceAttachmentCheck, error) {
	var out sourceAttachmentCheck
	item, err := stagedMigrationItem(scanText(row, "snapshot"))
	if err != nil {
		return out, err
	}
	entry := sourceAttachmentEntry{Ref: ref, Name: item.Name, Season: item.Season, Episode: item.Episode}
	if item.Path != nil {
		entry.File = filepath.Base(*item.Path)
	}
	out = sourceAttachmentCheck{entry: entry, row: row, item: item, library: scanText(row, "library_id"), subtitles: []sourceAttachmentCaption{}}
	switch {
	case live == nil:
		out.entry.Refusal = migrationPtr("Jellyfin no longer has this item.")
	case !item.Valid || !live.Valid:
		out.entry.Refusal = migrationPtr("Jellyfin’s answer for this item was incomplete. Nothing is attached.")
	default:
		sum, err := metadataDigest(live)
		if err != nil {
			return out, err
		}
		switch {
		case sum != scanText(row, "fingerprint"):
			out.entry.Refusal = migrationPtr("This item changed in Jellyfin after the review. Start a new migration.")
		case item.Season == nil || item.Episode == nil:
			out.entry.Refusal = migrationPtr("Jellyfin gives this item no single season and episode number. Lantern does not guess one.")
		case item.EpisodeEnd != nil && *item.EpisodeEnd != *item.Episode:
			out.entry.Refusal = migrationPtr(sourceAttachmentMulti)
		}
	}
	if out.entry.Refusal != nil {
		return out, nil
	}
	mapping, ok := migrationSourceMapping(conf, out.library)
	var local string
	if ok && item.Path != nil {
		local = mapping.mapPath(*item.Path)
	}
	var info syscall.Stat_t
	var descriptor *os.File
	defer func() {
		if descriptor != nil {
			descriptor.Close()
		}
	}()
	var basis []*jsjson.Object
	err = h.read(r, func(s *api.Scope) error {
		title, anchors, reason, err := sourceAttachmentSeriesProof(s, id, item.SeriesID, out.library)
		if err != nil {
			return err
		}
		basis = anchors
		if reason != "" {
			out.entry.Refusal = &reason
			out.anchors = basis
			return nil
		}
		foreign, err := sourceRowExists(s, "SELECT 1 FROM files WHERE title_id=? AND (library_id IS NULL OR library_id<>?)", scanText(title, "id"), out.library)
		if err != nil {
			return err
		}
		if foreign {
			out.entry.Refusal = migrationPtr("The Lantern series keeps its files in a different library.")
			return nil
		}
		target, reason, err := sourceAttachmentTargetOf(s, title, *item.Season, *item.Episode)
		if err != nil {
			return err
		}
		if reason != "" {
			out.entry.Refusal = &reason
			return nil
		}
		out.entry.Target = target
		out.anchors = basis
		if claim != nil {
			if err := claim.Check(s); err != nil {
				return err
			}
		}
		if !ok || local == "" {
			out.entry.Refusal = migrationPtr("The file is outside the folders mapped to this Lantern library.")
			return nil
		}
		if err := syscall.Lstat(local, &info); err != nil || info.Mode&syscall.S_IFMT != syscall.S_IFREG {
			out.entry.Refusal = migrationPtr(sourceAttachmentNotFile)
			return nil
		}
		facts := sourceAttachmentIdentity(info)
		resolver := media.NewPointResolver(h.media, s)
		unavailable, err := resolver.LifecycleUnavailable(local, facts.Device, facts.Inode)
		if err != nil {
			return err
		}
		if unavailable {
			out.entry.Refusal = migrationPtr("Lantern keeps this file out of its library. Nothing is attached.")
			return nil
		}
		verified, err := resolver.MediaPath(local)
		if err != nil {
			out.entry.Refusal = migrationPtr(sourceAttachmentNotFile)
			return nil
		}
		root, err := filepath.EvalSymlinks(mapping.local)
		if err != nil || verified != local || !scanInside(root, verified) {
			out.entry.Refusal = migrationPtr("The file is outside the folders mapped to this Lantern library.")
			return nil
		}
		if scanMIME[strings.ToLower(nodepath.Ext(verified))] == "" {
			out.entry.Refusal = migrationPtr(sourceAttachmentNotFile)
			return nil
		}
		if reason := sourceAttachmentFilename(verified, item); reason != "" {
			out.entry.Refusal = &reason
			return nil
		}
		catalogued, err := sourceRowExists(s, "SELECT 1 FROM files WHERE path=?", verified)
		if err != nil {
			return err
		}
		if catalogued {
			out.entry.Refusal = migrationPtr("Lantern already catalogues this file. Scan the library and start again.")
			return nil
		}
		claimed, err := resolver.PathClaimed(verified)
		if err != nil {
			return err
		}
		if claimed {
			out.entry.Refusal = migrationPtr("Lantern keeps this file as combined episodes. Nothing is attached.")
			return nil
		}
		moved, err := sourceRowExists(s, `SELECT 1 FROM library_probes p JOIN files f ON f.path=p.path WHERE p.device=? AND p.inode=? AND p.size=? AND p.mtime=? AND p.path<>?`,
			facts.Device, facts.Inode, facts.Size, facts.MTime, verified)
		if err != nil {
			return err
		}
		if moved {
			out.entry.Refusal = migrationPtr("This file looks like a catalogued file that moved. Scan the library first.")
			return nil
		}
		descriptor, err = media.OpenForServing(h.media, s, media.LibraryFile(verified))
		if err != nil {
			out.entry.Refusal = migrationPtr(sourceAttachmentNotFile)
			return nil
		}
		return nil
	})
	if err != nil || out.entry.Refusal != nil {
		return out, err
	}
	if h.scanner == nil || h.scanner.runner == nil {
		out.entry.Refusal = migrationPtr("Lantern’s media prober cannot read this file. Nothing is attached.")
		return out, nil
	}
	ctx := r.Context()
	if claim != nil {
		ctx = claim.Context()
	}
	probe := h.scanner.probe(ctx, descriptor)
	after, err := statPath(local)
	if err != nil || !sameReadIdentity(info, after) {
		out.entry.Refusal = migrationPtr(sourceAttachmentNotFile)
		return out, nil
	}
	if !probe.ok {
		out.entry.Refusal = migrationPtr("Lantern’s media prober cannot read this file. Nothing is attached.")
		return out, nil
	}
	err = h.read(r, func(s *api.Scope) error {
		if claim != nil {
			if err := claim.Check(s); err != nil {
				return err
			}
		}
		sidecarReader := combinedRoutes{media: h.media}
		sidecars, err := sidecarReader.sidecars(s, local, mapping.library)
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		for _, sub := range sidecars {
			out.subtitles = append(out.subtitles, sourceAttachmentCaption{sub.path, sub.language, sub.label})
		}
		return nil
	})
	if err != nil {
		return out, err
	}
	identity := sourceAttachmentIdentity(info)
	out.path, out.physical = local, &identity
	out.entry.Duration, out.entry.Resolution = probe.duration, probe.resolution
	return out, nil
}

func sourceAttachmentIdentity(info syscall.Stat_t) metadataSourceFileIdentity {
	return metadataSourceFileIdentity{
		strconv.FormatUint(uint64(info.Dev), 10), strconv.FormatUint(info.Ino, 10),
		strconv.FormatInt(info.Size, 10), strconv.FormatInt(info.Mtim.Nano(), 10),
	}
}

func sourceAttachmentFilename(path string, item *migrationSourceItem) string {
	base := filepath.Base(path)
	name := strings.TrimSuffix(base, nodepath.Ext(base))
	classified := classifyAcquisitionNumber(name)
	if sourceAttachmentNumbered.MatchString(name) {
		switch classified.kind {
		case "episode":
			return "Lantern can number this file from its name. Scan the library and start again."
		case "unknown":
			return classified.reason
		default:
			return sourceAttachmentMulti
		}
	}
	switch classified.kind {
	case "coordinate":
		return ""
	case "episode":
		if int64(classified.season) == *item.Season && int64(classified.number) == *item.Episode {
			return ""
		}
		return "The file name gives a different season or episode than Jellyfin. Nothing is guessed."
	case "unknown":
		if classified.reason == classifyAcquisitionNumber("").reason && classified.coordinate == nil {
			return ""
		}
		return classified.reason
	default:
		return sourceAttachmentMulti
	}
}

func (h *jellyfinMigration) commitAttachment(w *api.Writing, run media.Row, batch string, c sourceAttachmentCheck) (*jsjson.Object, error) {
	t := c.entry.Target
	const fileChanged = "A file or its Lantern series changed while it was checked. Nothing was attached."
	const episodeChanged = "That Lantern episode changed while the files were checked. Nothing was attached."
	current, err := statPath(c.path)
	if err != nil || sourceAttachmentIdentity(current) != *c.physical {
		return nil, api.Fail(409, fileChanged)
	}
	exists, err := sourceRowExists(w, "SELECT 1 FROM files WHERE path=?", c.path)
	if err != nil {
		return nil, err
	}
	if exists {
		return nil, api.Fail(409, fileChanged)
	}
	title, err := sourceRowExists(w, "SELECT 1 FROM titles WHERE id=? AND kind='series' AND NOT EXISTS (SELECT 1 FROM title_redirects WHERE old_id=titles.id)", t.TitleID)
	if err != nil {
		return nil, err
	}
	if !title {
		return nil, api.Fail(409, fileChanged)
	}
	episode, err := migrationFirstRow(w, "SELECT * FROM episodes WHERE id=?", t.EpisodeID)
	if err != nil {
		return nil, err
	}
	if t.Creates {
		position, err := sourceRowExists(w, "SELECT 1 FROM episodes WHERE title_id=? AND season=? AND number=?", t.TitleID, c.item.Season, c.item.Episode)
		if err != nil {
			return nil, err
		}
		if episode != nil || position {
			return nil, api.Fail(409, "A Lantern episode appeared while the files were checked. Nothing was attached.")
		}
		if _, err := w.Exec("INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)", t.EpisodeID, t.TitleID, c.item.Season, c.item.Episode, t.EpisodeName); err != nil {
			return nil, err
		}
	} else {
		occupied, err := sourceRowExists(w, "SELECT 1 FROM files WHERE episode_id=?", t.EpisodeID)
		if err != nil {
			return nil, err
		}
		if episode == nil || scanText(episode, "title_id") != t.TitleID || occupied {
			return nil, api.Fail(409, episodeChanged)
		}
	}
	file := "file-" + api.Digest(c.path)[:24]
	taken, err := sourceRowExists(w, "SELECT 1 FROM files WHERE id=?", file)
	if err != nil {
		return nil, err
	}
	if taken {
		return nil, api.Fail(409, "The file id Lantern would use is already taken. Nothing was attached.")
	}
	duration := c.entry.Duration
	if duration == nil {
		duration = 0
	}
	if _, err := w.Exec(`INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
		VALUES (?,?,?,?,?,?,?,1,'library',?)`, file, t.TitleID, t.EpisodeID, c.path, scanMIME[strings.ToLower(nodepath.Ext(c.path))], duration, c.entry.Resolution, c.library); err != nil {
		return nil, err
	}
	physical := c.physical
	if _, err := w.Exec(`INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at) VALUES (?,?,?,?,?,?,1,?,?,?)
		ON CONFLICT(path) DO UPDATE SET library_id=excluded.library_id,device=excluded.device,inode=excluded.inode,size=excluded.size,mtime=excluded.mtime,
		ok=excluded.ok,duration=excluded.duration,resolution=excluded.resolution,probed_at=excluded.probed_at`,
		c.path, c.library, physical.Device, physical.Inode, physical.Size, physical.MTime, duration, c.entry.Resolution, w.Now()); err != nil {
		return nil, err
	}
	for _, s := range c.subtitles {
		if _, err := w.Exec("INSERT INTO subtitles VALUES (?,?,?,?,?)", api.Digest(file + ":" + s.Path)[:32], file, s.Path, s.Language, s.Label); err != nil {
			return nil, err
		}
	}
	if _, err := w.Exec(`INSERT OR IGNORE INTO catalogued_file_identities (file_id,path,device,inode,size,mtime) VALUES (?,?,?,?,?,?)`,
		file, c.path, physical.Device, physical.Inode, physical.Size, physical.MTime); err != nil {
		return nil, err
	}
	server := scanText(run, "server_id")
	for _, bind := range []struct {
		kind, native string
		source       *string
	}{{"episode", t.EpisodeID, &c.item.ID}, {"media-source", file, c.item.MediaSourceID}} {
		if bind.source == nil {
			continue
		}
		target, err := migrationExternalTarget(w, server, bind.kind, *bind.source)
		if err != nil {
			return nil, err
		}
		if target == "" {
			if err := bindMigrationExternalIdentity(w, h.media, "jellyfin", server, bind.kind, *bind.source, bind.native); err != nil {
				return nil, err
			}
		}
	}
	identity, _ := migrationJSON(c.physical)
	if _, err := w.Exec(`INSERT INTO source_episode_attachments (file_id,batch_id,migration_id,source,server_id,item_id,title_id,episode_id,created_episode,
		source_season,source_episode,path,identity,actor_id,at) VALUES (?,?,?,'jellyfin',?,?,?,?,?,?,?,?,?,?,?)`,
		file, batch, scanText(run, "id"), server, c.item.ID, t.TitleID, t.EpisodeID, flag(t.Creates), c.item.Season, c.item.Episode, c.path, identity, w.Profile.ID, w.Now()); err != nil {
		return nil, err
	}
	return migrationObject("ref", c.entry.Ref, "fileId", file, "episodeId", t.EpisodeID, "titleId", t.TitleID), nil
}
