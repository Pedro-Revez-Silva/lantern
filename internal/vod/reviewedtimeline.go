package vod

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
)

type ReviewedVideo struct {
	Index     int    `json:"index"`
	Codec     string `json:"codec"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	TBNum     int64  `json:"tbNum"`
	TBDen     int64  `json:"tbDen"`
	FPSNum    int64  `json:"fpsNum"`
	FPSDen    int64  `json:"fpsDen"`
	OriginPts int64  `json:"originPts"`
	Frames    int    `json:"frames"`
}

type ReviewedAudio struct {
	Index      int    `json:"index"`
	Codec      string `json:"codec"`
	SampleRate int    `json:"sampleRate"`
	Channels   int    `json:"channels"`
	TBNum      int64  `json:"tbNum"`
	TBDen      int64  `json:"tbDen"`
	StartPts   int64  `json:"startPts"`
	EndPts     int64  `json:"endPts"`
}

type ReviewedSubtitle struct {
	Index int    `json:"index"`
	Codec string `json:"codec"`
	Text  bool   `json:"text"`
}

type ReviewedTimeline struct {
	Version       int                `json:"version"`
	FormatStartUs int64              `json:"formatStartUs"`
	Duration      float64            `json:"duration"`
	Video         ReviewedVideo      `json:"video"`
	Audio         []ReviewedAudio    `json:"audio"`
	Subtitles     []ReviewedSubtitle `json:"subtitles"`
}

func ReadReviewedTimeline(data []byte) (ReviewedTimeline, error) {
	var timeline ReviewedTimeline
	if err := readCanonicalReview(data, &timeline); err != nil || !timeline.valid() {
		return ReviewedTimeline{}, ErrPlan
	}
	return timeline, nil
}

func readCanonicalReview(data []byte, out any) error {
	if len(data) == 0 || len(data) > 1048576 {
		return ErrPlan
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(out); err != nil || decoder.Decode(new(any)) != io.EOF {
		return ErrPlan
	}
	var source bytes.Buffer
	if err := json.Compact(&source, data); err != nil {
		return ErrPlan
	}
	var canonical bytes.Buffer
	encoder := json.NewEncoder(&canonical)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(out); err != nil || !bytes.Equal(bytes.TrimSuffix(canonical.Bytes(), []byte{'\n'}), source.Bytes()) {
		return ErrPlan
	}
	return nil
}

func reviewedRatio(n, d int64) bool {
	return n > 0 && n <= math.MaxInt32 && d > 0 && d <= math.MaxInt32
}

func (t ReviewedTimeline) valid() bool {
	v := t.Video
	if t.Version != 1 || t.FormatStartUs < -maxSafeInteger || t.FormatStartUs > maxSafeInteger || !finite(t.Duration) ||
		t.Duration <= 0 || t.Duration > clockMaximum || !streamIndex(v.Index) || v.Codec == "" ||
		v.Width < 1 || v.Width > 8192 || v.Height < 1 || v.Height > 8192 ||
		!reviewedRatio(v.TBNum, v.TBDen) || !reviewedRatio(v.FPSNum, v.FPSDen) || t.FPS() < 1 || t.FPS() > 60 ||
		v.OriginPts < -maxSafeInteger || v.OriginPts > maxSafeInteger || v.Frames < 1 || v.Frames > 60*clockMaximum ||
		t.frames(float64(v.Frames)) > clockMaximum || math.Abs(t.ClockTime(0)) > clockMaximum || t.Subtitles == nil || len(t.Audio) == 0 || len(t.Audio)+len(t.Subtitles) > maxStream {
		return false
	}
	var streams [maxStream + 1]bool
	streams[v.Index] = true
	for _, audio := range t.Audio {
		if !streamIndex(audio.Index) || streams[audio.Index] || audio.Codec == "" || audio.SampleRate < 1 || audio.Channels < 1 ||
			!reviewedRatio(audio.TBNum, audio.TBDen) || audio.StartPts < -maxSafeInteger ||
			audio.EndPts > maxSafeInteger || audio.EndPts < audio.StartPts {
			return false
		}
		streams[audio.Index] = true
	}
	for _, subs := range t.Subtitles {
		if !streamIndex(subs.Index) || streams[subs.Index] || subs.Codec == "" {
			return false
		}
		streams[subs.Index] = true
	}
	return true
}

func (t ReviewedTimeline) FPS() float64 {
	return float64(t.Video.FPSNum) / float64(t.Video.FPSDen)
}

func (t ReviewedTimeline) frames(count float64) float64 {
	return count * float64(t.Video.FPSDen) / float64(t.Video.FPSNum)
}

func (t ReviewedTimeline) absolute(frame float64) float64 {
	return float64(t.Video.OriginPts)*float64(t.Video.TBNum)/float64(t.Video.TBDen) + t.frames(frame)
}

func (t ReviewedTimeline) ClockTime(frame float64) float64 {
	return t.absolute(frame) - float64(t.FormatStartUs)/1e6
}
