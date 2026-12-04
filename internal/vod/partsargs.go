package vod

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"

	"lantern/internal/jsjson"
)

const PartsRenderVersion = "episode-parts-render-v3"

type PartGeometry struct {
	Width, Height int
	X, Y          int
}

func FitPartPicture(displayWidth, displayHeight, width, height int) PartGeometry {
	factor := math.Min(float64(width)/float64(displayWidth), float64(height)/float64(displayHeight))
	w := min(width, max(2, int(math.Floor(float64(displayWidth)*factor/2))*2))
	h := min(height, max(2, int(math.Floor(float64(displayHeight)*factor/2))*2))
	return PartGeometry{Width: w, Height: h, X: (width - w) / 4 * 2, Y: (height - h) / 4 * 2}
}

type PartSegment struct {
	Plan      PartsClock
	Index     int
	Origin    float64
	Video     int
	Audio     *int
	Silence   bool
	Transport bool
	Level     Level
	LadderFPS float64
	Fit       *PartGeometry
	Captions  *BitmapAtlas
}

func (s PartSegment) valid() bool {
	if !s.Level.valid() || !finite(s.Origin, s.LadderFPS) || math.Abs(s.Origin) > float64(maxSafeInteger)/1e6 ||
		s.LadderFPS < 1 || s.LadderFPS > 60 || !streamIndex(s.Video) || s.Audio != nil && (!streamIndex(*s.Audio) || s.Silence) {
		return false
	}
	if s.Fit == nil {
		return true
	}
	f := *s.Fit
	return f.Width >= 2 && f.Width <= s.Level.Width && f.Height >= 2 && f.Height <= s.Level.VideoHeight &&
		f.X >= 0 && f.X <= s.Level.Width-f.Width && f.Y >= 0 && f.Y <= s.Level.VideoHeight-f.Height &&
		(f.Width|f.Height|f.X|f.Y)&1 == 0
}

func PartSegmentArgs(s PartSegment) (SegmentWork, error) {
	if !s.valid() {
		return SegmentWork{}, ErrPlan
	}
	cut, err := s.Plan.Cut(s.Index)
	if err != nil {
		return SegmentWork{}, err
	}
	part := s.Plan.Parts[cut.Part]
	fps, speed := part.rate(), cut.SourceStart
	audioStart := 0.0
	var filters, args []string
	var heldPicture *float64
	if s.Transport {
		transport, err := TransportCut(part.Clock, fps, cut.SourceStart, cut.SourceDuration, s.Origin)
		if err != nil {
			return SegmentWork{}, err
		}
		filters, speed, audioStart = transport.Filters, transport.Seek, *transport.AudioStart
		if transport.Held {
			heldPicture = part.Clock.LastFrame
			args = append(args, heldVideoErrorDetection, "explode")
		}
		args = append(args, "-copyts")
		if cut.SourceStart > 0 {
			args = append(args, "-ss", num(speed))
		}
		args = append(args, "-noaccurate_seek", "-t", num(*transport.ReadDuration))
	} else {
		if tail := (part.Clock.End - part.Clock.videoEnd()) / ClockRate; tail > 0 {
			filters = append(filters, "tpad=stop_mode=clone:stop_duration="+num(tail+1/fps))
		}
		filters = append(filters, VideoFilters(part.Clock, fps, cut.SourceStart, cut.SourceDuration, cut.SourceStart)...)
		args = append(args, "-ss", num(speed), "-noaccurate_seek")
	}
	args = append(args, "-protocol_whitelist", "file,pipe", "-i", SourceInput)
	separate := s.Transport && s.Audio != nil
	if separate {
		if cut.SourceStart > 0 {
			args = append(args, "-ss", num(cut.SourceStart))
		}
		args = append(args, "-protocol_whitelist", "file,pipe", "-i", SourceInput)
	}
	tail := []string{fmt.Sprintf("scale=%d:%d", s.Level.Width, s.Level.VideoHeight)}
	if fit := s.Fit; fit != nil {
		tail = []string{fmt.Sprintf("scale=%d:%d", fit.Width, fit.Height), "setsar=1",
			fmt.Sprintf("pad=%d:%d:%d:%d:black", s.Level.Width, s.Level.VideoHeight, fit.X, fit.Y)}
	}
	tail = append(tail, "setsar=1", "format=yuv420p")
	var graph []string
	videoMap := "0:" + strconv.Itoa(s.Video)
	if s.Captions != nil {
		grid := bitmapGrid{phase: part.Clock.Phase, fps: fps, start: cut.SourceStart, length: cut.SourceDuration}
		if !grid.valid() || !s.Captions.valid(cut.SourceStart+cut.SourceDuration-cut.SourceStart) {
			return SegmentWork{}, ErrPlan
		}
		input := 1
		if separate {
			input = 2
		}
		graph = append(graph, bitmapOverlayGraph(s.Video, input, s.Captions.Overlays, filters, tail, grid.threshold))
		args = append(args, s.Captions.inputArgs()...)
		videoMap = "[v]"
	}
	samples := strconv.FormatInt(cut.AudioSamples, 10)
	if s.Silence {
		graph = append(graph, "anullsrc=r=48000:cl=stereo,atrim=end_sample="+samples+",asetpts=N/SR/TB[silence]")
	}
	args = append(args, "-t", num(math.Max(cut.SourceDuration, float64(cut.AudioSamples)/AudioRate)))
	if len(graph) > 0 {
		args = append(args, "-filter_complex", strings.Join(graph, ";"))
	}
	args = append(args, "-map", videoMap)
	switch {
	case s.Audio != nil:
		input := "0:"
		if separate {
			input = "1:"
		}
		args = append(args, "-map", input+strconv.Itoa(*s.Audio))
	case s.Silence:
		args = append(args, "-map", "[silence]")
	default:
		args = append(args, "-an")
	}
	args = append(args, "-sn", "-dn")
	if s.Captions == nil {
		args = append(args, "-vf", strings.Join(append(filters, tail...), ","))
	}
	bitrate := s.Level.Bitrate
	level := jsjson.FormatFixed(float64(H264Level(s.Level.Height, s.LadderFPS))/10, 1)
	gop := num(math.Max(1, Round(fps*2)))
	args = append(args, VideoClockArgs...)
	args = append(args, "-c:v", "libx264", "-x264-params", "fps="+num(fps), "-preset", "veryfast", "-profile:v", "high", "-level:v", level, "-bf", "0", "-threads", "2",
		"-b:v", strconv.Itoa(bitrate), "-maxrate", num(math.Ceil(float64(bitrate)*1.15)), "-bufsize", strconv.Itoa(bitrate*2),
		"-g", gop, "-keyint_min", gop, "-sc_threshold", "0", "-flags", "+cgop")
	if s.Audio != nil {
		args = append(args, "-af", "atrim=start="+num(audioStart)+":end="+num(audioStart+cut.SourceDuration)+",asetpts=PTS-"+num(audioStart)+
			"/TB,aresample=48000:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_len="+samples+",atrim=end_sample="+samples)
	}
	args = append(args, "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-avoid_negative_ts", "disabled",
		"-output_ts_offset", num(float64(cut.StartTicks+126000)/ClockRate), "-muxdelay", "0", "-muxpreload", "0", "-mpegts_copyts", "1", "-f", "mpegts")
	estimate := math.Ceil(float64(bitrate+128000)*cut.Duration/8*1.8) + 1048576
	return SegmentWork{Args: args, Estimate: estimate, Start: cut.SourceStart, Length: cut.SourceDuration, Verify: true,
		Transport: s.Transport, HeldPicture: heldPicture, Seeks: !s.Transport || cut.SourceStart > 0, ReadsAhead: s.Transport, SeparateAudio: separate}, nil
}

func CheckPartSegmentFrames(data []byte, cut PartCut) error {
	refusal := &Failure{Status: 503, Message: "This episode cut could not be verified. Reopen playback and try again."}
	var info struct {
		Frames []struct {
			Timestamp *int64 `json:"best_effort_timestamp"`
		} `json:"frames"`
	}
	if err := json.Unmarshal(data, &info); err != nil || len(info.Frames) != len(cut.Frames) || len(cut.Frames) == 0 {
		return refusal
	}
	for i, frame := range info.Frames {
		if frame.Timestamp == nil || *frame.Timestamp < -maxSafeInteger || *frame.Timestamp > maxSafeInteger {
			return refusal
		}
		delta := float64(*frame.Timestamp - cut.Frames[i] - 126000)
		if math.Abs(delta-Round(delta/tsWrap)*tsWrap) > 2 {
			return refusal
		}
	}
	return nil
}
