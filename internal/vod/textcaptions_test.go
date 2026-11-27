package vod

import "testing"

func TestReviewedTextCaptionsClipBothEdgesAndKeepCueSettings(t *testing.T) {
	input := "\ufeffWEBVTT\r\n\r\nSTYLE\r\n::cue { color: lime }\r\n\r\nNOTE hidden\r\n\r\n" +
		"a\n00:01.000 --> 00:03.000 align:start\nfirst --> arrow\n\n" +
		"00:03.000 --> 00:10.000\nsecond\n\n00:04.000 --> 00:05.000\nnext episode"
	want := "WEBVTT\n\nSTYLE\n::cue { color: lime }\n\n" +
		"00:00:00.000 --> 00:00:01.000 align:start\nfirst → arrow\n\n" +
		"00:00:01.000 --> 00:00:02.000\nsecond\n\n"
	output, err := ClipTextCaptions([]byte(input), false, true, 2, 4)
	if err != nil || string(output) != want {
		t.Fatalf("clipped cues %q: %v", output, err)
	}
}

func TestReviewedTextCaptionsRejectMalformedTiming(t *testing.T) {
	input := "1\n00:01,000 --> 00:02,000\nvalid\n\n2\ninvalid --> 00:03,000\nbad"
	output, err := ClipTextCaptions([]byte(input), true, true, 0, 5)
	if output != nil || err == nil {
		t.Fatal("a malformed SRT track returned its first cue")
	}
}
