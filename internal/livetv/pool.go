package livetv

import (
	"context"
	"errors"
	"io"
	"regexp"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
)

const (
	maxFlights       = 64
	maxSubscribers   = 256
	maxFlightReaders = 32
	maxPoolBytes     = 64 << 20
	maxResource      = 16 << 20
)

type Resource struct {
	Address string
	Range   string
	Root    bool
}

type Pool struct {
	mu       sync.Mutex
	flights  map[string]map[Resource]*flight
	open     int
	readers  int
	reserved int64
}

type flight struct {
	pool     *Pool
	slot     string
	resource Resource
	cancel   context.CancelFunc
	timer    *time.Timer
	header   chan struct{}
	changed  chan struct{}
	settled  chan struct{}
	readers  int
	reserved int64
	result   Result
	data     []byte
	size     int
	err      error
	done     bool
	taken    bool
	direct   bool
	handed   bool
}

type replay struct {
	flight *flight
	ctx    context.Context
	offset int
	once   sync.Once
}

type handoff struct {
	io.ReadCloser
	replay *replay
	stop   func() bool
	close  sync.Once
}

func (h *handoff) Close() (err error) {
	h.close.Do(func() {
		h.stop()
		h.replay.flight.cancel()
		err = h.ReadCloser.Close()
		_ = h.replay.Close()
	})
	return err
}

func NewPool() *Pool {
	return &Pool{flights: map[string]map[Resource]*flight{}}
}

type OpenProvider func(context.Context) (Result, error)

func (p *Pool) Open(ctx, owner context.Context, slot string, resource Resource, open OpenProvider) (Result, error) {
	p.mu.Lock()
	entry := p.flights[slot][resource]
	if p.readers == maxSubscribers || entry != nil && entry.readers == maxFlightReaders ||
		entry == nil && p.open == maxFlights {
		p.mu.Unlock()
		return open(ctx)
	}
	if entry == nil {
		work, cancel := context.WithCancelCause(owner)
		entry = &flight{
			pool: p, slot: slot, resource: resource, cancel: func() { cancel(context.Canceled) },
			timer:  time.AfterFunc(30*time.Second, func() { cancel(context.DeadlineExceeded) }),
			header: make(chan struct{}), changed: make(chan struct{}), settled: make(chan struct{}),
		}
		if p.flights[slot] == nil {
			p.flights[slot] = map[Resource]*flight{}
		}
		p.flights[slot][resource] = entry
		p.open++
		go entry.run(work, open)
	}
	entry.readers++
	p.readers++
	p.mu.Unlock()

	r := &replay{flight: entry, ctx: ctx}
	select {
	case <-entry.header:
	case <-ctx.Done():
		_ = r.Close()
		return Result{}, ctx.Err()
	}
	p.mu.Lock()
	result, err := entry.result, entry.err
	direct := entry.direct
	if direct && !entry.taken && ctx.Err() == nil {
		entry.taken = true
		p.mu.Unlock()
		result.Body = &handoff{ReadCloser: result.Body, replay: r, stop: context.AfterFunc(ctx, entry.cancel)}
		return result, nil
	}
	p.mu.Unlock()
	if ctx.Err() != nil {
		_ = r.Close()
		return Result{}, ctx.Err()
	}
	if direct {
		_ = r.Close()
		return open(ctx)
	}
	if result.Body == nil && err != nil {
		_ = r.Close()
		return Result{}, err
	}
	result.Body = r
	return result, nil
}

var privateCache = regexp.MustCompile(`(?i)(?:^|[\s,])(?:no-store|private)(?:$|[\s,=])`)

func reserveBytes(result Result, resource Resource) int64 {
	if result.Status != 200 && !(result.Status == 206 && resource.Range != "" && result.Headers.Get("Content-Range") != "") {
		return 0
	}
	if len(result.Headers.Values("Set-Cookie")) > 0 || privateCache.MatchString(result.Headers.Get("Cache-Control")) {
		return 0
	}
	encoding := strings.ToLower(strings.TrimSpace(result.Headers.Get("Content-Encoding")))
	if encoding != "" && encoding != "identity" {
		return 0
	}
	if vary := result.Headers.Get("Vary"); vary != "" {
		for field := range strings.SplitSeq(vary, ",") {
			switch strings.ToLower(strings.TrimSpace(field)) {
			case "", "accept", "accept-encoding", "accept-language", "authorization", "range", "user-agent":
			default:
				return 0
			}
		}
	}
	length := result.Length
	if strings.Contains(strings.ToLower(result.Type()), "mpegurl") {
		if length > MaxManifest {
			return 0
		}
		if length <= 0 {
			return MaxManifest
		}
		return length
	}
	if !resource.Root && result.Media() && length > 0 && length <= maxResource {
		return length
	}
	return 0
}

func (f *flight) run(ctx context.Context, open OpenProvider) {
	result, err := open(ctx)
	p := f.pool
	p.mu.Lock()
	f.result = result
	if err != nil {
		close(f.header)
		f.finishLocked(err)
		p.mu.Unlock()
		return
	}
	reserve := reserveBytes(result, f.resource)
	if reserve == 0 || p.reserved+reserve > maxPoolBytes {
		f.direct = true
		f.handed = true
		f.timer.Stop()
		f.removeLocked()
		close(f.header)
		f.finishLocked(nil)
		p.mu.Unlock()
		return
	}
	p.reserved += reserve
	f.reserved = reserve
	f.data = make([]byte, reserve)
	close(f.header)
	p.mu.Unlock()

	var total int64
	buffer := make([]byte, 64<<10)
	for {
		n, err := result.Body.Read(buffer)
		total += int64(n)
		if n > 0 {
			p.mu.Lock()
			if total > reserve {
				p.mu.Unlock()
				err = api.Fail(400, "The IPTV source exceeds its size limit.")
			} else {
				f.size += copy(f.data[f.size:], buffer[:n])
				f.notifyLocked()
				p.mu.Unlock()
			}
		}
		if err != nil {
			result.Body.Close()
			if errors.Is(err, io.EOF) {
				err = nil
				if result.Length >= 0 && total != result.Length {
					err = api.Fail(502, "The IPTV source ended before its declared length.")
				}
			}
			if context.Cause(ctx) == context.DeadlineExceeded {
				err = api.Fail(504, "The IPTV source did not respond in time.")
			}
			p.mu.Lock()
			f.finishLocked(err)
			p.mu.Unlock()
			return
		}
	}
}

func (f *flight) removeLocked() {
	p := f.pool
	byResource := p.flights[f.slot]
	if byResource[f.resource] != f {
		return
	}
	delete(byResource, f.resource)
	if len(byResource) == 0 {
		delete(p.flights, f.slot)
	}
}

func (f *flight) notifyLocked() {
	close(f.changed)
	f.changed = make(chan struct{})
}

func (f *flight) finishLocked(err error) {
	if !f.handed {
		f.timer.Stop()
		f.cancel()
	}
	f.done, f.err = true, err
	f.removeLocked()
	f.notifyLocked()
	close(f.settled)
	f.releaseLocked()
}

func (f *flight) releaseLocked() {
	if f.done && f.readers == 0 {
		f.pool.open--
		f.pool.reserved -= f.reserved
		f.data = nil
		if f.handed && !f.taken {
			f.cancel()
			f.result.Body.Close()
		}
	}
}

func (r *replay) Read(value []byte) (int, error) {
	f := r.flight
	for {
		if err := r.ctx.Err(); err != nil {
			return 0, err
		}
		f.pool.mu.Lock()
		if r.offset < f.size {
			n := copy(value, f.data[r.offset:f.size])
			r.offset += n
			f.pool.mu.Unlock()
			return n, nil
		}
		if f.done {
			err := f.err
			if err == nil {
				err = io.EOF
			}
			f.pool.mu.Unlock()
			return 0, err
		}
		change := f.changed
		f.pool.mu.Unlock()
		select {
		case <-change:
		case <-r.ctx.Done():
			return 0, r.ctx.Err()
		}
	}
}

func (r *replay) Close() error {
	r.once.Do(func() {
		f := r.flight
		p := f.pool
		p.mu.Lock()
		f.readers--
		p.readers--
		last := f.readers == 0
		if last && !f.done {
			f.removeLocked()
			f.cancel()
		}
		f.releaseLocked()
		p.mu.Unlock()
		if last {
			<-f.settled
		}
	})
	return nil
}
