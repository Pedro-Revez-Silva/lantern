package livetv

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/url"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsstring"
)

type RetainedAsset interface {
	Open() (io.ReadCloser, error)
	Remove() error
	Bytes() int64
}

type ArchiveStorage interface {
	Save(name string, data []byte, check func() error) (RetainedAsset, error)
	Release()
}

type ArchiveReadKind int

const (
	ArchiveResource ArchiveReadKind = iota
	ArchiveRoot
	ArchiveKey
)

type ProviderArchiveOptions struct {
	Seconds  int
	Address  string
	Final    *url.URL
	Manifest string
	Storage  ArchiveStorage
	Read     func(context.Context, string, ArchiveReadKind) (Result, error)
	Check    func(context.Context) error
	Probe    func(context.Context, []byte, bool, func() error) (string, error)
}

const (
	archiveMaxReaders  = 32
	archiveIdleMessage = "No eligible viewer remains for the pause buffer."
)

func IsArchiveIdle(err error) bool {
	var status *api.Error
	return errors.As(err, &status) && status.Status == 499 && status.Message == archiveIdleMessage
}

func ArchiveIdle() error { return api.Fail(499, archiveIdleMessage) }

type providerArchiveEntry struct {
	ShiftEntry
	asset   RetainedAsset
	readers int
	pruned  bool
}

type ProviderArchive struct {
	member          *providerMember
	acceptAudio     bool
	opt             ProviderArchiveOptions
	mu              sync.Mutex
	entries         []*providerArchiveEntry
	byName          map[string]*providerArchiveEntry
	master          string
	delay           float64
	readers         int
	total           int64
	ready           bool
	reason, message string
}

func NewProviderArchive(options ProviderArchiveOptions) *ProviderArchive {
	return &ProviderArchive{opt: options, byName: make(map[string]*providerArchiveEntry)}
}

func ProviderReservation(seconds int) int64 {
	span := int64(seconds) + 40
	return 1_500_000*span + (span+4)*4096 + 2*mp4MaxSegmentBytes + archiveMaxReaders*(64<<10)
}

func (a *ProviderArchive) boundsLocked() *ShiftBounds {
	if a.reason != "" || len(a.entries) < 3 {
		return nil
	}
	first, last := a.entries[0], a.entries[len(a.entries)-1]
	live := last.Start + last.Duration
	if live-first.Start <= max(shiftGuardSeconds, last.Duration) {
		return nil
	}
	return &ShiftBounds{Oldest: roundedShiftTime(first.Start), Live: roundedShiftTime(live)}
}

func (a *ProviderArchive) State() ShiftState {
	a.mu.Lock()
	defer a.mu.Unlock()
	return ShiftState{Bounds: a.boundsLocked(), Generation: 1, PresentationDelay: a.delay, Reason: a.reason, Message: a.message}
}

func (a *ProviderArchive) Facts() ShiftFacts {
	a.mu.Lock()
	defer a.mu.Unlock()
	facts := ShiftFacts{State: "off"}
	switch a.reason {
	case "", "starting":
		facts.State = "recording"
		facts.ReservedSeconds = a.opt.Seconds
	case "interrupted":
		facts.State = "interrupted"
	}
	if bounds := a.boundsLocked(); bounds != nil {
		facts.RetainedSeconds = int(bounds.Live - bounds.Oldest + 0.5)
	}
	for _, entry := range a.entries {
		facts.RetainedBytes += entry.asset.Bytes()
	}
	return facts
}

func (a *ProviderArchive) Snapshot(target ShiftTarget) (ShiftSnapshot, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	bounds := a.boundsLocked()
	if bounds == nil {
		return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
	}
	return a.snapshotLocked(target, *bounds)
}

func (a *ProviderArchive) snapshotLocked(target ShiftTarget, bounds ShiftBounds) (ShiftSnapshot, error) {
	entries := make([]ShiftEntry, len(a.entries))
	for i, entry := range a.entries {
		entries[i] = entry.ShiftEntry
	}
	return ProviderShiftSnapshot(entries, bounds, target, ShiftState{Generation: 1, PresentationDelay: a.delay}, a.master)
}

type archiveReader struct {
	io.ReadCloser
	once  sync.Once
	close func()
}

func (r *archiveReader) Close() error {
	var err error
	r.once.Do(func() {
		err = r.ReadCloser.Close()
		r.close()
	})
	return err
}

func (a *ProviderArchive) Segment(ctx context.Context, generation uint64, name string, head bool, verify func() error) (io.ReadCloser, error) {
	if err := verify(); err != nil {
		return nil, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	entry := a.byName[name]
	if a.reason != "" || generation != 1 || entry == nil {
		return nil, api.Fail(410, ShiftPruned)
	}
	if head {
		return nil, nil
	}
	if a.readers >= archiveMaxReaders {
		return nil, api.Fail(503, "Too many paused-range reads are in progress. Try again shortly.")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	file, err := entry.asset.Open()
	if err != nil {
		return nil, api.Fail(410, ShiftPruned)
	}
	a.readers++
	entry.readers++
	return &archiveReader{ReadCloser: file, close: func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.readers--
		entry.readers--
		if entry.pruned && entry.readers == 0 {
			a.removeLocked(entry)
		}
		if a.reason != "" && a.readers == 0 {
			a.opt.Storage.Release()
		}
	}}, nil
}

func (a *ProviderArchive) removeLocked(entry *providerArchiveEntry) {
	if entry.asset.Remove() == nil {
		a.total -= entry.asset.Bytes()
	}
}

func (a *ProviderArchive) dropLocked(entry *providerArchiveEntry) {
	entry.pruned = true
	delete(a.byName, entry.Name)
	if entry.readers == 0 {
		a.removeLocked(entry)
	}
}

func (a *ProviderArchive) finish(cause error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	switch {
	case IsArchiveIdle(cause), errors.Is(cause, context.Canceled):
		a.reason = "restart"
	case !a.ready && !archiveRuntimeError(cause):
		a.reason = "provider"
		a.message = "Pause and rewind are not available for this channel’s stream type: " + archiveErrorDetail(cause) + ". Live TV still works."
	default:
		a.reason = "interrupted"
		a.message = "The pause buffer for this channel was interrupted because " + archiveErrorDetail(cause) + ". Live TV continues."
	}
	for _, entry := range a.entries {
		a.dropLocked(entry)
	}
	a.entries = nil
	if a.readers == 0 {
		a.opt.Storage.Release()
	}
}

func archiveRuntimeError(cause error) bool {
	switch cause {
	case archiveRead, archiveTimeline, archiveConfig, archiveChanged, archiveMissed, archiveStalled, archiveStorage, archiveLimit, archiveWrap, mp4Config, mp4Timeline:
		return true
	}
	return false
}

func archiveErrorDetail(cause error) string {
	switch cause {
	case mp4Init:
		return string(archiveMapSize)
	case mp4Media:
		return "its fragmented MP4 segments are malformed or are not one clear H.264 and one AAC-LC track"
	case mp4Format:
		return string(archiveFormat)
	case mp4Encryption:
		return string(archiveEncrypted)
	case mp4Reference:
		return "its fragmented MP4 uses external data references or absolute data offsets"
	case mp4Edits:
		return "its fragmented MP4 edit lists are not one supported presentation offset per track"
	case mp4Config:
		return string(archiveConfig)
	case mp4Timeline:
		return string(archiveTimeline)
	case mp4Rate:
		return string(archiveRate)
	case mp4Keyframes:
		return "its segments do not each start with an independent keyframe"
	case mp4Timing:
		return "its video timestamps are not a valid, constant-rate decode and presentation order"
	case mp4Untruthful:
		return string(archiveUntruthful)
	}
	var safe providerArchiveError
	if errors.As(cause, &safe) {
		return safe.Error()
	}
	return string(archiveRead)
}

func (a *ProviderArchive) save(entry ShiftEntry, data []byte, delay float64, check func() error) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	reservation := ProviderReservation(a.opt.Seconds)
	estimate := int64((len(data)+4095)/4096) * 4096
	if a.total+estimate > reservation {
		return archiveLimit
	}
	if err := check(); err != nil {
		return err
	}
	asset, err := a.opt.Storage.Save(entry.Name, data, check)
	if err != nil {
		if refusal := check(); refusal != nil {
			return refusal
		}
		return archiveStorage
	}
	next := &providerArchiveEntry{ShiftEntry: entry, asset: asset}
	a.entries = append(a.entries, next)
	a.byName[entry.Name] = next
	a.delay = delay
	a.total += asset.Bytes()
	for len(a.entries) > 0 && (a.entries[0].Start < entry.Start+entry.Duration-float64(a.opt.Seconds)-0.001 ||
		a.total > reservation*4/5) {
		a.dropLocked(a.entries[0])
		a.entries[0] = nil
		a.entries = a.entries[1:]
	}
	if a.total > reservation {
		return archiveLimit
	}
	a.ready = a.ready || a.boundsLocked() != nil
	return nil
}

func (a *ProviderArchive) Run(ctx context.Context) {
	a.finish(a.sample(ctx))
}

func (a *ProviderArchive) sample(ctx context.Context) error {
	var master providerMaster
	initialText, initialURL := a.opt.Manifest, a.opt.Final
	mediaAddress, kind := a.opt.Address, ArchiveRoot
	if providerIsMaster(initialText) {
		var err error
		if a.member != nil {
			master = a.member.masters[a.member.index]
		} else {
			master, err = parseProviderMaster(initialText, initialURL)
		}
		if err != nil {
			return err
		}
		mediaAddress, kind = master.uri, ArchiveResource
		var data []byte
		data, initialURL, err = a.read(ctx, mediaAddress, kind, MaxManifest, false, false)
		if err != nil {
			return err
		}
		initialText = jsstring.Decode(data)
		if providerIsMaster(initialText) {
			return archiveTopology
		}
	}
	a.mu.Lock()
	a.master = master.playlist()
	a.mu.Unlock()
	playlist, err := parseProviderMedia(initialText, initialURL)
	if err != nil {
		return err
	}
	mediaFinal := initialURL.String()
	next, lastRoot, advanced := playlist.last().seq, time.Now(), time.Now()
	if a.member != nil {
		next, err = a.member.cohort.prepare(ctx, a.member.index, next)
		if err != nil {
			return err
		}
	}
	poll := time.Duration(playlist.target) * 500 * time.Millisecond
	stall := min(20*time.Second, time.Duration(playlist.target)*3*time.Second)
	history := providerIngest{archive: a, master: master, normalizer: fmp4Normalizer{presentationOrigin: a.member != nil}}
	for {
		for _, segment := range playlist.segments {
			if segment.seq < next {
				continue
			}
			if err := history.ingest(ctx, segment); err != nil {
				return err
			}
			next, advanced = segment.seq+1, time.Now()
		}
		timer := time.NewTimer(poll)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
		if master.uri != "" && time.Since(lastRoot) >= time.Duration(playlist.target)*time.Second {
			data, final, err := a.read(ctx, a.opt.Address, ArchiveRoot, MaxManifest, false, false)
			if err != nil {
				return err
			}
			if !a.sameRoot(jsstring.Decode(data), final, master) {
				return archiveChanged
			}
			lastRoot = time.Now()
		}
		data, final, err := a.read(ctx, mediaAddress, kind, MaxManifest, false, false)
		if err != nil {
			return err
		}
		if final.String() != mediaFinal {
			return archiveChanged
		}
		current, err := parseProviderMedia(jsstring.Decode(data), final)
		if err != nil {
			return err
		}
		if err := checkProviderUpdate(playlist, current, next); err != nil {
			return err
		}
		if current.last().seq < next && time.Since(advanced) > stall {
			return archiveStalled
		}
		playlist = current
	}
}

func (a *ProviderArchive) sameRoot(text string, base *url.URL, master providerMaster) bool {
	if a.member == nil {
		again, err := parseProviderMaster(text, base)
		return err == nil && again == master
	}
	again, err := parseProviderMasters(text, base, maxProviderRenditions)
	return err == nil && sameProviderMasters(again, a.member.masters)
}

type archiveReadBody struct {
	io.Reader
	check func() error
}

func (r archiveReadBody) Read(data []byte) (int, error) {
	if err := r.check(); err != nil {
		return 0, err
	}
	return r.Reader.Read(data[:min(len(data), 64<<10)])
}

func (a *ProviderArchive) read(ctx context.Context, uri string, kind ArchiveReadKind, limit int, media, mapped bool) ([]byte, *url.URL, error) {
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	check := func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		return a.opt.Check(ctx)
	}
	if err := check(); err != nil {
		return nil, nil, err
	}
	response, err := a.opt.Read(ctx, uri, kind)
	if err != nil {
		if checkErr := check(); checkErr != nil {
			return nil, nil, checkErr
		}
		var safe providerArchiveError
		if errors.As(err, &safe) {
			return nil, nil, safe
		}
		return nil, nil, archiveRead
	}
	defer response.Body.Close()
	if response.Status != 200 {
		return nil, nil, archiveRead
	}
	encoding := strings.ToLower(jsstring.Trim(response.Headers.Get("Content-Encoding")))
	encoded := response.Decoded || encoding != "" && encoding != "identity"
	_, cookie := response.Headers["Set-Cookie"]
	refused := encoded || cookie
	if kind == ArchiveKey {
		if refused || response.Length >= 0 && response.Length != 16 {
			return nil, nil, archiveKeySize
		}
	} else if media {
		if refused || privateCache.MatchString(response.Headers.Get("Cache-Control")) {
			return nil, nil, archivePrivate
		}
		for _, name := range strings.Split(response.Headers.Get("Vary"), ",") {
			switch strings.ToLower(jsstring.Trim(name)) {
			case "", "accept", "accept-encoding", "accept-language", "authorization", "range", "user-agent":
			default:
				return nil, nil, archivePrivate
			}
		}
		value := response.Headers.Get("Content-Type")
		content, _, _ := mime.ParseMediaType(value)
		if value != "" && !strings.HasPrefix(content, "video/") && content != "application/octet-stream" &&
			content != "binary/octet-stream" && !(a.acceptAudio && strings.HasPrefix(content, "audio/")) && !(mapped && (content == "audio/mp4" || content == "application/mp4")) {
			return nil, nil, archiveMedia
		}
	} else if encoded {
		return nil, nil, archiveMalformed
	}
	if response.Length > int64(limit) {
		return nil, nil, archiveSizeError(limit)
	}
	data, err := ReadBounded(archiveReadBody{response.Body, check}, int64(limit))
	if err != nil {
		var status *api.Error
		if errors.As(err, &status) && status.Status == 400 {
			return nil, nil, archiveSizeError(limit)
		}
		if checkErr := check(); checkErr != nil {
			return nil, nil, checkErr
		}
		return nil, nil, archiveRead
	}
	if response.Length >= 0 && int64(len(data)) != response.Length {
		return nil, nil, archiveRead
	}
	if kind == ArchiveKey && len(data) != 16 {
		return nil, nil, archiveKeySize
	}
	if err := check(); err != nil {
		return nil, nil, err
	}
	return data, response.Address, nil
}

func archiveSizeError(limit int) error {
	switch limit {
	case 16:
		return archiveKeySize
	case MaxManifest:
		return archiveMalformed
	case mp4MaxSegmentBytes:
		return archiveRate
	default:
		return archiveMapSize
	}
}

func (a *ProviderArchive) decrypt(ctx context.Context, data []byte, key providerKey, seq int64) ([]byte, error) {
	if key.uri == "" {
		return data, nil
	}
	secret, _, err := a.read(ctx, key.uri, ArchiveKey, 16, false, false)
	if err != nil {
		return nil, err
	}
	defer clear(secret)
	return decryptProviderSegment(data, secret, key, seq)
}

type providerIngest struct {
	archive     *ProviderArchive
	master      providerMaster
	normalizer  fmp4Normalizer
	audioMux    providerAudioMux
	clock       providerClock
	aligner     providerAudioAligner
	held        *ShiftEntry
	heldFacts   transportFacts
	heldInitial bool
	config      *transportFacts
	mapped      bool
	published   int64
	lead        float64
}

func (s *providerIngest) ingest(ctx context.Context, segment providerSegment) error {
	a := s.archive
	check := func() error { return a.opt.Check(ctx) }
	mapped := segment.init.uri != ""
	if s.config != nil && mapped != s.mapped {
		return archiveConfig
	}
	raw, _, err := a.read(ctx, segment.uri, ArchiveResource, mp4MaxSegmentBytes, true, mapped)
	if err != nil {
		return err
	}
	raw, err = a.decrypt(ctx, raw, segment.key, segment.seq)
	if err != nil {
		return err
	}
	newEpoch := !s.clock.initial || s.clock.sourceEpoch != segment.epoch
	var init fmp4Init
	var timestamps fmp4Timestamps
	if mapped {
		raw, init, timestamps, err = s.normalize(ctx, segment, raw, newEpoch)
		if err != nil {
			return err
		}
	}
	facts, err := inspectProviderTransport(raw, newEpoch)
	if err != nil {
		return transportFailure(err)
	}
	if s.config != nil && !sameTransportConfig(*s.config, facts) {
		return archiveConfig
	}
	decoded, err := s.decode(ctx, raw, facts)
	if err != nil {
		return err
	}
	if s.config == nil {
		if err := s.master.verify(decoded.width, decoded.height, videoCodecFromSPS(facts.sps), decoded.fps); err != nil {
			return err
		}
		s.config, s.mapped = &facts, mapped
	}
	lead, precision := decoded.delay, 0.0
	if mapped {
		if err := checkNormalizedTransport(init, timestamps, facts, decoded); err != nil {
			return err
		}
		s.lead = max(s.lead, decoded.delay, min(decoded.span, 4*decoded.frameTicks, 90000))
		lead, precision = s.lead, providerFMP4Slack(init)
	}
	entry, err := s.clock.admit(segment, decoded, lead, precision, len(raw))
	if err != nil {
		return err
	}
	if a.member != nil {
		witness := providerWitness(segment, timestamps, facts, decoded, entry)
		if err := a.member.cohort.admit(ctx, a.member.index, witness); err != nil {
			return err
		}
	}
	if decoded.delay > 0 {
		next := entry
		aligned, err := s.aligner.align(raw, facts.audioPID, decoded.videoPTS[0], entry.Epoch, decoded.sampleRate, mp4MaxSegmentBytes)
		if err != nil {
			return err
		}
		previous, previousFacts, previousInitial := s.held, s.heldFacts, s.heldInitial
		s.held, s.heldFacts, s.heldInitial = &next, facts, newEpoch
		if previous == nil {
			return nil
		}
		entry = *previous
		raw = aligned
		got, err := inspectProviderTransport(raw, previousInitial)
		if err != nil {
			return transportFailure(err)
		}
		if !equalTransportVideo(got, previousFacts) {
			return archiveDecode
		}
		checked, err := s.decode(ctx, raw, got)
		if err != nil {
			return err
		}
		offset := float64(transportDelta(got.firstAudio, got.videoPTS[0]))
		end := offset + float64(got.audioFrames)*checked.audioTicks - float64(len(got.videoPTS))*checked.frameTicks
		low := -2.0
		if next.Epoch != entry.Epoch {
			low -= lead + precision + checked.audioTicks
		}
		if offset < -2 || offset > checked.audioTicks+2 || end < low || end > checked.audioTicks+2 {
			return archiveDecode
		}
		facts = got
	}
	if a.member != nil && a.member.audioOnly {
		raw, err = s.audioMux.audio(raw)
		if err != nil {
			return err
		}
		probe, err := a.opt.Probe(ctx, raw, false, check)
		if err != nil {
			if refusal := check(); refusal != nil {
				return refusal
			}
			return archiveDecode
		}
		if err := decodeProviderAudio(probe, facts); err != nil {
			return err
		}
	}
	entry.Sequence, entry.Name = s.published, fmt.Sprintf("seg0-%09d.ts", s.published)
	if err := a.save(entry, raw, decoded.delay/90000, check); err != nil {
		return err
	}
	s.published++
	return nil
}

func (s *providerIngest) normalize(ctx context.Context, segment providerSegment, raw []byte, newEpoch bool) ([]byte, fmp4Init, fmp4Timestamps, error) {
	a := s.archive
	check := func() error { return a.opt.Check(ctx) }
	limit := mp4MaxInitBytes
	if segment.init.key.uri != "" {
		limit += 16
	}
	mapBytes, _, err := a.read(ctx, segment.init.uri, ArchiveResource, limit, true, true)
	if err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, err
	}
	mapBytes, err = a.decrypt(ctx, mapBytes, segment.init.key, 0)
	if err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, err
	}
	init, err := s.normalizer.admit(mapBytes)
	if err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, err
	}
	if err := checkProviderSPS(init.video.sps); err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, err
	}
	fragment, err := readFMP4Fragment(raw, init)
	if err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, err
	}
	demuxed, err := a.opt.Probe(ctx, append(append([]byte{}, mapBytes...), raw...), true, check)
	if err != nil {
		if refusal := check(); refusal != nil {
			return nil, fmp4Init{}, fmp4Timestamps{}, refusal
		}
		return nil, fmp4Init{}, fmp4Timestamps{}, archiveDecode
	}
	var facts providerProbeResult
	if err := json.Unmarshal([]byte(demuxed), &facts); err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, archiveDecode
	}
	if err := providerFMP4Probe(raw, init, fragment, facts); err != nil {
		return nil, fmp4Init{}, fmp4Timestamps{}, err
	}
	normalized, timestamps, err := s.normalizer.convert(raw, init, fragment, newEpoch, mp4MaxSegmentBytes)
	return normalized, init, timestamps, err
}

func (s *providerIngest) decode(ctx context.Context, data []byte, facts transportFacts) (providerDecoded, error) {
	check := func() error { return s.archive.opt.Check(ctx) }
	probe, err := s.archive.opt.Probe(ctx, data, false, check)
	if err != nil {
		if refusal := check(); refusal != nil {
			return providerDecoded{}, refusal
		}
		return providerDecoded{}, archiveDecode
	}
	return decodeProviderTransport(probe, facts)
}
