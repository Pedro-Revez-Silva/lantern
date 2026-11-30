package livetv

import (
	"context"
	"fmt"
	"io"
	"math"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const (
	ShiftStarting     = "The pause buffer is not ready yet. Try again in a few seconds."
	ShiftPruned       = "This part of the pause buffer has expired. Return to live or choose a later point."
	shiftTooOld       = "That point is no longer in the pause buffer. Choose the oldest available point or return to live."
	shiftGuardSeconds = 4
	maxShiftPlaylist  = 256 << 10
)

type ShiftBounds struct {
	Oldest float64 `json:"oldest"`
	Live   float64 `json:"live"`
}

type ShiftState struct {
	Bounds            *ShiftBounds
	Generation        uint64
	PresentationDelay float64
	Reason            string
	Message           string
}

type ShiftTarget struct {
	Seconds float64
	Behind  bool
	Oldest  bool
}

type ShiftSnapshot struct {
	ShiftBounds
	Start             float64
	End               float64
	Position          float64
	Clamped           bool
	PresentationDelay float64
	Generation        uint64
	Master            string
	Variants          []string
	Names             map[string]bool
}

type ShiftArchive interface {
	State() ShiftState
	Snapshot(ShiftTarget) (ShiftSnapshot, error)
	Segment(context.Context, uint64, string, bool, func() error) (io.ReadCloser, error)
}

type ShiftFacts struct {
	State           string `json:"state"`
	ReservedSeconds int    `json:"reservedSeconds"`
	RetainedSeconds int    `json:"retainedSeconds"`
	RetainedBytes   int64  `json:"retainedBytes"`
}

type ShiftEntry struct {
	Sequence int64
	Epoch    int64
	Name     string
	Start    float64
	Duration float64
}

func roundedShiftTime(value float64) float64 {
	return math.Floor(value*1000+0.5) / 1000
}

func ProviderShiftBounds(entries []ShiftEntry) *ShiftBounds {
	if len(entries) < 3 {
		return nil
	}
	last := entries[len(entries)-1]
	live := last.Start + last.Duration
	oldest := entries[0].Start
	if live-oldest <= math.Max(shiftGuardSeconds, last.Duration) {
		return nil
	}
	return &ShiftBounds{Oldest: roundedShiftTime(oldest), Live: roundedShiftTime(live)}
}

func ProviderShiftSnapshot(entries []ShiftEntry, bounds ShiftBounds, target ShiftTarget, state ShiftState, master string) (ShiftSnapshot, error) {
	first, end := 0, len(entries)
	for first < end && entries[first].Start < bounds.Oldest-0.001 {
		first++
	}
	for end > first && entries[end-1].Start+entries[end-1].Duration > bounds.Live+0.001 {
		end--
	}
	list := entries[first:end]
	if len(list) == 0 {
		return ShiftSnapshot{}, api.Fail(409, ShiftStarting)
	}
	position := target.Seconds
	switch {
	case target.Oldest:
		position = bounds.Oldest
	case target.Behind:
		position = bounds.Live - target.Seconds
	}
	if position < bounds.Oldest-0.001 {
		return ShiftSnapshot{}, api.Fail(410, shiftTooOld)
	}
	limit := bounds.Live - math.Max(shiftGuardSeconds, list[len(list)-1].Duration)
	clamped := position > limit
	position = math.Min(position, limit)
	chosen, longest := list[0].Start, 0.0
	names := make(map[string]bool, len(list))
	var lines strings.Builder
	for i, entry := range list {
		longest = math.Max(longest, entry.Duration)
		if entry.Start <= position+0.001 {
			chosen = entry.Start
		}
		if i > 0 && entry.Epoch != list[i-1].Epoch {
			lines.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		lines.WriteString("#EXTINF:")
		lines.WriteString(jsjson.FormatFixed(entry.Duration, 6))
		lines.WriteString(",\n")
		lines.WriteString(entry.Name)
		lines.WriteByte('\n')
		names[entry.Name] = true
		if lines.Len() > maxShiftPlaylist {
			return ShiftSnapshot{}, api.Fail(503, "The pause buffer is too large to show right now. Return to live or try again.")
		}
	}
	variant := fmt.Sprintf("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n#EXT-X-DISCONTINUITY-SEQUENCE:%d\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-INDEPENDENT-SEGMENTS\n",
		int(math.Ceil(longest)), list[0].Sequence, list[0].Epoch) + lines.String() + "#EXT-X-ENDLIST\n"
	if len(variant) > maxShiftPlaylist {
		return ShiftSnapshot{}, api.Fail(503, "The pause buffer is too large to show right now. Return to live or try again.")
	}
	if master == "" {
		master = variant
	}
	return ShiftSnapshot{
		ShiftBounds: bounds, Start: bounds.Oldest, End: bounds.Live, Position: roundedShiftTime(chosen),
		Clamped: clamped, PresentationDelay: state.PresentationDelay, Generation: state.Generation,
		Master: master, Variants: []string{variant}, Names: names,
	}, nil
}
