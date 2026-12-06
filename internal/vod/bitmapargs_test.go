package vod

import (
	"slices"
	"strings"
	"testing"
)

func FuzzBitmapSegmentArgs(f *testing.F) {
	f.Add(24.0, 0.0, 2.0, 0, 0, 2, 2, 0, false)
	f.Add(24000.0/1001, 0.041708333, 2.0, 24, 36, 2, 2, 0, true)
	f.Add(25.0, -1.0, 2.0, 65535, -1, 1, 17, -1, true)
	f.Fuzz(func(t *testing.T, fps, from, to float64, x, y, width, height, row int, transport bool) {
		clock := Clock{Phase: 0, End: 900000, VideoEnd: ptr(900000.0), Slack: 2}
		audio := 1
		work, err := SegmentArgs(Segment{
			Clock: &clock, FrameRate: fps, Duration: 10, Transport: transport, Video: 0, Audio: &audio,
			Level: Level{Width: 320, Height: 240, VideoHeight: 240, Bitrate: 350000},
			Captions: &BitmapAtlas{Width: 2, Height: 2, Pixels: make([]byte, 16), Overlays: []BitmapOverlay{
				{From: from, To: to, X: x, Y: y, Width: width, Height: height, Row: row},
			}},
		})
		if err != nil {
			return
		}
		tokens := RenderArgs(work.Args, work.HeldPicture)
		if _, err := FFmpegArgs(tokens); err != nil {
			t.Fatal(err)
		}
		at := slices.Index(tokens, "-filter_complex")
		if at < 0 || !strings.HasSuffix(tokens[at+1], "format=yuv420p[v]") {
			t.Fatalf("a bitmap segment has no bounded filter graph: %q", tokens)
		}
		for i, token := range tokens {
			if token == "-i" && tokens[i+1] != SourceInput && tokens[i+1] != bitmapInput {
				t.Fatalf("an input other than a source descriptor or the atlas: %q", tokens)
			}
		}
	})
}
