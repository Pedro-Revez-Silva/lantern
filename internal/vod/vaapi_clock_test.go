package vod

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/mediaproc"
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
	sampleOffset := Round(shift * AudioRate / ClockRate)
	expected := ",asetpts=N"
	if sampleOffset != 0 {
		expected = ",asetpts=N+(" + num(sampleOffset) + ")"
	}
	if !strings.HasSuffix(chain, expected) {
		t.Fatalf("%s: audio chain %q lacks suffix %q", name, chain, expected)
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
		if chain := flagValue(t, work.Args, "-af"); strings.Contains(chain, ",asetpts=N") {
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

func libx264VAAPIArgs(t *testing.T, args []string) []string {
	t.Helper()
	out := slices.Clone(args)
	if len(out) >= 4 && out[0] == "-init_hw_device" && out[2] == "-filter_hw_device" {
		out = out[4:]
	}
	vf := slices.Index(out, "-vf")
	if vf < 0 || vf+1 >= len(out) {
		t.Fatalf("missing video filters: %q", args)
	}
	out[vf+1] = strings.Replace(out[vf+1], "format=nv12,hwupload", "format=yuv420p", 1)
	video := slices.Index(out, "-c:v")
	audio := slices.Index(out, "-c:a")
	if video < 0 || audio < 0 || audio < video {
		t.Fatalf("missing encoder arguments: %q", args)
	}
	result := append([]string{}, out[:video]...)
	result = append(result, "-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-bf", "0")
	result = append(result, out[audio:]...)
	return result
}

func probeMediaClock(t *testing.T, runner *mediaproc.Runner, path string, verifyTail bool) (Clock, float64, int) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	input := []*os.File{file}
	metadata, err := ParseJSON([]byte(runThrough(t, runner, mediaproc.FFprobe, MetadataArgs(), input)))
	if err != nil {
		t.Fatal(err)
	}
	streams, ok := arrayOf(metadata, "streams")
	if !ok || len(streams) == 0 {
		t.Fatalf("no streams in %s", path)
	}
	clock, err := VideoClock(metadata, streams[0], verifyTail, func(args []string, strict bool) ([]byte, error) {
		var check func([]byte) error
		if strict {
			check = RejectFinalPictureDiagnostics
		}
		out, err := runMedia(t, runner, mediaproc.FFprobe, args, input, check)
		return []byte(out), err
	})
	if err != nil {
		t.Fatal(err)
	}
	origin, _ := ClockSeconds(optional(optional(metadata, "format"), "start_time"))
	audio := -1
	for _, stream := range streams {
		if optional(stream, "codec_type") != "audio" {
			continue
		}
		index, ok := optional(stream, "index").(float64)
		if !ok {
			t.Fatalf("audio stream has no index in %s", path)
		}
		audio = int(index)
		break
	}
	if audio < 0 {
		t.Fatalf("no audio stream in %s", path)
	}
	return clock, origin, audio
}

func renderSegment(t *testing.T, runner *mediaproc.Runner, path string, args []string, held *float64) []byte {
	t.Helper()
	inputs := 0
	for _, token := range args {
		if token == "-i" {
			inputs++
		}
	}
	files := make([]*os.File, 0, inputs)
	for range inputs {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		files = append(files, file)
	}
	out, err := runMedia(t, runner, mediaproc.FFmpeg, RenderArgs(args, held), files, nil)
	if err != nil {
		t.Fatal(err)
	}
	return []byte(out)
}

func firstPacketTicks(t *testing.T, runner *mediaproc.Runner, data []byte, selector string) int64 {
	t.Helper()
	path := filepath.Join(t.TempDir(), "segment.ts")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	args := []string{"-v", "error", "-protocol_whitelist", "file,pipe", "-f", "mpegts", "-select_streams", selector,
		"-show_packets", "-show_entries", "packet=pts", "-of", "json"}
	output := runThrough(t, runner, mediaproc.FFprobe, args, []*os.File{file})
	parsed, err := ParseJSON([]byte(output))
	if err != nil {
		t.Fatal(err)
	}
	packets, ok := arrayOf(parsed, "packets")
	if !ok || len(packets) == 0 {
		t.Fatalf("no packets for %s: %s", selector, output)
	}
	pts, ok := optional(packets[0], "pts").(float64)
	if !ok {
		t.Fatalf("no pts for %s: %s", selector, output)
	}
	return int64(pts)
}

func assertSilentAudioTimeline(t *testing.T, runner *mediaproc.Runner, path string, segment Segment, verifyTail bool) {
	t.Helper()
	clock, origin, audio := probeMediaClock(t, runner, path, verifyTail)
	segment.Clock = &clock
	segment.FormatStart = origin
	segment.Audio = &audio
	segment.Video = 0
	segment.FrameRate = 24
	segment.Duration = (clock.End - clock.Phase) / ClockRate
	segment.Index = 2
	segment.Level = Level{Width: 64, VideoHeight: 64, Height: 64, Bitrate: 350000}
	segment.VAAPI = "/dev/dri/renderD128"
	vaapiWork, err := SegmentArgs(segment)
	if err != nil {
		t.Fatal(err)
	}
	softwareSegment := segment
	softwareSegment.VAAPI = ""
	softwareWork, err := SegmentArgs(softwareSegment)
	if err != nil {
		t.Fatal(err)
	}
	if verifyTail && vaapiWork.HeldPicture == nil {
		t.Fatal("held tail did not verify the final picture")
	}
	vaapiOutput := renderSegment(t, runner, path, libx264VAAPIArgs(t, vaapiWork.Args), vaapiWork.HeldPicture)
	softwareOutput := renderSegment(t, runner, path, softwareWork.Args, softwareWork.HeldPicture)
	vaapiAudio := firstPacketTicks(t, runner, vaapiOutput, "a:0")
	softwareAudio := firstPacketTicks(t, runner, softwareOutput, "a:0")
	if math.Abs(float64(vaapiAudio-softwareAudio)) > 2 {
		t.Fatalf("VAAPI audio PTS %d differs from software %d", vaapiAudio, softwareAudio)
	}
	expected := int64(Round((vaapiWork.Start+1.4)*ClockRate)) - 1920
	if math.Abs(float64(vaapiAudio-expected)) > 2 {
		t.Fatalf("VAAPI audio PTS %d is not the expected %d (start %g)", vaapiAudio, expected, vaapiWork.Start)
	}
	if math.Abs(float64(vaapiAudio-124080)) <= 90000 {
		t.Fatalf("VAAPI audio PTS %d collapsed near zero", vaapiAudio)
	}
}

func TestVAAPIClockSilentAudioUsesSampleTimestamps(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	for _, c := range []struct {
		name      string
		extension string
		transport bool
	}{
		{"MKV", "mkv", false},
		{"MP4", "mp4", false},
		{"MPEG-TS", "ts", true},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := fixture(t, "source."+c.extension,
				"-f", "lavfi", "-i", "testsrc2=s=64x64:r=24:d=24",
				"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
				"-map", "0:v:0", "-map", "1:a:0",
				"-c:v", "libx264", "-preset", "ultrafast", "-threads:v", "1", "-pix_fmt", "yuv420p", "-g", "48", "-bf", "0",
				"-c:a", "aac", "-b:a", "128k")
			assertSilentAudioTimeline(t, runner, path, Segment{Transport: c.transport}, false)
		})
	}
	t.Run("held tail", func(t *testing.T) {
		path := fixture(t, "held.mkv",
			"-f", "lavfi", "-i", "testsrc2=s=64x64:r=24:d=8",
			"-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3",
			"-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=20",
			"-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
			"-c:v", "libx264", "-preset", "ultrafast", "-threads:v", "1", "-pix_fmt", "yuv420p", "-g", "24", "-bf", "0",
			"-c:a", "aac", "-b:a", "128k")
		assertSilentAudioTimeline(t, runner, path, Segment{}, true)
	})
}
