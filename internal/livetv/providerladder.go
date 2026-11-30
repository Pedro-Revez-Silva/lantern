package livetv

import (
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"lantern/internal/api"
)

const (
	maxProviderRenditions                      = 3
	archiveAlignment      providerArchiveError = "its versions do not share one aligned video and audio timeline"
)

type ProviderRetention interface {
	ShiftArchive
	Run(context.Context)
	Facts() ShiftFacts
}

type fixedProviderRetention struct{ state ShiftState }

func (a fixedProviderRetention) State() ShiftState   { return a.state }
func (a fixedProviderRetention) Run(context.Context) {}
func (a fixedProviderRetention) Facts() ShiftFacts   { return ShiftFacts{State: a.state.Reason} }
func (a fixedProviderRetention) Snapshot(ShiftTarget) (ShiftSnapshot, error) {
	return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
}
func (a fixedProviderRetention) Segment(context.Context, uint64, string, bool, func() error) (io.ReadCloser, error) {
	return nil, api.Fail(410, ShiftPruned)
}

func NewProviderRetention(opt ProviderArchiveOptions, allocate func(int) []ArchiveStorage) ProviderRetention {
	var masters []providerMaster
	var audio providerAudioMaster
	var synthetic string
	if providerIsMaster(opt.Manifest) {
		if strings.Contains(opt.Manifest, "#EXT-X-MEDIA:") {
			audio, _ = parseProviderAudioMaster(opt.Manifest, opt.Final)
		}
		if len(audio.tracks) > 0 {
			masters, synthetic = syntheticAudioMaster(audio)
		} else {
			masters, _ = parseProviderMasters(opt.Manifest, opt.Final, maxProviderRenditions)
		}
	}
	count := max(1, len(masters))
	storage := allocate(count)
	if len(storage) != count {
		return fixedProviderRetention{state: ShiftState{Reason: "capacity"}}
	}
	if count == 1 {
		opt.Storage = storage[0]
		return NewProviderArchive(opt)
	}
	barrier := &providerCohort{count: count, alternateAudio: len(audio.tracks) > 0}
	ladder := &providerLadder{masters: masters}
	var hashes *sourceVideoHashes
	if barrier.alternateAudio {
		ladder.masterText = audio.playlist()
		hashes = &sourceVideoHashes{data: make(map[int64][sha256.Size]byte)}
	}
	for i := range count {
		child := opt
		child.Storage = storage[i]
		if barrier.alternateAudio {
			choice := max(0, slices.IndexFunc(audio.tracks, func(track providerAudioTrack) bool { return track.attr("DEFAULT") == "YES" }))
			if i > 0 {
				choice = i - 1
			}
			reader := &externalAudioRead{root: opt, master: audio, track: audio.tracks[choice], member: masters[i], synthetic: synthetic, hashes: hashes}
			child = reader.options(child)
		}
		rendition := NewProviderArchive(child)
		rendition.member = &providerMember{index: i, masters: masters, cohort: barrier, audioOnly: barrier.alternateAudio && i > 0}
		ladder.children = append(ladder.children, rendition)
	}
	return ladder
}

type providerMember struct {
	audioOnly bool
	index     int
	masters   []providerMaster
	cohort    *providerCohort
}

type providerAlignment struct {
	seq, epoch                          int64
	mapped                              bool
	inputVideo, inputAudio              *big.Int
	outputVideo, outputDTS, outputAudio int64
	frames, audioFrames                 int
	rate, channels                      int
	language                            string
	audioType                           byte
	step, delay, start, duration        float64
}

func (w providerAlignment) matches(other providerAlignment, alternateAudio bool) bool {
	return w.epoch == other.epoch && w.mapped == other.mapped &&
		alignmentDistance(w.inputVideo, other.inputVideo, w.mapped) <= 2 &&
		alignmentDistance(w.inputAudio, other.inputAudio, w.mapped) <= 2 &&
		absClockDelta(w.outputVideo, other.outputVideo) <= 2 && absClockDelta(w.outputDTS, other.outputDTS) <= 2 &&
		absClockDelta(w.outputAudio, other.outputAudio) <= 2 && w.frames == other.frames && w.audioFrames == other.audioFrames &&
		w.rate == other.rate && w.channels == other.channels && (alternateAudio || w.language == other.language && w.audioType == other.audioType) &&
		math.Abs(w.step-other.step) < 1e-6 && math.Abs(w.delay-other.delay) < 1e-6 &&
		math.Abs(w.start-other.start) < 1e-6 && math.Abs(w.duration-other.duration) < 1e-6
}

func alignmentDistance(a, b *big.Int, mapped bool) int64 {
	if !mapped {
		return absClockDelta(a.Int64(), b.Int64())
	}
	difference := new(big.Int).Sub(a, b)
	difference.Abs(difference)
	if !difference.IsInt64() {
		return math.MaxInt64
	}
	return difference.Int64()
}

func absClockDelta(a, b int64) int64 {
	delta := transportDelta(a, b)
	return max(delta, -delta)
}

type providerBarrier[T any] struct {
	values map[int]T
	done   chan struct{}
	result error
}

func newProviderBarrier[T any]() *providerBarrier[T] {
	return &providerBarrier[T]{values: map[int]T{}, done: make(chan struct{})}
}

func (b *providerBarrier[T]) wait(ctx context.Context) error {
	timer := time.NewTimer(20 * time.Second)
	defer timer.Stop()
	select {
	case <-b.done:
		return b.result
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return archiveAlignment
	}
}

type providerCohort struct {
	alternateAudio bool
	mu             sync.Mutex
	count          int
	next           int64
	heads          *providerBarrier[int64]
	samples        *providerBarrier[providerAlignment]
}

func (c *providerCohort) prepare(ctx context.Context, i int, latest int64) (int64, error) {
	c.mu.Lock()
	if c.heads == nil {
		c.heads = newProviderBarrier[int64]()
	}
	b := c.heads
	if _, repeat := b.values[i]; repeat {
		c.mu.Unlock()
		return 0, archiveAlignment
	}
	b.values[i] = latest
	if len(b.values) == c.count {
		for _, seq := range b.values {
			c.next = max(c.next, seq)
		}
		close(b.done)
	}
	c.mu.Unlock()
	if err := b.wait(ctx); err != nil {
		return 0, err
	}
	top := latest
	for _, seq := range b.values {
		top = max(top, seq)
	}
	return top, nil
}

func (c *providerCohort) admit(ctx context.Context, i int, value providerAlignment) error {
	c.mu.Lock()
	if value.seq != c.next {
		c.mu.Unlock()
		return archiveAlignment
	}
	if c.samples == nil {
		c.samples = newProviderBarrier[providerAlignment]()
	}
	b := c.samples
	if _, repeat := b.values[i]; repeat {
		c.mu.Unlock()
		return archiveAlignment
	}
	b.values[i] = value
	if len(b.values) == c.count {
		first := b.values[0]
		for _, other := range b.values {
			if !first.matches(other, c.alternateAudio) {
				b.result = archiveAlignment
				break
			}
		}
		c.next++
		c.samples = nil
		close(b.done)
	}
	c.mu.Unlock()
	return b.wait(ctx)
}

func providerWitness(segment providerSegment, origin fmp4Timestamps, facts transportFacts, decoded providerDecoded, entry ShiftEntry) providerAlignment {
	w := providerAlignment{
		seq: segment.seq, epoch: segment.epoch, mapped: segment.init.uri != "",
		inputVideo: big.NewInt(facts.videoPTS[0]), inputAudio: big.NewInt(facts.firstAudio),
		outputVideo: facts.videoPTS[0], outputDTS: facts.videoDTS[0], outputAudio: facts.firstAudio,
		frames: len(facts.videoPTS), audioFrames: facts.audioFrames, rate: facts.rate, channels: facts.channels,
		language: facts.language, audioType: facts.audioType, step: decoded.frameTicks, delay: decoded.delay,
		start: entry.Start, duration: entry.Duration,
	}
	if w.mapped {
		w.inputVideo, w.inputAudio = origin.sourceVideo, origin.sourceAudio
	}
	return w
}

type providerLadder struct {
	masterText string
	children   []*ProviderArchive
	masters    []providerMaster
	readers    atomic.Int32
	ready      atomic.Bool
	mu         sync.Mutex
	terminal   ShiftState
}

func (l *providerLadder) Run(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var workers sync.WaitGroup
	for _, child := range l.children {
		workers.Go(func() {
			err := child.sample(ctx)
			l.end(err)
			cancel()
			child.finish(err)
		})
	}
	workers.Wait()
}

func (l *providerLadder) end(cause error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.terminal.Reason != "" {
		return
	}
	switch {
	case IsArchiveIdle(cause), cause == context.Canceled:
		l.terminal.Reason = "restart"
	case l.ready.Load():
		l.terminal.Reason, l.terminal.Message = "interrupted", "The pause buffer for this channel was interrupted because "+archiveErrorDetail(cause)+". Live TV continues."
	case archiveRuntimeError(cause):
		l.terminal.Reason, l.terminal.Message = "interrupted", "The pause buffer for this channel was interrupted because "+archiveErrorDetail(cause)+". Live TV continues."
	default:
		l.terminal.Reason, l.terminal.Message = "provider", "Pause and rewind are not available for this channel’s stream type: "+archiveErrorDetail(cause)+". Live TV still works."
	}
}

func (l *providerLadder) lockedChildren() func() {
	for _, child := range l.children {
		child.mu.Lock()
	}
	return func() {
		for i := len(l.children) - 1; i >= 0; i-- {
			l.children[i].mu.Unlock()
		}
	}
}

func (l *providerLadder) boundsLocked() *ShiftBounds {
	bounds := ShiftBounds{Live: math.Inf(1)}
	for _, child := range l.children {
		current := child.boundsLocked()
		if current == nil {
			return nil
		}
		bounds.Oldest, bounds.Live = max(bounds.Oldest, current.Oldest), min(bounds.Live, current.Live)
	}
	guard := float64(shiftGuardSeconds)
	for _, entry := range l.children[0].entries {
		if math.Abs(entry.Start+entry.Duration-bounds.Live) < 0.001 {
			guard = max(guard, entry.Duration)
			break
		}
	}
	if bounds.Live-bounds.Oldest <= guard {
		return nil
	}
	l.ready.Store(true)
	return &bounds
}

func (l *providerLadder) State() ShiftState {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.terminal.Reason != "" {
		return l.terminal
	}
	defer l.lockedChildren()()
	return ShiftState{Bounds: l.boundsLocked(), Generation: 1, PresentationDelay: l.children[0].delay}
}

func (l *providerLadder) Facts() ShiftFacts {
	state := l.State()
	facts := ShiftFacts{State: "off"}
	switch state.Reason {
	case "":
		facts.State = "recording"
	case "interrupted":
		facts.State = "interrupted"
	}
	if state.Bounds != nil {
		facts.RetainedSeconds = int(state.Bounds.Live - state.Bounds.Oldest + 0.5)
	}
	for _, child := range l.children {
		info := child.Facts()
		facts.RetainedBytes += info.RetainedBytes
		facts.ReservedSeconds = max(facts.ReservedSeconds, info.ReservedSeconds)
	}
	return facts
}

func (l *providerLadder) Snapshot(target ShiftTarget) (ShiftSnapshot, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.terminal.Reason != "" {
		return ShiftSnapshot{}, api.Fail(410, ShiftPruned)
	}
	defer l.lockedChildren()()
	bounds := l.boundsLocked()
	if bounds == nil {
		return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
	}
	var joined ShiftSnapshot
	for i, child := range l.children {
		snapshot, err := child.snapshotLocked(target, *bounds)
		if err != nil {
			return ShiftSnapshot{}, err
		}
		if i == 0 {
			joined = snapshot
			joined.Variants = nil
			joined.Names = make(map[string]bool)
		} else if snapshot.Start != joined.Start || snapshot.End != joined.End ||
			snapshot.Position != joined.Position || snapshot.PresentationDelay != joined.PresentationDelay {
			return ShiftSnapshot{}, api.Fail(409, "Pause and rewind are not available for this channel’s stream type: "+string(archiveAlignment)+". Live TV still works.")
		}
		prefix := "seg" + strconv.Itoa(i) + "-"
		joined.Variants = append(joined.Variants, strings.ReplaceAll(snapshot.Variants[0], "\nseg0-", "\n"+prefix))
		for name := range snapshot.Names {
			joined.Names[prefix+strings.TrimPrefix(name, "seg0-")] = true
		}
	}
	joined.Master = l.masterText
	if joined.Master == "" {
		joined.Master = providerMasterPlaylist(l.masters)
	}
	return joined, nil
}

func providerMasterPlaylist(masters []providerMaster) string {
	var lines []string
	first := masters[0]
	lines = append(lines, "#EXTM3U")
	if first.version != 0 {
		lines = append(lines, fmt.Sprintf("#EXT-X-VERSION:%d", first.version))
	}
	if first.independent {
		lines = append(lines, "#EXT-X-INDEPENDENT-SEGMENTS")
	}
	for i, master := range masters {
		lines = append(lines, "#EXT-X-STREAM-INF:"+master.attributes, fmt.Sprintf("stream%d.m3u8", i))
	}
	return strings.Join(append(lines, ""), "\n")
}

func (l *providerLadder) Segment(ctx context.Context, generation uint64, name string, head bool, verify func() error) (io.ReadCloser, error) {
	rung, seq, ok := strings.Cut(strings.TrimPrefix(name, "seg"), "-")
	index, err := strconv.Atoi(rung)
	if !ok || err != nil || index < 0 || index >= len(l.children) || generation != 1 {
		return nil, api.Fail(410, ShiftPruned)
	}
	if head {
		return l.children[index].Segment(ctx, 1, "seg0-"+seq, true, verify)
	}
	if l.readers.Add(1) > archiveMaxReaders {
		l.readers.Add(-1)
		return nil, api.Fail(503, "Too many paused-range reads are in progress. Try again shortly.")
	}
	file, err := l.children[index].Segment(ctx, 1, "seg0-"+seq, false, verify)
	if err != nil {
		l.readers.Add(-1)
		return nil, err
	}
	return &archiveReader{ReadCloser: file, close: func() { l.readers.Add(-1) }}, nil
}

func sameProviderMasters(a, b []providerMaster) bool { return slices.Equal(a, b) }
