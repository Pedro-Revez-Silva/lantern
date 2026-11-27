package routes

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/mediaproc"
)

func testCache(t *testing.T, f *fixture, root string, maximum int64) *playbackCache {
	t.Helper()
	runner := mediaproc.New(mediaproc.Config{Slots: 2})
	t.Cleanup(runner.Close)
	options := f.env.Media
	options.PlaybackCacheRoot = root
	c := newPlaybackCache(options, maximum, runner)
	c.attach(f.kernel)
	return c
}

func hashOf(n int) string {
	return strings.Repeat(string("0123456789abcdef"[n%16]), 64)
}

func writing(content []byte, builds *atomic.Int32) cacheBuild {
	return func(ctx context.Context, slot *mediaproc.Slot, partial *os.File, path string) error {
		builds.Add(1)
		_, err := partial.Write(content)
		return err
	}
}

func errMessage(err error) string {
	var known *api.Error
	if errors.As(err, &known) {
		return known.Message
	}
	if err != nil {
		return err.Error()
	}
	return ""
}

func cacheStatus(err error) int {
	var known *api.Error
	if errors.As(err, &known) {
		return known.Status
	}
	return 0
}

func TestTheCacheInitialisesLikeNodeAndRefusesForeignDirectories(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "cache")
	c := testCache(t, f.fixture, root, 0)
	var builds atomic.Int32
	entry, err := c.get(context.Background(), cacheRequest{hash: hashOf(1), extension: "ts", estimate: 1 << 20, build: writing([]byte("segment"), &builds)})
	if err != nil {
		t.Fatal(err)
	}
	c.releaseEntry(entry)
	if marker, _ := os.ReadFile(filepath.Join(root, cacheMarker)); string(marker) != cacheMarkerText {
		t.Fatalf("marker %q", marker)
	}
	if content, _ := os.ReadFile(filepath.Join(root, hashOf(1)+".ts")); string(content) != "segment" {
		t.Fatalf("cached %q", content)
	}
	foreign := filepath.Join(t.TempDir(), "foreign")
	os.MkdirAll(foreign, 0o700)
	os.WriteFile(filepath.Join(foreign, "notes"), []byte("x"), 0o600)
	if _, err := testCache(t, f.fixture, foreign, 0).get(context.Background(), cacheRequest{hash: hashOf(1), extension: "ts", estimate: 1 << 20, build: writing(nil, &builds)}); errMessage(err) != messageCacheNotEmpty {
		t.Fatalf("a foreign directory: %v", err)
	}
	wrong := filepath.Join(t.TempDir(), "wrong")
	os.MkdirAll(wrong, 0o700)
	os.WriteFile(filepath.Join(wrong, cacheMarker), []byte("other\n"), 0o600)
	if _, err := testCache(t, f.fixture, wrong, 0).get(context.Background(), cacheRequest{hash: hashOf(1), extension: "ts", estimate: 1 << 20, build: writing(nil, &builds)}); errMessage(err) != messageCacheOwnership {
		t.Fatalf("a wrong marker: %v", err)
	}
	inside := filepath.Join(filepath.Dir(f.moviePath), "cache")
	if _, err := testCache(t, f.fixture, inside, 0).get(context.Background(), cacheRequest{hash: hashOf(1), extension: "ts", estimate: 1 << 20, build: writing(nil, &builds)}); errMessage(err) != messageCacheSeparate {
		t.Fatalf("a cache inside a library: %v", err)
	}
	if _, err := testCache(t, f.fixture, root, 0).get(context.Background(), cacheRequest{hash: "not-a-hash", extension: "ts", estimate: 1, build: writing(nil, &builds)}); cacheStatus(err) != 400 {
		t.Fatalf("an invalid key: %v", err)
	}
}

func TestTheCacheAdoptsNodesFilesAndReapsOldPartials(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "cache")
	os.MkdirAll(root, 0o700)
	os.WriteFile(filepath.Join(root, cacheMarker), []byte(cacheMarkerText), 0o600)
	os.WriteFile(filepath.Join(root, hashOf(2)+".vtt"), []byte("WEBVTT\n"), 0o600)
	old := filepath.Join(root, ".part-"+strings.Repeat("a", 32)+".ts")
	recent := filepath.Join(root, ".part-"+strings.Repeat("b", 32)+".ts")
	os.WriteFile(old, []byte("old"), 0o600)
	os.WriteFile(recent, []byte("new"), 0o600)
	stale := time.Now().Add(-25 * time.Hour)
	os.Chtimes(old, stale, stale)
	os.Symlink(f.moviePath, filepath.Join(root, hashOf(3)+".ts"))
	c := testCache(t, f.fixture, root, 0)
	var builds atomic.Int32
	entry, err := c.get(context.Background(), cacheRequest{hash: hashOf(2), extension: "vtt", estimate: 1 << 20, build: writing(nil, &builds)})
	if err != nil || builds.Load() != 0 || entry.size != 7 {
		t.Fatalf("Node's cached file was not served: %v builds=%d", err, builds.Load())
	}
	c.releaseEntry(entry)
	if _, err := os.Stat(old); !os.IsNotExist(err) {
		t.Fatal("a partial older than a day was kept")
	}
	if _, err := os.Stat(recent); err != nil {
		t.Fatal("a recent partial was removed")
	}
	entry, err = c.get(context.Background(), cacheRequest{hash: hashOf(3), extension: "ts", estimate: 1 << 20, build: writing([]byte("rendered"), &builds)})
	if err != nil || builds.Load() != 1 {
		t.Fatalf("a symlinked cache name was trusted: %v builds=%d", err, builds.Load())
	}
	c.releaseEntry(entry)
	if info, err := os.Lstat(filepath.Join(root, hashOf(3)+".ts")); err != nil || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("the rendered file did not replace the link: %v", err)
	}
	if movie, _ := os.ReadFile(f.moviePath); len(movie) != len(f.movie) {
		t.Fatal("the library file behind the link was written")
	}
}

func TestConcurrentRequestsShareOneRenderAndTheLastLeavingCancelsIt(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "cache"), 0)
	var builds atomic.Int32
	release := make(chan struct{})
	slow := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File, path string) error {
		builds.Add(1)
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		_, err := partial.Write([]byte("shared"))
		return err
	}
	var group sync.WaitGroup
	for range 20 {
		group.Go(func() {
			entry, err := c.get(context.Background(), cacheRequest{hash: hashOf(4), extension: "ts", estimate: 1 << 20, build: slow})
			if err != nil {
				t.Error(err)
				return
			}
			c.releaseEntry(entry)
		})
	}
	for c.stats().Work == 0 {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(20 * time.Millisecond)
	close(release)
	group.Wait()
	if builds.Load() != 1 || c.stats().Renders != 1 {
		t.Fatalf("%d builds, %d renders for one key", builds.Load(), c.stats().Renders)
	}
	cancelled := make(chan error, 1)
	building := make(chan struct{})
	stuck := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File, path string) error {
		close(building)
		<-ctx.Done()
		cancelled <- ctx.Err()
		return ctx.Err()
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := c.get(ctx, cacheRequest{hash: hashOf(5), extension: "ts", estimate: 1 << 20, build: stuck})
		done <- err
	}()
	<-building
	cancel()
	if err := <-done; cacheStatus(err) != 499 {
		t.Fatalf("the leaving request: %v", err)
	}
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the render kept running after its last subscriber left")
	}
	if entries, _ := filepath.Glob(filepath.Join(c.root, ".part-*")); len(entries) != 0 {
		t.Fatalf("partials left: %v", entries)
	}
}

func TestAllowanceEvictionAndClaims(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "cache"), 64*1024)
	var builds atomic.Int32
	big := make([]byte, 20000)
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(6), extension: "ts", estimate: 4096, build: writing(big, &builds)}); errMessage(err) != messageCacheAllowance {
		t.Fatalf("an output over its allowance: %v", err)
	}
	var held []*cacheEntry
	for i := 7; i < 9; i++ {
		entry, err := c.get(context.Background(), cacheRequest{hash: hashOf(i), extension: "ts", estimate: 30000, build: writing(big, &builds)})
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, entry)
	}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(9), extension: "ts", estimate: 30000, build: writing(big, &builds)}); errMessage(err) != messageCacheBusy {
		t.Fatalf("eviction of entries being read: %v", err)
	}
	c.releaseEntry(held[0])
	entry, err := c.get(context.Background(), cacheRequest{hash: hashOf(9), extension: "ts", estimate: 30000, build: writing(big, &builds)})
	if err != nil {
		t.Fatalf("eviction of an idle entry: %v", err)
	}
	c.releaseEntry(entry)
	if _, err := os.Stat(held[0].path); !os.IsNotExist(err) {
		t.Fatal("the least recently used idle entry was not evicted")
	}
	c.releaseEntry(held[1])
	var info syscall.Stat_t
	syscall.Stat(f.moviePath, &info)
	owner := &CacheSourceOwner{Resources: []api.ClaimResource{api.FileScope("movie", "films", uint64(info.Dev), info.Ino)}, Verify: func() error { return nil }}
	claimed := make(chan int, 1)
	_, err = c.get(context.Background(), cacheRequest{hash: hashOf(10), extension: "ts", estimate: 30000, owner: owner, build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File, path string) error {
		claimed <- count(t, f.fixture, "SELECT COUNT(*) FROM media_claims WHERE kind='cache'")
		_, err := partial.Write([]byte("x"))
		return err
	}})
	if err != nil || <-claimed != 1 {
		t.Fatalf("the render did not hold a cache claim: %v", err)
	}
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 0 {
		t.Fatalf("%d claims after the render", n)
	}
	refused := &CacheSourceOwner{Resources: owner.Resources, Verify: func() error { return api.Fail(409, "The source file changed. Reopen the player.") }}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(11), extension: "ts", estimate: 30000, owner: refused, build: writing([]byte("x"), &builds)}); err == nil || cacheStatus(err) != 409 {
		t.Fatalf("a changed source was rendered: %v", err)
	}
}
