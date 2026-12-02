package routes

import (
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/nodepath"
	"lantern/internal/store"
	"lantern/internal/vod"
)

var (
	vodSessionPath        = regexp.MustCompile(`^playback/([a-f0-9]{32})(?:/.*)?$`)
	vodLevelID            = regexp.MustCompile(`^[0-9]{1,4}$`)
	playbackMetricsFields = []api.Field{
		{Name: "firstFrameMs", Check: api.Nullable(finiteBetween(0, 360000))},
		{Name: "stalls", Check: api.Integer(0, 100000)},
		{Name: "bandwidth", Check: finiteBetween(0, 1e10)},
		{Name: "buffer", Check: finiteBetween(0, 3600)},
		{Name: "quality", Check: api.Integer(0, 4320)},
		{Name: "droppedFrames", Check: api.Integer(0, 1e9)},
		{Name: "position", Check: finiteBetween(0, 172800)},
	}
)

func nativeVODSessionPath(path string) bool {
	match := vodSessionPath.FindStringSubmatch(path)
	return match != nil && nativeVODSessionID(match[1])
}

func nodeVODSessionRoute(resources ...string) func(string) bool {
	return func(path string) bool {
		match := vodSessionPath.FindStringSubmatch(path)
		if match == nil || nativeVODSessionID(match[1]) {
			return false
		}
		_, rest, _ := strings.Cut(strings.TrimPrefix(path, "playback/"), "/")
		for _, resource := range resources {
			if rest == resource {
				return true
			}
		}
		return false
	}
}

type UnavailableVODSessions struct{}

func (UnavailableVODSessions) Claim(request *http.Request) (http.Handler, bool) {
	pathname := nodepath.Pathname(request)
	path, ok := nodepath.APIPath(pathname)
	if !ok || (!nativeVODSessionPath(path) && !liveUnavailablePath(request)) {
		return nil, false
	}
	if protocol := api.ReservedRouteProtocol(request.Method, nodepath.Decodable(pathname)); protocol != nil {
		return protocol, true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.WriteHeader(http.StatusServiceUnavailable)
		if r.Method != http.MethodHead {
			_, _ = w.Write([]byte(`{"error":"Lantern could not complete this request."}`))
		}
	}), true
}

func (v vodRoutes) sessionRoutes() []api.Route {
	withheld := v.media.NodeRelative()
	metricsTable := store.Table{Name: "playback_metrics", Columns: []string{"session_id", "profile_id", "title_id", "file_id", "mode", "first_frame_ms", "stalls", "bandwidth", "buffer_seconds", "quality", "dropped_frames", "position", "updated_at"}}
	startTables := []store.Table{
		{Name: "profiles", Columns: []string{"preferences"}},
		{Name: "title_metadata", Columns: []string{"title_id", "details"}},
		metricsTable,
	}
	routes := []api.Route{
		{Group: "vod", Method: http.MethodPost, Path: "playback", NotReady: vodNotReady, Withheld: withheld, Tables: startTables, Handle: v.start},
		{Group: "vod", Method: http.MethodGet, Path: "playback/metrics", NotReady: vodNotReady, Withheld: withheld, Handle: v.recentMetrics},
		{Group: "vod", Method: http.MethodGet, Path: "playback/status", NotReady: vodNotReady, Withheld: withheld, Handle: v.status},
		{Group: "vod", Method: http.MethodGet, Path: "manage/encoder", NotReady: vodNotReady, Withheld: withheld, Handle: v.manageEncoder},
		{Group: "vod", Method: http.MethodPost, Path: "manage/encoder/check", NotReady: vodNotReady, Withheld: withheld, Handle: v.manageEncoder},
		{Group: "vod", Method: http.MethodGet, Path: "media-versions/:title/*", Where: versionListPath, NotReady: vodNotReady, Withheld: withheld, Ready: versionListReady, ReadyReason: "Node creates the media version tables on the first version request", Inspect: v.inspectVersionList, Handle: v.listVersions},
		{Group: "vod", Method: http.MethodPost, Path: "media-versions/:title/:action/*", Where: versionEndpoint("progress"), NotReady: vodNotReady, Withheld: withheld, Ready: versionProgressReady, ReadyReason: "Node creates the media version tables on the first version request", Inspect: v.inspectVersionProgress, Handle: v.saveVersionProgress},
		{Group: "vod", Method: http.MethodPost, Path: "media-versions/:title/:action/*", Where: versionEndpoint("playback"), NotReady: vodNotReady, Withheld: withheld, Tables: startTables, Inspect: v.inspectVersionStart, Handle: v.startVersion},
		{Group: "vod", Method: http.MethodPost, Path: "media-versions/*", Where: func(path string) bool { return strings.HasSuffix(path, "/playback") }, NotReady: vodNotReady, Count: fallbackCount(playbackFamily.countDevice(nil))},
		{Group: "vod", Method: http.MethodPost, Path: "playback/:session/ownership", Always: true, Where: v.sessionPath, Handle: v.confirm},
		{Group: "vod", Method: http.MethodPost, Path: "playback/:session/heartbeat", Always: true, Where: v.sessionPath, Handle: v.heartbeat},
		{Group: "vod", Method: http.MethodPost, Path: "playback/:session/capabilities", Always: true, Where: v.sessionPath, Handle: v.capabilityEvidence},
		{Group: "vod", Method: http.MethodPost, Path: "playback/:session/metrics", Always: true, Where: v.sessionPath, Handle: v.metrics},
		{Group: "vod", Method: http.MethodPost, Path: "playback/:session/stop", Always: true, Where: v.sessionPath, Handle: v.stopSession},
		{Group: "vod", Method: "*", Path: "playback/:session/...resource", Always: true, Where: v.sessionPath, Handle: v.sessionResource},
		{Group: "vod", Method: "*", Path: "playback/:session", Always: true, Where: nativeVODSessionPath, Handle: v.sessionResource},
	}
	if !v.standalone {
		routes = append(routes,
			api.Route{Group: "vod", Method: http.MethodPost, Path: "playback/:session/...resource", Where: nodeVODSessionRoute("capabilities"), Count: capabilitiesFamily.countDevice(nil)},
			api.Route{Group: "vod", Method: http.MethodPost, Path: "playback/:session/...resource", Where: nodeVODSessionRoute("ownership", "heartbeat"), Count: ownershipFamily.countWhen(func(r *api.Request) bool {
				return strings.Trim(r.HTTP.URL.RawQuery, "&") == ""
			})},
		)
	}
	return routes
}

func (v vodRoutes) sessionPath(path string) bool {
	if v.standalone {
		return playbackFallbackPath.MatchString(path)
	}
	return nativeVODSessionPath(path)
}

func versionEndpoint(action string) func(string) bool {
	return func(path string) bool {
		parts := strings.Split(path, "/")
		if !(len(parts) == 3 || len(parts) == 4 && parts[3] == "") || parts[0] != "media-versions" {
			return false
		}
		decoded, err := url.PathUnescape(parts[2])
		return err == nil && decoded == action
	}
}

func (v vodRoutes) confirm(r *api.Request) (api.Response, error) {
	return v.ownershipRequest(r, false)
}

func (v vodRoutes) heartbeat(r *api.Request) (api.Response, error) {
	return v.ownershipRequest(r, true)
}

func (v vodRoutes) ownershipRequest(r *api.Request, heartbeat bool) (api.Response, error) {
	if strings.Trim(r.HTTP.URL.RawQuery, "&") != "" {
		return api.Response{}, api.Fail(400, "Playback ownership requests do not accept query parameters.")
	}
	if err := ownershipFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	if _, err := shaped(r, true, nil); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(*api.Scope) error { return nil }); err != nil {
		return api.Response{}, err
	}
	result, err := v.ownershipResponse(r, heartbeat)
	return api.Response{Status: 200, Body: result, CacheControl: "private, no-store"}, err
}

func parseEvidence(r *api.Request) (vod.Evidence, error) {
	checkLevels := func(value any) (any, bool) {
		list, ok := value.([]any)
		if !ok || len(list) < 1 || len(list) > vod.CapabilityMaxLevels {
			return nil, false
		}
		levels := make([]vod.Observation, 0, len(list))
		for _, item := range list {
			record, ok := item.(*jsjson.Object)
			if !ok || len(record.Keys()) != 3 {
				return nil, false
			}
			id, _ := record.Get("id")
			decode, _ := record.Get("decode")
			rawSmooth, hasSmooth := record.Get("smooth")
			idText, idOK := id.(string)
			decodeText, decodeOK := api.OneOf("supported", "unsupported", "unknown")(decode)
			if !idOK || !vodLevelID.MatchString(idText) || !decodeOK || !hasSmooth {
				return nil, false
			}
			var smooth *bool
			if rawSmooth != nil {
				flag, ok := rawSmooth.(bool)
				if !ok {
					return nil, false
				}
				smooth = &flag
			}
			levels = append(levels, vod.Observation{ID: idText, Decode: decodeText.(string), Smooth: smooth})
		}
		return levels, true
	}
	input, err := shaped(r, true, []api.Field{
		{Name: "contract", Check: api.OneOf(vod.CapabilityContract)},
		{Name: "source", Check: api.OneOf("media-capabilities", "media-source", "avplay-observed", "not-checked")},
		{Name: "reason", Check: api.OneOf("native-hls", "no-api", "avplay-no-query"), Optional: true},
		{Name: "levels", Check: checkLevels},
	})
	if err != nil {
		return vod.Evidence{}, err
	}
	source, _ := input.Get("source")
	levels, _ := input.Get("levels")
	evidence := vod.Evidence{Contract: vod.CapabilityContract, Source: source.(string), Levels: levels.([]vod.Observation)}
	if reason, ok := input.Get("reason"); ok {
		text := reason.(string)
		evidence.Reason = &text
	}
	return evidence, nil
}

func (v vodRoutes) capabilityEvidence(r *api.Request) (api.Response, error) {
	if err := capabilitiesFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	evidence, err := parseEvidence(r)
	if err != nil {
		return api.Response{}, err
	}
	result, err := v.negotiate(r, evidence)
	return api.JSON(result), err
}

var vodOK = struct {
	OK bool `json:"ok"`
}{true}

func (v vodRoutes) stopSession(r *api.Request) (api.Response, error) {
	err := v.withSession(r, func(s *vodSession, releases *[]func()) error {
		*releases = append(*releases, v.retire(s, true))
		return nil
	})
	return api.JSON(vodOK), err
}

func (v vodRoutes) metrics(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, playbackMetricsFields)
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(vodOK), v.recordMetrics(r, input.Object)
}

func (v vodRoutes) recentMetrics(r *api.Request) (api.Response, error) {
	result := []*jsjson.Object{}
	err := r.Read(func(s *api.Scope) error {
		clause, extra, err := s.TitleScopeSQL("t")
		if err != nil {
			return err
		}
		args := append([]any{s.Profile.ID, s.Profile.AgeLimit, s.Profile.AgeLimit}, extra...)
		rows, err := scanRows(s, `SELECT m.session_id id,m.title_id titleId,t.name titleName,m.mode,m.first_frame_ms firstFrameMs,m.stalls,m.bandwidth,m.buffer_seconds buffer,m.quality,m.dropped_frames droppedFrames,m.position,m.updated_at updatedAt FROM playback_metrics m JOIN titles t ON t.id=m.title_id WHERE m.profile_id=? AND m.updated_at>=datetime('now','-30 days') AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND `+clause+` ORDER BY m.updated_at DESC,m.rowid DESC LIMIT 100`, args...)
		if err != nil {
			return err
		}
		for _, row := range rows {
			record := jsjson.NewObject()
			for _, key := range strings.Fields("id titleId titleName mode firstFrameMs stalls bandwidth buffer quality droppedFrames position updatedAt") {
				record.Set(key, row[key].JS())
			}
			result = append(result, record)
		}
		return nil
	})
	return api.JSON(result), err
}

func (v vodRoutes) status(r *api.Request) (api.Response, error) {
	if err := r.Read(func(s *api.Scope) error { _, err := s.RequireAdministrator(); return err }); err != nil {
		return api.Response{}, err
	}
	v.metricsCache.Store(v.cache)
	stats := v.cache.stats()
	maximum := configuredPlaybackCacheBytes(v.playback.CacheMB)
	if maximum == 0 {
		maximum = defaultPlaybackCacheSize
	}
	active, queued := v.runner.Load()
	result := jsjson.NewObject()
	result.Set("bytes", stats.Used)
	result.Set("maximum", maximum)
	result.Set("files", stats.Entries)
	result.Set("active", active)
	result.Set("queued", queued)
	result.Set("hits", stats.Hits)
	result.Set("renders", stats.Renders)
	return api.JSON(result), nil
}

func (v vodRoutes) sessionResource(r *api.Request) (api.Response, error) {
	resource := r.Param("resource")
	method := r.HTTP.Method
	switch {
	case resource == "ownership" || resource == "heartbeat":
		return api.Response{}, api.Fail(405, "This playback ownership method is not supported.")
	case resource == "" || method != http.MethodGet && method != http.MethodHead:
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	return v.resource(r, resource)
}

func vodProcessError(err error) error {
	if errors.Is(err, vod.ErrPlan) || errors.Is(err, vod.ErrTokens) {
		return api.Fail(500, api.MessageInternal)
	}
	return mapped(err)
}
