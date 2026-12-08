package routes

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"lantern/internal/media"
	"lantern/internal/store/storetest"
)

type trimFixtureVariant struct {
	name        string
	rate        string
	fps         float64
	gop         int
	bframes     int
	midGOP      bool
	secondRunAt int
}

type trimFixtureSection struct {
	offset, length float64
	base           int64
	frames         []int64
}

func encodeTrimFixture(t *testing.T, variant trimFixtureVariant) ([][]byte, []float64) {
	t.Helper()
	dir := t.TempDir()
	breaks := "0"
	if variant.midGOP {
		breaks = "1"
	}
	args := []string{"-hide_banner", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=" + variant.rate, "-t", "13",
		"-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-bf", strconv.Itoa(variant.bframes),
		"-g", strconv.Itoa(variant.gop), "-keyint_min", strconv.Itoa(variant.gop), "-sc_threshold", "0",
		"-f", "segment", "-segment_time", "2", "-segment_format", "mpegts", "-break_non_keyframes", breaks,
		"-segment_list", filepath.Join(dir, "list.csv"), "-segment_list_type", "csv", filepath.Join(dir, "seg%03d.ts")}
	if out, err := exec.CommandContext(t.Context(), "ffmpeg", args...).CombinedOutput(); err != nil {
		t.Fatalf("encoding the trim fixture: %v %s", err, out)
	}
	list, err := os.ReadFile(filepath.Join(dir, "list.csv"))
	if err != nil {
		t.Fatal(err)
	}
	var segments [][]byte
	var durations []float64
	for line := range strings.SplitSeq(strings.TrimSpace(string(list)), "\n") {
		fields := strings.Split(line, ",")
		start, err1 := strconv.ParseFloat(fields[1], 64)
		end, err2 := strconv.ParseFloat(fields[2], 64)
		data, err3 := os.ReadFile(filepath.Join(dir, fields[0]))
		if err1 != nil || err2 != nil || err3 != nil {
			t.Fatal(line, err1, err2, err3)
		}
		segments = append(segments, data)
		durations = append(durations, end-start)
	}
	return segments, durations
}

func probeTrimFixtureSection(t *testing.T, segments [][]byte) (int64, []int64) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "section.ts")
	if err := os.WriteFile(path, slices.Concat(segments...), 0o600); err != nil {
		t.Fatal(err)
	}
	out, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-select_streams", "v:0",
		"-show_entries", "packet=pts,flags", "-of", "csv=p=0", path).Output()
	if err != nil {
		t.Fatal(err)
	}
	type packet struct {
		pts int64
		key bool
	}
	var packets []packet
	for line := range strings.SplitSeq(strings.TrimSpace(string(out)), "\n") {
		pts, flags, _ := strings.Cut(line, ",")
		value, err := strconv.ParseInt(pts, 10, 64)
		if err != nil {
			t.Fatalf("packet %q: %v", line, err)
		}
		packets = append(packets, packet{value, strings.HasPrefix(flags, "K")})
	}
	slices.SortStableFunc(packets, func(a, b packet) int { return int(a.pts - b.pts) })
	first := slices.IndexFunc(packets, func(p packet) bool { return p.key })
	var frames []int64
	for _, p := range packets[first:] {
		frames = append(frames, p.pts)
	}
	return frames[0], frames
}

type trimPreviewOutcome struct {
	status int
	start  float64
	end    float64
	startF int64
	endF   int64
	whole  bool
}

func (s trimFixtureSection) time(pts int64) float64 {
	return s.offset + float64(pts-s.base)*(1.0/90000)
}

func (s trimFixtureSection) shownAt(at float64) int {
	shown := 0
	for index, pts := range s.frames {
		if s.time(pts) <= at+1e-6 {
			shown = index
		}
	}
	return shown
}

func expectTrimPreview(sections []trimFixtureSection, start, end float64) trimPreviewOutcome {
	last := sections[len(sections)-1]
	if start >= last.offset+last.length {
		return trimPreviewOutcome{status: 400}
	}
	index := 0
	for index < len(sections)-1 && start >= sections[index+1].offset {
		index++
	}
	section := sections[index]
	sectionEnd := section.offset + section.length
	if end > sectionEnd+1e-6 && index != len(sections)-1 {
		return trimPreviewOutcome{status: 422}
	}
	out := trimPreviewOutcome{status: 200}
	first := section.shownAt(start)
	out.start, out.startF = section.time(section.frames[first]), int64(first)
	if end >= sectionEnd-1e-6 {
		count := len(section.frames)
		final := section.frames[count-1]
		out.end, out.endF = section.time(2*final-section.frames[count-2]), int64(count)
		out.whole = index == len(sections)-1
	} else {
		stop := section.shownAt(end)
		out.end, out.endF = section.time(section.frames[stop]), int64(stop)
	}
	if out.end-out.start < 1-1e-6 {
		return trimPreviewOutcome{status: 400}
	}
	return out
}

func TestDVRTrimPreviewStartsAndStopsOnTheFramesShownAtTheRequestedTimes(t *testing.T) {
	for _, tool := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatal(tool, "is required: lanternd runs it to trim recordings")
		}
	}
	seed := uint64(20261208)
	if text := os.Getenv("LANTERN_TRIM_SEED"); text != "" {
		parsed, err := strconv.ParseUint(text, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		seed = parsed
	}
	variants := []trimFixtureVariant{
		{name: "25 fps closed GOPs", rate: "25", fps: 25, gop: 25},
		{name: "29.97 fps B-frames with a capture break", rate: "30000/1001", fps: 30000.0 / 1001, gop: 30, bframes: 2, secondRunAt: 3},
		{name: "23.976 fps GOPs longer than their fragments", rate: "24000/1001", fps: 24000.0 / 1001, gop: 144, bframes: 1, midGOP: true},
	}
	totals := map[int]int{}
	for v, variant := range variants {
		t.Run(variant.name, func(t *testing.T) {
			f := newCaptureFixture(t, func(w http.ResponseWriter, r *http.Request) {
				t.Error("unexpected provider media open", r.URL.Path)
			})
			editsRoot := t.TempDir()
			f.live.env.tv.RecordingEditsRoot = editsRoot
			d := f.mountTunerRoutes()
			d.trim = newDVRTrim(d, f.kernel)
			identity := newID()
			storetest.Exec(t, f.raw, "INSERT INTO settings VALUES ('recording_storage_id',?)", identity)
			marker, err := trimWorkMarker(identity)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(editsRoot, ".owner"), []byte(marker), 0o600); err != nil {
				t.Fatal(err)
			}
			var writer media.ArchiveWriter
			if err := writer.Initialize(f.live.env.media, identity); err != nil {
				t.Fatal(err)
			}
			segments, durations := encodeTrimFixture(t, variant)
			recording := newID()
			f.seedRecording(recording, "complete", now-600000, now-1000, 0, "")
			storetest.Exec(t, f.raw, "UPDATE dvr_recordings SET master='#EXTM3U' WHERE id=?", recording)
			track := newID()
			storetest.Exec(t, f.raw, "INSERT INTO dvr_tracks (id,recording_id,track_index,kind,attributes) VALUES (?,?,0,'video',?)",
				track, recording, `{"BANDWIDTH":"400000","RESOLUTION":"96x64","CODECS":"avc1.64000a"}`)
			var sections []trimFixtureSection
			cut := len(segments)
			if variant.secondRunAt > 0 {
				cut = variant.secondRunAt
			}
			elapsed := 0.0
			for i, data := range segments {
				hash := media.ArchiveHash(data)
				if err := writer.Publish(f.live.env.media, identity, 1<<40, hash, data, func() error { return nil }); err != nil {
					t.Fatal(err)
				}
				run := "first-run"
				if i >= cut {
					run = "second-run"
				}
				storetest.Exec(t, f.raw, `INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,starts_at,created_at)
					VALUES (?,?,?,?,?,?,?,?)`, newID(), track, run, "segment-"+strconv.Itoa(i), hash, durations[i], now-600000+int64(elapsed*1000), i+1)
				elapsed += durations[i]
			}
			offset := 0.0
			for _, bounds := range [][2]int{{0, cut}, {cut, len(segments)}} {
				if bounds[0] == bounds[1] {
					continue
				}
				base, frames := probeTrimFixtureSection(t, segments[bounds[0]:bounds[1]])
				length := 0.0
				for _, duration := range durations[bounds[0]:bounds[1]] {
					length += duration
				}
				sections = append(sections, trimFixtureSection{offset: offset, length: length, base: base, frames: frames})
				offset += length
			}
			rng := rand.New(rand.NewPCG(seed, uint64(v)))
			pick := func() float64 {
				section := sections[rng.IntN(len(sections))]
				switch rng.IntN(6) {
				case 0, 1:
					return rng.Float64() * (offset + 1)
				case 2:
					return section.offset + section.length + []float64{0, 1e-7, -1e-7, 2e-6, -2e-6}[rng.IntN(5)]
				}
				pts := section.frames[rng.IntN(len(section.frames))]
				nudge := []float64{0, 1e-7, -1e-7, 2e-6, -2e-6, 0.5 / variant.fps}[rng.IntN(6)]
				return max(0, section.time(pts)+nudge)
			}
			outcomes := map[int]int{}
			for request := range 24 {
				if request%12 == 11 {
					f.clock.Add(61000)
				}
				start := pick()
				end := pick()
				if rng.IntN(4) == 0 {
					end = offset + rng.Float64()
				}
				if end <= start {
					start, end = end, start
				}
				if end <= start {
					continue
				}
				want := expectTrimPreview(sections, start, end)
				replay := fmt.Sprintf("replay with LANTERN_TRIM_SEED=%d, %s request %d start %v end %v", seed, variant.name, request, start, end)
				body, _ := json.Marshal(map[string]any{"recordingId": recording, "start": start, "end": end})
				status, text := f.send("POST", "/api/recording-edits/preview", ownerToken, string(body))
				outcomes[status]++
				if status != want.status {
					t.Fatalf("%s: status %d %s, want %d %+v", replay, status, text, want.status, want)
				}
				if status != 200 {
					continue
				}
				var preview trimPreviewDTO
				if err := json.Unmarshal([]byte(text), &preview); err != nil {
					t.Fatal(replay, err)
				}
				if math.Abs(preview.Start.Time-want.start) > 1e-9 || preview.Start.Frame != want.startF ||
					math.Abs(preview.End.Time-want.end) > 1e-9 || preview.End.Frame != want.endF || preview.End.EndOfRecording != want.whole {
					t.Fatalf("%s: chose start %+v end %+v, want start %.6f (frame %d) end %.6f (frame %d) whole %v",
						replay, preview.Start, preview.End, want.start, want.startF, want.end, want.endF, want.whole)
				}
				if preview.FrameEstimate != preview.End.Frame-preview.Start.Frame {
					t.Fatalf("%s: %d frames estimated between frames %d and %d", replay, preview.FrameEstimate, preview.Start.Frame, preview.End.Frame)
				}
				if preview.Start.Section != preview.End.Section || preview.Start.Time > start+1e-6 || !want.whole && preview.End.Time > end+1e-6 {
					t.Fatalf("%s: boundaries %+v %+v fall outside the request", replay, preview.Start, preview.End)
				}
			}
			for status, count := range outcomes {
				totals[status] += count
			}
			if outcomes[200] == 0 {
				t.Fatalf("seed %d: %s produced no preview: %v", seed, variant.name, outcomes)
			}
		})
	}
	if totals[400] == 0 || totals[422] == 0 {
		t.Fatalf("seed %d never reached a short range and a capture break: %v", seed, totals)
	}
}
