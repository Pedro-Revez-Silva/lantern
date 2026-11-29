package routes

import (
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

type consolidationReceipt struct {
	ID       string              `json:"id"`
	Survivor string              `json:"survivorId"`
	Absorbed []any               `json:"absorbedIds"`
	Episodes int                 `json:"episodes"`
	Files    int                 `json:"files"`
	Moves    []consolidationMove `json:"moves"`
	Merged   []consolidationMove `json:"merged"`
	Applied  int64               `json:"appliedAt"`
	Replay   bool                `json:"alreadyApplied"`
}

func confirmConsolidation(r *api.Request, input consolidationInput) (any, error) {
	var id any
	replayed := false
	if err := r.Write(func(w *api.Writing) error {
		if err := consolidationAdmin(&w.Scope); err != nil {
			return err
		}
		earlier, err := firstRow(w, "SELECT id FROM title_consolidations WHERE digest=?", input.digest)
		if err != nil {
			return err
		}
		if earlier != nil {
			id, replayed = earlier["id"].JS(), true
			return nil
		}
		plan, err := compileConsolidation(&w.Scope, input)
		if err != nil {
			return err
		}
		if plan.Digest != input.digest {
			return api.Fail(409, "These titles changed since you reviewed them. Review again; nothing was changed.")
		}
		if len(plan.Conflicts) > 0 {
			return api.Fail(409, plan.Conflicts[0].Message)
		}
		if len(plan.Warnings) > 0 && !input.acknowledge {
			return api.Fail(409, "Confirm that you accept the classification changes first.")
		}
		schema, err := newConsolidationSchema(&w.Scope)
		if err != nil {
			return err
		}
		id, err = schema.apply(w, plan)
		return err
	}); err != nil {
		return nil, err
	}
	var receipt *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := consolidationAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT receipt FROM title_consolidations WHERE id=?", id)
		if err != nil {
			return err
		}
		raw, err := jsjson.Parse(scanText(row, "receipt"))
		var ok bool
		receipt, ok = raw.(*jsjson.Object)
		if err != nil || !ok {
			return api.ErrUnproven
		}
		receipt.Set("alreadyApplied", replayed)
		return nil
	})
	return receipt, err
}

func (s *consolidationSchema) apply(w *api.Writing, plan *consolidationPlan) (string, error) {
	ids := consolidationIDs(plan.Absorbed)
	marks := consolidationMarks(ids)
	survivor := plan.Survivor.ID
	moved, removed := jsjson.NewObject(), jsjson.NewObject()
	for _, table := range []string{"episodes", "files"} {
		rows, err := s.journal(consolidationMoveTable{table: table, column: "title_id"}, ids)
		if err != nil {
			return "", err
		}
		moved.Set(table, consolidationObjects(rows))
	}
	for _, merge := range consolidationMerges {
		if s.tables[merge.table] {
			if err := s.merge(w, merge, ids, marks, survivor, moved, removed); err != nil {
				return "", err
			}
		}
	}
	params := append([]any{survivor}, ids...)
	for _, table := range []string{"episodes", "files"} {
		if _, err := w.Exec("UPDATE "+table+" SET title_id=? WHERE title_id IN ("+marks+")", params...); err != nil {
			return "", err
		}
	}
	seasons, err := s.seasonLinks(ids)
	if err != nil {
		return "", err
	}
	if len(seasons) > 0 {
		moved.Set("seasonLinks", consolidationObjects(seasons))
	}
	for _, season := range seasons {
		row := season.data
		original := scanText(row, "original")
		last := strings.LastIndexByte(original, ':')
		if _, err := w.Exec("UPDATE external_identities SET native_id=? WHERE source=? AND server_id=? AND kind=? AND external_id=?",
			survivor+original[last:], row["source"].JS(), row["server_id"].JS(), row["kind"].JS(), row["external_id"].JS()); err != nil {
			return "", err
		}
	}
	for _, move := range consolidationMoves {
		if !s.tables[move.table] {
			continue
		}
		rows, err := s.journal(move, ids)
		if err != nil {
			return "", err
		}
		if len(rows) > 0 {
			moved.Set(move.table, consolidationObjects(rows))
		}
		if _, err := w.Exec("UPDATE "+move.table+" SET "+move.column+"=? WHERE "+move.filter(marks), params...); err != nil {
			return "", err
		}
	}
	return persistConsolidation(w, plan, ids, marks, moved, removed)
}

func (s *consolidationSchema) merge(w *api.Writing, merge consolidationMergeTable, ids []any, marks, survivor string, moved, removed *jsjson.Object) error {
	duplicates := "title_id IN (" + marks + ") AND (EXISTS (SELECT 1 FROM " + merge.table + " b WHERE b." + merge.key + "=" + merge.table + "." + merge.key +
		" AND b.title_id=?) OR rowid NOT IN (SELECT MIN(rowid) FROM " + merge.table + " WHERE title_id IN (" + marks + ") GROUP BY " + merge.key + "))"
	values := append(append(slices.Clone(ids), survivor), ids...)
	rows, err := consolidationRows(w, "SELECT * FROM "+merge.table+" WHERE "+duplicates, values...)
	if err != nil {
		return err
	}
	if len(rows) > 0 {
		removed.Set(merge.table, consolidationObjects(rows))
	}
	if _, err := w.Exec("DELETE FROM "+merge.table+" WHERE "+duplicates, values...); err != nil {
		return err
	}
	kept, err := s.journal(consolidationMoveTable{table: merge.table, column: "title_id"}, ids)
	if err != nil {
		return err
	}
	if len(kept) > 0 {
		moved.Set(merge.table, consolidationObjects(kept))
	}
	_, err = w.Exec("UPDATE "+merge.table+" SET title_id=? WHERE title_id IN ("+marks+")", append([]any{survivor}, ids...)...)
	return err
}

func persistConsolidation(w *api.Writing, plan *consolidationPlan, ids []any, marks string, moved, removed *jsjson.Object) (string, error) {
	id, now, survivor := randomID(), w.Now(), plan.Survivor.ID
	files := 0
	for _, title := range plan.Absorbed {
		files += title.Files
	}
	receipt := consolidationReceipt{id, survivor, ids, len(plan.Episodes), files, plan.Moves, plan.Merged, now, false}
	rawReceipt, err := jsjson.Marshal(receipt)
	if err != nil {
		return "", err
	}
	absorbed, err := jsjson.Marshal(ids)
	if err != nil {
		return "", err
	}
	snapshot, err := jsjson.Marshal(bindingObject("titles", plan.originals, "moved", moved, "removed", removed))
	if err != nil {
		return "", err
	}
	if _, err := w.Exec("INSERT INTO title_consolidations (id,survivor_id,absorbed,digest,receipt,snapshot,actor_id,applied_at) VALUES (?,?,?,?,?,?,?,?)",
		id, survivor, string(absorbed), plan.Digest, string(rawReceipt), string(snapshot), w.Profile.ID, now); err != nil {
		return "", err
	}
	if _, err := w.Exec("UPDATE title_redirects SET title_id=? WHERE title_id IN ("+marks+")", append([]any{survivor}, ids...)...); err != nil {
		return "", err
	}
	for _, old := range ids {
		if _, err := w.Exec("INSERT OR IGNORE INTO title_redirects (old_id,title_id,consolidation_id,created_at) VALUES (?,?,?,?)",
			old, survivor, id, now); err != nil {
			return "", err
		}
	}
	return id, nil
}

func consolidationRecords(q recordingQueries) ([]*jsjson.Object, error) {
	rows, err := scanRows(q, `SELECT c.*,t.name survivor_name,p.name actor_name FROM title_consolidations c
		JOIN titles t ON t.id=c.survivor_id LEFT JOIN profiles p ON p.id=c.actor_id ORDER BY c.applied_at DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	out := make([]*jsjson.Object, 0, len(rows))
	for _, row := range rows {
		raw, err := jsjson.Parse(scanText(row, "receipt"))
		receipt, ok := raw.(*jsjson.Object)
		if err != nil || !ok {
			return nil, api.ErrUnproven
		}
		raw, err = jsjson.Parse(scanText(row, "absorbed"))
		ids, ok := raw.([]any)
		if err != nil || !ok {
			return nil, api.ErrUnproven
		}
		absorbed := make([]*jsjson.Object, 0, len(ids))
		for _, id := range ids {
			title, err := firstRow(q, "SELECT name,year FROM titles WHERE id=?", id)
			if err != nil {
				return nil, err
			}
			absorbed = append(absorbed, bindingObject("id", id, "name", scanText(title, "name"), "year", api.Number(title["year"].JS())))
		}
		out = append(out, bindingObject("id", row["id"].JS(), "survivorId", row["survivor_id"].JS(), "survivorName", row["survivor_name"].JS(),
			"absorbed", absorbed, "episodes", numberingValue(receipt, "episodes"), "files", numberingValue(receipt, "files"),
			"actorName", scanText(row, "actor_name"), "appliedAt", api.Number(row["applied_at"].JS())))
	}
	return out, nil
}
