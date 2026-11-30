package routes

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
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
	starts    int64
	ends      int64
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
}

func (m *liveRegistry) claimCapture(ctx context.Context, source liveSource, check func(context.Context) error) (*liveSlot, func(), error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.life == nil || m.life.Err() != nil || ctx.Err() != nil {
		return nil, nil, api.Fail(499, "Recording stopped.")
	}
	for _, viewer := range m.sessions {
		m.expiredLocked(viewer, m.kernel.Now())
	}
	slot, err := m.acquireSlotLocked(source)
	if err != nil {
		return nil, nil, err
	}
	if slot.captures == nil {
		slot.captures = map[*captureHolder]bool{}
	}
	holder := &captureHolder{ctx: ctx, check: check}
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
	if err == nil && (sample || revision != r.source.revision) {
		err = api.Fail(409, captureSourceChanged)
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
	suffix := ""
	switch mode := jsstring.Trim(l.env.tv.VideoMode); mode {
	case "", "adaptive":
	case "copy":
		suffix += ":video-mode=copy"
	default:
		suffix += ":video-mode=invalid-" + digestText(l.env.tv.VideoMode)
	}
	if source.group.ID != "" {
		suffix += ":tuner-group=" + source.group.ID
	}
	return digestText(l.catalog.signature + ":" + source.channel + ":" + origin + suffix)
}

func (r *captureRun) resolveSource(ctx context.Context) error {
	l := r.live
	if err := l.checkOwner(); err != nil {
		return err
	}
	if l.viewers.policyErr != nil {
		return api.Fail(503, tvInvalidGroups)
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
	r.source = l.providerSource(item, revision)
	if l.recordingBinding(item, r.source) != r.binding {
		return api.Fail(409, captureSourceChanged)
	}
	if livetv.RawTS.MatchString(r.source.address) {
		return api.Fail(503, "Native MPEG-TS recording is unavailable in the Go tuner owner.")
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
	slot, release, err := r.live.viewers.claimCapture(ctx, r.source, r.check)
	if err != nil {
		return nil, nil, err
	}
	err = r.checkAdmission(ctx)
	if err == nil {
		err = r.guideAdmission(ctx)
	}
	if err != nil {
		release()
		return nil, nil, err
	}
	return slot, release, nil
}

func (r *captureRun) capture(ctx context.Context) error {
	slot, release, err := r.admit(ctx)
	if err != nil {
		return err
	}
	defer release()
	source := captureProvider{run: r, slot: slot}
	root, text, err := source.read(ctx, r.source.address, nil, true)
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
	for r.kernel.Now() < r.ends+8000 {
		added, ended, err := r.captureTracks(ctx, source, root, tracks)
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
		if now-last > 30000 && now < r.ends {
			return api.Fail(502, "The source stopped providing new recording fragments.")
		}
		if err := captureDelay(ctx, 500*time.Millisecond); err != nil {
			return err
		}
	}
	return r.check(ctx)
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
	run  *captureRun
	slot *liveSlot
}

func (p captureProvider) read(ctx context.Context, target string, span *dvr.Range, root bool) (*url.URL, string, error) {
	address, data, err := p.fetch(ctx, target, span, root)
	return address, jsstring.Decode(data), err
}

func (p captureProvider) fetch(ctx context.Context, target string, span *dvr.Range, root bool) (*url.URL, []byte, error) {
	r := p.run
	if err := r.check(ctx); err != nil {
		return nil, nil, err
	}
	byteRange := ""
	if span != nil {
		byteRange = fmt.Sprintf("bytes=%d-%d", span.Offset, span.Offset+span.Length-1)
	}
	resource := livetv.Resource{Address: target, Range: byteRange, Root: root}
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
			message := "A recording resource is unavailable or does not support its byte range."
			if root {
				message = "The recording source is unavailable."
			}
			return result, nil, api.Fail(502, message)
		}
		var limit int64 = media.ArchiveAssetLimit
		if root {
			if nativeStreamType.MatchString(result.Type()) {
				return result, nil, api.Fail(503, "Native MPEG-TS recording is unavailable in the Go tuner owner.")
			}
			limit = dvr.MaxPlaylist
		}
		bytes, err := livetv.ReadBounded(result.Body, limit)
		if err == nil && span != nil && int64(len(bytes)) != span.Length {
			err = api.Fail(502, "A recording resource returned an incomplete byte range.")
		}
		return result, bytes, err
	}
	result, data, err := read(true)
	var refusal *api.Error
	if !root && errors.As(err, &refusal) && refusal.Status == 400 && strings.Contains(refusal.Message, "size limit") {
		result, data, err = read(false)
	}
	if err == nil {
		err = r.check(ctx)
	}
	return result.Address, data, err
}

func (p captureProvider) asset(ctx context.Context, base *url.URL, resource dvr.Resource) ([]byte, error) {
	target, err := livetv.Resolve(resource.URI, base)
	if err != nil {
		return nil, err
	}
	_, bytes, err := p.fetch(ctx, target.String(), resource.Range, false)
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

func (r *captureRun) captureTracks(ctx context.Context, source captureProvider, root *url.URL, tracks []dvr.Track) (added, ended bool, err error) {
	ended = true
	for i, track := range tracks {
		target, err := livetv.Resolve(track.URI, root)
		if err != nil {
			return false, false, err
		}
		_, text, err := source.read(ctx, target.String(), nil, false)
		if err != nil {
			return false, false, err
		}
		parts, done, err := dvr.Parts(text)
		if err != nil {
			return false, false, err
		}
		ended = ended && done
		for _, part := range parts {
			if part.At != nil && (*part.At < float64(r.starts) || *part.At+part.Duration*1000 > float64(r.ends)) ||
				part.At == nil && r.kernel.Now() > r.ends {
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
