package vod

import (
	"os"
	"slices"
	"strings"
	"testing"

	"lantern/internal/mediaproc"
)

const recordedPrefix = "-hide_banner -loglevel error -nostdin "

func ptr[T any](v T) *T { return &v }

func TestSegmentArgsReproduceNodesRecordedSegments(t *testing.T) {
	cases := []struct {
		name    string
		segment Segment
		want    string
	}{
		{"whole clock with audio", Segment{Clock: &Clock{Phase: 0, End: 900000, VideoEnd: ptr(900000.0), Slack: 16}, FrameRate: 24, Duration: 10, Index: 0, Video: 0, Audio: ptr(1), Level: Level{Width: 640, VideoHeight: 360, Height: 360, Bitrate: 800000}},
			"-ss 0 -noaccurate_seek -protocol_whitelist file,pipe -i /proc/self/fd/3 -t 8 -map 0:0 -map 0:1 -sn -dn -vf settb=1/90000,setpts=PTS+(0),fps=fps=24:round=near:eof_action=pass,settb=1/90000,setpts=PTS+(0),trim=start_pts=0:end_pts=720000,scale=640:360,setsar=1,format=yuv420p -enc_time_base:v 1:90000 -fps_mode passthrough -c:v libx264 -x264-params fps=24 -preset veryfast -profile:v high -level:v 3.1 -threads 2 -b:v 800000 -maxrate 920000 -bufsize 1600000 -g 48 -keyint_min 48 -sc_threshold 0 -flags +cgop -c:a aac -b:a 128k -ar 48000 -ac 2 -af atrim=start=0:end=8,aresample=48000:async=1:first_pts=0,atrim=end_sample=384000,apad=whole_len=384000 -avoid_negative_ts disabled -output_ts_offset 1.4 -muxdelay 0 -muxpreload 0 -mpegts_copyts 1 -f mpegts pipe:1"},
		{"video only", Segment{Clock: &Clock{Phase: 0, End: 180000, VideoEnd: ptr(180000.0), Slack: 16}, FrameRate: 25, Duration: 2, Index: 0, Video: 0, Level: Level{Width: 320, VideoHeight: 180, Height: 180, Bitrate: 350000}},
			"-ss 0 -noaccurate_seek -protocol_whitelist file,pipe -i /proc/self/fd/3 -t 2 -map 0:0 -an -sn -dn -vf settb=1/90000,setpts=PTS+(0),fps=fps=25:round=near:eof_action=pass,settb=1/90000,setpts=PTS+(0),trim=start_pts=0:end_pts=180000,scale=320:180,setsar=1,format=yuv420p -enc_time_base:v 1:90000 -fps_mode passthrough -c:v libx264 -x264-params fps=25 -preset veryfast -profile:v high -level:v 3.1 -threads 2 -b:v 350000 -maxrate 402500 -bufsize 700000 -g 50 -keyint_min 50 -sc_threshold 0 -flags +cgop -c:a aac -b:a 128k -ar 48000 -ac 2 -avoid_negative_ts disabled -output_ts_offset 1.4 -muxdelay 0 -muxpreload 0 -mpegts_copyts 1 -f mpegts pipe:1"},
		{"held final picture", Segment{Clock: &Clock{Phase: 0, End: 1080000, VideoEnd: ptr(719910.0), Slack: 180, LastFrame: ptr(716220.0)}, FrameRate: 24, Duration: 12, Index: 1, Video: 0, Audio: ptr(2), Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}},
			"-err_detect:v explode -copyts -ss 5.958 -t 3 -protocol_whitelist file,pipe -i /proc/self/fd/3 -ss 8 -protocol_whitelist file,pipe -i /proc/self/fd/3 -t 4 -map 0:0 -map 1:2 -sn -dn -vf settb=1/90000,setpts=PTS-(0),trim=start_pts=716220:end_pts=716221,showinfo@lantern_held=checksum=0,setpts=PTS-STARTPTS,fps=fps=24:round=near:eof_action=pass,settb=1/90000,tpad=stop_mode=clone:stop_duration=4.041666666666667,setpts=PTS+(0),settb=1/90000,setpts=PTS+(720000),fps=fps=24:round=near:eof_action=pass,settb=1/90000,setpts=PTS+(-720000),trim=start_pts=0:end_pts=360000,scale=320:240,setsar=1,format=yuv420p -enc_time_base:v 1:90000 -fps_mode passthrough -c:v libx264 -x264-params fps=24 -preset veryfast -profile:v high -level:v 3.1 -threads 2 -b:v 350000 -maxrate 402500 -bufsize 700000 -g 48 -keyint_min 48 -sc_threshold 0 -flags +cgop -c:a aac -b:a 128k -ar 48000 -ac 2 -af atrim=start=8:end=12,asetpts=PTS-8/TB,aresample=48000:async=1:first_pts=0,atrim=end_sample=192000,apad=whole_len=192000 -avoid_negative_ts disabled -output_ts_offset 9.4 -muxdelay 0 -muxpreload 0 -mpegts_copyts 1 -f mpegts pipe:1"},
		{"transport stream", Segment{Clock: &Clock{Phase: 0, End: 3712470, VideoEnd: ptr(3712470.0), Slack: 2}, Transport: true, FormatStart: 1.483, FrameRate: 24, Duration: 41.25, Index: 5, Video: 0, Level: Level{Width: 320, VideoHeight: 240, Height: 240, Bitrate: 350000}},
			"-copyts -ss 10 -noaccurate_seek -t 32.24966666666667 -protocol_whitelist file,pipe -i /proc/self/fd/3 -t 1.25 -map 0:0 -an -sn -dn -vf settb=1/90000,setpts=PTS+(-133470),fps=fps=24:round=near:eof_action=pass,settb=1/90000,setpts=PTS+(-3600000),trim=start_pts=0:end_pts=112500,scale=320:240,setsar=1,format=yuv420p -enc_time_base:v 1:90000 -fps_mode passthrough -c:v libx264 -x264-params fps=24 -preset veryfast -profile:v high -level:v 3.1 -threads 2 -b:v 350000 -maxrate 402500 -bufsize 700000 -g 48 -keyint_min 48 -sc_threshold 0 -flags +cgop -c:a aac -b:a 128k -ar 48000 -ac 2 -avoid_negative_ts disabled -output_ts_offset 41.4 -muxdelay 0 -muxpreload 0 -mpegts_copyts 1 -f mpegts pipe:1"},
	}
	for _, c := range cases {
		work, err := SegmentArgs(c.segment)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		prefix := recordedPrefix
		if strings.HasPrefix(c.want, "-err_detect:v ") {
			prefix = "-hide_banner -loglevel repeat+level+info -nostdin -nostats "
		}
		node := strings.Fields("ffmpeg -format_whitelist " + mediaproc.LocalMediaFormats + " " + prefix + c.want)
		if got := RenderArgs(work.Args); !slices.Equal(got, node[3:]) {
			t.Errorf("%s: builder tokens differ from Node's:\n got %q\nwant %q", c.name, got, node[3:])
		}
		args, err := FFmpegArgs(RenderArgs(work.Args))
		if err != nil {
			t.Fatal(err)
		}
		source, _ := os.Open(os.DevNull)
		defer source.Close()
		runner := mediaproc.New(mediaproc.Config{})
		defer runner.Close()
		argv, err := runner.Preview(mediaproc.Job{Program: mediaproc.FFmpeg, Args: args, Inputs: []mediaproc.Input{mediaproc.Source(source)}})
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(Normalised(argv), Normalised(node)) {
			t.Errorf("%s: the runner's argv differs from Node's beyond the whitelists:\n got %q\nwant %q", c.name, Normalised(argv), Normalised(node))
		}
		inputs := 0
		for i, token := range argv {
			if token != "-i" {
				continue
			}
			if i < 4 || argv[i-2] != "-protocol_whitelist" || argv[i-1] != mediaproc.FilePipe ||
				(inputs == 0 && (argv[1] != "-format_whitelist" || argv[2] != mediaproc.LocalMediaFormats)) ||
				(inputs > 0 && (argv[i-4] != "-format_whitelist" || argv[i-3] != mediaproc.LocalMediaFormats)) {
				t.Errorf("%s: input %d is missing its whitelist: %q", c.name, i, argv)
			}
			inputs++
		}
	}
}

func TestBuildersAcceptWhatNodeCanProduce(t *testing.T) {
	end := 172800.0 * ClockRate
	clock := Clock{Phase: 0, End: end, VideoEnd: ptr(end), Slack: 0}
	plan, err := WholePlan(clock, 24000.0/1001)
	if err != nil {
		t.Fatal(err)
	}
	if plan.Duration <= 172800 {
		t.Fatalf("the fixture does not extend past the source bound: %v", plan.Duration)
	}
	if _, err := SegmentArgs(Segment{Clock: &clock, FrameRate: 24000.0 / 1001, Duration: plan.Duration, Index: plan.Count - 1, Video: 0, Level: Level{Width: 320, VideoHeight: 180, Height: 180, Bitrate: 350000}}); err != nil {
		t.Fatalf("Node renders the last segment of a plan extended by its frame grid: %v", err)
	}
	if _, err := SegmentArgs(Segment{Clock: &clock, FormatStart: 200000, FrameRate: 25, Duration: 10, Index: 0, Video: 0, Level: Level{Width: 320, VideoHeight: 180, Height: 180, Bitrate: 350000}}); err != nil {
		t.Fatalf("Node does not bound the container start: %v", err)
	}
	args, err := RemuxSeekArgs(0.05 - 0.1)
	if err != nil || args[5] != "-0.05%+2" {
		t.Fatalf("a short source's clamped seek: %q %v", args, err)
	}
}
