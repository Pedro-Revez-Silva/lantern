package catalogue

import (
	"errors"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

var ErrArrSubmission = errors.New("catalogue: an open Radarr or Sonarr submission makes Node's request mapper consult proofs Go has not ported")

var errScopeNotList = errors.New("catalogue: a download job's season scope is not a list")

type OpenRequest struct {
	ID           any
	Title        *Title
	Seasons      []any
	Scoped       bool
	Availability string
	Held         bool
}

func (m *Model) keyed(query, key string, ids []any) (map[string]media.Row, error) {
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := m.all(query, string(encoded))
	if err != nil {
		return nil, err
	}
	out := make(map[string]media.Row, len(rows))
	for _, row := range rows {
		id := api.JSString(js(row, key))
		if _, seen := out[id]; !seen {
			out[id] = row
		}
	}
	return out, nil
}

func (m *Model) OpenRequests() ([]OpenRequest, error) {
	interests, err := m.all("SELECT * FROM interests WHERE profile_id=? AND (?=1 OR withdrawn=0) ORDER BY requested_at DESC,id", m.profile.ID, 0)
	if err != nil {
		return nil, err
	}
	titleIDs, interestIDs := []any{}, []any{}
	for _, interest := range interests {
		titleIDs = append(titleIDs, js(interest, "title_id"))
		interestIDs = append(interestIDs, js(interest, "id"))
	}
	titleRows, err := m.keyed("SELECT * FROM titles WHERE id IN (SELECT value FROM json_each(?))", "id", titleIDs)
	if err != nil {
		return nil, err
	}
	var rows, kept []media.Row
	for _, interest := range interests {
		row, found := titleRows[api.JSString(js(interest, "title_id"))]
		if !found {
			continue
		}
		shown, err := m.Visible(row)
		if err != nil {
			return nil, err
		}
		if shown {
			rows = append(rows, row)
			kept = append(kept, interest)
		}
	}
	titles, err := m.TitlesOf(rows)
	if err != nil {
		return nil, err
	}
	decisions, err := m.keyed("SELECT * FROM request_decisions WHERE interest_id IN (SELECT value FROM json_each(?))", "interest_id", interestIDs)
	if err != nil {
		return nil, err
	}
	holds := map[string]media.Row{}
	if present, err := m.table("request_import_holds"); err != nil {
		return nil, err
	} else if present {
		holds, err = m.keyed(`SELECT h.interest_id,CASE WHEN h.allowed_at IS NOT NULL THEN 'allowed'
       WHEN hi.id IS NOT NULL AND hd.interest_id IS NOT NULL AND hi.withdrawn=0 AND h.requested_at=hi.requested_at THEN 'held'
       ELSE 'superseded' END hold_state
     FROM request_import_holds h LEFT JOIN interests hi ON hi.id=h.interest_id
     LEFT JOIN request_decisions hd ON hd.interest_id=h.interest_id WHERE h.interest_id IN (SELECT value FROM json_each(?))`, "interest_id", interestIDs)
		if err != nil {
			return nil, err
		}
	}
	if err := m.validateRequestRows(kept, rows); err != nil {
		return nil, err
	}
	var out []OpenRequest
	for i, interest := range kept {
		id := api.JSString(js(interest, "id"))
		var parsed any
		if decision, found := decisions[id]; found {
			if parsed, err = api.ParseColumn(js(decision, "seasons")); err != nil {
				return nil, err
			}
		}
		request := OpenRequest{ID: js(interest, "id"), Title: titles[i]}
		if list, ok := parsed.([]any); ok {
			request.Seasons, request.Scoped = list, true
		}
		t := titles[i]
		request.Availability = scopeAvailability(api.JSString(t.Kind), t.Episodes, t.Available, request.Seasons, request.Scoped, t.Seasons)
		request.Held = js(holds[id], "hold_state") == any("held")
		out = append(out, request)
	}
	return out, nil
}

func columnValues(rows []media.Row, key string) []any {
	ids := make([]any, 0, len(rows))
	for _, row := range rows {
		ids = append(ids, js(row, key))
	}
	return ids
}

func (m *Model) validateRequestRows(interests, titles []media.Row) error {
	if len(interests) == 0 {
		return nil
	}
	titleIDs, err := jsjson.Marshal(columnValues(titles, "id"))
	if err != nil {
		return err
	}
	for _, table := range []string{"arr_submissions", "arr_series_submissions"} {
		present, err := m.table(table)
		if err != nil {
			return err
		}
		if !present {
			continue
		}
		open, err := m.all("SELECT 1 FROM "+table+" WHERE title_id IN (SELECT value FROM json_each(?)) AND tier='standard' AND resolved_at IS NULL LIMIT 1", string(titleIDs))
		if err != nil {
			return err
		}
		if len(open) > 0 {
			return ErrArrSubmission
		}
	}
	decisions, err := m.keyed("SELECT * FROM request_decisions WHERE interest_id IN (SELECT value FROM json_each(?))", "interest_id", columnValues(interests, "id"))
	if err != nil {
		return err
	}
	jobs, err := m.all("SELECT title_id,scope FROM download_jobs WHERE title_id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC,rowid DESC", string(titleIDs))
	if err != nil {
		return err
	}
	for i, interest := range interests {
		title := titles[i]
		var seasons any
		if decision, ok := decisions[api.JSString(js(interest, "id"))]; ok {
			if seasons, err = api.ParseColumn(js(decision, "seasons")); err != nil {
				return err
			}
		}
		for _, job := range jobs {
			if !same(js(job, "title_id"), js(title, "id")) {
				continue
			}
			scope, err := api.ParseColumn(js(job, "scope"))
			if err != nil {
				return err
			}
			if js(title, "kind") == any("movie") || seasons == nil || scope == nil {
				continue
			}
			list, ok := scope.([]any)
			if !ok {
				return errScopeNotList
			}
			if _, isList := seasons.([]any); len(list) > 0 && !isList {
				if _, isText := seasons.(string); !isText {
					return errScopeNotList
				}
			}
		}
	}
	present, err := m.table("request_import_holds")
	if err != nil || !present {
		return err
	}
	statuses, err := m.all(`SELECT h.source_statuses FROM request_import_holds h LEFT JOIN interests hi ON hi.id=h.interest_id
     LEFT JOIN request_decisions hd ON hd.interest_id=h.interest_id WHERE h.interest_id IN (SELECT value FROM json_each(?))
     AND (h.allowed_at IS NOT NULL OR (hi.id IS NOT NULL AND hd.interest_id IS NOT NULL AND hi.withdrawn=0 AND h.requested_at=hi.requested_at))`, string(mustJSON(columnValues(interests, "id"))))
	if err != nil {
		return err
	}
	for _, row := range statuses {
		if _, err := api.ParseColumn(js(row, "source_statuses")); err != nil {
			return err
		}
	}
	return nil
}

func mustJSON(value any) []byte {
	encoded, _ := jsjson.Marshal(value)
	return encoded
}
