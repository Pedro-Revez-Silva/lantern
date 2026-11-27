package vod

import (
	"encoding/hex"
	"regexp"
	"strings"
	"time"

	"lantern/internal/mediaproc"
)

var extradataLine = regexp.MustCompile(`(?i)^[0-9a-f]{8}: (.*)$`)

func RenderNode(device string) bool { return vaapiDevice.MatchString(device) }

func VAAPIEncodeCheck(device string) (mediaproc.Job, error) {
	if !RenderNode(device) {
		return mediaproc.Job{}, ErrPlan
	}
	filters := VideoFilters(Clock{End: 90000}, 24, 0, 1, 0)
	filters = append(filters, "scale=320:240", "setsar=1")
	filters = append(filters, vaapiUpload...)
	tokens := append([]string{"-hide_banner", "-loglevel", "error", "-nostdin"}, VAAPIDeviceArgs(device)...)
	args := mediaproc.Args(append(tokens, "-f", "lavfi")...)
	args = append(args, mediaproc.InputAt(0))
	tokens = append([]string{"-vf", strings.Join(filters, ",")}, VideoClockArgs...)
	tokens = append(tokens, VAAPIVideoArgs(31, 350000, 48)...)
	tokens = append(tokens, "-an", "-f", "mpegts", "pipe:1")
	return mediaproc.Job{
		Program:   mediaproc.FFmpeg,
		Args:      append(args, mediaproc.Args(tokens...)...),
		Inputs:    []mediaproc.Input{mediaproc.Synthetic("testsrc2=size=320x240:rate=24:duration=1")},
		Timeout:   20 * time.Second,
		MaxOutput: mediaproc.EncoderSampleLimit,
	}, nil
}

func VAAPIDecodeCheck(encoded []byte) mediaproc.Job {
	args := append(mediaproc.Args("-v", "error", "-f", "mpegts"), mediaproc.InputAt(0))
	args = append(args, mediaproc.Args("-select_streams", "v:0", "-count_frames", "-show_entries",
		"stream=codec_name,width,height,nb_read_frames,extradata", "-show_data", "-of", "json")...)
	return mediaproc.Job{
		Program:   mediaproc.FFprobe,
		Args:      args,
		Inputs:    []mediaproc.Input{mediaproc.EncoderSample(encoded)},
		Timeout:   20 * time.Second,
		MaxOutput: mediaproc.EncoderSampleLimit,
	}
}

func VAAPICodecPrefix(output string) string {
	decoded, err := ParseJSON([]byte(output))
	if err != nil {
		return ""
	}
	streams, _ := Optional(decoded, "streams").([]any)
	if len(streams) == 0 {
		return ""
	}
	stream := streams[0]
	width, _ := ClockSeconds(Optional(stream, "width"))
	height, _ := ClockSeconds(Optional(stream, "height"))
	if Optional(stream, "codec_name") != "h264" || width != 320 || height != 240 {
		return ""
	}
	frames, ok := ClockSeconds(Optional(stream, "nb_read_frames"))
	if !ok || frames < 24 {
		return ""
	}
	dump, _ := Optional(stream, "extradata").(string)
	if len(dump) > 65536 {
		return ""
	}
	var data strings.Builder
	for line := range strings.SplitSeq(dump, "\n") {
		if match := extradataLine.FindStringSubmatch(line); match != nil {
			area, _, _ := strings.Cut(match[1], "  ")
			data.WriteString(strings.ReplaceAll(area, " ", ""))
		}
	}
	raw, err := hex.DecodeString(data.String())
	if err != nil || len(raw) < 4 {
		return ""
	}
	if raw[0] == 1 {
		return vaapiProfile(raw[1:4])
	}
	for i := 0; i+6 < len(raw); i++ {
		if raw[i] == 0 && raw[i+1] == 0 && raw[i+2] == 1 && raw[i+3]&31 == 7 {
			return vaapiProfile(raw[i+4 : i+7])
		}
	}
	return ""
}

func vaapiProfile(data []byte) string {
	if data[0] != 0x64 || data[2] != 0x1f {
		return ""
	}
	return hex.EncodeToString(data[:2])
}
