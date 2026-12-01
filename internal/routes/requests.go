package routes

import (
	"database/sql"
	"errors"
	"math"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsstring"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var requestTables = []store.Table{
	{Name: "interests", Columns: []string{"id", "profile_id", "title_id", "requested_at", "withdrawn"}},
	{Name: "request_decisions", Columns: []string{"interest_id", "state", "seasons", "note", "reviewed_by", "updated_at"}},
	{Name: "request_events", Columns: []string{"id", "title_id", "profile_id", "kind", "occurred_at"}},
	{Name: "request_policies", Columns: []string{"account_id", "requires_approval"}},
	{Name: "accounts", Columns: []string{"id", "name", "request_limit"}},
	{Name: "profiles", Columns: []string{"id", "account_id"}},
	{Name: "titles", Columns: []string{"id", "name", "age_rating"}},
	{Name: "files", Columns: []string{"title_id", "library_id"}},
}

const (
	messageRequestGone     = "Request unavailable."
	messageRequestWithdrew = "This request was withdrawn."
	messageDeclineReason   = "Add a reason so the requester knows what to change."
	importHoldsPending     = "request_import_holds"
)

var (
	approvalFields = []api.Field{{Name: "requiresApproval", Check: api.Boolean()}}
	reviewFields   = []api.Field{
		{Name: "state", Check: api.OneOf("approved", "declined")},
		{Name: "note", Check: api.Text(api.Length(0, 1000)), Optional: true},
	}
)

func requestRoutes(env nodeenv.Options, acquisition *acquisitionRoutes) []api.Route {
	var reviewInspect func(*api.Request) (bool, error)
	if !env.NativeAcquisition {
		reviewInspect = reviewHeld
		acquisition = nil
	}
	return append([]api.Route{
		{Group: "request-review", Method: "GET", Path: "requests/allowance", Tables: requestTables, Inspect: inspectAllowance, Handle: requestAllowance},
		{Group: "request-review", Method: "GET", Path: "manage/households", Tables: requestTables, Handle: requestHouseholds},
		{Group: "request-review", Method: "POST", Path: "manage/policy/...target", Tables: requestTables, Handle: setRequestPolicy},
		{Group: "request-review", Method: "POST", Path: "manage/review/...target", Tables: requestTables, Inspect: reviewInspect, Handle: func(r *api.Request) (api.Response, error) { return reviewRequest(r, env.NativeAcquisition) }},
	}, requestItemsRoutes(env, acquisition)...)
}

type allowance struct {
	Limit     any `json:"limit"`
	Used      int `json:"used"`
	Remaining any `json:"remaining"`
	ResetsAt  any `json:"resetsAt"`
}

type recentTitle struct {
	titleID, latest string
}

func tableExists(s *api.Scope, name string) (bool, error) {
	return present(s.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name))
}

func present(row store.Row) (bool, error) {
	var found any
	err := row.Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func recentRequestTitles(s *api.Scope, accountID string) ([]recentTitle, error) {
	holds, err := tableExists(s, importHoldsPending)
	if err != nil {
		return nil, err
	}
	inner := `SELECT i.title_id,i.requested_at at FROM interests i JOIN profiles p ON p.id=i.profile_id
         WHERE p.account_id=? AND i.requested_at>datetime('now','-1 day')`
	args := []any{accountID}
	if holds {
		inner += ` UNION ALL
         SELECT hi.title_id,datetime(h.allowed_at/1000,'unixepoch') at FROM request_import_holds h
         JOIN interests hi ON hi.id=h.interest_id JOIN profiles p ON p.id=hi.profile_id
         WHERE p.account_id=? AND h.allowed_at IS NOT NULL
         AND datetime(h.allowed_at/1000,'unixepoch')>datetime('now','-1 day')`
		args = append(args, accountID)
	}
	rows, err := s.Query("SELECT title_id,MAX(at) latest FROM ("+inner+") GROUP BY title_id ORDER BY latest", args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []recentTitle
	for rows.Next() {
		var title, latest store.Value
		if err := rows.Scan(&title, &latest); err != nil {
			return nil, err
		}
		out = append(out, recentTitle{titleID: api.JSString(title.JS()), latest: api.JSString(latest.JS())})
	}
	return out, rows.Err()
}

func inspectAllowance(r *api.Request) (bool, error) {
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		recent, err := recentRequestTitles(s, s.Profile.AccountID)
		if err == nil && len(recent) > 0 {
			toNode = !jsdate.Known(replaceFirstSpace(recent[0].latest) + "Z")
		}
		return err
	})
	if err != nil {
		return false, err
	}
	return r.HandBack(toNode, api.Fail(409, "This standalone Lantern server cannot read the stored request date."))
}

func requestAllowance(r *api.Request) (api.Response, error) {
	var out allowance
	err := r.Read(func(s *api.Scope) error {
		recent, err := recentRequestTitles(s, s.Profile.AccountID)
		if err != nil {
			return err
		}
		out, err = allowanceFromRecent(s, recent)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func allowanceFromRecent(s *api.Scope, recent []recentTitle) (allowance, error) {
	var limit store.Value
	if err := s.QueryRow("SELECT request_limit FROM accounts WHERE id=?", s.Profile.AccountID).Scan(&limit); err != nil {
		return allowance{}, err
	}
	out := allowance{Limit: limit.JS(), Used: len(recent), Remaining: math.Max(0, api.Number(limit.JS())-float64(len(recent)))}
	if len(recent) > 0 {
		at, err := resetTime(recent[0].latest)
		if err != nil {
			return allowance{}, err
		}
		out.ResetsAt = at
	}
	return out, nil
}

func resetTime(latest string) (string, error) {
	instant, ok := jsdate.Parse(replaceFirstSpace(latest) + "Z")
	if !ok {
		if !jsdate.Known(replaceFirstSpace(latest) + "Z") {
			return "", api.ErrUnproven
		}
		return "", jsdate.ErrTimeRange
	}
	return jsdate.ISOString(instant + 86400000)
}

type requestHousehold struct {
	ID               any  `json:"id"`
	Name             any  `json:"name"`
	RequiresApproval bool `json:"requiresApproval"`
}

func requestHouseholds(r *api.Request) (api.Response, error) {
	var out []requestHousehold
	err := r.Read(func(s *api.Scope) error {
		if _, err := s.RequireAdministrator(); err != nil {
			return err
		}
		rows, err := s.Query("SELECT a.id,a.name,p.requires_approval FROM accounts a LEFT JOIN request_policies p ON p.account_id=a.id WHERE (?=1 OR a.id<>'demo-household') ORDER BY a.name,a.rowid", s.DemoFlag())
		if err != nil {
			return err
		}
		defer rows.Close()
		out = []requestHousehold{}
		for rows.Next() {
			var id, name, required store.Value
			if err := rows.Scan(&id, &name, &required); err != nil {
				return err
			}
			out = append(out, requestHousehold{ID: id.JS(), Name: name.JS(), RequiresApproval: required.Truthy()})
		}
		return rows.Err()
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func requestManagementTarget(r *api.Request) string {
	id, _, _ := strings.Cut(r.Param("target"), "/")
	return id
}

func setRequestPolicy(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, approvalFields)
	if err != nil {
		return api.Response{}, err
	}
	accountID := requestManagementTarget(r)
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.RequireAdministrator(); err != nil {
			return err
		}
		found, err := exists(w, "SELECT id FROM accounts WHERE id=?", accountID)
		if err != nil {
			return err
		}
		if !found {
			return api.Fail(404, messageHouseholdGone)
		}
		_, err = w.Exec("INSERT INTO request_policies VALUES (?,?) ON CONFLICT(account_id) DO UPDATE SET requires_approval=excluded.requires_approval", accountID, flag(input.flag("requiresApproval")))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}

func pendingHold(s *api.Scope, interestID string) (bool, error) {
	holds, err := tableExists(s, importHoldsPending)
	if err != nil || !holds {
		return false, err
	}
	return present(s.QueryRow("SELECT 1"+importHoldJoins+" AND h.allowed_at IS NULL AND "+liveImportHold, interestID))
}

func reviewHeld(r *api.Request) (bool, error) {
	if r.Standalone() {
		return false, nil
	}
	held := false
	err := r.Read(func(s *api.Scope) error {
		var err error
		held, err = pendingHold(s, requestManagementTarget(r))
		return err
	})
	return held, err
}

func reviewRequest(r *api.Request, nativeAcquisition bool) (api.Response, error) {
	input, err := shaped(r, false, reviewFields)
	if err != nil {
		return api.Response{}, err
	}
	state := input.text("state")
	note := jsstring.Trim(optionalText(input, "note"))
	interestID := requestManagementTarget(r)
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.RequireAdministrator(); err != nil {
			return err
		}
		var titleID, profileID, withdrawn store.Value
		err := w.QueryRow("SELECT title_id,profile_id,withdrawn FROM interests WHERE id=?", interestID).Scan(&titleID, &profileID, &withdrawn)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, messageRequestGone)
		}
		if err != nil {
			return err
		}
		if _, err := w.TitleRow(api.JSString(titleID.JS())); err != nil {
			return err
		}
		if withdrawn.Truthy() {
			return api.Fail(409, messageRequestWithdrew)
		}
		if state == "declined" && note == "" {
			return api.Fail(400, messageDeclineReason)
		}
		var previousState, previousNote store.Value
		err = w.QueryRow("SELECT state,note FROM request_decisions WHERE interest_id=?", interestID).Scan(&previousState, &previousNote)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil && previousState.JS() == any(state) && previousNote.JS() == any(note) {
			return nil
		}
		if !nativeAcquisition {
			held, err := pendingHold(&w.Scope, interestID)
			if err != nil {
				return err
			}
			if held {
				if r.Standalone() {
					return api.Fail(409, "This request is still held by a Seerr import. Standalone Lantern cannot release the hold.")
				}
				return api.Busy()
			}
		}
		if _, err := w.Exec(`INSERT INTO request_decisions (interest_id,state,note,reviewed_by) VALUES (?,?,?,?) ON CONFLICT(interest_id) DO UPDATE SET state=excluded.state,note=excluded.note,reviewed_by=excluded.reviewed_by,updated_at=CURRENT_TIMESTAMP`, interestID, state, note, w.Profile.ID); err != nil {
			return err
		}
		if nativeAcquisition && state == "approved" {
			if err := releaseAcquisitionHoldOnApproval(w, interestID); err != nil {
				return err
			}
		}
		_, err = w.Exec("INSERT INTO request_events (id,title_id,profile_id,kind) VALUES (?,?,?,?)", newID(), titleID.JS(), profileID.JS(), state)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}
