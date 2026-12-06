package vod

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"sync"
	"testing"
)

var builderFlags = map[string]bool{}

func init() {
	for _, flag := range strings.Fields("-hide_banner -loglevel -nostdin -nostats -format_whitelist -copyts -ss -noaccurate_seek -t -protocol_whitelist -i -map -an -sn -dn -vf -enc_time_base:v -fps_mode -r -c:v -x264-params -preset -profile:v -level:v -threads -b:v -maxrate -bufsize -g -keyint_min -sc_threshold -flags -c:a -b:a -ar -ac -af -avoid_negative_ts -output_ts_offset -muxdelay -muxpreload -mpegts_copyts -f -init_hw_device -filter_hw_device -rc_mode -bf -v -read_intervals -select_streams -show_packets -show_entries -of -show_frames -vn -c:s -movflags") {
		builderFlags[flag] = true
	}
}

var flagless = map[string]bool{"-copyts": true, "-noaccurate_seek": true, "-an": true, "-sn": true, "-dn": true, "-hide_banner": true, "-nostdin": true, "-nostats": true, "-show_packets": true, "-show_frames": true, "-vn": true}

func skeleton(t *testing.T, args []string) string {
	t.Helper()
	var shape []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "pipe:1" && i == len(args)-1 {
			shape = append(shape, arg)
			continue
		}
		if !strings.HasPrefix(arg, "-") || !builderFlags[arg] {
			t.Fatalf("argument %d %q is not a flag the builder writes from a constant: %q", i, arg, args)
		}
		shape = append(shape, arg)
		if flagless[arg] {
			continue
		}
		if i+1 >= len(args) {
			t.Fatalf("flag %q has no value: %q", arg, args)
		}
		i++
		if strings.HasPrefix(args[i], "-") && !(arg == "-read_intervals" && negativeInterval.MatchString(args[i])) {
			t.Fatalf("the value of %q starts with a dash: %q in %q", arg, args[i], args)
		}
	}
	return strings.Join(shape, " ")
}

var negativeInterval = regexp.MustCompile(`^-(0\.0[0-9]*|[1-9](\.[0-9]+)?e-[0-9]+)%\+2$`)

var shapes sync.Map

func sameShape(t *testing.T, family string, args []string) {
	t.Helper()
	shape := skeleton(t, args)
	if previous, loaded := shapes.LoadOrStore(family, shape); loaded && previous != shape {
		t.Fatalf("family %s changed shape:\n%s\n%s", family, previous, shape)
	}
}

func FuzzSegmentArgs(f *testing.F) {
	f.Add(24.0, 10.0, 0, 0, 1, true, 640, 360, 800000, false, false, 0.0, 0.0, 900000.0, 900000.0, 16.0, false, 0.0)
	f.Add(24.0, 12.0, 1, 0, 2, true, 320, 240, 350000, false, false, 0.0, 0.0, 1080000.0, 719910.0, 180.0, true, 716220.0)
	f.Add(24.0, 41.25, 5, 0, -1, true, 320, 240, 350000, true, false, 1.483, 0.0, 3712470.0, 3712470.0, 2.0, false, 0.0)
	f.Add(24000.0/1001, 10.0, 1, 0, 1, true, 320, 240, 350000, true, false, 1.4, 0.0, 902400.0, 7509.0, 2.0, true, 7508.0)
	f.Add(30.0, 100.0, 3, 1, 0, false, 1920, 1080, 6000000, false, true, 0.0, 0.0, 0.0, 0.0, 0.0, false, 0.0)
	f.Fuzz(func(t *testing.T, fps, duration float64, index, video, audio int, whole bool, width, height, bitrate int, transport, hdr bool, formatStart, phase, end, videoEnd, slack float64, last bool, lastFrame float64) {
		segment := Segment{FrameRate: fps, Duration: duration, Index: index, Video: video, Level: Level{Width: width, VideoHeight: height, Height: height, Bitrate: bitrate}, Transport: transport, HDR: hdr, FormatStart: formatStart}
		if audio >= 0 {
			segment.Audio = &audio
		}
		if whole {
			clock := Clock{Phase: math.Round(phase), End: math.Round(end), VideoEnd: ptr(math.Round(videoEnd)), Slack: slack}
			if last {
				clock.LastFrame = ptr(math.Round(lastFrame))
			}
			segment.Clock = &clock
		}
		for _, device := range []string{"", "/dev/dri/renderD128"} {
			segment.VAAPI = device
			work, err := SegmentArgs(segment)
			if err != nil {
				continue
			}
			family := fmt.Sprintf("segment whole=%v transport=%v tail=%v held=%v audio=%v vaapi=%v seeks=%v reads=%v separate=%v later=%v", whole, work.Transport, work.Tail, work.HeldPicture != nil, audio >= 0, device != "", work.Seeks, work.ReadsAhead, work.SeparateAudio, work.Start > 0)
			sameShape(t, family, RenderArgs(work.Args, work.HeldPicture))
			for i, arg := range work.Args {
				if arg == "-i" && work.Args[i+1] != SourceInput {
					t.Fatalf("an input other than the source descriptor: %q", work.Args[i+1])
				}
			}
		}
	})
}

func FuzzRemuxArgs(f *testing.F) {
	f.Add(12.5, 0, 1)
	f.Add(0.0, 3, -1)
	f.Add(-0.05, 0, 1)
	f.Add(-1e-7, 0, 1)
	f.Fuzz(func(t *testing.T, start float64, video, audio int) {
		var picked *int
		if audio >= 0 {
			picked = &audio
		}
		if seek, err := RemuxSeekArgs(start); err == nil {
			sameShape(t, "remux seek", seek)
		}
		args, err := RemuxArgs(start, video, picked)
		if err != nil {
			return
		}
		sameShape(t, fmt.Sprintf("remux audio=%v", picked != nil), args)
		if !whitelistBeforeInput(args) {
			t.Fatalf("remux names an input before the whitelist: %q", args)
		}
	})
}

func whitelistBeforeInput(args []string) bool {
	for i, arg := range args {
		if arg == "-format_whitelist" {
			return true
		}
		if arg == "-i" {
			_ = i
			return false
		}
	}
	return false
}

func FuzzSubtitleArgs(f *testing.F) {
	f.Add(3)
	f.Fuzz(func(t *testing.T, stream int) {
		args, err := SubtitleArgs(stream)
		if err != nil {
			return
		}
		sameShape(t, "subtitle", RenderArgs(args, nil))
	})
}
