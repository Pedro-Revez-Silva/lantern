package routes

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

func nativeOptions(f *fixture, root string) media.Options {
	options := f.env.Media
	options.NativeCacheRoot = root
	return options
}

func testCache(t *testing.T, f *fixture, root string, maximum int64) *playbackCache {
	t.Helper()
	runner := mediaproc.New(mediaproc.Config{Slots: 2})
	c, err := openPlaybackCache(nativeOptions(f, root), maximum, runner, f.kernel)
	if err != nil {
		runner.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		c.shutdown()
		runner.Close()
		c.release()
	})
	return c
}

func hashOf(n int) string {
	return strings.Repeat(string("0123456789abcdef"[n%16]), 64)
}

func writing(content []byte, builds *atomic.Int32) cacheBuild {
	return func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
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

func contents(t *testing.T, handle *cacheHandle) string {
	t.Helper()
	body := handle.body()
	var out []byte
	for body.position < body.end {
		chunk, err := body.next()
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, chunk...)
	}
	return string(out)
}

func simple(hash string, content string, builds *atomic.Int32) cacheRequest {
	return cacheRequest{hash: hash, extension: "ts", estimate: 1 << 20, build: writing([]byte(content), builds)}
}

func TestTheNativeCacheMakesItsOwnDirectoryAndRefusesEveryOtherOne(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	c := testCache(t, f.fixture, root, 0)
	var builds atomic.Int32
	handle, err := c.get(context.Background(), simple(hashOf(1), "segment", &builds))
	if err != nil {
		t.Fatal(err)
	}
	if got := contents(t, handle); got != "segment" {
		t.Fatalf("served %q", got)
	}
	handle.Close()
	if marker, _ := os.ReadFile(filepath.Join(root, nativeCacheMarker)); string(marker) != nativeCacheMarkerText {
		t.Fatalf("marker %q", marker)
	}
	if info, err := os.Stat(root); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("the cache directory mode: %v %v", info.Mode(), err)
	}
	refusals := map[string]string{}
	foreign := filepath.Join(t.TempDir(), "foreign")
	os.MkdirAll(foreign, 0o700)
	os.WriteFile(filepath.Join(foreign, "notes"), []byte("x"), 0o600)
	refusals[foreign] = "is not empty and carries no lanternd marker"
	wrong := filepath.Join(t.TempDir(), "wrong")
	os.MkdirAll(wrong, 0o700)
	os.WriteFile(filepath.Join(wrong, nativeCacheMarker), []byte("other\n"), 0o600)
	refusals[wrong] = "could not be verified"
	nodes := filepath.Join(t.TempDir(), "node")
	os.MkdirAll(filepath.Join(nodes, "vod"), 0o700)
	os.WriteFile(filepath.Join(nodes, "vod", ".lantern-playback-cache-v1"), []byte("lantern-playback-cache-v1\n"), 0o600)
	copied := filepath.Join(nodes, "copy")
	os.MkdirAll(copied, 0o700)
	os.WriteFile(filepath.Join(copied, ".lantern-playback-cache-v1"), []byte("lantern-playback-cache-v1\n"), 0o600)
	refusals[copied] = "is not empty and carries no lanternd marker"
	refusals[filepath.Join(filepath.Dir(f.moviePath), "cache")] = "must be separate from LANTERN_LIBRARIES"
	refusals["relative/cache"] = "must be an absolute path"
	for path, want := range refusals {
		if _, err := openCacheDirectory(nativeOptions(f.fixture, path)); err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("%s: %v", path, err)
		}
	}
	options := f.env.Media
	options.PlaybackCacheRoot = filepath.Join(nodes, "vod")
	for _, path := range []string{options.PlaybackCacheRoot, filepath.Join(options.PlaybackCacheRoot, "inner"), nodes} {
		options.NativeCacheRoot = path
		if _, err := openCacheDirectory(options); err == nil || !strings.Contains(err.Error(), "must be separate from LANTERN_PLAYBACK_CACHE_ROOT") {
			t.Fatalf("a native cache at %s beside Node's at %s: %v", path, options.PlaybackCacheRoot, err)
		}
	}
	if entries, _ := os.ReadDir(filepath.Join(nodes, "vod")); len(entries) != 1 {
		t.Fatalf("Node's cache directory was written: %v", entries)
	}
	options.NativeCacheRoot = ""
	if got := options.NativePlaybackCacheRoot(); got != filepath.Join(nodes, "vod")+"-lanternd" {
		t.Fatalf("default native root %s", got)
	}
	if _, err := c.get(context.Background(), cacheRequest{hash: "not-a-hash", extension: "ts", estimate: 1, build: writing(nil, &builds)}); cacheStatus(err) != 400 {
		t.Fatalf("an invalid key: %v", err)
	}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(1), extension: "../x", estimate: 1, build: writing(nil, &builds)}); cacheStatus(err) != 400 {
		t.Fatalf("an invalid extension: %v", err)
	}
}

func TestOneOwnerHoldsTheNativeCacheLockForItsWholeLifetime(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	first, err := openCacheDirectory(nativeOptions(f.fixture, root))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := openCacheDirectory(nativeOptions(f.fixture, root)); err == nil || !strings.Contains(err.Error(), "another process holds the native playback cache lock") {
		t.Fatalf("a second owner: %v", err)
	}
	link := filepath.Join(t.TempDir(), "link")
	os.Symlink(root, link)
	if _, err := openCacheDirectory(nativeOptions(f.fixture, link)); err == nil || !strings.Contains(err.Error(), "another process holds") {
		t.Fatalf("a second owner through a link: %v", err)
	}
	first.close()
	second, err := openCacheDirectory(nativeOptions(f.fixture, root))
	if err != nil {
		t.Fatalf("the lock outlived its owner: %v", err)
	}
	second.close()
	held, err := openCacheDirectory(nativeOptions(f.fixture, root))
	if err != nil {
		t.Fatal(err)
	}
	defer held.close()
	env := f.env
	env.Media = nativeOptions(f.fixture, root)
	_, disabled, err := api.NewRouter(t.Context(), f.kernel, vodGroup(mediaEnv{media: env.Media, playback: env.Playback}), api.Selection{Groups: []string{"vod"}})
	if err != nil || len(disabled) != 1 || !strings.Contains(disabled[0].Reason, "another process holds the native playback cache lock") {
		t.Fatalf("the vod group was not withheld while another owner holds the cache: %+v %v", disabled, err)
	}
}

func TestTheNativeCacheKeepsItsOwnEntriesAndNeverReusesNodes(t *testing.T) {
	f := newVodFixture(t)
	nodeRoot := f.env.Media.PlaybackCacheRoot
	os.MkdirAll(nodeRoot, 0o700)
	os.WriteFile(filepath.Join(nodeRoot, ".lantern-playback-cache-v1"), []byte("lantern-playback-cache-v1\n"), 0o600)
	os.WriteFile(filepath.Join(nodeRoot, hashOf(2)+".ts"), []byte("node"), 0o600)
	root := filepath.Join(t.TempDir(), "native")
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	defer runner.Close()
	c, err := openPlaybackCache(nativeOptions(f.fixture, root), 0, runner, f.kernel)
	if err != nil {
		t.Fatal(err)
	}
	var builds atomic.Int32
	handle, err := c.get(context.Background(), simple(hashOf(2), "native", &builds))
	if err != nil || builds.Load() != 1 || contents(t, handle) != "native" {
		t.Fatalf("Node's render was reused: %v builds=%d", err, builds.Load())
	}
	handle.Close()
	c.shutdown()
	c.release()
	if content, _ := os.ReadFile(filepath.Join(nodeRoot, hashOf(2)+".ts")); string(content) != "node" {
		t.Fatal("Node's cache file was touched")
	}
	partial := filepath.Join(root, ".part-"+strings.Repeat("b", 32)+".ts")
	os.WriteFile(partial, []byte("left by an earlier run"), 0o600)
	os.Symlink(f.moviePath, filepath.Join(root, hashOf(3)+".ts"))
	c = testCache(t, f.fixture, root, 0)
	if _, err := os.Lstat(partial); !os.IsNotExist(err) {
		t.Fatal("a partial from an earlier lanternd survived the start")
	}
	handle, err = c.get(context.Background(), simple(hashOf(2), "again", &builds))
	if err != nil || builds.Load() != 1 || contents(t, handle) != "native" {
		t.Fatalf("an entry from an earlier lanternd was not served: %v builds=%d", err, builds.Load())
	}
	handle.Close()
	handle, err = c.get(context.Background(), simple(hashOf(3), "rendered", &builds))
	if err != nil || builds.Load() != 2 || contents(t, handle) != "rendered" {
		t.Fatalf("a symlinked cache name was trusted: %v builds=%d", err, builds.Load())
	}
	handle.Close()
	if info, err := os.Lstat(filepath.Join(root, hashOf(3)+".ts")); err != nil || info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("the rendered file did not replace the link: %v", err)
	}
	if movie, _ := os.ReadFile(f.moviePath); len(movie) != len(f.movie) {
		t.Fatal("the library file behind the link was written")
	}
}

func TestAnEntryIsBoundToTheDescriptorItReturns(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	c := testCache(t, f.fixture, root, 0)
	var builds atomic.Int32
	handle, err := c.get(context.Background(), simple(hashOf(4), "first!", &builds))
	if err != nil {
		t.Fatal(err)
	}
	handle.Close()
	name := filepath.Join(root, hashOf(4)+".ts")
	replacement := filepath.Join(root, "replacement")
	os.WriteFile(replacement, []byte("other!"), 0o600)
	if err := os.Rename(replacement, name); err != nil {
		t.Fatal(err)
	}
	handle, err = c.get(context.Background(), simple(hashOf(4), "second", &builds))
	if err != nil || builds.Load() != 2 || contents(t, handle) != "second" {
		t.Fatalf("a same-size replacement was served as the entry: %v builds=%d", err, builds.Load())
	}
	held := handle
	if err := os.Remove(name); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(name, []byte("swapped while open"), 0o600)
	if got := contents(t, held); got != "second" {
		t.Fatalf("an open handle read %q after its name was replaced", got)
	}
	held.Close()
}

func TestTheCacheRefusesADirectoryOrPartialThatIsNoLongerItsOwn(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	c := testCache(t, f.fixture, root, 0)
	var builds atomic.Int32
	swapped := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		builds.Add(1)
		partial.Write([]byte("written"))
		entries, _ := filepath.Glob(filepath.Join(root, ".part-*"))
		for _, entry := range entries {
			os.Remove(entry)
			os.WriteFile(entry, []byte("foreign"), 0o600)
		}
		return nil
	}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(5), extension: "ts", estimate: 1 << 20, build: swapped}); errMessage(err) != messageCacheOwnership {
		t.Fatalf("a partial replaced by name was published: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(root, hashOf(5)+".ts")); !os.IsNotExist(err) {
		t.Fatal("the foreign file was published under the key")
	}
	if entries, _ := filepath.Glob(filepath.Join(root, ".part-*")); len(entries) != 1 {
		t.Fatalf("the foreign partial should stay where it is: %v", entries)
	}
	os.Remove(filepath.Join(root, nativeCacheMarker))
	if _, err := c.get(context.Background(), simple(hashOf(6), "x", &builds)); errMessage(err) != messageCacheOwnership {
		t.Fatalf("a directory without its marker: %v", err)
	}
	os.WriteFile(filepath.Join(root, nativeCacheMarker), []byte(nativeCacheMarkerText), 0o600)
	moved := root + "-moved"
	if err := os.Rename(root, moved); err != nil {
		t.Fatal(err)
	}
	os.MkdirAll(root, 0o700)
	os.WriteFile(filepath.Join(root, nativeCacheMarker), []byte(nativeCacheMarkerText), 0o600)
	if _, err := c.get(context.Background(), simple(hashOf(6), "x", &builds)); errMessage(err) != messageCacheOwnership {
		t.Fatalf("a replaced directory: %v", err)
	}
	if entries, _ := os.ReadDir(root); len(entries) != 1 {
		t.Fatalf("the replacement directory was written: %v", entries)
	}
}

func TestConcurrentRequestsShareOneRenderAndTheLastLeavingCancelsIt(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "native"), 0)
	var builds atomic.Int32
	release := make(chan struct{})
	slow := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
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
			handle, err := c.get(context.Background(), cacheRequest{hash: hashOf(4), extension: "ts", estimate: 1 << 20, build: slow})
			if err != nil {
				t.Error(err)
				return
			}
			if got := contents(t, handle); got != "shared" {
				t.Errorf("served %q", got)
			}
			handle.Close()
		})
	}
	for c.stats().Waiters < 20 {
		time.Sleep(time.Millisecond)
	}
	close(release)
	group.Wait()
	if builds.Load() != 1 || c.stats().Renders != 1 {
		t.Fatalf("%d builds, %d renders for one key", builds.Load(), c.stats().Renders)
	}
	if readers := c.entries[hashOf(4)+".ts"].readers; readers != 0 {
		t.Fatalf("%d readers left after every handle closed", readers)
	}
	cancelled := make(chan error, 1)
	building := make(chan struct{})
	stuck := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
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
	for deadline := time.Now().Add(5 * time.Second); c.stats().Reserved != 0; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the cancelled render kept its reservation")
		}
	}
	if entries, _ := filepath.Glob(filepath.Join(c.dir.physical, ".part-*")); len(entries) != 0 {
		t.Fatalf("partials left: %v", entries)
	}
}

func TestARetiredRenderNeverServesTheNextGeneration(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "native"), 0)
	firstStarted := make(chan struct{})
	resume := make(chan struct{})
	var builds atomic.Int32
	first := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		builds.Add(1)
		close(firstStarted)
		<-resume
		partial.Write([]byte("stale"))
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	left := make(chan error, 1)
	go func() {
		_, err := c.get(ctx, cacheRequest{hash: hashOf(7), extension: "ts", estimate: 1 << 20, build: first})
		left <- err
	}()
	<-firstStarted
	cancel()
	if err := <-left; cacheStatus(err) != 499 {
		t.Fatalf("the leaving request: %v", err)
	}
	if c.stats().Work != 0 {
		t.Fatal("the cancelled generation stayed joinable")
	}
	secondStarted := make(chan struct{})
	finish := make(chan struct{})
	second := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		builds.Add(1)
		close(secondStarted)
		<-finish
		_, err := partial.Write([]byte("fresh"))
		return err
	}
	result := make(chan string, 1)
	go func() {
		handle, err := c.get(context.Background(), cacheRequest{hash: hashOf(7), extension: "ts", estimate: 1 << 20, build: second})
		if err != nil {
			result <- err.Error()
			return
		}
		result <- contents(t, handle)
		handle.Close()
	}()
	<-secondStarted
	close(resume)
	for deadline := time.Now().Add(5 * time.Second); c.stats().Reserved > 1<<20; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the cancelled generation never finished")
		}
	}
	close(finish)
	if got := <-result; got != "fresh" || builds.Load() != 2 {
		t.Fatalf("the next generation got %q after %d builds", got, builds.Load())
	}
}

func TestRefusalAndAccessAreDecidedForEachSubscriber(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "native"), 0)
	release := make(chan struct{})
	build := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		<-release
		_, err := partial.Write([]byte("ok"))
		return err
	}
	var denied atomic.Bool
	allowed := func() error { return nil }
	gated := func() error {
		if denied.Load() {
			return api.Fail(403, "Playback is not available for this profile.")
		}
		return nil
	}
	blocker := make(chan struct{})
	var holders sync.WaitGroup
	for _, key := range []int{8, 12} {
		holders.Go(func() {
			c.get(context.Background(), cacheRequest{hash: hashOf(key), extension: "ts", estimate: 1 << 20, build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
				<-blocker
				_, err := partial.Write([]byte("hold"))
				return err
			}})
		})
	}
	for c.stats().Waiters < 2 {
		time.Sleep(time.Millisecond)
	}
	results := make(chan error, 2)
	for _, check := range []func() error{allowed, gated} {
		go func() {
			handle, err := c.get(context.Background(), cacheRequest{hash: hashOf(9), extension: "ts", estimate: 1 << 20, build: build, check: check})
			if handle != nil {
				handle.Close()
			}
			results <- err
		}()
	}
	for c.stats().Waiters < 4 {
		time.Sleep(time.Millisecond)
	}
	denied.Store(true)
	close(blocker)
	close(release)
	var refused, served int
	for range 2 {
		if err := <-results; err == nil {
			served++
		} else if cacheStatus(err) == 403 {
			refused++
		} else {
			t.Fatalf("unexpected %v", err)
		}
	}
	holders.Wait()
	if served != 1 || refused != 1 {
		t.Fatalf("served %d refused %d; the refused subscriber must not be handed the render", served, refused)
	}
	never := func() error { return api.Fail(403, "Playback is not available for this profile.") }
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(9), extension: "ts", estimate: 1 << 20, build: build, check: never}); cacheStatus(err) != 403 {
		t.Fatalf("a hit was handed over without the caller's access check: %v", err)
	}
	if readers := c.entries[hashOf(9)+".ts"].readers; readers != 0 {
		t.Fatalf("%d readers after a refused hit", readers)
	}
	var calls atomic.Int32
	late := func() error {
		if calls.Add(1) > 2 {
			return api.Fail(403, "Playback is not available for this profile.")
		}
		return nil
	}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(13), extension: "ts", estimate: 1 << 20, build: build, check: late}); cacheStatus(err) != 403 || calls.Load() != 3 {
		t.Fatalf("a render was handed over without rechecking access: %v after %d checks", err, calls.Load())
	}
	if readers := c.entries[hashOf(13)+".ts"].readers; readers != 0 {
		t.Fatalf("%d readers after a refused hand-off", readers)
	}
}

func TestReservedAndPublishedBytesAreNeverChargedTwice(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "native"), 64*1024)
	stop := make(chan struct{})
	overcharged := make(chan cacheStats, 1)
	go func() {
		for {
			select {
			case <-stop:
				return
			default:
			}
			if s := c.stats(); s.Used+s.Reserved > s.Maximum {
				select {
				case overcharged <- s:
				default:
				}
			}
		}
	}()
	var builds atomic.Int32
	content := make([]byte, 12000)
	for i := range 40 {
		handle, err := c.get(context.Background(), cacheRequest{hash: hashOf(i), extension: "ts", estimate: 20000, build: writing(content, &builds)})
		if err != nil {
			t.Fatal(err)
		}
		handle.Close()
	}
	close(stop)
	select {
	case s := <-overcharged:
		t.Fatalf("charged over the budget: %+v", s)
	default:
	}
	if s := c.stats(); s.Reserved != 0 || s.Used > s.Maximum {
		t.Fatalf("%+v", s)
	}
}

func TestAllowanceEvictionAndClaims(t *testing.T) {
	f := newVodFixture(t)
	c := testCache(t, f.fixture, filepath.Join(t.TempDir(), "native"), 64*1024)
	var builds atomic.Int32
	big := make([]byte, 20000)
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(6), extension: "ts", estimate: 4096, build: writing(big, &builds)}); errMessage(err) != messageCacheAllowance {
		t.Fatalf("an output over its allowance: %v", err)
	}
	var held []*cacheHandle
	for i := 7; i < 9; i++ {
		handle, err := c.get(context.Background(), cacheRequest{hash: hashOf(i), extension: "ts", estimate: 30000, build: writing(big, &builds)})
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, handle)
	}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(9), extension: "ts", estimate: 30000, build: writing(big, &builds)}); errMessage(err) != messageCacheBusy {
		t.Fatalf("eviction of entries being read: %v", err)
	}
	held[0].Close()
	handle, err := c.get(context.Background(), cacheRequest{hash: hashOf(9), extension: "ts", estimate: 30000, build: writing(big, &builds)})
	if err != nil {
		t.Fatalf("eviction of an idle entry: %v", err)
	}
	handle.Close()
	if _, err := os.Stat(filepath.Join(c.dir.physical, held[0].entry.name)); !os.IsNotExist(err) {
		t.Fatal("the least recently used idle entry was not evicted")
	}
	held[1].Close()
	var info syscall.Stat_t
	syscall.Stat(f.moviePath, &info)
	owner := &CacheSourceOwner{Resources: []api.ClaimResource{api.FileScope("movie", "films", uint64(info.Dev), info.Ino)}, Verify: func(context.Context) error { return nil }}
	claimed := make(chan int, 1)
	handle, err = c.get(context.Background(), cacheRequest{hash: hashOf(10), extension: "ts", estimate: 30000, owner: owner, build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		claimed <- count(t, f.fixture, "SELECT COUNT(*) FROM media_claims WHERE kind='cache'")
		_, err := partial.Write([]byte("x"))
		return err
	}})
	if err != nil || <-claimed != 1 {
		t.Fatalf("the render did not hold a cache claim: %v", err)
	}
	handle.Close()
	f.waitForNoClaims("claims after the render")
	refused := &CacheSourceOwner{Resources: owner.Resources, Verify: func(context.Context) error { return api.Fail(409, "The source file changed. Reopen the player.") }}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(11), extension: "ts", estimate: 30000, owner: refused, build: writing([]byte("x"), &builds)}); err == nil || cacheStatus(err) != 409 {
		t.Fatalf("a changed source was rendered: %v", err)
	}
}

func TestShutdownAndPanicsLeaveNoPartialClaimOrSlot(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	runner := mediaproc.New(mediaproc.Config{Slots: 1})
	c, err := openPlaybackCache(nativeOptions(f.fixture, root), 0, runner, f.kernel)
	if err != nil {
		t.Fatal(err)
	}
	var info syscall.Stat_t
	syscall.Stat(f.moviePath, &info)
	owner := &CacheSourceOwner{Resources: []api.ClaimResource{api.FileScope("movie", "films", uint64(info.Dev), info.Ino)}, Verify: func(context.Context) error { return nil }}
	if _, err := c.get(context.Background(), cacheRequest{hash: hashOf(1), extension: "ts", estimate: 1 << 20, owner: owner, build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		partial.Write([]byte("half"))
		panic("builder bug")
	}}); err == nil || !strings.Contains(err.Error(), "builder bug") {
		t.Fatalf("a panicking build: %v", err)
	}
	f.waitForNoClaims("a panicking build left its claim")
	var builds atomic.Int32
	handle, err := c.get(context.Background(), simple(hashOf(2), "after", &builds))
	if err != nil {
		t.Fatalf("the slot was not released by the panicking build: %v", err)
	}
	handle.Close()
	building := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		_, err := c.get(context.Background(), cacheRequest{hash: hashOf(3), extension: "ts", estimate: 1 << 20, owner: owner, build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
			partial.Write([]byte("partial"))
			close(building)
			<-ctx.Done()
			return ctx.Err()
		}})
		result <- err
	}()
	<-building
	c.shutdown()
	if err := <-result; cacheStatus(err) != 499 && err == nil {
		t.Fatalf("a build interrupted by shutdown: %v", err)
	}
	if entries, _ := filepath.Glob(filepath.Join(root, ".part-*")); len(entries) != 0 {
		t.Fatalf("partials after shutdown: %v", entries)
	}
	if _, err := c.get(context.Background(), simple(hashOf(4), "late", &builds)); cacheStatus(err) != 499 {
		t.Fatalf("a request after shutdown: %v", err)
	}
	runner.Close()
	c.release()
	f.waitForNoClaims("shutdown left a claim")
	reopened, err := openCacheDirectory(nativeOptions(f.fixture, root))
	if err != nil {
		t.Fatalf("the lock outlived the release: %v", err)
	}
	reopened.close()
}

func TestKernelCloseJoinsEveryVodWorkerBeforeTheDatabaseCloses(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	options := nativeOptions(f.fixture, root)
	kernel := api.NewKernel(api.Options{Store: f.store, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	baseline := runtime.NumGoroutine()
	v := vodRoutes{media: options, ownership: newVodOwnership(), manager: newVodManager(), vodRuntime: &vodRuntime{media: options}}
	if reason := v.open(kernel); reason != "" {
		t.Fatal(reason)
	}
	var info syscall.Stat_t
	syscall.Stat(f.moviePath, &info)
	owner := &CacheSourceOwner{Resources: []api.ClaimResource{api.FileScope("movie", "films", uint64(info.Dev), info.Ino)}, Verify: func(context.Context) error { return nil }}
	building := make(chan struct{})
	stopped := make(chan error, 1)
	go v.cache.get(context.Background(), cacheRequest{hash: hashOf(1), extension: "ts", estimate: 1 << 20, owner: owner, build: func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
		partial.Write([]byte("partial"))
		close(building)
		<-ctx.Done()
		stopped <- ctx.Err()
		return ctx.Err()
	}})
	<-building
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims WHERE kind='cache'"); n != 1 {
		t.Fatalf("%d cache claims while building", n)
	}
	kernel.Close()
	select {
	case <-stopped:
	default:
		t.Fatal("kernel close returned before the build stopped")
	}
	if n := count(t, f.fixture, "SELECT COUNT(*) FROM media_claims"); n != 0 {
		t.Fatalf("%d claims after kernel close", n)
	}
	if entries, _ := filepath.Glob(filepath.Join(root, ".part-*")); len(entries) != 0 {
		t.Fatalf("partials after kernel close: %v", entries)
	}
	reopened, err := openCacheDirectory(options)
	if err != nil {
		t.Fatalf("the cache lock outlived kernel close: %v", err)
	}
	reopened.close()
	for deadline := time.Now().Add(5 * time.Second); runtime.NumGoroutine() > baseline; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%d goroutines after kernel close, %d before the runtime opened", runtime.NumGoroutine(), baseline)
		}
	}
}

func TestTheNativeCacheRemainsExclusiveAfterRemovingTheLockFile(t *testing.T) {
	root := filepath.Join(t.TempDir(), "native")
	options := media.Options{NativeCacheRoot: root}
	first, err := openCacheDirectory(options)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(first.close)
	if err := os.Remove(filepath.Join(root, nativeCacheLock)); err != nil {
		t.Fatal(err)
	}
	second, err := openCacheDirectory(options)
	if err == nil {
		second.close()
		t.Fatal("a second owner opened the active cache directory")
	}
	if err := first.check(); err != nil {
		t.Fatalf("the active owner lost access: %v", err)
	}
	first.close()
	second, err = openCacheDirectory(options)
	if err != nil {
		t.Fatalf("the directory could not be reopened after release: %v", err)
	}
	second.close()
}

func TestTheRunningCacheRechecksTheMarkerOnHitsAndBeforePublication(t *testing.T) {
	f := newVodFixture(t)
	root := filepath.Join(t.TempDir(), "native")
	c := testCache(t, f.fixture, root, 0)
	marker := filepath.Join(root, nativeCacheMarker)
	invalid := []byte(strings.ToUpper(nativeCacheMarkerText))
	var builds atomic.Int32
	request := simple(hashOf(1), "warmed", &builds)
	handle, err := c.get(t.Context(), request)
	if err != nil {
		t.Fatal(err)
	}
	handle.Close()

	t.Run("cache hit", func(t *testing.T) {
		if err := os.WriteFile(marker, invalid, 0600); err != nil {
			t.Fatal(err)
		}
		handle, err := c.get(t.Context(), request)
		if handle != nil {
			handle.Close()
		}
		if errMessage(err) != messageCacheOwnership {
			t.Errorf("a cache hit accepted a marker with invalid content: %v", err)
		}
	})
	t.Run("publication", func(t *testing.T) {
		if err := os.WriteFile(marker, []byte(nativeCacheMarkerText), 0600); err != nil {
			t.Fatal(err)
		}
		build := func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error {
			if _, err := partial.WriteString("segment"); err != nil {
				return err
			}
			return os.WriteFile(marker, invalid, 0600)
		}
		handle, err := c.get(t.Context(), cacheRequest{hash: hashOf(2), extension: "ts", estimate: 1 << 20, build: build})
		if handle != nil {
			handle.Close()
		}
		if errMessage(err) != messageCacheOwnership {
			t.Errorf("publication accepted a marker with invalid content: %v", err)
		}
		if _, err := os.Stat(filepath.Join(root, hashOf(2)+".ts")); !os.IsNotExist(err) {
			t.Errorf("the segment was published: %v", err)
		}
	})
}
