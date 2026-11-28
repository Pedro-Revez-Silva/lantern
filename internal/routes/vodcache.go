package routes

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

const (
	nativeCacheMarker        = ".lanternd-playback-cache-v1"
	nativeCacheMarkerText    = "lanternd-playback-cache-v1\n"
	nativeCacheLock          = ".lanternd.lock"
	messageCacheOwnership    = "Playback cache ownership could not be verified."
	messageCacheReclaim      = "Playback cache space could not be reclaimed."
	messageCacheBusy         = "Playback cache is busy. Try a lower quality or retry shortly."
	messageCacheIdentity     = "Invalid playback cache identity."
	messageCacheAllowance    = "The generated playback segment exceeded its cache allowance."
	messageRequestCancelled  = "Playback request was cancelled."
	defaultPlaybackCacheSize = 2 * 1024 * 1024 * 1024
)

var (
	cacheName      = regexp.MustCompile(`^[a-f0-9]{64}\.(?:ts|vtt|mp4|sup)$`)
	partialName    = regexp.MustCompile(`^\.part-[a-f0-9]{32}\.(?:ts|vtt|mp4|sup)$`)
	cacheHash      = regexp.MustCompile(`^[a-f0-9]{64}$`)
	cacheExtension = []string{"ts", "vtt", "mp4", "sup"}
)

type fileIdentity struct {
	dev, ino uint64
}

func identityOf(info syscall.Stat_t) fileIdentity {
	return fileIdentity{uint64(info.Dev), info.Ino}
}

type cacheDirectory struct {
	physical string
	using    sync.RWMutex
	fd       int
	lock     int
}

var errCacheReleased = errors.New("the native playback cache was released")

func (d *cacheDirectory) held() (int, func(), error) {
	d.using.RLock()
	if d.fd < 0 {
		d.using.RUnlock()
		return -1, nil, errCacheReleased
	}
	return d.fd, d.using.RUnlock, nil
}

func (d *cacheDirectory) openat(name string, flags int, mode uint32) (int, error) {
	fd, done, err := d.held()
	if err != nil {
		return -1, err
	}
	defer done()
	return unix.Openat(fd, name, flags, mode)
}

func (d *cacheDirectory) unlink(name string) error {
	fd, done, err := d.held()
	if err != nil {
		return err
	}
	defer done()
	return unix.Unlinkat(fd, name, 0)
}

func (d *cacheDirectory) rename(from, to string) error {
	fd, done, err := d.held()
	if err != nil {
		return err
	}
	defer done()
	return unix.Renameat(fd, from, fd, to)
}

func separateFrom(path string, roots []media.SeparateRoot) error {
	for _, root := range roots {
		if media.Overlapping(root.Path, path) {
			return fmt.Errorf("the native playback cache %s must be separate from %s (%s)", path, root.Setting, root.Path)
		}
	}
	return nil
}

func openCacheDirectory(options media.Options) (*cacheDirectory, error) {
	root := options.NativePlaybackCacheRoot()
	if strings.ContainsRune(root, 0) || !filepath.IsAbs(root) {
		return nil, errors.New("LANTERN_NATIVE_PLAYBACK_CACHE_ROOT must be an absolute path")
	}
	root = filepath.Clean(root)
	separate := options.NativeCacheSeparateFrom()
	if err := separateFrom(root, separate); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, fmt.Errorf("the native playback cache %s could not be created: %w", root, err)
	}
	fd, err := unix.Open(root, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("the native playback cache %s could not be opened: %w", root, err)
	}
	d := &cacheDirectory{fd: fd, lock: -1}
	if err := d.claim(separate); err != nil {
		d.close()
		return nil, err
	}
	return d, nil
}

func (d *cacheDirectory) claim(separate []media.SeparateRoot) error {
	physical, err := d.location()
	if err != nil {
		return err
	}
	if err := separateFrom(physical, separate); err != nil {
		return err
	}
	d.physical = physical
	if err := lockCache(d.fd, physical); err != nil {
		return err
	}
	lock, err := d.openat(nativeCacheLock, unix.O_RDWR|unix.O_CREAT|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("the native playback cache lock in %s could not be opened: %w", physical, err)
	}
	d.lock = lock
	if err := lockCache(lock, physical); err != nil {
		return err
	}
	names, err := d.names()
	if err != nil {
		return err
	}
	if !slices.Contains(names, nativeCacheMarker) {
		for _, name := range names {
			if name != nativeCacheLock {
				return fmt.Errorf("the native playback cache %s is not empty and carries no lanternd marker", physical)
			}
		}
		if err := d.writeMarker(); err != nil {
			return err
		}
	}
	if !d.markerVerified() {
		return fmt.Errorf("the native playback cache marker in %s could not be verified", physical)
	}
	return nil
}

func lockCache(fd int, path string) error {
	err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(err, unix.EWOULDBLOCK) {
		return fmt.Errorf("another process holds the native playback cache lock in %s", path)
	}
	if err != nil {
		return fmt.Errorf("the native playback cache lock in %s could not be taken: %w", path, err)
	}
	return nil
}

func (d *cacheDirectory) location() (string, error) {
	fd, done, err := d.held()
	if err != nil {
		return "", err
	}
	defer done()
	physical, err := os.Readlink("/proc/self/fd/" + strconv.Itoa(fd))
	if err != nil || !filepath.IsAbs(physical) || strings.HasSuffix(physical, " (deleted)") {
		return "", fmt.Errorf("the native playback cache directory has no location: %v", err)
	}
	return physical, nil
}

func (d *cacheDirectory) names() ([]string, error) {
	listing, err := d.openat(".", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	dir := os.NewFile(uintptr(listing), d.physical)
	names, err := dir.Readdirnames(-1)
	if closeErr := dir.Close(); err == nil {
		err = closeErr
	}
	return names, err
}

func (d *cacheDirectory) writeMarker() error {
	fd, err := d.openat(nativeCacheMarker, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("the native playback cache marker could not be created: %w", err)
	}
	marker := os.NewFile(uintptr(fd), nativeCacheMarker)
	_, err = marker.WriteString(nativeCacheMarkerText)
	if closeErr := marker.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return fmt.Errorf("the native playback cache marker could not be written: %w", err)
	}
	return nil
}

func (d *cacheDirectory) markerVerified() bool {
	file, info, err := d.open(nativeCacheMarker)
	if err != nil {
		return false
	}
	defer file.Close()
	if info.Size != int64(len(nativeCacheMarkerText)) {
		return false
	}
	content := make([]byte, info.Size)
	n, _ := file.ReadAt(content, 0)
	return n == len(content) && string(content) == nativeCacheMarkerText
}

func (d *cacheDirectory) check() error {
	fd, done, err := d.held()
	if err != nil {
		return cacheFail(503, messageCacheOwnership)
	}
	var info unix.Stat_t
	err = unix.Fstat(fd, &info)
	done()
	if err != nil || info.Nlink == 0 {
		return cacheFail(503, messageCacheOwnership)
	}
	if physical, err := d.location(); err != nil || physical != d.physical {
		return cacheFail(503, messageCacheOwnership)
	}
	if marker, err := d.stat(nativeCacheMarker); err != nil || marker.Mode&unix.S_IFMT != unix.S_IFREG {
		return cacheFail(503, messageCacheOwnership)
	}
	return nil
}

func (d *cacheDirectory) stat(name string) (unix.Stat_t, error) {
	var info unix.Stat_t
	fd, done, err := d.held()
	if err != nil {
		return info, err
	}
	defer done()
	err = unix.Fstatat(fd, name, &info, unix.AT_SYMLINK_NOFOLLOW)
	return info, err
}

func (d *cacheDirectory) identityAt(name string) (fileIdentity, bool) {
	info, err := d.stat(name)
	if err != nil || info.Mode&unix.S_IFMT != unix.S_IFREG {
		return fileIdentity{}, false
	}
	return fileIdentity{info.Dev, info.Ino}, true
}

func (d *cacheDirectory) open(name string) (*os.File, syscall.Stat_t, error) {
	var info syscall.Stat_t
	fd, done, err := d.held()
	if err != nil {
		return nil, info, err
	}
	defer done()
	file, err := media.OpenForServing(media.Options{}, nil, media.DerivedFile{Directory: fd, Name: name})
	if err != nil {
		return nil, info, err
	}
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil {
		file.Close()
		return nil, info, err
	}
	return file, info, nil
}

func (d *cacheDirectory) create(name string) (*os.File, fileIdentity, error) {
	fd, err := d.openat(name, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return nil, fileIdentity{}, err
	}
	file := os.NewFile(uintptr(fd), name)
	var info syscall.Stat_t
	if err := syscall.Fstat(fd, &info); err != nil {
		file.Close()
		_ = d.unlink(name)
		return nil, fileIdentity{}, err
	}
	return file, identityOf(info), nil
}

func (d *cacheDirectory) removeIfSame(name string, id fileIdentity) error {
	current, ok := d.identityAt(name)
	if !ok || current != id {
		return nil
	}
	if err := d.unlink(name); err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	return nil
}

func (d *cacheDirectory) publish(partial, final string, id fileIdentity) error {
	if current, ok := d.identityAt(partial); !ok || current != id {
		return cacheFail(503, messageCacheOwnership)
	}
	if err := d.rename(partial, final); err != nil {
		return cacheFail(503, messageCacheOwnership)
	}
	return nil
}

func (d *cacheDirectory) close() {
	d.using.Lock()
	defer d.using.Unlock()
	if d.lock >= 0 {
		unix.Close(d.lock)
		d.lock = -1
	}
	if d.fd >= 0 {
		unix.Close(d.fd)
		d.fd = -1
	}
}

type cacheEntry struct {
	name    string
	id      fileIdentity
	size    int64
	bytes   int64
	touched time.Time
	readers int
}

type cacheSubscriber struct {
	check   func() error
	refused chan error
}

type cacheWork struct {
	key         string
	done        chan struct{}
	finished    bool
	entry       *cacheEntry
	err         error
	cancel      context.CancelFunc
	subscribers map[*cacheSubscriber]bool
}

type CacheSourceOwner struct {
	Resources []api.ClaimResource
	Verify    func(context.Context) error
}

type playbackCache struct {
	dir        *cacheDirectory
	maximum    int64
	runner     *mediaproc.Runner
	kernel     *api.Kernel
	life       context.Context
	stop       context.CancelFunc
	builds     *api.Tasks
	allocating sync.Mutex

	mu       sync.Mutex
	closed   bool
	entries  map[string]*cacheEntry
	work     map[string]*cacheWork
	reserved int64
	hits     int
	renders  int
}

func openPlaybackCache(options media.Options, maximum int64, runner *mediaproc.Runner, kernel *api.Kernel) (*playbackCache, error) {
	dir, err := openCacheDirectory(options)
	if err != nil {
		return nil, err
	}
	if maximum <= 0 {
		maximum = defaultPlaybackCacheSize
	}
	life, stop := context.WithCancel(kernel.Context())
	c := &playbackCache{dir: dir, maximum: max(65536, maximum), runner: runner, kernel: kernel, life: life, stop: stop, builds: kernel.Tasks(), entries: map[string]*cacheEntry{}, work: map[string]*cacheWork{}}
	if err := c.scan(); err != nil {
		stop()
		dir.close()
		return nil, err
	}
	return c, nil
}

func cacheFail(status int, message string) error { return api.Fail(status, message) }

func blocksOf(info syscall.Stat_t) int64 { return info.Blocks * 512 }

func regularFile(info syscall.Stat_t) bool { return info.Mode&syscall.S_IFMT == syscall.S_IFREG }

func (c *playbackCache) scan() error {
	names, err := c.dir.names()
	if err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, name := range names {
		if partialName.MatchString(name) {
			if err := c.dir.unlink(name); err != nil && !errors.Is(err, unix.ENOENT) {
				return fmt.Errorf("a partial left by an earlier lanternd could not be removed: %w", err)
			}
			continue
		}
		if !cacheName.MatchString(name) {
			continue
		}
		info, err := c.dir.stat(name)
		if err != nil || info.Mode&unix.S_IFMT != unix.S_IFREG {
			continue
		}
		c.entries[name] = &cacheEntry{name: name, id: fileIdentity{info.Dev, info.Ino}, size: info.Size, bytes: info.Blocks * 512, touched: time.Unix(info.Mtim.Sec, info.Mtim.Nsec)}
	}
	return c.evictLocked(0)
}

func (c *playbackCache) evictLocked(required int64) error {
	var used int64
	for _, entry := range c.entries {
		used += entry.bytes
	}
	type keyed struct {
		key   string
		entry *cacheEntry
	}
	var ordered []keyed
	for key, entry := range c.entries {
		ordered = append(ordered, keyed{key, entry})
	}
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].entry.touched.Before(ordered[j].entry.touched) })
	for _, candidate := range ordered {
		if used+c.reserved+required <= c.maximum {
			break
		}
		if candidate.entry.readers > 0 || c.work[candidate.key] != nil {
			continue
		}
		if err := c.dir.removeIfSame(candidate.entry.name, candidate.entry.id); err != nil {
			return cacheFail(503, messageCacheReclaim)
		}
		delete(c.entries, candidate.key)
		used -= candidate.entry.bytes
	}
	if used+c.reserved+required > c.maximum {
		return cacheFail(503, messageCacheBusy)
	}
	return nil
}

func randomID() string {
	raw := make([]byte, 16)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

type cacheBuild func(ctx context.Context, slot *mediaproc.Slot, partial *os.File) error

type cacheRequest struct {
	hash      string
	extension string
	estimate  float64
	build     cacheBuild
	owner     *CacheSourceOwner
	check     func() error
	pin       func() func()
}

type cacheHandle struct {
	cache *playbackCache
	entry *cacheEntry
	file  *os.File
	info  syscall.Stat_t
	once  sync.Once
}

func (h *cacheHandle) body() *fileBody {
	return &fileBody{file: h.file, identity: h.info, end: h.info.Size}
}

func (h *cacheHandle) Close() error {
	err := error(nil)
	h.once.Do(func() {
		h.cache.mu.Lock()
		h.entry.readers--
		h.cache.mu.Unlock()
		err = h.file.Close()
	})
	return err
}

func (c *playbackCache) openHandle(entry *cacheEntry) (*cacheHandle, bool) {
	file, info, err := c.dir.open(entry.name)
	if err != nil {
		return nil, false
	}
	if identityOf(info) != entry.id || info.Size != entry.size {
		file.Close()
		return nil, false
	}
	return &cacheHandle{cache: c, entry: entry, file: file, info: info}, true
}

func (c *playbackCache) dropReader(key string, entry *cacheEntry) {
	c.mu.Lock()
	entry.readers--
	if c.entries[key] == entry {
		delete(c.entries, key)
	}
	c.mu.Unlock()
}

func (c *playbackCache) handOff(handle *cacheHandle, request cacheRequest) (*cacheHandle, error) {
	if request.check != nil {
		if err := request.check(); err != nil {
			handle.Close()
			return nil, err
		}
	}
	return handle, nil
}

func (c *playbackCache) get(ctx context.Context, request cacheRequest) (*cacheHandle, error) {
	if !cacheHash.MatchString(request.hash) || !slices.Contains(cacheExtension, request.extension) {
		return nil, cacheFail(400, messageCacheIdentity)
	}
	if err := c.dir.check(); err != nil {
		return nil, err
	}
	key := request.hash + "." + request.extension
	checked := false
	for {
		c.mu.Lock()
		if c.closed {
			c.mu.Unlock()
			return nil, cacheFail(499, messageRequestCancelled)
		}
		if entry := c.entries[key]; entry != nil {
			entry.readers++
			c.mu.Unlock()
			handle, ok := c.openHandle(entry)
			if !ok {
				c.dropReader(key, entry)
				continue
			}
			c.mu.Lock()
			entry.touched = time.Now()
			c.hits++
			c.mu.Unlock()
			return c.handOff(handle, request)
		}
		if work := c.work[key]; work != nil {
			subscriber := c.joinLocked(work, request)
			c.mu.Unlock()
			return c.wait(ctx, work, subscriber, request)
		}
		if !checked {
			c.mu.Unlock()
			if request.check != nil {
				if err := request.check(); err != nil {
					return nil, err
				}
			}
			checked = true
			continue
		}
		work, err := c.startLocked(key, request)
		if err != nil {
			c.mu.Unlock()
			return nil, err
		}
		subscriber := c.joinLocked(work, request)
		c.mu.Unlock()
		return c.wait(ctx, work, subscriber, request)
	}
}

func (c *playbackCache) joinLocked(work *cacheWork, request cacheRequest) *cacheSubscriber {
	subscriber := &cacheSubscriber{check: request.check, refused: make(chan error, 1)}
	work.subscribers[subscriber] = true
	return subscriber
}

func (c *playbackCache) leaveLocked(work *cacheWork, subscriber *cacheSubscriber) {
	if !work.subscribers[subscriber] {
		return
	}
	delete(work.subscribers, subscriber)
	if work.finished {
		if work.entry != nil {
			work.entry.readers--
		}
		return
	}
	if len(work.subscribers) == 0 {
		work.cancel()
		if c.work[work.key] == work {
			delete(c.work, work.key)
		}
	}
}

func (c *playbackCache) refuseLocked(work *cacheWork, subscriber *cacheSubscriber, err error) {
	if !work.subscribers[subscriber] {
		return
	}
	subscriber.refused <- err
	c.leaveLocked(work, subscriber)
}

func (c *playbackCache) wait(ctx context.Context, work *cacheWork, subscriber *cacheSubscriber, request cacheRequest) (*cacheHandle, error) {
	select {
	case <-work.done:
	case err := <-subscriber.refused:
		return nil, err
	case <-ctx.Done():
	}
	c.mu.Lock()
	if !work.subscribers[subscriber] {
		c.mu.Unlock()
		return nil, c.refusal(subscriber)
	}
	if ctx.Err() != nil || !work.finished {
		c.leaveLocked(work, subscriber)
		c.mu.Unlock()
		return nil, cacheFail(499, messageRequestCancelled)
	}
	delete(work.subscribers, subscriber)
	entry, err := work.entry, work.err
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	handle, ok := c.openHandle(entry)
	if !ok {
		c.dropReader(work.key, entry)
		return nil, cacheFail(503, messageCacheOwnership)
	}
	return c.handOff(handle, request)
}

func (c *playbackCache) refusal(subscriber *cacheSubscriber) error {
	select {
	case err := <-subscriber.refused:
		return err
	default:
		return cacheFail(499, messageRequestCancelled)
	}
}

func (c *playbackCache) startLocked(key string, request cacheRequest) (*cacheWork, error) {
	ctx, cancel := context.WithCancel(c.life)
	work := &cacheWork{key: key, done: make(chan struct{}), cancel: cancel, subscribers: map[*cacheSubscriber]bool{}}
	c.work[key] = work
	release := func() {}
	if request.pin != nil {
		release = request.pin()
	}
	if !c.builds.Go(func() {
		entry, reserved, err := c.render(ctx, work, request)
		release()
		c.mu.Lock()
		c.reserved -= reserved
		if err == nil {
			c.entries[key] = entry
			c.renders++
			entry.readers += len(work.subscribers)
		}
		work.entry, work.err, work.finished = entry, err, true
		if c.work[key] == work {
			delete(c.work, key)
		}
		close(work.done)
		c.mu.Unlock()
		cancel()
	}) {
		delete(c.work, key)
		cancel()
		release()
		return nil, cacheFail(499, messageServerStopping)
	}
	return work, nil
}

func (c *playbackCache) checkedClaim(ctx context.Context, claim *api.Claim) error {
	if claim == nil {
		return nil
	}
	if claim.Lost() {
		return api.Fail(409, "Media operation protection was lost. Nothing further may be committed.")
	}
	return c.kernel.BackgroundRead(ctx, claim.CheckBackground)
}

func (c *playbackCache) verifyOwner(ctx context.Context, request cacheRequest, claim *api.Claim) error {
	if ctx.Err() != nil {
		return cacheFail(499, messageRequestCancelled)
	}
	if err := c.checkedClaim(ctx, claim); err != nil {
		return err
	}
	if request.owner != nil {
		return request.owner.Verify(ctx)
	}
	return nil
}

func (c *playbackCache) render(ctx context.Context, work *cacheWork, request cacheRequest) (entry *cacheEntry, reserved int64, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			entry, err = nil, fmt.Errorf("a playback cache build panicked: %v", recovered)
		}
	}()
	var claim *api.Claim
	if request.owner != nil {
		if claim, err = c.kernel.AcquireIOClaim(ctx, "cache", request.owner.Resources); err != nil {
			return nil, 0, err
		}
		defer claim.Release()
		var cancel context.CancelFunc
		ctx, cancel = c.kernel.WithCancellation(ctx, claim.Context())
		defer cancel()
	}
	slot, err := c.runner.Acquire(ctx)
	if err != nil {
		return nil, 0, mapped(err)
	}
	defer slot.Release()
	c.mu.Lock()
	subscribers := make([]*cacheSubscriber, 0, len(work.subscribers))
	for subscriber := range work.subscribers {
		subscribers = append(subscribers, subscriber)
	}
	c.mu.Unlock()
	for _, subscriber := range subscribers {
		if subscriber.check == nil {
			continue
		}
		if err := subscriber.check(); err != nil {
			c.mu.Lock()
			c.refuseLocked(work, subscriber, err)
			c.mu.Unlock()
		}
	}
	if err := c.verifyOwner(ctx, request, claim); err != nil {
		return nil, 0, err
	}
	estimate := int64(request.estimate)
	c.allocating.Lock()
	c.mu.Lock()
	err = c.evictLocked(estimate)
	if err == nil {
		c.reserved += estimate
		reserved = estimate
	}
	c.mu.Unlock()
	c.allocating.Unlock()
	if err != nil {
		return nil, 0, err
	}
	partial := ".part-" + randomID() + "." + request.extension
	file, id, err := c.dir.create(partial)
	if err != nil {
		return nil, reserved, cacheFail(503, mediaproc.MessageSegmentNoRoom)
	}
	published := false
	defer func() {
		if file != nil {
			file.Close()
		}
		if !published {
			_ = c.dir.removeIfSame(partial, id)
		}
	}()
	buildErr := request.build(ctx, slot, file)
	var info syscall.Stat_t
	statErr := syscall.Fstat(int(file.Fd()), &info)
	closeErr := file.Close()
	file = nil
	if buildErr != nil {
		return nil, reserved, mapped(buildErr)
	}
	if statErr != nil || closeErr != nil {
		return nil, reserved, cacheFail(503, mediaproc.MessageSegmentNoRoom)
	}
	if !regularFile(info) || identityOf(info) != id || info.Size == 0 || float64(blocksOf(info)) > request.estimate {
		return nil, reserved, cacheFail(503, messageCacheAllowance)
	}
	if err := c.verifyOwner(ctx, request, claim); err != nil {
		return nil, reserved, err
	}
	if err := c.dir.check(); err != nil {
		return nil, reserved, err
	}
	if err := c.dir.publish(partial, work.key, id); err != nil {
		return nil, reserved, err
	}
	published = true
	return &cacheEntry{name: work.key, id: id, size: info.Size, bytes: blocksOf(info), touched: time.Now()}, reserved, nil
}

func (c *playbackCache) shutdown() {
	c.mu.Lock()
	c.closed = true
	for _, work := range c.work {
		work.cancel()
	}
	c.mu.Unlock()
	c.stop()
	c.builds.Wait()
}

func (c *playbackCache) release() {
	c.dir.close()
}

type cacheStats struct {
	Entries, Hits, Renders, Work, Waiters int
	Used, Reserved, Maximum               int64
}

func (c *playbackCache) stats() cacheStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	var used int64
	for _, entry := range c.entries {
		used += entry.bytes
	}
	waiters := 0
	for _, work := range c.work {
		waiters += len(work.subscribers)
	}
	return cacheStats{Entries: len(c.entries), Hits: c.hits, Renders: c.renders, Work: len(c.work), Waiters: waiters, Used: used, Reserved: c.reserved, Maximum: c.maximum}
}
