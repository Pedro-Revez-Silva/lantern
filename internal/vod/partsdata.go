package vod

import (
	"math"
	"slices"
)

const PartsContract = 1

type PartTrackFact struct {
	Index    int    `json:"index"`
	Codec    string `json:"codec"`
	Language string `json:"language"`
	Label    string `json:"label"`
}

type PartAudioFact struct {
	Index    int    `json:"index"`
	Codec    string `json:"codec"`
	Channels *int   `json:"channels"`
	Language string `json:"language"`
	Label    string `json:"label"`
}

type PartBitmapFact struct {
	Unavailable *string      `json:"unavailable"`
	Index       int          `json:"index"`
	Codec       string       `json:"codec"`
	Format      BitmapFormat `json:"format"`
	Language    string       `json:"language"`
	Label       string       `json:"label"`
	Canvas      *BitmapSize  `json:"canvas"`
}

type PartSidecarFact struct {
	ID       string `json:"id"`
	Language string `json:"language"`
	Label    string `json:"label"`
}

type PartVideoFact struct {
	Index  int    `json:"index"`
	Codec  string `json:"codec"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

type PartMemberFact struct {
	Ordinal    int               `json:"ordinal"`
	FileID     string            `json:"fileId"`
	Clock      Clock             `json:"clock"`
	FPSNum     int               `json:"fpsNum"`
	FPSDen     int               `json:"fpsDen"`
	Origin     float64           `json:"origin"`
	Transport  bool              `json:"transport"`
	FormatName string            `json:"formatName"`
	Video      PartVideoFact     `json:"video"`
	Display    Size              `json:"display"`
	Audio      []PartAudioFact   `json:"audio"`
	Text       []PartTrackFact   `json:"text"`
	Bitmap     []PartBitmapFact  `json:"bitmap"`
	Sidecars   []PartSidecarFact `json:"sidecars"`
}

type PartOutput struct {
	Size
	Reference int `json:"reference"`
}

type PartsTimeline struct {
	Version       int              `json:"version"`
	Clock         string           `json:"clock"`
	Duration      float64          `json:"duration"`
	DurationTicks int64            `json:"durationTicks"`
	Members       []PartMemberFact `json:"members"`
	Output        PartOutput       `json:"output"`
	MaxFPS        float64          `json:"maxFps"`
}

type PartCaptionRef struct {
	Kind  string `json:"kind"`
	Index *int   `json:"index,omitempty"`
	ID    string `json:"id,omitempty"`
}

type PartAudioMap struct {
	Label    string `json:"label"`
	Language string `json:"language"`
	Members  []*int `json:"members"`
}

type PartCaptionMap struct {
	Kind     string            `json:"kind"`
	Label    string            `json:"label"`
	Language string            `json:"language"`
	Members  []*PartCaptionRef `json:"members"`
}

type PartsMapping struct {
	Audio    []PartAudioMap   `json:"audio"`
	Captions []PartCaptionMap `json:"captions"`
}

func ReadPartsReview(timelineRaw, mappingRaw []byte) (PartsTimeline, PartsMapping, PartsClock, error) {
	var timeline PartsTimeline
	var mapping PartsMapping
	if readCanonicalReview(timelineRaw, &timeline) != nil || readCanonicalReview(mappingRaw, &mapping) != nil ||
		timeline.Version != PartsContract || timeline.Clock != PartsClockVersion || len(timeline.Members) < 2 || len(timeline.Members) > 8 ||
		mapping.Audio == nil || len(mapping.Audio) > 8 || mapping.Captions == nil || len(mapping.Captions) > 16 {
		return PartsTimeline{}, PartsMapping{}, PartsClock{}, ErrPlan
	}
	inputs := make([]PartClockInput, len(timeline.Members))
	var fps float64
	var output PartOutput
	for i, member := range timeline.Members {
		if !member.valid(i + 1) {
			return PartsTimeline{}, PartsMapping{}, PartsClock{}, ErrPlan
		}
		inputs[i] = PartClockInput{FileID: member.FileID, Clock: member.Clock, FPSNum: member.FPSNum, FPSDen: member.FPSDen}
		fps = math.Max(fps, inputs[i].rate())
		if member.Display.Width*member.Display.Height > output.Width*output.Height {
			output = PartOutput{Size: member.Display, Reference: i + 1}
		}
	}
	plan, err := NewPartsClock(inputs)
	if err != nil || plan.DurationTicks != timeline.DurationTicks || plan.Duration() != timeline.Duration || fps != timeline.MaxFPS || output != timeline.Output ||
		!mapping.valid(timeline.Members) {
		return PartsTimeline{}, PartsMapping{}, PartsClock{}, ErrPlan
	}
	return timeline, mapping, plan, nil
}

func (m PartMemberFact) valid(ordinal int) bool {
	if m.Ordinal != ordinal || !finite(m.Origin) || math.Abs(m.Origin) > float64(maxSafeInteger)/1e6 ||
		!streamIndex(m.Video.Index) || m.Video.Codec == "" || m.Video.Width < 1 || m.Video.Width > 8192 || m.Video.Height < 1 || m.Video.Height > 8192 ||
		m.Display.Width < 2 || m.Display.Width > 8192 || m.Display.Height < 2 || m.Display.Height > 8192 ||
		m.Audio == nil || m.Text == nil || m.Bitmap == nil || m.Sidecars == nil || len(m.Audio)+len(m.Text)+len(m.Bitmap) > maxStream {
		return false
	}
	var seen [maxStream + 1]bool
	seen[m.Video.Index] = true
	stream := func(index int, codec string) bool {
		if !streamIndex(index) || seen[index] || codec == "" {
			return false
		}
		seen[index] = true
		return true
	}
	for _, audio := range m.Audio {
		if !stream(audio.Index, audio.Codec) {
			return false
		}
	}
	for _, text := range m.Text {
		if !stream(text.Index, text.Codec) {
			return false
		}
	}
	for _, bitmap := range m.Bitmap {
		if !stream(bitmap.Index, bitmap.Codec) {
			return false
		}
		format := map[string]BitmapFormat{PGSCodec: BitmapPGS, DVDCodec: BitmapDVD, DVBCodec: BitmapDVB}[bitmap.Codec]
		if format == "" || bitmap.Format != format || bitmap.Canvas != nil &&
			(bitmap.Canvas.Width < 1 || bitmap.Canvas.Width > 8192 || bitmap.Canvas.Height < 1 || bitmap.Canvas.Height > 8192) {
			return false
		}
	}
	return true
}

func (m PartsMapping) valid(facts []PartMemberFact) bool {
	for _, audio := range m.Audio {
		if len(audio.Members) != len(facts) {
			return false
		}
		found := false
		for i, track := range audio.Members {
			if track == nil {
				continue
			}
			if !slices.ContainsFunc(facts[i].Audio, func(a PartAudioFact) bool { return a.Index == *track }) {
				return false
			}
			found = true
		}
		if !found {
			return false
		}
	}
	for _, caption := range m.Captions {
		if len(caption.Members) != len(facts) {
			return false
		}
		found := false
		for i, track := range caption.Members {
			if track == nil {
				continue
			}
			if !track.in(caption.Kind, facts[i]) {
				return false
			}
			found = true
		}
		if !found {
			return false
		}
	}
	return true
}

func (r PartCaptionRef) in(kind string, member PartMemberFact) bool {
	switch r.Kind {
	case "text":
		return kind == "text" && r.Index != nil && r.ID == "" && slices.ContainsFunc(member.Text, func(f PartTrackFact) bool { return f.Index == *r.Index })
	case "sidecar":
		return kind == "text" && r.Index == nil && r.ID != "" && slices.ContainsFunc(member.Sidecars, func(f PartSidecarFact) bool { return f.ID == r.ID })
	case "bitmap":
		return kind == "bitmap" && r.Index != nil && r.ID == "" && slices.ContainsFunc(member.Bitmap, func(f PartBitmapFact) bool { return f.Index == *r.Index && f.Unavailable == nil })
	}
	return false
}
