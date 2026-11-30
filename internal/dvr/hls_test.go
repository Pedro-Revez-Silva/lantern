package dvr

import (
	"reflect"
	"strings"
	"testing"
)

func TestCapturePlaylistPreservesRangesDatesAndKeys(t *testing.T) {
	text := "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXT-X-PROGRAM-DATE-TIME:2026-10-26T13:30:00.000+0130\n#EXTINF:2,\n#EXT-X-BYTERANGE:10@5\npart.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:3,\n#EXT-X-BYTERANGE:10\npart.ts\n#EXT-X-ENDLIST"
	parts, ended, err := Parts(text)
	if err != nil || !ended || len(parts) != 2 {
		t.Fatal(parts, ended, err)
	}
	if parts[0].Key.IV != "0x00000000000000000000000000000007" ||
		!reflect.DeepEqual(parts[1].Range, &Range{Length: 10, Offset: 15}) ||
		*parts[1].At != 1793016002000 || !parts[1].Discontinuity {
		t.Fatalf("unexpected parts %+v", parts)
	}
	for body, problem := range map[string]string{
		"#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"key\"":    "unsupported encryption",
		"#EXTINF:1,\n#EXT-X-BYTERANGE:10\na.ts":       "previous resource",
		"#EXT-X-MEDIA-SEQUENCE:NaN\n#EXTINF:1,\na.ts": "Invalid HLS media sequence",
	} {
		_, _, err := Parts("#EXTM3U\n" + body)
		if err == nil || !strings.Contains(err.Error(), problem) {
			t.Fatalf("Parts(%q) error = %v, want %q", body, err, problem)
		}
	}
}

func TestCaptureMasterPreservesOrderedAllowedAttributes(t *testing.T) {
	tracks, err := Tracks("#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English\",URI=\"audio.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS=\"avc1.64001f,mp4a.40.2\",X-SECRET=hidden,AUDIO=\"a\"\nvideo.m3u8", "root")
	if err != nil {
		t.Fatal(err)
	}
	want := "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"English\",URI=\"track/rec-0\"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,CODECS=\"avc1.64001f,mp4a.40.2\",AUDIO=\"a\"\ntrack/rec-1\n"
	if got := Master("rec", tracks); got != want {
		t.Fatalf("Master = %q, want %q", got, want)
	}
}
