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
	load := func(ctx context.Context) (*vod.BitmapTrack, error) {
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
	load := func(context.Context) (*vod.BitmapTrack, error) { return track, nil }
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
	invalid := func(context.Context) (*vod.BitmapTrack, error) { return nil, api.Fail(409, "bad bitmap") }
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
