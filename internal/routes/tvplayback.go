package routes

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/mediaproc"
	"lantern/internal/nodepath"
	"lantern/internal/tvsource"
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

type liveRoutes struct {
	env             recordingEnv
	owner           *livetv.OwnerLock
	catalog         *tvRefresh
	provider        *livetv.Provider
	tokens          *livetv.Tokens
	viewers         *liveRegistry
	archiveCache    *liveArchiveCache
	archiveRunner   *mediaproc.Runner
	liveCacheOnce   sync.Once
	transportRunner *mediaproc.Runner
	catchupKey      [32]byte
	catchupCipher   cipher.AEAD
	standalone      bool
}

func (g *tvRefresh) newPlayback(owner *livetv.OwnerLock) *liveRoutes {
	live := &liveRoutes{
		env: g.keys, owner: owner, catalog: g, provider: livetv.NewProvider(g.source),
		tokens: livetv.NewTokens(), viewers: g.tuners,
	}
	_, _ = rand.Read(live.catchupKey[:])
	resourceKey := sha256.Sum256(append([]byte("lanternd catch-up resources"), live.catchupKey[:]...))
	block, _ := aes.NewCipher(resourceKey[:])
	live.catchupCipher, _ = cipher.NewGCMWithRandomNonce(block)
	return live
}

func (live *liveRoutes) routes() []api.Route {
	withheld := ""
	if live.env.tv.TunerOwner != "lanternd" {
		withheld = "LANTERN_TV_TUNER_OWNER must be lanternd"
	}
	start := func(kernel *api.Kernel) string {
		live.start(kernel)
		return ""
	}
	catchupSchema := tvGuideTables
	if jsstring.Trim(live.env.tv.Catchup) == "reviewed" {
		catchupSchema = catchupTables
	}
	routes := []api.Route{
		{Method: http.MethodPost, Path: "tv/playback/:channel/*", Handle: live.open, Tables: tvGuideTables},
		{Method: "*", Path: "manage/tv-catchup", Handle: live.manageCatchup, Tables: catchupManagementTables},
		{Method: "*", Path: "manage/tv-catchup/...catchupAdminPath", Handle: live.manageCatchup, Tables: catchupManagementTables},
		{Method: http.MethodPost, Path: "tv/catchup/playback", Handle: live.openCatchup, Tables: catchupSchema},
		{Method: http.MethodGet, Path: "tv/catchup/:channel", Handle: live.listCatchup, Tables: catchupSchema},
		{Method: http.MethodGet, Path: "tv/stream/:channel/*", MatchPath: implicitLiveStream, Inspect: live.inspectStream, Handle: live.stream},
		{Method: http.MethodHead, Path: "tv/stream/:channel/*", MatchPath: implicitLiveStream, Inspect: live.inspectStream, Handle: live.stream},
	}
	for i := range routes {
		routes[i].Group, routes[i].NotReady, routes[i].Withheld, routes[i].Start = TVPlaybackGroup, tvPlaybackReview, withheld, start
		if routes[i].Tables == nil {
			routes[i].Tables = tvGuideTables
		}
	}
	return append(routes,
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/session/:session/*", Where: live.leasePath, Always: true, Handle: live.touch},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/timeshift/:session/*", Where: live.leasePath, Always: true, Handle: live.timeshift},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/stream/:channel/*", MatchPath: live.streamLeasePath, Always: true, Handle: live.stream},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/catchup/:kind/:session/*", Where: live.leasePath, Always: true, Handle: live.catchupLeaseRoute},
		api.Route{Group: TVPlaybackGroup, Method: "*", Path: "tv/stream/*", MatchPath: nativeLiveStream, Always: true, Handle: unknownLiveEndpoint},
	)
}

func (l *liveRoutes) streamLeasePath(r *http.Request) bool {
	return nativeLiveStream(r) || l.standalone && !implicitLiveStream(r)
}

func (l *liveRoutes) leasePath(path string) bool {
	if !l.standalone {
		return nativeLiveLeasePath(path)
	}
	parts := strings.SplitN(path, "/", 5)
	if len(parts) < 3 || parts[0] != "tv" {
		return false
	}
	switch parts[1] {
	case "session", "timeshift":
		return true
	case "catchup":
		return len(parts) == 4 && (parts[2] == "session" || parts[2] == "stream") && vodSessionPath.MatchString("playback/"+parts[3])
	default:
		return false
	}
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

func (l *liveRoutes) inspectStream(r *api.Request) (bool, error) {
	id := r.Param("channel")
	return r.HandBack(l.env.tv.Playlist == "" && (id == "demo-family" || id == "demo-cinema"),
		api.Fail(501, "Demo-channel streaming requires Lantern with Node."))
}

type liveSource struct {
	channel         string
	address         string
	key             string
	policyKey       string
	group           tvsource.TunerGroup
	catchupRevision string
	programme       int
}

func (l *liveRoutes) checkScope(s *api.Scope, channel string) (bool, error) {
	binding := ""
	invalid := false
	if l.catalog != nil {
		binding, invalid = l.catalog.selection.binding(channel), l.catalog.selection.problem != ""
	}
	model := tvGuideModel{
		tvGuideSnapshot: tvGuideSnapshot{Demo: s.DemoFlag() != 0, Configured: l.env.tv.Playlist != "",
			InvalidSelection: invalid, Bindings: map[string]string{channel: binding}},
		queries: l.env, scope: s,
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
	guide, err := model.queries.tvGuideState(s, row, binding)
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
	if l.catalog.publishesGuide {
		if err := l.catalog.refresh(r.Context(), false, r.Write); err != nil {
			return liveSource{}, liveReadError(err)
		}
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
	if l.viewers.policyErr != nil {
		return liveSource{}, api.Fail(503, tvInvalidGroups)
	}
	if l.catalog.selection.problem != "" {
		return liveSource{}, api.Fail(503, tvInvalidProgrammeSelection)
	}
	item := l.catalog.playbackChannel(r.Context(), channel, revision)
	if item.URL == nil {
		return liveSource{}, api.Fail(503, "Refresh the IPTV source before playing this channel.")
	}
	source := l.providerSource(item)
	if entry, selected := l.catalog.selection.entries[channel]; selected {
		if err := r.Read(func(s *api.Scope) error { return verifyTVProgramme(s, channel, source.address, entry) }); err != nil {
			return liveSource{}, liveReadError(err)
		}
	}
	if livetv.RawTS.MatchString(source.address) {
		if _, err := liveTransportMode(l.env); err != nil {
			return liveSource{}, err
		}
	}
	return source, nil
}

func (l *liveRoutes) providerSource(item tvLoadedChannel) liveSource {
	address := item.URL.String()
	group := l.viewers.policy.Group(item.URL)
	return liveSource{
		channel: item.id, address: address, key: digestText(address + l.catalog.selection.binding(item.id)),
		policyKey: digestText(l.catalog.signature + ":" + address + l.providerBinding(item.id, group.ID)),
		group:     group, programme: l.catalog.selection.entries[item.id].programme,
	}
}

func (l *liveRoutes) matchesPlaybackSource(catalog tvCatalog, source liveSource) bool {
	item := catalog.channels[source.channel]
	return item.URL != nil && l.providerSource(item).policyKey == source.policyKey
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
	_, err := l.checkViewer(ctx, session)
	return err
}

func (l *liveRoutes) checkViewer(ctx context.Context, session *liveSession) (api.Profile, error) {
	if err := l.checkOwner(); err != nil {
		return api.Profile{}, err
	}
	if session.catchup != nil {
		return l.checkCatchup(ctx, session)
	}
	request := session.request
	request.HTTP = (&http.Request{}).WithContext(ctx)
	var profile api.Profile
	var missingRevision string
	check := func(s *api.Scope) error {
		if s.Profile.ID != session.profile {
			return api.Fail(409, liveProfileChange)
		}
		profile = s.Profile
		sample, err := l.checkScope(s, session.source.channel)
		if err != nil {
			return err
		}
		revision, err := liveCatalogRevision(s)
		if err != nil {
			return err
		}
		catalog := l.catalog.knownPlaybackCatalog(revision)
		if !sample && catalog.channels == nil {
			missingRevision = revision
		}
		if sample || !l.matchesPlaybackSource(catalog, session.source) {
			return api.Fail(409, liveSourceChange)
		}
		if session.source.programme != 0 {
			return verifyTVProgramme(s, session.source.channel, session.source.address, l.catalog.selection.entries[session.source.channel])
		}
		return nil
	}
	err := request.ReadLive(check)
	if missingRevision != "" && l.catalog.playbackChannel(ctx, session.source.channel, missingRevision).URL != nil {
		err = request.ReadLive(check)
	}
	return profile, liveReadError(err)
}

func liveCatalogRevision(s recordingQueries) (string, error) {
	row, err := firstRow(s, "SELECT value FROM settings WHERE key=?", tvPlaybackRevisionKey)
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

func (s *liveSession) streamURL() string {
	return "/api/tv/stream/" + url.PathEscape(s.source.channel) + "?profile=" + url.QueryEscape(s.profile) + "&session=" + s.id
}

func (l *liveRoutes) leaseResponse(session *liveSession, profile api.Profile, clock bool) api.Response {
	return api.JSON(liveLeaseDTO{
		ID: session.id, ChannelID: session.source.channel, StreamURL: session.streamURL(), Lease: 45, Timeshift: l.shiftStatus(session, profile, clock),
	})
}

func (l *liveRoutes) open(r *api.Request) (api.Response, error) {
	source, err := l.source(r, r.Param("channel"))
	if err != nil {
		return api.Response{}, err
	}
	if err := l.viewers.retryTransport(r.Context(), source, false); err != nil {
		return api.Response{}, err
	}
	session, err := l.claimViewer(r, source, false, nil)
	if err != nil {
		return api.Response{}, err
	}
	profile, err := l.authorizeViewer(r.Context(), session, false)
	if err != nil {
		l.viewers.release(session)
		return api.Response{}, err
	}
	return l.leaseResponse(session, profile, liveShiftClock(r)), nil
}

func (l *liveRoutes) touch(r *api.Request) (api.Response, error) {
	if r.HTTP.Method == http.MethodDelete {
		return l.remove(r, true)
	}
	if r.HTTP.Method != http.MethodPost {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	session, profile, err := l.own(r, r.Param("session"), false)
	if err != nil {
		return api.Response{}, err
	}
	return l.leaseResponse(session, profile, false), nil
}

func (l *liveRoutes) remove(r *api.Request, stop bool) (api.Response, error) {
	session, err := l.viewers.find(r, r.Param("session"), "")
	if err != nil && session != nil {
		return api.Response{}, err
	}
	if stop {
		l.viewers.forgetPreemption(r.Param("session"), r.Profile.ID, r.Device)
	} else if err != nil && isTunerPreempted(err) {
		return api.Response{}, err
	}
	if session != nil && session.catchup == nil {
		if stop {
			l.viewers.release(session)
		} else {
			session.shiftMu.Lock()
			session.view = nil
			session.shiftMu.Unlock()
		}
	}
	return api.JSON(liveOK), nil
}

func (l *liveRoutes) own(r *api.Request, id string, explicit bool) (*liveSession, api.Profile, error) {
	session, err := l.viewers.find(r, id, "")
	if err != nil {
		return nil, api.Profile{}, err
	}
	if session.catchup != nil {
		return nil, api.Profile{}, api.Fail(410, liveExpired)
	}
	if explicit && session.implicit {
		return nil, api.Profile{}, api.Fail(409, "Pause and rewind need a current Lantern app. Reload the channel.")
	}
	profile, err := l.authorizeViewer(r.Context(), session, true)
	return session, profile, err
}

func liveUnavailablePath(r *http.Request) bool {
	path, isAPI := nodepath.APIPath(nodepath.Pathname(r))
	return isAPI && nativeLiveCapability(path, r)
}
