package routes

import (
	"context"
	"errors"
	"io"
	"math"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/livetv"
	"lantern/internal/mediaproc"
)

var liveArchiveFile = regexp.MustCompile(`^[a-f0-9]{32}-seg0-[0-9]{9}\.ts(?:\.partial)?$`)

type liveArchiveCache struct {
	mu              sync.Mutex
	dir             *cacheDirectory
	reserved, limit int64
	closed          bool
}

func (l *liveRoutes) setupArchive(k *api.Kernel) {
	if tvTimeshiftMinutes(l.env.tv.TimeshiftMinutes) <= 0 {
		return
	}
	l.ensureLiveCache(k)
}

func (l *liveRoutes) ensureLiveCache(k *api.Kernel) {
	l.liveCacheOnce.Do(func() { l.openLiveCache(k) })
}

func (l *liveRoutes) openLiveCache(k *api.Kernel) {
	options := l.env.media
	liveRoot := options.LiveCacheRoot
	if liveRoot == "" {
		liveRoot = ".data/iptv-cache"
	}
	root, err := filepath.Abs(liveRoot + "-lanternd")
	if err != nil {
		return
	}
	options.NativeCacheRoot = root
	cache, err := openCacheDirectory(options)
	if err != nil {
		return
	}
	if err := cleanTVArchiveCache(cache); err != nil {
		cache.close()
		return
	}
	limit := api.Number(l.env.tv.CacheMB) * 1048576
	if limit <= 0 || math.IsInf(limit, 0) || math.IsNaN(limit) {
		limit = 512 * 1048576
	}
	limit = min(float64(math.MaxInt64/2), max(limit, 8*1048576))
	archive := &liveArchiveCache{dir: cache, limit: int64(limit)}
	l.archiveRunner = mediaproc.New(mediaproc.Config{Slots: l.viewers.policy.Limit})
	l.transportRunner = mediaproc.New(mediaproc.Config{Slots: l.viewers.policy.Limit, Live: true})
	k.OnClose(archive.Close)
	k.OnClose(l.archiveRunner.Close)
	k.OnClose(l.transportRunner.Close)
	l.archiveCache.Store(archive)
}

func cleanTVArchiveCache(dir *cacheDirectory) error {
	names, err := dir.names()
	if err != nil {
		return err
	}
	for _, name := range names {
		if name == nativeCacheLock || name == nativeCacheMarker {
			continue
		}
		if !liveArchiveFile.MatchString(name) && !rawCacheDirectory.MatchString(name) {
			return errors.New("the live cache contains unrecognised data")
		}
	}
	for _, name := range names {
		if rawCacheDirectory.MatchString(name) {
			fd, done, err := dir.held()
			if err != nil {
				return err
			}
			err = cleanTransportDirectory(fd, name, nil)
			done()
			if err != nil {
				return err
			}
		} else if name != nativeCacheLock && name != nativeCacheMarker {
			id, ok := dir.identityAt(name)
			if !ok {
				return errors.New("the live cache contains an invalid file")
			}
			if err := dir.removeIfSame(name, id); err != nil {
				return err
			}
		}
	}
	return nil
}

func (c *liveArchiveCache) Close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	if c.reserved == 0 {
		c.dir.close()
	}
}

func (c *liveArchiveCache) reserve(key string, bytes int64, count int) []livetv.ArchiveStorage {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.reserved+bytes*int64(count) > c.limit {
		return nil
	}
	c.reserved += bytes * int64(count)
	storages := make([]livetv.ArchiveStorage, count)
	for index := range count {
		storages[index] = &liveArchiveStorage{cache: c, key: key, reservation: bytes}
		key = newSessionID()
	}
	return storages
}

type liveArchiveStorage struct {
	cache       *liveArchiveCache
	key         string
	reservation int64
	once        sync.Once
}

func (s *liveArchiveStorage) Release() {
	s.once.Do(func() {
		c := s.cache
		c.mu.Lock()
		defer c.mu.Unlock()
		c.reserved -= s.reservation
		if c.closed && c.reserved == 0 {
			c.dir.close()
		}
	})
}

type liveArchiveAsset struct {
	dir               *cacheDirectory
	name              string
	identity          fileIdentity
	size, blocks      int64
	created, modified int64
}

func (a liveArchiveAsset) Bytes() int64  { return a.blocks }
func (a liveArchiveAsset) Remove() error { return a.dir.removeIfSame(a.name, a.identity) }

func (a liveArchiveAsset) Open() (io.ReadCloser, error) {
	if err := a.dir.check(); err != nil {
		return nil, err
	}
	file, info, err := a.dir.open(a.name)
	if err != nil {
		return nil, err
	}
	if identityOf(info) != a.identity || info.Size != a.size || info.Ctim.Nano() != a.created || info.Mtim.Nano() != a.modified {
		file.Close()
		return nil, errors.New("the buffered segment changed")
	}
	return file, nil
}

func (s *liveArchiveStorage) Save(name string, data []byte, check func() error) (livetv.RetainedAsset, error) {
	dir := s.cache.dir
	published := s.key + "-" + name
	if !liveArchiveFile.MatchString(published) || strings.HasSuffix(published, ".partial") {
		return nil, errors.New("invalid buffered segment name")
	}
	if err := dir.check(); err != nil {
		return nil, err
	}
	partial := published + ".partial"
	file, id, err := dir.create(partial)
	if err != nil {
		return nil, err
	}
	defer dir.removeIfSame(partial, id)
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return nil, err
	}
	if err := check(); err != nil {
		return nil, err
	}
	if err := dir.publish(partial, published, id); err != nil {
		return nil, err
	}
	info, err := dir.stat(published)
	if err != nil || (fileIdentity{info.Dev, info.Ino}) != id || info.Size != int64(len(data)) {
		_ = dir.removeIfSame(published, id)
		return nil, errors.New("the buffered segment changed")
	}
	return liveArchiveAsset{dir: dir, name: published, identity: id, size: info.Size, blocks: info.Blocks * 512,
		created: info.Ctim.Nano(), modified: info.Mtim.Nano()}, nil
}

func (l *liveRoutes) checkArchive(ctx context.Context, slot *liveSlot) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	for _, session := range l.viewers.slotViewers(slot) {
		if session.implicit {
			continue
		}
		profile, err := l.authorizeViewer(ctx, session, false)
		if err == nil && profile.AgeLimit == nil {
			return nil
		}
	}
	return livetv.ArchiveIdle()
}

func (l *liveRoutes) startArchive(session *liveSession, profile api.Profile, result livetv.Result, manifest string) {
	minutes := tvTimeshiftMinutes(l.env.tv.TimeshiftMinutes)
	cache := l.archiveCache.Load()
	if minutes <= 0 || session.implicit || profile.AgeLimit != nil || cache == nil {
		return
	}
	slot := session.slot
	r := l.viewers
	r.mu.Lock()
	if slot.shift != nil || slot.transport != nil || slot.ctx.Err() != nil {
		r.mu.Unlock()
		return
	}
	seconds := minutes * 60
	open := func(ctx context.Context, uri string, kind livetv.ArchiveReadKind) (livetv.Result, error) {
		read := func(work context.Context) (livetv.Result, error) {
			return l.provider.Fetch(work, uri, "", func() error { return l.checkArchive(work, slot) })
		}
		if kind == livetv.ArchiveKey {
			return read(ctx)
		}
		return r.pool.Open(ctx, slot.ctx, slot.id, livetv.Resource{Address: uri, Root: kind == livetv.ArchiveRoot}, read)
	}
	var storages []livetv.ArchiveStorage
	archive := livetv.NewProviderRetention(livetv.ProviderArchiveOptions{
		Seconds: seconds, Address: session.source.address, Final: result.Address, Manifest: manifest,
		Read: open, Check: func(ctx context.Context) error { return l.checkArchive(ctx, slot) }, Probe: l.archiveRunner.ProbeProvider,
	}, func(count int) []livetv.ArchiveStorage {
		storages = cache.reserve(slot.id, livetv.ProviderReservation(seconds), count)
		return storages
	})
	slot.shift = &liveArchive{ShiftArchive: archive, seconds: seconds}
	slot.reads++
	r.mu.Unlock()
	if !r.kernel.Go(func(context.Context) {
		defer r.finishSlotRead(slot)
		l.runProviderArchive(slot, archive)
	}) {
		for _, storage := range storages {
			storage.Release()
		}
		r.finishSlotRead(slot)
	}
}

func (l *liveRoutes) runProviderArchive(slot *liveSlot, archive livetv.ProviderRetention) {
	ctx, cancel := context.WithCancel(slot.ctx)
	var checks sync.WaitGroup
	checks.Go(func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if l.checkArchive(ctx, slot) != nil {
					cancel()
					return
				}
			}
		}
	})
	archive.Run(ctx)
	cancel()
	checks.Wait()
}
