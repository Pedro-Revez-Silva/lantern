package vod

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"lantern/internal/jsjson"
)

const (
	ReviewedChunkSeconds  = 8
	ReviewedRangeRenderer = "range-pgs-frames-v2"
)

type ReviewedPlan struct {
	Timeline   ReviewedTimeline
	First, End int
}

func (p ReviewedPlan) valid() bool {
	return p.Timeline.valid() && p.First >= 0 && p.End > p.First && p.End <= p.Timeline.Video.Frames
}

func (p ReviewedPlan) Duration() float64 { return p.Timeline.frames(float64(p.End - p.First)) }

func (p ReviewedPlan) Count() int {
	frames := p.Timeline.Video
	return int(math.Ceil(float64(p.End-p.First) * float64(frames.FPSDen) / (ReviewedChunkSeconds * float64(frames.FPSNum))))
}

type ReviewedChunk struct {
	First, End      int
	Start, Duration float64
}

func (p ReviewedPlan) Chunk(index int) (ReviewedChunk, error) {
	if !p.valid() || index < 0 || index >= p.Count() {
		return ReviewedChunk{}, ErrSegment
	}
	v := p.Timeline.Video
	frame := func(i int) int {
		return min(p.End, p.First+int(math.Ceil(float64(ReviewedChunkSeconds*i)*float64(v.FPSNum)/float64(v.FPSDen))))
	}
	start, end := frame(index), frame(index+1)
	return ReviewedChunk{First: start, End: end, Start: p.Timeline.frames(float64(start - p.First)),
		Duration: p.Timeline.frames(float64(end - start))}, nil
}

func (t ReviewedTimeline) captionFrame(at float64) int {
	tick := float64(t.Video.TBNum) / float64(t.Video.TBDen)
	frame := float64(t.Video.FPSDen) / float64(t.Video.FPSNum)
	slack := math.Min(math.Max(tick, frame*0.01), frame/4)
	return int(math.Ceil((at-slack-t.ClockTime(0))*float64(t.Video.FPSNum)/float64(t.Video.FPSDen) - 1e-6))
}

func (t *BitmapTrack) framed(timeline ReviewedTimeline, first, end int) BitmapTrack {
	out := *t
	out.screens = nil
	if end <= first {
		return out
	}
	hold := sort.Search(len(t.screens), func(i int) bool { return timeline.captionFrame(t.screens[i].at) > first })
	for i := max(0, hold-1); i < len(t.screens); i++ {
		screen := t.screens[i]
		frame := timeline.captionFrame(screen.at)
		if frame >= end {
			break
		}
		screen.at = float64(max(first, frame))
		if n := len(out.screens); n > 0 && out.screens[n-1].at == screen.at {
			out.screens[n-1] = screen
		} else {
			out.screens = append(out.screens, screen)
		}
	}
	return out
}

func (t *BitmapTrack) ReviewedSelection(timeline ReviewedTimeline, first, end int) *BitmapTrack {
	framed := t.framed(timeline, first, end)
	return &framed
}

func (t *BitmapTrack) RangeHasForced(p ReviewedPlan) bool {
	if t.forced == 0 || p.End <= p.First {
		return false
	}
	hold := sort.Search(len(t.screens), func(i int) bool { return p.Timeline.captionFrame(t.screens[i].at) > p.First })
	for i := max(0, hold-1); i < len(t.screens); i++ {
		screen := t.screens[i]
		frame := p.Timeline.captionFrame(screen.at)
		if frame >= p.End {
			break
		}
		from, to := max(p.First, frame), p.End
		if i+1 < len(t.screens) {
			to = min(to, p.Timeline.captionFrame(t.screens[i+1].at))
		}
		if to > from {
			for _, placement := range screen.objects {
				if placement.forced {
					return true
				}
			}
		}
	}
	return false
}

type ReviewedSegment struct {
	Plan     ReviewedPlan
	Index    int
	Level    Level
	Audio    *int
	Captions *BitmapAtlas
}

func ReviewedSegmentArgs(s ReviewedSegment) (SegmentWork, error) {
	chunk, err := s.Plan.Chunk(s.Index)
	if err != nil {
		return SegmentWork{}, err
	}
	if !s.Level.valid() || s.Audio != nil && !streamIndex(*s.Audio) {
		return SegmentWork{}, ErrPlan
	}
	t := s.Plan.Timeline
	n := func(value float64) string { return jsjson.FormatFixed(value, 9) }
	videoStart, videoEnd := t.absolute(float64(chunk.First)-0.5), t.absolute(float64(chunk.End)-0.5)
	exactStart, exactEnd := t.absolute(float64(chunk.First)), t.absolute(float64(chunk.End))
	seek := math.Max(0, exactStart-float64(t.FormatStartUs)/1e6-1.5)
	samples := Round(chunk.Duration * 48000)
	picture := fmt.Sprintf("[0:%d]trim=start=%s:end=%s,setpts=PTS-%s/TB+%s/TB", t.Video.Index, n(videoStart), n(videoEnd), n(exactStart), n(chunk.Start))
	tail := fmt.Sprintf("scale=%d:%d,setsar=1,format=yuv420p", s.Level.Width, s.Level.VideoHeight)
	graph := picture + "," + tail + "[v]"
	args := []string{"-copyts", "-noaccurate_seek", "-ss", jsjson.FormatFixed(seek, 6), "-protocol_whitelist", "file,pipe", "-i", SourceInput}
	if s.Captions != nil {
		if !s.Captions.valid(float64(chunk.End - chunk.First)) {
			return SegmentWork{}, ErrPlan
		}
		for _, overlay := range s.Captions.Overlays {
			if overlay.From != math.Trunc(overlay.From) || overlay.To != math.Trunc(overlay.To) {
				return SegmentWork{}, ErrPlan
			}
		}
		args = append(args, s.Captions.inputArgs()...)
		graph = reviewedBitmapGraph(picture, tail, t.frames(1), chunk.Start, s.Captions.Overlays)
	}
	audio := []string{"-an"}
	if s.Audio != nil {
		graph += fmt.Sprintf(";[0:%d]atrim=start=%s:end=%s,asetpts=PTS-%s/TB+%s/TB,aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_len=%s,atrim=end_sample=%s[a]",
			*s.Audio, n(exactStart), n(exactEnd), n(exactStart), n(chunk.Start), num(samples), num(samples))
		audio = []string{"-map", "[a]"}
	}
	args = append(args, "-filter_complex", graph, "-map", "[v]")
	args = append(args, audio...)
	bitrate, fps := s.Level.Bitrate, t.FPS()
	gop := num(math.Max(1, Round(fps*2)))
	args = append(args, "-sn", "-dn", "-fps_mode", "passthrough", "-enc_time_base:v", fmt.Sprintf("%d:%d", t.Video.FPSDen, t.Video.FPSNum), "-c:v", "libx264", "-x264-params", fmt.Sprintf("fps=%d/%d", t.Video.FPSNum, t.Video.FPSDen),
		"-preset", "veryfast", "-bf", "0", "-profile:v", "high",
		"-level:v", jsjson.FormatFixed(float64(H264Level(s.Level.Height, fps))/10, 1), "-threads", "2", "-b:v", strconv.Itoa(bitrate),
		"-maxrate", num(math.Ceil(float64(bitrate)*1.15)), "-bufsize", strconv.Itoa(bitrate*2), "-g", gop, "-keyint_min", gop,
		"-sc_threshold", "0", "-flags", "+cgop", "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
		"-avoid_negative_ts", "disabled", "-output_ts_offset", "1.4", "-muxdelay", "0", "-muxpreload", "0", "-mpegts_copyts", "1", "-f", "mpegts")
	estimate := math.Ceil((float64(bitrate+128000)*chunk.Duration/8)*1.8) + 1048576
	return SegmentWork{Args: args, Estimate: estimate, Start: chunk.Start, Length: chunk.Duration, Seeks: true}, nil
}

func reviewedBitmapGraph(picture, tail string, frame, start float64, overlays []BitmapOverlay) string {
	var out strings.Builder
	out.WriteString(picture + "[p];[1:v]")
	if len(overlays) > 1 {
		fmt.Fprintf(&out, "split=%d", len(overlays))
	} else {
		out.WriteString("null")
	}
	for i := range overlays {
		fmt.Fprintf(&out, "[a%d]", i)
	}
	out.WriteByte(';')
	previous := "[p]"
	stamp := func(offset float64) string { return jsjson.FormatFixed(start+(offset-0.5)*frame, 9) }
	for i, overlay := range overlays {
		previous = writeBitmapOverlay(&out, "[a"+strconv.Itoa(i)+"]", previous, i, overlay, stamp)
	}
	out.WriteString(previous + tail + "[v]")
	return out.String()
}
