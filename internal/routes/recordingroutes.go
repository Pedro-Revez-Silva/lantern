package routes

import (
	"context"
	"errors"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

var (
	canonicalBase64URL = regexp.MustCompile(`^[A-Za-z0-9_-]*$`)
	progressFields     = []api.Field{
		{Name: "position", Check: recordingPosition},
		{Name: "completed", Check: api.Boolean(), Optional: true},
	}
)

func recordingPosition(value any) (any, bool) {
	n, ok := value.(float64)
	return n, ok && !math.IsNaN(n) && n >= 0 && n <= 28800
}

type recordingRoutes struct {
	env     recordingEnv
	viewers *viewerRegistry
}

type recordingPage struct {
	Configured   bool           `json:"configured"`
	Items        []recordingDTO `json:"items"`
	More         bool           `json:"more"`
	NextCursor   any            `json:"nextCursor"`
	UsedBytes    any            `json:"usedBytes"`
	MaximumBytes any            `json:"maximumBytes"`
}

type recordingFilters struct {
	values map[string]string
}

func (f recordingFilters) get(name string) (string, bool) {
	value, ok := f.values[name]
	return value, ok
}

type recordingCursorBody struct {
	At    any    `json:"at"`
	ID    any    `json:"id"`
	Scope string `json:"scope"`
}

func (c recordingRoutes) pageRows(s *api.Scope, filters recordingFilters) ([]media.Row, int, string, error) {
	p := s.Profile
	limit := 100
	if raw, ok := filters.get("limit"); ok {
		n := api.Number(raw)
		if n != math.Trunc(n) || math.IsInf(n, 0) || n < 1 || n > 100 {
			return nil, 0, "", api.Fail(400, messageRecordingPage)
		}
		limit = int(n)
	}
	q, hasQ := filters.get("q")
	if jsstring.Length(q) > 160 {
		return nil, 0, "", api.Fail(400, messageRecordingSearch)
	}
	own, _ := filters.get("own")
	continuing, _ := filters.get("continue")
	scopeJSON, err := jsjson.Marshal([]any{p.ID, p.AgeLimit, p.IsManager, q, own == "true", continuing == "true"})
	if err != nil {
		return nil, 0, "", err
	}
	scope := digestText(string(scopeJSON))
	account, err := firstRow(s, "SELECT * FROM accounts WHERE id=? AND disabled=0", p.AccountID)
	if err != nil {
		return nil, 0, "", err
	}
	admin := p.IsManager && account != nil && account["is_admin"].Truthy() && p.AccountID != "demo-household"
	unlimited := 0
	if p.AgeLimit == nil {
		unlimited = 1
	}
	args := []any{p.ID, unlimited, p.AgeLimit, p.ID, flag(admin), flag(p.IsManager), p.AccountID}
	where := `(?=1 OR (r.age_rating IS NOT NULL AND r.age_rating<=?) OR r.profile_id=? OR ?=1 OR (?=1 AND owner.account_id=?))`
	if own == "true" {
		where += " AND r.profile_id=?"
		args = append(args, p.ID)
	}
	if hasQ && q != "" {
		where += " AND LOWER(CASE WHEN ?=1 OR (r.age_rating IS NOT NULL AND r.age_rating<=?) THEN r.title ELSE 'Restricted recording' END) LIKE ?"
		args = append(args, unlimited, p.AgeLimit, "%"+jsunicode.ToLower(q)+"%")
	}
	if continuing == "true" {
		where += " AND progress.position>0 AND progress.completed=0"
	}
	if raw, ok := filters.get("cursor"); ok && raw != "" {
		at, id, err := recordingCursor(raw, scope)
		if err != nil {
			return nil, 0, "", err
		}
		where += " AND (r.starts_at<? OR (r.starts_at=? AND r.id<?))"
		args = append(args, at, at, id)
	}
	rows, err := scanRows(s, `SELECT r.* FROM dvr_recordings r JOIN profiles owner ON owner.id=r.profile_id LEFT JOIN dvr_progress progress ON progress.recording_id=r.id AND progress.profile_id=? WHERE `+where+` ORDER BY r.starts_at DESC,r.id DESC LIMIT ?`, append(args, limit+1)...)
	return rows, limit, scope, err
}

func recordingCursor(raw, scope string) (float64, string, error) {
	expired := api.Fail(400, messageRecordingExpired)
	if jsstring.Length(raw) > 512 {
		return 0, "", expired
	}
	var encoded strings.Builder
	for _, unit := range jsstring.Units(raw) {
		char := byte(unit)
		if char == '=' {
			break
		}
		switch {
		case char == '+' || char == '-':
			encoded.WriteByte('-')
		case char == '/' || char == '_':
			encoded.WriteByte('_')
		case char >= 'A' && char <= 'Z', char >= 'a' && char <= 'z', char >= '0' && char <= '9':
			encoded.WriteByte(char)
		}
	}
	decoded, err := nodeBase64URL(encoded.String())
	if err != nil {
		return 0, "", expired
	}
	parsed, err := jsjson.Parse(jsstring.Decode(decoded))
	object, ok := parsed.(*jsjson.Object)
	if err != nil || !ok {
		return 0, "", expired
	}
	at, _ := object.Get("at")
	id, _ := object.Get("id")
	got, _ := object.Get("scope")
	n, isNumber := at.(float64)
	text, isText := id.(string)
	if !isNumber || n != math.Trunc(n) || math.Abs(n) > 1<<53-1 || !isText || !recordingCursorID.MatchString(text) || got != any(scope) {
		return 0, "", expired
	}
	return n, text, nil
}

func (c recordingRoutes) list(r *api.Request) (api.Response, error) {
	var page recordingPage
	err := r.Read(func(s *api.Scope) error {
		page = recordingPage{Configured: false, Items: []recordingDTO{}, NextCursor: nil}
		if s.Profile.AccountID == "demo-household" {
			return nil
		}
		filters := recordingFilters{r.SearchEntries()}
		rows, limit, scope, err := c.pageRows(s, filters)
		if err != nil {
			return err
		}
		q, _ := filters.get("q")
		continuing, _ := filters.get("continue")
		shown := rows[:min(limit, len(rows))]
		needle := jsunicode.ToLower(q)
		for _, row := range shown {
			dto, err := c.env.dto(s, s.Profile, row)
			if err != nil {
				return err
			}
			if dto.Restricted && !dto.CanManage {
				continue
			}
			if q != "" && !strings.Contains(jsunicode.ToLower(dto.Title.(string)), needle) {
				continue
			}
			if continuing == "true" && !dto.Available {
				continue
			}
			page.Items = append(page.Items, dto)
		}
		page.Configured = c.env.recordsConfig
		page.More = len(rows) > limit
		if page.More && len(shown) > 0 {
			last := shown[len(shown)-1]
			encoded, err := jsjson.Marshal(recordingCursorBody{At: last["starts_at"].JS(), ID: last["id"].JS(), Scope: scope})
			if err != nil {
				return err
			}
			page.NextCursor = base64URL(encoded)
		}
		page.MaximumBytes = c.env.maximumBytes
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(page), nil
}

func (c recordingRoutes) inspectList(r *api.Request) (bool, error) {
	filters := recordingFilters{r.SearchEntries()}
	if raw, ok := filters.get("cursor"); ok && raw != "" && jsstring.Length(raw) <= 512 && !canonicalBase64URL.MatchString(raw) && !r.Standalone() {
		return true, nil
	}
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		if s.Profile.AccountID == "demo-household" {
			return nil
		}
		rows, limit, _, err := c.pageRows(s, filters)
		if err != nil {
			return nil
		}
		for _, row := range rows[:min(limit, len(rows))] {
			if _, err := c.env.dto(s, s.Profile, row); err != nil {
				toNode = errorsIsUnproven(err)
				if toNode {
					return nil
				}
			}
		}
		return nil
	})
	return toNode, err
}

func (c recordingRoutes) inspectOne(r *api.Request) (bool, error) {
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", r.Param("recording"))
		if err != nil || row == nil {
			return err
		}
		_, err = c.env.dto(s, s.Profile, row)
		toNode = errorsIsUnproven(err)
		return nil
	})
	return toNode, err
}

func (c recordingRoutes) inspectProgress(r *api.Request) (bool, error) {
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", r.Param("recording"))
		if err != nil || row == nil {
			return err
		}
		if _, err = c.env.classification(s, row); err == nil {
			err = recordingText(row)
		}
		if err == nil {
			_, err = recordingDuration(s, row["id"].JS())
		}
		toNode = errorsIsUnproven(err)
		return nil
	})
	return toNode, err
}

func (c recordingRoutes) details(r *api.Request) (api.Response, error) {
	var out recordingDTO
	err := r.Read(func(s *api.Scope) error {
		var err error
		out, err = c.env.details(s, s.Profile, r.Param("recording"))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(out), nil
}

func (c recordingRoutes) progress(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, progressFields)
	if err != nil {
		return api.Response{}, err
	}
	recording := r.Param("recording")
	requested, _ := input.Get("position")
	completedInput, hasCompleted := input.Get("completed")
	err = r.WriteEphemeral(func(w *api.Writing) error {
		p := w.Profile
		if p.AccountID == "demo-household" {
			return api.Fail(404, messageRecordingGone)
		}
		row, err := recordingRow(&w.Scope, recording)
		if err != nil {
			return err
		}
		age, err := c.env.classification(&w.Scope, row)
		if err != nil {
			return err
		}
		if !recordingAllowed(p, age) {
			return api.Fail(404, messageRecordingGone)
		}
		storedDuration, err := recordingDuration(&w.Scope, row["id"].JS())
		if err != nil {
			return err
		}
		duration := api.Number(storedDuration)
		if duration == 0 || math.IsNaN(duration) {
			return api.Fail(409, messageRecordingNoMedia)
		}
		position := math.Min(duration, math.Max(0, requested.(float64)))
		completed := recordingTerminal(row["state"]) && position >= duration*0.95
		if hasCompleted {
			completed = completedInput.(bool)
		}
		_, err = w.Exec("INSERT INTO dvr_progress VALUES (?,?,?,?,?,?) ON CONFLICT(recording_id,profile_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,updated_at=excluded.updated_at", recording, p.ID, position, storedDuration, flag(completed), w.Now())
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return c.details(r)
}

func recordingTerminal(state store.Value) bool {
	text, ok := state.Text()
	return ok && slices.Contains(terminalRecording, text)
}

var viewerPath = regexp.MustCompile(`^recordings/([^/]+)/viewer(?:/([a-f0-9]{32})(/heartbeat)?)?$`)

const (
	messageViewerMethod = "This recording viewer method is not supported."
	messageViewerQuery  = "Recording viewer requests do not accept query parameters."
	messageMediaNow     = "This recording’s media is unavailable now."
)

var viewerFamily = rateFamily{Bucket: "recording-viewer:", Limit: 120, Group: "recordings", Members: []familyMember{
	{Node: "http.ts: if (recordingViewerRoute) {", Routes: []string{"POST recordings/:recording/viewer", "POST recordings/:recording/viewer/:viewer/heartbeat", "DELETE recordings/:recording/viewer/:viewer"}},
}}

type viewerCall struct {
	recording, token string
	heartbeat        bool
}

func viewerCallOf(r *api.Request) viewerCall {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	m := viewerPath.FindStringSubmatch(path)
	return viewerCall{recording: m[1], token: m[2], heartbeat: m[3] != ""}
}

func (c viewerCall) allowed(method string) bool {
	switch {
	case c.token == "":
		return method == http.MethodPost
	case c.heartbeat:
		return method == http.MethodPost
	}
	return method == http.MethodDelete
}

func (c recordingRoutes) viewerAdmission(r *api.Request) (viewerCall, error) {
	call := viewerCallOf(r)
	if r.Profile.AccountID == "demo-household" {
		return call, api.Fail(404, messageRecordingGone)
	}
	if !call.allowed(r.HTTP.Method) {
		return call, api.Fail(405, messageViewerMethod)
	}
	if r.SearchSize() > 0 {
		return call, api.Fail(400, messageViewerQuery)
	}
	return call, nil
}

func (c recordingRoutes) inspectViewer(r *api.Request) (bool, error) {
	call, err := c.viewerAdmission(r)
	if err != nil {
		return false, nil
	}
	if err := viewerFamily.hit(r, r.Device); err != nil {
		return false, err
	}
	return !r.Standalone() && call.token != "" && !c.viewers.known(call.token), nil
}

func (c recordingRoutes) viewerVerify(recording string) func(*api.Scope) error {
	return func(s *api.Scope) error {
		dto, err := c.env.details(s, s.Profile, recording)
		if err != nil {
			return err
		}
		if dto.Restricted {
			return api.Fail(404, messageRecordingGone)
		}
		if !dto.Available {
			return api.Fail(409, messageMediaNow)
		}
		return nil
	}
}

func (c recordingRoutes) viewer(r *api.Request) (api.Response, error) {
	call, err := c.viewerAdmission(r)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := shaped(r, true, nil); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(*api.Scope) error { return nil }); err != nil {
		return api.Response{}, err
	}
	c.viewers.start(r.Kernel())
	verify := c.viewerVerify(call.recording)
	var body any
	status := http.StatusOK
	switch {
	case call.token == "":
		body, err = c.viewers.open(r, call.recording, verify)
		status = http.StatusCreated
	case call.heartbeat:
		body, err = c.viewers.renew(r, call.recording, call.token, verify)
	default:
		c.viewers.close(r, r.Profile, call.recording, call.token)
		body = closedViewer{Closed: true}
	}
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: status, Body: body, CacheControl: "private, no-store"}, nil
}

type closedViewer struct {
	Closed bool `json:"closed"`
}

func (c recordingRoutes) inspectResource(r *api.Request) (bool, error) {
	if r.Standalone() || r.Profile.AccountID == "demo-household" {
		return false, nil
	}
	viewers := r.SearchValues("viewer")
	token := len(viewers) == 1 && viewerToken.MatchString(viewers[0])
	if token {
		return !c.viewers.known(viewers[0]), nil
	}
	toNode := false
	err := r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", r.Param("recording"))
		if err != nil || row == nil {
			return err
		}
		if _, err := c.env.classification(s, row); errorsIsUnproven(err) {
			toNode = true
			return nil
		}
		target := resourcePath(r)
		if target.kind == "track" && target.hasKey {
			parts, err := scanRows(s, "SELECT f.starts_at FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.id=? AND t.recording_id=?", target.key, r.Param("recording"))
			if err != nil {
				return err
			}
			toNode = unprovableStart(parts)
			return nil
		}
		if target.kind == "asset" && c.env.recordsConfig && media.ValidAsset(target.key) {
			file, err := media.OpenForServing(c.env.media, s, media.ArchiveAsset(target.key))
			if file != nil {
				file.Close()
			}
			toNode = errors.Is(err, media.ErrArchiveUninitialised)
		}
		return nil
	})
	return toNode, err
}

func (c recordingRoutes) routes(env recordingEnv) []api.Route {
	withheld := env.withheld()
	viewerTables := append(append([]store.Table{}, recordingTables...), api.ClaimTables...)
	claimsReady := func(ctx context.Context, q store.Querier) (bool, error) {
		var found any
		err := q.QueryRow(ctx, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('media_claims','media_claim_resources')").Scan(&found)
		return err == nil && found == any(int64(2)), err
	}
	routes := []api.Route{
		{Group: "recordings", Method: http.MethodGet, Path: "recordings", Tables: recordingTables, Withheld: withheld, Inspect: c.inspectList, Handle: c.list},
		{Group: "recordings", Method: http.MethodGet, Path: "recordings/:recording", Except: []string{"recordings/plan"}, Tables: recordingTables, Withheld: withheld, Inspect: c.inspectOne, Handle: c.details},
		{Group: "recordings", Method: http.MethodPost, Path: "recordings/:recording/progress/*", Tables: recordingTables, Withheld: withheld, Inspect: c.inspectProgress, Handle: c.progress},
		{Group: "recordings", Method: http.MethodPost, Path: "recordings//progress/*", Tables: recordingTables, Withheld: withheld, Inspect: c.inspectProgress, Handle: c.progress},
	}
	for _, path := range []string{"recordings/:recording//*", "recordings/", "recordings///*"} {
		routes = append(routes, api.Route{Group: "recordings", Method: http.MethodGet, Path: path, Tables: recordingTables, Withheld: withheld, Inspect: c.inspectOne, Handle: c.details})
	}
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		for _, path := range []string{"recordings/:recording/viewer", "recordings/:recording/viewer/:viewer", "recordings/:recording/viewer/:viewer/heartbeat"} {
			routes = append(routes, api.Route{Group: "recordings", Method: method, Path: path, Where: viewerPath.MatchString, Tables: viewerTables, Ready: claimsReady, ReadyReason: "Node creates the media claim tables on the first claim", Withheld: withheld, Inspect: c.inspectViewer, Handle: c.viewer})
		}
	}
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, section := range []string{"master.m3u8", "track", "asset"} {
			routes = append(routes, api.Route{Group: "recordings", Method: method, Path: "recordings/:recording/" + section + "/*", Tables: viewerTables, Ready: claimsReady, ReadyReason: "Node creates the media claim tables on the first claim", Withheld: withheld, Inspect: c.inspectResource, Handle: c.resource})
		}
	}
	return routes
}
