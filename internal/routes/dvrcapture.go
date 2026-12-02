package routes

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"net/url"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/dvr"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/media"
)

const (
	captureSourceChanged = "The recording source changed. Schedule it again after reviewing the source."
	captureLeaseChanged  = "The recording lease changed."
	captureFragmentLimit = "The recording fragment is unavailable under the current content limits."
)

type captureRun struct {
	kernel    *api.Kernel
	live      *liveRoutes
	archive   *media.ArchiveWriter
	recording string
	token     string
	run       string
	channel   string
	starts    float64
	ends      float64
	binding   string
	source    liveSource
	media     *api.Claim
	identity  string
	after     <-chan struct{}
	admitted  chan struct{}
}

type captureHolder struct {
	ctx   context.Context
	check func(context.Context) error
	ends  float64
}

func (r *captureRun) claimCaptureLocked(ctx context.Context) (*liveSlot, func(), error) {
	m := r.live.viewers
	if m.life == nil || m.life.Err() != nil || ctx.Err() != nil {
		return nil, nil, api.Fail(499, "Recording stopped.")
	}
	if err := r.checkAdmission(ctx); err != nil {
		return nil, nil, err
	}
	slot, err := m.acquireSlotLocked(r.source)
	if err != nil {
		return nil, nil, err
	}
	if slot.captures == nil {
		slot.captures = map[*captureHolder]bool{}
	}
	holder := &captureHolder{ctx: ctx, check: r.check, ends: r.ends}
	slot.captures[holder] = true
	return slot, func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		delete(slot.captures, holder)
		m.releaseSlotLocked(slot)
	}, nil
}

func captureOwner(b *api.Background, profile string) (api.Profile, error) {
	actor, found, err := b.LiveProfile(profile)
	switch {
	case err != nil:
		return actor, err
	case !found:
		return actor, api.Fail(403, "The recording owner is unavailable.")
	case !actor.CanRecord:
		return actor, api.Fail(403, "Recording is disabled for this profile or household.")
	}
	return actor, nil
}

func (r *captureRun) owner(b *api.Background) (api.Profile, error) {
	var profile string
	err := b.QueryRow(`SELECT profile_id FROM dvr_recordings WHERE id=? AND state='recording'
		AND lease_owner=? AND lease_until>=? AND channel_id=? AND source_key=?`,
		r.recording, r.token, b.Now(), r.channel, r.binding).Scan(&profile)
	if errors.Is(err, sql.ErrNoRows) {
		return api.Profile{}, api.Fail(409, captureLeaseChanged)
	}
	if err != nil {
		return api.Profile{}, err
	}
	if err := r.media.CheckBackground(b); err != nil {
		return api.Profile{}, err
	}
	return captureOwner(b, profile)
}

func (r *captureRun) authority(b *api.Background) (api.Profile, error) {
	if err := r.live.checkOwner(); err != nil {
		return api.Profile{}, err
	}
	actor, err := r.owner(b)
	if err != nil {
		return actor, err
	}
	sample, err := r.live.checkScope(&b.As(actor).Scope, r.channel)
	if err != nil {
		return actor, err
	}
	revision, err := liveCatalogRevision(b)
	if err == nil && (sample || !r.live.matchesPlaybackSource(r.live.catalog.knownPlaybackCatalog(revision), r.source)) {
		err = api.Fail(409, captureSourceChanged)
	}
	if err == nil && r.source.programme != 0 {
		err = r.live.verifyRecordingProgramme(b, r.source)
		if err != nil {
			var unavailable *api.Error
			if errors.As(err, &unavailable) && unavailable.Status == 409 {
				err = api.Fail(409, captureSourceChanged)
			}
		}
	}
	return actor, err
}

func (r *captureRun) check(ctx context.Context) error {
	if ctx.Err() != nil {
		return api.Fail(499, "Recording stopped.")
	}
	return r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		_, err := r.authority(b)
		return err
	})
}

func (l *liveRoutes) recordingBinding(item tvLoadedChannel, source liveSource) string {
	origin := item.URL.Scheme + "://" + item.URL.Host
	return digestText(l.catalog.signature + ":" + source.channel + ":" + origin + l.providerBinding(source.channel, source.group.ID))
}

func (l *liveRoutes) providerBinding(channel, group string) string {
	suffix := ""
	switch mode := jsstring.Trim(l.env.tv.VideoMode); mode {
	case "", "adaptive":
	case "copy":
		suffix += ":video-mode=copy"
	default:
		suffix += ":video-mode=invalid-" + digestText(l.env.tv.VideoMode)
	}
	if group != "" {
		suffix += ":tuner-group=" + group
	}
	return suffix + l.catalog.selection.binding(channel)
}

func (l *liveRoutes) verifyRecordingProgramme(q recordingQueries, source liveSource) error {
	if l.catalog.selection.problem != "" {
		return api.Fail(503, tvInvalidProgrammeSelection)
	}
	if entry, found := l.catalog.selection.entries[source.channel]; found {
		return verifyTVProgramme(q, source.channel, source.address, entry)
	}
	return nil
}

func (r *captureRun) resolveSource(ctx context.Context) error {
	l := r.live
	if err := l.checkOwner(); err != nil {
		return err
	}
	if l.viewers.policyErr != nil {
		return api.Fail(503, tvInvalidGroups)
	}
	if l.catalog.selection.problem != "" {
		return api.Fail(503, tvInvalidProgrammeSelection)
	}
	if l.catalog.publishesGuide {
		err := l.catalog.refresh(ctx, false, func(work func(*api.Writing) error) error {
			return r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				actor, err := r.owner(b)
				if err != nil {
					return err
				}
				return work(b.As(actor))
			})
		})
		if err != nil {
			return err
		}
	}
	var revision string
	err := r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		actor, err := r.owner(b)
		if err != nil {
			return err
		}
		if _, err := l.checkScope(&b.As(actor).Scope, r.channel); err != nil {
			return err
		}
		revision, err = liveCatalogRevision(b)
		return err
	})
	if err != nil {
		return err
	}
	item := l.catalog.playbackChannel(ctx, r.channel, revision)
	if item.URL == nil {
		return api.Fail(409, captureSourceChanged)
	}
	r.source = l.providerSource(item)
	if l.recordingBinding(item, r.source) != r.binding {
		return api.Fail(409, captureSourceChanged)
	}

	return nil
}

func (r *captureRun) initialiseArchive(ctx context.Context) error {
	err := r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		if _, err := r.authority(b); err != nil {
			return err
		}
		row, err := firstRow(b, "SELECT value FROM settings WHERE key='recording_storage_id'")
		r.identity, _ = row["value"].Text()
		return err
	})
	if err != nil {
		return err
	}
	if r.identity == "" {
		err := r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
			if _, err := r.authority(b); err != nil {
				return err
			}
			_, err := b.Exec("INSERT OR IGNORE INTO settings VALUES ('recording_storage_id',?)", newID())
			if err != nil {
				return err
			}
			return b.QueryRow("SELECT value FROM settings WHERE key='recording_storage_id'").Scan(&r.identity)
		})
		if err != nil {
			return err
		}
	}
	err = r.archive.Initialize(r.live.env.media, r.identity)
	var refusal *media.Refusal
	if errors.As(err, &refusal) {
		return api.Fail(refusal.Status, refusal.Message)
	}
	return err
}

func (r *captureRun) admit(ctx context.Context) (*liveSlot, func(), error) {
	if r.after != nil {
		<-r.after
	}
	if r.admitted != nil {
		defer close(r.admitted)
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if err := r.resolveSource(ctx); err != nil {
		return nil, nil, err
	}
	if err := r.checkAdmission(ctx); err != nil {
		return nil, nil, err
	}
	if err := r.guideAdmission(ctx); err != nil {
		return nil, nil, err
	}
	if err := r.episodeAdmission(ctx); err != nil {
		return nil, nil, err
	}
	if err := r.live.viewers.retryTransport(ctx, r.source, false); err != nil {
		return nil, nil, err
	}
	slot, release, err := r.tunerAdmission(ctx)
	if err != nil {
		var refusal *api.Error
		if errors.As(err, &refusal) && refusal.Status == 403 {
			if current := r.guideAdmission(ctx); current != nil {
				return nil, nil, current
			}
			if current := r.episodeAdmission(ctx); current != nil {
				return nil, nil, current
			}
		}
		return nil, nil, err
	}
	err = r.checkAdmission(ctx)
	if err == nil {
		err = r.guideAdmission(ctx)
	}
	if err == nil {
		err = r.episodeAdmission(ctx)
	}
	if err != nil {
		release()
		return nil, nil, err
	}
	return slot, release, nil
}

func (r *captureRun) capture(ctx context.Context) error {
	window := r.ends + 8000 - float64(r.kernel.Now())
	work, stop := ctx, func() {}
	if window < float64(math.MaxInt64/time.Millisecond) {
		work, stop = context.WithTimeout(ctx, time.Duration(max(0, window)*float64(time.Millisecond)))
	}
	defer stop()
	err := r.captureWithinWindow(work, ctx)
	if work.Err() == context.DeadlineExceeded && ctx.Err() == nil && captureCancelled(err) {
		return errCaptureWindowElapsed
	}
	return err
}

func (r *captureRun) captureWithinWindow(ctx, parent context.Context) error {
	slot, release, err := r.admit(ctx)
	if err != nil {
		return err
	}
	defer release()
	source := captureProvider{run: r, slot: slot}
	root, text, err := source.open(ctx)
	if err != nil {
		return err
	}
	if err := r.initialiseArchive(ctx); err != nil {
		return err
	}
	tracks, err := dvr.Tracks(text, root.String())
	if err != nil {
		return err
	}
	if err := r.publishTracks(ctx, tracks); err != nil {
		return err
	}
	last := r.kernel.Now()
	for float64(r.kernel.Now()) < r.ends+8000 {
		added, ended, err := r.captureTracks(ctx, source, root, tracks, text)
		text = ""
		if err != nil {
			return err
		}
		if ended {
			return nil
		}
		now := r.kernel.Now()
		if added {
			last = now
		}
		if now-last > 30000 && float64(now) < r.ends {
			return api.Fail(502, "The source stopped providing new recording fragments.")
		}
		if err := captureDelay(ctx, 500*time.Millisecond); err != nil {
			if ctx.Err() != context.DeadlineExceeded || parent.Err() != nil {
				return err
			}
			break
		}
	}
	return r.check(parent)
}

func captureDelay(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return api.Fail(499, "Recording stopped.")
	case <-timer.C:
		return nil
	}
}

type captureProvider struct {
	run       *captureRun
	slot      *liveSlot
	transport *liveTransport
}

func (p *captureProvider) open(ctx context.Context) (*url.URL, string, error) {
	r := p.run
	live := r.live
	if output := live.currentTransport(p.slot); output != nil {
		return p.openTransport(ctx, output)
	}
	if rawURL(r.source) {
		output, _, err := live.beginTransport(p.slot, live.fetchTransport(r.source, p.slot))
		if err != nil {
			return nil, "", err
		}
		return p.openTransport(ctx, output)
	}
	address, err := livetv.Resolve(r.source.address, nil)
	if err != nil {
		return nil, "", err
	}
	if !strings.HasSuffix(strings.ToLower(address.Path), ".m3u8") {
		finish, err := live.beginDiscovery(ctx, ctx, p.slot)
		if err != nil {
			return nil, "", err
		}
		defer finish()
		if output := live.currentTransport(p.slot); output != nil {
			return p.openTransport(ctx, output)
		}
	}
	return p.openProvider(ctx)
}

func (p *captureProvider) openProvider(ctx context.Context) (*url.URL, string, error) {
	r := p.run
	if err := r.check(ctx); err != nil {
		return nil, "", err
	}
	work, cancel := context.WithCancel(p.slot.ctx)
	stop := context.AfterFunc(ctx, cancel)
	resource := livetv.Resource{Address: r.source.address, Root: true}
	result, err := r.live.viewers.pool.Open(work, p.slot.ctx, p.slot.id, resource, func(work context.Context) (livetv.Result, error) {
		return r.live.provider.Fetch(work, r.source.address, "", func() error { return r.live.checkSlot(work, p.slot) })
	})
	if err != nil {
		stop()
		cancel()
		if refusal := r.check(ctx); refusal != nil {
			return nil, "", refusal
		}
		return nil, "", err
	}
	done := func() { stop(); cancel(); _ = result.Body.Close() }
	if err := r.check(ctx); err != nil {
		done()
		return nil, "", err
	}
	if result.Status < 200 || result.Status >= 300 {
		done()
		return nil, "", api.Fail(502, "The recording source is unavailable.")
	}
	if r.source.programme != 0 && (result.Manifest() || !nativeStreamType.MatchString(result.Type())) {
		done()
		return nil, "", api.Fail(409, tvProgrammeProvider)
	}
	if nativeStreamType.MatchString(result.Type()) {
		if result.Encoded() {
			done()
			return nil, "", api.Fail(502, "The recording source is unavailable.")
		}
		stop()
		output, started, err := r.live.beginTransport(p.slot, func(context.Context) (livetv.Result, func(), error) {
			return result, done, nil
		})
		if !started {
			done()
		}
		if err != nil {
			return nil, "", err
		}
		return p.openTransport(ctx, output)
	}
	defer done()
	bytes, err := result.ReadBounded(dvr.MaxPlaylist)
	if err == nil {
		err = r.check(ctx)
	}
	return result.Address, jsstring.Decode(bytes), err
}

func (p *captureProvider) openTransport(ctx context.Context, output *liveTransport) (*url.URL, string, error) {
	p.transport = output
	return p.read(ctx, "master.m3u8", nil)
}

func (p captureProvider) resolve(target string, base *url.URL) (*url.URL, error) {
	if p.transport == nil {
		return livetv.Resolve(target, base)
	}
	if !validTransportResource(target) {
		return nil, api.Fail(502, "Invalid native recording resource.")
	}
	return &url.URL{Path: target}, nil
}

func (p captureProvider) read(ctx context.Context, target string, span *dvr.Range) (*url.URL, string, error) {
	address, data, err := p.fetch(ctx, target, span)
	return address, jsstring.Decode(data), err
}

func (p captureProvider) fetch(ctx context.Context, target string, span *dvr.Range) (*url.URL, []byte, error) {
	r := p.run
	if err := r.check(ctx); err != nil {
		return nil, nil, err
	}
	if p.transport != nil {
		if !validTransportResource(target) {
			return nil, nil, api.Fail(502, "Invalid native recording resource.")
		}
		data, err := p.transport.read(ctx, target)
		if err == nil {
			err = r.check(ctx)
		}
		return &url.URL{Path: target}, data, err
	}
	byteRange := ""
	if span != nil {
		byteRange = fmt.Sprintf("bytes=%d-%d", span.Offset, span.Offset+span.Length-1)
	}
	resource := livetv.Resource{Address: target, Range: byteRange}
	read := func(usePool bool) (livetv.Result, []byte, error) {
		var result livetv.Result
		var err error
		if usePool {
			result, err = r.live.viewers.pool.Open(ctx, p.slot.ctx, p.slot.id, resource, func(work context.Context) (livetv.Result, error) {
				return r.live.provider.Fetch(work, target, byteRange, func() error {
					return r.live.checkSlot(work, p.slot)
				})
			})
		} else {
			result, err = r.live.provider.Fetch(ctx, target, byteRange, func() error { return r.check(ctx) })
		}
		if err != nil {
			if check := r.check(ctx); check != nil {
				return result, nil, check
			}
			return result, nil, err
		}
		defer result.Body.Close()
		if err := r.check(ctx); err != nil {
			return result, nil, err
		}
		if result.Status < 200 || result.Status >= 300 || span != nil && result.Status != 206 {
			return result, nil, api.Fail(502, "A recording resource is unavailable or does not support its byte range.")
		}
		bytes, err := result.ReadBounded(media.ArchiveAssetLimit)
		if err == nil && span != nil && int64(len(bytes)) != span.Length {
			err = api.Fail(502, "A recording resource returned an incomplete byte range.")
		}
		return result, bytes, err
	}
	result, data, err := read(true)
	var refusal *api.Error
	if errors.As(err, &refusal) && refusal.Status == 400 && strings.Contains(refusal.Message, "size limit") {
		result, data, err = read(false)
	}
	if err == nil {
		err = r.check(ctx)
	}
	return result.Address, data, err
}

func (p captureProvider) asset(ctx context.Context, base *url.URL, resource dvr.Resource) ([]byte, error) {
	target, err := p.resolve(resource.URI, base)
	if err != nil {
		return nil, err
	}
	_, bytes, err := p.fetch(ctx, target.String(), resource.Range)
	return bytes, err
}

func (r *captureRun) publishTracks(ctx context.Context, tracks []dvr.Track) error {
	master := dvr.Master(r.recording, tracks)
	attrs := make([]string, len(tracks))
	for i, track := range tracks {
		bytes, err := jsjson.Marshal(track.Attributes)
		if err != nil {
			return err
		}
		attrs[i] = string(bytes)
	}
	return r.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		if _, err := r.authority(b); err != nil {
			return err
		}
		var prior sql.NullString
		if err := b.QueryRow("SELECT master FROM dvr_recordings WHERE id=?", r.recording).Scan(&prior); err != nil {
			return err
		}
		if prior.String != "" && prior.String != master {
			return api.Fail(409, "The source track layout changed. The previous recording is preserved.")
		}
		if _, err := b.Exec("UPDATE dvr_recordings SET master=? WHERE id=? AND lease_owner=?", master, r.recording, r.token); err != nil {
			return err
		}
		for i, track := range tracks {
			_, err := b.Exec("INSERT OR IGNORE INTO dvr_tracks VALUES (?,?,?,?,?)", dvr.TrackID(r.recording, i), r.recording, i, track.Kind, attrs[i])
			if err != nil {
				return err
			}
		}
		return nil
	})
}

func (r *captureRun) captureTracks(ctx context.Context, source captureProvider, root *url.URL, tracks []dvr.Track, initial string) (added, ended bool, err error) {
	ended = true
	for i, track := range tracks {
		target, err := source.resolve(track.URI, root)
		if err != nil {
			return false, false, err
		}
		var text string
		if initial != "" && target.String() == root.String() {
			text, initial = initial, ""
		} else {
			_, text, err = source.read(ctx, target.String(), nil)
			if err != nil {
				return false, false, err
			}
		}
		parts, done, err := dvr.Parts(text)
		if err != nil {
			return false, false, err
		}
		ended = ended && done
		for _, part := range parts {
			if part.At != nil && (*part.At < r.starts || *part.At+part.Duration*1000 > r.ends) ||
				part.At == nil && float64(r.kernel.Now()) > r.ends {
				continue
			}
			saved, err := r.capturePart(ctx, source, target, dvr.TrackID(r.recording, i), part)
			if err != nil {
				return false, false, err
			}
			added = added || saved
		}
	}
	return added, ended, nil
}
