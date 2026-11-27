package vod

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"slices"
	"testing"
)

type recordedCall struct {
	Argv   []string
	Code   int
	Stdout string
}

func TestTheVideoClockReaderDecidesAndAsksAsNodesDoes(t *testing.T) {
	file, err := os.Open("testdata/node-videoclock.json.gz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	reader, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Node    string
		Ffprobe string
		Cases   []struct {
			Name       string
			Path       string
			VerifyTail bool
			Metadata   json.RawMessage
			Video      json.RawMessage
			Probe      [][]string
			Calls      []recordedCall
			Result     struct {
				Value *struct {
					Phase, End, Slack float64
					VideoEnd          *float64
					LastFrame         *float64
				}
				Error string
			}
		}
	}
	if err := json.NewDecoder(reader).Decode(&data); err != nil || data.Node != "v24.22.3" || len(data.Cases) < 24 {
		t.Fatalf("case file: %v %s %d", err, data.Node, len(data.Cases))
	}
	held := 0
	for _, c := range data.Cases {
		prefix := []string{"-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,mpegts,avi"}
		for _, argv := range c.Probe {
			if want := append(append(slices.Clone(prefix), MetadataArgs()...), c.Path); !slices.Equal(argv, want) {
				t.Errorf("%s: Node probed with %q, Go would ask %q", c.Name, argv, want)
			}
		}
		metadata, _ := ParseJSON(c.Metadata)
		video, _ := ParseJSON(c.Video)
		calls := 0
		read := func(args []string) ([]byte, error) {
			if calls >= len(c.Calls) {
				t.Fatalf("%s tail=%v: Go asks %q beyond Node's %d calls", c.Name, c.VerifyTail, args, len(c.Calls))
			}
			call := c.Calls[calls]
			calls++
			if want := append(append(slices.Clone(prefix), args...), c.Path); !slices.Equal(call.Argv, want) {
				t.Errorf("%s tail=%v call %d: Go asks %q, Node asked %q", c.Name, c.VerifyTail, calls, want, call.Argv)
			}
			return []byte(call.Stdout), nil
		}
		clock, err := VideoClock(metadata, video, c.VerifyTail, read)
		if c.Result.Error != "" {
			if err == nil || err.Error() != c.Result.Error {
				t.Errorf("%s tail=%v: %+v %v, Node fails with %q", c.Name, c.VerifyTail, clock, err, c.Result.Error)
			}
			continue
		}
		want := c.Result.Value
		if err != nil || clock.Phase != want.Phase || clock.End != want.End || clock.Slack != want.Slack || !samePointer(clock.VideoEnd, want.VideoEnd) || !samePointer(clock.LastFrame, want.LastFrame) {
			t.Errorf("%s tail=%v: %+v %v, Node %+v", c.Name, c.VerifyTail, clock, err, *want)
		}
		if calls != len(c.Calls) {
			t.Errorf("%s tail=%v: Go made %d calls, Node %d", c.Name, c.VerifyTail, calls, len(c.Calls))
		}
		if clock.LastFrame != nil {
			held++
		}
	}
	if held < 4 {
		t.Fatalf("only %d cases held a final picture", held)
	}
}

func samePointer(a, b *float64) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
