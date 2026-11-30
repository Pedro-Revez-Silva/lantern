package livetv

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/text/language"
	"golang.org/x/text/language/display"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

type TransportPlan struct {
	BeforeProtocol []string
	InputOptions   []string
	AfterInput     []string
	Bitrate        int
	Allowance      int64
	ReadyPlaylists int
	Renditions     int
	Copy           *transportCopy
}

type transportCopy struct {
	width, height    int
	frameRate, codec string
	audios           []transportCopyAudio
}

type transportCopyAudio struct {
	index, channels int
	language, role  string
}

func transportInput(adaptive bool) (before, after []string) {
	before = []string{"-hide_banner", "-v", "error", "-nostdin", "-max_alloc", "67108864"}
	if adaptive {
		before = append(before, "-filter_threads", "1", "-filter_complex_threads", "1")
	}
	before = append(before, "-re")
	after = []string{"-f", "mpegts", "-probesize", "1048576", "-analyzeduration", "1000000", "-fflags", "+genpts+discardcorrupt"}
	return before, after
}

func PlanTransport(probe, mode string, filter *ProgrammeFilter) (TransportPlan, error) {
	var meta providerProbeResult
	if err := json.Unmarshal([]byte(probe), &meta); err != nil {
		return TransportPlan{}, api.Fail(502, "The live channel could not be inspected.")
	}
	selected := meta.Streams
	videoPrograms := 0
	for _, p := range meta.Programs {
		if slices.ContainsFunc(p.Streams, func(s providerProbeStream) bool { return s.CodecType == "video" }) {
			selected = p.Streams
			videoPrograms++
		}
	}
	if videoPrograms > 1 {
		return TransportPlan{}, api.Fail(502, "This source contains multiple TV programmes. Configure a single-programme transport stream.")
	}
	if filter != nil {
		if len(meta.Programs) != 1 || meta.Programs[0].Number != int(filter.programme) {
			return TransportPlan{}, api.Fail(502, programmeMissing)
		}
		for _, streams := range [][]providerProbeStream{meta.Streams, meta.Programs[0].Streams} {
			for _, stream := range streams {
				pid, valid := stream.ID.id()
				if !valid || !filter.containsStream(pid) {
					return TransportPlan{}, api.Fail(502, programmeAmbiguous)
				}
			}
		}
		if videoPrograms != 1 {
			return TransportPlan{}, api.Fail(502, "The selected programme has no supported video stream. Ask the server operator to review the programme selection.")
		}
	}
	var video providerProbeStream
	var audios []providerProbeStream
	videoCount := 0
	for _, stream := range selected {
		switch stream.CodecType {
		case "video":
			if mode != "copy" || stream.Disposition.AttachedPic == 0 {
				if videoCount == 0 {
					video = stream
				}
				videoCount++
			}
		case "audio":
			audios = append(audios, stream)
		}
	}
	if mode == "copy" {
		return planCopyTransport(video, videoCount, audios, filter != nil)
	}
	return planAdaptiveTransport(video, audios[:min(len(audios), 8)], filter != nil)
}

func transportMap(stream providerProbeStream, byPID bool) string {
	if byPID {
		pid, _ := stream.ID.id()
		return "0:i:" + strconv.FormatInt(pid, 10)
	}
	return "0:" + strconv.Itoa(stream.Index)
}

func planAdaptiveTransport(video providerProbeStream, audios []providerProbeStream, byPID bool) (TransportPlan, error) {
	if video.CodecType != "video" || video.Height < 32 || video.Height > 4320 || video.Width > 8192 {
		return TransportPlan{}, api.Fail(502, "This raw channel has no supported video dimensions.")
	}
	fps, _ := probeRate(video.AverageRate)
	if math.IsNaN(fps) || fps == 0 {
		fps, _ = probeRate(video.FrameRate)
	}
	if math.IsNaN(fps) || fps == 0 {
		fps = 25
	}
	if math.IsInf(fps, 0) || fps < 1 || fps > 60 {
		return TransportPlan{}, api.Fail(502, "This raw channel frame rate is unsupported.")
	}
	heights := []int{(video.Height / 2) * 2}
	for _, height := range []int{720, 360, 180} {
		if height < video.Height && !slices.Contains(heights, height) {
			heights = append(heights, height)
		}
	}
	heights = heights[:min(3, len(heights))]
	before, after := transportInput(true)
	plan := TransportPlan{BeforeProtocol: before, InputOptions: after, ReadyPlaylists: len(heights), Renditions: len(heights) + len(audios)}
	args := &plan.AfterInput
	for range heights {
		*args = append(*args, "-map", transportMap(video, byPID))
	}
	for _, a := range audios {
		*args = append(*args, "-map", transportMap(a, byPID))
	}
	*args = append(*args, "-c:v", "libx264", "-preset", "veryfast", "-threads:v", "2", "-pix_fmt", "yuv420p",
		"-sc_threshold", "0", "-flags", "+cgop")
	var variants []string
	for i, h := range heights {
		key := fmt.Sprintf(":v:%d", i)
		rate := transportBitrate(h)
		gop := strconv.Itoa(int(math.Ceil(fps * 2)))
		*args = append(*args, "-filter"+key, fmt.Sprintf("yadif=mode=send_frame:deint=interlaced,scale=-2:%d,setsar=1", h),
			"-b"+key, strconv.Itoa(rate), "-maxrate"+key, strconv.Itoa(rate), "-bufsize"+key, strconv.Itoa(rate*2),
			"-g"+key, gop, "-keyint_min"+key, gop, "-force_key_frames"+key, "expr:gte(t,n_forced*2)",
			"-r"+key, jsjson.FormatNumber(fps))
		plan.Bitrate += rate
		rung := fmt.Sprintf("v:%d", i)
		if len(audios) > 0 {
			rung += ",agroup:audio"
		}
		variants = append(variants, rung)
	}
	if len(audios) > 0 {
		*args = append(*args, "-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000")
	}
	for i, a := range audios {
		rung := fmt.Sprintf("a:%d,agroup:audio,language:%s", i, liveLanguage(a.Tags.Language))
		if i == 0 {
			rung += ",default:yes"
		}
		variants = append(variants, rung)
	}
	plan.Bitrate += len(audios) * 128000
	plan.Allowance = transportAllowance(plan.Bitrate, 40)
	*args = append(*args, "-sn", "-dn")
	*args = transportHLSTokens(*args, variants, true, false)
	return plan, nil
}

func transportBitrate(height int) int {
	switch {
	case height > 2160:
		return 36000000
	case height > 1080:
		return 18000000
	case height > 720:
		return 6500000
	case height > 480:
		return 3500000
	case height > 360:
		return 1800000
	case height > 180:
		return 900000
	default:
		return 400000
	}
}

func transportAllowance(bitrate, seconds int) int64 {
	return max(16<<20, int64(math.Ceil(float64(bitrate)*float64(seconds)*1.5/8)))
}

func (p TransportPlan) RetainedAllowance(seconds int) int64 {
	return max(p.Allowance, transportAllowance(p.Bitrate, 40+seconds))
}

func (p *TransportPlan) Retain(allowance int64) {
	p.Allowance = allowance
	for i, arg := range p.AfterInput {
		if arg == "-hls_flags" {
			p.AfterInput[i+1] = strings.TrimPrefix(p.AfterInput[i+1], "delete_segments+")
			return
		}
	}
}

func transportHLSTokens(args, variants []string, adaptive, retain bool) []string {
	flags := "temp_file+"
	if !retain {
		flags = "delete_segments+" + flags
	}
	if adaptive {
		flags += "independent_segments+"
	}
	flags += "program_date_time"
	args = append(args, "-f", "hls", "-hls_time", "2", "-hls_list_size", "6", "-hls_delete_threshold", "2",
		"-hls_flags", flags, "-var_stream_map", strings.Join(variants, " "))
	if adaptive {
		args = append(args, "-master_pl_name", "master.m3u8")
	}
	return args
}

func copyRejection(message string) error {
	return api.Fail(502, "This channel cannot be played in source-quality copy mode: "+message+" Ask the server operator to use adaptive mode for this source.")
}

func planCopyTransport(video providerProbeStream, videoCount int, audios []providerProbeStream, byPID bool) (TransportPlan, error) {
	if videoCount == 0 {
		return TransportPlan{}, copyRejection("it has no usable video stream.")
	}
	if videoCount > 1 {
		return TransportPlan{}, copyRejection("it carries more than one video stream.")
	}
	short := func(value string, limit int) string {
		if value == "" {
			return "unknown"
		}
		runes := []rune(value)
		return string(runes[:min(limit, len(runes))])
	}
	if video.CodecName != "h264" {
		return TransportPlan{}, copyRejection("its video codec is " + short(video.CodecName, 20) + ", and only H.264 is copied.")
	}
	profiles := map[string]string{"Constrained Baseline": "42", "Main": "4d", "High": "64", "Progressive High": "64", "Constrained High": "64"}
	profile := profiles[video.Profile]
	if profile == "" {
		return TransportPlan{}, copyRejection("its H.264 profile (" + short(video.Profile, 40) + ") is outside Constrained Baseline, Main and 8-bit High.")
	}
	if video.PixelFormat != "yuv420p" || video.Bits != "" && video.Bits != "8" {
		return TransportPlan{}, copyRejection("only 8-bit 4:2:0 limited-range video is copied.")
	}
	if video.FieldOrder != "progressive" {
		if video.FieldOrder == "" || video.FieldOrder == "unknown" {
			return TransportPlan{}, copyRejection("its scan type (progressive or interlaced) could not be confirmed.")
		}
		return TransportPlan{}, copyRejection("its video is interlaced.")
	}
	sdr := []string{"", "unknown", "bt709", "smpte170m", "bt470bg", "bt470m"}
	if !slices.Contains(sdr, video.ColorTransfer) || !slices.Contains(sdr, video.ColorPrimaries) ||
		video.ColorMatrix == "bt470m" || !slices.Contains(sdr, video.ColorMatrix) && video.ColorMatrix != "fcc" {
		return TransportPlan{}, copyRejection("it signals HDR or wide-gamut colour, which copy mode does not pass through.")
	}
	if video.Width < 32 || video.Height < 32 || video.Width > 4096 || video.Height > 2304 {
		return TransportPlan{}, copyRejection("its dimensions are outside 32×32 to 4096×2304.")
	}
	if video.Level <= 0 || video.Level > 51 {
		return TransportPlan{}, copyRejection("its H.264 level is unknown or above 5.1.")
	}
	if !slices.Contains([]string{"", "1:1", "0:1", "N/A"}, video.SampleAspect) {
		return TransportPlan{}, copyRejection("it uses non-square (anamorphic) pixels.")
	}
	fps, _ := probeRate(video.AverageRate)
	nominal, _ := probeRate(video.FrameRate)
	if math.IsNaN(fps) || math.IsNaN(nominal) || fps < 1 || fps > 60 || math.Abs(fps-nominal)/nominal > 0.01 {
		return TransportPlan{}, copyRejection("its frame rate is unknown, variable or above 60 fps.")
	}
	codec := providerProbeAVC(video.Extradata)
	if !strings.HasPrefix(codec, "avc1."+profile) {
		return TransportPlan{}, copyRejection("its H.264 parameter sets could not be read.")
	}
	if len(audios) > 8 {
		return TransportPlan{}, copyRejection("it has more than 8 audio tracks.")
	}
	copy := transportCopy{width: video.Width, height: video.Height, frameRate: jsjson.FormatFixed(fps, 3), codec: codec}
	before, after := transportInput(false)
	args := []string{"-map", transportMap(video, byPID)}
	variants := []string{"v:0"}
	if len(audios) > 0 {
		variants[0] += ",agroup:audio"
	}
	for i, a := range audios {
		if a.CodecName != "aac" || a.Profile != "LC" {
			codec := short(a.CodecName, 20)
			if a.Profile != "" {
				codec += " " + short(a.Profile, 20)
			}
			return TransportPlan{}, copyRejection(fmt.Sprintf("audio track %d is %s; only AAC-LC audio is copied.", i+1, codec))
		}
		rate, _ := a.SampleRate.integer()
		if !slices.Contains([]int64{16000, 22050, 24000, 32000, 44100, 48000}, rate) || a.Channels < 1 || a.Channels > 8 {
			return TransportPlan{}, copyRejection(fmt.Sprintf("audio track %d has an unsupported sample rate or channel layout.", i+1))
		}
		role, err := transportAudioRole(a)
		if err != nil {
			return TransportPlan{}, copyRejection(fmt.Sprintf("audio track %d declares conflicting roles.", i+1))
		}
		copy.audios = append(copy.audios, transportCopyAudio{a.Index, a.Channels, liveLanguage(a.Tags.Language), role})
		args = append(args, "-map", transportMap(a, byPID))
		variants = append(variants, fmt.Sprintf("a:%d,agroup:audio", i))
	}
	bitrate := 8000000
	switch {
	case video.Height > 1080:
		bitrate = 60000000
	case video.Height > 720:
		bitrate = 25000000
	case video.Height > 576:
		bitrate = 12000000
	}
	bitrate += len(audios) * 512000
	args = transportHLSTokens(append(args, "-c", "copy", "-sn", "-dn"), variants, false, false)
	return TransportPlan{BeforeProtocol: before, InputOptions: after, AfterInput: args, Bitrate: bitrate, Allowance: transportAllowance(bitrate, 40),
		ReadyPlaylists: 1 + len(audios), Renditions: 1 + len(audios), Copy: &copy}, nil
}

func transportAudioRole(a providerProbeStream) (string, error) {
	role := "main"
	values := []struct {
		flag int
		text string
	}{
		{a.Disposition.Description, "audio description"}, {a.Disposition.Hearing, "hearing impaired"},
		{a.Disposition.Commentary, "commentary"}, {a.Disposition.Clean, "clean effects"},
	}
	for _, option := range values {
		if option.flag == 0 {
			continue
		}
		if role != "main" {
			return "", api.Fail(502, "Conflicting audio roles.")
		}
		role = option.text
	}
	return role, nil
}

func (p TransportPlan) CopyMaster(peaks []int64) string {
	info := p.Copy
	var text strings.Builder
	text.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n")
	preferred := max(0, slices.IndexFunc(info.audios, func(a transportCopyAudio) bool { return a.role == "main" }))
	names := map[string]bool{}
	for i, a := range info.audios {
		name := fmt.Sprintf("audio_%d", i+1)
		if a.role != "main" {
			local := a.language
			if a.language == "und" {
				local = "Unknown language"
			} else if tag, err := language.Parse(a.language); err == nil {
				if title := display.English.Tags().Name(tag); title != "" {
					local = title
				}
			}
			name = local + " · " + a.role
		}
		if names[name] {
			name += fmt.Sprintf(" · track %d", i+1)
		}
		names[name] = true
		name = strings.NewReplacer("\"", "", "\r", "", "\n", "").Replace(name)
		choose, auto := "NO", "NO"
		if i == preferred {
			choose = "YES"
		}
		if a.role == "main" {
			auto = "YES"
		}
		fmt.Fprintf(&text, "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"group_audio\",NAME=\"%s\",DEFAULT=%s,AUTOSELECT=%s,LANGUAGE=\"%s\",CHANNELS=\"%d\"",
			name, choose, auto, a.language, a.channels)
		switch a.role {
		case "audio description":
			text.WriteString(",CHARACTERISTICS=\"public.accessibility.describes-video\"")
		case "hearing impaired":
			text.WriteString(",CHARACTERISTICS=\"public.accessibility.enhances-speech-intelligibility\"")
		}
		fmt.Fprintf(&text, ",URI=\"stream%d.m3u8\"\n", i+1)
	}
	var highest int64
	for _, peak := range peaks[1:] {
		highest = max(highest, peak)
	}
	peak := peaks[0] + highest
	bands := []int64{250000, 500000, 750000, 1000000, 1500000, 2000000, 3000000, 4000000, 5000000, 6000000, 8000000, 10000000, 12000000, 15000000, 20000000, 25000000, 30000000, 40000000, 50000000, 60000000, 80000000, 100000000}
	bandwidth := (peak + 9999999) / 10000000 * 10000000
	if index := slices.IndexFunc(bands, func(level int64) bool { return level >= peak }); index >= 0 {
		bandwidth = bands[index]
	}
	codec := info.codec
	audioGroup := ""
	if len(info.audios) > 0 {
		codec += ",mp4a.40.2"
		audioGroup = ",AUDIO=\"group_audio\""
	}
	fmt.Fprintf(&text, "#EXT-X-STREAM-INF:BANDWIDTH=%d,RESOLUTION=%dx%d,FRAME-RATE=%s,CODECS=\"%s\"%s\nstream0.m3u8\n",
		bandwidth, info.width, info.height, info.frameRate, codec, audioGroup)
	return text.String()
}
