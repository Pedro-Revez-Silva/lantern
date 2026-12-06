package vod

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"lantern/internal/mediaproc"
)

func TestTransportHeldCutIncludesItsRoundedBoundaryPicture(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	checkTransportTailPictures(t, runner, 2, "6787", false)
}

func TestTransportLateCutHoldsTheObservedFinalPicture(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	checkTransportTailPictures(t, runner, 0.125125, "0", true)
}

func checkTransportTailPictures(t *testing.T, runner *mediaproc.Runner, seconds float64, videoOffset string, checkWrongPicture bool) {
	t.Helper()
	const rate, fps = "24000/1001", 24000.0 / 1001
	pattern := fmt.Sprintf("nullsrc=s=64x64:r=%s:d=%g,geq=lum='40+mod(N,160)':cb=128:cr=128", rate, seconds)
	path := fixture(t, "source.ts", "-copyts", "-f", "lavfi", "-i", pattern,
		"-f", "lavfi", "-itsoffset", "0.021333333", "-i", "aevalsrc=0.25*sin(2*PI*(440*t+35*t*t)):s=48000:d=10", "-c:v", "libx264", "-threads:v", "1",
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
	if checkWrongPicture && (len(sourceFrames) != 3 || clock.videoEnd() != 7509 || clock.LastFrame == nil || *clock.LastFrame != 7508) {
		t.Fatalf("want three source pictures and a recorded final picture at 7508 of 7509 ticks: %v, %+v", sourceFrames, clock)
	}
	for index := range plan.Count {
		t.Run(fmt.Sprint(index), func(t *testing.T) {
			work, err := SegmentArgs(Segment{Clock: &clock, Transport: true, FormatStart: origin, FrameRate: fps,
				Duration: plan.Duration, Index: index, Video: 0, Audio: ptr(1),
				Level: Level{Width: 64, VideoHeight: 64, Height: 64, Bitrate: 350000}})
			if err != nil {
				t.Fatal(err)
			}
			inputs := []*os.File{source, source}
			segment, err := runMedia(t, runner, mediaproc.FFmpeg, RenderArgs(work.Args, work.HeldPicture), inputs, HeldPictureCheck(work.HeldPicture, 0))
			if err != nil {
				t.Fatal(err)
			}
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
			if checkWrongPicture && index == 1 {
				if work.HeldPicture == nil {
					t.Fatal("the late cut lacks a source-picture verification stamp")
				}
				wrong := slices.Clone(work.Args)
				for i, token := range wrong {
					wrong[i] = strings.ReplaceAll(token, "trim=start_pts=7508:end_pts=7509", "trim=start_pts=3754:end_pts=3755")
				}
				var diagnostics []byte
				wrongSegment, err := runMedia(t, runner, mediaproc.FFmpeg, RenderArgs(wrong, work.HeldPicture), inputs, func(data []byte) error {
					diagnostics = slices.Clone(data)
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
				wrongPath := filepath.Join(t.TempDir(), "penultimate.ts")
				if err := os.WriteFile(wrongPath, []byte(wrongSegment), 0o600); err != nil {
					t.Fatal(err)
				}
				wrongFile, err := os.Open(wrongPath)
				if err != nil {
					t.Fatal(err)
				}
				defer wrongFile.Close()
				wrongFrames := runThrough(t, runner, mediaproc.FFprobe, TransportVerifyArgs(), []*os.File{wrongFile})
				wrongLuma := decodedPictureLuma(t, wrongPath)
				if err := CheckTransportFrames([]byte(wrongFrames), clock, fps, work.Start, work.Length); err != nil || len(wrongLuma) != len(want) || wrongLuma[0] != 41 {
					t.Fatalf("the deliberately wrong hold must still satisfy the output clock: %v, %v", wrongLuma, err)
				}
				if err := HeldPictureCheck(work.HeldPicture, 0)(diagnostics); !errors.Is(err, errTransportClock) {
					t.Fatalf("penultimate picture passed verification: %v", err)
				}
				parts, err := NewPartsClock([]PartClockInput{
					{FileID: "transport", Clock: clock, FPSNum: 24000, FPSDen: 1001},
					{FileID: "following", Clock: Clock{End: 180000}, FPSNum: 24, FPSDen: 1},
				})
				if err != nil {
					t.Fatal(err)
				}
				part, err := PartSegmentArgs(PartSegment{Plan: parts, Index: index, Origin: origin, Audio: ptr(1), Transport: true,
					Level: Level{Width: 64, Height: 64, VideoHeight: 64, Bitrate: 350000}, LadderFPS: fps})
				if err != nil || part.HeldPicture == nil || *part.HeldPicture != 7508 {
					t.Fatalf("joined cut lacks the verified picture: %+v, %v", part, err)
				}
				partSegment, err := runMedia(t, runner, mediaproc.FFmpeg, RenderArgs(part.Args, part.HeldPicture), inputs, HeldPictureCheck(part.HeldPicture, 0))
				if err != nil {
					t.Fatal(err)
				}
				partPath := filepath.Join(t.TempDir(), "joined.ts")
				if err := os.WriteFile(partPath, []byte(partSegment), 0o600); err != nil {
					t.Fatal(err)
				}
				if got := decodedPictureLuma(t, partPath); !slices.Equal(got, want) {
					t.Fatalf("joined cut holds %v, want %v", got, want)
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
