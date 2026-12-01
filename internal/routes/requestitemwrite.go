package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

func checkedArray(maximum int, check api.Check) api.Check {
	return func(value any) (any, bool) {
		array, ok := value.([]any)
		if !ok || len(array) > maximum {
			return nil, false
		}
		out := make([]any, 0, len(array))
		for _, item := range array {
			value, ok := check(item)
			if !ok {
				return nil, false
			}
			out = append(out, value)
		}
		return out, true
	}
}

var submitRequestFields = []api.Field{
	{Name: "seasons", Check: api.Nullable(checkedArray(100, api.Integer(0, 999))), Optional: true},
}

func requestSeasons(r *api.Request) ([]int, error) {
	input, err := shaped(r, false, submitRequestFields)
	if err != nil {
		return nil, err
	}
	if input.value("seasons") == nil {
		return nil, nil
	}
	scope := []int{}
	for _, value := range input.value("seasons").([]any) {
		scope = append(scope, int(value.(float64)))
	}
	slices.Sort(scope)
	return slices.Compact(scope), nil
}

func validateRequestSeasons(s *api.Scope, id string, seasons []int) error {
	if _, err := s.TitleRow(id); err != nil {
		return err
	}
	if seasons != nil {
		var kind store.Value
		if err := s.QueryRow("SELECT kind FROM titles WHERE id=?", id).Scan(&kind); err != nil {
			return err
		}
		if kind.JS() != "series" || len(seasons) == 0 {
			return api.Fail(400, messageRequestSeasons)
		}
		rows, err := scanAll(s, "SELECT season FROM episodes WHERE title_id=? UNION SELECT number AS season FROM title_seasons WHERE title_id=?", id, id)
		if err != nil {
			return err
		}
		for _, season := range seasons {
			if !slices.ContainsFunc(rows, func(row media.Row) bool {
				return row["season"].JS() == float64(season)
			}) {
				return api.Fail(400, messageRequestSeasons)
			}
		}
	}
	if !s.Profile.CanRequest {
		return api.Fail(403, messageRequestDisabled)
	}
	return nil
}

func (h requestItems) inspectSubmit(r *api.Request) (bool, error) {
	seasons, err := requestSeasons(r)
	if err != nil {
		return false, err
	}
	id := r.Param("title")
	err = r.Read(func(s *api.Scope) error {
		if err := validateRequestSeasons(s, id, seasons); err != nil {
			return err
		}
		if _, err := h.list(s, true, nil); err != nil {
			return err
		}
		model, err := catalogue.NewModel(s, h.media)
		if err != nil {
			return err
		}
		title, err := model.TitleByID(id)
		if err != nil {
			return err
		}
		_, _, err = requestDownloadStage(s, id, title.Kind, seasonJSONValues(seasons))
		return err
	})
	return requestHandback(err)
}

func (h requestItems) submit(r *api.Request) (api.Response, error) {
	seasons, err := requestSeasons(r)
	if err != nil {
		return api.Response{}, err
	}
	var value any
	if seasons != nil {
		value = seasons
	}
	scope, err := jsjson.Marshal(value)
	if err != nil {
		return api.Response{}, err
	}
	id := r.Param("title")
	err = r.Write(func(w *api.Writing) error {
		if err := validateRequestSeasons(&w.Scope, id, seasons); err != nil {
			return err
		}
		if err := prewriteRequestStage(w, id, seasonJSONValues(seasons)); err != nil {
			return err
		}
		return writeRequestInterest(w, id, string(scope))
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.replyDetails(r, id, http.StatusCreated)
}

func seasonJSONValues(seasons []int) []any {
	if seasons == nil {
		return nil
	}
	values := make([]any, len(seasons))
	for index, season := range seasons {
		values[index] = float64(season)
	}
	return values
}

func prewriteRequestStage(w *api.Writing, id string, seasons []any) error {
	var kind store.Value
	if err := w.QueryRow("SELECT kind FROM titles WHERE id=?", id).Scan(&kind); err != nil {
		return err
	}
	_, _, err := requestDownloadStage(&w.Scope, id, kind.JS(), seasons)
	return err
}

func writeRequestInterest(w *api.Writing, id, scope string) error {
	prior, err := firstRow(w, `SELECT i.id,i.withdrawn,d.seasons,d.state FROM interests i LEFT JOIN request_decisions d
		ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?`, w.Profile.ID, id)
	if err != nil {
		return err
	}
	active := prior != nil && !prior["withdrawn"].Truthy() && prior["state"].JS() != "declined"
	previousScope := prior["seasons"].JS()
	if previousScope == nil {
		previousScope = "null"
	}
	if active && previousScope == scope {
		return nil
	}
	var limit store.Value
	if err := w.QueryRow("SELECT request_limit FROM accounts WHERE id=?", w.Profile.AccountID).Scan(&limit); err != nil {
		return err
	}
	recent, err := recentRequestTitles(&w.Scope, w.Profile.AccountID)
	if err != nil {
		return err
	}
	if !countedTitle(recent, id) && float64(len(recent)) >= api.Number(limit.JS()) {
		return api.Fail(429, messageRequestLimit)
	}
	interestID := prior["id"].JS()
	if interestID == nil {
		interestID = newID()
	}
	if _, err := w.Exec(`INSERT INTO interests (id,profile_id,title_id) VALUES (?,?,?)
		ON CONFLICT(profile_id,title_id) DO UPDATE SET withdrawn=0,requested_at=CURRENT_TIMESTAMP`, interestID, w.Profile.ID, id); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT OR IGNORE INTO acquisitions (id,title_id) VALUES (?,?)", newID(), id); err != nil {
		return err
	}
	pending, err := requestApproval(&w.Scope)
	if err != nil {
		return err
	}
	state := "approved"
	if pending {
		state = "pending"
	}
	if _, err := w.Exec(`INSERT INTO request_decisions (interest_id,state,seasons) VALUES (?,?,?) ON CONFLICT(interest_id)
		DO UPDATE SET state=excluded.state,seasons=excluded.seasons,note='',reviewed_by=NULL,updated_at=CURRENT_TIMESTAMP`, interestID, state, scope); err != nil {
		return err
	}
	kind := "requested"
	if active {
		kind = "scope-updated"
	}
	if err := writeRequestEvent(w, id, kind); err != nil {
		return err
	}
	if pending {
		return writeRequestEvent(w, id, "pending-approval")
	}
	return nil
}

func writeRequestEvent(w *api.Writing, id, kind string) error {
	_, err := w.Exec("INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)", newID(), id, w.Profile.ID, kind)
	return err
}

func (h requestItems) inspectWithdraw(r *api.Request) (bool, error) {
	err := r.Read(func(s *api.Scope) error {
		_, err := h.details(s, r.Param("title"))
		return err
	})
	return requestHandback(err)
}

func (h requestItems) withdraw(r *api.Request) (api.Response, error) {
	id := r.Param("title")
	err := r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(id); err != nil {
			return err
		}
		var withdrawn, storedScope store.Value
		err := w.QueryRow(`SELECT i.withdrawn,d.seasons FROM interests i LEFT JOIN request_decisions d ON d.interest_id=i.id
            WHERE i.title_id=? AND i.profile_id=?`, id, w.Profile.ID).Scan(&withdrawn, &storedScope)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, messageInterestMissing)
		}
		if err != nil || withdrawn.Truthy() {
			return err
		}
		seasons, err := requestScope(storedScope.JS())
		if err != nil {
			return err
		}
		if err := prewriteRequestStage(w, id, seasons); err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE interests SET withdrawn=1 WHERE title_id=? AND profile_id=?", id, w.Profile.ID); err != nil {
			return err
		}
		return writeRequestEvent(w, id, "withdrawn")
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.replyDetails(r, id, http.StatusOK)
}

func (h requestItems) replyDetails(r *api.Request, id string, status int) (api.Response, error) {
	var out *requestItem
	err := r.Read(func(s *api.Scope) error {
		var err error
		out, err = h.details(s, id)
		return err
	})
	return api.Response{Status: status, Body: out}, err
}
