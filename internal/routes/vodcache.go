package routes

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
)

const (
	cacheMarker              = ".lantern-playback-cache-v1"
	cacheMarkerText          = "lantern-playback-cache-v1\n"
	messageCacheSeparate     = "Playback cache must be separate from every media root."
	messageCacheNotEmpty     = "Choose an empty playback cache directory or an existing Lantern cache."
	messageCacheOwnership    = "Playback cache ownership could not be verified."
	messageCacheReclaim      = "Playback cache space could not be reclaimed."
	messageCacheBusy         = "Playback cache is busy. Try a lower quality or retry shortly."
	messageCacheIdentity     = "Invalid playback cache identity."
	messageCacheAllowance    = "The generated playback segment exceeded its cache allowance."
	messageRequestCancelled  = "Playback request was cancelled."
	defaultPlaybackCacheSize = 2 * 1024 * 1024 * 1024
	orphanAge                = 24 * time.Hour
)

var (
	cacheName   = regexp.MustCompile(`^[a-f0-9]{64}\.(?:ts|vtt|mp4|sup)$`)
	partialName = regexp.MustCompile(`^\.part-[a-f0-9]{32}\.(?:ts|vtt|mp4|sup)$`)
	cacheHash   = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

type cacheEntry struct {
	path    string
	size    int64
	bytes   int64
	touched time.Time
	readers int
}

type cacheSubscriber struct {
	check  func() error
	refuse func(error)
}

type cacheWork struct {
	done        chan struct{}
	entry       *cacheEntry
	err         error
	cancel      context.CancelFunc
	waiters     int
	subscribers map[*cacheSubscriber]bool
}

type CacheSourceOwner struct {
	Resources []api.ClaimResource
	Verify    func() error
}

type playbackCache struct {
	root       string
	maximum    int64
	options    media.Options
	runner     *mediaproc.Runner
	kernel     *api.Kernel
	allocating sync.Mutex

	mu       sync.Mutex
	ready    bool
	readyErr error
	entries  map[string]*cacheEntry
	work     map[string]*cacheWork
	reserved int64
	orphans  int64
	hits     int
	renders  int
}

func newPlaybackCache(options media.Options, maximum int64, runner *mediaproc.Runner) *playbackCache {
	root := options.PlaybackCacheRoot
	if root == "" {
		root = ".data/playback-cache"
	}
	if maximum <= 0 {
		maximum = defaultPlaybackCacheSize
	}
	return &playbackCache{root: filepath.Clean(root), maximum: max(65536, maximum), options: options, runner: runner, entries: map[string]*cacheEntry{}, work: map[string]*cacheWork{}}
}

func cacheFail(status int, message string) error { return api.Fail(status, message) }

func (c *playbackCache) attach(kernel *api.Kernel) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.kernel == nil {
		c.kernel = kernel
	}
}

func (c *playbackCache) safe() error {
	actual, err := media.Realpath(c.root)
	if err != nil {
		return err
	}
	sources := c.options.MediaRoots()
	if c.options.RecordingsRoot != "" {
		sources = append(sources, c.options.RecordingsRoot)
	}
	for _, source := range sources {
		physical, err := media.Realpath(source)
		if err != nil {
			physical, _ = filepath.Abs(source)
		}
		if media.Inside(physical, actual) || media.Inside(actual, physical) {
			return cacheFail(503, messageCacheSeparate)
		}
	}
	return nil
}

func blocksOf(info syscall.Stat_t) int64 { return info.Blocks * 512 }

func lstatPath(path string) (syscall.Stat_t, error) {
	var info syscall.Stat_t
	err := syscall.Lstat(path, &info)
	return info, err
}

func regularFile(info syscall.Stat_t) bool { return info.Mode&syscall.S_IFMT == syscall.S_IFREG }

func (c *playbackCache) initialise() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.ready || c.readyErr != nil {
		return c.readyErr
	}
	c.readyErr = c.scan()
	c.ready = c.readyErr == nil
	return c.readyErr
}

func (c *playbackCache) scan() error {
	if err := os.MkdirAll(c.root, 0o700); err != nil {
		return err
	}
	if err := c.safe(); err != nil {
		return err
	}
	marker := filepath.Join(c.root, cacheMarker)
	entries, err := os.ReadDir(c.root)
	if err != nil {
		return err
	}
	hasMarker := false
	for _, entry := range entries {
		hasMarker = hasMarker || entry.Name() == cacheMarker
	}
	if !hasMarker {
		if len(entries) > 0 {
			return cacheFail(503, messageCacheNotEmpty)
		}
		file, err := os.OpenFile(marker, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
		if err == nil {
			_, err = file.WriteString(cacheMarkerText)
			file.Close()
		}
		if err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	content, err := readNoFollow(marker, 64)
	if err != nil || string(content) != cacheMarkerText {
		return cacheFail(503, messageCacheOwnership)
	}
	for _, entry := range entries {
		name := entry.Name()
		path := filepath.Join(c.root, name)
		if partialName.MatchString(name) {
			info, err := lstatPath(path)
			if err != nil || !regularFile(info) {
				continue
			}
			if time.Since(time.Unix(info.Mtim.Sec, info.Mtim.Nsec)) > orphanAge {
				if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
					return err
				}
			} else {
				c.orphans += blocksOf(info)
			}
			continue
		}
		if !cacheName.MatchString(name) {
			continue
		}
		info, err := lstatPath(path)
		if err != nil || !regularFile(info) {
			continue
		}
		c.entries[name] = &cacheEntry{path: path, size: info.Size, bytes: blocksOf(info), touched: time.Unix(info.Mtim.Sec, info.Mtim.Nsec)}
	}
	return c.evictLocked(0)
}

func readNoFollow(path string, limit int64) ([]byte, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var info syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil || !regularFile(info) || info.Size > limit {
		return nil, errors.New("not a small regular file")
	}
	content := make([]byte, info.Size)
	n, err := file.ReadAt(content, 0)
	if err != nil && n != len(content) {
		return nil, err
	}
	return content, nil
}

func (c *playbackCache) evictLocked(required int64) error {
	if err := c.safe(); err != nil {
		return err
	}
	used := c.orphans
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
		if err := os.Remove(candidate.entry.path); err != nil && !os.IsNotExist(err) {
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

type cacheBuild func(ctx context.Context, slot *mediaproc.Slot, partial *os.File, path string) error

type cacheRequest struct {
	hash      string
	extension string
	estimate  float64
	build     cacheBuild
	owner     *CacheSourceOwner
	check     func() error
}

func (c *playbackCache) get(ctx context.Context, request cacheRequest) (*cacheEntry, error) {
	if err := c.initialise(); err != nil {
		return nil, err
	}
	if err := c.safe(); err != nil {
		return nil, err
	}
	if !cacheHash.MatchString(request.hash) {
		return nil, cacheFail(400, messageCacheIdentity)
	}
	key := request.hash + "." + request.extension
	c.mu.Lock()
	if entry := c.entries[key]; entry != nil {
		entry.readers++
		c.mu.Unlock()
		info, err := lstatPath(entry.path)
		c.mu.Lock()
		if err == nil && regularFile(info) && info.Size == entry.size {
			entry.touched = time.Now()
			c.hits++
			c.mu.Unlock()
			return entry, nil
		}
		entry.readers--
		if c.entries[key] == entry {
			delete(c.entries, key)
		}
	}
	c.mu.Unlock()
	if request.check != nil {
		if err := request.check(); err != nil {
			return nil, err
		}
	}
	c.mu.Lock()
	work := c.work[key]
	if work == nil {
		var err error
		if work, err = c.startWork(key, request); err != nil {
			c.mu.Unlock()
			return nil, err
		}
	}
	work.waiters++
	refused := make(chan error, 1)
	subscriber := &cacheSubscriber{check: request.check}
	cancelled := false
	leave := func() {
		if cancelled {
			return
		}
		cancelled = true
		work.waiters--
		delete(work.subscribers, subscriber)
		if work.waiters == 0 {
			work.cancel()
		}
	}
	subscriber.refuse = func(err error) {
		leave()
		select {
		case refused <- err:
		default:
		}
	}
	work.subscribers[subscriber] = true
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(work.subscribers, subscriber)
		if !cancelled {
			work.waiters--
		}
		if work.waiters == 0 && c.work[key] == work {
			delete(c.work, key)
		}
		c.mu.Unlock()
	}()
	select {
	case <-work.done:
		if work.err != nil {
			return nil, work.err
		}
		c.mu.Lock()
		work.entry.readers++
		c.mu.Unlock()
		return work.entry, nil
	case err := <-refused:
		return nil, err
	case <-ctx.Done():
		c.mu.Lock()
		subscriber.refuse(cacheFail(499, messageRequestCancelled))
		c.mu.Unlock()
		return nil, cacheFail(499, messageRequestCancelled)
	}
}

func (c *playbackCache) startWork(key string, request cacheRequest) (*cacheWork, error) {
	var claim *api.Claim
	if request.owner != nil {
		var err error
		if claim, err = c.kernel.AcquireClaim(context.Background(), "cache", request.owner.Resources); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	work := &cacheWork{done: make(chan struct{}), cancel: cancel, subscribers: map[*cacheSubscriber]bool{}}
	c.work[key] = work
	partial := filepath.Join(c.root, ".part-"+randomID()+"."+request.extension)
	go func() {
		defer close(work.done)
		if claim != nil {
			go func() {
				select {
				case <-claim.Done():
					cancel()
				case <-work.done:
				}
			}()
		}
		entry, err := c.render(ctx, key, partial, request, claim)
		c.mu.Lock()
		work.entry, work.err = entry, err
		if c.work[key] == work && work.waiters == 0 {
			delete(c.work, key)
		}
		c.mu.Unlock()
		if claim != nil {
			claim.Release()
		}
		cancel()
	}()
	return work, nil
}

func (c *playbackCache) checkedClaim(claim *api.Claim) error {
	if claim == nil {
		return nil
	}
	if claim.Lost() {
		return api.Fail(409, "Media operation protection was lost. Nothing further may be committed.")
	}
	return c.kernel.BackgroundRead(context.Background(), claim.CheckBackground)
}

func (c *playbackCache) render(ctx context.Context, key, partial string, request cacheRequest, claim *api.Claim) (*cacheEntry, error) {
	slot, err := c.runner.Acquire(ctx)
	if err != nil {
		var failure *mediaproc.Failure
		if errors.As(err, &failure) {
			return nil, api.Fail(failure.Status, failure.Message)
		}
		return nil, err
	}
	defer slot.Release()
	c.mu.Lock()
	var subscribers []*cacheSubscriber
	if work := c.work[key]; work != nil {
		for subscriber := range work.subscribers {
			subscribers = append(subscribers, subscriber)
		}
	}
	c.mu.Unlock()
	for _, subscriber := range subscribers {
		if subscriber.check != nil {
			if err := subscriber.check(); err != nil {
				c.mu.Lock()
				subscriber.refuse(err)
				c.mu.Unlock()
			}
		}
	}
	if ctx.Err() != nil {
		return nil, cacheFail(499, messageRequestCancelled)
	}
	if err := c.checkedClaim(claim); err != nil {
		return nil, err
	}
	if request.owner != nil {
		if err := request.owner.Verify(); err != nil {
			return nil, err
		}
	}
	c.allocating.Lock()
	c.mu.Lock()
	err = c.evictLocked(int64(request.estimate))
	if err == nil {
		c.reserved += int64(request.estimate)
	}
	c.mu.Unlock()
	c.allocating.Unlock()
	if err != nil {
		return nil, err
	}
	defer func() {
		c.mu.Lock()
		c.reserved -= int64(request.estimate)
		c.mu.Unlock()
	}()
	file, err := os.OpenFile(partial, os.O_WRONLY|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, cacheFail(503, mediaproc.MessageSegmentNoRoom)
	}
	defer os.Remove(partial)
	buildErr := request.build(ctx, slot, file, partial)
	closeErr := file.Close()
	if buildErr != nil {
		var failure *mediaproc.Failure
		if errors.As(buildErr, &failure) {
			return nil, api.Fail(failure.Status, failure.Message)
		}
		return nil, buildErr
	}
	if closeErr != nil {
		return nil, cacheFail(503, mediaproc.MessageSegmentNoRoom)
	}
	info, err := lstatPath(partial)
	if err != nil || !regularFile(info) || info.Size == 0 || float64(blocksOf(info)) > request.estimate {
		return nil, cacheFail(503, messageCacheAllowance)
	}
	if ctx.Err() != nil {
		return nil, cacheFail(499, messageRequestCancelled)
	}
	if err := c.checkedClaim(claim); err != nil {
		return nil, err
	}
	if request.owner != nil {
		if err := request.owner.Verify(); err != nil {
			return nil, err
		}
	}
	final := filepath.Join(c.root, key)
	if err := os.Rename(partial, final); err != nil {
		return nil, err
	}
	entry := &cacheEntry{path: final, size: info.Size, bytes: blocksOf(info), touched: time.Now()}
	c.mu.Lock()
	c.entries[key] = entry
	c.renders++
	c.mu.Unlock()
	return entry, nil
}

func (c *playbackCache) releaseEntry(entry *cacheEntry) {
	c.mu.Lock()
	entry.readers--
	c.mu.Unlock()
}

func (c *playbackCache) touch(entry *cacheEntry) {
	c.mu.Lock()
	entry.touched = time.Now()
	c.mu.Unlock()
}

func (c *playbackCache) openEntry(entry *cacheEntry) (*fileBody, error) {
	file, err := os.OpenFile(entry.path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, api.Fail(409, messageFileChanged)
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil || !regularFile(info) {
		file.Close()
		return nil, api.Fail(409, messageFileChanged)
	}
	return &fileBody{file: file, identity: info, end: info.Size}, nil
}

type cacheStats struct {
	Entries, Hits, Renders, Work, Waiters int
	Used, Reserved, Maximum               int64
}

func (c *playbackCache) stats() cacheStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	used := c.orphans
	for _, entry := range c.entries {
		used += entry.bytes
	}
	waiters := 0
	for _, work := range c.work {
		waiters += work.waiters
	}
	return cacheStats{Entries: len(c.entries), Hits: c.hits, Renders: c.renders, Work: len(c.work), Waiters: waiters, Used: used, Reserved: c.reserved, Maximum: c.maximum}
}
