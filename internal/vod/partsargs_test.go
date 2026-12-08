package vod

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"slices"
	"strconv"
	"testing"
)

func TestPartRenderMatchesNodeArgumentsAndCumulativeClocks(t *testing.T) {
	file, err := os.Open("testdata/node-part-segments.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	data, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	var corpus struct {
		Inputs []PartClockInput
		Cases  []struct {
			Mode  string
			Index int
			Input struct {
				Origin                 float64
				Video                  int
				Audio                  *int
				Silence, Transport     bool
				Width, Height, Bitrate int
				Fit                    *PartGeometry
				Captions               *BitmapAtlas
			}
			Cut struct {
				Part, LocalIndex            int
				StartTicks, AudioSamples    int64
				SourceStart, SourceDuration float64
				Duration                    float64
				FrameTicks                  []int64
			}
			Args []string
		}
	}
	if err := json.NewDecoder(data).Decode(&corpus); err != nil || len(corpus.Cases) != 32 {
		t.Fatalf("Node corpus: %d samples: %v", len(corpus.Cases), err)
	}
	plan, err := NewPartsClock(corpus.Inputs)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range corpus.Cases {
		t.Run(row.Mode+"-"+strconv.Itoa(row.Index)+"-transport-"+strconv.FormatBool(row.Input.Transport), func(t *testing.T) {
			cut, err := plan.Cut(row.Index)
			want := row.Cut
			if err != nil || cut.Part != want.Part || cut.LocalIndex != want.LocalIndex || cut.StartTicks != want.StartTicks ||
				cut.AudioSamples != want.AudioSamples || cut.SourceStart != want.SourceStart || cut.SourceDuration != want.SourceDuration ||
				cut.Duration != want.Duration || !slices.Equal(cut.Frames, want.FrameTicks) {
				t.Fatalf("clock differs: %+v: %v", cut, err)
			}
			input := row.Input
			if input.Captions != nil {
				input.Captions.Pixels = make([]byte, input.Captions.Width*input.Captions.Height*4)
			}
			work, err := PartSegmentArgs(PartSegment{Plan: plan, Index: row.Index, Origin: input.Origin, Video: input.Video, Audio: input.Audio,
				Silence: input.Silence, Transport: input.Transport, Level: Level{Width: input.Width, Height: input.Height, VideoHeight: input.Height, Bitrate: input.Bitrate},
				Fit: input.Fit, Captions: input.Captions, LadderFPS: 30000.0 / 1001})
			if err != nil || !slices.Equal(work.Args, row.Args) {
				for i := 0; i < min(len(work.Args), len(row.Args)); i++ {
					if work.Args[i] != row.Args[i] {
						t.Fatalf("argument %d is %q, Node used %q", i, work.Args[i], row.Args[i])
					}
				}
				t.Fatalf("got %d arguments, Node used %d: %v", len(work.Args), len(row.Args), err)
			}
			if seek := slices.Contains(row.Args, "-ss"); work.Seeks != seek {
				t.Fatalf("seek metadata %t does not match the recorded FFmpeg arguments: %q", work.Seeks, row.Args)
			}
			if _, err := FFmpegArgs(RenderArgs(work.Args, work.HeldPicture)); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func FuzzPartSegmentArguments(f *testing.F) {
	f.Add(24000, 1001, 50, 90, 0, 1, false)
	f.Add(60, 1, 1920, 1080, 2, 63, true)
	f.Fuzz(func(t *testing.T, numerator, denominator, width, height, index, audio int, transport bool) {
		input := []PartClockInput{
			{FileID: "first", Clock: Clock{End: 3 * ClockRate}, FPSNum: numerator, FPSDen: denominator},
			{FileID: "second", Clock: Clock{End: 22 * ClockRate}, FPSNum: 24, FPSDen: 1},
		}
		plan, err := NewPartsClock(input)
		if err != nil {
			return
		}
		work, err := PartSegmentArgs(PartSegment{Plan: plan, Index: index, Audio: &audio, Transport: transport,
			Level: Level{Width: width, Height: height, VideoHeight: height, Bitrate: 150000}, LadderFPS: 24})
		if err != nil {
			return
		}
		for i, token := range work.Args {
			if token == "-i" && work.Args[i+1] != SourceInput {
				t.Fatal("the builder put an unmanaged source into the argument vector")
			}
		}
		if _, err := FFmpegArgs(RenderArgs(work.Args, work.HeldPicture)); err != nil {
			t.Fatal(err)
		}
	})
}
