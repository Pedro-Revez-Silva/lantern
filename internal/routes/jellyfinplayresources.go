package routes

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/nodepath"
)

func jellyfinRetiredPlayRoute() api.Route {
	return api.Route{Group: "jellyfin", Always: true, MatchPath: jellyfinMatchPath, ClaimOpen: claimRetiredJellyfinPlay}
}

func claimRetiredJellyfinPlay(r *api.Request) (http.Handler, bool) {
	parsed := *r
	parsed.HTTP = jellyfinRequestURL(r.HTTP)
	_, parts, path, err := jellyfinPath(nodepath.Pathname(parsed.HTTP))
	if err != nil {
		return nil, false
	}
	call := jellyfinCall{request: r, path: path, parts: parts, method: r.HTTP.Method, query: newJellyfinQuery(parsed.SearchPairs())}
	if call.method == http.MethodHead {
		call.method = http.MethodGet
	}
	id := call.query.text("playSessionId")
	switch {
	case call.method == http.MethodGet:
		if match := jellyfinHLS.FindStringSubmatch(path); match != nil {
			id = match[2]
		} else if jellyfinDirect.MatchString(path) {
			if id == "" {
				id = call.query.text("tag")
			}
		} else if !jellyfinSubtitle.MatchString(path) {
			return nil, false
		}
	case call.method == http.MethodPost && jellyfinReport.MatchString(path):
		if path != "sessions/playing/ping" {
			id = jellyfinReportBodyID(r)
		}
	case call.method == http.MethodDelete && path == "videos/activeencodings":
	default:
		return nil, false
	}
	if !nativeVODSessionID(jsunicode.ToLower(id)) {
		return nil, false
	}
	if !jellyfinGUID.MatchString(call.token()) {
		return jellyfinClaimResult(jellyfinResponse{}, api.Fail(401, api.MessageSignIn))
	}
	return jellyfinClaimResult(jellyfinResponse{}, api.Fail(404, jellyfinPlayGone))
}

func jellyfinReportBodyID(r *api.Request) string {
	if r.HTTP.Body == nil || r.HTTP.ContentLength > jellyfinBodyLimit {
		return ""
	}
	original := r.HTTP.Body
	raw, err := io.ReadAll(io.LimitReader(original, jellyfinBodyLimit+1))
	r.HTTP.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(raw), original), original}
	if err != nil || len(raw) > jellyfinBodyLimit {
		return ""
	}
	value, err := jsjson.Parse(jsstring.Trim(jsstring.DecodeStrippingBOM(raw)))
	if err != nil {
		return ""
	}
	object, ok := value.(*jsjson.Object)
	if !ok {
		return ""
	}
	return jellyfinString(jellyfinField(object, "playsessionid"))
}

type jellyfinCandidate struct {
	id, mode string
	sequence uint64
}

func jellyfinNamesSource(play *jellyfinPlay, value any) bool {
	if value == nil || value == "" {
		return true
	}
	id := jellyfinID(jellyfinString(value))
	return id != "" && (id == play.source || id == play.version)
}

func (v vodRoutes) jellyfinCandidates(identity jellyfinIdentity, item string, source any) []jellyfinCandidate {
	v.manager.mu.Lock()
	sessions := make([]*vodSession, 0, len(v.manager.sessions))
	for _, s := range v.manager.sessions {
		if s.device == identity.scope.Device && s.profile == identity.scope.Profile.ID {
			sessions = append(sessions, s)
		}
	}
	v.manager.mu.Unlock()
	var candidates []jellyfinCandidate
	for _, s := range sessions {
		s.mu.Lock()
		if p := s.compat; p != nil && (item == "" || p.item == item) && jellyfinNamesSource(p, source) {
			candidates = append(candidates, jellyfinCandidate{s.id, s.mode, s.sequence})
		}
		s.mu.Unlock()
	}
	slices.SortFunc(candidates, func(a, b jellyfinCandidate) int {
		if a.sequence > b.sequence {
			return -1
		}
		if a.sequence < b.sequence {
			return 1
		}
		return 0
	})
	return candidates
}

func (v vodRoutes) jellyfinSession(id string) *vodSession {
	v.manager.mu.Lock()
	defer v.manager.mu.Unlock()
	return v.manager.sessions[sha256.Sum256([]byte(id))]
}

func (v vodRoutes) jellyfinPlayTag(tag string) string {
	tag = jsunicode.ToLower(tag)
	if !jellyfinGUID.MatchString(tag) {
		return ""
	}
	s := v.jellyfinSession(tag)
	if s == nil {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.compat == nil {
		return ""
	}
	return tag
}

func (v *vodRoutes) stopJellyfinDevice(device string) {
	if v == nil {
		return
	}
	v.manager.mu.Lock()
	var sessions []*vodSession
	for _, s := range v.manager.sessions {
		if s.device == device {
			sessions = append(sessions, s)
		}
	}
	v.manager.mu.Unlock()
	for _, s := range sessions {
		s.mu.Lock()
		var release func()
		if s.compat != nil {
			release = v.retire(s, true)
		}
		s.mu.Unlock()
		run([]func(){release})
	}
}

func (v vodRoutes) stopJellyfinEncoding(r *api.Request) error {
	v.manager.mu.Lock()
	s, err := v.sessionLocked(r)
	v.manager.mu.Unlock()
	if err != nil {
		return api.Fail(404, jellyfinPlayGone)
	}
	s.mu.Lock()
	var release func()
	defer func() {
		s.mu.Unlock()
		run([]func(){release})
	}()
	if s.compat == nil {
		return api.Fail(404, jellyfinPlayGone)
	}
	if s.owner.ctx.Err() != nil || s.dto.expiresAt < float64(r.Now()) {
		release = v.retire(s, false)
		return api.Fail(404, jellyfinPlayGone)
	}
	if err := v.live(r, func(*api.Scope) error { return nil }); err != nil {
		return err
	}
	release = v.retire(s, true)
	if release == nil {
		return api.Fail(404, jellyfinPlayGone)
	}
	return nil
}

func (h jellyfinRoutes) jellyfinPlayAuth(c *jellyfinCall, id string, requireUser bool) (jellyfinIdentity, error) {
	var identity jellyfinIdentity
	c.aliases = newJellyfinAliases(c.config)
	token := c.token()
	var device string
	if !requireUser && token == "" {
		play := h.vod.jellyfinSession(id)
		if play == nil {
			return identity, api.Fail(401, api.MessageSignIn)
		}
		play.mu.Lock()
		if play.compat != nil {
			device = play.device
		}
		play.mu.Unlock()
		if device == "" {
			return identity, api.Fail(401, api.MessageSignIn)
		}
	}
	err := c.request.ReadOpen(func(s *api.Session) (err error) {
		switch {
		case requireUser:
			identity, err = c.current(s, jellyfinIdentity{})
		case token != "":
			identity, err = jellyfinAuthenticate(s, token)
		default:
			identity, err = jellyfinDeviceScope(s, device)
		}
		return err
	})
	if err != nil {
		return identity, err
	}
	if token != "" {
		err = c.aliases.flush(c.request, identity, identity.needsKeyRenewal(c.request.Now()), identity.needsActivityRefresh(c.request.Now()))
	}
	return identity, err
}

func (h jellyfinRoutes) jellyfinPlayResource(c *jellyfinCall) (jellyfinResponse, error) {
	v := h.vod
	var item, id, source, resource string
	subtitle := jellyfinSubtitle.FindStringSubmatch(c.path)
	direct := jellyfinDirect.FindStringSubmatch(c.path)
	if match := jellyfinHLS.FindStringSubmatch(c.path); match != nil {
		item, id, resource = c.parts[1], match[2], match[3]
	} else {
		item = c.parts[1]
		id = jsunicode.ToLower(c.query.text("playSessionId"))
		if subtitle != nil {
			if subtitle[4] != "vtt" && subtitle[4] != "js" {
				return jellyfinResponse{}, api.Fail(400, "Lantern serves subtitles as WebVTT or JSON track events only.")
			}
			source = c.parts[2]
		} else {
			source, resource = c.query.text("mediaSourceId"), "original"
			if id == "" {
				id = v.jellyfinPlayTag(c.query.text("tag"))
			}
		}
	}
	if jellyfinGUID.MatchString(id) && !nativeVODSessionID(id) && !c.request.Standalone() {
		return jellyfinResponse{}, api.ErrUnproven
	}
	if !nativeVODSessionID(id) && id != "" && c.token() == "" {
		return jellyfinResponse{}, api.Fail(401, api.MessageSignIn)
	}
	identity, err := h.jellyfinPlayAuth(c, id, false)
	if err != nil {
		return jellyfinResponse{}, err
	}
	item = jellyfinID(item)
	if item == "" && (direct != nil || subtitle != nil) {
		return jellyfinResponse{}, api.Fail(404, "Item not found.")
	}
	if id == "" {
		candidates := v.jellyfinCandidates(identity, item, source)
		if len(candidates) == 0 {
			return jellyfinResponse{}, api.Fail(404, "Request playback information first.")
		}
		id = candidates[0].id
	}
	session := v.jellyfinSession(id)
	if session == nil || session.device != identity.scope.Device || session.profile != identity.scope.Profile.ID {
		return jellyfinResponse{}, api.Fail(404, jellyfinPlayGone)
	}
	session.mu.Lock()
	play := session.compat
	session.mu.Unlock()
	if play == nil {
		return jellyfinResponse{}, api.Fail(404, jellyfinPlayGone)
	}
	if subtitle != nil && (play.item != item || !jellyfinNamesSource(play, source)) {
		return jellyfinResponse{}, api.Fail(404, "This subtitle belongs to another media source.")
	}
	if play.item != item {
		return jellyfinResponse{}, api.Fail(404, "This playback session belongs to another item.")
	}
	if direct != nil {
		if !jellyfinNamesSource(play, source) {
			return jellyfinResponse{}, api.Fail(404, "This media source does not belong to the item.")
		}
		if session.mode != "direct" {
			return jellyfinResponse{}, api.Fail(400, "This playback session is transcoded. Use its TranscodingUrl.")
		}
	}
	var caption jellyfinCaption
	if subtitle != nil {
		index, err := strconv.Atoi(subtitle[3])
		var found bool
		caption, found = play.subtitles[index]
		if err != nil || !found {
			return jellyfinResponse{}, api.Fail(404, "Subtitle unavailable.")
		}
		resource = caption.resource
	}
	if caption.sidecar == "" {
		if expected := c.request.HTTP.URL.Query().Get("profile"); expected != "" && expected != identity.scope.Profile.ID {
			return jellyfinResponse{}, api.Fail(409, "The active profile changed.")
		}
	}
	r := c.vodRequest(identity, c.request.HTTP.Method, map[string]string{"session": id, "subtitle": caption.sidecar})
	var response api.Response
	if caption.sidecar != "" {
		if err := v.withSession(r, func(*vodSession, *[]func()) error { return nil }); err != nil {
			return jellyfinResponse{}, jellyfinAfterAdmission(err)
		}
		response, err = v.subtitle(r)
		if err == nil {
			err = v.withSession(r, func(*vodSession, *[]func()) error { return nil })
		}
	} else {
		response, err = v.resource(r, resource)
	}
	if err != nil {
		return jellyfinResponse{}, jellyfinAfterAdmission(err)
	}
	if subtitle != nil && subtitle[4] == "js" && response.Status == http.StatusOK {
		contents, err := jellyfinCaptionText(response)
		if err != nil {
			return jellyfinResponse{}, err
		}
		if c.request.HTTP.Method == http.MethodHead && caption.sidecar == "" {
			return jellyfinResponse{}, api.Fail(500, api.MessageInternal)
		}
		if err := v.withSession(r, func(*vodSession, *[]func()) error { return nil }); err != nil {
			return jellyfinResponse{}, jellyfinAfterAdmission(err)
		}
		return jellyfinResponse{status: 200, body: jellyfinRow{"TrackEvents": jellyfinTrackEvents(contents)}, header: http.Header{
			"Content-Type": {"application/json; charset=utf-8"}, "Cache-Control": {"no-store"},
		}}, nil
	}
	return jellyfinResponse{status: response.Status, raw: response.Payload, stream: response.Stream, header: http.Header{
		"Content-Type": {response.ContentType}, "Cache-Control": {response.CacheControl}, "X-Content-Type-Options": {"nosniff"},
	}}, nil
}

func (h jellyfinRoutes) jellyfinPlaybackReport(c *jellyfinCall) (jellyfinResponse, error) {
	v := h.vod
	var identity jellyfinIdentity
	c.aliases = newJellyfinAliases(c.config)
	err := c.request.ReadOpen(func(s *api.Session) (err error) {
		identity, err = c.current(s, jellyfinIdentity{})
		return err
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	phase := ""
	if match := jellyfinReport.FindStringSubmatch(c.path); match != nil {
		phase = match[1]
	}
	id := c.query.text("playSessionId")
	var raw []byte
	body := jsjson.NewObject()
	if phase != "ping" && c.method != http.MethodDelete {
		body, raw, err = jellyfinReadBody(c.request)
		if err != nil {
			return jellyfinResponse{}, err
		}
		id = jellyfinString(jellyfinField(body, "playsessionid"))
	}
	id = jsunicode.ToLower(id)
	if jellyfinGUID.MatchString(id) && !nativeVODSessionID(id) && !c.request.Standalone() {
		if raw != nil {
			c.request.HTTP.Body = io.NopCloser(bytes.NewReader(raw))
		}
		return jellyfinResponse{}, api.ErrUnproven
	}
	err = c.request.ReadOpen(func(s *api.Session) (err error) {
		identity, err = c.current(s, identity)
		return err
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	if err := c.aliases.flush(c.request, identity, identity.needsKeyRenewal(c.request.Now()), identity.needsActivityRefresh(c.request.Now())); err != nil {
		return jellyfinResponse{}, err
	}
	item, source := jellyfinField(body, "itemid"), jellyfinField(body, "mediasourceid")
	if id == "" && c.method != http.MethodDelete {
		guid := jellyfinID(jellyfinString(item))
		if guid != "" {
			for _, candidate := range v.jellyfinCandidates(identity, guid, source) {
				candidateRequest := c.vodRequest(identity, http.MethodHead, map[string]string{"session": candidate.id})
				if err := v.withSession(candidateRequest, func(*vodSession, *[]func()) error { return nil }); err == nil {
					if id != "" {
						return jellyfinResponse{}, api.Fail(409, "Several playback sessions of this item are open. Report its PlaySessionId.")
					}
					id = candidate.id
				}
			}
		}
	}
	if id == "" {
		return jellyfinResponse{}, api.Fail(404, jellyfinPlayGone)
	}
	r := c.vodRequest(identity, c.request.HTTP.Method, map[string]string{"session": id})
	if c.method == http.MethodDelete {
		return jellyfinEmpty(), jellyfinAfterAdmission(v.stopJellyfinEncoding(r))
	}
	err = v.withSession(r, func(s *vodSession, releases *[]func()) error {
		return v.writeJellyfinPosition(r, s, releases, phase, item, source, jellyfinField(body, "positionticks"))
	})
	var problem *api.Error
	if errors.As(err, &problem) && problem.Message == messageVodGone && v.jellyfinSession(id) == nil {
		return jellyfinResponse{}, api.Fail(404, jellyfinPlayGone)
	}
	return jellyfinEmpty(), jellyfinAfterAdmission(err)
}

func (v vodRoutes) writeJellyfinPosition(r *api.Request, s *vodSession, releases *[]func(), phase string, item, source, ticks any) error {
	p := s.compat
	if p == nil {
		return api.Fail(404, jellyfinPlayGone)
	}
	if item != nil && jsunicode.ToLower(strings.ReplaceAll(api.JSString(item), "-", "")) != p.item {
		return api.Fail(400, "The reported item does not match this playback session.")
	}
	if !jellyfinNamesSource(p, source) {
		return api.Fail(400, "The reported media source does not match this playback session.")
	}
	if phase == "stopped" {
		defer func() { *releases = append(*releases, v.retire(s, true)) }()
	}
	if phase == "ping" {
		return nil
	}
	if phase == "" {
		p.started = true
	}
	position, ok := ticks.(float64)
	if !ok || position < 0 || math.IsNaN(position) || math.IsInf(position, 0) {
		return nil
	}
	position /= jellyfinTicks
	if phase == "stopped" {
		if position == 0 && !p.started {
			return nil
		}
	} else if position <= 0 || position == p.lastPosition {
		return nil
	}
	progress := p.progress
	if progress.duration <= 0 {
		progress.duration = position
	}
	if progress.duration <= 0 {
		return nil
	}
	progress.position = min(position, progress.duration)
	progress.completed = phase == "stopped" && p.progress.duration > 0 && position >= p.progress.duration*0.9 &&
		(progress.segment == "" && progress.parts == "" || position >= p.progress.duration-3)
	err := r.Write(func(w *api.Writing) error {
		if err := v.checkCurrentSessionRows(&w.Scope, s); err != nil {
			return err
		}
		if err := s.owner.claim.Check(&w.Scope); err != nil {
			return err
		}
		return v.writeVersionProgress(w, s.target.titleID, progress)
	})
	if err == nil {
		p.lastPosition = position
	}
	return err
}

const jellyfinCaptionLimit = 4194304

type jellyfinCaptionWriter struct {
	bytes.Buffer
	header   http.Header
	overflow bool
}

func (w *jellyfinCaptionWriter) Header() http.Header { return w.header }
func (w *jellyfinCaptionWriter) WriteHeader(int)     {}
func (w *jellyfinCaptionWriter) Write(data []byte) (int, error) {
	if w.overflow || len(data) > jellyfinCaptionLimit-w.Len() {
		w.overflow = true
		return len(data), nil
	}
	return w.Buffer.Write(data)
}

func jellyfinCaptionText(response api.Response) (text string, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			if recovered != http.ErrAbortHandler {
				panic(recovered)
			}
			err = api.Fail(409, messageReadStopped)
		}
	}()
	writer := jellyfinCaptionWriter{header: make(http.Header)}
	if response.Stream != nil {
		response.Stream(&writer, response.Status)
	} else {
		_, _ = writer.Write(response.Payload)
	}
	if writer.overflow {
		return "", api.Fail(413, "These captions are too large.")
	}
	return jsstring.DecodeStrippingBOM(writer.Bytes()), nil
}

var (
	jellyfinCueTiming     = regexp.MustCompile(`^((?:[0-9]+:)?[0-9]{1,2}:[0-9]{2}[.,][0-9]{1,3})\s+-->\s+((?:[0-9]+:)?[0-9]{1,2}:[0-9]{2}[.,][0-9]{1,3})`)
	jellyfinCueTags       = regexp.MustCompile(`<[^<>]*>`)
	jellyfinAllowedCueTag = regexp.MustCompile(`(?i)^</?[ibu]>$`)
	jellyfinCueEntities   = strings.NewReplacer("&amp;", "&", "&lt;", "<", "&gt;", ">", "&nbsp;", "\u00a0", "&lrm;", "\u200e", "&rlm;", "\u200f")
	jellyfinCueEscape     = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
)

func jellyfinCueText(text string) string {
	var result strings.Builder
	write := func(str string) { result.WriteString(jellyfinCueEscape.Replace(jellyfinCueEntities.Replace(str))) }
	start := 0
	for _, match := range jellyfinCueTags.FindAllStringIndex(text, -1) {
		write(text[start:match[0]])
		tag := text[match[0]:match[1]]
		if jellyfinAllowedCueTag.MatchString(tag) {
			result.WriteString(strings.ToLower(tag))
		}
		start = match[1]
	}
	write(text[start:])
	return result.String()
}

func jellyfinCueTicks(clock string) float64 {
	clock, fraction, _ := strings.Cut(strings.ReplaceAll(clock, ",", "."), ".")
	seconds := 0.0
	for _, part := range strings.Split(clock, ":") {
		seconds = seconds*60 + api.Number(part)
	}
	return math.Floor((seconds+api.Number("0."+fraction))*jellyfinTicks + 0.5)
}

func jellyfinTrackEvents(text string) []any {
	text = strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(text)
	lines := strings.Split(text, "\n")
	events := []any{}
	for i := 0; i < len(lines); i++ {
		timing := jellyfinCueTiming.FindStringSubmatch(jsstring.Trim(lines[i]))
		if timing == nil {
			continue
		}
		start := i + 1
		for i+1 < len(lines) && jsstring.Trim(lines[i+1]) != "" {
			i++
		}
		events = append(events, jellyfinRow{"Id": strconv.Itoa(len(events) + 1), "Text": jellyfinCueText(strings.Join(lines[start:i+1], "\n")),
			"StartPositionTicks": jellyfinCueTicks(timing[1]), "EndPositionTicks": jellyfinCueTicks(timing[2])})
	}
	return events
}
