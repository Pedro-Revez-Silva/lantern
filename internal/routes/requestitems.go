package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const requestReviewGroup = "request-review"
const messageInterestMissing = "This profile has not requested this title."
const messageRequestDisabled = "Requests are disabled for this profile."
const messageRequestLimit = "Your household has reached its daily request allowance."
const messageRequestSeasons = "Choose valid seasons from this series."

type requestItems struct {
	media            media.Options
	refreshDownloads bool
	acquisition      *acquisitionRoutes
}

func requestItemsRoutes(env nodeenv.Options, acquisition *acquisitionRoutes) []api.Route {
	h := requestItems{media: env.Media, refreshDownloads: env.AcquisitionReady && acquisition == nil, acquisition: acquisition}
	route := func(method, path string, inspect func(*api.Request) (bool, error), handle api.Handler) api.Route {
		return api.Route{Group: requestReviewGroup, Method: method, Path: path, Tables: requestItemTables,
			NotReady: "request submission and request views await review", Inspect: inspect, Handle: handle}
	}
	get := route(http.MethodGet, "requests/:title/*", h.inspectRead, h.read)
	get.Except = []string{"requests/allowance"}
	get.Where = func(path string) bool { action := requestAction(path); return action == "" || action == "context" }
	submit := route(http.MethodPost, "requests/:title/*", h.inspectSubmit, h.submit)
	retry := route(http.MethodPost, "requests/:title/*", h.inspectRetry, h.retry)
	retry.Where = func(path string) bool { return requestAction(path) == "retry" }
	remove := route(http.MethodDelete, "requests/:title/*", h.inspectWithdraw, h.withdraw)
	submit.Where = func(path string) bool { return requestAction(path) == "" }
	remove.Where = submit.Where
	routes := []api.Route{
		route(http.MethodGet, "requests", h.inspectRead, h.read),
		get, submit, remove, retry,
		route(http.MethodGet, "manage/requests", h.inspectRead, h.read),
	}
	if env.Standalone {
		preview := route(http.MethodPatch, "requests/:title/*", nil, h.disabledDemoPreview)
		preview.Where = func(path string) bool { return requestAction(path) == "demo" }
		routes = append(routes, preview)
	}
	return routes
}

var requestItemTables = []store.Table{
	{Name: "acquisitions", Columns: []string{"id", "title_id"}},
	{Name: "request_events", Columns: []string{"simulated"}},
	{Name: "download_jobs", Columns: []string{"title_id", "updated_at", "scope", "state", "progress", "message"}},
	{Name: "download_files", Columns: []string{"file_id", "job_id"}},
	{Name: "background_jobs", Columns: []string{"kind", "title_id", "state", "message", "next_at"}},
	{Name: "acquisition_previews", Columns: []string{"title_id", "status", "progress"}},
}

func requestAction(path string) string {
	parts := strings.SplitN(path, "/", 4)
	if len(parts) > 2 {
		return parts[2]
	}
	return ""
}

type requestItem struct {
	ID           any                                 `json:"id"`
	Title        *catalogue.Title                    `json:"title"`
	RequestedAt  any                                 `json:"requestedAt"`
	Seasons      any                                 `json:"seasons"`
	Availability string                              `json:"availability"`
	Review       requestReview                       `json:"review"`
	ImportHold   jsjson.Optional[*requestHold]       `json:"importHold"`
	Status       any                                 `json:"status"`
	Progress     any                                 `json:"progress"`
	Acquisition  *requestAcquisition                 `json:"acquisition"`
	Simulated    bool                                `json:"simulated"`
	CanSimulate  bool                                `json:"canSimulate"`
	Automation   jsjson.Optional[*requestAutomation] `json:"automation"`
	Events       []requestEvent                      `json:"events"`
	AlsoWanted   int                                 `json:"alsoWanted"`
}

type requestReview struct {
	State any `json:"state"`
	Note  any `json:"note"`
}

type requestHold struct {
	Source         string `json:"source"`
	State          string `json:"state"`
	Quality        any    `json:"quality"`
	SourceStatuses any    `json:"sourceStatuses"`
	AllowedAt      any    `json:"allowedAt"`
}

type requestAcquisition struct {
	Message   any  `json:"message"`
	Connected bool `json:"connected"`
}

type requestAutomation struct {
	State   any `json:"state"`
	Message any `json:"message"`
	NextAt  any `json:"nextAt"`
}

type requestEvent struct {
	ID        any  `json:"id"`
	Kind      any  `json:"kind"`
	At        any  `json:"at"`
	Simulated bool `json:"simulated"`
}

type requestContextView struct {
	RequiresApproval       bool         `json:"requiresApproval"`
	Allowance              allowance    `json:"allowance"`
	CountsAgainstAllowance bool         `json:"countsAgainstAllowance"`
	CanRequest             bool         `json:"canRequest"`
	Reason                 any          `json:"reason"`
	Existing               *requestItem `json:"existing"`
	AlsoWanted             int          `json:"alsoWanted"`
}

type requestedBy struct {
	Name        any `json:"name"`
	AccountName any `json:"accountName"`
}

type managedRequest struct {
	requestItem
	RequestedBy requestedBy `json:"requestedBy"`
}

var demoPreviewFields = []api.Field{
	{Name: "status", Check: api.OneOf("requested", "searching", "downloading", "validating", "failed")},
	{Name: "progress", Check: api.Nullable(api.Integer(0, 99)), Optional: true},
}

func (h requestItems) disabledDemoPreview(r *api.Request) (api.Response, error) {
	if _, err := shaped(r, false, demoPreviewFields); err != nil {
		return api.Response{}, err
	}
	err := r.Read(func(s *api.Scope) error {
		_, err := h.details(s, r.Param("title"))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{}, api.Fail(403, "Acquisition previews are only available to the demo household owner.")
}

func (h requestItems) inspectRead(r *api.Request) (bool, error) {
	_, err := h.readResult(r, true)
	if errors.Is(err, api.ErrUnproven) {
		return true, nil
	}
	return false, err
}

func (h requestItems) read(r *api.Request) (api.Response, error) {
	out, err := h.readResult(r, false)
	if err != nil || h.acquisition == nil {
		return api.JSON(out), err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	var ids []string
	switch {
	case path == "requests":
		for _, item := range out.([]requestItem) {
			if item.Status != "withdrawn" {
				ids = append(ids, api.JSString(item.Title.ID))
			}
		}
	case requestAction(path) == "" && r.Param("title") != "":
		ids = []string{r.Param("title")}
	}
	if len(ids) != 0 && len(h.acquisition.missing()) == 0 {
		if err := h.acquisition.refreshTitles(r, ids); err != nil {
			return api.Response{}, err
		}
		out, err = h.readResult(r, false)
	}
	return api.JSON(out), err
}

func (h requestItems) readResult(r *api.Request, inspect bool) (any, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	id := r.Param("title")
	var out any
	err := r.Read(func(s *api.Scope) error {
		var err error
		switch {
		case path == "manage/requests":
			out, err = h.managed(s)
		case requestAction(path) == "context":
			out, err = h.context(s, id)
		case id != "":
			out, err = h.details(s, id)
			if err == nil && inspect {
				err = h.checkRefresh(s, []string{id})
			}
		default:
			history, _ := r.SearchParam("history")
			items, err := h.list(s, history == "true", nil)
			out = items
			if err != nil || !inspect {
				return err
			}
			var ids []string
			for _, item := range items {
				if item.Status != "withdrawn" && len(ids) < 100 {
					ids = append(ids, api.JSString(item.Title.ID))
				}
			}
			return h.checkRefresh(s, ids)
		}
		return err
	})
	return out, err
}

func (h requestItems) checkRefresh(s *api.Scope, ids []string) error {
	if !h.refreshDownloads || s.Profile.AccountID == api.DemoHousehold || len(ids) == 0 {
		return nil
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return err
	}
	found, err := present(s.QueryRow("SELECT 1 FROM download_jobs WHERE title_id IN (SELECT value FROM json_each(?)) AND state NOT IN ('imported','failed') LIMIT 1", string(encoded)))
	if err == nil && found {
		return api.ErrUnproven
	}
	return err
}

func (h requestItems) list(s *api.Scope, history bool, administrator *api.Scope) ([]requestItem, error) {
	interests, err := scanAll(s, `SELECT i.*,d.state review_state,d.note review_note,d.seasons,
		(SELECT MIN(occurred_at) FROM request_events WHERE title_id=i.title_id AND profile_id=i.profile_id AND kind='requested') first_at
		FROM interests i LEFT JOIN request_decisions d ON d.interest_id=i.id
		WHERE i.profile_id=? AND (?=1 OR i.withdrawn=0) ORDER BY i.requested_at DESC,i.id`, s.Profile.ID, flag(history))
	if err != nil {
		return nil, err
	}
	out := []requestItem{}
	if len(interests) == 0 {
		return out, nil
	}
	model, err := catalogue.NewModel(s, h.media)
	if err != nil {
		return nil, err
	}
	var visible []media.Row
	var titles []media.Row
	for _, interest := range interests {
		title, err := firstRow(s, "SELECT * FROM titles WHERE id=?", interest["title_id"].JS())
		if err != nil {
			return nil, err
		}
		if title == nil || !s.AgeAllows(title["age_rating"]) {
			continue
		}
		viewer := s
		if administrator != nil {
			viewer = administrator
		}
		allowed, err := viewer.Visible(title["id"].JS(), title["age_rating"])
		if err != nil {
			return nil, err
		}
		if allowed {
			visible = append(visible, interest)
			titles = append(titles, title)
		}
	}
	cards, err := model.TitlesOf(titles)
	if err != nil {
		return nil, err
	}
	for i, card := range cards {
		item, err := requestItemView(s, model.Media(), visible[i], card)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, nil
}

func findRequest(items []requestItem, id string) *requestItem {
	for i := range items {
		if items[i].Title.ID == id {
			return &items[i]
		}
	}
	return nil
}

func (h requestItems) details(s *api.Scope, id string) (*requestItem, error) {
	if _, err := s.TitleRow(id); err != nil {
		return nil, err
	}
	items, err := h.list(s, true, nil)
	if err != nil {
		return nil, err
	}
	item := findRequest(items, id)
	if item == nil {
		return nil, api.Fail(404, messageInterestMissing)
	}
	return item, nil
}

func countedTitle(recent []recentTitle, id string) bool {
	return slices.ContainsFunc(recent, func(item recentTitle) bool { return item.titleID == id })
}

func requestApproval(s *api.Scope) (bool, error) {
	var required store.Value
	err := s.QueryRow("SELECT requires_approval FROM request_policies WHERE account_id=?", s.Profile.AccountID).Scan(&required)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return required.Truthy(), err
}

func otherInterests(s *api.Scope, id any) (int, error) {
	var count int
	err := s.QueryRow("SELECT COUNT(*) FROM interests WHERE title_id=? AND profile_id<>? AND withdrawn=0", id, s.Profile.ID).Scan(&count)
	return count, err
}

func (h requestItems) context(s *api.Scope, id string) (requestContextView, error) {
	if _, err := s.TitleRow(id); err != nil {
		return requestContextView{}, err
	}
	recent, err := recentRequestTitles(s, s.Profile.AccountID)
	if err != nil {
		return requestContextView{}, err
	}
	allow, err := allowanceFromRecent(s, recent)
	if err != nil {
		return requestContextView{}, err
	}
	counts := !countedTitle(recent, id)
	var reason any
	if !s.Profile.CanRequest {
		reason = messageRequestDisabled
	} else if counts && allow.Remaining == float64(0) {
		reason = "Your household has reached its request allowance. You can still save this title to your list."
	}
	policy, err := requestApproval(s)
	if err != nil {
		return requestContextView{}, err
	}
	items, err := h.list(s, true, nil)
	if err != nil {
		return requestContextView{}, err
	}
	count, err := otherInterests(s, id)
	return requestContextView{policy, allow, counts, reason == nil, reason, findRequest(items, id), count}, err
}

func (h requestItems) managed(s *api.Scope) ([]managedRequest, error) {
	if _, err := s.RequireAdministrator(); err != nil {
		return nil, err
	}
	rows, err := s.Query("SELECT "+api.ProfileColumns+" FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE (?=1 OR a.id<>'demo-household') ORDER BY p.rowid", s.DemoFlag())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var profiles []api.Profile
	for rows.Next() {
		var row api.ProfileRow
		if err := rows.Scan(row.Targets()...); err != nil {
			return nil, err
		}
		profiles = append(profiles, row.DTO())
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []managedRequest{}
	for _, profile := range profiles {
		items, err := h.list(s.As(profile), false, s)
		if err != nil {
			return nil, err
		}
		for _, item := range items {
			out = append(out, managedRequest{item, requestedBy{profile.Name, profile.AccountName}})
		}
	}
	slices.SortStableFunc(out, func(a, b managedRequest) int {
		return slices.Compare(jsstring.Units(api.JSString(b.RequestedAt)), jsstring.Units(api.JSString(a.RequestedAt)))
	})
	return out, nil
}
