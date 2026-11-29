package routes

import (
	"fmt"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const (
	bindingReviewUnavailable = "This review is unavailable. Review the file again."
	bindingReviewMismatch    = "This review does not match. Review the file again."
	bindingReviewExpired     = "This review expired. Review the file again."
	bindingChanged           = "This file’s binding changed since this review. Review it again."
)

func bindingReviewInput(r *api.Request) (*jsjson.Object, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return nil, err
	}
	key := api.Text(api.Length(1, 100))
	return api.StrictShape(raw,
		api.Field{Name: "fileId", Check: key},
		api.Field{Name: "expectedRevision", Check: api.Integer(0, 1e9)},
		api.Field{Name: "targetTitleId", Check: key},
		api.Field{Name: "targetEpisodeId", Check: api.Nullable(key)},
		api.Field{Name: "note", Optional: true, Check: api.Nullable(api.Text(api.Length(0, 200), func(text string) (string, bool) {
			return text, strings.IndexFunc(text, func(r rune) bool { return r < 32 || r == 127 }) == -1
		}))},
	)
}

func (b fileBindingRoutes) acquire(r *api.Request, resource api.ClaimResource) (*api.Claim, error) {
	return r.AcquireClaim(r.Context(), "conversion", []api.ClaimResource{resource}, bindingAdmin)
}

type bindingPreview struct {
	ID           string           `json:"id"`
	Digest       string           `json:"digest"`
	Created      int64            `json:"createdAt"`
	Expires      int64            `json:"expiresAt"`
	FileID       any              `json:"fileId"`
	BaseRevision int              `json:"baseRevision"`
	Change       string           `json:"change"`
	File         bindingFileFacts `json:"file"`
	From         *bindingItem     `json:"from"`
	To           *bindingItem     `json:"to"`
	Note         any              `json:"note"`
	Effects      any              `json:"effects"`
}

func (b fileBindingRoutes) preview(r *api.Request) (api.Response, error) {
	input, err := bindingReviewInput(r)
	if err != nil {
		return api.Response{}, err
	}
	now := r.Now()
	fileID := numberingValue(input, "fileId")
	var preliminary bindingSource
	if err := r.Read(func(s *api.Scope) error {
		if err := bindingAdmin(s); err != nil {
			return err
		}
		var err error
		preliminary, err = b.view(s).correctable(fileID)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	resource := preliminary.claimResource()
	claim, err := b.acquire(r, resource)
	if err != nil {
		return api.Response{}, err
	}
	defer claim.Release()
	preview := bindingPreview{ID: randomID(), Created: now, Expires: now + 600000, FileID: preliminary.file["id"].JS()}
	if note, ok := numberingValue(input, "note").(string); ok {
		if trimmed := jsstring.Trim(note); trimmed != "" {
			preview.Note = trimmed
		}
	}
	var checked bindingSource
	var target, episode media.Row
	if err := r.Write(func(w *api.Writing) error {
		if err := bindingAdmin(&w.Scope); err != nil {
			return err
		}
		view := b.view(&w.Scope)
		var err error
		checked, err = view.correctable(fileID)
		if err != nil {
			return err
		}
		if checked.claimResource() != resource {
			return api.Fail(409, bindingLostSource)
		}
		revision, err := bindingRevision(w, fileID)
		if err != nil {
			return err
		}
		preview.BaseRevision = scanInt(revision, "revision")
		if preview.BaseRevision != int(numberingValue(input, "expectedRevision").(float64)) {
			return api.Fail(409, "This file’s binding changed. Review the file again.")
		}
		target, episode, err = view.resolveTarget(numberingValue(input, "targetTitleId"), numberingValue(input, "targetEpisodeId"))
		if err != nil {
			return err
		}
		if numberingEqual(target["id"].JS(), checked.file["title_id"].JS()) && numberingEqual(episode["id"].JS(), checked.file["episode_id"].JS()) {
			return api.Fail(400, "This file is already bound to that item.")
		}
		if err := claim.Check(&w.Scope); err != nil {
			return err
		}
		return preview.persist(w, checked, target, episode)
	}); err != nil {
		return api.Response{}, err
	}
	response, err := b.read(r, func(view bindingView) (any, error) {
		facts, _, _, err := view.summary(checked.file, true)
		if err != nil {
			return nil, err
		}
		preview.File = facts
		preview.Change = bindingChange(checked.title, target)
		preview.From, err = view.item(checked.file["title_id"].JS(), checked.file["episode_id"].JS(), true)
		if err != nil {
			return nil, err
		}
		preview.To, err = view.item(target["id"].JS(), episode["id"].JS(), true)
		if err != nil {
			return nil, err
		}
		preview.Effects, err = view.effects(checked.file, target["id"].JS(), episode["id"].JS())
		return preview, err
	})
	response.Status = 201
	return response, err
}

func bindingChange(from, to media.Row) string {
	switch {
	case scanText(from, "kind") == "movie" && scanText(to, "kind") == "series":
		return "movie-to-series"
	case scanText(from, "kind") == "series" && scanText(to, "kind") == "movie":
		return "series-to-movie"
	case numberingEqual(from["id"].JS(), to["id"].JS()):
		return "same-title-episode"
	default:
		return "cross-title"
	}
}

func (p *bindingPreview) persist(w *api.Writing, checked bindingSource, target, episode media.Row) error {
	fromTitle, fromEpisode := checked.file["title_id"].JS(), checked.file["episode_id"].JS()
	toTitle, toEpisode := target["id"].JS(), episode["id"].JS()
	identity := checked.identity
	encoded, err := jsjson.Marshal([]any{"file-binding-v1", p.ID, w.Profile.ID, w.Profile.AccountID, p.FileID, p.BaseRevision, fromTitle, fromEpisode, toTitle, toEpisode,
		identity.device, identity.inode, identity.size, identity.mtime, p.Note, p.Expires})
	if err != nil {
		return err
	}
	p.Digest = digestText(string(encoded))
	if _, err := w.Exec("DELETE FROM file_binding_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)", p.Created, p.Created-86400000); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM file_binding_previews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM file_binding_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM file_binding_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)"); err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO file_binding_previews (id,digest,profile_id,account_id,file_id,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,
		device,inode,size,mtime,note,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		p.ID, p.Digest, w.Profile.ID, w.Profile.AccountID, p.FileID, p.BaseRevision, fromTitle, fromEpisode, toTitle, toEpisode,
		identity.device, identity.inode, identity.size, identity.mtime, p.Note, p.Created, p.Expires)
	return err
}

func (v bindingView) effects(file media.Row, toTitle, toEpisode any) (any, error) {
	id, fromTitle, fromEpisode := file["id"].JS(), file["title_id"].JS(), file["episode_id"].JS()
	source, err := v.readable(fromTitle, fromEpisode)
	if err != nil {
		return nil, err
	}
	fromPromotions, err := v.promotions(fromTitle)
	if err != nil {
		return nil, err
	}
	source = catalogue.PreferUpgraded(fromPromotions, fromEpisode, source)
	remaining := 0
	for _, row := range source {
		if !numberingEqual(row["id"].JS(), id) {
			remaining++
		}
	}
	target, err := v.readable(toTitle, toEpisode)
	if err != nil {
		return nil, err
	}
	toPromotions, err := v.promotions(toTitle)
	if err != nil {
		return nil, err
	}
	after := append(slices.Clone(target), file)
	slices.SortStableFunc(after, func(a, b media.Row) int { return scanInt(a, "rid") - scanInt(b, "rid") })
	after = catalogue.PreferUpgraded(toPromotions, toEpisode, after)
	titleRemains := numberingEqual(fromTitle, toTitle)
	if !titleRemains {
		rows, err := scanRows(v, "SELECT path FROM files WHERE title_id=? AND present=1 AND id<>?", fromTitle, id)
		if err != nil {
			return nil, err
		}
		titleRemains = slices.ContainsFunc(rows, func(row media.Row) bool { return v.resolver.Readable(scanText(row, "path")) })
	}
	sourceRequests, err := bindingCount(v, "SELECT COUNT(*) n FROM interests WHERE title_id=? AND withdrawn=0", fromTitle)
	if err != nil {
		return nil, err
	}
	targetRequests, err := bindingCount(v, "SELECT COUNT(*) n FROM interests WHERE title_id=? AND withdrawn=0", toTitle)
	if err != nil {
		return nil, err
	}
	sidecars, err := bindingCount(v, "SELECT COUNT(*) n FROM subtitles WHERE file_id=?", id)
	if err != nil {
		return nil, err
	}
	imports, err := bindingCount(v, "SELECT COUNT(*) n FROM download_files WHERE file_id=?", id)
	if err != nil {
		return nil, err
	}
	evidence, err := firstRow(v, "SELECT 1 FROM file_episode_sources WHERE file_id=?", id)
	if err != nil {
		return nil, err
	}
	label, err := v.label(id)
	if err != nil {
		return nil, err
	}
	display := label["label"].JS()
	if display == nil && versionEditions[scanText(label, "edition")] != "" {
		display = label["edition"].JS()
	}
	return bindingObject(
		"source", bindingObject("versionsBefore", len(source), "versionsAfter", remaining, "itemUnavailableAfter", remaining == 0,
			"titleUnavailableAfter", !titleRemains,
			"defaultChanges", len(source) > 0 && numberingEqual(source[0]["id"].JS(), id) && remaining > 0,
			"activeRequests", sourceRequests),
		"target", bindingObject("versionsBefore", len(target), "versionsAfter", len(target)+1, "itemAvailableAfter", true,
			"becomesDefault", numberingEqual(after[0]["id"].JS(), id), "activeRequests", targetRequests),
		"retained", bindingObject("label", display, "labelRevision", scanInt(label, "revision"), "sidecarSubtitles", sidecars,
			"episodeSourceEvidence", evidence != nil, "downloadImports", imports),
	), nil
}

func bindingConfirmInput(r *api.Request) (string, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return "", err
	}
	input, err := api.StrictShape(raw,
		api.Field{Name: "digest", Check: api.Text(api.Matches(bindingDigest))},
		api.Field{Name: "acknowledge", Check: func(value any) (any, bool) { return value, value == true }},
	)
	if err != nil {
		return "", err
	}
	return numberingValue(input, "digest").(string), nil
}

func (b fileBindingRoutes) pending(r *api.Request, id, digest string, now int64) (*api.ClaimResource, error) {
	var scope *api.ClaimResource
	err := r.Read(func(s *api.Scope) error {
		if err := bindingAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, `SELECT f.id,f.library_id,p.device,p.inode FROM file_binding_previews p JOIN files f ON f.id=p.file_id
			WHERE p.id=? AND p.profile_id=? AND p.account_id=? AND p.digest=? AND p.confirmed_at IS NULL AND p.expires_at>?`,
			id, s.Profile.ID, s.Profile.AccountID, digest, now)
		if err != nil || row == nil {
			return err
		}
		scope = &api.ClaimResource{Scope: "file", ID: scanText(row, "id"), LibraryID: scanText(row, "library_id"),
			Device: media.CanonicalPhysical(scanText(row, "device")), Inode: media.CanonicalPhysical(scanText(row, "inode"))}
		return nil
	})
	return scope, err
}

func (b fileBindingRoutes) confirm(r *api.Request, id string) (api.Response, error) {
	digest, err := bindingConfirmInput(r)
	if err != nil {
		return api.Response{}, err
	}
	now := r.Now()
	resource, err := b.pending(r, id, digest, now)
	if err != nil {
		return api.Response{}, err
	}
	var claim *api.Claim
	if resource != nil {
		claim, err = b.acquire(r, *resource)
		if err != nil {
			return api.Response{}, err
		}
		defer claim.Release()
	}
	var correction any
	var replayed bool
	if err := r.Write(func(w *api.Writing) error {
		var err error
		correction, replayed, err = b.commit(w, id, digest, resource, claim, now)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	return b.read(r, func(view bindingView) (any, error) { return view.receipt(correction, replayed) })
}

func (b fileBindingRoutes) commit(w *api.Writing, id, digest string, resource *api.ClaimResource, claim *api.Claim, now int64) (any, bool, error) {
	if err := bindingAdmin(&w.Scope); err != nil {
		return nil, false, err
	}
	row, err := firstRow(w, "SELECT * FROM file_binding_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
	if err != nil {
		return nil, false, err
	}
	if row == nil {
		return nil, false, api.Fail(404, bindingReviewUnavailable)
	}
	if !jsEqual(row["digest"], digest) {
		return nil, false, api.Fail(409, bindingReviewMismatch)
	}
	if !row["confirmed_at"].IsNull() {
		return row["correction_id"].JS(), true, nil
	}
	if int64(scanInt(row, "expires_at")) <= now {
		return nil, false, api.Fail(409, bindingReviewExpired)
	}
	view := b.view(&w.Scope)
	source, err := view.correctable(row["file_id"].JS())
	if err != nil {
		return nil, false, err
	}
	file := source.file
	current, err := bindingRevision(w, file["id"].JS())
	if err != nil {
		return nil, false, err
	}
	base := scanInt(current, "revision")
	if base != scanInt(row, "base_revision") || !strictlyEqual(file["title_id"], row["from_title_id"]) || !strictlyEqual(file["episode_id"], row["from_episode_id"]) {
		return nil, false, api.Fail(409, bindingChanged)
	}
	if !source.identity.matches(row) {
		return nil, false, api.Fail(409, "The file changed on disk since this review. Review it again.")
	}
	title, episode, err := view.resolveTarget(row["to_title_id"].JS(), row["to_episode_id"].JS())
	if err != nil {
		return nil, false, err
	}
	if resource == nil || *resource != source.claimResource() {
		return nil, false, api.Fail(409, bindingLostSource)
	}
	if err := claim.Check(&w.Scope); err != nil {
		return nil, false, err
	}
	correction, err := saveBinding(w, source, row, current, title, episode, base, now)
	return correction, false, err
}

func saveBinding(w *api.Writing, source bindingSource, row, current, title, episode media.Row, base int, now int64) (string, error) {
	fileID := source.file["id"].JS()
	toTitle, toEpisode := title["id"].JS(), episode["id"].JS()
	provenance, err := bindingProvenance(w, fileID, current["correction_id"].JS(), toEpisode)
	if err != nil {
		return "", err
	}
	update, err := w.Exec("UPDATE files SET title_id=?,episode_id=? WHERE id=? AND title_id=? AND episode_id IS ?",
		toTitle, toEpisode, fileID, row["from_title_id"].JS(), row["from_episode_id"].JS())
	if err != nil {
		return "", err
	}
	changed, err := update.RowsAffected()
	if err != nil {
		return "", err
	}
	if changed != 1 {
		return "", api.Fail(409, bindingChanged)
	}
	id, revision := randomID(), base+1
	identity := source.identity
	if _, err := w.Exec(`INSERT INTO file_binding_corrections (id,file_id,action,revision,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,
		actor_id,actor_account_id,preview_id,device,inode,size,mtime,origin,library_id,provenance,note,at)
		VALUES (?,?,'correct',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		id, fileID, revision, base, row["from_title_id"].JS(), row["from_episode_id"].JS(), toTitle, toEpisode, w.Profile.ID, w.Profile.AccountID, row["id"].JS(),
		identity.device, identity.inode, identity.size, identity.mtime, source.file["source"].JS(), source.file["library_id"].JS(), provenance, row["note"].JS(), now); err != nil {
		return "", err
	}
	if _, err := w.Exec(`INSERT INTO file_binding_current (file_id,revision,title_id,episode_id,correction_id,updated_at) VALUES (?,?,?,?,?,?)
		ON CONFLICT(file_id) DO UPDATE SET revision=excluded.revision,title_id=excluded.title_id,episode_id=excluded.episode_id,
		correction_id=excluded.correction_id,updated_at=excluded.updated_at`, fileID, revision, toTitle, toEpisode, id, now); err != nil {
		return "", err
	}
	_, err = w.Exec("UPDATE file_binding_previews SET confirmed_at=?,correction_id=? WHERE id=?", now, id, row["id"].JS())
	return id, err
}

func bindingProvenance(q recordingQueries, id, previous, to any) (string, error) {
	row, err := firstRow(q, "SELECT source_id,source_revision,episode_id,origin FROM file_episode_sources WHERE file_id=?", id)
	if err != nil {
		return "", err
	}
	imports, err := scanRows(q, "SELECT job_id,file_index FROM download_files WHERE file_id=? ORDER BY job_id,file_index", id)
	if err != nil {
		return "", err
	}
	result := jsjson.NewObject()
	var evidence *jsjson.Object
	if row != nil {
		evidence = jsjson.NewObject()
		for _, field := range []struct{ key, col string }{{"origin", "origin"}, {"sourceId", "source_id"}, {"sourceRevision", "source_revision"}, {"episodeId", "episode_id"}} {
			evidence.Set(field.key, row[field.col].JS())
		}
	}
	list := make([]any, 0, len(imports))
	for _, row := range imports {
		entry := jsjson.NewObject()
		entry.Set("jobId", row["job_id"].JS())
		entry.Set("fileIndex", row["file_index"].JS())
		list = append(list, entry)
	}
	if evidence == nil {
		result.Set("episodeSource", nil)
	} else {
		result.Set("episodeSource", evidence)
	}
	result.Set("downloadImports", list)
	result.Set("previousCorrectionId", previous)
	result.Set("overridesEpisodeSource", row != nil && !numberingEqual(row["episode_id"].JS(), to))
	encoded, err := jsjson.Marshal(result)
	return string(encoded), err
}

func (v bindingView) receipt(id any, replayed bool) (any, error) {
	row, err := firstRow(v, "SELECT * FROM file_binding_corrections WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, fmt.Errorf("file binding correction is missing")
	}
	file, err := firstRow(v, "SELECT title_id,episode_id FROM files WHERE id=?", row["file_id"].JS())
	if err != nil {
		return nil, err
	}
	current, err := bindingRevision(v, row["file_id"].JS())
	if err != nil {
		return nil, err
	}
	from, err := v.item(row["from_title_id"].JS(), row["from_episode_id"].JS(), true)
	if err != nil {
		return nil, err
	}
	to, err := v.item(row["to_title_id"].JS(), row["to_episode_id"].JS(), true)
	if err != nil {
		return nil, err
	}
	item, err := v.item(file["title_id"].JS(), file["episode_id"].JS(), true)
	if err != nil {
		return nil, err
	}
	return bindingObject("correctionId", id, "fileId", row["file_id"].JS(), "revision", row["revision"].JS(),
		"replayed", replayed, "at", row["at"].JS(), "from", from, "to", to,
		"current", bindingObject("revision", scanInt(current, "revision"), "item", item,
			"superseded", !strictlyEqual(current["revision"], row["revision"]))), nil
}
