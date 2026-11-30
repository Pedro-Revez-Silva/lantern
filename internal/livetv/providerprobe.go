package livetv

import (
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"
)

type probeNumber string

func (p *probeNumber) UnmarshalJSON(data []byte) error {
	value := string(data)
	if len(data) > 0 && data[0] == '"' {
		if err := json.Unmarshal(data, &value); err != nil {
			return err
		}
	}
	*p = probeNumber(value)
	return nil
}

func (p probeNumber) integer() (int64, bool) {
	n, err := strconv.ParseInt(string(p), 10, 64)
	return n, err == nil
}

func (p probeNumber) id() (int64, bool) {
	n, err := strconv.ParseInt(string(p), 0, 64)
	return n, err == nil
}

type providerProbeStream struct {
	ID             probeNumber
	Index          int
	CodecType      string `json:"codec_type"`
	CodecName      string `json:"codec_name"`
	Profile        string
	Width, Height  int
	PixelFormat    string `json:"pix_fmt"`
	SampleAspect   string `json:"sample_aspect_ratio"`
	Bits           string `json:"bits_per_raw_sample"`
	FieldOrder     string `json:"field_order"`
	ColorTransfer  string `json:"color_transfer"`
	ColorPrimaries string `json:"color_primaries"`
	ColorMatrix    string `json:"color_space"`
	AverageRate    string `json:"avg_frame_rate"`
	FrameRate      string `json:"r_frame_rate"`
	Level          int
	Reordering     int         `json:"has_b_frames"`
	SampleRate     probeNumber `json:"sample_rate"`
	Channels       int
	FrameCount     probeNumber `json:"nb_read_frames"`
	PacketCount    probeNumber `json:"nb_read_packets"`
	Extradata      string
	Tags           struct{ Language string }
	Disposition    struct {
		AttachedPic int `json:"attached_pic"`
		Description int `json:"visual_impaired"`
		Hearing     int `json:"hearing_impaired"`
		Commentary  int `json:"comment"`
		Clean       int `json:"clean_effects"`
	}
}

type providerProbeResult struct {
	Streams  []providerProbeStream
	Programs []struct {
		Number  int `json:"program_num"`
		Streams []providerProbeStream
	}
	Packets []struct {
		StreamIndex    int `json:"stream_index"`
		PTS, DTS, Size probeNumber
		Flags          string
		Digest         string `json:"data_hash"`
	}
	Frames []struct {
		StreamIndex int `json:"stream_index"`
		PTS         probeNumber
	}
}

func providerFMP4Probe(raw []byte, init fmp4Init, fragment fmp4Fragment, facts providerProbeResult) error {
	if len(facts.Streams) != 2 || len(facts.Packets) != len(fragment.video)+len(fragment.audio) {
		return mp4Media
	}
	for _, kind := range []string{"video", "audio"} {
		track, samples, codec := init.video.fmp4Track, fragment.video, "h264"
		if kind == "audio" {
			track, samples, codec = init.audio.fmp4Track, fragment.audio, "aac"
		}
		index := slices.IndexFunc(facts.Streams, func(s providerProbeStream) bool {
			id, ok := s.ID.id()
			return ok && id == int64(track.id) && s.CodecType == kind && s.CodecName == codec
		})
		if index < 0 {
			return mp4Media
		}
		streamIndex := facts.Streams[index].Index
		movie := big.NewInt(int64(init.movieTimescale))
		empty := new(big.Int).SetUint64(track.empty)
		empty.Mul(empty, big.NewInt(int64(track.timescale)))
		empty.Add(empty, new(big.Int).Rsh(new(big.Int).Set(movie), 1))
		empty.Quo(empty, movie)
		offset := new(big.Int).SetUint64(track.mediaTime)
		offset.Sub(offset, empty)
		allowed := map[int64]bool{0: true}
		var maximum, shift int64
		for _, sample := range samples {
			maximum = max(maximum, -sample.compositionOffset)
			allowed[maximum] = true
		}
		var i int
		for _, p := range facts.Packets {
			if p.StreamIndex != streamIndex {
				continue
			}
			if i == len(samples) {
				return mp4Media
			}
			sample := samples[i]
			i++
			size, sizeOK := p.Size.integer()
			dts, dtsOK := new(big.Int).SetString(string(p.DTS), 10)
			pts, ptsOK := new(big.Int).SetString(string(p.PTS), 10)
			if !sizeOK || size != int64(sample.size) || !dtsOK || !ptsOK {
				return mp4Media
			}
			digest := md5.Sum(raw[sample.offset : sample.offset+sample.size])
			relativeDecode := new(big.Int).SetUint64(sample.decode)
			relativeDecode.Sub(relativeDecode, offset)
			if p.Digest != "MD5:"+hex.EncodeToString(digest[:]) || dts.Cmp(relativeDecode) != 0 {
				return mp4Media
			}
			diff := pts.Sub(pts, dts)
			diff.Sub(diff, big.NewInt(sample.compositionOffset))
			if !diff.IsInt64() || diff.Int64() < shift || !allowed[diff.Int64()] {
				return mp4Media
			}
			shift = diff.Int64()
			if kind == "video" && strings.HasPrefix(p.Flags, "K") != sample.sync {
				return mp4Keyframes
			}
		}
		if i != len(samples) || kind == "audio" && shift != 0 {
			return mp4Media
		}
	}
	return nil
}

func probeRate(raw string) (float64, float64) {
	num, den, ok := strings.Cut(raw, "/")
	n, errN := strconv.ParseUint(num, 10, 32)
	d, errD := strconv.ParseUint(den, 10, 32)
	if !ok || errN != nil || errD != nil || n == 0 || d == 0 {
		return math.NaN(), math.NaN()
	}
	return float64(n) / float64(d), 90000 * float64(d) / float64(n)
}

type providerDecoded struct {
	frameTicks, audioTicks float64
	delay, span, fps       float64
	width, height          int
	videoPTS               []int64
	audioPTS               []int64
	sampleRate             int
}

func decodeProviderTransport(raw string, facts transportFacts) (providerDecoded, error) {
	var probe providerProbeResult
	if err := json.Unmarshal([]byte(raw), &probe); err != nil || len(probe.Streams) != 2 ||
		len(probe.Programs) != 1 || probe.Programs[0].Number != int(facts.programme) {
		return providerDecoded{}, archiveDecode
	}
	var video, audio providerProbeStream
	for _, stream := range probe.Streams {
		switch stream.CodecType {
		case "video":
			video = stream
		case "audio":
			audio = stream
		}
	}
	fps, step := probeRate(video.FrameRate)
	average, _ := probeRate(video.AverageRate)
	sdr := []string{"", "unknown", "bt709", "smpte170m", "bt470bg", "bt470m"}
	color := slices.Contains(sdr, video.ColorTransfer) && slices.Contains(sdr, video.ColorPrimaries) &&
		video.ColorMatrix != "bt470m" && (slices.Contains(sdr, video.ColorMatrix) || video.ColorMatrix == "fcc")
	profiles := map[string]byte{"Constrained Baseline": 66, "Main": 77, "High": 100, "Progressive High": 100, "Constrained High": 100}
	codec := videoCodecFromSPS(facts.sps)
	if len(codec) != len("avc1.000000") || video.CodecName != "h264" ||
		len(facts.sps) < 4 || profiles[video.Profile] != facts.sps[1] || providerProbeAVC(video.Extradata) != codec ||
		video.PixelFormat != "yuv420p" || (video.Bits != "" && video.Bits != "8") || video.FieldOrder != "progressive" ||
		!color || video.Width < 32 || video.Height < 32 || video.Width > 4096 || video.Height > 2304 ||
		video.Level < 1 || video.Level > 51 || !slices.Contains([]string{"", "1:1", "0:1", "N/A"}, video.SampleAspect) ||
		math.IsNaN(fps) || math.IsNaN(average) || average < 1 || average > 60 || math.Abs(average-fps)/fps > 0.01 {
		return providerDecoded{}, archiveFormat
	}
	sampleRate, rateOK := audio.SampleRate.integer()
	audioRates := []int64{16000, 22050, 24000, 32000, 44100, 48000}
	if audio.CodecName != "aac" || audio.Profile != "LC" || !rateOK || !slices.Contains(audioRates, sampleRate) ||
		int(sampleRate) != facts.rate || audio.Channels < 1 || audio.Channels > 8 ||
		liveLanguage(audio.Tags.Language) != facts.language {
		return providerDecoded{}, archiveFormat
	}
	videoID, okVideo := video.ID.id()
	audioID, okAudio := audio.ID.id()
	vCount, _ := video.FrameCount.integer()
	vPackets, _ := video.PacketCount.integer()
	aCount, _ := audio.FrameCount.integer()
	if !okVideo || !okAudio || videoID != int64(facts.videoPID) || audioID != int64(facts.audioPID) ||
		vCount != int64(len(facts.videoPTS)) || vCount != vPackets || aCount != int64(facts.audioFrames) ||
		video.Reordering < 0 || video.Reordering > 4 {
		return providerDecoded{}, archiveDecode
	}
	out := providerDecoded{
		frameTicks: step, audioTicks: facts.audioStep, sampleRate: facts.rate,
		fps: average, width: video.Width, height: video.Height,
	}
	for _, frame := range probe.Frames {
		pts, ok := frame.PTS.integer()
		if frame.StreamIndex == video.Index {
			if !ok {
				return providerDecoded{}, archiveDecode
			}
			pts %= transportClock
			if pts < 0 {
				pts += transportClock
			}
			out.videoPTS = append(out.videoPTS, pts)
		}
	}
	sorted := slices.Clone(facts.videoPTS)
	slices.Sort(sorted)
	if !slices.Equal(sorted, out.videoPTS) {
		return providerDecoded{}, archiveDecode
	}
	for i, pts := range facts.videoPTS {
		dts := facts.videoDTS[i]
		if i > 0 && (math.Abs(float64(sorted[i]-sorted[i-1])-step) > 2 ||
			math.Abs(float64(dts-facts.videoDTS[i-1])-step) > 2) {
			return providerDecoded{}, mp4Timing
		}
		out.span = max(out.span, float64(pts-dts))
	}
	rawDelay := float64(facts.videoPTS[0] - facts.videoDTS[0])
	out.delay = math.Floor(rawDelay/step+0.5) * step
	if out.delay < 0 || math.Abs(out.delay-rawDelay) > 2 || rawDelay > min(4*step, 90000)+2 ||
		out.span > 16*step+2 || rawDelay != 0 && video.Reordering == 0 {
		return providerDecoded{}, mp4Timing
	}
	if out.delay > 0 && facts.clockPID == facts.audioPID {
		return providerDecoded{}, archiveAudioClock
	}
	if facts.audioJitter > 2 {
		return providerDecoded{}, archiveTimeline
	}
	out.audioPTS = make([]int64, facts.audioFrames)
	for i := range out.audioPTS {
		out.audioPTS[i] = int64(math.Floor(float64(facts.firstAudio) + float64(i)*facts.audioStep + 0.5))
	}
	return out, nil
}

func videoCodecFromSPS(sps []byte) string {
	if len(sps) < 4 {
		return ""
	}
	return "avc1." + hex.EncodeToString(sps[1:4])
}

func providerProbeAVC(text string) string {
	if len(text) > 65536 {
		return ""
	}
	var data []byte
	for line := range strings.SplitSeq(text, "\n") {
		_, value, ok := strings.Cut(line, ": ")
		if !ok {
			continue
		}
		value, _, _ = strings.Cut(value, "  ")
		bytes, err := hex.DecodeString(strings.ReplaceAll(value, " ", ""))
		if err != nil {
			return ""
		}
		data = append(data, bytes...)
	}
	for i := 0; i+6 < len(data); i++ {
		if data[i] == 0 && data[i+1] == 0 && data[i+2] == 1 && data[i+3]&31 == 7 {
			return videoCodecFromSPS(data[i+3:])
		}
	}
	return ""
}

func checkNormalizedTransport(init fmp4Init, timestamps fmp4Timestamps, facts transportFacts, decoded providerDecoded) error {
	if !slices.Equal(timestamps.videoPTS, facts.videoPTS) || !slices.Equal(timestamps.videoDTS, facts.videoDTS) ||
		len(timestamps.audioPTS) != facts.audioFrames || timestamps.audioPTS[0] != facts.firstAudio {
		return archiveDecode
	}
	if !slices.Equal(init.video.sps, facts.sps) || !slices.Equal(init.video.pps, facts.pps) {
		return archiveConfig
	}
	if int(init.video.width) != decoded.width || int(init.video.height) != decoded.height ||
		init.video.codec != videoCodecFromSPS(facts.sps) || init.audio.rate != facts.rate || init.audio.channelConfig != facts.channels {
		return archiveUntruthful
	}
	return nil
}

func decodeProviderAudio(raw string, facts transportFacts) error {
	var probe providerProbeResult
	if err := json.Unmarshal([]byte(raw), &probe); err != nil || len(probe.Streams) != 1 {
		return archiveDecode
	}
	s := probe.Streams[0]
	rate, _ := s.SampleRate.integer()
	frames, _ := s.FrameCount.integer()
	packets, _ := s.PacketCount.integer()
	if s.CodecType != "audio" || s.CodecName != "aac" || s.Profile != "LC" || int(rate) != facts.rate ||
		s.Channels != facts.channels || frames != int64(facts.audioFrames) || packets != frames || len(probe.Frames) != facts.audioFrames {
		return archiveDecode
	}
	for i, f := range probe.Frames {
		pts, ok := f.PTS.integer()
		want := int64(math.Floor(float64(facts.firstAudio) + float64(i)*facts.audioStep + 0.5))
		if !ok || absClockDelta(pts, want) > 2 {
			return archiveDecode
		}
	}
	return nil
}
