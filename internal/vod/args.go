package vod

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
)

const (
	SourceInput   = "/proc/self/fd/3"
	VAAPIContract = "vaapi-h264-v2"
	maxStream     = 1023
)

var (
	ErrPlan     = errors.New("vod: the plan is outside the bounds Node enforces")
	vaapiDevice = regexp.MustCompile(`^/dev/dri/renderD[0-9]{1,4}$`)
	hdrFilters  = []string{"zscale=t=linear:npl=100", "format=gbrpf32le", "tonemap=tonemap=hable:desat=0", "zscale=p=bt709:t=bt709:m=bt709:r=tv"}
	vaapiUpload = []string{"format=nv12", "hwupload"}
)

type Level struct {
	Width, VideoHeight, Height int
	Bitrate                    int
}

func (l Level) valid() bool {
	return l.Width >= 2 && l.Width <= 8192 && l.VideoHeight >= 2 && l.VideoHeight <= 8192 && l.Height >= 1 && l.Height <= 4320 && l.Bitrate >= 1 && l.Bitrate <= 200_000_000
}

func H264Level(height int, fps float64) int {
	switch {
	case height <= 720:
		if fps > 30 {
			return 40
		}
		return 31
	case height <= 1080:
		if fps > 30 {
			return 42
		}
		return 40
	}
	if fps > 30 {
		return 52
	}
	return 51
}

func H264Codec(height int, fps float64, prefix string) string {
	level := strconv.FormatInt(int64(H264Level(height, fps)), 16)
	if len(level) < 2 {
		level = "0" + level
	}
	return "avc1." + prefix + level
}

type Segment struct {
	Clock       *Clock
	Transport   bool
	FormatStart float64
	FrameRate   float64
	Duration    float64
	Index       int
	Video       int
	Audio       *int
	Level       Level
	HDR         bool
	VAAPI       string
	Captions    *BitmapAtlas
}

func streamIndex(index int) bool { return index >= 0 && index <= maxStream }

func (s Segment) valid() bool {
	return finite(s.FrameRate, s.Duration, s.FormatStart) && s.FrameRate > 0 && s.FrameRate <= 60 && s.Duration > 0 && s.Duration <= clockMaximum+1 &&
		s.Index >= 0 && streamIndex(s.Video) && (s.Audio == nil || streamIndex(*s.Audio)) && s.Level.valid() &&
		(s.VAAPI == "" || vaapiDevice.MatchString(s.VAAPI)) && (s.VAAPI == "" || !s.HDR)
}

type SegmentWork struct {
	Args          []string
	Estimate      float64
	Start         float64
	Length        float64
	Tail          bool
	Transport     bool
	Verify        bool
	HeldPicture   *float64
	Seeks         bool
	ReadsAhead    bool
	SeparateAudio bool
}

func VAAPIDeviceArgs(device string) []string {
	return []string{"-init_hw_device", "vaapi=lantern:" + device, "-filter_hw_device", "lantern"}
}

func VAAPIVideoArgs(level, bitrate, gop int) []string {
	return []string{"-c:v", "h264_vaapi", "-profile:v", "high", "-level:v", strconv.Itoa(level), "-rc_mode", "VBR", "-b:v", strconv.Itoa(bitrate), "-maxrate", num(math.Ceil(float64(bitrate) * 1.15)), "-bufsize", strconv.Itoa(bitrate * 2), "-bf", "0", "-g", strconv.Itoa(gop), "-flags", "+cgop"}
}

func SegmentArgs(s Segment) (SegmentWork, error) {
	if !s.valid() {
		return SegmentWork{}, ErrPlan
	}
	start := float64(s.Index) * 8
	length := math.Min(8, s.Duration-start)
	var plan Plan
	if s.Clock != nil {
		var err error
		if plan, err = WholePlan(*s.Clock, s.FrameRate); err != nil {
			return SegmentWork{}, err
		}
		chunk, err := plan.Chunk(s.Index)
		if err != nil {
			return SegmentWork{}, err
		}
		length = chunk.Duration
	} else if s.Index >= int(math.Ceil(s.Duration/8)) {
		return SegmentWork{}, ErrSegment
	}
	vaapiClock := s.VAAPI != "" && s.Clock != nil
	gop := strconv.Itoa(int(math.Max(1, Round(s.FrameRate*2))))
	var transport, tail *Cut
	if s.Clock != nil && s.Transport {
		cut, err := transportCut(*s.Clock, s.FrameRate, start, length, s.FormatStart, vaapiClock)
		if err != nil {
			return SegmentWork{}, err
		}
		transport = cut
	}
	if transport == nil && s.Clock != nil {
		cut, err := tailCut(*s.Clock, s.FrameRate, start, length, s.FormatStart, vaapiClock)
		if err != nil {
			return SegmentWork{}, err
		}
		tail = cut
	}
	separateAudio := (transport != nil || (tail != nil && tail.SeparateAudio)) && s.Audio != nil
	var absoluteAudioStart *float64
	switch {
	case transport != nil:
		absoluteAudioStart = transport.AudioStart
	case tail != nil && tail.Held:
		value := s.FormatStart + start
		absoluteAudioStart = &value
	}
	seek := start
	var readDuration *float64
	var headFilters []string
	switch {
	case transport != nil:
		seek, readDuration, headFilters = transport.Seek, transport.ReadDuration, transport.Filters
	case tail != nil:
		seek, readDuration, headFilters = tail.Seek, tail.ReadDuration, tail.Filters
	case s.Clock != nil:
		headFilters = videoFilters(*s.Clock, s.FrameRate, start, length, start, vaapiClock)
	}
	var filters []string
	if s.HDR {
		filters = append(filters, hdrFilters...)
	}
	filters = append(filters, "scale="+strconv.Itoa(s.Level.Width)+":"+strconv.Itoa(s.Level.VideoHeight), "setsar=1")
	if s.VAAPI != "" {
		filters = append(filters, vaapiUpload...)
	} else {
		filters = append(filters, "format=yuv420p")
	}
	held := tail != nil && tail.Held
	var heldPicture *float64
	if held || transport != nil && transport.Held {
		heldPicture = s.Clock.LastFrame
	}
	var source []string
	if transport != nil || held {
		source = append(source, "-copyts")
	}
	if !(tail != nil && seek == 0) {
		source = append(source, "-ss", num(seek))
	}
	if s.Clock != nil && !held {
		source = append(source, "-noaccurate_seek")
	}
	if readDuration != nil {
		source = append(source, "-t", num(*readDuration))
	}
	source = append(source, "-protocol_whitelist", "file,pipe", "-i", SourceInput)
	if separateAudio {
		if start > 0 {
			source = append(source, "-ss", num(start))
		}
		source = append(source, "-protocol_whitelist", "file,pipe", "-i", SourceInput)
	}
	var audio []string
	if s.Audio != nil {
		input := "0"
		if separateAudio {
			input = "1"
		}
		audio = append(audio, "-map", input+":"+strconv.Itoa(*s.Audio))
	} else {
		audio = append(audio, "-an")
	}
	audio = append(audio, "-sn", "-dn")
	level := H264Level(s.Level.Height, s.FrameRate)
	var video []string
	if s.VAAPI != "" {
		gopValue, _ := strconv.Atoi(gop)
		video = VAAPIVideoArgs(level, s.Level.Bitrate, gopValue)
	} else {
		bitrate := s.Level.Bitrate
		video = []string{"-c:v", "libx264"}
		if s.Clock != nil {
			video = append(video, "-x264-params", "fps="+num(s.FrameRate))
		}
		video = append(video, "-preset", "veryfast", "-profile:v", "high", "-level:v", strconv.FormatFloat(float64(level)/10, 'f', 1, 64), "-threads", "2",
			"-b:v", strconv.Itoa(bitrate), "-maxrate", num(math.Ceil(float64(bitrate)*1.15)), "-bufsize", strconv.Itoa(bitrate*2), "-g", gop, "-keyint_min", gop, "-sc_threshold", "0", "-flags", "+cgop")
	}
	var encode []string
	if s.Clock != nil {
		encode = append(encode, VideoClockArgs...)
	} else {
		encode = append(encode, "-r", num(s.FrameRate))
	}
	encode = append(encode, video...)
	encode = append(encode, "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2")
	if s.Clock != nil && s.Audio != nil {
		var trim string
		if absoluteAudioStart != nil {
			trim = "atrim=start=" + num(*absoluteAudioStart) + ":end=" + num(*absoluteAudioStart+length) + ",asetpts=PTS-" + num(*absoluteAudioStart) + "/TB"
		} else {
			trim = "atrim=start=0:end=" + num(length)
		}
		chain := trim
		for _, part := range ExactAudioChunk(length) {
			chain += "," + part
		}
		if vaapiClock {
			shift := Round(start*ClockRate) - s.Clock.Phase
			sampleOffset := Round(shift * AudioRate / ClockRate)
			if sampleOffset != 0 {
				chain += ",asetpts=N+(" + num(sampleOffset) + ")"
			} else {
				chain += ",asetpts=N"
			}
		}
		encode = append(encode, "-af", chain)
	}
	outputOffset := start + 1.4
	if vaapiClock {
		outputOffset = 1.4 + s.Clock.Phase/ClockRate
	}
	encode = append(encode, "-avoid_negative_ts", "disabled", "-output_ts_offset", num(outputOffset), "-muxdelay", "0", "-muxpreload", "0", "-mpegts_copyts", "1", "-f", "mpegts")
	var args []string
	if s.VAAPI != "" {
		args = append(args, VAAPIDeviceArgs(s.VAAPI)...)
	}
	args = append(args, source...)
	if a := s.Captions; a != nil {
		if s.Clock == nil || s.VAAPI != "" || s.HDR {
			return SegmentWork{}, ErrPlan
		}
		grid := bitmapGrid{phase: s.Clock.Phase, fps: s.FrameRate, start: start, length: length}
		if !grid.valid() || !a.valid(start+length-start) {
			return SegmentWork{}, ErrPlan
		}
		input := 1
		if separateAudio {
			input = 2
		}
		graph := bitmapOverlayGraph(s.Video, input, a.Overlays, headFilters, filters, grid.threshold)
		args = append(args, a.inputArgs()...)
		args = append(args, "-t", num(length), "-filter_complex", graph, "-map", "[v]")
		args = append(args, audio...)
	} else {
		if !vaapiClock {
			args = append(args, "-t", num(length))
		}
		args = append(args, "-map", "0:"+strconv.Itoa(s.Video))
		args = append(args, audio...)
		args = append(args, "-vf", strings.Join(append(headFilters, filters...), ","))
	}
	args = append(args, encode...)
	estimate := math.Ceil(float64(s.Level.Bitrate+128e3)*length/8*1.8) + 1048576
	return SegmentWork{Args: args, Estimate: estimate, Start: start, Length: length, Tail: tail != nil, Transport: transport != nil, Verify: transport != nil || held, HeldPicture: heldPicture, Seeks: !(tail != nil && seek == 0), ReadsAhead: readDuration != nil, SeparateAudio: separateAudio}, nil
}

func TransportVerifyArgs() []string {
	return []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mpegts", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=best_effort_timestamp", "-of", "json"}
}

func SubtitleArgs(stream int) ([]string, error) {
	if !streamIndex(stream) {
		return nil, ErrPlan
	}
	return []string{"-protocol_whitelist", "file,pipe", "-i", SourceInput, "-map", "0:" + strconv.Itoa(stream), "-vn", "-an", "-c:s", "webvtt", "-f", "webvtt"}, nil
}

const SubtitleEstimate = 3145728

func RenderArgs(work []string, heldPicture *float64) []string {
	if heldPicture != nil {
		return append(append([]string{"-hide_banner", "-loglevel", "level+info", "-nostdin", "-nostats"}, work...), "pipe:1")
	}
	return append(append([]string{"-hide_banner", "-loglevel", "error", "-nostdin"}, work...), "pipe:1")
}

func RenderAllowance(estimate float64) int64 {
	return int64(math.Floor(estimate/4096) * 4096)
}

func RemuxSeekArgs(requested float64) ([]string, error) {
	if !finite(requested) || requested <= -0.1 || requested > clockMaximum {
		return nil, ErrPlan
	}
	return []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-read_intervals", num(requested) + "%+2", "-select_streams", "v:0", "-show_packets", "-show_entries", "packet=pts_time,flags", "-of", "json"}, nil
}

func RemuxArgs(start float64, video int, audio *int) ([]string, error) {
	if !finite(start) || start < 0 || start > clockMaximum || !streamIndex(video) || (audio != nil && !streamIndex(*audio)) {
		return nil, ErrPlan
	}
	args := []string{"-hide_banner", "-loglevel", "error", "-nostdin", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,avi", "-ss", num(start), "-protocol_whitelist", "file,pipe", "-i", SourceInput, "-map", "0:" + strconv.Itoa(video)}
	if audio != nil {
		args = append(args, "-map", "0:"+strconv.Itoa(*audio))
	} else {
		args = append(args, "-an")
	}
	return append(args, "-sn", "-dn", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"), nil
}
