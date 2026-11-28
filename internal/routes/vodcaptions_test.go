package routes

import (
	"context"
	"runtime"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/vod"
)

func captionIndexTest(t *testing.T) (*vodCaptionIndexes, *vod.BitmapTrack) {
	t.Helper()
	input := []byte{'P', 'G', 0, 0, 0, 0, 0, 0, 0, 0, 0x16, 0, 11, 0, 64, 0, 48, 0, 0, 0, 0, 0, 0, 0,
		'P', 'G', 0, 0, 0, 0, 0, 0, 0, 0, 0x80, 0, 0}
	track, err := vod.IndexPGS(t.Context(), input, vod.BitmapIndexBytes)
	if err != nil {
		t.Fatal(err)
	}
	life, stop := context.WithCancel(t.Context())
	var workers sync.WaitGroup
	t.Cleanup(func() {
		stop()
		workers.Wait()
	})
	return newVODCaptionIndexes(life, func(task func()) bool { workers.Go(task); return true }), track
}

func TestVODCaptionIndexSharesLoadAfterOneCallerCancels(t *testing.T) {
	indexes, track := captionIndexTest(t)
	started := make(chan struct{})
	finish := make(chan struct{})
	var wake sync.Once
	t.Cleanup(func() { wake.Do(func() { close(finish) }) })
	first, cancel := context.WithCancel(t.Context())
	defer cancel()
	load := func(ctx context.Context, _ func() bool) (*vod.BitmapTrack, error) {
		close(started)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-finish:
			return track, nil
		}
	}
	failure := make(chan error, 1)
	go func() {
		_, err := indexes.acquire(first, "shared", load)
		failure <- err
	}()
	<-started
	joined := make(chan *vodCaptionLease, 1)
	go func() {
		lease, _ := indexes.acquire(t.Context(), "shared", load)
		joined <- lease
	}()
	ctx, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	for {
		indexes.mu.Lock()
		readers := indexes.entries["shared"].readers
		indexes.mu.Unlock()
		if readers == 2 {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("the second reader did not join the pending index")
		}
		runtime.Gosched()
	}
	cancel()
	if err := <-failure; cacheStatus(err) != 499 {
		t.Fatalf("cancelled reader: %v", err)
	}
	wake.Do(func() { close(finish) })
	lease := <-joined
	if lease == nil || lease.entry.track != track {
		t.Fatalf("the second reader did not receive the shared track: %+v", lease)
	}
	lease.release()
}

func TestVODCaptionIndexPinsActiveRendererAndRetiresFailedLoads(t *testing.T) {
	indexes, track := captionIndexTest(t)
	indexes.perTrack, indexes.maximum = track.Bytes(), track.Bytes()
	load := func(context.Context, func() bool) (*vod.BitmapTrack, error) { return track, nil }
	lease, err := indexes.acquire(t.Context(), "rendering", load)
	if err != nil {
		t.Fatal(err)
	}
	releaseRender := lease.hold()
	lease.release()
	if _, err := indexes.acquire(t.Context(), "another", load); cacheStatus(err) != 503 {
		t.Fatalf("the renderer's track could be evicted: %v", err)
	}
	releaseRender()
	invalid := func(context.Context, func() bool) (*vod.BitmapTrack, error) { return nil, api.Fail(409, "bad bitmap") }
	if _, err := indexes.acquire(t.Context(), "another", invalid); cacheStatus(err) != 409 {
		t.Fatalf("the failure was retained after its generation: %v", err)
	}
	fresh, err := indexes.acquire(t.Context(), "another", load)
	if err != nil {
		t.Fatal(err)
	}
	fresh.release()
	if indexes.bytes != track.Bytes() || len(indexes.entries) != 1 {
		t.Fatalf("index accounting after retry: %d bytes, %d entries", indexes.bytes, len(indexes.entries))
	}
}

func TestCaptionLoadUsesTheLifetimeOfItsLastSubscriber(t *testing.T) {
	life, stop := context.WithCancel(t.Context())
	defer stop()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	indexes := newVODCaptionIndexes(life, func(work func()) bool {
		go work()
		return true
	})
	loading := make(chan context.Context, 1)
	loaded := make(chan struct{})
	defer func() {
		stop()
		<-loaded
	}()
	result := make(chan error, 1)
	go func() {
		_, err := indexes.acquire(ctx, "cancelled-caption", func(work context.Context, _ func() bool) (*vod.BitmapTrack, error) {
			defer close(loaded)
			loading <- work
			<-work.Done()
			return nil, work.Err()
		})
		result <- err
	}()
	work := <-loading
	cancel()
	if err := <-result; err == nil {
		t.Fatal("the cancelled caller acquired a caption index")
	}
	if work.Err() == nil {
		t.Fatal("the caption work context remained live after its last subscriber left")
	}
}

func TestVODCaptionIndexSkipsAnAbandonedQueueEntry(t *testing.T) {
	indexes, track := captionIndexTest(t)
	started := make(chan struct{})
	finish := make(chan struct{})
	var releaseFirst sync.Once
	defer releaseFirst.Do(func() { close(finish) })
	first := make(chan error, 1)
	go func() {
		lease, err := indexes.acquire(t.Context(), "first", func(ctx context.Context, _ func() bool) (*vod.BitmapTrack, error) {
			close(started)
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-finish:
				return track, nil
			}
		})
		if lease != nil {
			lease.release()
		}
		first <- err
	}()
	<-started

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	ran := make(chan struct{})
	cancelled := make(chan error, 1)
	go func() {
		lease, err := indexes.acquire(ctx, "queued", func(context.Context, func() bool) (*vod.BitmapTrack, error) {
			close(ran)
			return track, nil
		})
		if lease != nil {
			lease.release()
		}
		cancelled <- err
	}()
	observeVODState(t, func() bool {
		indexes.mu.Lock()
		defer indexes.mu.Unlock()
		return indexes.entries["queued"] != nil
	})
	cancel()
	if err := <-cancelled; cacheStatus(err) != 499 {
		t.Fatalf("the cancelled caller received %v", err)
	}

	releaseFirst.Do(func() { close(finish) })
	if err := <-first; err != nil {
		t.Fatal(err)
	}
	var rebuilt bool
	fresh, err := indexes.acquire(t.Context(), "queued", func(context.Context, func() bool) (*vod.BitmapTrack, error) {
		rebuilt = true
		return track, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	fresh.release()
	select {
	case <-ran:
		t.Fatal("the abandoned caption load started")
	default:
	}
	if !rebuilt {
		t.Fatal("the fresh caller reused an abandoned load")
	}
}
