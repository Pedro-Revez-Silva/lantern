package routes

import (
	"testing"

	"lantern/internal/vod"
)

func TestVODReviewedRangeKeysUseTheChunkAndBothStreamIndices(t *testing.T) {
	audio := 1
	s := &vodSession{fingerprint: "fingerprint", video: 0, audio: &audio, dto: &sessionDTO{frameRate: 12},
		src: sourceRef{reviewed: &vodRangeSource{id: "segment", set: "set", digest: "timeline", plan: vod.ReviewedPlan{First: 21, End: 180}}}}
	level := vod.PlaybackLevel{ID: "144", Width: 256, VideoHeight: 144, Bitrate: 150000}
	key := rangeSegmentKey(s, level, 0)
	if key != "segment-range-v3|1|fingerprint|set|segment|21|180|timeline|0|1|144:256x144:150000|12|0" {
		t.Fatalf("range cache key %q", key)
	}
	if rangeSegmentKey(s, level, 1) == key {
		t.Fatal("two range chunks share a cache entry")
	}
	audio = 2
	if rangeSegmentKey(s, level, 0) == key {
		t.Fatal("two audio choices share a range cache entry")
	}
}
