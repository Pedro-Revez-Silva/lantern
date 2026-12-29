package vod

import (
	"encoding/json"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
)

type vaapiFixture struct {
	Cases []struct {
		Name    string `json:"name"`
		Segment struct {
			Clock       *Clock  `json:"clock"`
			Transport   bool    `json:"transport"`
			FormatStart float64 `json:"formatStart"`
			FrameRate   float64 `json:"frameRate"`
			Duration    float64 `json:"duration"`
			Index       int     `json:"index"`
			Video       int     `json:"video"`
			Audio       *int    `json:"audio"`
			Level       Level   `json:"level"`
			HDR         bool    `json:"hdr"`
			VAAPI       string  `json:"vaapi"`
			Path        string  `json:"path"`
		} `json:"segment"`
		Args []string `json:"args"`
	} `json:"cases"`
}

func loadVAAPIFixture(t *testing.T) vaapiFixture {
	t.Helper()
	data, err := os.ReadFile("testdata/vaapi-segment-args.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture vaapiFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	if len(fixture.Cases) < 10 {
		t.Fatalf("fixture has only %d cases", len(fixture.Cases))
	}
	return fixture
}

func flagValue(t *testing.T, args []string, flag string) string {
	t.Helper()
	for i := 0; i+1 < len(args); i++ {
		if args[i] == flag {
			return args[i+1]
		}
	}
	t.Fatalf("missing %s in %q", flag, args)
	return ""
}

func assertVAAPIClockArgs(t *testing.T, name string, work SegmentWork, clock Clock) {
	t.Helper()
	filters := strings.Split(flagValue(t, work.Args, "-vf"), ",")
	fps := -1
	for i, filter := range filters {
		if strings.HasPrefix(filter, "fps=fps=") {
			fps = i
		}
	}
	if fps < 0 {
		t.Fatalf("%s: no fps filter", name)
	}
	for _, filter := range filters[fps+1:] {
		if strings.Contains(filter, "setpts=") {
			t.Fatalf("%s: setpts follows fps: %q", name, flagValue(t, work.Args, "-vf"))
		}
	}
	shift := Round(work.Start*ClockRate) - clock.Phase
	trim := "trim=start_pts=" + num(shift) + ":end_pts=" + num(shift+Round(work.Length*ClockRate))
	if !slices.Contains(filters, trim) {
		t.Fatalf("%s: missing %q in %q", name, trim, flagValue(t, work.Args, "-vf"))
	}
	firstInput := slices.Index(work.Args, "-i")
	for i, token := range work.Args {
		if token == "-t" && i > firstInput {
			t.Fatalf("%s: output -t remains after the input: %q", name, work.Args)
		}
	}
	if got, want := flagValue(t, work.Args, "-output_ts_offset"), num(1.4+clock.Phase/ClockRate); got != want {
		t.Fatalf("%s: output_ts_offset %s, want %s", name, got, want)
	}
	if !slices.Contains(work.Args, "h264_vaapi") {
		t.Fatalf("%s: missing h264_vaapi", name)
	}
	audio := clockAudioIndex(t, work.Args)
	if audio < 0 {
		if slices.Contains(work.Args, "-af") {
			t.Fatalf("%s: audio filter present without audio: %q", name, work.Args)
		}
		return
	}
	chain := flagValue(t, work.Args, "-af")
	if shift == 0 {
		if strings.Contains(chain, "asetpts=PTS+(") {
			t.Fatalf("%s: unexpected shifted audio: %q", name, chain)
		}
	} else if suffix := ",asetpts=PTS+(" + num(shift) + "/90000)/TB"; !strings.HasSuffix(chain, suffix) {
		t.Fatalf("%s: audio chain %q lacks suffix %q", name, chain, suffix)
	}
}

func clockAudioIndex(t *testing.T, args []string) int {
	t.Helper()
	if slices.Contains(args, "-an") {
		return -1
	}
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "-map" && (strings.HasPrefix(args[i+1], "0:") || strings.HasPrefix(args[i+1], "1:")) {
			parts := strings.Split(args[i+1], ":")
			if len(parts) == 2 {
				if stream, err := strconv.Atoi(parts[1]); err == nil {
					return stream
				}
			}
		}
	}
	t.Fatalf("no audio decision in %q", args)
	return -1
}

func assertSoftwareClockArgs(t *testing.T, name string, work SegmentWork, clock Clock) {
	t.Helper()
	filters := strings.Split(flagValue(t, work.Args, "-vf"), ",")
	fps := -1
	for i, filter := range filters {
		if strings.HasPrefix(filter, "fps=fps=") {
			fps = i
		}
	}
	if fps < 0 {
		t.Fatalf("%s: no fps filter", name)
	}
	expectedSetpts := "setpts=PTS+(" + num(clock.Phase-Round(work.Start*ClockRate)) + ")"
	if fps+2 >= len(filters) || filters[fps+1] != "settb=1/90000" || filters[fps+2] != expectedSetpts {
		t.Fatalf("%s: filters after fps %q, want %q", name, filters[fps+1:], expectedSetpts)
	}
	expectedTrim := "trim=start_pts=0:end_pts=" + num(Round(work.Length*ClockRate))
	if fps+3 >= len(filters) || filters[fps+3] != expectedTrim {
		t.Fatalf("%s: trim %q, want %q", name, filters[fps+3:], expectedTrim)
	}
	lastInput := -1
	for i, token := range work.Args {
		if token == "-i" {
			lastInput = i
		}
	}
	outputT := -1
	for i := lastInput + 1; i+1 < len(work.Args); i++ {
		if work.Args[i] == "-t" {
			outputT = i
			break
		}
	}
	if outputT < 0 || work.Args[outputT+1] != num(work.Length) {
		t.Fatalf("%s: output -t %q missing %s", name, work.Args, num(work.Length))
	}
	if got, want := flagValue(t, work.Args, "-output_ts_offset"), num(work.Start+1.4); got != want {
		t.Fatalf("%s: output_ts_offset %s, want %s", name, got, want)
	}
	if slices.Contains(work.Args, "-af") {
		if chain := flagValue(t, work.Args, "-af"); strings.Contains(chain, "asetpts=PTS+(") {
			t.Fatalf("%s: software audio shifted: %q", name, chain)
		}
	}
	if !slices.Contains(work.Args, "libx264") {
		t.Fatalf("%s: missing libx264", name)
	}
}

func TestVAAPIClockArgsPreserveRateAndAlignment(t *testing.T) {
	fixture := loadVAAPIFixture(t)
	vaapiCases := 0
	for _, c := range fixture.Cases {
		if c.Segment.VAAPI == "" {
			continue
		}
		vaapiCases++
		work, err := SegmentArgs(Segment{
			Clock:       c.Segment.Clock,
			Transport:   c.Segment.Transport,
			FormatStart: c.Segment.FormatStart,
			FrameRate:   c.Segment.FrameRate,
			Duration:    c.Segment.Duration,
			Index:       c.Segment.Index,
			Video:       c.Segment.Video,
			Audio:       c.Segment.Audio,
			Level:       c.Segment.Level,
			HDR:         c.Segment.HDR,
			VAAPI:       c.Segment.VAAPI,
		})
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		assertVAAPIClockArgs(t, c.Name, work, *c.Segment.Clock)
	}
	if vaapiCases < 8 {
		t.Fatalf("only %d VAAPI cases", vaapiCases)
	}
}

func TestVAAPIClockArgsHandleTailTransportAndAudio(t *testing.T) {
	cases := []struct {
		name      string
		clock     Clock
		segment   Segment
		held      bool
		tail      bool
		transport bool
		audio     bool
		shift     float64
	}{
		{
			name:    "direct start zero",
			clock:   Clock{Phase: 0, End: 900000, VideoEnd: ptr(900000.0), Slack: 16},
			segment: Segment{FrameRate: 24, Duration: 10, Index: 0, Video: 0, Audio: ptr(1), Level: Level{Width: 640, VideoHeight: 360, Height: 360, Bitrate: 800000}, VAAPI: "/dev/dri/renderD128"},
			audio:   true,
			shift:   0,
		},
		{
			name:    "direct start eight positive phase",
			clock:   Clock{Phase: 6787, End: 1080000, VideoEnd: ptr(1080000.0), Slack: 180},
			segment: Segment{FrameRate: 24, Duration: 12.033, Index: 1, Video: 0, Audio: ptr(1), Level: Level{Width: 640, VideoHeight: 360, Height: 360, Bitrate: 800000}, VAAPI: "/dev/dri/renderD128"},
			audio:   true,
			shift:   713213,
		},
		{
			name:    "direct start zero positive phase",
			clock:   Clock{Phase: 6787, End: 1080000, VideoEnd: ptr(1080000.0), Slack: 180},
			segment: Segment{FrameRate: 24, Duration: 12.033, Index: 0, Video: 0, Audio: ptr(1), Level: Level{Width: 640, VideoHeight: 360, Height: 360, Bitrate: 800000}, VAAPI: "/dev/dri/renderD128"},
			audio:   true,
			shift:   -6787,
		},
		{
			name:    "direct without audio",
			clock:   Clock{Phase: 0, End: 900000, VideoEnd: ptr(900000.0), Slack: 16},
			segment: Segment{FrameRate: 25, Duration: 10, Index: 1, Video: 0, Audio: nil, Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}, VAAPI: "/dev/dri/renderD128"},
			audio:   false,
			shift:   720000,
		},
		{
			name:    "normal tail",
			clock:   Clock{Phase: 6787, End: 1080000, VideoEnd: ptr(720000.0), Slack: 180, LastFrame: ptr(716220.0)},
			segment: Segment{FrameRate: 24, Duration: 12.033, Index: 0, Video: 0, Audio: ptr(1), Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}, VAAPI: "/dev/dri/renderD128"},
			tail:    true,
			audio:   true,
			shift:   -6787,
		},
		{
			name:    "held tail",
			clock:   Clock{Phase: 6787, End: 1080000, VideoEnd: ptr(720000.0), Slack: 180, LastFrame: ptr(716220.0)},
			segment: Segment{FrameRate: 24, Duration: 12.033, Index: 1, Video: 0, Audio: ptr(1), Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}, VAAPI: "/dev/dri/renderD128"},
			tail:    true,
			held:    true,
			audio:   true,
			shift:   713213,
		},
		{
			name:      "transport normal",
			clock:     Clock{Phase: 0, End: 3712470, VideoEnd: ptr(3712470.0), Slack: 2},
			segment:   Segment{Transport: true, FormatStart: 1.483, FrameRate: 24, Duration: 41.25, Index: 5, Video: 0, Audio: ptr(1), Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}, VAAPI: "/dev/dri/renderD128"},
			transport: true,
			audio:     true,
			shift:     3600000,
		},
		{
			name:      "transport held",
			clock:     Clock{Phase: 0, End: 1080000, VideoEnd: ptr(719910.0), Slack: 180, LastFrame: ptr(716220.0)},
			segment:   Segment{Transport: true, FormatStart: 1.4, FrameRate: 24, Duration: 12, Index: 1, Video: 0, Audio: ptr(1), Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}, VAAPI: "/dev/dri/renderD128"},
			transport: true,
			held:      true,
			audio:     true,
			shift:     720000,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			segment := c.segment
			clock := c.clock
			segment.Clock = &clock
			work, err := SegmentArgs(segment)
			if err != nil {
				t.Fatal(err)
			}
			if work.Tail != c.tail || work.Transport != c.transport || (work.HeldPicture != nil) != c.held {
				t.Fatalf("work flags %+v", work)
			}
			if (slices.Contains(work.Args, "-af")) != c.audio {
				t.Fatalf("audio filter presence %q", work.Args)
			}
			if shift := Round(work.Start*ClockRate) - clock.Phase; shift != c.shift {
				t.Fatalf("shift %s, want %s", num(shift), num(c.shift))
			}
			assertVAAPIClockArgs(t, c.name, work, clock)
		})
	}
}

func TestSoftwareClockArgsRemainUnchanged(t *testing.T) {
	fixture := loadVAAPIFixture(t)
	softwareCases := 0
	for _, c := range fixture.Cases {
		if c.Segment.VAAPI != "" {
			continue
		}
		softwareCases++
		work, err := SegmentArgs(Segment{
			Clock:       c.Segment.Clock,
			Transport:   c.Segment.Transport,
			FormatStart: c.Segment.FormatStart,
			FrameRate:   c.Segment.FrameRate,
			Duration:    c.Segment.Duration,
			Index:       c.Segment.Index,
			Video:       c.Segment.Video,
			Audio:       c.Segment.Audio,
			Level:       c.Segment.Level,
			HDR:         c.Segment.HDR,
			VAAPI:       c.Segment.VAAPI,
		})
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		assertSoftwareClockArgs(t, c.Name, work, *c.Segment.Clock)
	}
	if softwareCases < 2 {
		t.Fatalf("only %d software cases", softwareCases)
	}
}

func TestSegmentArgsMatchTypeScriptVAAPIFixture(t *testing.T) {
	fixture := loadVAAPIFixture(t)
	for _, c := range fixture.Cases {
		if c.Segment.Path != SourceInput {
			t.Fatalf("%s: fixture path %q", c.Name, c.Segment.Path)
		}
		work, err := SegmentArgs(Segment{
			Clock:       c.Segment.Clock,
			Transport:   c.Segment.Transport,
			FormatStart: c.Segment.FormatStart,
			FrameRate:   c.Segment.FrameRate,
			Duration:    c.Segment.Duration,
			Index:       c.Segment.Index,
			Video:       c.Segment.Video,
			Audio:       c.Segment.Audio,
			Level:       c.Segment.Level,
			HDR:         c.Segment.HDR,
			VAAPI:       c.Segment.VAAPI,
		})
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if !slices.Equal(work.Args, c.Args) {
			t.Fatalf("%s: Go args differ from TypeScript fixture:\n got %q\nwant %q", c.Name, work.Args, c.Args)
		}
	}
}
