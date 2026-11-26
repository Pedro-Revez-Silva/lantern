package catalogue

import (
	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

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
