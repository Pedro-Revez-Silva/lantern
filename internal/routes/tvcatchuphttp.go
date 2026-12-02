package routes

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/nodepath"
)

const (
	catchupSegmentBytes = 64 << 20
	catchupBadToken     = "This catch-up address is invalid. Choose the programme again."
)

var catchupTransportMedia = regexp.MustCompile(`^(?:video/(?:mp2t|mpeg|mpegts|x-mpegts|vnd\.dlna\.mpeg-tts)|application/octet-stream)$`)

type catchupArchiveVariant struct {
	text     string
	urls     []string
	duration float64
}

type catchupArchive struct {
	master    string
	variants  []catchupArchiveVariant
	alignment string
	duration  float64
}

func catchupArchiveError(err error) error {
	var problem livetv.CatchupProblem
	if errors.As(err, &problem) {
		return api.Fail(422, problem.Error())
	}
	return liveReadError(err)
}

func (l *liveRoutes) openCatchup(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("tv-catchup:start:"+r.Device, 30); err != nil {
		return api.Response{}, err
	}
	args, err := shaped(r, true, []api.Field{
		{Name: "channelId", Check: api.Text(api.Matches(catchupChannelID))},
		{Name: "programmeId", Check: api.Text(api.Length(1, 200))},
		{Name: "qualityCap", Check: api.Nullable(api.Integer(1, 2160)), Optional: true},
	})
	if err != nil {
		return api.Response{}, err
	}
	var cap *int
	if n, ok := args.value("qualityCap").(float64); ok {
		value := int(n)
		cap = &value
	}
	attempt, source, err := l.prepareCatchup(r, args.text("channelId"), args.text("programmeId"), cap)
	if err != nil {
		return api.Response{}, err
	}
	session, err := l.claimViewer(r, source, false, attempt)
	if err != nil {
		return api.Response{}, err
	}
	ctx, done, err := l.viewers.borrow(r, session)
	if err != nil {
		l.viewers.release(session)
		return api.Response{}, err
	}
	defer done()
	archive, err := l.acceptCatchup(ctx, session)
	if err == nil {
		err = l.verifyOwnedCatchup(ctx, session)
	}
	if err != nil {
		l.viewers.release(session)
		return api.Response{}, catchupArchiveError(err)
	}
	attempt.archive = archive
	attempt.markReady()
	return attempt.lease(session), nil
}

func (l *liveRoutes) catchupResource(session *liveSession, kind string, index, segment int) string {
	resource := []byte(fmt.Sprintf("%s:%d:%d", kind, index, segment))
	token := l.catchupCipher.Seal(nil, nil, resource, []byte(session.id))
	return catchupURL(session) + "&resource=" + base64.RawURLEncoding.EncodeToString(token)
}

func (l *liveRoutes) decodeCatchupResource(session *liveSession, token string) (string, error) {
	if len(token) > 128 {
		return "", api.Fail(403, catchupBadToken)
	}
	data, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return "", api.Fail(403, catchupBadToken)
	}
	plain, err := l.catchupCipher.Open(nil, nil, data, []byte(session.id))
	if err != nil {
		return "", api.Fail(403, catchupBadToken)
	}
	return string(plain), nil
}

func (l *liveRoutes) verifyOwnedCatchup(ctx context.Context, session *liveSession) error {
	if ctx.Err() != nil || !l.viewers.current(session) {
		if err := l.viewers.endedSession(session); isTunerPreempted(err) {
			return err
		}
		return api.Fail(410, catchupEnded)
	}
	return l.authorize(ctx, session, false)
}

func (l *liveRoutes) catchupPlaylist(ctx context.Context, session *liveSession, where string) (string, livetv.Result, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	check := func() error { return l.verifyOwnedCatchup(ctx, session) }
	upstream, err := l.provider.Fetch(ctx, where, "", check)
	if err != nil {
		return "", livetv.Result{}, err
	}
	defer upstream.Body.Close()
	if upstream.Status != 200 {
		return "", upstream, api.Fail(502, "The provider did not return this programme’s archive. Try again later.")
	}
	if upstream.Length > livetv.MaxManifest {
		return "", upstream, livetv.CatchupSize
	}
	serialized, err := upstream.ReadBounded(livetv.MaxManifest)
	if err != nil {
		if refusal := check(); refusal != nil {
			return "", upstream, refusal
		}
		return "", upstream, livetv.CatchupSize
	}
	if err := check(); err != nil {
		return "", upstream, err
	}
	return jsstring.Decode(serialized), upstream, nil
}

func (l *liveRoutes) acceptCatchup(ctx context.Context, session *liveSession) (catchupArchive, error) {
	attempt := session.catchup
	archive := catchupArchive{alignment: "verified"}
	text, root, err := l.catchupPlaylist(ctx, session, session.source.address)
	if err != nil {
		return archive, err
	}
	variants, media, err := livetv.ParseCatchupRoot(text)
	if err != nil {
		return archive, err
	}
	segments := 0
	add := func(media livetv.CatchupMedia, base livetv.Result) error {
		inside := media.Within(attempt.interval.start, attempt.interval.end)
		if attempt.limited && !inside {
			return livetv.CatchupAlignment
		}
		if !attempt.limited && media.Total*1000 > float64(attempt.interval.end-attempt.interval.start+livetv.CatchupSlackMS) {
			return livetv.CatchupLength
		}
		segments += len(media.Segments)
		if segments > livetv.MaxCatchupSegments {
			return livetv.CatchupSize
		}
		if !inside {
			archive.alignment = "provider"
		}
		accepted := catchupArchiveVariant{duration: media.Total}
		var lines strings.Builder
		fmt.Fprintf(&lines, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n",
			max(1, int(math.Ceil(media.Target))))
		for i, s := range media.Segments {
			address, ok := l.provider.CatchupAddress(s.URI, base.Address)
			if !ok {
				return api.Fail(409, "This archive references a stream host that is not allowed by the IPTV configuration.")
			}
			accepted.urls = append(accepted.urls, address)
			if i > 0 && s.Discontinuity {
				lines.WriteString("#EXT-X-DISCONTINUITY\n")
			}
			lines.WriteString("#EXTINF:" + jsjson.FormatNumber(s.Duration) + ",\n")
			lines.WriteString(l.catchupResource(session, "s", len(archive.variants), i) + "\n")
		}
		lines.WriteString("#EXT-X-ENDLIST\n")
		accepted.text = lines.String()
		archive.variants = append(archive.variants, accepted)
		return nil
	}
	if variants == nil {
		if attempt.cap != nil {
			return archive, api.Fail(422, fmt.Sprintf("This archive offers a single version without a declared resolution, so Lantern cannot keep it within %dp. Choose Auto.", *attempt.cap))
		}
		if err := add(media, root); err != nil {
			return archive, err
		}
	} else {
		var master strings.Builder
		master.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n")
		for _, variant := range variants {
			if attempt.cap != nil && (variant.Height == nil || *variant.Height > *attempt.cap) {
				continue
			}
			address, ok := l.provider.CatchupAddress(variant.URI, root.Address)
			if !ok {
				return archive, api.Fail(409, "This archive references a stream host that is not allowed by the IPTV configuration.")
			}
			raw, source, err := l.catchupPlaylist(ctx, session, address)
			if err != nil {
				return archive, err
			}
			media, err := livetv.ParseCatchupMedia(raw)
			if err != nil {
				return archive, err
			}
			master.WriteString("#EXT-X-STREAM-INF:" + variant.Attributes + "\n")
			master.WriteString(l.catchupResource(session, "m", len(archive.variants), 0) + "\n")
			if err := add(media, source); err != nil {
				return archive, err
			}
		}
		if len(archive.variants) == 0 {
			return archive, livetv.CatchupCap
		}
		archive.master = master.String()
	}
	archive.duration = archive.variants[0].duration
	return archive, nil
}

func (l *liveRoutes) catchupLeaseRoute(r *api.Request) (api.Response, error) {
	kind, method := r.Param("kind"), r.HTTP.Method
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	if strings.Count(path, "/") != 3 ||
		kind == "session" && method != http.MethodPost && method != http.MethodDelete ||
		kind == "stream" && method != http.MethodGet && method != http.MethodHead {
		return api.Response{}, api.Fail(404, "Unknown catch-up endpoint.")
	}
	if kind == "session" && method == http.MethodPost {
		if _, err := shaped(r, true, nil); err != nil {
			return api.Response{}, err
		}
	}
	if kind == "stream" {
		for _, query := range r.SearchPairs() {
			if query[0] != "profile" && query[0] != "resource" {
				return api.Response{}, api.Fail(400, "Unknown catch-up stream option.")
			}
		}
	}
	session, err := l.viewers.find(r, r.Param("session"), "")
	if err != nil && session != nil && session.catchup != nil {
		return api.Response{}, api.Fail(403, catchupOtherViewer)
	}
	stop := kind == "session" && method == http.MethodDelete
	if stop {
		l.viewers.forgetPreemption(r.Param("session"), r.Profile.ID, r.Device)
		if session != nil && session.catchup != nil {
			l.viewers.release(session)
		}
		return catchupJSON(liveOK), nil
	}
	if isTunerPreempted(err) {
		return api.Response{}, err
	}
	if session == nil || session.catchup == nil || !session.catchup.isReady() {
		return api.Response{}, api.Fail(410, catchupEnded)
	}
	if err := l.authorize(r.Context(), session, kind == "session"); err != nil {
		return api.Response{}, err
	}
	if kind == "session" {
		return session.catchup.lease(session), nil
	}
	return l.streamCatchup(r, session)
}

func (l *liveRoutes) streamCatchup(r *api.Request, session *liveSession) (api.Response, error) {
	tokens := r.SearchValues("resource")
	if len(tokens) > 1 {
		return api.Response{}, api.Fail(400, "Unknown catch-up stream option.")
	}
	archive := session.catchup.archive
	playlist := func(text string) (api.Response, error) {
		return api.Response{Status: 200, Payload: []byte(text), ContentType: playlistType, CacheControl: liveCacheControl}, nil
	}
	if len(tokens) == 0 {
		if archive.master != "" {
			return playlist(archive.master)
		}
		return playlist(archive.variants[0].text)
	}
	token, err := l.decodeCatchupResource(session, tokens[0])
	if err != nil {
		return api.Response{}, api.Fail(403, catchupBadToken)
	}
	fields := strings.Split(token, ":")
	if len(fields) != 3 {
		return api.Response{}, api.Fail(403, catchupBadToken)
	}
	variant, err := strconv.Atoi(fields[1])
	if err != nil || variant < 0 || variant >= len(archive.variants) {
		return api.Response{}, api.Fail(403, catchupBadToken)
	}
	resource := archive.variants[variant]
	if fields[0] == "m" && archive.master != "" {
		return playlist(resource.text)
	}
	segment, err := strconv.Atoi(fields[2])
	if fields[0] != "s" || err != nil || segment < 0 || segment >= len(resource.urls) {
		return api.Response{}, api.Fail(403, catchupBadToken)
	}
	return l.catchupMedia(r, session, resource.urls[segment])
}

type catchupByteRange struct{ start, end, total int64 }

func catchupRange(raw string, length int64) (*catchupByteRange, bool) {
	if raw == "" || length < 0 || !livetv.Range.MatchString(raw) {
		return nil, true
	}
	startText, endText, _ := strings.Cut(strings.TrimPrefix(raw, "bytes="), "-")
	if startText == "" && endText == "" {
		return nil, true
	}
	var start, end int64
	end = length - 1
	if startText != "" {
		n, err := strconv.ParseInt(startText, 10, 64)
		if err != nil || n > 1<<53-1 {
			return nil, false
		}
		start = n
	}
	if endText != "" {
		n, err := strconv.ParseInt(endText, 10, 64)
		if err != nil || n > 1<<53-1 {
			return nil, false
		}
		if startText == "" {
			if n == 0 {
				return nil, false
			}
			start = max(0, length-n)
		} else {
			end = min(end, n)
		}
	}
	if length == 0 || start >= length || end < start {
		return nil, false
	}
	return &catchupByteRange{start, end, length}, true
}

func catchupRangeRefused(value string) api.Response {
	if value == "" {
		value = "bytes */*"
	}
	return api.Response{Status: 416, CacheControl: liveCacheControl, Stream: func(w http.ResponseWriter, status int) {
		w.Header().Del("Content-Type")
		w.Header().Del("X-Content-Type-Options")
		w.Header().Set("Content-Range", value)
		w.WriteHeader(status)
	}}
}

func (l *liveRoutes) catchupMedia(r *api.Request, session *liveSession, where string) (api.Response, error) {
	borrowed, release, err := l.viewers.borrow(r, session)
	if err != nil {
		return api.Response{}, api.Fail(410, catchupEnded)
	}
	ctx, cancel := context.WithTimeout(borrowed, 120*time.Second)
	done := func() { cancel(); release() }
	check := func() error { return l.verifyOwnedCatchup(ctx, session) }
	upstream, err := l.provider.Fetch(ctx, where, "", check)
	if err != nil {
		defer done()
		if decision := check(); decision != nil {
			return api.Response{}, decision
		}
		return api.Response{}, err
	}
	finish := func() { upstream.Body.Close(); done() }
	if upstream.Status == 416 {
		finish()
		return catchupRangeRefused(upstream.Headers.Get("Content-Range")), nil
	}
	if upstream.Status != 200 {
		finish()
		return api.Response{}, api.Fail(502, "This part of the archive is unavailable. Try again later.")
	}
	if upstream.Encoded() || !catchupTransportMedia.MatchString(strings.ToLower(jsstring.Trim(upstream.Type()))) {
		finish()
		return api.Response{}, api.Fail(502, livetv.CatchupMediaType.Error())
	}
	if upstream.Length > catchupSegmentBytes {
		finish()
		return api.Response{}, api.Fail(502, "The archive segment exceeds its size limit.")
	}
	prefix := make([]byte, 188*3)
	n, err := io.ReadFull(upstream.Body, prefix)
	if decision := check(); decision != nil {
		finish()
		return api.Response{}, decision
	}
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF || !catchupValidTransport(prefix[:n]) {
		finish()
		return api.Response{}, api.Fail(502, livetv.CatchupMediaType.Error())
	}
	rangeHeader, _ := r.Header("Range")
	requested, valid := catchupRange(rangeHeader, upstream.Length)
	if !valid {
		finish()
		return catchupRangeRefused(fmt.Sprintf("bytes */%d", upstream.Length)), nil
	}
	status := http.StatusOK
	if requested != nil {
		status = http.StatusPartialContent
	}
	return api.Response{Status: status, ContentType: "video/mp2t", CacheControl: liveCacheControl, Stream: func(w http.ResponseWriter, status int) {
		defer finish()
		w.Header().Set("Accept-Ranges", "bytes")
		if requested != nil {
			w.Header().Set("Content-Length", strconv.FormatInt(requested.end-requested.start+1, 10))
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", requested.start, requested.end, requested.total))
		} else if upstream.Length >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(upstream.Length, 10))
		}
		w.WriteHeader(status)
		if r.HTTP.Method == http.MethodHead {
			return
		}
		body := &catchupBoundedBody{reader: io.MultiReader(bytes.NewReader(prefix[:n]), upstream.Body), requested: requested, check: check}
		streamVerifiedLive(w, body, check)
	}}, nil
}

func catchupValidTransport(data []byte) bool {
	if len(data) < 188 {
		return false
	}
	for i := 0; i < len(data); i += 188 {
		if i+3 >= len(data) || data[i] != 0x47 || data[i+1]&0x80 != 0 || data[i+3]&0xc0 != 0 || data[i+3]&0x30 == 0 {
			return false
		}
	}
	return true
}

type catchupBoundedBody struct {
	reader    io.Reader
	requested *catchupByteRange
	check     func() error
	position  int64
}

func (b *catchupBoundedBody) Read(buf []byte) (int, error) {
	for {
		if b.requested != nil && b.position > b.requested.end {
			return 0, io.EOF
		}
		if err := b.check(); err != nil {
			return 0, err
		}
		n, err := b.reader.Read(buf)
		at := b.position
		b.position += int64(n)
		if b.position > catchupSegmentBytes {
			return 0, errors.New("archive segment exceeds its size limit")
		}
		if b.requested == nil {
			return n, err
		}
		from, to := max(0, b.requested.start-at), min(int64(n), b.requested.end+1-at)
		if err == io.EOF && b.position <= b.requested.end {
			err = io.ErrUnexpectedEOF
		}
		if to > from {
			copy(buf, buf[from:to])
			return int(to - from), err
		}
		if err != nil {
			return 0, err
		}
	}
}
