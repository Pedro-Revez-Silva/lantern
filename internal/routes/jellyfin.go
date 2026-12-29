package routes

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/origin"
	"lantern/internal/store"
)

const jellyfinNotReady = "Jellyfin-compatible playback requires coordinated VOD enablement and review"

const jellyfinBase = "/jellyfin"

var jellyfinTables = []store.Table{
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "jellyfin_compat_devices", Columns: []string{"device_token", "key_id", "kind", "profile_id", "account_id", "client", "device_name", "device_id", "app_version", "created_at", "last_seen_at", "capabilities"}},
	{Name: "jellyfin_compat_aliases", Columns: []string{"alias", "kind", "native_id"}},
	{Name: "jellyfin_compat_quick_connect", Columns: []string{"secret_hash", "code", "client", "device_name", "device_id", "app_version", "created_at", "expires_at", "profile_id", "account_id", "approved_at"}},
	{Name: "jellyfin_compat_display_preferences", Columns: []string{"profile_id", "preference_id", "client", "value", "updated_at"}},
	{Name: "device_accounts", Columns: []string{"device_token", "account_id"}},
	{Name: "account_sessions", Columns: []string{"label"}},
	{Name: "profiles", Columns: []string{"preferences"}},
	{Name: "identity_events", Columns: []string{"id", "account_id", "actor_id", "kind", "subject_id", "detail", "at"}},
}

var jellyfinGUID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var jellyfinUnsupported = regexp.MustCompile(`^(?:(?:livetv|plugins|packages|repositories|scheduledtasks|startup|devices|collections|syncplay|audio|artists|musicgenres|persons|studios|notifications|livestreams|environment|backup|trickplay|lyrics|channels)(?:/|$)|library/(?:refresh|virtualfolders|media/updated|movies|series)|system/(?:configuration|restart|shutdown|logs|activitylog)|items/[^/]+/(?:remotesearch|refresh|download|file|externalidinfos|contenttype|metadataeditor|criticreviews|instantmix)|items/remotesearch|videos/[^/]+/(?:additionalparts|alternatesources|live\.m3u8|main\.m3u8|master\.m3u8|hls)|videos/mergeversions)`)

func jellyfinID(value string) string {
	id := strings.ToLower(strings.NewReplacer("{", "", "}", "", "-", "").Replace(value))
	if jellyfinGUID.MatchString(id) {
		return id
	}
	return ""
}

func jellyfinFlag(value string, fallback bool) (bool, bool) {
	switch value {
	case "":
		return fallback, true
	case "on", "true":
		return true, true
	case "off", "false":
		return false, true
	default:
		return false, false
	}
}

type jellyfinConfig struct {
	id, name, legacy string
	quick            bool
}

type jellyfinState struct {
	mu   sync.Mutex
	keys map[string]jellyfinReveal
}

type jellyfinRoutes struct {
	options     nodeenv.Options
	state       *jellyfinState
	vod         *vodRoutes
	sourceLogin jellyfinSourceLogin
}

func jellyfinRoute(env nodeenv.Options) api.Route {
	return jellyfinRouteWithVOD(env, nil, newJellyfinSourceLogin(env))
}

func jellyfinRouteWithVOD(env nodeenv.Options, vod *vodRoutes, sourceLogin jellyfinSourceLogin) api.Route {
	h := jellyfinRoutes{options: env, vod: vod, sourceLogin: sourceLogin, state: &jellyfinState{keys: map[string]jellyfinReveal{}}}
	tables := jellyfinTables
	if jellyfinID(env.Compat.LegacyServerID) != "" {
		tables = append(slices.Clone(tables), store.Table{Name: "external_identities", Columns: []string{
			"source", "server_id", "kind", "external_id", "native_id", "created_at",
		}})
	}
	return api.Route{
		Group: "jellyfin", NotReady: jellyfinNotReady,
		StartupOnly: true,
		Tables:      tables,
		Ready:       h.ready,
		ReadyReason: serverIDPending,
		MatchPath:   jellyfinMatchPath,
		ClaimOpen:   h.claim,
	}
}

func jellyfinMatchPath(r *http.Request) bool {
	path := nodepath.Pathname(jellyfinRequestURL(r))
	return nodepath.Decodable(path) && jellyfinMounted(path)
}

func (h jellyfinRoutes) ready(ctx context.Context, q store.Querier) (bool, error) {
	c := h.options.Compat
	enabled, valid := jellyfinFlag(c.Enabled, false)
	if !valid || !enabled || c.ServerID != "" {
		return true, nil
	}
	var value any
	err := q.QueryRow(ctx, "SELECT value FROM settings WHERE key='jellyfin-compat:server-id'").Scan(&value)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (h jellyfinRoutes) config(s *api.Session) (jellyfinConfig, error) {
	c := h.options.Compat
	enabled, valid := jellyfinFlag(c.Enabled, false)
	if !c.Defined || valid && !enabled {
		return jellyfinConfig{}, api.ErrUnproven
	}
	quick, validQuick := jellyfinFlag(c.QuickConnect, true)
	id, legacy := jellyfinID(c.ServerID), jellyfinID(c.LegacyServerID)
	if !valid || !validQuick || c.ServerID != "" && id == "" || c.LegacyServerID != "" && legacy == "" {
		return jellyfinConfig{}, api.Fail(503, "The Jellyfin-compatible API is misconfigured.")
	}
	if id == "" {
		if err := s.QueryRow("SELECT value FROM settings WHERE key='jellyfin-compat:server-id'").Scan(&id); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return jellyfinConfig{}, api.Busy()
			}
			return jellyfinConfig{}, err
		}
	}
	name := jellyfinClip(jsstring.Trim(c.ServerName), 64)
	if name == "" {
		name = "Lantern"
	}
	return jellyfinConfig{id: id, name: name, legacy: legacy, quick: quick}, nil
}

func jellyfinClip(text string, length int) string {
	units := jsstring.Units(text)
	return jsstring.FromUnits(units[:min(length, len(units))])
}

var jellyfinRootMounts = map[string]bool{
	"auth": true, "branding": true, "displaypreferences": true, "genres": true,
	"items": true, "localization": true, "mediasegments": true, "playlists": true,
	"quickconnect": true, "search": true, "sessions": true, "shows": true, "system": true,
	"userfavoriteitems": true, "useritems": true, "userplayeditems": true, "users": true,
	"videos": true,
}

func jellyfinMounted(path string) bool {
	if strings.HasPrefix(path, "//") {
		return false
	}
	first, rest, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/")
	segment, err := url.PathUnescape(first)
	if err != nil {
		return false
	}
	switch jsunicode.ToLower(segment) {
	case "jellyfin":
		return strings.EqualFold(first, "jellyfin")
	case "library":
		return nodepath.JellyfinLibraryMounted(path)
	case "userviews":
		remainder := strings.Trim(rest, "/")
		return remainder == "" || strings.EqualFold(remainder, "groupingoptions")
	case "playback":
		next, err := url.PathUnescape(strings.TrimRight(rest, "/"))
		return err == nil && strings.EqualFold(next, "BitrateTest")
	default:
		return jellyfinRootMounts[jsunicode.ToLower(segment)]
	}
}

func jellyfinRequestURL(r *http.Request) *http.Request {
	target, _, fragment := strings.Cut(r.RequestURI, "#")
	if !strings.HasPrefix(target, "/") {
		if scheme, absolute, ok := strings.Cut(target, "://"); ok && (strings.EqualFold(scheme, "http") || strings.EqualFold(scheme, "https")) {
			if boundary := strings.IndexAny(absolute, "/\\?"); boundary >= 0 {
				target = absolute[boundary:]
			}
		}
	}
	path, query, hasQuery := strings.Cut(target, "?")
	normalizedPath := strings.ReplaceAll(path, "\\", "/")
	if strings.HasPrefix(normalizedPath, "/") && (fragment || normalizedPath != path) {
		target = normalizedPath
		if hasQuery {
			target += "?" + query
		}
		normalized, err := url.ParseRequestURI(target)
		if err == nil {
			request := *r
			request.URL = normalized
			return &request
		}
	}
	return r
}

func jellyfinPath(path string) (string, []string, string, error) {
	base := ""
	first, _, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/")
	if strings.EqualFold(first, "jellyfin") {
		base = jellyfinBase
		path = path[len(base):]
	} else if first == "Library" {
		base = jellyfinBase
	}
	var parts []string
	for _, segment := range strings.Split(path, "/") {
		if segment == "" {
			continue
		}
		decoded, err := url.PathUnescape(segment)
		if err != nil || strings.Contains(decoded, "/") || decoded == "." || decoded == ".." {
			return base, nil, "", api.Fail(400, "Invalid URL.")
		}
		parts = append(parts, decoded)
	}
	return base, parts, jsunicode.ToLower(strings.Join(parts, "/")), nil
}

type jellyfinResponse struct {
	status int
	stream func(http.ResponseWriter, int)
	body   any
	raw    []byte
	header http.Header
}

func jellyfinJSON(body any) jellyfinResponse {
	return jellyfinResponse{status: 200, body: body, header: http.Header{
		"Content-Type":           {"application/json; charset=utf-8"},
		"Cache-Control":          {"private, no-store"},
		"X-Content-Type-Options": {"nosniff"},
	}}
}

func jellyfinEmpty() jellyfinResponse {
	return jellyfinResponse{status: 204, header: http.Header{"Cache-Control": {"no-store"}}}
}

func jellyfinProblem(err error) jellyfinResponse {
	var known *api.Error
	if !errors.As(err, &known) {
		known = &api.Error{Status: 500, Message: api.MessageInternal}
	}
	response := jellyfinResponse{status: known.Status, body: struct {
		Type   string `json:"type"`
		Title  string `json:"title"`
		Status int    `json:"status"`
	}{"about:blank", known.Message, known.Status}, header: http.Header{
		"Content-Type":           {"application/problem+json; charset=utf-8"},
		"Cache-Control":          {"no-store"},
		"X-Content-Type-Options": {"nosniff"},
	}}
	if known.RetryAfter > 0 {
		response.header.Set("Retry-After", strconv.Itoa(known.RetryAfter))
	}
	return response
}

func (response *jellyfinResponse) encode() error {
	if response.body == nil {
		return nil
	}
	raw, err := jsjson.Marshal(jellyfinWireValue(response.body))
	if err != nil {
		return err
	}
	response.raw, response.body = raw, nil
	return nil
}

func (response jellyfinResponse) serve(w http.ResponseWriter, r *http.Request) {
	raw := response.raw
	if response.body != nil && r.Method != http.MethodHead {
		var err error
		raw, err = jsjson.Marshal(jellyfinWireValue(response.body))
		if err != nil {
			jellyfinProblem(err).serve(w, r)
			return
		}
	}
	header := w.Header()
	for key, values := range response.header {
		header[key] = values
	}
	header.Set("Access-Control-Allow-Origin", "*")
	header.Set("Access-Control-Allow-Methods", "GET,HEAD,POST,DELETE,OPTIONS")
	header.Set("Access-Control-Allow-Headers", "Authorization,X-Emby-Authorization,X-Emby-Token,X-MediaBrowser-Token,Content-Type,Range,Accept,Cache-Control,If-None-Match,If-Modified-Since")
	header.Set("Access-Control-Expose-Headers", "Content-Range,Accept-Ranges,Content-Length")
	header.Set("Access-Control-Max-Age", "600")
	if response.stream != nil {
		response.stream(w, response.status)
		return
	}
	if r.Method != http.MethodHead && raw != nil {
		header.Set("Content-Length", strconv.Itoa(len(raw)))
	}
	w.WriteHeader(response.status)
	if r.Method != http.MethodHead && len(raw) != 0 {
		_, _ = w.Write(raw)
	}
}

func jellyfinWireValue(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		keys := make([]string, 0, len(typed))
		for key := range typed {
			keys = append(keys, key)
		}
		slices.Sort(keys)
		object := jsjson.NewObject()
		for _, key := range keys {
			object.Set(key, jellyfinWireValue(typed[key]))
		}
		return object
	case map[string]string:
		fields := make(map[string]any, len(typed))
		for key, item := range typed {
			fields[key] = item
		}
		return jellyfinWireValue(fields)
	case []any:
		values := make([]any, len(typed))
		for i, item := range typed {
			values[i] = jellyfinWireValue(item)
		}
		return values
	default:
		return value
	}
}

type jellyfinCall struct {
	request       *api.Request
	config        jellyfinConfig
	query         jellyfinQuery
	method        string
	base          string
	parts         []string
	path          string
	aliases       *jellyfinAliases
	deviceKey     string
	signingKey    string
	mediaOptions  media.Options
	vod           *vodRoutes
	episodeFacts  map[jellyfinEpisodeSeason]map[string]jellyfinEpisodeFact
	visibleTarget bool
}

func (h jellyfinRoutes) claim(r *api.Request) (http.Handler, bool) {
	result := func(answer jellyfinResponse, err error) (http.Handler, bool) {
		if r.Standalone() && errors.Is(err, api.ErrUnproven) {
			err = api.UnprovenData()
		}
		return jellyfinClaimResult(answer, err)
	}
	parsed := *r
	parsed.HTTP = jellyfinRequestURL(r.HTTP)
	call := jellyfinCall{request: r, method: r.HTTP.Method, query: newJellyfinQuery(parsed.SearchPairs()), mediaOptions: h.options.Media, vod: h.vod}
	switch call.method {
	case http.MethodHead:
		call.method = http.MethodGet
	case http.MethodGet, http.MethodPost, http.MethodDelete, http.MethodOptions:
	default:
		return nil, false
	}
	var err error
	call.base, call.parts, call.path, err = jellyfinPath(nodepath.Pathname(parsed.HTTP))
	pathErr := err
	if err := r.ReadOpen(func(s *api.Session) error {
		call.config, err = h.config(s)
		return err
	}); err != nil {
		return result(jellyfinResponse{}, err)
	}
	if call.method == http.MethodOptions {
		return jellyfinClaimResult(jellyfinEmpty(), nil)
	}
	if pathErr != nil {
		return jellyfinClaimResult(jellyfinResponse{}, pathErr)
	}
	if answer, found := call.public(); found {
		return jellyfinClaimResult(answer, nil)
	}
	if call.method == http.MethodPost && call.path == "users/authenticatebyname" {
		if h.options.JellyfinURL != "" && !r.Standalone() {
			return nil, false
		}
		answer, err := h.login(&call)
		return result(answer, err)
	}
	if call.quickConnectRoute() {
		answer, err := h.quickConnect(&call)
		return jellyfinClaimResult(answer, err)
	}
	logout := call.method == http.MethodPost && call.path == "sessions/logout"
	if logout && h.vod != nil && h.vod.runner == nil {
		if !r.Standalone() {
			return nil, false
		}
		return result(jellyfinResponse{}, api.Fail(503, "Jellyfin session logout is unavailable because the native playback service did not start."))
	}
	if call.keyRoute() || logout {
		answer, err := h.accountAction(&call)
		return result(answer, err)
	}
	if call.method == http.MethodGet {
		if match := jellyfinImagePath.FindStringSubmatch(call.path); match != nil {
			answer, err := call.image(match)
			return result(answer, err)
		}
	}
	if call.playbackRoute() {
		if h.vod == nil || h.vod.runner == nil {
			if r.Standalone() {
				return result(jellyfinResponse{}, api.Fail(503, "Jellyfin playback is unavailable because the native playback service did not start."))
			}
			return nil, false
		}
		answer, err := h.playback(&call)
		return result(answer, err)
	}
	if jellyfinUnsupported.MatchString(call.path) {
		return jellyfinClaimResult(jellyfinResponse{}, api.Fail(501, "Lantern’s Jellyfin-compatible API does not provide this feature."))
	}
	if call.method == http.MethodPost && call.hasDeviceWrite() {
		answer, err := call.writeDevice()
		return result(answer, err)
	}
	if match := jellyfinPlayedPath.FindStringSubmatch(call.path); match != nil && (call.method == http.MethodPost || call.method == http.MethodDelete) {
		answer, err := h.writePlayed(&call, match[1])
		return result(answer, err)
	}
	if itemID := call.favoriteMutation(); itemID != "" {
		answer, err := h.writeFavorite(&call, itemID)
		return result(answer, err)
	}
	answer, err := h.authenticated(&call)
	return result(answer, err)
}

func jellyfinClaimResult(answer jellyfinResponse, err error) (http.Handler, bool) {
	if errors.Is(err, api.ErrUnproven) {
		return nil, false
	}
	if err != nil {
		answer = jellyfinProblem(err)
	}
	return http.HandlerFunc(answer.serve), true
}

func (c *jellyfinCall) public() (jellyfinResponse, bool) {
	if c.path == "system/ping" && (c.method == http.MethodGet || c.method == http.MethodPost) {
		return jellyfinJSON(c.config.name), true
	}
	if c.method != http.MethodGet {
		return jellyfinResponse{}, false
	}
	switch c.path {
	case "system/info/public":
		return jellyfinJSON(c.publicInfo()), true
	case "branding/configuration":
		return jellyfinJSON(map[string]any{"LoginDisclaimer": nil, "CustomCss": "", "SplashscreenEnabled": false}), true
	case "branding/css", "branding/css.css":
		return jellyfinResponse{status: 200, raw: []byte{}, header: http.Header{"Content-Type": {"text/css"}}}, true
	case "users/public":
		return jellyfinJSON([]any{}), true
	case "quickconnect/enabled":
		return jellyfinJSON(c.config.quick), true
	default:
		return jellyfinResponse{}, false
	}
}

func (c *jellyfinCall) address() origin.Origin {
	address := c.request.ExternalOrigin()
	if address.IsZero() {
		address, _ = origin.Canonical("http", c.request.HTTP.Host)
	}
	return address
}

func (c *jellyfinCall) publicInfo() map[string]any {
	return map[string]any{
		"LocalAddress": c.address().String() + c.base, "ServerName": c.config.name,
		"Version": "10.11.11", "ProductName": "Jellyfin Server", "OperatingSystem": "",
		"Id": c.config.id, "StartupWizardCompleted": true,
	}
}

func (c *jellyfinCall) systemInfo() map[string]any {
	data := c.publicInfo()
	address := c.address()
	port := 80
	if address.Secure() {
		port = 443
	}
	if u, err := url.Parse(address.String()); err == nil && u.Port() != "" {
		port, _ = strconv.Atoi(u.Port())
	}
	arch := "X64"
	if runtime.GOARCH == "arm64" {
		arch = "Arm64"
	}
	data["OperatingSystemDisplayName"] = ""
	data["PackageName"] = "lantern"
	data["HasPendingRestart"] = false
	data["IsShuttingDown"] = false
	data["SupportsLibraryMonitor"] = false
	data["WebSocketPortNumber"] = port
	data["CompletedInstallations"] = []any{}
	data["CanSelfRestart"] = false
	data["CanLaunchWebBrowser"] = false
	data["CastReceiverApplications"] = []any{}
	data["HasUpdateAvailable"] = false
	data["EncoderLocation"] = "System"
	data["SystemArchitecture"] = arch
	return data
}
