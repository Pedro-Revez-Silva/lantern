package vod

import (
	"encoding/json"
	"errors"
	"math"
	"regexp"
	"strconv"

	"lantern/internal/jsjson"
)

const (
	ClockRate        = 90000
	ClockVersion     = "segment-clock-v5"
	TailVersion      = "whole-tail-v2"
	TSVersion        = "ts-preroll-v3"
	AudioSeamVersion = "audio-seam-v1"
	AudioRate        = 48000
	clockMaximum     = 172800
	tsPreroll        = 30
	maxSafeInteger   = 1<<53 - 1
)

var (
	VideoClockArgs    = []string{"-enc_time_base:v", "1:90000", "-fps_mode", "passthrough"}
	ErrNoVideoClock   = errors.New("This source has no usable video clock.")
	ErrFrameRate      = errors.New("Invalid video frame rate.")
	ErrSegment        = errors.New("Invalid video segment.")
	ErrLastUnverified = &Failure{503, "The final source picture was not verified."}
)

func Round(x float64) float64 {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		return x
	}
	floor := math.Floor(x)
	if x-floor >= 0.5 {
		return floor + 1
	}
	return floor
}

func num(x float64) string {
	return jsjson.FormatNumber(x)
}

func safeInteger(x float64) bool {
	return x == math.Trunc(x) && math.Abs(x) <= maxSafeInteger
}

type Clock struct {
	Phase     float64  `json:"phase"`
	End       float64  `json:"end"`
	VideoEnd  *float64 `json:"videoEnd,omitempty"`
	Slack     float64  `json:"slack"`
	LastFrame *float64 `json:"lastFrame,omitempty"`
}

func (c Clock) videoEnd() float64 {
	if c.VideoEnd != nil {
		return *c.VideoEnd
	}
	return c.End
}

func finite(values ...float64) bool {
	for _, v := range values {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return false
		}
	}
	return true
}

func WholeClock(formatStart, videoStart, videoEnd, inputTick, mediaEnd float64) (Clock, error) {
	phase := Round((videoStart - formatStart) * ClockRate)
	end := Round((mediaEnd - formatStart) * ClockRate)
	pictureEnd := Round((videoEnd - formatStart) * ClockRate)
	if !finite(formatStart, videoStart, videoEnd, mediaEnd) || !safeInteger(phase) || !safeInteger(end) || !safeInteger(pictureEnd) ||
		pictureEnd <= phase || end < pictureEnd || end <= math.Max(phase, 0) || end > clockMaximum*ClockRate || math.Abs(phase) > clockMaximum*ClockRate {
		return Clock{}, ErrNoVideoClock
	}
	slack := 0.0
	if finite(inputTick) && inputTick > 0 {
		slack = math.Min(180, math.Ceil(inputTick*ClockRate)*2)
	}
	return Clock{Phase: phase, End: end, VideoEnd: &pictureEnd, Slack: slack}, nil
}

type Chunk struct {
	Start, End, Duration float64
}

type Plan struct {
	Duration       float64
	Count          int
	TargetDuration float64
	chunk          func(int) (Chunk, error)
}

func (p Plan) Chunk(index int) (Chunk, error) { return p.chunk(index) }

func gridTimestamp(phase, fps, index float64) float64 {
	return phase + Round(index*ClockRate/fps)
}

func firstGridFrame(phase, fps, begin float64) float64 {
	index := math.Max(0, math.Floor((begin-phase)*fps/ClockRate))
	if gridTimestamp(phase, fps, index) < begin {
		index++
	}
	return index
}

func WholePlan(c Clock, fps float64) (Plan, error) {
	if !finite(fps) || fps < 1 || fps > 60 {
		return Plan{}, ErrFrameRate
	}
	amount := (c.End - c.Phase) * fps / ClockRate
	nearest := Round(amount)
	phase := c.Phase / ClockRate
	frames := math.Ceil(amount)
	if math.Abs(amount-nearest) <= c.Slack*fps/ClockRate+1e-7 {
		frames = nearest
	}
	frames = math.Max(1, frames)
	last := gridTimestamp(c.Phase, fps, frames-1)
	duration := phase + frames/fps
	count := int(math.Max(1, math.Floor(last/(8*ClockRate))+1))
	chunk := func(index int) (Chunk, error) {
		if index < 0 || index >= count {
			return Chunk{}, ErrSegment
		}
		start := float64(index) * 8
		end := start + 8
		if index == count-1 {
			end = duration
		}
		return Chunk{start, end, end - start}, nil
	}
	final, _ := chunk(count - 1)
	return Plan{Duration: duration, Count: count, TargetDuration: math.Ceil(math.Max(8, final.Duration)), chunk: chunk}, nil
}

func hold(fps, length float64) []string {
	return []string{"settb=1/90000", "tpad=stop_mode=clone:stop_duration=" + num(length+1/fps)}
}

func VideoFilters(c Clock, fps, start, length, inputOffset float64) []string {
	return videoFilters(c, fps, start, length, inputOffset, false)
}

func videoFilters(c Clock, fps, start, length, inputOffset float64, preserveRate bool) []string {
	if preserveRate {
		shift := Round(start*ClockRate) - c.Phase
		return append(grid(c, fps, inputOffset),
			"trim=start_pts="+num(shift)+":end_pts="+num(shift+Round(length*ClockRate)))
	}
	return append(grid(c, fps, inputOffset),
		"setpts=PTS+("+num(c.Phase-Round(start*ClockRate))+")",
		"trim=start_pts=0:end_pts="+num(Round(length*ClockRate)))
}

func grid(c Clock, fps, inputOffset float64) []string {
	return []string{
		"settb=1/90000",
		"setpts=PTS+(" + num(Round(inputOffset*ClockRate)-c.Phase) + ")",
		"fps=fps=" + num(fps) + ":round=near:eof_action=pass",
		"settb=1/90000",
	}
}

type Cut struct {
	Seek          float64
	ReadDuration  *float64
	SeparateAudio bool
	Held          bool
	Filters       []string
	AudioStart    *float64
}

func TailCut(c Clock, fps, start, length, origin float64) (*Cut, error) {
	return tailCut(c, fps, start, length, origin, false)
}

func tailCut(c Clock, fps, start, length, origin float64, preserveRate bool) (*Cut, error) {
	videoEnd := c.videoEnd()
	if c.End <= videoEnd {
		return nil, nil
	}
	if c.LastFrame == nil || !safeInteger(*c.LastFrame) {
		return nil, ErrLastUnverified
	}
	last := *c.LastFrame
	if Round(start*ClockRate) <= last {
		return &Cut{Seek: start, Filters: append(hold(fps, length), videoFilters(c, fps, start, length, start, preserveRate)...)}, nil
	}
	seek := math.Max(0, math.Min(start, last/ClockRate)-2)
	read := last/ClockRate - seek + 1
	return &Cut{Seek: seek, ReadDuration: &read, SeparateAudio: true, Held: true, Filters: heldVideoFilters(c, fps, start, length, origin, last, preserveRate)}, nil
}

func heldVideoFilters(c Clock, fps, start, length, origin, last float64, preserveRate bool) []string {
	begin := Round(start * ClockRate)
	first := gridTimestamp(c.Phase, fps, firstGridFrame(c.Phase, fps, begin)) - begin
	filters := []string{
		"settb=1/90000",
		"setpts=PTS-(" + num(Round(origin*ClockRate)) + ")",
		"trim=start_pts=" + num(last) + ":end_pts=" + num(last+1),
		"showinfo@lantern_held=checksum=0",
		"setpts=PTS-STARTPTS",
		"fps=fps=" + num(fps) + ":round=near:eof_action=pass",
	}
	filters = append(filters, hold(fps, length)...)
	filters = append(filters, "setpts=PTS+("+num(first)+")")
	return append(filters, videoFilters(c, fps, start, length, start, preserveRate)...)
}

func TransportCut(c Clock, fps, start, length, origin float64) (*Cut, error) {
	return transportCut(c, fps, start, length, origin, false)
}

func transportCut(c Clock, fps, start, length, origin float64, preserveRate bool) (*Cut, error) {
	if !finite(fps) || fps < 1 || fps > 60 {
		return nil, ErrFrameRate
	}
	videoEndTicks := c.videoEnd()
	videoEnd := videoEndTicks / ClockRate
	seek := math.Max(0, math.Min(start, videoEnd)-tsPreroll)
	read := math.Min(videoEnd+1, start+length+1) - seek
	audioStart := origin + start
	begin := Round(start * ClockRate)
	var filters []string
	if c.End > videoEndTicks {
		if c.LastFrame != nil && safeInteger(*c.LastFrame) && *c.LastFrame >= c.Phase && *c.LastFrame < c.End {
			if last := *c.LastFrame; begin > last {
				seek := math.Max(0, last/ClockRate-tsPreroll)
				read := last/ClockRate - seek + 1
				return &Cut{Seek: seek, ReadDuration: &read, Held: true, Filters: heldVideoFilters(c, fps, start, length, origin, last, preserveRate), AudioStart: &audioStart}, nil
			}
		} else if begin >= videoEndTicks {
			return nil, ErrLastUnverified
		}
		filters = append(filters, "tpad=stop_mode=clone:stop_duration="+num(length+1/fps))
	}
	filters = append(filters, videoFilters(c, fps, start, length, -origin, preserveRate)...)
	return &Cut{Seek: seek, ReadDuration: &read, Filters: filters, AudioStart: &audioStart}, nil
}

func AudioChunkSamples(seconds float64) float64 {
	return Round(seconds * AudioRate)
}

func ExactAudioChunk(seconds float64) []string {
	samples := num(AudioChunkSamples(seconds))
	return []string{"aresample=48000:async=1:first_pts=0", "atrim=end_sample=" + samples, "apad=whole_len=" + samples}
}

const tsWrap = 1 << 33

var errTransportClock = &Failure{503, "The video cut could not be verified within the processing limit. Try Original or reopen playback."}

var heldPictureLog = regexp.MustCompile(`(?m)^\[showinfo@lantern_held @ 0x[0-9a-f]+\] \[info\] n:\s*\d+ pts:\s*(-?\d+) `)

var heldVideoDecodeError = regexp.MustCompile(`(?m)^\[vist#0:[^\]\r\n]+\](?: \[dec:[^\]\r\n]+\])? (?:\[(?:error|fatal|panic)\]|\[[a-z]+\] corrupt decoded frame\b)`)
var heldCorruptPacket = regexp.MustCompile(`(?m)^\[in#0/[^\]\r\n]+\] \[[a-z]+\] corrupt input packet in stream ([0-9]+)\b`)

func HeldPictureCheck(pts *float64, video int) func([]byte) error {
	if pts == nil {
		return nil
	}
	index := strconv.Itoa(video)
	return func(diagnostics []byte) error {
		matches := heldPictureLog.FindAllSubmatch(diagnostics, 2)
		if len(matches) != 1 || string(matches[0][1]) != num(*pts) || heldVideoDecodeError.Match(diagnostics) {
			return errTransportClock
		}
		for _, packet := range heldCorruptPacket.FindAllSubmatch(diagnostics, -1) {
			if string(packet[1]) == index {
				return errTransportClock
			}
		}
		return nil
	}
}

func CheckTransportFrames(output []byte, c Clock, fps, start, length float64) error {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(output, &top); err != nil || top == nil {
		return errors.New("the frame listing is not a JSON object")
	}
	var frames []json.RawMessage
	if raw, ok := top["frames"]; !ok || json.Unmarshal(raw, &frames) != nil || frames == nil {
		frames = nil
	}
	begin := Round(start * ClockRate)
	end := Round((start + length) * ClockRate)
	var expected []float64
	for n := firstGridFrame(c.Phase, fps, begin); len(expected) <= 482; n++ {
		at := gridTimestamp(c.Phase, fps, n)
		if at >= end {
			break
		}
		expected = append(expected, at+126000)
	}
	if len(expected) == 0 || len(expected) > 482 || frames == nil || len(frames) != len(expected) {
		return errTransportClock
	}
	for i, element := range frames {
		if string(element) == "null" {
			return errors.New("a listed frame is null")
		}
		var frame map[string]json.RawMessage
		if json.Unmarshal(element, &frame) != nil {
			return errTransportClock
		}
		raw, ok := frame["best_effort_timestamp"]
		if !ok {
			return errTransportClock
		}
		var value any
		if err := json.Unmarshal(raw, &value); err != nil {
			return errTransportClock
		}
		at, isNumber := value.(float64)
		if !isNumber || !safeInteger(at) {
			return errTransportClock
		}
		delta := at - expected[i]
		distance := delta - Round(delta/tsWrap)*tsWrap
		if math.Abs(distance) > 2 {
			return errTransportClock
		}
	}
	return nil
}
