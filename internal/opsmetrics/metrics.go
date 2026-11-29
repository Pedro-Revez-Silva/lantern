package opsmetrics

import (
	"context"
	"maps"
	"math"
	"slices"
	"sync"
	"time"
)

const (
	sampleInterval = 30 * time.Second
	window         = 30 * time.Minute
	timelineCap    = 60
	attemptCap     = 512
)

var kinds = [...]string{"acquire", "library", "iptv"}
var outcomes = [...]string{"completed", "waiting", "review", "cancelled", "interrupted", "retry", "lost"}

type Live struct {
	Used, Limit, Viewers int
	Transports, Modes    map[string]int
	Reserved, Maximum    *int64
}

type VOD struct {
	Active, Queued, Files, Hits, Renders int
	Allocated, Reserved, Maximum         int64
}

type attempt struct {
	kind, outcome int
	end           time.Time
	duration      time.Duration
}

type counters struct {
	claimed, recovered int
	outcomes           [len(outcomes)]int
	inFlight           map[uint64]time.Time
}

type gauges struct {
	live *Live
	vod  *VOD
}

type totals struct {
	finished, retry, lost, hits, renders int
}

type fields = map[string]any

type Registry struct {
	mu            sync.Mutex
	now           func() time.Time
	live          func() *Live
	vod           func() *VOD
	tunerLimit    int
	slotLimit     int
	queueLimit    int
	started, last time.Time
	evicted       time.Time
	stopped       bool
	sequence      uint64
	unclassified  int
	taken, missed int
	counts        [len(kinds)]counters
	attempts      []attempt
	timeline      []fields
	previous      totals
}

func New(now func() time.Time, tunerLimit, slotLimit, queueLimit int, live func() *Live, vod func() *VOD) *Registry {
	return &Registry{now: now, tunerLimit: tunerLimit, slotLimit: slotLimit, queueLimit: queueLimit, live: live, vod: vod}
}

func (r *Registry) Start() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !r.started.IsZero() {
		return false
	}
	r.started = r.now()
	for i := range r.counts {
		r.counts[i].inFlight = make(map[uint64]time.Time)
	}
	r.sample(r.started)
	return true
}

func (r *Registry) Run(ctx context.Context) {
	timer := time.NewTicker(sampleInterval)
	defer timer.Stop()
	defer func() {
		r.mu.Lock()
		r.stopped = true
		r.mu.Unlock()
	}()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			r.mu.Lock()
			r.sample(r.now())
			r.mu.Unlock()
		}
	}
}

func (r *Registry) Begin(kind string, recovered bool) func(string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.started.IsZero() || r.stopped {
		return func(string) {}
	}
	index := slices.Index(kinds[:], kind)
	if index < 0 {
		r.unclassified++
		return func(string) {}
	}
	c := &r.counts[index]
	r.sequence++
	token := r.sequence
	start := r.now()
	c.inFlight[token] = start
	c.claimed++
	if recovered {
		c.recovered++
	}
	return func(outcome string) {
		r.mu.Lock()
		defer r.mu.Unlock()
		if _, inFlight := c.inFlight[token]; !inFlight {
			return
		}
		delete(c.inFlight, token)
		o := slices.Index(outcomes[:], outcome)
		if r.stopped || o < 0 {
			return
		}
		end := r.now()
		c.outcomes[o]++
		if len(r.attempts) == attemptCap {
			r.evicted = r.attempts[0].end
			r.attempts = r.attempts[1:]
		}
		r.attempts = append(r.attempts, attempt{index, o, end, max(0, end.Sub(start))})
	}
}

func milliseconds(d time.Duration) int64 {
	return int64(math.Round(float64(d) / float64(time.Millisecond)))
}

func (r *Registry) peek() gauges {
	var g gauges
	if r.live != nil {
		g.live = r.live()
	}
	if r.vod != nil {
		g.vod = r.vod()
	}
	return g
}

func (r *Registry) sample(now time.Time) {
	interval := time.Duration(0)
	if !r.last.IsZero() {
		interval = max(0, now.Sub(r.last))
	}
	missed := 0
	if interval > sampleInterval*3/2 {
		missed = int(math.Round(float64(interval)/float64(sampleInterval))) - 1
	}
	current := totals{hits: r.previous.hits, renders: r.previous.renders}
	for _, c := range r.counts {
		current.finished += countFinished(c.outcomes)
		current.retry += c.outcomes[5]
		current.lost += c.outcomes[6]
	}
	s := fields{
		"at": now.UnixMilli(), "elapsedMs": milliseconds(now.Sub(r.started)),
		"intervalMs": milliseconds(interval), "missedBefore": missed,
		"liveTunersUsed": 0, "liveViewerLeases": 0, "liveCacheReservedBytes": nil,
		"vodSlotsActive": 0, "vodSlotsQueued": 0, "vodCacheReservedBytes": nil,
		"attemptsFinished": current.finished - r.previous.finished,
		"attemptsRetry":    current.retry - r.previous.retry,
		"attemptsLost":     current.lost - r.previous.lost,
		"vodHits":          nil, "vodRenders": nil,
	}
	g := r.peek()
	if live := g.live; live != nil {
		s["liveTunersUsed"], s["liveViewerLeases"], s["liveCacheReservedBytes"] = live.Used, live.Viewers, live.Reserved
	}
	if vod := g.vod; vod != nil {
		s["vodSlotsActive"], s["vodSlotsQueued"], s["vodCacheReservedBytes"] = vod.Active, vod.Queued, vod.Reserved
		s["vodHits"], s["vodRenders"] = vod.Hits-r.previous.hits, vod.Renders-r.previous.renders
		current.hits, current.renders = vod.Hits, vod.Renders
	}
	if len(r.timeline) == timelineCap {
		r.timeline = r.timeline[1:]
	}
	r.timeline = append(r.timeline, s)
	r.previous, r.last = current, now
	r.taken++
	r.missed += missed
}

func outcomeFields(counts [len(outcomes)]int) fields {
	result := make(fields, len(outcomes))
	for i, name := range outcomes {
		result[name] = counts[i]
	}
	return result
}

func countFinished(counts [len(outcomes)]int) int {
	total := 0
	for _, n := range counts {
		total += n
	}
	return total
}

func summarize(attempts []attempt) fields {
	var counts [len(outcomes)]int
	durations := make([]time.Duration, 0, len(attempts))
	for _, a := range attempts {
		counts[a.outcome]++
		durations = append(durations, a.duration)
	}
	result := fields{"finished": len(durations), "outcomes": outcomeFields(counts), "retryShare": nil, "duration": nil}
	if len(durations) > 0 {
		slices.Sort(durations)
		n := len(durations)
		result["retryShare"] = float64(counts[5]) / float64(n)
		result["duration"] = fields{
			"count": n, "p50Ms": milliseconds(durations[(n+1)/2-1]),
			"p95Ms": milliseconds(durations[(95*n+99)/100-1]), "maxMs": milliseconds(durations[n-1]),
		}
	}
	return result
}

func (r *Registry) Snapshot() map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := r.now()
	state := "not-started"
	var started, uptime, last any
	var covered int64
	var truncated bool
	var all []attempt
	var byKind [len(kinds)][]attempt
	if !r.started.IsZero() {
		state = "observing"
		if r.stopped {
			state = "stopped"
		}
		started, uptime, last = r.started.UnixMilli(), milliseconds(max(0, now.Sub(r.started))), r.last.UnixMilli()
		cutoff := now.Add(-window)
		if cutoff.Before(r.started) {
			cutoff = r.started
		}
		truncated = !r.evicted.Before(cutoff)
		coveredFrom := cutoff
		if truncated {
			coveredFrom = r.evicted
		}
		covered = milliseconds(max(0, now.Sub(coveredFrom)))
		for _, a := range r.attempts {
			if a.end.Before(cutoff) || !a.end.After(r.evicted) || a.end.After(now) {
				continue
			}
			all = append(all, a)
			byKind[a.kind] = append(byKind[a.kind], a)
		}
	}
	jobKinds := make([]fields, 0, len(kinds))
	for i, kind := range kinds {
		c := r.counts[i]
		var oldest any
		var age time.Duration
		for _, start := range c.inFlight {
			age = max(age, now.Sub(start))
			oldest = milliseconds(age)
		}
		jobKinds = append(jobKinds, fields{
			"kind": kind, "inFlight": len(c.inFlight), "oldestInFlightMs": oldest,
			"sinceStart": fields{"claimed": c.claimed, "recoveredLeases": c.recovered, "finished": countFinished(c.outcomes), "outcomes": outcomeFields(c.outcomes)},
			"window":     summarize(byKind[i]),
		})
	}
	g := r.peek()
	return fields{
		"scope": "server-process", "generatedAt": now.UnixMilli(),
		"observation": fields{
			"state": state, "startedAt": started, "uptimeMs": uptime, "sampleIntervalMs": sampleInterval.Milliseconds(),
			"windowMs": window.Milliseconds(), "timelineCapacity": timelineCap, "attemptCapacity": attemptCap,
			"samplesTaken": r.taken, "missedSamples": r.missed, "lastSampleAt": last,
			"window": fields{"coveredMs": covered, "truncated": truncated}, "unclassifiedAttempts": r.unclassified,
		},
		"jobs": fields{"kinds": jobKinds, "window": summarize(all)},
		"live": r.liveFields(g.live), "vod": r.vodFields(g.vod),
		"timeline": timelineSnapshot(r.timeline),
	}
}

func (r *Registry) liveFields(live *Live) fields {
	if live != nil {
		return fields{
			"state": "active", "tunersUsed": live.Used, "tunerLimit": live.Limit, "viewerLeases": live.Viewers,
			"transports": live.Transports, "videoModes": live.Modes, "cacheReservedBytes": live.Reserved, "cacheLimitBytes": live.Maximum,
		}
	}
	return fields{
		"state": "not-started", "tunersUsed": 0, "tunerLimit": r.tunerLimit, "viewerLeases": 0,
		"transports": fields{"awaiting": 0, "starting": 0, "live": 0, "ended": 0, "failed": 0, "stopping": 0},
		"videoModes": fields{"adaptive": 0, "copy": 0}, "cacheReservedBytes": nil, "cacheLimitBytes": nil,
	}
}

func (r *Registry) vodFields(vod *VOD) fields {
	if vod != nil {
		return fields{
			"state": "active", "slotsActive": vod.Active, "slotsQueued": vod.Queued, "slotLimit": r.slotLimit, "queueLimit": r.queueLimit,
			"cacheAllocatedBytes": vod.Allocated, "cacheReservedBytes": vod.Reserved, "cacheLimitBytes": vod.Maximum, "cachedOutputs": vod.Files,
			"hitsSinceCacheOpened": vod.Hits, "rendersSinceCacheOpened": vod.Renders,
		}
	}
	return fields{
		"state": "not-started", "slotsActive": 0, "slotsQueued": 0, "slotLimit": r.slotLimit, "queueLimit": r.queueLimit,
		"cacheAllocatedBytes": nil, "cacheReservedBytes": nil, "cacheLimitBytes": nil, "cachedOutputs": nil,
		"hitsSinceCacheOpened": nil, "rendersSinceCacheOpened": nil,
	}
}

func timelineSnapshot(timeline []fields) []fields {
	result := make([]fields, 0, len(timeline))
	for _, sample := range timeline {
		result = append(result, maps.Clone(sample))
	}
	return result
}
