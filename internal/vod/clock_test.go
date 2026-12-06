package vod

import (
	"compress/gzip"
	"encoding/json"
	"math"
	"os"
	"reflect"
	"slices"
	"testing"
)

type outcome struct {
	Value  json.RawMessage
	Error  string
	Status *int
}

type clockCase struct {
	FormatStart, VideoStart, VideoEnd float64
	Tick, MediaEnd, Fps               *float64
	Clock                             outcome
	WithLast                          *float64
	Plan                              json.RawMessage
	Chunks                            []struct {
		Index         int
		Chunk         outcome
		Origin        float64
		Filters       outcome
		OffsetFilters outcome
		Tail          outcome
		Transport     outcome
		Audio         []string
		Checks        []struct {
			Listing string
			Result  outcome
		}
	}
}

func orNaN(value *float64) float64 {
	if value == nil {
		return math.NaN()
	}
	return *value
}

func loadClockCases(t *testing.T) []clockCase {
	t.Helper()
	file, err := os.Open("testdata/node-clock.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Node  string
		Cases []clockCase
	}
	if err := json.NewDecoder(reader).Decode(&data); err != nil || data.Node != "v24.22.3" || len(data.Cases) < 1000 {
		t.Fatalf("case file: %v %s %d", err, data.Node, len(data.Cases))
	}
	return data.Cases
}

type clockJSON struct {
	Phase    float64  `json:"phase"`
	End      float64  `json:"end"`
	VideoEnd *float64 `json:"videoEnd"`
	Slack    float64  `json:"slack"`
}

type cutJSON struct {
	Seek          float64  `json:"seek"`
	ReadDuration  *float64 `json:"readDuration"`
	SeparateAudio bool     `json:"separateAudio"`
	Held          bool     `json:"held"`
	Filters       []string `json:"filters"`
	AudioStart    *float64 `json:"audioStart"`
}

func sameOutcome[T any](t *testing.T, label string, want outcome, got T, err error) {
	t.Helper()
	if want.Error != "" {
		if err == nil || err.Error() != want.Error {
			t.Errorf("%s: got %+v %v, Node throws %q", label, got, err, want.Error)
		}
		return
	}
	if err != nil {
		t.Errorf("%s: %v, Node answers %s", label, err, want.Value)
		return
	}
	var expected T
	if string(want.Value) == "null" {
		if !reflect.ValueOf(got).IsZero() {
			t.Errorf("%s: %+v, Node answers null", label, got)
		}
		return
	}
	if err := json.Unmarshal(want.Value, &expected); err != nil {
		t.Fatalf("%s: %v", label, err)
	}
	if !reflect.DeepEqual(got, expected) {
		t.Errorf("%s: got %+v, Node answers %+v", label, got, expected)
	}
}

func toCut(cut *Cut) *cutJSON {
	if cut == nil {
		return nil
	}
	return &cutJSON{Seek: cut.Seek, ReadDuration: cut.ReadDuration, SeparateAudio: cut.SeparateAudio, Held: cut.Held, Filters: cut.Filters, AudioStart: cut.AudioStart}
}

func TestTheVideoClockMatchesNodes(t *testing.T) {
	checked := 0
	for i, c := range loadClockCases(t) {
		built, err := WholeClock(c.FormatStart, c.VideoStart, c.VideoEnd, orNaN(c.Tick), orNaN(c.MediaEnd))
		sameOutcome(t, "clock", c.Clock, clockJSON{built.Phase, built.End, built.VideoEnd, built.Slack}, err)
		if err != nil || c.Clock.Error != "" {
			continue
		}
		built.LastFrame = c.WithLast
		fps := orNaN(c.Fps)
		plan, err := WholePlan(built, fps)
		var nodePlan outcome
		_ = json.Unmarshal(c.Plan, &nodePlan)
		if nodePlan.Error != "" {
			if err == nil || err.Error() != nodePlan.Error {
				t.Errorf("case %d: plan %v, Node throws %q", i, err, nodePlan.Error)
			}
			continue
		}
		var want struct {
			Duration, TargetDuration float64
			Count                    int
		}
		_ = json.Unmarshal(c.Plan, &want)
		if err != nil || plan.Duration != want.Duration || plan.Count != want.Count || plan.TargetDuration != want.TargetDuration {
			t.Errorf("case %d: plan %+v %v, Node %+v", i, plan, err, want)
			continue
		}
		for _, row := range c.Chunks {
			chunk, err := plan.Chunk(row.Index)
			sameOutcome(t, "chunk", row.Chunk, struct {
				Start    float64 `json:"start"`
				End      float64 `json:"end"`
				Duration float64 `json:"duration"`
			}{chunk.Start, chunk.End, chunk.Duration}, err)
			if err != nil {
				continue
			}
			sameOutcome(t, "filters", row.Filters, VideoFilters(built, fps, chunk.Start, chunk.Duration, chunk.Start), nil)
			sameOutcome(t, "offset filters", row.OffsetFilters, VideoFilters(built, fps, chunk.Start, chunk.Duration, -row.Origin), nil)
			tail, err := TailCut(built, fps, chunk.Start, chunk.Duration, row.Origin)
			sameOutcome(t, "tail", row.Tail, toCut(tail), err)
			transport, err := TransportCut(built, fps, chunk.Start, chunk.Duration, row.Origin)
			sameOutcome(t, "transport", row.Transport, toCut(transport), err)
			if got := ExactAudioChunk(chunk.Duration); !reflect.DeepEqual(got, row.Audio) {
				t.Errorf("audio %v, Node %v", got, row.Audio)
			}
			for _, check := range row.Checks {
				err := CheckTransportFrames([]byte(check.Listing), built, fps, chunk.Start, chunk.Duration)
				if check.Result.Error != "" {
					if err == nil || err.Error() != check.Result.Error {
						t.Errorf("check %.80s: %v, Node throws %q", check.Listing, err, check.Result.Error)
					}
				} else if err != nil {
					t.Errorf("check %.80s: %v, Node accepts", check.Listing, err)
				}
			}
			checked++
		}
	}
	if checked < 900 {
		t.Fatalf("only %d chunks were compared", checked)
	}
}

func TestANullTransportTimestampIsNotZeroAtTheWrap(t *testing.T) {
	phase := float64(1<<33 - 126000)
	clock := Clock{Phase: phase, End: phase + 3600, VideoEnd: ptr(phase + 3600), Slack: 2}
	length := (phase + 3600) / ClockRate
	if err := CheckTransportFrames([]byte(`{"frames":[{"best_effort_timestamp":0}]}`), clock, 25, 0, length); err != nil {
		t.Fatalf("a real zero at the wrap is Node's accepted timestamp: %v", err)
	}
	if err := CheckTransportFrames([]byte(`{"frames":[{"best_effort_timestamp":null}]}`), clock, 25, 0, length); err == nil || err.Error() != errTransportClock.Message {
		t.Fatalf("a null timestamp at the wrap: %v", err)
	}
}

func TestTransportTailSelectsTheFinalPictureAtAHalfTick(t *testing.T) {
	clock := Clock{End: 810000, VideoEnd: ptr(7509.0), LastFrame: ptr(7508.0), Slack: 2}
	cut, err := TransportCut(clock, 24000.0/1001, 8, 1, 1.4)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(cut.Filters, "trim=start_pts=7508:end_pts=7509") {
		t.Fatalf("the half-open hold range must contain the final picture at tick 7508: %v", cut.Filters)
	}
}

func TestNonTransportHeldCutIncludesItsRoundedBoundaryPicture(t *testing.T) {
	clock := Clock{Phase: 6787, End: 900000, VideoEnd: ptr(186787.0), LastFrame: ptr(183213.0), Slack: 2}
	cut, err := TailCut(clock, 24000.0/1001, 8, 2, 1.4)
	if err != nil || !cut.Held || !slices.Contains(cut.Filters, "setpts=PTS+(0)") {
		t.Fatalf("the rounded picture at tick 720000 must start the cut: %+v, %v", cut, err)
	}
}

func TestHeldPictureCheckRejectsOnlyRelevantDecoderDamage(t *testing.T) {
	const picture = "[showinfo@lantern_held @ 0x7f071b] [info] n:   0 pts:   7508 pts_time:0.083422\n"
	const decoder = "[vist#0:2/h264 @ 0x7f071b] [dec:h264 @ 0x7f071b] "
	const packet = "[in#0/mpegts @ 0x7f071b] [warning] corrupt input packet in stream "
	check := HeldPictureCheck(ptr(7508.0), 2)
	for _, tc := range []struct {
		name, diagnostic string
		refused          bool
	}{
		{"video error", decoder + "[error] Decoding error\n", true},
		{"corrupt decoded frame", decoder + "[warning] corrupt decoded frame\n", true},
		{"mapped video packet", packet + "2\n", true},
		{"other packet", packet + "20\n", false},
		{"second input packet", "[in#1/mpegts @ 0x7f071b] [warning] corrupt input packet in stream 2\n", false},
		{"audio decoder", "[aist#1:0/aac @ 0x7f071b] [dec:aac @ 0x7f071b] [error] Decoding error\n", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := check([]byte(tc.diagnostic + picture)); (err != nil) != tc.refused {
				t.Fatalf("verification returned %v; want refusal=%v", err, tc.refused)
			}
		})
	}
}
