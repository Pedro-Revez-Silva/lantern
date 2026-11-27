package vod

import (
	"math"
	"sort"
)

const (
	CapabilityContract  = "lantern-vod-capabilities-1"
	CapabilityMaxLevels = 8
)

type LevelFacts struct {
	ID          string  `json:"id"`
	Height      float64 `json:"height"`
	Width       float64 `json:"width"`
	VideoHeight float64 `json:"videoHeight"`
	FrameRate   float64 `json:"frameRate"`
	Bitrate     float64 `json:"bitrate"`
	Bandwidth   float64 `json:"bandwidth"`
	VideoCodec  string  `json:"videoCodec"`
}

type AudioFacts struct {
	Codec      string `json:"codec"`
	SampleRate int    `json:"sampleRate"`
	Channels   int    `json:"channels"`
	Bitrate    int    `json:"bitrate"`
}

var AutoAudio = AudioFacts{Codec: "mp4a.40.2", SampleRate: 48000, Channels: 2, Bitrate: 128000}

func AutoLevelFacts(level PlaybackLevel, frameRate float64, codec string, audio bool) LevelFacts {
	total := level.Bitrate
	if audio {
		total += float64(AutoAudio.Bitrate)
	}
	return LevelFacts{ID: level.ID, Height: level.Height, Width: level.Width, VideoHeight: level.VideoHeight, FrameRate: frameRate, Bitrate: level.Bitrate, Bandwidth: math.Ceil(total * 1.15), VideoCodec: codec}
}

type Observation struct {
	ID     string `json:"id"`
	Decode string `json:"decode"`
	Smooth *bool  `json:"smooth"`
}

type Evidence struct {
	Contract string        `json:"contract"`
	Source   string        `json:"source"`
	Reason   *string       `json:"reason,omitempty"`
	Levels   []Observation `json:"levels"`
}

type Removal struct {
	ID     string  `json:"id"`
	Height float64 `json:"height"`
	Reason string  `json:"reason"`
}

type Decision struct {
	Source    string    `json:"source"`
	Reason    *string   `json:"reason"`
	State     string    `json:"state"`
	Allowed   []string  `json:"allowed"`
	Removed   []Removal `json:"removed"`
	Bound     *float64  `json:"bound"`
	Unchecked []string  `json:"unchecked"`
}

func EvidenceProblem(levels []LevelFacts, evidence Evidence) string {
	if evidence.Contract != CapabilityContract {
		return "contract"
	}
	offered := map[string]bool{}
	for _, l := range levels {
		offered[l.ID] = true
	}
	seen := map[string]bool{}
	if len(evidence.Levels) != len(offered) {
		return "levels"
	}
	for _, item := range evidence.Levels {
		if !offered[item.ID] || seen[item.ID] {
			return "levels"
		}
		seen[item.ID] = true
	}
	unchecked := evidence.Source == "not-checked"
	if unchecked != (evidence.Reason != nil) {
		return "reason"
	}
	any := func(test func(Observation) bool) bool {
		for _, l := range evidence.Levels {
			if test(l) {
				return true
			}
		}
		return false
	}
	if unchecked && any(func(l Observation) bool { return l.Decode != "unknown" || l.Smooth != nil }) {
		return "unchecked"
	}
	if evidence.Source != "media-capabilities" && any(func(l Observation) bool { return l.Smooth != nil }) {
		return "smooth"
	}
	if evidence.Source == "media-capabilities" && any(func(l Observation) bool { return l.Decode == "unknown" && l.Smooth != nil }) {
		return "smooth"
	}
	if evidence.Source == "avplay-observed" {
		if any(func(l Observation) bool { return l.Decode == "supported" }) {
			return "avplay"
		}
		if !any(func(l Observation) bool { return l.Decode == "unsupported" }) {
			return "avplay"
		}
	}
	if evidence.Source == "media-source" && any(func(l Observation) bool { return l.Decode == "supported" }) {
		return "media-source"
	}
	return ""
}

func DecideAuto(levels []LevelFacts, evidence Evidence) (Decision, bool) {
	byID := map[string]Observation{}
	for _, l := range evidence.Levels {
		byID[l.ID] = l
	}
	removed := []Removal{}
	var decodable []LevelFacts
	for _, level := range levels {
		if observed, ok := byID[level.ID]; ok && observed.Decode == "unsupported" {
			removed = append(removed, Removal{ID: level.ID, Height: level.Height, Reason: "unsupported"})
			continue
		}
		decodable = append(decodable, level)
	}
	if len(decodable) == 0 {
		return Decision{Removed: removed}, false
	}
	var smooth []LevelFacts
	for _, level := range decodable {
		if observed, ok := byID[level.ID]; !ok || observed.Smooth == nil || *observed.Smooth {
			smooth = append(smooth, level)
		}
	}
	allowed := decodable
	if len(smooth) > 0 && len(smooth) < len(decodable) {
		ceiling := math.Inf(-1)
		for _, l := range smooth {
			ceiling = math.Max(ceiling, l.Height)
		}
		allowed = nil
		for _, level := range decodable {
			if level.Height <= ceiling {
				allowed = append(allowed, level)
				continue
			}
			removed = append(removed, Removal{ID: level.ID, Height: level.Height, Reason: "not-smooth"})
		}
	}
	sort.SliceStable(removed, func(i, j int) bool { return removed[i].Height < removed[j].Height })
	observed := false
	for _, l := range evidence.Levels {
		observed = observed || l.Decode != "unknown"
	}
	state := "unknown"
	if len(removed) > 0 {
		state = "bounded"
	} else if observed {
		state = "unchanged"
	}
	decision := Decision{Source: evidence.Source, Reason: evidence.Reason, State: state, Allowed: []string{}, Removed: removed, Unchecked: []string{}}
	for _, l := range allowed {
		decision.Allowed = append(decision.Allowed, l.ID)
	}
	if len(removed) > 0 {
		bound := math.Inf(-1)
		for _, l := range allowed {
			bound = math.Max(bound, l.Height)
		}
		decision.Bound = &bound
	}
	for _, l := range levels {
		if observed, ok := byID[l.ID]; ok && observed.Decode == "unknown" {
			decision.Unchecked = append(decision.Unchecked, l.ID)
		}
	}
	return decision, true
}
