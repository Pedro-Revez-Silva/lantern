package routes

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/mediaproc"
	"lantern/internal/vod"
)

const (
	vodCaptionTracks     = 8
	vodCaptionBytes      = 96 * 1048576
	vodCaptionExtraction = 180 * time.Second
	vodCaptionIndexTime  = 30 * time.Second
)

type vodCaptionChoice struct {
	stream    int
	format    vod.BitmapFormat
	selection vod.BitmapSelection
	origin    int64
	canvas    *vod.BitmapSize
}

type vodCaptionLoad func(context.Context, func() bool) (*vod.BitmapTrack, error)

type vodCaptionEntry struct {
	vodPreparation
	ctx     context.Context
	load    vodCaptionLoad
	key     string
	done    chan struct{}
	track   *vod.BitmapTrack
	err     error
	readers int
}

type vodCaptionIndexes struct {
	mu       sync.Mutex
	life     context.Context
	run      func(func()) bool
	entries  map[string]*vodCaptionEntry
	order    []*vodCaptionEntry
	queue    []*vodCaptionEntry
	loading  bool
	bytes    int
	tracks   int
	maximum  int
	perTrack int
}

func newVODCaptionIndexes(life context.Context, run func(func()) bool) *vodCaptionIndexes {
	return &vodCaptionIndexes{life: life, run: run, entries: make(map[string]*vodCaptionEntry),
		tracks: vodCaptionTracks, maximum: vodCaptionBytes, perTrack: vod.BitmapIndexBytes}
}

func chooseVODCaption(input startInput, streams []any, video any, duration float64, formatStart any, reviewed *vodRangeSource) (*vodCaptionChoice, error) {
	var selected any
	for _, stream := range streams {
		if vod.JSEqual(vod.Optional(stream, "index"), float64(*input.burnIn)) &&
			vod.JSEqual(vod.Optional(stream, "codec_type"), "subtitle") {
			selected = stream
			break
		}
	}
	if selected == nil {
		return nil, api.Fail(400, "Choose a caption track in this file.")
	}
	allowed := reviewedBitmapCapability(selected, video, duration, formatStart, reviewed)
	if allowed == nil {
		return nil, api.Fail(400, "This caption track is shown as text. Choose it as a caption instead.")
	}
	if !allowed.Available {
		return nil, api.Fail(409, allowed.Reason)
	}
	choice := &vodCaptionChoice{stream: *input.burnIn, format: vod.BitmapPGS, selection: vod.BitmapAll}
	if input.burnInMode != nil {
		choice.selection = vod.BitmapSelection(*input.burnInMode)
	}
	switch vod.Optional(selected, "codec_name") {
	case vod.DVDCodec:
		choice.format = vod.BitmapDVD
		width, height := api.Number(vod.Optional(selected, "width")), api.Number(vod.Optional(selected, "height"))
		if width > 0 && height > 0 {
			choice.canvas = &vod.BitmapSize{Width: int(width), Height: int(height)}
		}
	case vod.DVBCodec:
		if choice.selection == vod.BitmapForced {
			return nil, api.Fail(409, vod.DVBForcedRefusal)
		}
		choice.format = vod.BitmapDVB
		origin, ok := vod.DVBOriginTicks(formatStart)
		if !ok {
			return nil, api.Fail(409, choice.format.RefusalPrefix()+": the source clock origin is unknown.")
		}
		choice.origin = int64(origin)
	}
	return choice, nil
}

func checkVODCaption(track *vod.BitmapTrack, choice vodCaptionChoice, video any) error {
	width, height := track.Size()
	if (choice.format != vod.BitmapPGS || track.HasScreens()) &&
		(float64(width) != api.Number(vod.Optional(video, "width")) || float64(height) != api.Number(vod.Optional(video, "height"))) {
		name := "canvas"
		if choice.format == vod.BitmapDVB {
			name = "display size"
		}
		return api.Fail(409, choice.format.RefusalPrefix()+": the caption "+name+" does not match the video picture.")
	}
	if choice.selection == vod.BitmapForced && track.ForcedObjects() == 0 {
		return api.Fail(409, "This caption track marks none of its captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off.")
	}
	return nil
}

type vodCaptionLease struct {
	indexes *vodCaptionIndexes
	entry   *vodCaptionEntry
	release func()
}

func (l *vodCaptionLease) hold() func() {
	c := l.indexes
	c.mu.Lock()
	l.entry.readers++
	c.mu.Unlock()
	return func() {
		c.mu.Lock()
		l.entry.readers--
		c.mu.Unlock()
	}
}

func (c *vodCaptionIndexes) retireLocked(i int) {
	entry := c.order[i]
	if entry.track != nil {
		c.bytes -= entry.track.Bytes()
	}
	delete(c.entries, entry.key)
	c.order = slices.Delete(c.order, i, i+1)
}

func (c *vodCaptionIndexes) evictLocked(tracks, memory int) bool {
	for i := 0; i < len(c.order) && (len(c.order) > tracks || c.bytes+memory > c.maximum); {
		if entry := c.order[i]; entry.track != nil && entry.readers == 0 {
			c.retireLocked(i)
		} else {
			i++
		}
	}
	return len(c.order) <= tracks && c.bytes+memory <= c.maximum
}

func (c *vodCaptionIndexes) acquire(ctx context.Context, key string, load vodCaptionLoad) (*vodCaptionLease, error) {
	c.mu.Lock()
	if c.life.Err() != nil || ctx.Err() != nil {
		c.mu.Unlock()
		return nil, api.Fail(499, mediaproc.MessageCancelled)
	}
	entry := c.entries[key]
	if entry == nil {
		if !c.evictLocked(c.tracks-1, 0) {
			c.mu.Unlock()
			return nil, api.Fail(503, "The caption index queue is full. Retry shortly.")
		}
		if !c.loading {
			if !c.run(c.loadQueued) {
				c.mu.Unlock()
				return nil, api.Fail(499, messageServerStopping)
			}
			c.loading = true
		}
		work, cancel := context.WithCancel(c.life)
		entry = &vodCaptionEntry{vodPreparation: newVODPreparation(cancel), key: key, done: make(chan struct{}), ctx: work, load: load}
		c.entries[key] = entry
		c.order = append(c.order, entry)
		c.queue = append(c.queue, entry)
	} else {
		i := slices.Index(c.order, entry)
		c.order = append(slices.Delete(c.order, i, i+1), entry)
	}
	entry.readers++
	if entry.cancel != nil {
		waiter := entry.join(ctx)
		defer func() {
			c.mu.Lock()
			defer c.mu.Unlock()
			delete(entry.waiters, waiter)
			if entry.cancel != nil {
				c.wantedLocked(entry)
			}
		}()
	}
	c.mu.Unlock()

	lease := &vodCaptionLease{indexes: c, entry: entry}
	lease.release = sync.OnceFunc(func() {
		c.mu.Lock()
		entry.readers--
		c.mu.Unlock()
	})
	select {
	case <-ctx.Done():
		lease.release()
		return nil, api.Fail(499, mediaproc.MessageCancelled)
	case <-entry.done:
		if entry.err != nil {
			lease.release()
			return nil, entry.err
		}
		return lease, nil
	}
}

func (c *vodCaptionIndexes) wantedLocked(entry *vodCaptionEntry) bool {
	if entry.ctx.Err() == nil && entry.wanted() {
		return true
	}
	entry.cancel()
	if c.entries[entry.key] == entry {
		c.retireLocked(slices.Index(c.order, entry))
	}
	if i := slices.Index(c.queue, entry); i >= 0 {
		c.queue = slices.Delete(c.queue, i, i+1)
		entry.finish(nil, api.Fail(499, mediaproc.MessageCancelled))
	}
	return false
}

func (entry *vodCaptionEntry) finish(track *vod.BitmapTrack, err error) {
	entry.cancel()
	entry.cancel = nil
	entry.load = nil
	entry.track, entry.err = track, err
	close(entry.done)
}

func (c *vodCaptionIndexes) loadQueued() {
	for {
		c.mu.Lock()
		if len(c.queue) == 0 {
			c.loading = false
			c.mu.Unlock()
			return
		}
		entry := c.queue[0]
		c.queue = slices.Delete(c.queue, 0, 1)
		c.mu.Unlock()
		c.load(entry)
	}
}

func (c *vodCaptionIndexes) load(entry *vodCaptionEntry) {
	check := func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		return entry.cancel != nil && c.wantedLocked(entry)
	}
	var track *vod.BitmapTrack
	var err error
	c.mu.Lock()
	switch {
	case !c.wantedLocked(entry):
		err = api.Fail(499, mediaproc.MessageCancelled)
	case !c.evictLocked(c.tracks, c.perTrack):
		err = api.Fail(503, "The caption index memory budget is busy. Retry shortly.")
	}
	c.mu.Unlock()
	if err == nil {
		track, err = entry.load(entry.ctx, check)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.wantedLocked(entry) {
		track, err = nil, api.Fail(499, mediaproc.MessageCancelled)
	} else if err != nil {
		c.retireLocked(slices.Index(c.order, entry))
	} else {
		c.bytes += track.Bytes()
	}
	entry.finish(track, err)
}

func (choice vodCaptionChoice) key(fingerprint string) string {
	key := fingerprint + "|" + strconv.Itoa(choice.stream)
	switch choice.format {
	case vod.BitmapDVD:
		return "dvd|" + key
	case vod.BitmapDVB:
		return "dvb|" + key + "|" + strconv.FormatInt(choice.origin, 10)
	default:
		return key
	}
}

func (v vodRoutes) loadCaptions(ctx context.Context, ref sourceRef, fingerprint string, choice vodCaptionChoice) (*vodCaptionLease, error) {
	return v.captions.acquire(ctx, choice.key(fingerprint), func(ctx context.Context, check func() bool) (*vod.BitmapTrack, error) {
		data, err := v.extractCaptions(ctx, ref, fingerprint, choice, check)
		if err != nil {
			return nil, err
		}
		parseContext, cancel := context.WithTimeout(ctx, vodCaptionIndexTime)
		defer cancel()
		var track *vod.BitmapTrack
		switch choice.format {
		case vod.BitmapDVD:
			track, err = vod.IndexDVD(parseContext, data, vod.BitmapIndexBytes, choice.canvas)
		case vod.BitmapDVB:
			track, err = vod.IndexDVB(parseContext, data, choice.origin, vod.BitmapIndexBytes)
		default:
			track, err = vod.IndexPGS(parseContext, data, vod.BitmapIndexBytes)
		}
		if parseContext.Err() == context.DeadlineExceeded {
			return nil, api.Fail(503, "Preparing these burned-in captions took too long. Choose another caption.")
		}
		if ctx.Err() != nil {
			return nil, api.Fail(499, mediaproc.MessageCancelled)
		}
		return track, mapped(err)
	})
}

func (v vodRoutes) extractCaptions(ctx context.Context, ref sourceRef, fingerprint string, choice vodCaptionChoice, check func() bool) ([]byte, error) {
	limit := min(int64(choice.format.TrackBytes()), v.cache.maximum/4)
	allowance := vod.RenderAllowance(float64(limit))
	args, err := vod.BitmapExtractionArgs(choice.format, choice.stream)
	if err != nil {
		return nil, vodProcessError(err)
	}
	argv, err := vod.FFmpegArgs(vod.RenderArgs(args, nil))
	if err != nil {
		return nil, vodProcessError(err)
	}
	prefix := choice.format.RefusalPrefix()
	if !check() {
		return nil, api.Fail(499, mediaproc.MessageCancelled)
	}
	resources := []api.ClaimResource{ref.scope()}
	claim, err := v.kernel.AcquireIOClaim(ctx, "cache", resources)
	if err != nil {
		return nil, err
	}
	defer claim.Release()
	readContext, cancel := v.kernel.WithCancellation(ctx, claim.Context())
	defer cancel()
	verify := func() error {
		if !check() {
			return api.Fail(499, mediaproc.MessageCancelled)
		}
		return v.kernel.BackgroundRead(readContext, func(scope *api.Background) error {
			if err := claim.CheckBackground(scope); err != nil {
				return err
			}
			return v.verifySource(scope, ref)
		})
	}
	key := choice.format.TrackKey() + "|" + fingerprint + "|" + strconv.Itoa(choice.stream)
	hash := sha256.Sum256([]byte(key))
	handle, err := v.cache.get(readContext, cacheRequest{
		hash: hex.EncodeToString(hash[:]), extension: "sup", estimate: float64(allowance), check: verify,
		owner: &CacheSourceOwner{Resources: resources, Verify: func(ctx context.Context) error {
			return v.kernel.BackgroundRead(ctx, func(scope *api.Background) error { return v.verifySource(scope, ref) })
		}},
		build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
			source, err := v.openSource(ctx, v.kernel, ref)
			if err != nil {
				return err
			}
			defer source.Close()
			if _, err := v.runner.Run(ctx, slot, mediaproc.Job{Program: mediaproc.FFmpeg, Args: argv,
				Inputs: []mediaproc.Input{mediaproc.Source(source)}, Timeout: vodCaptionExtraction, MaxOutput: probeOutput,
				Destination: &mediaproc.Destination{File: partial, Maximum: allowance}}); err != nil {
				return err
			}
			info, err := partial.Stat()
			if err != nil {
				return err
			}
			if info.Size() == 0 {
				return api.Fail(409, prefix+": the caption track is empty.")
			}
			return nil
		},
	})
	if err != nil {
		switch message := err.Error(); {
		case strings.Contains(message, "allowance") || strings.Contains(message, "could not fit"):
			return nil, api.Fail(409, prefix+": the caption track is too large.")
		case strings.Contains(message, "too slow"):
			return nil, api.Fail(503, "Preparing these burned-in captions took too long. Choose another caption.")
		default:
			return nil, vodProcessError(err)
		}
	}
	defer handle.Close()
	body := handle.body()
	if body.end > min(allowance, vod.BitmapIndexBytes) {
		return nil, api.Fail(409, prefix+": the caption index exceeds its memory budget.")
	}
	data := make([]byte, body.end)
	for body.position < body.end {
		if err := readContext.Err(); err != nil {
			return nil, api.Fail(499, mediaproc.MessageCancelled)
		}
		position := body.position
		chunk, err := body.next()
		if err != nil {
			return nil, err
		}
		copy(data[position:], chunk)
	}
	if err := verify(); err != nil {
		return nil, err
	}
	return data, nil
}
