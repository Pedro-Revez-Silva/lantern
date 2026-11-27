package routes

import (
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"lantern/internal/vod"
)

func realMovie(t *testing.T, path string) {
	t.Helper()
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Fatal("ffmpeg is required: lanternd runs it for VOD playback")
	}
	command := exec.Command("ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=24:d=6", "-f", "lavfi", "-i", "sine=sample_rate=48000:duration=6", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-f", "mp4", path)
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("%v %s", err, output)
	}
}

func TestProbesAreSharedHoldACacheClaimAndRefuseAChangedSource(t *testing.T) {
	f := newVodFixture(t)
	realMovie(t, f.moviePath)
	options := nativeOptions(f.fixture, filepath.Join(t.TempDir(), "native"))
	v := vodRoutes{media: options, ownership: newVodOwnership(), manager: newVodManager(), vodRuntime: &vodRuntime{media: options}}
	if reason := v.open(f.kernel); reason != "" {
		t.Fatal(reason)
	}
	actual, _ := filepath.EvalSymlinks(f.moviePath)
	identity, err := statPath(actual)
	if err != nil {
		t.Fatal(err)
	}
	ref := sourceRef{fileID: "movie", libraryID: "films", rowPath: f.moviePath, path: actual, identity: identity}
	var group sync.WaitGroup
	results := make([]any, 10)
	for i := range results {
		group.Go(func() {
			metadata, err := v.probe(f.kernel, ref, "movie-key")
			if err != nil {
				t.Error(err)
			}
			results[i] = metadata
		})
	}
	group.Wait()
	if started := v.runner.Started(); started != 1 {
		t.Fatalf("%d ffprobe runs for ten concurrent probes of one source", started)
	}
	raw, _ := results[0].(vod.Object).Get("streams")
	streams, _ := raw.([]any)
	if len(streams) != 2 {
		t.Fatalf("metadata %v", results[0])
	}
	clock, err := v.videoClock(f.kernel, ref, "movie-key", results[0], streams[0], false)
	if err != nil || clock.End <= clock.Phase {
		t.Fatalf("clock %+v %v", clock, err)
	}
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 0 {
		t.Fatalf("%d claims after the probes finished", n)
	}
	if err := os.WriteFile(f.moviePath, []byte("replaced"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := v.probe(f.kernel, ref, "other-key"); errMessage(err) != messageSourceChanged {
		t.Fatalf("a probe of a replaced source: %v", err)
	}
}
