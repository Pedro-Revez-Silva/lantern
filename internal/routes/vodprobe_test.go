package routes

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"lantern/internal/nodeenv"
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

func TestCancelledStartDoesNotRunItsQueuedProbe(t *testing.T) {
	f := newSessionControlWithPlayback(t, nodeenv.Playback{Concurrency: "1"})
	slot, err := f.v.runner.Acquire(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer slot.Release()

	identity, err := statPath(f.moviePath)
	if err != nil {
		t.Fatal(err)
	}
	source := sourceRef{fileID: "movie", rowPath: f.moviePath, path: f.moviePath,
		libraryID: "films", identity: identity}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	exited := make(chan error, 1)
	go func() {
		_, err := f.v.probeContext(ctx, f.kernel, source, "cancelled-start")
		exited <- err
	}()
	started := f.v.runner.Started()
	observeVODState(t, func() bool {
		_, queued := f.v.runner.Load()
		return queued == 1
	})
	f.v.probes.metadata.mu.Lock()
	work := f.v.probes.metadata.results["cancelled-start"]
	f.v.probes.metadata.mu.Unlock()
	if work == nil {
		t.Fatal("the queued probe had no registered work")
	}
	cancel()
	if err := <-exited; errMessage(err) != messageReadStopped {
		t.Fatalf("cancelled caller received %v", err)
	}
	slot.Release()
	select {
	case <-work.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the queued probe did not settle")
	}
	if delta := f.v.runner.Started() - started; delta != 0 {
		t.Fatalf("the runner started %d probe after the only caller cancelled", delta)
	}
	if active, queued := f.v.runner.Load(); active != 0 || queued != 0 {
		t.Fatalf("the cancelled probe retained runner capacity: %d active, %d queued", active, queued)
	}
	f.waitForNoClaims("claims after the cancelled probe")
}

func TestVODProbeOnlyChecksStrictDiagnostics(t *testing.T) {
	installTestProbe(t)
	f := newVodFixture(t)
	if err := os.WriteFile(filepath.Join(filepath.Dir(f.moviePath), "diagnostic-probe"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	options := nativeOptions(f.fixture, filepath.Join(t.TempDir(), "native"))
	v := vodRoutes{media: options, ownership: newVodOwnership(), manager: newVodManager(), vodRuntime: &vodRuntime{media: options}}
	if reason := v.open(f.kernel); reason != "" {
		t.Fatal(reason)
	}
	actual, err := filepath.EvalSymlinks(f.moviePath)
	if err != nil {
		t.Fatal(err)
	}
	identity, err := statPath(actual)
	if err != nil {
		t.Fatal(err)
	}
	ref := sourceRef{fileID: "movie", libraryID: "films", rowPath: f.moviePath, path: actual, identity: identity}
	if _, err := v.probeContext(t.Context(), f.kernel, ref, "ordinary-probe"); err != nil {
		t.Fatalf("routine metadata probe rejected optional diagnostic output: %v", err)
	}
	_, err = v.metadataProcessContext(t.Context(), f.kernel, ref, vod.MetadataArgs(), probeOutput, nil, true)
	if errMessage(err) != "The final video picture could not be verified within the processing limit. Try Original or reopen playback." {
		t.Fatalf("strict probe got %v, want the final-picture refusal", err)
	}
}
