package vod

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"testing"
)

func TestBurnInCapabilitiesMatchNodes(t *testing.T) {
	file, err := os.Open("testdata/node-capability.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, _ := gzip.NewReader(file)
	var data struct {
		Node  string
		Cases []struct {
			Stream, Video json.RawMessage
			Duration      float64
			FormatStart   json.RawMessage
			PGS, DVD, DVB json.RawMessage
			Origin        *float64
		}
	}
	if err := json.NewDecoder(reader).Decode(&data); err != nil || len(data.Cases) < 3000 {
		t.Fatalf("%v %d", err, len(data.Cases))
	}
	for _, c := range data.Cases {
		stream, _ := ParseJSON(c.Stream)
		video, _ := ParseJSON(c.Video)
		var start any
		if len(c.FormatStart) > 0 {
			start, _ = ParseJSON(c.FormatStart)
		}
		for name, pair := range map[string]struct {
			got  *Capability
			want json.RawMessage
		}{"pgs": {PGSCapability(stream, video, c.Duration), c.PGS}, "dvd": {DVDCapability(stream, video, c.Duration, start), c.DVD}, "dvb": {DVBCapability(stream, video, c.Duration, start), c.DVB}} {
			want := "null"
			if len(pair.want) > 0 {
				want = canonical(t, pair.want)
			}
			if got := marshal(t, pair.got.Value()); got != want {
				t.Errorf("%s %s %s %v: %s, Node %s", name, c.Stream, c.Video, string(c.FormatStart), got, want)
			}
		}
		ticks, ok := DVBOriginTicks(start)
		if (c.Origin == nil) == ok || (ok && ticks != *c.Origin) {
			t.Errorf("origin %s: %v %v, Node %v", c.FormatStart, ticks, ok, c.Origin)
		}
	}
}
