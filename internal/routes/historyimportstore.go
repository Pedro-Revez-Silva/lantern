package routes

import (
	"net/http"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const historyUnavailable = "This import preview is not available."
const historyCommitted = "This preview was already imported."
const historyPreviewTTL = int64(30 * time.Minute / time.Millisecond)
const historyMaxLifetime = int64(4 * time.Hour / time.Millisecond)
const historyDay = int64(24 * time.Hour / time.Millisecond)

func historyGuard(s *api.Scope) error {
	if s.Profile.AccountID == "demo-household" {
		return api.Fail(403, "Demo profiles cannot import viewing history.")
	}
	return nil
}

func historyOwned(s *api.Scope, id string) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM history_import_previews WHERE id=? AND profile_id=?", id, s.Profile.ID)
	if err == nil && row == nil {
		return nil, api.Fail(404, historyUnavailable)
	}
	return row, err
}

func historyTerminalError(row media.Row) error {
	switch scanText(row, "state") {
	case "expired":
		return api.Fail(410, "This preview expired. Upload the export again.")
	case "superseded":
		return api.Fail(410, "A newer upload replaced this preview.")
	}
	return nil
}

func checkHistoryLive(w *api.Writing, row media.Row, now int64, refused *error) error {
	if err := historyTerminalError(row); err != nil {
		return err
	}
	if scanText(row, "state") == "pending" && api.Number(row["expires_at"].JS()) <= float64(now) {
		_, err := w.Exec(`UPDATE history_import_previews SET state='expired',snapshot=json_set(snapshot,'$.items',json('[]')) WHERE id=?`, row["id"].JS())
		if err == nil {
			*refused = api.Fail(410, "This preview expired. Upload the export again.")
		}
		return err
	}
	return nil
}

type historyResponse func() (any, error)

func historyWritePreview(r *api.Request, id string, work func(*api.Writing, media.Row, int64) (historyResponse, error)) (api.Response, error) {
	var build historyResponse
	var refused error
	now := r.Now()
	err := r.Write(func(w *api.Writing) error {
		if err := historyGuard(&w.Scope); err != nil {
			return err
		}
		row, err := historyOwned(&w.Scope, id)
		if err != nil {
			return err
		}
		if err := checkHistoryLive(w, row, now, &refused); err != nil || refused != nil {
			return err
		}
		build, err = work(w, row, now)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if refused != nil {
		return api.Response{}, refused
	}
	body, err := build()
	return api.JSON(body), err
}

func historyLoadDecisions(row media.Row) (historyDecisions, error) {
	raw, err := api.ParseColumn(row["decisions"].JS())
	if err != nil {
		return historyDecisions{}, err
	}
	mappings, ok := arrValue(raw, "mappings").(*jsjson.Object)
	if !ok {
		return historyDecisions{}, api.ErrUnproven
	}
	decisions := historyDecisions{Mappings: mappings}
	for _, ref := range arrList(raw, "overrides") {
		decisions.Overrides = append(decisions.Overrides, api.JSString(ref))
	}
	return decisions, nil
}

func historyStoredPlan(s *api.Scope, row media.Row) (historySnapshot, historyPlan, error) {
	snapshot, err := loadHistorySnapshot(scanText(row, "snapshot"))
	if err != nil {
		return historySnapshot{}, historyPlan{}, err
	}
	decisions, err := historyLoadDecisions(row)
	if err != nil {
		return historySnapshot{}, historyPlan{}, err
	}
	result, err := planHistoryImport(s, row, snapshot, decisions)
	return snapshot, result, err
}

func historyDTO(row media.Row, snapshot historySnapshot, plan *historyPlan, receipt media.Row) (any, error) {
	digest, binding := scanText(row, "digest"), "bound"
	summary := any(historyEmptySummary(0))
	entries := []historyEntry{}
	if plan != nil {
		digest, binding, summary = plan.digest, plan.binding, plan.summary
		for _, effect := range plan.effects {
			entries = append(entries, effect.entry)
		}
	} else if receipt != nil {
		var err error
		summary, err = api.ParseColumn(receipt["summary"].JS())
		if err != nil {
			return nil, err
		}
	}
	return seerrObject("id", row["id"].JS(), "digest", digest, "state", row["state"].JS(), "expiresAt", row["expires_at"].JS(), "createdAt", row["created_at"].JS(),
		"source", seerrObject("format", snapshot.Format, "label", row["label"].JS(), "exportedAt", snapshot.ExportedAt, "partial", snapshot.Partial, "items", snapshot.Total),
		"binding", binding, "summary", summary, "entries", entries, "importId", row["import_id"].JS()), nil
}

func createHistoryPreview(r *api.Request, user string, input any) (api.Response, error) {
	if err := r.Read(historyGuard); err != nil {
		return api.Response{}, err
	}
	if user == "" || jsstring.Length(user) > 100 {
		return api.Response{}, api.Fail(400, "Enter the source user name (up to 100 characters).")
	}
	now := r.Now()
	snapshot, server, err := parseHistoryUpload(input, user, now)
	if err != nil {
		return api.Response{}, err
	}
	serverKey, sourceKey := historySourceKeys(server, user)
	var saved media.Row
	var plan historyPlan
	err = r.Write(func(w *api.Writing) error {
		if err := historyGuard(&w.Scope); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM history_import_previews WHERE state<>'committed' AND expires_at<?", now-historyDay); err != nil {
			return err
		}
		profile := w.Profile.ID
		count, err := firstRow(&w.Scope, "SELECT COUNT(*) n FROM history_import_previews WHERE profile_id=? AND created_at>?", profile, now-historyDay)
		if err != nil {
			return err
		}
		if scanInt(count, "n") >= 60 {
			return api.Fail(429, "This profile has reached its daily import preview limit.")
		}
		if _, err := w.Exec(`UPDATE history_import_previews SET state='superseded',snapshot=json_set(snapshot,'$.items',json('[]')) WHERE profile_id=? AND state='pending'`, profile); err != nil {
			return err
		}
		id := randomID()
		if _, err := w.Exec(`INSERT INTO history_import_previews (id,profile_id,server_key,source_key,label,snapshot,state,created_at,expires_at)
			VALUES (?,?,?,?,?,?,'pending',?,?)`, id, profile, serverKey, sourceKey, user, seerrJSON(snapshot), now, now+historyPreviewTTL); err != nil {
			return err
		}
		row, err := historyOwned(&w.Scope, id)
		if err != nil {
			return err
		}
		plan, err = planHistoryImport(&w.Scope, row, snapshot, historyDecisions{Mappings: jsjson.NewObject()})
		if err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE history_import_previews SET digest=? WHERE id=?", plan.digest, id); err != nil {
			return err
		}
		saved = row
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	body, err := historyDTO(saved, snapshot, &plan, nil)
	return api.Response{Status: http.StatusCreated, Body: body}, err
}

func historyCommittedResponse(s *api.Scope, row media.Row) (historyResponse, error) {
	receipt, err := firstRow(s, "SELECT * FROM history_imports WHERE id=?", row["import_id"].JS())
	if err != nil {
		return nil, err
	}
	return func() (any, error) {
		snapshot, err := loadHistorySnapshot(scanText(row, "snapshot"))
		if err != nil {
			return nil, err
		}
		return historyDTO(row, snapshot, nil, receipt)
	}, nil
}

func getHistoryPreview(r *api.Request, id string) (api.Response, error) {
	var committed historyResponse
	err := r.Read(func(s *api.Scope) error {
		if err := historyGuard(s); err != nil {
			return err
		}
		row, err := historyOwned(s, id)
		if err != nil {
			return err
		}
		if scanText(row, "state") != "committed" {
			return historyTerminalError(row)
		}
		committed, err = historyCommittedResponse(s, row)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if committed != nil {
		body, err := committed()
		return api.JSON(body), err
	}
	return historyWritePreview(r, id, func(w *api.Writing, row media.Row, _ int64) (historyResponse, error) {
		if scanText(row, "state") == "committed" {
			return historyCommittedResponse(&w.Scope, row)
		}
		snapshot, plan, err := historyStoredPlan(&w.Scope, row)
		if err != nil {
			return nil, err
		}
		if plan.digest != scanText(row, "digest") {
			if _, err := w.Exec("UPDATE history_import_previews SET digest=? WHERE id=?", plan.digest, id); err != nil {
				return nil, err
			}
		}
		return func() (any, error) { return historyDTO(row, snapshot, &plan, nil) }, nil
	})
}

func historyEffectsByRef(effects []historyEffect) map[string]historyEntry {
	result := make(map[string]historyEntry, len(effects))
	for _, effect := range effects {
		result[effect.entry.Ref] = effect.entry
	}
	return result
}

func historyValidateDecisions(s *api.Scope, plan historyPlan, input any) (historyDecisions, error) {
	byRef := historyEffectsByRef(plan.effects)
	decisions := historyDecisions{Mappings: jsjson.NewObject()}
	for _, mapping := range arrList(input, "mappings") {
		ref := arrText(mapping, "ref")
		effect := byRef[ref]
		if effect.Kind != "progress" || effect.SourceType != "episode" {
			return historyDecisions{}, api.Fail(400, "Mappings can only be chosen for episodes.")
		}
		if effect.SeriesTitleID == nil {
			return historyDecisions{}, api.Fail(400, "This episode’s series is not identified, so it cannot be mapped.")
		}
		episode := arrValue(mapping, "episodeId")
		if episode != nil {
			exists, err := present(s.QueryRow("SELECT id FROM episodes WHERE id=? AND title_id=?", episode, effect.SeriesTitleID))
			if err != nil {
				return historyDecisions{}, err
			}
			if !exists {
				return historyDecisions{}, api.Fail(400, "Choose an episode from the matched series.")
			}
		}
		decisions.Mappings.Set(ref, episode)
	}
	for _, value := range arrList(input, "overrides") {
		ref := api.JSString(value)
		if !slices.Contains(decisions.Overrides, ref) {
			decisions.Overrides = append(decisions.Overrides, ref)
		}
	}
	return decisions, nil
}

func decideHistoryPreview(r *api.Request, id string, input any) (api.Response, error) {
	return historyWritePreview(r, id, func(w *api.Writing, row media.Row, now int64) (historyResponse, error) {
		if scanText(row, "state") == "committed" {
			return nil, api.Fail(409, historyCommitted)
		}
		if scanText(row, "digest") != arrText(input, "digest") {
			return nil, api.Fail(409, "This preview changed. Review the latest version before choosing.")
		}
		snapshot, plan, err := historyStoredPlan(&w.Scope, row)
		if err != nil {
			return nil, err
		}
		decisions, err := historyValidateDecisions(&w.Scope, plan, input)
		if err != nil {
			return nil, err
		}
		next, err := planHistoryImport(&w.Scope, row, snapshot, decisions)
		if err != nil {
			return nil, err
		}
		byRef := historyEffectsByRef(next.effects)
		for _, ref := range decisions.Overrides {
			if !byRef[ref].Overridden {
				return nil, api.Fail(400, "Only conflicts where the source state is newer can be replaced.")
			}
		}
		expires := api.MathMin(api.AddNumber(row["created_at"].JS(), float64(historyMaxLifetime)), float64(now+historyPreviewTTL))
		if _, err := w.Exec("UPDATE history_import_previews SET decisions=?,digest=?,expires_at=? WHERE id=?", seerrJSON(decisions), next.digest, expires, id); err != nil {
			return nil, err
		}
		return func() (any, error) { return historyDTO(row, snapshot, &next, nil) }, nil
	})
}

func historyReceiptResponse(s *api.Scope, id any, duplicate bool) (historyResponse, error) {
	row, err := firstRow(s, "SELECT * FROM history_imports WHERE id=?", id)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.ErrUnproven
	}
	return func() (any, error) {
		summary, err := api.ParseColumn(row["summary"].JS())
		if err != nil {
			return nil, err
		}
		return seerrObject("importId", row["id"].JS(), "previewId", row["preview_id"].JS(),
			"importedAt", row["imported_at"].JS(), "duplicate", duplicate,
			"applied", seerrObject("progress", row["progress"].JS(), "favorites", row["favorites"].JS()),
			"kept", row["kept"].JS(), "summary", summary), nil
	}, nil
}

func commitHistoryPreview(r *api.Request, id string, input any) (api.Response, error) {
	return historyWritePreview(r, id, func(w *api.Writing, row media.Row, now int64) (historyResponse, error) {
		digest := scanText(row, "digest")
		if digest != arrText(input, "digest") {
			return nil, api.Fail(409, "This preview changed. Review the latest version before importing.")
		}
		if scanText(row, "state") == "committed" {
			return historyReceiptResponse(&w.Scope, row["import_id"].JS(), true)
		}
		if scanText(row, "state") != "pending" {
			return nil, api.Fail(410, "This preview is no longer pending. Upload the export again.")
		}
		snapshot, plan, err := historyStoredPlan(&w.Scope, row)
		if err != nil {
			return nil, err
		}
		switch {
		case plan.digest != digest:
			return nil, api.Fail(409, "Your Lantern titles, viewing state or profile access changed since this preview. Refresh it and review again.")
		case plan.binding == "blocked":
			return nil, api.Fail(409, "This profile already imports from a different user on this source server.")
		case plan.binding == "new" && !arrFlag(input, "confirmBinding"):
			return nil, api.Fail(400, "Confirm that this source user’s history belongs to your profile.")
		}
		importID := randomID()
		if err := applyHistoryPlan(w, row, snapshot, plan, importID, now); err != nil {
			return nil, err
		}
		return historyReceiptResponse(&w.Scope, importID, false)
	})
}

func applyHistoryEffect(w *api.Writing, e historyEffect, now int64) error {
	if e.apply.kind == "favorite" {
		_, err := w.Exec("INSERT OR IGNORE INTO favorites (profile_id,title_id) VALUES (?,?)", w.Profile.ID, e.titleID)
		return err
	}
	if last, ok := e.item.LastPlayedAt.(string); ok {
		if at, valid := jsdate.ParseSourceTimestamp(last); valid {
			now = int64(at)
		}
	}
	updated := time.UnixMilli(now).UTC().Format("2006-01-02 15:04:05")
	_, err := w.Exec(`INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order,updated_at) VALUES (?,?,?,?,?,?,0,?)
		ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,activity_order=0,updated_at=excluded.updated_at`,
		w.Profile.ID, e.itemID, e.titleID, e.apply.position, e.apply.duration, e.apply.completed, updated)
	return err
}

func recordHistoryEffect(w *api.Writing, e historyEffect, sourceKey any, importID string, now int64) error {
	var position, duration, completed, count any
	if e.apply.kind == "progress" {
		position, duration, completed, count = e.apply.position, e.apply.duration, e.apply.completed, e.item.PlayCount
	}
	_, err := w.Exec(`INSERT INTO history_import_entries (profile_id,source_key,source_item,kind,import_id,title_id,item_id,position,duration,completed,play_count,source_last_played_at,imported_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(profile_id,source_key,source_item,kind) DO UPDATE SET import_id=excluded.import_id,title_id=excluded.title_id,item_id=excluded.item_id,
		position=excluded.position,duration=excluded.duration,completed=excluded.completed,play_count=excluded.play_count,
		source_last_played_at=excluded.source_last_played_at,imported_at=excluded.imported_at`,
		w.Profile.ID, sourceKey, e.item.Key, e.entry.Kind, importID, e.titleID, e.itemID, position, duration, completed, count, e.item.LastPlayedAt, now)
	return err
}

func saveHistoryMapping(w *api.Writing, e historyEffect, sourceKey any, now int64) error {
	if e.decision == nil {
		_, err := w.Exec("DELETE FROM history_import_mappings WHERE profile_id=? AND source_key=? AND source_item=?", w.Profile.ID, sourceKey, e.item.Key)
		return err
	}
	if e.entry.Mapped {
		_, err := w.Exec(`INSERT INTO history_import_mappings (profile_id,source_key,source_item,episode_id,created_at) VALUES (?,?,?,?,?)
			ON CONFLICT(profile_id,source_key,source_item) DO UPDATE SET episode_id=excluded.episode_id,created_at=excluded.created_at`,
			w.Profile.ID, sourceKey, e.item.Key, e.decision, now)
		return err
	}
	return nil
}

func applyHistoryPlan(w *api.Writing, row media.Row, snapshot historySnapshot, plan historyPlan, id string, now int64) error {
	counts := map[string]int{}
	for _, e := range plan.effects {
		if e.apply == nil {
			continue
		}
		if err := applyHistoryEffect(w, e, now); err != nil {
			return err
		}
		counts[e.apply.kind]++
	}
	profile, serverKey, sourceKey := w.Profile.ID, row["server_key"].JS(), row["source_key"].JS()
	previewID, label := row["id"].JS(), row["label"].JS()
	kept, _ := plan.summary.Get("conflict")
	if _, err := w.Exec(`INSERT INTO history_imports (id,profile_id,preview_id,server_key,source_key,label,digest,source_exported_at,imported_at,progress,favorites,kept,summary)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, profile, previewID, serverKey, sourceKey, label, plan.digest, snapshot.ExportedAt, now,
		counts["progress"], counts["favorite"], kept, seerrJSON(plan.summary)); err != nil {
		return err
	}
	for _, e := range plan.effects {
		if e.apply != nil {
			if err := recordHistoryEffect(w, e, sourceKey, id, now); err != nil {
				return err
			}
		}
	}
	for _, e := range plan.effects {
		if e.decided {
			if err := saveHistoryMapping(w, e, sourceKey, now); err != nil {
				return err
			}
		}
	}
	if plan.binding == "new" {
		if _, err := w.Exec("INSERT INTO history_import_bindings (profile_id,server_key,source_key,label,linked_at) VALUES (?,?,?,?,?)",
			profile, serverKey, sourceKey, label, now); err != nil {
			return err
		}
	}
	snapshot.Items = nil
	_, err := w.Exec(`UPDATE history_import_previews SET state='committed',import_id=?,snapshot=?,decisions='{"mappings":{},"overrides":[]}' WHERE id=?`,
		id, seerrJSON(snapshot), previewID)
	return err
}

func discardHistoryPreview(r *api.Request, id string) (api.Response, error) {
	err := r.Write(func(w *api.Writing) error {
		row, err := historyOwned(&w.Scope, id)
		if err != nil {
			return err
		}
		if scanText(row, "state") == "committed" {
			return api.Fail(409, historyCommitted)
		}
		_, err = w.Exec("DELETE FROM history_import_previews WHERE id=? AND profile_id=?", id, w.Profile.ID)
		return err
	})
	return api.JSON(seerrObject("ok", true)), err
}

func unlinkHistorySource(r *api.Request, key string) (api.Response, error) {
	err := r.Write(func(w *api.Writing) error {
		if err := historyGuard(&w.Scope); err != nil {
			return err
		}
		profile := w.Profile.ID
		binding, err := firstRow(&w.Scope, "SELECT source_key FROM history_import_bindings WHERE profile_id=? AND server_key=?", profile, key)
		if err != nil {
			return err
		}
		if binding == nil {
			return api.Fail(404, "This source link is not available.")
		}
		if _, err := w.Exec("DELETE FROM history_import_mappings WHERE profile_id=? AND source_key=?", profile, binding["source_key"].JS()); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM history_import_bindings WHERE profile_id=? AND server_key=?", profile, key); err != nil {
			return err
		}
		_, err = w.Exec(`UPDATE history_import_previews SET state='superseded',snapshot=json_set(snapshot,'$.items',json('[]')) WHERE profile_id=? AND state='pending' AND server_key=?`, profile, key)
		return err
	})
	return api.JSON(seerrObject("ok", true)), err
}

func historyImportOverview(r *api.Request) (api.Response, error) {
	var body any
	err := r.Read(func(s *api.Scope) error {
		profile := s.Profile.ID
		pendingRow, err := firstRow(s, "SELECT id,expires_at FROM history_import_previews WHERE profile_id=? AND state='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 1", profile, r.Now())
		if err != nil {
			return err
		}
		var pending any
		if pendingRow != nil {
			pending = seerrObject("id", pendingRow["id"].JS(), "expiresAt", pendingRow["expires_at"].JS())
		}
		bindings, err := scanRows(s, "SELECT server_key,label,linked_at FROM history_import_bindings WHERE profile_id=? ORDER BY linked_at", profile)
		if err != nil {
			return err
		}
		links := make([]any, 0, len(bindings))
		for _, row := range bindings {
			links = append(links, seerrObject("ref", row["server_key"].JS(), "label", row["label"].JS(), "linkedAt", row["linked_at"].JS()))
		}
		importRows, err := scanRows(s, "SELECT * FROM history_imports WHERE profile_id=? ORDER BY imported_at DESC,rowid DESC LIMIT 20", profile)
		if err != nil {
			return err
		}
		imports := make([]any, 0, len(importRows))
		for _, row := range importRows {
			imports = append(imports, seerrObject("id", row["id"].JS(), "importedAt", row["imported_at"].JS(), "label", row["label"].JS(),
				"sourceExportedAt", row["source_exported_at"].JS(), "progress", row["progress"].JS(), "favorites", row["favorites"].JS()))
		}
		records, err := historyImportRecords(s)
		if err != nil {
			return err
		}
		body = seerrObject("bindings", links, "pending", pending, "imports", imports, "records", records)
		return nil
	})
	return api.JSON(body), err
}

func historyImportRecords(s *api.Scope) ([]any, error) {
	sql, scopeArgs, err := s.TitleScopeSQL("t")
	if err != nil {
		return nil, err
	}
	args := []any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}
	rows, err := scanRows(s, `SELECT h.*,t.name title_name,e.name episode_name,e.season,e.number FROM history_import_entries h
		JOIN titles t ON t.id=h.title_id LEFT JOIN episodes e ON e.id=h.item_id
		WHERE h.profile_id=? AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND `+sql+
		` ORDER BY h.imported_at DESC,h.rowid DESC LIMIT 50`, append(args, scopeArgs...)...)
	if err != nil {
		return nil, err
	}
	records := make([]any, 0, len(rows))
	for _, row := range rows {
		var completed any
		if !row["completed"].IsNull() {
			completed = row["completed"].Truthy()
		}
		records = append(records, seerrObject("kind", row["kind"].JS(), "titleId", row["title_id"].JS(), "titleName", row["title_name"].JS(),
			"episodeName", row["episode_name"].JS(), "season", row["season"].JS(), "episode", row["number"].JS(), "completed", completed,
			"positionSeconds", row["position"].JS(), "sourceLastPlayedAt", row["source_last_played_at"].JS(), "importedAt", row["imported_at"].JS()))
	}
	return records, nil
}
