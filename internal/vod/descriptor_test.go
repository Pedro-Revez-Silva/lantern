package vod

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"lantern/internal/mediaproc"
)

func fixture(t *testing.T, name string, args ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	command := exec.Command("ffmpeg", append(append([]string{"-v", "error", "-y"}, args...), path)...)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("fixture %s: %v %s", name, err, output)
	}
	return path
}

func runThrough(t *testing.T, r *mediaproc.Runner, program mediaproc.Program, tokens []string, inputs []*os.File) string {
	t.Helper()
	out, err := runMedia(t, r, program, tokens, inputs, nil)
	if err != nil {
		t.Fatalf("%s %q: %v", program, tokens, err)
	}
	return out
}

func runMedia(t *testing.T, r *mediaproc.Runner, program mediaproc.Program, tokens []string, inputs []*os.File, checkDiagnostics func([]byte) error) (string, error) {
	t.Helper()
	slot, err := r.Acquire(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Release()
	var args []mediaproc.Arg
	if program == mediaproc.FFprobe {
		args, err = FFprobeArgs(tokens)
	} else {
		args, err = FFmpegArgs(tokens)
	}
	if err != nil {
		t.Fatalf("%q: %v", tokens, err)
	}
	var typed []mediaproc.Input
	for _, file := range inputs {
		typed = append(typed, mediaproc.Source(file))
	}
	return r.Run(context.Background(), slot, mediaproc.Job{Program: program, Args: args, Inputs: typed, Timeout: time.Minute, MaxOutput: 50_000_000, CheckDiagnostics: checkDiagnostics})
}

func descriptorClock(t *testing.T, runner *mediaproc.Runner, path string) (Clock, error) {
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
	streams, _ := arrayOf(metadata, "streams")
	return VideoClock(metadata, streams[0], true, func(args []string, strict bool) ([]byte, error) {
		var diagnostics func([]byte) error
		if strict {
			diagnostics = RejectFinalPictureDiagnostics
		}
		out, err := runMedia(t, runner, mediaproc.FFprobe, args, input, diagnostics)
		return []byte(out), err
	})
}

func TestMP4TailRejectsAReportedPacketThatDoesNotDecode(t *testing.T) {
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	for _, codec := range []string{"libx264", "libx265"} {
		t.Run(codec, func(t *testing.T) {
			args := []string{"-f", "lavfi", "-itsoffset", "0.021", "-i", "testsrc2=s=160x90:r=24:d=4",
				"-f", "lavfi", "-i", "sine=r=48000:d=12", "-c:v", codec, "-preset", "ultrafast", "-threads:v", "1", "-bf", "0"}
			if codec == "libx265" {
				args = append(args, "-x265-params", "pools=1:frame-threads=1:log-level=error")
			}
			seed := fixture(t, "complete.mp4", append(args, "-video_track_timescale", "90000", "-c:a", "aac", "-movflags", "+faststart")...)
			data, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pos,pts", "-of", "json", seed).Output()
			if err != nil {
				t.Fatal(err)
			}
			var listing struct {
				Packets []struct {
					Position int64   `json:"pos,string"`
					PTS      float64 `json:"pts"`
				}
			}
			if err := json.Unmarshal(data, &listing); err != nil || len(listing.Packets) != 96 {
				t.Fatalf("authored packets: %d %v", len(listing.Packets), err)
			}
			last := listing.Packets[95]
			complete, err := descriptorClock(t, runner, seed)
			if err != nil || complete.LastFrame == nil || *complete.LastFrame != last.PTS {
				t.Fatalf("complete clock = %+v, %v, want final picture at %g", complete, err, last.PTS)
			}
			if err := os.Truncate(seed, last.Position+2); err != nil {
				t.Fatal(err)
			}
			frames, err := exec.Command("ffprobe", "-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "csv=p=0", seed).Output()
			if err != nil || string(frames) != "95\n" {
				t.Fatalf("damaged source decodes %q pictures, want 95: %v", frames, err)
			}
			_, err = descriptorClock(t, runner, seed)
			var refused *Failure
			if !errors.As(err, &refused) || refused.Status != 503 || refused.Message != messageFinalUnverified {
				t.Fatalf("damaged source: %v, want final-picture HTTP 503", err)
			}
		})
	}
}

func TestEveryFamilyWorksThroughTheSourceDescriptor(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Fatal("ffmpeg is required: lanternd runs it for VOD playback")
	}
	r := mediaproc.New(mediaproc.Config{Slots: 2})
	defer r.Close()
	srt := filepath.Join(t.TempDir(), "caption.srt")
	os.WriteFile(srt, []byte("1\n00:00:01,000 --> 00:00:02,000\nhello\n"), 0o600)
	movie := fixture(t, "movie.mkv", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=8", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10.5", "-i", srt,
		"-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-c:s", "srt")
	transport := fixture(t, "movie.ts", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=10", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=10", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-f", "mpegts")
	open := func(path string) *os.File {
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { file.Close() })
		return file
	}
	source := open(movie)
	metadataJSON := runThrough(t, r, mediaproc.FFprobe, MetadataArgs(), []*os.File{source})
	metadata, err := ParseJSON([]byte(metadataJSON))
	if err != nil || !strings.Contains(metadataJSON, `"codec_type": "subtitle"`) {
		t.Fatalf("metadata through the descriptor: %v %.200s", err, metadataJSON)
	}
	streams, _ := arrayOf(metadata, "streams")
	video := streams[0]
	clock, err := VideoClock(metadata, video, true, func(args []string, _ bool) ([]byte, error) {
		return []byte(runThrough(t, r, mediaproc.FFprobe, args, []*os.File{source})), nil
	})
	if err != nil || clock.LastFrame == nil {
		t.Fatalf("clock with a verified final picture through the descriptor: %+v %v", clock, err)
	}
	duration := (clock.End - clock.Phase) / ClockRate
	audio := 1
	for index := range 2 {
		work, err := SegmentArgs(Segment{Clock: &clock, FrameRate: 24, Duration: duration, Index: index, Video: 0, Audio: &audio, Level: Level{Width: 160, VideoHeight: 90, Height: 90, Bitrate: 200000}})
		if err != nil {
			t.Fatal(err)
		}
		if index == 1 && !work.SeparateAudio {
			t.Fatal("the second segment is not the two-input held tail")
		}
		out := runThrough(t, r, mediaproc.FFmpeg, RenderArgs(work.Args, work.HeldPicture), []*os.File{source})
		if len(out) < 1000 || out[0] != 0x47 {
			t.Fatalf("segment %d through the descriptor: %d bytes", index, len(out))
		}
	}
	ts := open(transport)
	tsMetadata, _ := ParseJSON([]byte(runThrough(t, r, mediaproc.FFprobe, MetadataArgs(), []*os.File{ts})))
	tsStreams, _ := arrayOf(tsMetadata, "streams")
	tsClock, err := VideoClock(tsMetadata, tsStreams[0], false, func(args []string, _ bool) ([]byte, error) {
		return []byte(runThrough(t, r, mediaproc.FFprobe, args, []*os.File{ts})), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	formatStart, _ := ClockSeconds(optional(optional(tsMetadata, "format"), "start_time"))
	work, err := SegmentArgs(Segment{Clock: &tsClock, Transport: true, FormatStart: formatStart, FrameRate: 25, Duration: (tsClock.End - tsClock.Phase) / ClockRate, Index: 1, Video: 0, Audio: &audio, Level: Level{Width: 160, VideoHeight: 90, Height: 90, Bitrate: 200000}})
	if err != nil || !work.Transport {
		t.Fatalf("transport plan: %+v %v", work, err)
	}
	partial, err := os.CreateTemp(t.TempDir(), "part-*.ts")
	if err != nil {
		t.Fatal(err)
	}
	segment := runThrough(t, r, mediaproc.FFmpeg, RenderArgs(work.Args, work.HeldPicture), []*os.File{ts})
	partial.WriteString(segment)
	partial.Close()
	written := open(partial.Name())
	frames := runThrough(t, r, mediaproc.FFprobe, TransportVerifyArgs(), []*os.File{written})
	if err := CheckTransportFrames([]byte(frames), tsClock, 25, work.Start, work.Length); err != nil {
		t.Fatalf("the transport cut verified through the partial's descriptor: %v", err)
	}
	subtitle, err := SubtitleArgs(2)
	if err != nil {
		t.Fatal(err)
	}
	if vtt := runThrough(t, r, mediaproc.FFmpeg, RenderArgs(subtitle, nil), []*os.File{source}); !strings.Contains(vtt, "WEBVTT") || !strings.Contains(vtt, "hello") {
		t.Fatalf("subtitle extraction through the descriptor: %q", vtt)
	}
	copyArgs := []string{"-hide_banner", "-loglevel", "error", "-nostdin", "-protocol_whitelist", "file,pipe", "-i", SourceInput, "-map", "0:2", "-c", "copy", "-avoid_negative_ts", "disabled", "-f", "matroska", "pipe:1"}
	if extracted := runThrough(t, r, mediaproc.FFmpeg, copyArgs, []*os.File{source}); len(extracted) < 100 {
		t.Fatalf("caption stream copy through the descriptor: %d bytes", len(extracted))
	}
	seek, _ := RemuxSeekArgs(3)
	if packets := runThrough(t, r, mediaproc.FFprobe, seek, []*os.File{source}); !strings.Contains(packets, "pts_time") {
		t.Fatalf("remux keyframe seek through the descriptor: %.200s", packets)
	}
	remux, _ := RemuxArgs(2, 0, &audio)
	if mp4 := runThrough(t, r, mediaproc.FFmpeg, remux, []*os.File{source}); !strings.Contains(mp4[:64], "ftyp") {
		t.Fatalf("remux through the descriptor: %q", mp4[:min(64, len(mp4))])
	}
}

func TestTransportAudioTailKeepsTheVerifiedFrameGrid(t *testing.T) {
	transport := fixture(t, "tail.ts", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=2", "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=11",
		"-c:v", "libx264", "-preset", "ultrafast", "-threads:v", "1", "-c:a", "aac", "-f", "mpegts")
	source, err := os.Open(transport)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	metadata, err := ParseJSON([]byte(runThrough(t, runner, mediaproc.FFprobe, MetadataArgs(), []*os.File{source})))
	if err != nil {
		t.Fatal(err)
	}
	streams, _ := arrayOf(metadata, "streams")
	clock, err := VideoClock(metadata, streams[0], false, func(args []string, _ bool) ([]byte, error) {
		return []byte(runThrough(t, runner, mediaproc.FFprobe, args, []*os.File{source})), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	origin, _ := ClockSeconds(optional(optional(metadata, "format"), "start_time"))
	work, err := SegmentArgs(Segment{Clock: &clock, Transport: true, FormatStart: origin, FrameRate: 24, Duration: (clock.End - clock.Phase) / ClockRate,
		Index: 1, Video: 0, Audio: ptr(1), Level: Level{Width: 160, VideoHeight: 90, Height: 90, Bitrate: 350000}})
	if err != nil || !work.SeparateAudio {
		t.Fatalf("transport audio tail: %+v %v", work, err)
	}
	segment := runThrough(t, runner, mediaproc.FFmpeg, RenderArgs(work.Args, work.HeldPicture), []*os.File{source})
	path := filepath.Join(t.TempDir(), "held.ts")
	if err := os.WriteFile(path, []byte(segment), 0o600); err != nil {
		t.Fatal(err)
	}
	output, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer output.Close()
	frames := runThrough(t, runner, mediaproc.FFprobe, TransportVerifyArgs(), []*os.File{output})
	if err := CheckTransportFrames([]byte(frames), clock, 24, work.Start, work.Length); err != nil {
		t.Fatal(err)
	}
}
