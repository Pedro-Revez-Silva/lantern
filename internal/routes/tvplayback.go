package routes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
)

const (
	TVPlaybackGroup   = "tv-playback"
	tvPlaybackReview  = "native live playback review pending"
	liveExpired       = "This live session has expired. Reload the channel."
	liveWrongViewer   = "This live session belongs to another viewer."
	liveWrongSource   = "This live session belongs to another viewer or source."
	liveChannelGone   = "This channel is unavailable for this profile."
	liveSourceChange  = "The channel source changed. Reload the channel."
	liveProfileChange = "The active profile changed. Reload the channel."
)

func ValidateTVPlayback(env nodeenv.Options, selected bool) error {
	owner := env.TV.TunerOwner
	if owner != "" && owner != "node" && owner != "lanternd" {
		return fmt.Errorf("%s must be node or lanternd", livetv.OwnerSetting)
	}
	if !selected {
		return nil
	}
	if owner != "lanternd" {
		return fmt.Errorf("%s requires %s=lanternd", TVPlaybackGroup, livetv.OwnerSetting)
	}
	if env.RecordingsConfigured {
		return errors.New("native live playback requires DVR capture to move with the tuner owner")
	}
	if tvTimeshiftMinutes(env.TV.TimeshiftMinutes) > 0 {
		return errors.New("native live playback requires LANTERN_IPTV_TIMESHIFT_MINUTES=0 until the pause buffer is ported")
	}
	if jsstring.Trim(env.TV.Catchup) == "reviewed" {
		return errors.New("native live playback requires LANTERN_IPTV_CATCHUP=off until catch-up is ported")
	}
	if jsstring.Trim(env.TV.ProgramSelections) != "" {
		return errors.New("native live playback requires an empty LANTERN_IPTV_PROGRAM_SELECTIONS until the selected-programme transport is ported")
	}
	return nil
}

type liveRoutes struct {
	env      recordingEnv
	owner    *livetv.OwnerLock
	provider *livetv.Provider
	policy   livetv.TunerPolicy
	groupErr error
	catalog  *livetv.Catalog
	tokens   *livetv.Tokens
	pool     *livetv.Pool
	viewers  *liveRegistry
}

func newTVPlaybackRoutes(env nodeenv.Options, owner *livetv.OwnerLock) []api.Route {
	tv := env.TV
	provider := livetv.NewProvider(strings.Join(tv.AllowedOrigins, ","), tv.Playlist, tv.Guide)
	policy, policyErr := livetv.ParseTuners(tv.Tuners, tv.TunerGroups)
	live := &liveRoutes{
		env: newRecordingEnv(env), owner: owner, provider: provider, policy: policy, groupErr: policyErr,
		catalog: livetv.NewCatalog(provider, tv.Playlist, func(key string) string { return "tv-" + digestText(key)[:24] }),
		tokens:  livetv.NewTokens(), pool: livetv.NewPool(), viewers: newLiveRegistry(),
	}
	withheld := ""
	if err := ValidateTVPlayback(env, true); err != nil {
		withheld = err.Error()
	}
	start := func(kernel *api.Kernel) string {
		live.viewers.start(kernel, live.check)
		kernel.OnClose(live.provider.Close)
		return ""
	}
	routes := []api.Route{
		{Method: http.MethodPost, Path: "tv/playback/:channel/*", Handle: live.open},
		{Method: http.MethodGet, Path: "tv/stream/:channel/*", MatchPath: implicitLiveStream, Inspect: live.inspectStream, Handle: live.stream},
		{Method: http.MethodHead, Path: "tv/stream/:channel/*", MatchPath: implicitLiveStream, Inspect: live.inspectStream, Handle: live.stream},
	}
	for i := range routes {
		routes[i].Group, routes[i].NotReady, routes[i].Withheld, routes[i].Start = TVPlaybackGroup, tvPlaybackReview, withheld, start
		routes[i].Tables = tvGuideTables
	}
	return append(routes,
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/session/:session/*", Where: nativeLiveLeasePath, Always: true, Handle: live.touch},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/timeshift/:session/*", Where: nativeLiveLeasePath, Always: true, Handle: live.timeshift},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/stream/:channel/*", MatchPath: nativeLiveStream, Always: true, Handle: live.stream},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/catchup/:kind/:session/*", Where: nativeLiveLeasePath, Always: true, Handle: expiredNativeCatchup},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/stream/*", MatchPath: nativeLiveStream, Always: true, Handle: unknownLiveEndpoint},
	)
}

func implicitLiveStream(request *http.Request) bool {
	r := api.Request{HTTP: request}
	id, _ := r.SearchParam("session")
	token, _ := r.SearchParam("resource")
	return id == "" && token == "" && !nativeLiveStream(request)
}

func nativeLiveStream(request *http.Request) bool {
	r := api.Request{HTTP: request}
	for _, token := range r.SearchValues("session") {
		if nativeVODSessionID(token) {
			return true
		}
	}
	return false
}

func nativeLiveLeasePath(path string) bool {
	parts := strings.SplitN(path, "/", 6)
	if len(parts) < 3 || parts[0] != "tv" {
		return false
	}
	switch parts[1] {
	case "session", "timeshift":
		return nativeVODSessionID(parts[2])
	case "catchup":
		return len(parts) >= 4 && (parts[2] == "session" || parts[2] == "stream") && nativeVODSessionID(parts[3])
	}
	return false
}

func nativeLiveCapability(path string, request *http.Request) bool {
	return nativeLiveLeasePath(path) || strings.HasPrefix(path, "tv/stream/") && nativeLiveStream(request)
}

var liveOK = struct {
	OK bool `json:"ok"`
}{true}

func unknownLiveEndpoint(_ *api.Request) (api.Response, error) {
	return api.Response{}, api.Fail(404, "Unknown endpoint.")
}

func expiredNativeCatchup(r *api.Request) (api.Response, error) {
	if r.Param("kind") == "session" && r.HTTP.Method == http.MethodDelete {
		return api.JSON(liveOK), nil
	}
	return api.Response{}, api.Fail(410, "This catch-up session has expired. Reopen the programme.")
}

func (l *liveRoutes) inspectStream(r *api.Request) (bool, error) {
	id := r.Param("channel")
	return l.env.tv.Playlist == "" && (id == "demo-family" || id == "demo-cinema"), nil
}

type liveSource struct {
	channel  string
	address  string
	key      string
	group    livetv.TunerGroup
	revision string
}

func (l *liveRoutes) checkScope(s *api.Scope, channel string) (bool, error) {
	model := tvGuideModel{
		tvGuideSnapshot: tvGuideSnapshot{Demo: s.DemoFlag() != 0, Configured: l.env.tv.Playlist != ""},
		queries:         l.env, scope: s,
	}
	row, err := firstRow(s, "SELECT * FROM tv_channels WHERE id=? AND present=1", channel)
	if err != nil {
		return false, err
	}
	age, visible, err := model.visible(row)
	if err != nil {
		return false, err
	}
	if !visible {
		return false, api.Fail(404, liveChannelGone)
	}
	guide, err := model.queries.tvGuideState(s, row, "")
	if err != nil {
		return false, err
	}
	model.nowText, err = jsdate.ISOString(float64(s.Now()))
	if err != nil {
		return false, err
	}
	guideID, _ := guide.id.(string)
	allowed, _, err := model.playback(guideID, guide.status, age)
	if err != nil {
		return false, err
	}
	if !allowed {
		return false, api.Fail(403, "The current programme is unavailable for this profile.")
	}
	return row["sample"].Truthy(), nil
}

func (l *liveRoutes) source(r *api.Request, channel string) (liveSource, error) {
	if err := l.checkOwner(); err != nil {
		return liveSource{}, err
	}
	var sample bool
	var revision string
	err := r.Read(func(s *api.Scope) error {
		var err error
		sample, err = l.checkScope(s, channel)
		if err == nil && !sample {
			revision, err = liveCatalogRevision(s)
		}
		return err
	})
	if err != nil {
		return liveSource{}, liveReadError(err)
	}
	if sample {
		return liveSource{}, api.Fail(409, "Demo channels do not use provider tuners.")
	}
	if l.groupErr != nil {
		return liveSource{}, l.groupErr
	}
	l.catalog.Refresh(r.Context(), r.Kernel().Context(), revision)
	address := l.catalog.Lookup(channel, revision)
	if livetv.RawTS.MatchString(address) {
		return liveSource{}, api.Fail(503, "Native MPEG-TS playback is unavailable in the Go tuner owner.")
	}
	return liveSource{
		channel: channel, address: address, key: digestText(address), group: l.policy.Group(address), revision: revision,
	}, nil
}

func liveReadError(err error) error {
	var refusal *api.Error
	if errors.As(err, &refusal) && refusal.Status == 409 && refusal.Message == api.MessageProfileSwitched {
		return api.Fail(409, liveProfileChange)
	}
	if errors.Is(err, api.ErrUnproven) {
		return api.Fail(503, "This channel's stored settings could not be verified.")
	}
	return err
}

func (l *liveRoutes) check(ctx context.Context, session *liveSession) error {
	if err := l.checkOwner(); err != nil {
		return err
	}
	request := session.request
	request.HTTP = (&http.Request{}).WithContext(ctx)
	err := request.ReadLive(func(s *api.Scope) error {
		if s.Profile.ID != session.profile {
			return api.Fail(409, liveProfileChange)
		}
		_, err := l.checkScope(s, session.source.channel)
		if err != nil {
			return err
		}
		revision, err := liveCatalogRevision(s)
		if err == nil && revision != session.source.revision {
			return api.Fail(409, liveSourceChange)
		}
		return err
	})
	return liveReadError(err)
}

func liveCatalogRevision(s *api.Scope) (string, error) {
	row, err := firstRow(s, "SELECT value FROM settings WHERE key='tv_playback_catalog_revision'")
	revision, _ := row["value"].JS().(string)
	return revision, err
}

func (l *liveRoutes) checkOwner() error {
	if l.owner == nil || l.owner.Check() != nil {
		return api.Fail(503, "Live TV tuner ownership could not be verified.")
	}
	return nil
}

type liveLeaseDTO struct {
	ID        string       `json:"id"`
	ChannelID string       `json:"channelId"`
	StreamURL string       `json:"streamUrl"`
	Lease     int          `json:"leaseSeconds"`
	Timeshift liveShiftDTO `json:"timeshift"`
}

type liveShiftDTO struct {
	Available bool   `json:"available"`
	Reason    string `json:"reason"`
	Message   string `json:"message"`
	Maximum   int    `json:"maximumSeconds"`
	Window    any    `json:"window"`
	View      any    `json:"view"`
}

var tvShiftOff = liveShiftDTO{Reason: "off", Message: "Pause and rewind are not turned on for this server."}
var tvShiftInvalid = liveShiftDTO{Reason: "invalid", Message: "Pause and rewind are unavailable because of a server setting. Ask the server owner to check it."}

func tvTimeshiftMinutes(raw string) int {
	raw = jsstring.Trim(raw)
	if raw == "" {
		return 0
	}
	value, err := strconv.Atoi(raw)
	if err != nil || strconv.Itoa(value) != raw || value < 0 || value > 30 {
		return -1
	}
	return value
}

func (l *liveRoutes) shiftStatus(session *liveSession) liveShiftDTO {
	if !session.implicit && tvTimeshiftMinutes(l.env.tv.TimeshiftMinutes) == -1 {
		return tvShiftInvalid
	}
	return tvShiftOff
}

func (s *liveSession) streamURL() string {
	return "/api/tv/stream/" + url.PathEscape(s.source.channel) + "?profile=" + url.QueryEscape(s.profile) + "&session=" + s.id
}

func (l *liveRoutes) leaseResponse(session *liveSession) api.Response {
	return api.JSON(liveLeaseDTO{
		ID: session.id, ChannelID: session.source.channel, StreamURL: session.streamURL(), Lease: 45, Timeshift: l.shiftStatus(session),
	})
}

func (l *liveRoutes) open(r *api.Request) (api.Response, error) {
	source, err := l.source(r, r.Param("channel"))
	if err != nil {
		return api.Response{}, err
	}
	session, err := l.viewers.claim(r, source, l.policy.Limit, false)
	if err != nil {
		return api.Response{}, err
	}
	if err := l.authorize(r.Context(), session, false); err != nil {
		l.viewers.release(session)
		return api.Response{}, err
	}
	return l.leaseResponse(session), nil
}

func (l *liveRoutes) touch(r *api.Request) (api.Response, error) {
	if r.HTTP.Method == http.MethodDelete {
		return l.remove(r, true)
	}
	if r.HTTP.Method != http.MethodPost {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	session, err := l.own(r, r.Param("session"), false)
	if err != nil {
		return api.Response{}, err
	}
	return l.leaseResponse(session), nil
}

func (l *liveRoutes) remove(r *api.Request, stop bool) (api.Response, error) {
	session, err := l.viewers.find(r, r.Param("session"), "")
	if err != nil && session != nil {
		return api.Response{}, err
	}
	if stop && session != nil {
		l.viewers.release(session)
	}
	return api.JSON(liveOK), nil
}

func (l *liveRoutes) own(r *api.Request, id string, explicit bool) (*liveSession, error) {
	session, err := l.viewers.find(r, id, "")
	if err != nil {
		return nil, err
	}
	if explicit && session.implicit {
		return nil, api.Fail(409, "Pause and rewind need a current Lantern app. Reload the channel.")
	}
	return session, l.authorize(r.Context(), session, true)
}

func (l *liveRoutes) timeshift(r *api.Request) (api.Response, error) {
	switch r.HTTP.Method {
	case http.MethodDelete:
		return l.remove(r, false)
	case http.MethodPost:
		if err := validateLiveSeek(r); err != nil {
			return api.Response{}, err
		}
	case http.MethodGet:
	default:
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	session, err := l.own(r, r.Param("session"), true)
	if err != nil {
		return api.Response{}, err
	}
	status := l.shiftStatus(session)
	if r.HTTP.Method == http.MethodPost {
		return api.Response{}, api.Fail(409, status.Message)
	}
	return api.JSON(status), nil
}

func validateLiveSeek(r *api.Request) error {
	trueValue := func(value any) (any, bool) { return value, value == true }
	args, err := shaped(r, true, []api.Field{
		{Name: "at", Check: finiteBetween(0, 10_000_000), Optional: true},
		{Name: "behind", Check: finiteBetween(0, 3600), Optional: true},
		{Name: "oldest", Check: trueValue, Optional: true},
	})
	if err == nil && len(args.Keys()) != 1 {
		return api.Fail(400, "Choose exactly one of at, behind or oldest.")
	}
	return err
}

func liveUnavailablePath(r *http.Request) bool {
	path, isAPI := nodepath.APIPath(nodepath.Pathname(r))
	return isAPI && nativeLiveCapability(path, r)
}
