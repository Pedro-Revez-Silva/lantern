package routes

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/httpbody"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

const rawFileLimit = 24 << 20

var rawCacheEntry = regexp.MustCompile(`^(?:master\.m3u8|stream[0-9]+\.m3u8|seg[0-9]+-[0-9]+\.ts)(?:\.tmp)?$`)
var rawCacheDirectory = regexp.MustCompile(`^raw-[a-f0-9]{32}$`)

type liveTransport struct {
	mu          sync.Mutex
	ready       chan struct{}
	dir         *liveTransportDirectory
	mode        string
	master      []byte
	err         error
	ended       bool
	shift       *livetv.NativeShiftIndex
	shiftReason string
}

func (t *liveTransport) prepared(dir *liveTransportDirectory, master []byte, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.dir, t.master, t.err = dir, master, err
	close(t.ready)
}

func (t *liveTransport) failed(err error) {
	t.mu.Lock()
	t.err = err
	t.mu.Unlock()
}

func (t *liveTransport) read(ctx context.Context, name string) ([]byte, error) {
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-t.ready:
	}
	t.mu.Lock()
	dir, master, err, index := t.dir, t.master, t.err, t.shift
	t.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if name == "master.m3u8" && master != nil {
		return master, nil
	}
	if index != nil && shiftSegment.MatchString(name) && !index.Live(name) {
		return nil, api.Fail(410, "This live segment has expired. Reload the channel.")
	}
	data, err := dir.read(name)
	if err == nil && index != nil {
		if variant := shiftVariant.FindStringSubmatch(name); variant != nil {
			rung, _ := strconv.Atoi(variant[1])
			index.Floor(rung, string(data))
		}
	}
	return data, err
}

func (t *liveTransport) State() livetv.ShiftState {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.err != nil || t.ended {
		return livetv.ShiftState{Reason: "stopped"}
	}
	if t.dir == nil || t.shift == nil {
		return livetv.ShiftState{Reason: t.shiftReason}
	}
	return t.shift.State()
}

func (t *liveTransport) Facts() livetv.ShiftFacts {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.shift != nil {
		return t.shift.Facts()
	}
	state := "off"
	if t.shiftReason == "capacity" {
		state = "capacity"
	}
	return livetv.ShiftFacts{State: state}
}

func (t *liveTransport) stateLocked() string {
	switch {
	case t.err != nil:
		return "failed"
	case t.ended:
		return "ended"
	case t.dir != nil:
		return "live"
	default:
		return "starting"
	}
}

func (t *liveTransport) status() (string, int64) {
	t.mu.Lock()
	dir, state := t.dir, t.stateLocked()
	t.mu.Unlock()
	if dir == nil {
		return state, 0
	}
	size, _, _ := dir.measure()
	return state, size
}

func (t *liveTransport) Snapshot(target livetv.ShiftTarget) (livetv.ShiftSnapshot, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.err != nil || t.ended || t.dir == nil || t.shift == nil {
		return livetv.ShiftSnapshot{}, api.Fail(409, livetv.ShiftStarting)
	}
	master := t.master
	if master == nil {
		var err error
		master, err = t.dir.read("master.m3u8")
		if err != nil {
			return livetv.ShiftSnapshot{}, err
		}
	}
	return t.shift.Snapshot(target, string(master))
}

func (t *liveTransport) Segment(_ context.Context, generation uint64, name string, head bool, verify func() error) (io.ReadCloser, error) {
	if err := verify(); err != nil {
		return nil, err
	}
	t.mu.Lock()
	dir, index := t.dir, t.shift
	valid := t.err == nil && !t.ended && generation == 1 && index != nil && dir != nil
	t.mu.Unlock()
	if !valid || !index.Retained(name) {
		return nil, api.Fail(410, livetv.ShiftPruned)
	}
	file, err := dir.open(name)
	if err != nil {
		return nil, api.Fail(410, livetv.ShiftPruned)
	}
	info, err := file.Stat()
	if err != nil || info.Size() > rawFileLimit || !index.Retained(name) {
		file.Close()
		return nil, api.Fail(410, livetv.ShiftPruned)
	}
	if head {
		file.Close()
		return nil, nil
	}
	return file, nil
}

type liveTransportDirectory struct {
	file   *os.File
	parent *liveArchiveStorage
	name   string
	mu     sync.RWMutex
	closed bool
}

func openLiveTransportDirectory(parent *liveArchiveStorage) (*liveTransportDirectory, error) {
	d := parent.cache.dir
	if err := d.check(); err != nil {
		return nil, err
	}
	root, done, err := d.held()
	if err != nil {
		return nil, err
	}
	defer done()
	name := "raw-" + parent.key
	if err := unix.Mkdirat(root, name, 0700); err != nil {
		return nil, err
	}
	fd, err := unix.Openat(root, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		_ = unix.Unlinkat(root, name, unix.AT_REMOVEDIR)
		return nil, err
	}
	return &liveTransportDirectory{file: os.NewFile(uintptr(fd), name), parent: parent, name: name}, nil
}

func (d *liveTransportDirectory) open(name string) (*os.File, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.closed {
		return nil, os.ErrClosed
	}
	if err := d.parent.cache.dir.check(); err != nil {
		return nil, err
	}
	return media.OpenForServing(media.Options{}, nil, media.DerivedFile{Directory: int(d.file.Fd()), Name: name})
}

func (d *liveTransportDirectory) read(name string) ([]byte, error) {
	file, err := d.open(name)
	if err != nil {
		return nil, api.Fail(410, "This live segment has expired. Reload the channel.")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() > rawFileLimit {
		return nil, api.Fail(503, "The live resource exceeds its allowance.")
	}
	data, err := livetv.ReadBounded(file, rawFileLimit)
	if err != nil {
		return nil, api.Fail(503, "The live resource exceeds its allowance.")
	}
	return data, nil
}

func transportDirectoryNames(fd int) ([]string, error) {
	copied, err := unix.Openat(fd, ".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	dir := os.NewFile(uintptr(copied), "live-cache")
	defer dir.Close()
	return dir.Readdirnames(-1)
}

func cleanTransportDirectory(root int, name string, original *os.File) error {
	fd, err := unix.Openat(root, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var identity unix.Stat_t
	if err := unix.Fstat(fd, &identity); err != nil {
		return err
	}
	if original != nil {
		var bound unix.Stat_t
		if err := unix.Fstat(int(original.Fd()), &bound); err != nil {
			return err
		}
		if identity.Ino != bound.Ino || identity.Dev != bound.Dev {
			return errors.New("the live transport cache changed")
		}
	}
	names, err := transportDirectoryNames(fd)
	if err != nil {
		return err
	}
	for _, file := range names {
		var info unix.Stat_t
		if !rawCacheEntry.MatchString(file) || unix.Fstatat(fd, file, &info, unix.AT_SYMLINK_NOFOLLOW) != nil || info.Mode&unix.S_IFMT != unix.S_IFREG {
			return errors.New("the live transport cache contains unrecognised data")
		}
	}
	for _, file := range names {
		if err := unix.Unlinkat(fd, file, 0); err != nil && !errors.Is(err, unix.ENOENT) {
			return err
		}
	}
	var current unix.Stat_t
	if err := unix.Fstatat(root, name, &current, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		return err
	}
	if current.Ino != identity.Ino || current.Dev != identity.Dev {
		return errors.New("the live transport cache changed")
	}
	return unix.Unlinkat(root, name, unix.AT_REMOVEDIR)
}

func (d *liveTransportDirectory) close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return
	}
	d.closed = true
	root, done, err := d.parent.cache.dir.held()
	if err == nil {
		_ = cleanTransportDirectory(root, d.name, d.file)
		done()
	}
	d.file.Close()
	d.parent.Release()
}

func (d *liveTransportDirectory) measure() (int64, string, error) {
	d.mu.RLock()
	defer d.mu.RUnlock()
	if d.closed {
		return 0, "", os.ErrClosed
	}
	fd := int(d.file.Fd())
	names, err := transportDirectoryNames(fd)
	if err != nil {
		return 0, "", err
	}
	var total int64
	var segments []string
	for _, name := range names {
		if !rawCacheEntry.MatchString(name) {
			return 0, "", errors.New("unknown encoder output")
		}
		var info unix.Stat_t
		if err := unix.Fstatat(fd, name, &info, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			if errors.Is(err, unix.ENOENT) {
				continue
			}
			return 0, "", err
		}
		if info.Mode&unix.S_IFMT != unix.S_IFREG {
			return 0, "", errors.New("invalid encoder output")
		}
		total += info.Blocks * 512
		if strings.HasSuffix(name, ".ts") {
			segments = append(segments, name)
		}
	}
	slices.Sort(segments)
	return total, strings.Join(segments, " "), nil
}

type transportChunk struct {
	data []byte
	err  error
}

type liveTransportInput struct {
	body    io.ReadCloser
	ctx     context.Context
	cancel  context.CancelFunc
	chunks  chan transportChunk
	errors  chan error
	worker  sync.WaitGroup
	current []byte
	final   error
	filter  *livetv.ProgrammeFilter
	once    sync.Once
}

func newLiveTransportInput(ctx context.Context, body io.ReadCloser, filter *livetv.ProgrammeFilter, check func(context.Context) error) *liveTransportInput {
	ctx, cancel := context.WithCancel(ctx)
	input := &liveTransportInput{body: body, ctx: ctx, cancel: cancel, chunks: make(chan transportChunk, 1), errors: make(chan error, 1), filter: filter}
	input.worker.Go(func() {
		defer close(input.chunks)
		for {
			buffer := make([]byte, 65536)
			if err := check(ctx); err != nil {
				select {
				case input.chunks <- transportChunk{err: err}:
				case <-ctx.Done():
				}
				return
			}
			timer := time.AfterFunc(12*time.Second, func() { _ = body.Close() })
			n, err := body.Read(buffer)
			if !timer.Stop() {
				err = api.Fail(502, "The live channel stopped sending data.")
			}
			select {
			case input.chunks <- transportChunk{data: buffer[:n], err: err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	})
	return input
}

func (i *liveTransportInput) take(ctx context.Context) (transportChunk, error) {
	select {
	case <-ctx.Done():
		return transportChunk{}, ctx.Err()
	case <-i.ctx.Done():
		return transportChunk{}, i.ctx.Err()
	case chunk, ok := <-i.chunks:
		if !ok {
			return transportChunk{err: io.EOF}, nil
		}
		return chunk, nil
	}
}

func (i *liveTransportInput) prefix() ([]byte, error) {
	first, err := i.take(i.ctx)
	if err != nil {
		return nil, err
	}
	if len(first.data) == 0 {
		if first.err != nil && !errors.Is(first.err, io.EOF) {
			return nil, liveStreamError(first.err)
		}
		return nil, api.Fail(502, "The live channel is empty.")
	}
	bytesRead := len(first.data)
	prefix, err := i.prepare(first.data)
	if err != nil {
		return nil, err
	}
	i.final = first.err
	timer, cancel := context.WithTimeout(i.ctx, 1200*time.Millisecond)
	defer cancel()
	for bytesRead < 1048576 && i.final == nil {
		next, err := i.take(timer)
		if errors.Is(err, context.DeadlineExceeded) {
			break
		}
		if err != nil {
			return nil, err
		}
		bytesRead += len(next.data)
		data, err := i.prepare(next.data)
		if err != nil {
			return nil, err
		}
		prefix = append(prefix, data...)
		i.final = next.err
	}
	if i.filter != nil {
		if err := i.filter.RequireLocked(); err != nil {
			return nil, err
		}
	}
	i.current = prefix
	return prefix, nil
}

func (i *liveTransportInput) prepare(data []byte) ([]byte, error) {
	if i.filter == nil {
		return data, nil
	}
	return i.filter.Push(data)
}

func (i *liveTransportInput) Read(b []byte) (int, error) {
	for len(i.current) == 0 {
		if i.final != nil {
			if !errors.Is(i.final, io.EOF) {
				select {
				case i.errors <- i.final:
				default:
				}
			}
			return 0, i.final
		}
		chunk, err := i.take(i.ctx)
		if err != nil {
			return 0, err
		}
		i.current, i.final = i.prepare(chunk.data)
		if i.final == nil {
			i.final = chunk.err
		}
	}
	n := copy(b, i.current)
	i.current = i.current[n:]
	return n, nil
}

func (i *liveTransportInput) Close() error {
	i.once.Do(func() {
		i.cancel()
		_ = i.body.Close()
		i.worker.Wait()
	})
	return nil
}

func (l *liveRoutes) currentTransport(slot *liveSlot) *liveTransport {
	l.viewers.mu.Lock()
	defer l.viewers.mu.Unlock()
	return slot.transport
}

func (l *liveRoutes) beginDiscovery(ctx, holder context.Context, slot *liveSlot) (func(), error) {
	m := l.viewers
	for {
		m.mu.Lock()
		if slot.transport != nil {
			m.mu.Unlock()
			return func() {}, nil
		}
		pending := slot.discovery
		if pending == nil {
			slot.discovery = make(chan struct{})
			m.mu.Unlock()
			return func() {
				m.mu.Lock()
				close(slot.discovery)
				slot.discovery = nil
				m.mu.Unlock()
			}, nil
		}
		m.mu.Unlock()
		select {
		case <-pending:
		case <-holder.Done():
			return nil, api.Fail(410, liveExpired)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func liveTransportMode(env recordingEnv) (string, error) {
	mode := jsstring.Trim(env.tv.VideoMode)
	switch mode {
	case "", "adaptive":
		return "adaptive", nil
	case "copy":
		return mode, nil
	default:
		return "", api.Fail(503, tvInvalidMode)
	}
}

type liveTransportFetch func(context.Context) (livetv.Result, func(), error)

func (l *liveRoutes) beginTransport(slot *liveSlot, fetch liveTransportFetch) (*liveTransport, bool, error) {
	mode, err := liveTransportMode(l.env)
	if err != nil {
		return nil, false, err
	}
	m := l.viewers
	l.ensureLiveCache(m.kernel)
	cache := l.archiveCache.Load()
	if cache == nil {
		return nil, false, api.Fail(503, "Live cache ownership could not be verified.")
	}
	m.mu.Lock()
	if slot.transport != nil {
		t := slot.transport
		m.mu.Unlock()
		return t, false, nil
	}
	if slot.ctx.Err() != nil {
		m.mu.Unlock()
		return nil, false, api.Fail(410, liveExpired)
	}
	t := &liveTransport{ready: make(chan struct{}), mode: mode, shiftReason: "starting"}
	slot.transport = t
	if seconds := max(0, tvTimeshiftMinutes(l.env.tv.TimeshiftMinutes)) * 60; seconds > 0 {
		slot.shift = &liveArchive{ShiftArchive: t, seconds: seconds}
	}
	slot.reads++
	m.mu.Unlock()
	if !m.kernel.Go(func(context.Context) {
		defer m.finishSlotRead(slot)
		l.runTransport(slot, t, cache, fetch)
	}) {
		m.finishSlotRead(slot)
		err := api.Fail(503, "Live playback is unavailable.")
		t.prepared(nil, nil, err)
		return t, false, err
	}
	return t, true, nil
}

func (l *liveRoutes) runTransport(slot *liveSlot, t *liveTransport, cache *liveArchiveCache, fetch liveTransportFetch) {
	ctx, cancel := context.WithCancel(slot.ctx)
	defer cancel()
	upstream, done, err := fetch(ctx)
	if err != nil {
		t.prepared(nil, nil, err)
		return
	}
	defer done()
	if upstream.Status < 200 || upstream.Status >= 300 {
		t.prepared(nil, nil, api.Fail(502, "The channel source is unavailable."))
		return
	}
	var filter *livetv.ProgrammeFilter
	if slot.source.programme != 0 {
		filter = livetv.NewProgrammeFilter(slot.source.programme)
	}
	input := newLiveTransportInput(ctx, upstream.Body, filter, func(ctx context.Context) error { return l.checkSlot(ctx, slot) })
	defer input.Close()
	prefix, err := input.prefix()
	if err != nil {
		t.prepared(nil, nil, err)
		return
	}
	if l.archiveRunner.Available(mediaproc.FFprobe) != nil {
		t.prepared(nil, nil, api.Fail(503, "FFprobe is required for raw TV playback."))
		return
	}
	probe, err := l.archiveRunner.ProbeLiveTransport(ctx, prefix)
	if err != nil {
		t.prepared(nil, nil, api.Fail(502, "This channel is not a usable MPEG transport stream."))
		return
	}
	if err := l.checkSlot(ctx, slot); err != nil {
		t.prepared(nil, nil, err)
		return
	}
	plan, err := livetv.PlanTransport(probe, t.mode, filter)
	if err != nil {
		t.prepared(nil, nil, err)
		return
	}
	seconds := max(0, tvTimeshiftMinutes(l.env.tv.TimeshiftMinutes)) * 60
	var storage []livetv.ArchiveStorage
	var index *livetv.NativeShiftIndex
	if seconds > 0 {
		extended := plan.RetainedAllowance(seconds)
		storage = cache.reserve(slot.id, extended, 1)
		if len(storage) == 0 && extended != plan.Allowance {
			t.mu.Lock()
			t.shiftReason = "capacity"
			t.mu.Unlock()
		} else if len(storage) > 0 {
			index = livetv.NewNativeShiftIndex(plan.Renditions, seconds, plan.Copy == nil)
			plan.Retain(extended)
			t.mu.Lock()
			t.shift = index
			t.mu.Unlock()
		}
	}
	if len(storage) == 0 {
		storage = cache.reserve(slot.id, plan.Allowance, 1)
	}
	if len(storage) == 0 {
		t.prepared(nil, nil, api.Fail(503, "The live cache is full. Stop another channel or increase the allowance."))
		return
	}
	reservation := storage[0].(*liveArchiveStorage)
	dir, err := openLiveTransportDirectory(reservation)
	if err != nil {
		reservation.Release()
		t.prepared(nil, nil, api.Fail(503, "Live cache ownership could not be verified."))
		return
	}
	defer dir.close()
	proc, err := l.transportRunner.Acquire(ctx)
	if err != nil {
		t.prepared(nil, nil, err)
		return
	}
	defer proc.Release()
	if l.transportRunner.Available(mediaproc.FFmpeg) != nil {
		t.prepared(nil, nil, api.Fail(503, "FFmpeg is required for raw TV playback."))
		return
	}
	results := make(chan error, 1)
	var renderer sync.WaitGroup
	renderer.Go(func() {
		_, err := l.transportRunner.Run(ctx, proc, mediaproc.LiveTransport(input, dir.file, plan.BeforeProtocol, plan.InputOptions, plan.AfterInput))
		results <- err
	})
	defer func() {
		cancel()
		renderer.Wait()
	}()
	t.observe(ctx, cancel, dir, plan, index, results, input.errors)
	<-slot.ctx.Done()
}

func (t *liveTransport) observe(ctx context.Context, cancel context.CancelFunc, dir *liveTransportDirectory, plan livetv.TransportPlan, index *livetv.NativeShiftIndex, results, inputErrors <-chan error) {
	fast := time.NewTicker(50 * time.Millisecond)
	defer fast.Stop()
	slow := time.NewTicker(500 * time.Millisecond)
	defer slow.Stop()
	deadline := time.NewTimer(25 * time.Second)
	defer deadline.Stop()
	var published, finished bool
	var last string
	advanced := time.Now()
	fail := func(err error) {
		if published {
			t.failed(err)
		} else {
			t.prepared(nil, nil, err)
		}
		cancel()
		if !finished {
			<-results
		}
	}
	for {
		select {
		case <-ctx.Done():
			fail(api.Fail(499, "Live playback was cancelled."))
			return
		case err := <-inputErrors:
			fail(liveStreamError(err))
			return
		case err := <-results:
			finished = true
			results = nil
			select {
			case inputErr := <-inputErrors:
				fail(liveStreamError(inputErr))
				return
			default:
			}
			if err != nil {
				fail(api.Fail(502, "The live encoder stopped. Retry the channel."))
				return
			}
			t.mu.Lock()
			t.ended = true
			t.mu.Unlock()
			if published {
				return
			}
		case <-deadline.C:
			if !published {
				message := "The live encoder did not produce a playable stream in time."
				if plan.Copy != nil {
					message = "The source did not deliver complete keyframe intervals in time for source-quality playback."
				}
				fail(api.Fail(503, message))
				return
			}
		case <-slow.C:
			if index != nil {
				if err := dir.maintain(index, plan.Renditions, plan.Allowance); err != nil {
					fail(api.Fail(503, "Live cache output could not be maintained."))
					return
				}
			}
			size, segments, err := dir.measure()
			if err != nil || size > plan.Allowance {
				fail(api.Fail(503, "Live output reached its cache allowance. Stop another channel or increase the allowance."))
				return
			}
			if last != segments {
				last, advanced = segments, time.Now()
			}
			if time.Since(advanced) > 25*time.Second {
				fail(api.Fail(503, "The live encoder cannot keep up with this channel."))
				return
			}
			if published && plan.Copy != nil {
				if playlist, err := dir.read("stream0.m3u8"); err == nil {
					_, target := transportMediaSegments(string(playlist))
					if target > 10 {
						fail(transportKeyframeGap())
						return
					}
				}
			}
		case <-fast.C:
			if published {
				continue
			}
			master, found, err := dir.transportMaster(plan)
			if err != nil {
				fail(err)
				return
			}
			if found {
				published = true
				t.prepared(dir, master, nil)
				if finished {
					return
				}
			}
		}
	}
}

func (d *liveTransportDirectory) maintain(index *livetv.NativeShiftIndex, renditions int, allowance int64) error {
	for rung := range renditions {
		playlist, err := d.read(fmt.Sprintf("stream%d.m3u8", rung))
		if err != nil {
			continue
		}
		index.Observe(rung, string(playlist), func(name string) (int64, bool) {
			var info unix.Stat_t
			err := unix.Fstatat(int(d.file.Fd()), name, &info, unix.AT_SYMLINK_NOFOLLOW)
			return info.Blocks * 512, err == nil && info.Mode&unix.S_IFMT == unix.S_IFREG
		})
	}
	return index.Prune(allowance*4/5, func(name string) error {
		err := unix.Unlinkat(int(d.file.Fd()), name, 0)
		if errors.Is(err, unix.ENOENT) {
			return nil
		}
		return err
	})
}

func transportKeyframeGap() error {
	return api.Fail(502, "The source keyframe interval exceeds 10 seconds, so it cannot be remuxed for live playback. Ask the server operator to use adaptive mode for this source.")
}

type transportHLSEntry struct {
	name     string
	duration float64
}

func transportMediaSegments(text string) ([]transportHLSEntry, float64) {
	var target, duration float64
	var entries []transportHLSEntry
	for _, raw := range strings.Split(text, "\n") {
		line := jsstring.Trim(raw)
		switch {
		case strings.HasPrefix(line, "#EXT-X-TARGETDURATION:"):
			target = api.Number(line[22:])
		case strings.HasPrefix(line, "#EXTINF:"):
			raw, _, _ := strings.Cut(line[8:], ",")
			duration = api.Number(raw)
		case line != "" && !strings.HasPrefix(line, "#") && duration > 0:
			entries = append(entries, transportHLSEntry{name: line, duration: duration})
			duration = 0
		}
	}
	return entries, target
}

func (d *liveTransportDirectory) transportMaster(plan livetv.TransportPlan) ([]byte, bool, error) {
	if plan.Copy == nil {
		master, err := d.read("master.m3u8")
		if err != nil || !bytes.Contains(master, []byte("#EXT-X-STREAM-INF")) {
			return nil, false, nil
		}
		for i := range plan.ReadyPlaylists {
			file, err := d.open(fmt.Sprintf("stream%d.m3u8", i))
			if err != nil {
				return nil, false, nil
			}
			file.Close()
		}
		return nil, true, nil
	}
	peaks := make([]int64, plan.ReadyPlaylists)
	for i := range peaks {
		playlist, err := d.read(fmt.Sprintf("stream%d.m3u8", i))
		if err != nil {
			return nil, false, nil
		}
		entries, target := transportMediaSegments(string(playlist))
		if target > 10 {
			return nil, false, transportKeyframeGap()
		}
		for _, entry := range entries {
			if !shiftSegment.MatchString(entry.name) {
				return nil, false, api.Fail(502, "Unexpected live remux output.")
			}
			file, err := d.open(entry.name)
			if err != nil {
				continue
			}
			info, err := file.Stat()
			file.Close()
			if err == nil {
				peaks[i] = max(peaks[i], int64(math.Ceil(float64(info.Size()*8)/max(entry.duration, 0.5))))
			}
		}
		if peaks[i] == 0 {
			return nil, false, nil
		}
	}
	return []byte(plan.CopyMaster(peaks)), true, nil
}

func (l *liveRoutes) transportResource(r *api.Request, session *liveSession, output *liveTransport, name string, cap int, capped bool) (api.Response, error) {
	if name == "" {
		name = "master.m3u8"
	}
	if !validTransportResource(name) {
		return api.Response{}, api.Fail(404, shiftUnknown)
	}
	ctx, done, err := l.viewers.borrow(r, session)
	if err != nil {
		return api.Response{}, err
	}
	defer done()
	data, err := output.read(ctx, name)
	if err != nil {
		if failed := l.authorize(ctx, session, false); failed != nil {
			return api.Response{}, failed
		}
		return api.Response{}, err
	}
	if capped {
		master := data
		if name != "master.m3u8" {
			master, err = output.read(ctx, "master.m3u8")
			if err != nil {
				return api.Response{}, err
			}
		}
		text, allowed, err := media.CapPlaylist(string(master), cap, true, "channel")
		if err != nil {
			var failure *media.CapError
			if errors.As(err, &failure) {
				return api.Response{}, api.Fail(failure.Status, failure.Message)
			}
			return api.Response{}, err
		}
		resource := name
		if segment := shiftSegment.FindStringSubmatch(name); segment != nil {
			resource = "stream" + segment[1] + ".m3u8"
		}
		if name == "master.m3u8" {
			data = []byte(text)
		} else if !allowed[resource] {
			return api.Response{}, api.Fail(403, "This live version is above the selected quality cap. Reload the channel.")
		}
	}
	kind := "video/mp2t"
	if strings.HasSuffix(name, ".m3u8") {
		kind = playlistType
		text, err := rewriteShiftPlaylist(string(data), session.streamURL(), cap, capped)
		if err != nil {
			return api.Response{}, err
		}
		data = []byte(text)
	}
	if err := l.authorize(ctx, session, true); err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: 200, ContentType: kind, Payload: data, CacheControl: liveCacheControl}, nil
}

func validTransportResource(name string) bool {
	return name == "master.m3u8" || shiftVariant.MatchString(name) || shiftSegment.MatchString(name)
}

func rawURL(source liveSource) bool { return livetv.RawTS.MatchString(source.address) }

func (l *liveRoutes) fetchTransport(source liveSource, slot *liveSlot) liveTransportFetch {
	return func(ctx context.Context) (livetv.Result, func(), error) {
		result, err := l.provider.Fetch(ctx, source.address, "", func() error { return l.checkSlot(ctx, slot) })
		if err != nil {
			return result, nil, err
		}
		if result.Encoded() {
			result.Body.Close()
			return livetv.Result{}, nil, liveStreamError(httpbody.ErrEncoding)
		}
		return result, func() { _ = result.Body.Close() }, nil
	}
}
