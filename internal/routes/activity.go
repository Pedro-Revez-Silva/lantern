package routes

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var activityTables = append([]store.Table{
	{Name: "notifications", Columns: []string{"id", "profile_id", "title_id", "event_key", "kind", "message", "issue_id", "read_at", "created_at"}},
	{Name: "request_events", Columns: []string{"id", "title_id", "profile_id", "kind", "occurred_at"}},
	{Name: "interests", Columns: []string{"id", "profile_id", "title_id", "requested_at", "withdrawn"}},
	{Name: "request_decisions", Columns: []string{"interest_id", "seasons"}},
	{Name: "issues", Columns: []string{"id", "profile_id", "title_id", "episode_id", "category", "state", "description", "created_at", "updated_at"}},
	{Name: "issue_comments", Columns: []string{"id", "issue_id", "profile_id", "message", "state", "created_at"}},
	{Name: "viewing_sessions", Columns: []string{"id", "profile_id", "title_id", "item_id", "source", "position", "duration", "completed", "started_at", "updated_at"}},
}, catalogueTables...)

const (
	pageDefault       = 50
	pageMaximum       = 100
	cursorVersion     = 1
	cursorMaximum     = 512
	messagePageSize   = "Choose a page size between 1 and 100."
	messageCursorBad  = "This activity page link is not valid. Start again from the newest entries."
	messageCursorMove = "This activity list changed for the current profile or filters. Start again from the newest entries."
	messageAllIssues  = "Choose whether to show all profiles’ reports."
	messageAvailable  = "A playable version of your requested scope is available. Audio and subtitles have not yet been verified."
	messageApproved   = "Your request was approved."
	messageDeclined   = "Your request was declined. Open the request to see the administrator’s note."
)

var (
	pageLimit      = regexp.MustCompile(`^[1-9][0-9]{0,2}$`)
	cursorAlphabet = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	cursorTime     = regexp.MustCompile(`^[0-9][0-9T:.Z+\- ]{0,39}$`)
	rowID          = regexp.MustCompile(`^[A-Za-z0-9_-]{1,100}$`)
	readFields     = []api.Field{
		{Name: "ids", Check: readIDs, Optional: true},
		{Name: "all", Check: api.Boolean(), Optional: true},
	}
)

func readIDs(value any) (any, bool) {
	list, ok := value.([]any)
	if !ok || len(list) > 100 {
		return nil, false
	}
	for _, item := range list {
		text, ok := item.(string)
		if !ok || jsstring.CodePoints(text) > 100 {
			return nil, false
		}
	}
	return list, true
}

type activityRoutes struct {
	media media.Options
}

func (a activityRoutes) routes(env nodeenv.Options) []api.Route {
	withheld := catalogueWithheld(env)
	route := func(method, path string, handle func(*api.Request) (api.Response, error)) api.Route {
		return api.Route{Group: "activity", Method: method, Path: path, Tables: activityTables, Withheld: withheld, Handle: handle}
	}
	inspected := func(method, path string, handle func(*api.Request) (api.Response, error), inspect func(*api.Request) (bool, error)) api.Route {
		r := route(method, path, handle)
		r.Inspect = inspect
		return r
	}
	return []api.Route{
		inspected("GET", "activity/notifications", a.notificationPage, func(r *api.Request) (bool, error) {
			if _, paged := r.SearchParam("cursor"); paged {
				return false, nil
			}
			return inspectOpenSubmissions(r)
		}),
		route("GET", "activity/history", a.historyPage),
		route("GET", "activity/issues", a.issuePage),
		route("GET", "activity/issues/:issue", a.issueDetail),
		inspected("GET", "notifications", a.inbox, inspectOpenSubmissions),
		route("POST", "notifications/read", a.read),
		route("GET", "feed", a.feed),
	}
}

type issueContext struct {
	Profile  string `json:"profile"`
	Account  string `json:"account"`
	AgeLimit any    `json:"ageLimit"`
	All      bool   `json:"all"`
}

type profileContext struct {
	Profile  string `json:"profile"`
	AgeLimit any    `json:"ageLimit"`
}

func cursorScope(list string, context any) (string, error) {
	encoded, err := jsjson.Marshal([]any{cursorVersion, list, context})
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(encoded)
	return hex.EncodeToString(sum[:]), nil
}

type cursor struct {
	at, id string
}

type cursorBody struct {
	V  int    `json:"v"`
	S  string `json:"s"`
	At any    `json:"at"`
	ID any    `json:"id"`
}

func encodeCursor(list string, context any, at, id any) (string, error) {
	scope, err := cursorScope(list, context)
	if err != nil {
		return "", err
	}
	encoded, err := jsjson.Marshal(cursorBody{V: cursorVersion, S: scope, At: at, ID: id})
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(encoded), nil
}

func nodeBase64URL(raw string) ([]byte, error) {
	if len(raw)%4 == 1 {
		raw = raw[:len(raw)-1]
	}
	return base64.RawURLEncoding.DecodeString(raw)
}

func decodeCursor(list string, context any, raw string, present bool) (*cursor, error) {
	if !present {
		return nil, nil
	}
	bad := api.Fail(400, messageCursorBad)
	if raw == "" || len(jsstring.Units(raw)) > cursorMaximum || !cursorAlphabet.MatchString(raw) {
		return nil, bad
	}
	decoded, err := nodeBase64URL(raw)
	if err != nil {
		return nil, bad
	}
	parsed, err := jsjson.Parse(jsstring.Decode(decoded))
	object, ok := parsed.(*jsjson.Object)
	if err != nil || !ok {
		return nil, bad
	}
	keys := slices.Clone(object.Keys())
	slices.Sort(keys)
	if strings.Join(keys, ",") != "at,id,s,v" {
		return nil, bad
	}
	v, _ := object.Get("v")
	s, _ := object.Get("s")
	at, _ := object.Get("at")
	id, _ := object.Get("id")
	scopeText, sOK := s.(string)
	atText, atOK := at.(string)
	idText, idOK := id.(string)
	if v != any(float64(cursorVersion)) || !sOK || !hexScope.MatchString(scopeText) || !atOK || !cursorTime.MatchString(atText) || !idOK || !rowID.MatchString(idText) {
		return nil, bad
	}
	scope, err := cursorScope(list, context)
	if err != nil {
		return nil, err
	}
	if scopeText != scope {
		return nil, api.Fail(409, messageCursorMove)
	}
	return &cursor{at: atText, id: idText}, nil
}

var hexScope = regexp.MustCompile(`^[a-f0-9]{64}$`)

func activityLimit(r *api.Request) (int, error) {
	raw, present := r.SearchParam("limit")
	if !present {
		return pageDefault, nil
	}
	if !pageLimit.MatchString(raw) {
		return 0, api.Fail(400, messagePageSize)
	}
	n, _ := strconv.Atoi(raw)
	if n > pageMaximum {
		return 0, api.Fail(400, messagePageSize)
	}
	return n, nil
}

func cursorArgs(c *cursor) []any {
	if c == nil {
		return []any{nil, nil, nil, ""}
	}
	return []any{c.at, c.at, c.at, c.id}
}

const ageClause = "(? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?))"

func before(column, key string) string {
	return "(? IS NULL OR " + column + "<? OR (" + column + "=? AND " + key + "<?))"
}

type inboxItem struct {
	ID        any  `json:"id"`
	TitleID   any  `json:"titleId"`
	TitleName any  `json:"titleName"`
	Kind      any  `json:"kind"`
	Message   any  `json:"message"`
	IssueID   any  `json:"issueId"`
	Read      bool `json:"read"`
	At        any  `json:"at"`
}

type inboxPage struct {
	Unread     any         `json:"unread"`
	Items      []inboxItem `json:"items"`
	More       bool        `json:"more"`
	NextCursor any         `json:"nextCursor"`
}

type legacyInbox struct {
	Unread any         `json:"unread"`
	Items  []inboxItem `json:"items"`
}

func inboxRows(s *api.Scope, order, extra string, args ...any) ([]media.Row, []inboxItem, error) {
	clause, params, err := s.TitleScopeSQL("t")
	if err != nil {
		return nil, nil, err
	}
	query := "SELECT n.*,t.name title_name FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND " + ageClause + " AND " + clause + extra + " ORDER BY " + order
	all := append(append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...), args...)
	rows, err := scanAll(s, query, all...)
	if err != nil {
		return nil, nil, err
	}
	items := make([]inboxItem, len(rows))
	for i, r := range rows {
		items[i] = inboxItem{ID: r["id"].JS(), TitleID: r["title_id"].JS(), TitleName: r["title_name"].JS(), Kind: r["kind"].JS(), Message: r["message"].JS(), IssueID: r["issue_id"].JS(), Read: r["read_at"].Truthy(), At: r["created_at"].JS()}
	}
	return rows, items, nil
}

func unreadCount(s *api.Scope) (any, error) {
	clause, params, err := s.TitleScopeSQL("t")
	if err != nil {
		return nil, err
	}
	var n store.Value
	err = s.QueryRow("SELECT COUNT(*) n FROM notifications n JOIN titles t ON t.id=n.title_id WHERE n.profile_id=? AND n.read_at IS NULL AND "+ageClause+" AND "+clause, append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...)...).Scan(&n)
	return n.JS(), err
}

func scanAll(s *api.Scope, query string, args ...any) ([]media.Row, error) {
	rows, err := s.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []media.Row
	for rows.Next() {
		values := make([]store.Value, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		row := make(media.Row, len(columns))
		for i, column := range columns {
			row[column] = values[i]
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func notifyKind(w *api.Writing, profileID, titleID any, key, kind, message string) error {
	_, err := w.Exec("INSERT OR IGNORE INTO notifications (id,profile_id,title_id,event_key,kind,message,issue_id) VALUES (?,?,?,?,?,?,?)", newID(), profileID, titleID, key, kind, message, nil)
	return err
}

func jsSortJoin(values []any) string {
	slices.SortStableFunc(values, func(a, b any) int {
		return slices.Compare(jsstring.Units(api.JSString(a)), jsstring.Units(api.JSString(b)))
	})
	parts := make([]string, len(values))
	for i, v := range values {
		if v != nil {
			parts[i] = api.JSString(v)
		}
	}
	return strings.Join(parts, ",")
}

func latestCycles(s *api.Scope, requests []catalogue.OpenRequest) (map[string]any, error) {
	titleIDs := make([]any, 0, len(requests))
	for _, request := range requests {
		titleIDs = append(titleIDs, request.Title.ID)
	}
	encoded, err := jsjson.Marshal(titleIDs)
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, "SELECT title_id,id FROM request_events WHERE profile_id=? AND title_id IN (SELECT value FROM json_each(?)) AND kind IN ('requested','scope-updated') ORDER BY occurred_at DESC,rowid DESC", s.Profile.ID, string(encoded))
	if err != nil {
		return nil, err
	}
	cycles := map[string]any{}
	for _, row := range rows {
		title := api.JSString(row["title_id"].JS())
		if _, seen := cycles[title]; !seen {
			cycles[title] = row["id"].JS()
		}
	}
	return cycles, nil
}

func availablePayload(request catalogue.OpenRequest) string {
	if request.Title.Kind == any("movie") {
		return api.JSString(request.Title.FileID)
	}
	values := []any{}
	for _, e := range request.Title.Episodes {
		if request.Scoped && !slices.ContainsFunc(request.Seasons, func(s any) bool { return s == e.Season }) {
			continue
		}
		var value any = e.FileID
		if value == nil && e.Playable != nil {
			value = e.Playable.VersionKey
		}
		values = append(values, value)
	}
	return jsSortJoin(values)
}

type pendingNotification struct {
	titleID   any
	key, kind string
	message   string
}

func materializationPlan(s *api.Scope, options media.Options) ([]pendingNotification, error) {
	m, err := catalogue.NewModel(s, options)
	if err != nil {
		return nil, err
	}
	events, err := scanAll(s, `SELECT e.*,t.age_rating FROM request_events e JOIN titles t ON t.id=e.title_id
      WHERE e.profile_id=? AND e.kind IN ('approved','declined')
      AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND NOT EXISTS
      (SELECT 1 FROM notifications n WHERE n.profile_id=e.profile_id AND n.event_key=e.id) ORDER BY e.occurred_at,e.rowid LIMIT 200`, s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit)
	if err != nil {
		return nil, err
	}
	var plan []pendingNotification
	for _, event := range events {
		shown, err := m.VisibleRow(media.Row{"id": event["title_id"], "age_rating": event["age_rating"]}, event["id"].JS())
		if err != nil {
			return nil, err
		}
		if !shown {
			continue
		}
		message := messageDeclined
		if event["kind"].JS() == any("approved") {
			message = messageApproved
		}
		plan = append(plan, pendingNotification{event["title_id"].JS(), api.JSString(event["id"].JS()), "request", message})
	}
	requests, err := m.OpenRequests()
	if err != nil {
		return nil, err
	}
	var ready []catalogue.OpenRequest
	for _, request := range requests {
		if request.Availability == "ready" && !request.Held {
			ready = append(ready, request)
		}
	}
	cycles, err := latestCycles(s, ready)
	if err != nil {
		return nil, err
	}
	var available []pendingNotification
	var keys []any
	for _, request := range ready {
		cycle := cycles[api.JSString(request.Title.ID)]
		if !truthy(cycle) {
			cycle = request.ID
		}
		sum := sha256.Sum256([]byte(availablePayload(request)))
		key := "available:" + api.JSString(request.ID) + ":" + api.JSString(cycle) + ":" + hex.EncodeToString(sum[:])
		available = append(available, pendingNotification{request.Title.ID, key, "available", messageAvailable})
		keys = append(keys, key)
	}
	existing := map[string]bool{}
	if len(keys) > 0 {
		encoded, err := jsjson.Marshal(keys)
		if err != nil {
			return nil, err
		}
		rows, err := scanAll(s, "SELECT event_key FROM notifications WHERE profile_id=? AND event_key IN (SELECT value FROM json_each(?))", s.Profile.ID, string(encoded))
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			existing[api.JSString(row["event_key"].JS())] = true
		}
	}
	for _, pending := range available {
		if !existing[pending.key] {
			existing[pending.key] = true
			plan = append(plan, pending)
		}
	}
	return plan, nil
}

func materialize(w *api.Writing, options media.Options) error {
	plan, err := materializationPlan(&w.Scope, options)
	if err != nil {
		return err
	}
	for _, pending := range plan {
		if err := notifyKind(w, w.Profile.ID, pending.titleID, pending.key, pending.kind, pending.message); err != nil {
			return err
		}
	}
	return nil
}

func materializeThenRead(r *api.Request, options media.Options, read func(*api.Scope) error) error {
	pending := false
	err := r.Read(func(s *api.Scope) error {
		plan, err := materializationPlan(s, options)
		if err != nil {
			return err
		}
		if pending = len(plan) > 0; pending {
			return nil
		}
		return read(s)
	})
	if errors.Is(err, catalogue.ErrArrSubmission) {
		return api.Busy()
	}
	if err != nil || !pending {
		return err
	}
	if err := r.Write(func(w *api.Writing) error { return materialize(w, options) }); err != nil {
		if errors.Is(err, catalogue.ErrArrSubmission) {
			return api.Busy()
		}
		return err
	}
	return r.Read(read)
}

func inspectOpenSubmissions(r *api.Request) (bool, error) {
	open := false
	err := r.Read(func(s *api.Scope) error {
		for _, table := range []string{"arr_submissions", "arr_series_submissions"} {
			present, err := scanAll(s, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
			if err != nil || len(present) == 0 {
				if err != nil {
					return err
				}
				continue
			}
			rows, err := scanAll(s, "SELECT 1 FROM "+table+" a JOIN interests i ON i.title_id=a.title_id WHERE i.profile_id=? AND i.withdrawn=0 AND a.tier='standard' AND a.resolved_at IS NULL LIMIT 1", s.Profile.ID)
			if err != nil {
				return err
			}
			open = open || len(rows) > 0
		}
		return nil
	})
	return open, err
}

func (a activityRoutes) inbox(r *api.Request) (api.Response, error) {
	var out legacyInbox
	err := materializeThenRead(r, a.media, func(s *api.Scope) error {
		_, items, err := inboxRows(s, "n.created_at DESC,n.rowid DESC LIMIT 100", "")
		if err != nil {
			return err
		}
		unread, err := unreadCount(s)
		out = legacyInbox{Unread: unread, Items: items}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func pageOf[T any](list string, context any, rows []media.Row, items []T, column string, limit int) ([]T, bool, any, error) {
	kept := items[:min(limit, len(items))]
	more := len(rows) > limit
	var next any
	if more && len(kept) > 0 {
		last := rows[len(kept)-1]
		encoded, err := encodeCursor(list, context, last[column].JS(), last["id"].JS())
		if err != nil {
			return nil, false, nil, err
		}
		next = encoded
	}
	return kept, more, next, nil
}

func (a activityRoutes) notificationPage(r *api.Request) (api.Response, error) {
	limit, err := activityLimit(r)
	if err != nil {
		return api.Response{}, err
	}
	raw, present := r.SearchParam("cursor")
	var out inboxPage
	build := func(s *api.Scope, c *cursor) error {
		rows, items, err := inboxRows(s, "n.created_at DESC,n.id DESC LIMIT ?", " AND "+before("n.created_at", "n.id"), append(cursorArgs(c), limit+1)...)
		if err != nil {
			return err
		}
		unread, err := unreadCount(s)
		if err != nil {
			return err
		}
		kept, more, next, err := pageOf("notifications", profileContext{s.Profile.ID, s.Profile.AgeLimit}, rows, items, "created_at", limit)
		out = inboxPage{Unread: unread, Items: kept, More: more, NextCursor: next}
		return err
	}
	if present {
		err = r.Read(func(s *api.Scope) error {
			c, err := decodeCursor("notifications", profileContext{s.Profile.ID, s.Profile.AgeLimit}, raw, true)
			if err != nil {
				return err
			}
			return build(s, c)
		})
	} else {
		err = materializeThenRead(r, a.media, func(s *api.Scope) error { return build(s, nil) })
	}
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

type historyPage struct {
	Items      []viewingSession `json:"items"`
	More       bool             `json:"more"`
	NextCursor any              `json:"nextCursor"`
}

func (a activityRoutes) historyPage(r *api.Request) (api.Response, error) {
	limit, err := activityLimit(r)
	if err != nil {
		return api.Response{}, err
	}
	raw, present := r.SearchParam("cursor")
	var out historyPage
	err = r.Read(func(s *api.Scope) error {
		context := profileContext{s.Profile.ID, s.Profile.AgeLimit}
		c, err := decodeCursor("history", context, raw, present)
		if err != nil {
			return err
		}
		clause, params, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		rows, err := scanAll(s, `SELECT v.*,t.name title_name,e.name episode_name,e.season,e.number FROM viewing_sessions v
    JOIN titles t ON t.id=v.title_id LEFT JOIN episodes e ON e.id=v.item_id
    WHERE v.profile_id=? AND `+ageClause+` AND `+clause+` AND `+before("v.updated_at", "v.id")+`
    ORDER BY v.updated_at DESC,v.id DESC LIMIT ?`, append(append(append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...), cursorArgs(c)...), limit+1)...)
		if err != nil {
			return err
		}
		items := make([]viewingSession, len(rows))
		for i, v := range rows {
			items[i] = viewingSession{ID: v["id"].JS(), TitleID: v["title_id"].JS(), TitleName: v["title_name"].JS(), EpisodeName: v["episode_name"].JS(),
				Season: v["season"].JS(), Episode: v["number"].JS(), Source: v["source"].JS(), Position: v["position"].JS(), Duration: v["duration"].JS(),
				Completed: v["completed"].Truthy(), StartedAt: v["started_at"].JS(), UpdatedAt: v["updated_at"].JS()}
		}
		out.Items, out.More, out.NextCursor, err = pageOf("history", context, rows, items, "updated_at", limit)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

type issuePage struct {
	All        bool         `json:"all"`
	Items      []mediaIssue `json:"items"`
	More       bool         `json:"more"`
	NextCursor any          `json:"nextCursor"`
}

func (a activityRoutes) issuePage(r *api.Request) (api.Response, error) {
	limit, err := activityLimit(r)
	if err != nil {
		return api.Response{}, err
	}
	raw, present := r.SearchParam("cursor")
	allText, allPresent := r.SearchParam("all")
	if allPresent && allText != "true" && allText != "false" {
		return api.Response{}, api.Fail(400, messageAllIssues)
	}
	all := allText == "true"
	var out issuePage
	err = r.Read(func(s *api.Scope) error {
		if all {
			if _, err := s.RequireAdministrator(); err != nil {
				return err
			}
		}
		context := issueContext{s.Profile.ID, s.Profile.AccountID, s.Profile.AgeLimit, all}
		c, err := decodeCursor("issues", context, raw, present)
		if err != nil {
			return err
		}
		clause, params, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		rows, err := scanAll(s, `SELECT i.id,i.updated_at FROM issues i JOIN titles t ON t.id=i.title_id
    WHERE (?=1 OR i.profile_id=?) AND `+ageClause+` AND `+clause+` AND `+before("i.updated_at", "i.id")+`
    ORDER BY i.updated_at DESC,i.id DESC LIMIT ?`, append(append(append([]any{flag(all), s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, params...), cursorArgs(c)...), limit+1)...)
		if err != nil {
			return err
		}
		ids := []string{}
		for _, row := range rows[:min(limit, len(rows))] {
			ids = append(ids, api.JSString(row["id"].JS()))
		}
		items, err := loadIssues(s, ids)
		if err != nil {
			return err
		}
		out.All = all
		out.Items, out.More, out.NextCursor, err = pageOf("issues", context, rows, items, "updated_at", limit)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (a activityRoutes) issueDetail(r *api.Request) (api.Response, error) {
	id := r.Param("issue")
	var out mediaIssue
	err := r.Read(func(s *api.Scope) error {
		if !rowID.MatchString(id) {
			return api.Fail(404, "This report is not available for this profile.")
		}
		var err error
		out, err = loadIssue(s, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (a activityRoutes) read(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, readFields)
	if err != nil {
		return api.Response{}, err
	}
	everything := input.flag("all")
	ids, _ := input.value("ids").([]any)
	err = r.Write(func(w *api.Writing) error {
		clause, params, err := w.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		scoped := "title_id IN (SELECT t.id FROM titles t WHERE " + ageClause + " AND " + clause + ")"
		tail := append([]any{w.Profile.AgeLimit, w.Profile.AgeLimit}, params...)
		if everything {
			_, err := w.Exec("UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE profile_id=? AND "+scoped, append([]any{w.Profile.ID}, tail...)...)
			return err
		}
		for _, id := range ids {
			if _, err := w.Exec("UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE id=? AND profile_id=? AND "+scoped, append([]any{id, w.Profile.ID}, tail...)...); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}

func (a activityRoutes) feed(r *api.Request) (api.Response, error) {
	var out *catalogue.Feed
	err := r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, a.media)
		if err != nil {
			return err
		}
		out, err = m.Feed()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}
