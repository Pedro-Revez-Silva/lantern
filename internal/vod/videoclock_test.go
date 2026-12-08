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
		read := func(args []string, strict bool) ([]byte, error) {
			if calls >= len(c.Calls) {
				t.Fatalf("%s tail=%v: Go asks %q beyond Node's %d calls", c.Name, c.VerifyTail, args, len(c.Calls))
			}
			call := c.Calls[calls]
			calls++
			if want := append(append(slices.Clone(prefix), args...), c.Path); !slices.Equal(call.Argv, want) {
				t.Errorf("%s tail=%v call %d: Go asks %q, Node asked %q", c.Name, c.VerifyTail, calls, want, call.Argv)
			}
			if strict != slices.Contains(call.Argv, "-err_detect") {
				t.Errorf("%s tail=%v call %d: strict diagnostic handling = %v", c.Name, c.VerifyTail, calls, strict)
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

func TestMP4TailVerifiesAnEndPacketWithClippedDuration(t *testing.T) {
	metadata, err := ParseJSON([]byte(`{
		"format":{"format_name":"mov,mp4,m4a,3gp,3g2,mj2","start_time":"0.000000"},
		"streams":[
			{"index":0,"codec_type":"video","codec_name":"h264","time_base":"1/16000","start_time":"0.021000","duration":"3.999000","avg_frame_rate":"32000/1333"},
			{"index":1,"codec_type":"audio","start_time":"0.000000","duration":"4.031500"}
		]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	streams, _ := arrayOf(metadata, "streams")
	for _, test := range []struct {
		name    string
		pts     int
		decoded int
		flags   string
		packets int
		want    bool
	}{
		{name: "end packet decoded", pts: 63664, decoded: 63664, flags: "___", packets: 2, want: true},
		{name: "missing final packet", pts: 63008, decoded: 63008, flags: "___", packets: 2},
		{name: "missing final decoded picture", pts: 63664, decoded: 63008, flags: "___", packets: 2},
		{name: "corrupt packet", pts: 63664, decoded: 63664, flags: "_C_", packets: 2},
		{name: "packet read limit", pts: 63664, decoded: 63664, flags: "___", packets: 4096},
	} {
		t.Run(test.name, func(t *testing.T) {
			rows := []map[string]any{
				{"type": "packet", "pts": test.pts - 656, "flags": "___", "duration_time": "0.041000"},
				{"type": "packet", "pts": test.pts, "flags": test.flags, "duration_time": "0.020000"},
				{"type": "frame", "best_effort_timestamp": test.decoded},
			}
			for i := 2; i < test.packets; i++ {
				rows = append(rows, map[string]any{"type": "packet", "flags": "D__"})
			}
			clock, err := VideoClock(metadata, streams[0], true, func(args []string, strict bool) ([]byte, error) {
				if !strict || !slices.Contains(args, "-show_packets") || !slices.Contains(args, "-show_frames") {
					t.Fatalf("expected strict packet and frame probe, got %v, %q", strict, args)
				}
				return json.Marshal(map[string]any{"packets_and_frames": rows})
			})
			if test.want {
				if err != nil || clock.LastFrame == nil || *clock.LastFrame != 358110 {
					t.Fatalf("got clock %+v and %v, want final picture at 358110", clock, err)
				}
			} else if err == nil || err.Error() != messageFinalUnverified {
				t.Fatalf("got clock %+v and %v, want refusal", clock, err)
			}
		})
	}
}

func samePointer(a, b *float64) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func TestTransportLastPictureRequiresAudioBeyondVideo(t *testing.T) {
	metadata, err := ParseJSON([]byte(`{
		"format":{"format_name":"mpegts","start_time":"0","duration":"1"},
		"streams":[
			{"index":0,"codec_type":"video","start_time":"0","time_base":"1/90000","avg_frame_rate":"2/1"},
			{"index":1,"codec_type":"audio","start_time":"0"}
		]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	streams, _ := arrayOf(metadata, "streams")
	for _, tc := range []struct {
		name, audioDuration string
		wantEnd             float64
		wantLastPicture     bool
	}{
		{name: "audio ends before video", audioDuration: "0.999989", wantEnd: ClockRate},
		{name: "audio ends with video", audioDuration: "1.000000", wantEnd: ClockRate},
		{name: "audio ends one tick later", audioDuration: "1.000011", wantEnd: ClockRate + 1, wantLastPicture: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			clock, err := VideoClock(metadata, streams[0], true, func(args []string, strict bool) ([]byte, error) {
				calls++
				if calls != 1 || strict || !slices.Contains(args, "0%+#4096") {
					t.Fatalf("unexpected packet probe %d: strict=%t args=%q", calls, strict, args)
				}
				return []byte(`{"packets":[
					{"stream_index":0,"pts":45000,"pts_time":"0.5","duration_time":"0.5"},
					{"stream_index":1,"pts_time":"0","duration_time":"` + tc.audioDuration + `"}
				]}`), nil
			})
			if err != nil || calls != 1 || clock.End != tc.wantEnd || clock.videoEnd() != ClockRate {
				t.Fatalf("video clock = %+v after %d probes, err=%v", clock, calls, err)
			}
			if tc.wantLastPicture {
				if clock.LastFrame == nil || *clock.LastFrame != 45000 {
					t.Fatalf("last picture timestamp = %v, want 45000", clock.LastFrame)
				}
			} else if clock.LastFrame != nil {
				t.Fatalf("unexpected last picture timestamp %v", *clock.LastFrame)
			}
		})
	}
}
