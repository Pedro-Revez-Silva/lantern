package vod

import (
	"context"
	"encoding/json"
	"math"
	"strings"
	"testing"
)

func rangeTimeline() ReviewedTimeline {
	return ReviewedTimeline{
		Version: 1, FormatStartUs: 2250000, Duration: 34,
		Video: ReviewedVideo{Index: 0, Codec: "h264", Width: 320, Height: 180, TBNum: 1, TBDen: 1000,
			FPSNum: 24000, FPSDen: 1001, OriginPts: 2500, Frames: 750},
		Audio:     []ReviewedAudio{{Index: 1, Codec: "pcm_s16le", SampleRate: 48000, Channels: 2, TBNum: 1, TBDen: 1000, StartPts: 2250, EndPts: 34000}},
		Subtitles: []ReviewedSubtitle{{Index: 2, Codec: PGSCodec}},
	}
}

func TestReviewedRangeOwnsEveryFrameOnceAcrossFractionalChunkBoundaries(t *testing.T) {
	plan := ReviewedPlan{Timeline: rangeTimeline(), First: 31, End: 580}
	if plan.Count() != 3 {
		t.Fatalf("unexpected chunk count %d", plan.Count())
	}
	frames := []int{31, 223, 415, 580}
	var offset float64
	for i := range plan.Count() {
		chunk, err := plan.Chunk(i)
		if err != nil || chunk.First != frames[i] || chunk.End != frames[i+1] || math.Abs(offset-chunk.Start) > 1e-12 {
			t.Fatalf("chunk %d is %+v: %v", i, chunk, err)
		}
		offset += chunk.Duration
	}
	if math.Abs(offset-plan.Duration()) > 1e-12 {
		t.Fatal("chunk clocks do not add up to the reviewed duration")
	}
}

func TestReviewedCaptionSelectionKeepsOnlyFramesOwnedByTheRange(t *testing.T) {
	timeline := rangeTimeline()
	timeline.Video.FPSNum, timeline.Video.FPSDen = 12, 1
	at := func(frame int) float64 { return timeline.ClockTime(float64(frame)) }
	track := &BitmapTrack{forced: 1, screens: []captionScreen{
		{at: at(15), objects: []captionPlacement{{forced: true}}},
		{at: at(21)},
		{at: at(30), objects: []captionPlacement{{}}},
		{at: at(37)},
	}}
	if !track.RangeHasForced(ReviewedPlan{Timeline: timeline, First: 16, End: 20}) || track.RangeHasForced(ReviewedPlan{Timeline: timeline, First: 21, End: 40}) {
		t.Fatal("the first or end-exclusive frame included the wrong forced caption")
	}
	selected := track.ReviewedSelection(timeline, 31, 42)
	screens, err := selected.visible(31, 11, BitmapAll)
	if err != nil || len(screens) != 1 || screens[0].from != 31 || screens[0].to != 37 {
		t.Fatalf("the caption held into the chunk is %+v: %v", screens, err)
	}
	if atlas, err := selected.Render(context.Background(), 37, 5, BitmapAll); atlas != nil || err != nil {
		t.Fatal("an erased caption appeared at the end-exclusive frame")
	}
}

func FuzzReviewedRangeArguments(f *testing.F) {
	data, err := json.Marshal(rangeTimeline())
	if err != nil {
		f.Fatal(err)
	}
	f.Add(data, 15, 723, 1, 320, 180, 1)
	f.Add(data[:30], 0, 60, 0, 320, 180, 1)
	f.Fuzz(func(t *testing.T, data []byte, first, end, index, width, height, audio int) {
		timeline, err := ReadReviewedTimeline(data)
		if err != nil {
			return
		}
		plan := ReviewedPlan{Timeline: timeline, First: first, End: end}
		result, err := ReviewedSegmentArgs(ReviewedSegment{Plan: plan, Index: index,
			Level: Level{Width: width, VideoHeight: height, Height: height, Bitrate: 450000}, Audio: &audio})
		if err != nil {
			return
		}
		count := 0
		for i, token := range result.Args {
			if token == "-i" {
				count++
				if i+1 >= len(result.Args) || result.Args[i+1] != SourceInput {
					t.Fatal("the range render takes an input other than its source descriptor")
				}
			}
		}
		if count != 1 || result.Length <= 0 || result.Length > 9 || !strings.Contains(strings.Join(result.Args, " "), "-f mpegts") {
			t.Fatal("the range render escaped the bounded segment contract")
		}
		if _, err := FFmpegArgs(RenderArgs(result.Args, result.HeldPicture)); err != nil {
			t.Fatal(err)
		}
	})
}
