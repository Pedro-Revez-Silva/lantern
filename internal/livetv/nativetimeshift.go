package livetv

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

var nativeShiftSegment = regexp.MustCompile(`^seg([0-9]+)-([0-9]+)\.ts$`)

type nativeShiftEntry struct {
	ShiftEntry
	bytes int64
}

type nativeShiftRendition struct {
	entries []nativeShiftEntry
	next    int64
	clock   float64
	floor   int64
}

type NativeShiftIndex struct {
	mu          sync.Mutex
	renditions  []nativeShiftRendition
	seconds     int
	independent bool
	interrupted bool
	bytes       int64
}

func NewNativeShiftIndex(renditions, seconds int, independent bool) *NativeShiftIndex {
	return &NativeShiftIndex{
		renditions: make([]nativeShiftRendition, renditions), seconds: seconds, independent: independent,
	}
}

func nativeSegmentNumber(name string) (int, int64) {
	pieces := nativeShiftSegment.FindStringSubmatch(name)
	if pieces == nil {
		return -1, -1
	}
	rung, err := strconv.Atoi(pieces[1])
	seq, errSeq := strconv.ParseInt(pieces[2], 10, 64)
	if err != nil || errSeq != nil {
		return -1, -1
	}
	return rung, seq
}

func nativeMediaSequence(line string) int64 {
	seq, err := strconv.ParseInt(strings.TrimPrefix(line, "#EXT-X-MEDIA-SEQUENCE:"), 10, 64)
	if err != nil || seq < 0 {
		return -1
	}
	return seq
}

func (n *NativeShiftIndex) Observe(rung int, text string, size func(string) (int64, bool)) {
	n.mu.Lock()
	defer n.mu.Unlock()
	r := &n.renditions[rung]
	seq, duration, discontinuity := int64(-1), 0.0, false
	for raw := range strings.SplitSeq(text, "\n") {
		line := strings.TrimSpace(raw)
		switch {
		case strings.HasPrefix(line, "#EXT-X-MEDIA-SEQUENCE:"):
			seq = nativeMediaSequence(line)
			r.floor = max(r.floor, seq)
		case line == "#EXT-X-DISCONTINUITY":
			discontinuity = true
		case strings.HasPrefix(line, "#EXTINF:"):
			value, _, _ := strings.Cut(line[8:], ",")
			duration, _ = strconv.ParseFloat(value, 64)
		case line != "" && line[0] != '#':
			gotRung, gotSeq := nativeSegmentNumber(line)
			if gotRung != rung || gotSeq != seq || seq < 0 || seq > 1_000_000_000 || !(duration > 0 && duration <= 60) {
				n.interrupted = true
				return
			}
			if seq >= r.next {
				if discontinuity || seq != r.next {
					n.interrupted = true
				}
				bytes, found := size(line)
				if !found {
					n.interrupted = true
				}
				r.entries = append(r.entries, nativeShiftEntry{
					ShiftEntry: ShiftEntry{Sequence: seq, Name: line, Start: r.clock, Duration: duration}, bytes: bytes,
				})
				n.bytes += bytes
				r.clock += duration
				r.next = seq + 1
			}
			seq++
			duration, discontinuity = 0, false
		}
	}
}

func (n *NativeShiftIndex) Floor(rung int, text string) {
	if rung < 0 || rung >= len(n.renditions) {
		return
	}
	for raw := range strings.SplitSeq(text, "\n") {
		if strings.HasPrefix(raw, "#EXT-X-MEDIA-SEQUENCE:") {
			n.mu.Lock()
			r := &n.renditions[rung]
			r.floor = max(r.floor, nativeMediaSequence(raw))
			n.mu.Unlock()
			return
		}
	}
}

func (n *NativeShiftIndex) Live(name string) bool {
	rung, seq := nativeSegmentNumber(name)
	n.mu.Lock()
	defer n.mu.Unlock()
	return rung >= 0 && rung < len(n.renditions) && seq >= n.renditions[rung].floor-2
}

func (n *NativeShiftIndex) Retained(name string) bool {
	rung, seq := nativeSegmentNumber(name)
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.interrupted || rung < 0 || rung >= len(n.renditions) {
		return false
	}
	entries := n.renditions[rung].entries
	for _, entry := range entries {
		if entry.Sequence >= seq {
			return entry.Name == name
		}
	}
	return false
}

func (n *NativeShiftIndex) Prune(budget int64, remove func(string) error) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	window := n.seconds
	if n.interrupted {
		window = 0
	}
	drop := func(r *nativeShiftRendition) error {
		entry := r.entries[0]
		if err := remove(entry.Name); err != nil {
			return err
		}
		n.bytes -= entry.bytes
		r.entries = r.entries[1:]
		return nil
	}
	for i := range n.renditions {
		r := &n.renditions[i]
		for len(r.entries) > 0 && r.entries[0].Sequence < r.floor-2 && r.entries[0].Start < r.clock-float64(window)-0.001 {
			if err := drop(r); err != nil {
				return err
			}
		}
	}
	for n.bytes > budget {
		var oldest *nativeShiftRendition
		for i := range n.renditions {
			r := &n.renditions[i]
			if len(r.entries) > 0 && r.entries[0].Sequence < r.floor-2 && (oldest == nil || r.entries[0].Start < oldest.entries[0].Start) {
				oldest = r
			}
		}
		if oldest == nil {
			break
		}
		if err := drop(oldest); err != nil {
			return err
		}
	}
	return nil
}

func (n *NativeShiftIndex) boundsLocked() *ShiftBounds {
	if n.interrupted {
		return nil
	}
	floor, live := 0.0, math.Inf(1)
	for _, r := range n.renditions {
		if len(r.entries) == 0 {
			return nil
		}
		floor = max(floor, r.entries[0].Start)
		live = min(live, r.clock)
	}
	for _, entry := range n.renditions[0].entries {
		if entry.Start >= floor-0.05 && entry.Start < live {
			return &ShiftBounds{Oldest: roundedShiftTime(entry.Start), Live: roundedShiftTime(live)}
		}
	}
	return nil
}

func (n *NativeShiftIndex) State() ShiftState {
	n.mu.Lock()
	defer n.mu.Unlock()
	state := ShiftState{Bounds: n.boundsLocked(), Generation: 1}
	if n.interrupted {
		state.Reason = "interrupted"
	}
	return state
}

func (n *NativeShiftIndex) Facts() ShiftFacts {
	n.mu.Lock()
	defer n.mu.Unlock()
	facts := ShiftFacts{State: "recording", ReservedSeconds: n.seconds, RetainedBytes: n.bytes}
	if n.interrupted {
		facts.State = "interrupted"
	}
	if bounds := n.boundsLocked(); bounds != nil {
		facts.RetainedSeconds = int(math.Floor(bounds.Live - bounds.Oldest + 0.5))
	}
	return facts
}

func (n *NativeShiftIndex) Snapshot(target ShiftTarget, master string) (ShiftSnapshot, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	bounds := n.boundsLocked()
	if bounds == nil {
		return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
	}
	at := target.Seconds
	if target.Oldest {
		at = bounds.Oldest
	} else if target.Behind {
		at = bounds.Live - target.Seconds
	}
	if at < bounds.Oldest-0.001 {
		return ShiftSnapshot{}, api.Fail(410, shiftTooOld)
	}
	reference := n.renditions[0].entries
	var candidates []nativeShiftEntry
	for _, segment := range reference {
		if segment.Start >= bounds.Oldest-0.001 && segment.Start+segment.Duration <= bounds.Live+0.001 {
			candidates = append(candidates, segment)
		}
	}
	if len(candidates) == 0 {
		return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
	}
	limit := bounds.Live - max(shiftGuardSeconds, candidates[len(candidates)-1].Duration)
	clamped := at > limit
	at = min(at, limit)
	chosen := candidates[0].Start
	for _, segment := range candidates {
		if segment.Start <= at+0.001 {
			chosen = segment.Start
		}
	}
	snapshot := ShiftSnapshot{ShiftBounds: *bounds, Start: bounds.Oldest, End: bounds.Live, Position: roundedShiftTime(chosen),
		Clamped: clamped, Generation: 1, Master: master, Names: map[string]bool{}}
	for _, rendition := range n.renditions {
		var first *nativeShiftEntry
		var last, longest float64
		var lines strings.Builder
		for _, e := range rendition.entries {
			if e.Start+e.Duration <= bounds.Oldest+0.05 || e.Start >= bounds.Live-0.05 {
				continue
			}
			if first == nil {
				first = &e
			}
			last, longest = e.Start+e.Duration, max(longest, e.Duration)
			fmt.Fprintf(&lines, "#EXTINF:%s,\n%s\n", jsjson.FormatFixed(e.Duration, 6), e.Name)
			snapshot.Names[e.Name] = true
		}
		if first == nil {
			return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
		}
		header := fmt.Sprintf("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n#EXT-X-PLAYLIST-TYPE:VOD\n",
			int(math.Ceil(longest)), first.Sequence)
		if n.independent {
			header += "#EXT-X-INDEPENDENT-SEGMENTS\n"
		}
		snapshot.Variants = append(snapshot.Variants, header+lines.String()+"#EXT-X-ENDLIST\n")
		snapshot.End = min(snapshot.End, last)
	}
	snapshot.End = roundedShiftTime(snapshot.End)
	return snapshot, nil
}
