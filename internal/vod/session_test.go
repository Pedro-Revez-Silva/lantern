package vod

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"testing"

	"lantern/internal/jsjson"
)

func canonical(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	value, err := ParseJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	out, err := jsjson.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func marshal(t *testing.T, value any) string {
	t.Helper()
	out, err := jsjson.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func TestSessionHelpersMatchNodes(t *testing.T) {
	file, err := os.Open("testdata/node-session.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, _ := gzip.NewReader(file)
	var data struct {
		Node   string
		Tracks []struct {
			Streams  json.RawMessage
			Audio    outcome
			Subtitle outcome
		}
		Dimensions []struct {
			Video json.RawMessage
			Size  outcome
		}
		Levels []struct {
			Width, Height float64
			Cap           *float64
			Levels        json.RawMessage
		}
		Decisions []struct {
			Levels   []LevelFacts
			Evidence json.RawMessage
			Problem  *string
			Outcome  json.RawMessage
		}
	}
	if err := json.NewDecoder(reader).Decode(&data); err != nil || data.Node != "v24.22.3" {
		t.Fatalf("%v %s", err, data.Node)
	}
	for i, c := range data.Tracks {
		streams, _ := ParseJSON(c.Streams)
		list, _ := streams.([]any)
		for kind, want := range map[string]outcome{"audio": c.Audio, "subtitle": c.Subtitle} {
			values := []any{}
			for _, track := range Tracks(list, kind) {
				values = append(values, track.Value())
			}
			if marshal(t, values) != canonical(t, want.Value) {
				t.Errorf("tracks %d %s:\n got %s\nwant %s", i, kind, marshal(t, values), canonical(t, want.Value))
			}
		}
	}
	for _, c := range data.Dimensions {
		video, _ := ParseJSON(c.Video)
		size, err := Dimensions(video)
		if c.Size.Error != "" {
			if err == nil || err.Error() != c.Size.Error {
				t.Errorf("dimensions %s: %+v %v, Node %q", c.Video, size, err, c.Size.Error)
			}
			continue
		}
		if err != nil || marshal(t, size) != canonical(t, c.Size.Value) {
			t.Errorf("dimensions %s: %s %v, Node %s", c.Video, marshal(t, size), err, c.Size.Value)
		}
	}
	for _, c := range data.Levels {
		if got := marshal(t, PlaybackLevels(c.Width, c.Height, c.Cap)); got != canonical(t, c.Levels) {
			t.Errorf("levels %vx%v cap %v:\n got %s\nwant %s", c.Width, c.Height, c.Cap, got, canonical(t, c.Levels))
		}
	}
	decided := 0
	for _, c := range data.Decisions {
		var evidence Evidence
		if err := json.Unmarshal(c.Evidence, &evidence); err != nil {
			t.Fatal(err)
		}
		problem := EvidenceProblem(c.Levels, evidence)
		want := ""
		if c.Problem != nil {
			want = *c.Problem
		}
		if problem != want {
			t.Errorf("problem %s: %q, Node %q", c.Evidence, problem, want)
			continue
		}
		if problem != "" {
			continue
		}
		decision, ok := DecideAuto(c.Levels, evidence)
		var node struct {
			Refused  bool
			Removed  json.RawMessage
			Decision json.RawMessage
		}
		json.Unmarshal(c.Outcome, &node)
		if node.Refused {
			if ok || marshal(t, decision.Removed) != canonical(t, node.Removed) {
				t.Errorf("refusal %s: ok=%v %s", c.Evidence, ok, marshal(t, decision.Removed))
			}
			continue
		}
		if !ok || marshal(t, decision) != canonical(t, node.Decision) {
			t.Errorf("decision %s:\n got %s\nwant %s", c.Evidence, marshal(t, decision), canonical(t, node.Decision))
		}
		decided++
	}
	if decided < 100 {
		t.Fatalf("only %d decisions compared", decided)
	}
}
