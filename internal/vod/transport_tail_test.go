package vod

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"lantern/internal/mediaproc"
)

func TestTransportHeldCutIncludesItsRoundedBoundaryPicture(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	checkTransportTailPictures(t, runner, "24000/1001", 24000.0/1001, 2, "6787", "0.021333333", 10)
}

func checkTransportTailPictures(t *testing.T, runner *mediaproc.Runner, rate string, fps, seconds float64, videoOffset, audioOffset string, audioSeconds float64) {
	t.Helper()
	pattern := fmt.Sprintf("nullsrc=s=64x64:r=%s:d=%g,geq=lum='40+mod(N,160)':cb=128:cr=128", rate, seconds)
	audio := fmt.Sprintf("aevalsrc=0.25*sin(2*PI*(440*t+35*t*t)):s=48000:d=%g", audioSeconds)
	path := fixture(t, "source.ts", "-copyts", "-f", "lavfi", "-i", pattern,
		"-f", "lavfi", "-itsoffset", audioOffset, "-i", audio, "-c:v", "libx264", "-threads:v", "1",
		"-preset", "ultrafast", "-qp", "0", "-g", "28", "-bf", "0", "-enc_time_base:v", "1:90000",
		"-vf", "settb=1/90000,setpts=PTS+"+videoOffset,
		"-fps_mode", "passthrough", "-x264-params", "fps="+rate, "-c:a", "aac",
		"-avoid_negative_ts", "disabled", "-output_ts_offset", "1.4", "-mpegts_copyts", "1", "-f", "mpegts")
	source, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	meta, err := ParseJSON([]byte(runThrough(t, runner, mediaproc.FFprobe, MetadataArgs(), []*os.File{source})))
	if err != nil {
		t.Fatal(err)
	}
	streams, _ := arrayOf(meta, "streams")
	clock, err := VideoClock(meta, streams[0], false, func(args []string, _ bool) ([]byte, error) {
		return []byte(runThrough(t, runner, mediaproc.FFprobe, args, []*os.File{source})), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	origin, _ := ClockSeconds(optional(optional(meta, "format"), "start_time"))
	plan, err := WholePlan(clock, fps)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("phase %g video end %g media end %g, origin %.6f, plan %d cuts", clock.Phase, clock.videoEnd(), clock.End, origin, plan.Count)
	sourceFrames := decodedPictureLuma(t, path)
	for index := range plan.Count {
		t.Run(fmt.Sprint(index), func(t *testing.T) {
			work, err := SegmentArgs(Segment{Clock: &clock, Transport: true, FormatStart: origin, FrameRate: fps,
				Duration: plan.Duration, Index: index, Video: 0, Audio: ptr(1),
				Level: Level{Width: 64, VideoHeight: 64, Height: 64, Bitrate: 350000}})
			if err != nil {
				t.Fatal(err)
			}
			segment := runThrough(t, runner, mediaproc.FFmpeg, RenderArgs(work.Args), []*os.File{source, source})
			output := filepath.Join(t.TempDir(), "rendered.ts")
			if err := os.WriteFile(output, []byte(segment), 0o600); err != nil {
				t.Fatal(err)
			}
			out, err := os.Open(output)
			if err != nil {
				t.Fatal(err)
			}
			defer out.Close()
			frames := runThrough(t, runner, mediaproc.FFprobe, TransportVerifyArgs(), []*os.File{out})
			got := decodedPictureLuma(t, output)
			var want []byte
			for i := 0; ; i++ {
				at := clock.Phase + Round(float64(i)*ClockRate/fps)
				if at >= Round((work.Start+work.Length)*ClockRate) {
					break
				}
				if at >= Round(work.Start*ClockRate) {
					want = append(want, sourceFrames[min(i, len(sourceFrames)-1)])
				}
			}
			if err := CheckTransportFrames([]byte(frames), clock, fps, work.Start, work.Length); err != nil {
				t.Errorf("phase %g at %g, expected %d pictures but decoded %d: %v; %s", clock.Phase, work.Start, len(want), len(got), err, work.Args)
			}
			if len(got) != len(want) {
				t.Fatalf("got %d pictures, want %d", len(got), len(want))
			}
			for i := range want {
				if got[i] != want[i] {
					t.Fatalf("picture %d luma %d, want %d (%d frames)", i, got[i], want[i], len(got))
				}
			}
		})
	}
}

func decodedPictureLuma(t *testing.T, path string) []byte {
	t.Helper()
	raw, err := exec.Command("ffmpeg", "-v", "error", "-threads", "1", "-i", path, "-map", "0:v:0", "-pix_fmt", "yuv420p",
		"-fps_mode", "passthrough", "-threads:v", "1", "-f", "rawvideo", "-").Output()
	if err != nil || len(raw)%6144 != 0 || len(raw) == 0 {
		t.Fatalf("decoded %d bytes: %v", len(raw), err)
	}
	var luma []byte
	for n := 0; n < len(raw); n += 6144 {
		luma = append(luma, raw[n+2048])
	}
	return luma
}
