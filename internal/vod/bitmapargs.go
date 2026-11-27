package vod

import (
	"fmt"
	"math"
	"strconv"
	"strings"

	"lantern/internal/jsjson"
)

type BitmapFormat string

const (
	BitmapPGS           BitmapFormat = "pgs"
	BitmapDVD           BitmapFormat = "dvd"
	BitmapDVB           BitmapFormat = "dvb"
	PGSRenderer                      = "pgs-burn-v2"
	BitmapFrameRenderer              = "bitmap-whole-frames-v1"
)

type bitmapContract struct {
	prefix, key, renderer, forced, muxer string
	bytes                                int
}

var bitmapContracts = map[BitmapFormat]bitmapContract{
	BitmapPGS: {"These burned-in captions can't be shown", "pgs-track-v1", PGSRenderer, "pgs-burn-forced-v1", "sup", PGSTrackBytes},
	BitmapDVD: {"These DVD captions can't be shown", "dvd-track-v1", "dvd-burn-v1", "dvd-burn-forced-v1", "matroska", DVDTrackBytes},
	BitmapDVB: {"These DVB captions can't be shown", "dvb-track-v1", "dvb-burn-v1", "", "mpegts", DVBTrackBytes},
}

func (b BitmapFormat) TrackBytes() int { return bitmapContracts[b].bytes }

func (b BitmapFormat) TrackKey() string { return bitmapContracts[b].key }

func (b BitmapFormat) RefusalPrefix() string { return bitmapContracts[b].prefix }

func (b BitmapFormat) Renderer(selection BitmapSelection) string {
	family := bitmapContracts[b]
	if selection == BitmapForced {
		return family.forced
	}
	return family.renderer
}

func BitmapExtractionArgs(format BitmapFormat, stream int) ([]string, error) {
	contract, ok := bitmapContracts[format]
	if !ok || !streamIndex(stream) {
		return nil, ErrPlan
	}
	args := []string{"-protocol_whitelist", "file,pipe"}
	if format == BitmapDVB {
		args = append(args, "-copyts")
	}
	args = append(args, "-i", SourceInput,
		"-map", "0:"+strconv.Itoa(stream), "-c", "copy", "-avoid_negative_ts", "disabled")
	if format == BitmapDVB {
		args = append(args, "-mpegts_copyts", "1", "-muxdelay", "0", "-muxpreload", "0")
	}
	return append(args, "-f", contract.muxer), nil
}

func (t *BitmapTrack) HasScreens() bool {
	for _, screen := range t.screens {
		if len(screen.objects) > 0 {
			return true
		}
	}
	return false
}

type bitmapGrid struct {
	phase, fps float64
	start      float64
	length     float64
}

func (g bitmapGrid) valid() bool {
	return finite(g.fps, g.start, g.length) && safeInteger(g.phase) && math.Abs(g.phase) <= clockMaximum*ClockRate &&
		g.fps >= 1 && g.fps <= 60 && g.start >= 0 && g.start <= clockMaximum && g.length > 0 && g.length <= 9
}

func (g bitmapGrid) threshold(relative float64) string {
	ticks := (relative + g.start) * ClockRate
	target := math.Ceil(ticks - (0x1p-52 * math.Max(1, math.Abs(ticks)) * 8))
	pts := func(frame float64) float64 { return Round((frame*ClockRate)/g.fps) + g.phase }
	frame := math.Ceil((target - g.phase - 0.5) * g.fps / ClockRate)
	if pts(frame) < target {
		frame++
	}
	if pts(frame-1) >= target {
		frame--
	}
	return jsjson.FormatFixed(((pts(frame-1)+pts(frame))/2-g.start*ClockRate)/ClockRate, 9)
}

func (a BitmapAtlas) valid(maximumTime float64) bool {
	if a.Width < 2 || a.Width > 65536 || a.Width&1 != 0 || a.Height < 2 || a.Height&1 != 0 ||
		a.Height > BitmapChunkPixels/a.Width || len(a.Pixels) != a.Width*a.Height*4 ||
		len(a.Overlays) == 0 || len(a.Overlays) > BitmapScreensPerChunk {
		return false
	}
	row := 0
	for _, overlay := range a.Overlays {
		if !finite(overlay.From, overlay.To) || overlay.From < 0 || overlay.To <= overlay.From || overlay.To > maximumTime ||
			overlay.X < 0 || overlay.X > 65535 || overlay.Y < 0 || overlay.Y > 65535 ||
			overlay.X&1 != 0 || overlay.Y&1 != 0 || overlay.Width < 2 || overlay.Height < 2 ||
			overlay.Width > a.Width || overlay.Height > a.Height-row ||
			overlay.Width&1 != 0 || overlay.Height&1 != 0 || overlay.Row != row {
			return false
		}
		row += overlay.Height
	}
	return row == a.Height
}

func bitmapOverlayGraph(video, atlasInput int, overlays []BitmapOverlay, head, tail []string, threshold func(float64) string) string {
	var out strings.Builder
	input := "[" + strconv.Itoa(atlasInput) + ":v]"
	if len(overlays) > 1 {
		fmt.Fprintf(&out, "%ssplit=%d", input, len(overlays))
		for i := range overlays {
			fmt.Fprintf(&out, "[a%d]", i)
		}
		out.WriteByte(';')
	}
	previous := "[0:" + strconv.Itoa(video) + "]"
	if len(head) > 0 {
		out.WriteString(previous + strings.Join(head, ",") + "[picture];")
		previous = "[picture]"
	}
	for i, overlay := range overlays {
		if len(overlays) > 1 {
			input = "[a" + strconv.Itoa(i) + "]"
		}
		previous = writeBitmapOverlay(&out, input, previous, i, overlay, threshold)
	}
	out.WriteString(previous + strings.Join(tail, ",") + "[v]")
	return out.String()
}

func writeBitmapOverlay(out *strings.Builder, input, previous string, index int, overlay BitmapOverlay, threshold func(float64) string) string {
	result := "[o" + strconv.Itoa(index) + "]"
	fmt.Fprintf(out, "%scrop=%d:%d:0:%d[c%d];%s[c%d]overlay=x=%d:y=%d:eof_action=repeat:enable='gte(t,%s)*lt(t,%s)'%s;",
		input, overlay.Width, overlay.Height, overlay.Row, index, previous, index, overlay.X, overlay.Y, threshold(overlay.From), threshold(overlay.To), result)
	return result
}

const bitmapInput = "pipe:0"

func (a BitmapAtlas) inputArgs() []string {
	return []string{"-format_whitelist", "rawvideo", "-protocol_whitelist", "pipe", "-f", "rawvideo",
		"-pixel_format", "yuva444p", "-video_size", strconv.Itoa(a.Width) + "x" + strconv.Itoa(a.Height),
		"-framerate", "1", "-i", bitmapInput}
}
