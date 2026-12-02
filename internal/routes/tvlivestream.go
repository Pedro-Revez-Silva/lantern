package routes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/httpbody"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/media"
)

const liveCacheControl = "private, no-store"

var nativeStreamType = regexp.MustCompile(`(?i)(?:mp2t|mpegts)`)

func (l *liveRoutes) stream(r *api.Request) (api.Response, error) {
	if r.HTTP.Method != http.MethodGet && r.HTTP.Method != http.MethodHead {
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	}
	channel := r.Param("channel")
	if l.standalone && l.catalog.demo && l.env.tv.Playlist == "" {
		return l.streamDemo(r, channel)
	}
	token, _ := r.SearchParam("resource")
	sessionID, _ := r.SearchParam("session")
	native, _ := r.SearchParam("native")
	views := r.SearchValues("view")
	if sessionID == "" && (nativeLiveStream(r.HTTP) || l.standalone && token != "") {
		return api.Response{}, api.Fail(410, liveExpired)
	}
	var source liveSource
	var session *liveSession
	var err error
	if sessionID != "" {
		session, err = l.viewers.find(r, sessionID, channel)
		if err == nil && session.catchup != nil {
			err = api.Fail(403, liveWrongSource)
		}
		if err == nil {
			source = session.source
			err = l.authorize(r.Context(), session, true)
		}
	} else {
		source, err = l.source(r, channel)
	}
	if err != nil {
		return api.Response{}, err
	}
	cap, capped, valid := media.RequestedCap(r.SearchValues("cap"))
	if !valid {
		return api.Response{}, api.Fail(400, media.ErrCapMalformed)
	}
	if source.address == "" {
		return api.Response{}, api.Fail(503, "Refresh the IPTV source before playing this channel.")
	}
	if len(views) > 0 && (len(views) != 1 || sessionID == "" || token != "" || views[0] == "") {
		return api.Response{}, api.Fail(403, "A paused range requires its own live session.")
	}
	if len(views) > 0 {
		return l.shiftResource(r, session, views[0], native, cap, capped)
	}
	if native != "" {
		if sessionID == "" || token != "" {
			return api.Response{}, api.Fail(403, "A native resource requires its own live session.")
		}
		if !validTransportResource(native) {
			return api.Response{}, api.Fail(404, shiftUnknown)
		}
	}
	if session == nil {
		if err := l.viewers.retryTransport(r.Context(), source, true); err != nil {
			return api.Response{}, err
		}
		session, err = l.claimViewer(r, source, true, nil)
		if err != nil {
			return api.Response{}, err
		}
	}
	binding := livetv.ResourceBinding{Channel: channel, Profile: session.profile, Source: source.key}
	target := source.address
	if token != "" {
		target, err = l.tokens.Open(token, binding, r.Now())
		if err != nil {
			return api.Response{}, err
		}
	}
	if output := l.currentTransport(session.slot); output != nil {
		return l.transportResource(r, session, output, native, cap, capped)
	}
	if token == "" && rawURL(source) {
		output, _, err := l.beginTransport(session.slot, l.fetchTransport(source, session.slot))
		if err != nil {
			return api.Response{}, err
		}
		return l.transportResource(r, session, output, native, cap, capped)
	}
	if native != "" {
		return api.Response{}, api.Fail(404, "Unknown live resource.")
	}
	byteRange, _ := r.Header("Range")
	if byteRange != "" && !livetv.Range.MatchString(byteRange) {
		return api.Response{}, api.Fail(416, "Invalid byte range.")
	}
	resource := livetv.Resource{Address: target, Range: byteRange, Root: token == ""}
	parsed, _ := url.Parse(source.address)
	discover := resource.Root && parsed != nil && !strings.HasSuffix(strings.ToLower(parsed.Path), ".m3u8")
	finishDiscovery := func() {}
	if discover {
		finishDiscovery, err = l.beginDiscovery(r.Context(), session.ctx, session.slot)
		if err != nil {
			return api.Response{}, err
		}
		defer finishDiscovery()
		if output := l.currentTransport(session.slot); output != nil {
			return l.transportResource(r, session, output, "", cap, capped)
		}
	}
	ctx, done, detach, err := l.viewers.borrowLive(r, session, resource.Root)
	if err != nil {
		return api.Response{}, err
	}
	if !resource.Root {
		resCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
		closeRead := done
		ctx, done = resCtx, func() { cancel(); closeRead() }
	}
	if err := l.authorize(ctx, session, false); err != nil {
		done()
		return api.Response{}, err
	}

	var upstream livetv.Result
	if r.HTTP.Method == http.MethodGet {
		upstream, err = l.viewers.pool.Open(ctx, session.slot.ctx, session.slot.id, resource, func(work context.Context) (livetv.Result, error) {
			return l.provider.Fetch(work, target, byteRange, func() error { return l.checkSlot(work, session.slot) })
		})
	} else {
		upstream, err = l.provider.Fetch(ctx, target, byteRange, func() error { return l.authorize(ctx, session, false) })
	}
	if err != nil {
		defer done()
		if refusal := l.authorize(ctx, session, false); refusal != nil {
			return api.Response{}, liveStreamError(refusal)
		}
		return api.Response{}, liveStreamError(err)
	}
	closeRead := done
	done = func() { upstream.Body.Close(); closeRead() }
	if err := l.authorize(ctx, session, false); err != nil {
		done()
		return api.Response{}, liveStreamError(err)
	}
	switch {
	case upstream.Status == 416:
		done()
		value := upstream.Headers.Get("Content-Range")
		if value == "" {
			value = "bytes */*"
		}
		return api.Response{Status: 416, CacheControl: liveCacheControl, Stream: func(w http.ResponseWriter, status int) {
			w.Header().Del("Content-Type")
			w.Header().Del("X-Content-Type-Options")
			w.Header().Set("Content-Range", value)
			w.WriteHeader(status)
		}}, nil
	case upstream.Status < 200 || upstream.Status >= 300:
		done()
		return api.Response{}, api.Fail(502, "The channel source is unavailable. Try again later.")
	case resource.Root && source.programme != 0 && (upstream.Manifest() || !nativeStreamType.MatchString(upstream.Type())):
		done()
		return api.Response{}, api.Fail(409, tvProgrammeProvider)
	case upstream.Manifest():
		defer done()
		return l.liveManifest(ctx, r, session, binding, upstream, cap, capped, resource.Root)
	case upstream.Encoded():
		done()
		return api.Response{}, liveStreamError(httpbody.ErrEncoding)
	case resource.Root && nativeStreamType.MatchString(upstream.Type()):
		detach()
		output, started, err := l.beginTransport(session.slot, func(context.Context) (livetv.Result, func(), error) {
			return upstream, done, nil
		})
		if !started {
			done()
		}
		if err != nil {
			return api.Response{}, err
		}
		return l.transportResource(r, session, output, "", cap, capped)
	case resource.Root && capped:
		done()
		return api.Response{}, api.Fail(422, fmt.Sprintf(
			"This channel offers a single version without a declared resolution, so Lantern cannot keep it within %dp. Choose Auto or watch at source quality.", cap,
		))
	case !upstream.Media():
		done()
		return api.Response{}, api.Fail(502, "The channel returned an unsupported media response.")
	}
	if resource.Root {
		l.viewers.mu.Lock()
		session.slot.unbufferedProvider = true
		l.viewers.mu.Unlock()
	}
	return l.liveMedia(ctx, r, session, upstream, done), nil
}

func (l *liveRoutes) streamDemo(r *api.Request, channel string) (api.Response, error) {
	if err := ensureNativeTVDemo(r); err != nil {
		return api.Response{}, liveReadError(err)
	}
	err := r.Read(func(s *api.Scope) error {
		_, err := l.checkScope(s, channel)
		return err
	})
	if err != nil {
		return api.Response{}, liveReadError(err)
	}
	if _, _, valid := media.RequestedCap(r.SearchValues("cap")); !valid {
		return api.Response{}, api.Fail(400, media.ErrCapMalformed)
	}
	file := "demo-sintel"
	if channel == "demo-family" {
		file = "demo-big-buck-bunny"
	}
	return l.vod.streamFile(r, file)
}

func (l *liveRoutes) liveManifest(
	ctx context.Context, r *api.Request, session *liveSession, binding livetv.ResourceBinding,
	upstream livetv.Result, cap int, capped, root bool,
) (api.Response, error) {
	data, err := upstream.ReadBounded(livetv.MaxManifest)
	if err != nil {
		return api.Response{}, liveStreamError(err)
	}
	manifest := jsstring.Decode(data)
	if !strings.HasPrefix(jsstring.Trim(manifest), "#EXTM3U") {
		return api.Response{}, api.Fail(502, "The channel returned an invalid HLS playlist.")
	}
	original := manifest
	if capped {
		manifest, _, err = media.CapPlaylist(manifest, cap, root, "channel")
		if err != nil {
			var refusal *media.CapError
			if errors.As(err, &refusal) {
				return api.Response{}, api.Fail(refusal.Status, refusal.Message)
			}
			return api.Response{}, liveStreamError(err)
		}
	}
	rewritten, err := l.provider.RewriteManifest(manifest, upstream.Address, func(address string) string {
		binding.Address = address
		return media.WithCap(session.streamURL()+"&resource="+l.tokens.Seal(binding, r.Now()), cap, capped)
	})
	if err != nil {
		return api.Response{}, liveStreamError(err)
	}
	profile, err := l.authorizeViewer(ctx, session, false)
	if err != nil {
		return api.Response{}, liveStreamError(err)
	}
	if root && r.HTTP.Method == http.MethodGet && upstream.Status == http.StatusOK {
		l.startArchive(session, profile, upstream, original)
	}
	return api.Response{Status: 200, Payload: []byte(rewritten), ContentType: playlistType, CacheControl: liveCacheControl}, nil
}

func (l *liveRoutes) liveMedia(ctx context.Context, r *api.Request, session *liveSession, upstream livetv.Result, done func()) api.Response {
	return api.Response{Status: upstream.Status, ContentType: upstream.Type(), CacheControl: liveCacheControl,
		Stream: func(w http.ResponseWriter, status int) {
			defer done()
			for _, key := range []string{"Content-Length", "Content-Range", "Accept-Ranges"} {
				if value := upstream.Headers.Get(key); value != "" {
					w.Header().Set(key, value)
				}
			}
			w.WriteHeader(status)
			if r.HTTP.Method == http.MethodHead {
				return
			}
			streamVerifiedLive(w, upstream.Body, func() error { return l.authorize(ctx, session, false) })
		}}
}

func liveStreamError(err error) error {
	var refusal *api.Error
	if errors.As(err, &refusal) {
		return refusal
	}
	return api.Fail(502, "The channel could not be opened. Check the source or try again.")
}
