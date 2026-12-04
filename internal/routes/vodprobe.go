package routes

import (
	"context"
	"errors"
	"os"
	"slices"
	"sync"
	"syscall"
	"time"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/store"
	"lantern/internal/vod"
)

const (
	messageSourceChanged = "The source file changed. Reopen the player."
	sharedProbeLimit     = 128
	probeTimeout         = 15 * time.Second
	probeOutput          = 2_000_000
)

type sourceRef struct {
	fileID    string
	libraryID string
	rowPath   string
	path      string
	identity  syscall.Stat_t
	expected  *playbackExpectation
	reviewed  *vodRangeSource
	part      *partBinding
	sidecars  []ownedSidecar
}

func (ref sourceRef) scope() api.ClaimResource {
	return api.FileScope(ref.fileID, ref.libraryID, uint64(ref.identity.Dev), ref.identity.Ino)
}

func (ref sourceRef) ownerScope() []api.ClaimResource {
	resources := []api.ClaimResource{ref.scope()}
	for _, sidecar := range ref.sidecars {
		resources = append(resources, ref.sidecarScope(sidecar.id, sidecar.identity))
	}
	return resources
}

func (ref sourceRef) sidecarScope(id string, identity syscall.Stat_t) api.ClaimResource {
	return api.FileScope("subtitle:"+id, ref.libraryID, uint64(identity.Dev), identity.Ino)
}

func mapped(err error) error {
	var process *mediaproc.Failure
	if errors.As(err, &process) {
		return api.Fail(process.Status, process.Message)
	}
	var decided *vod.Failure
	if errors.As(err, &decided) && decided.Status != 500 {
		return api.Fail(decided.Status, decided.Message)
	}
	return err
}

func sameLibrary(value store.Value, library string) bool {
	if value.IsNull() {
		return library == ""
	}
	text, ok := value.Text()
	return ok && library != "" && text == library
}

func (v vodRoutes) verifySource(q media.DB, ref sourceRef) error {
	file, err := firstRow(q, "SELECT path,library_id FROM files WHERE id=? AND present=1", ref.fileID)
	if err != nil {
		return err
	}
	if file == nil || !jsEqual(file["path"], ref.rowPath) || !sameLibrary(file["library_id"], ref.libraryID) {
		return api.Fail(409, messageSourceChanged)
	}
	resolver := media.NewPointResolver(v.media, q)
	path, err := resolver.MediaPath(ref.rowPath)
	if err != nil || path != ref.path {
		return api.Fail(409, messageSourceChanged)
	}
	now, err := statPath(ref.path)
	if err != nil || !sameReadIdentity(ref.identity, now) {
		return api.Fail(409, messageSourceChanged)
	}
	var allowed bool
	if ref.part != nil {
		set, member, err := checkPartRef(q, ref)
		if err != nil {
			return err
		}
		allowed, err = resolver.ReviewedPartAllowed(set, member, now)
		if err != nil {
			return err
		}
	} else if ref.reviewed != nil {
		row, err := checkRangeRows(q, ref)
		if err != nil {
			return err
		}
		allowed, err = resolver.ReviewedRangeAllowed(row, ref.path, now)
		if err != nil {
			return err
		}
	} else {
		allowed, err = resolver.WholeFileAllowed(ref.fileID, ref.path)
	}
	if err != nil {
		return err
	}
	if !allowed {
		return api.Fail(409, messageSourceChanged)
	}
	return nil
}

func (v vodRoutes) openSource(ctx context.Context, kernel *api.Kernel, ref sourceRef) (*os.File, error) {
	var file *os.File
	err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		opened, err := media.OpenForServing(v.media, b, media.LibraryFile(ref.rowPath))
		if err != nil {
			return api.Fail(409, messageSourceChanged)
		}
		file = opened
		return nil
	})
	if err != nil {
		if file != nil {
			file.Close()
		}
		return nil, err
	}
	var info syscall.Stat_t
	if err := syscall.Fstat(int(file.Fd()), &info); err != nil || !sameReadIdentity(ref.identity, info) {
		file.Close()
		return nil, api.Fail(409, messageSourceChanged)
	}
	return file, nil
}

func (v vodRoutes) metadataProcessContext(ctx context.Context, kernel *api.Kernel, ref sourceRef, args []string, maximum int, check func() bool, strict bool) ([]byte, error) {
	if check != nil && !check() {
		return nil, api.Fail(499, messageReadStopped)
	}
	ctx, stop := kernel.WithCancellation(ctx, v.life)
	defer stop()
	claim, err := kernel.AcquireIOClaim(ctx, "cache", []api.ClaimResource{ref.scope()})
	if err != nil {
		return nil, err
	}
	defer claim.Release()
	ctx, cancel := kernel.WithCancellation(ctx, claim.Context())
	defer cancel()
	slot, err := v.runner.Acquire(ctx)
	if err != nil {
		return nil, mapped(err)
	}
	defer slot.Release()
	if err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		if err := claim.CheckBackground(b); err != nil {
			return err
		}
		return v.verifySource(b, ref)
	}); err != nil {
		return nil, err
	}
	file, err := v.openSource(ctx, kernel, ref)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	probeArgs, err := vod.FFprobeArgs(args)
	if err != nil {
		return nil, err
	}
	if check != nil && !check() {
		return nil, api.Fail(499, messageReadStopped)
	}
	job := mediaproc.Job{Program: mediaproc.FFprobe, Args: probeArgs, Inputs: []mediaproc.Input{mediaproc.Source(file)}, Timeout: probeTimeout, MaxOutput: maximum}
	if strict {
		job.CheckDiagnostics = vod.RejectFinalPictureDiagnostics
	}
	output, err := v.runner.Run(ctx, slot, job)
	if err != nil {
		return nil, mapped(err)
	}
	return []byte(output), nil
}

type preparationWaiter struct{ context.Context }

type vodPreparation struct {
	cancel  context.CancelFunc
	waiters map[*preparationWaiter]bool
}

func newVODPreparation(cancel context.CancelFunc) vodPreparation {
	return vodPreparation{cancel: cancel, waiters: map[*preparationWaiter]bool{}}
}

func (p *vodPreparation) join(ctx context.Context) *preparationWaiter {
	waiter := &preparationWaiter{ctx}
	p.waiters[waiter] = true
	return waiter
}

func (p *vodPreparation) wanted() bool {
	for waiter := range p.waiters {
		if waiter.Err() == nil {
			return true
		}
	}
	return false
}

type shared[T any] struct {
	vodPreparation
	done  chan struct{}
	value T
	err   error
}

type sharedResults[T any] struct {
	life    context.Context
	run     func(func()) bool
	mu      sync.Mutex
	order   []string
	results map[string]*shared[T]
}

func newSharedResults[T any](life context.Context, run func(func()) bool) *sharedResults[T] {
	return &sharedResults[T]{life: life, run: run, results: map[string]*shared[T]{}}
}

func (s *sharedResults[T]) retireLocked(key string, result *shared[T]) {
	if s.results[key] != result {
		return
	}
	delete(s.results, key)
	if i := slices.Index(s.order, key); i >= 0 {
		s.order = slices.Delete(s.order, i, i+1)
	}
}

func (s *sharedResults[T]) wantedLocked(key string, result *shared[T]) bool {
	if result.wanted() {
		return true
	}
	result.cancel()
	s.retireLocked(key, result)
	return false
}

func (s *sharedResults[T]) await(ctx context.Context, key string, compute func(context.Context, func() bool) (T, error)) (T, error) {
	var empty T
	s.mu.Lock()
	if ctx.Err() != nil {
		s.mu.Unlock()
		return empty, api.Fail(499, messageReadStopped)
	}
	result := s.results[key]
	if result == nil {
		if len(s.order) >= sharedProbeLimit {
			delete(s.results, s.order[0])
			s.order = s.order[1:]
		}
		work, cancel := context.WithCancel(s.life)
		result = &shared[T]{vodPreparation: newVODPreparation(cancel), done: make(chan struct{})}
		s.results[key] = result
		s.order = append(s.order, key)
		check := func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return work.Err() == nil && s.wantedLocked(key, result)
		}
		if !s.run(func() {
			defer cancel()
			value, err := compute(work, check)
			s.mu.Lock()
			defer s.mu.Unlock()
			if err != nil || work.Err() != nil {
				s.retireLocked(key, result)
			}
			result.value, result.err, result.cancel = value, err, nil
			close(result.done)
		}) {
			cancel()
			s.retireLocked(key, result)
			s.mu.Unlock()
			return empty, api.Fail(499, messageServerStopping)
		}
	}
	if result.cancel == nil {
		s.mu.Unlock()
		return result.value, result.err
	}
	waiter := result.join(ctx)
	s.mu.Unlock()

	select {
	case <-result.done:
	case <-ctx.Done():
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(result.waiters, waiter)
	if result.cancel != nil {
		s.wantedLocked(key, result)
	}
	if ctx.Err() != nil {
		return empty, api.Fail(499, messageReadStopped)
	}
	return result.value, result.err
}

type vodProbes struct {
	metadata *sharedResults[any]
	clocks   *sharedResults[vod.Clock]
}

func newVodProbes(life context.Context, run func(func()) bool) *vodProbes {
	return &vodProbes{metadata: newSharedResults[any](life, run), clocks: newSharedResults[vod.Clock](life, run)}
}

func (v vodRoutes) probe(kernel *api.Kernel, ref sourceRef, key string) (any, error) {
	return v.probeContext(v.life, kernel, ref, key)
}

func (v vodRoutes) probeContext(ctx context.Context, kernel *api.Kernel, ref sourceRef, key string) (any, error) {
	return v.probes.metadata.await(ctx, key, func(work context.Context, check func() bool) (any, error) {
		output, err := v.metadataProcessContext(work, kernel, ref, vod.MetadataArgs(), probeOutput, check, false)
		if err != nil {
			return nil, err
		}
		return vod.ParseJSON(output)
	})
}

func (v vodRoutes) videoClock(kernel *api.Kernel, ref sourceRef, key string, metadata, video any, verifyTail bool) (vod.Clock, error) {
	return v.videoClockContext(v.life, kernel, ref, key, metadata, video, verifyTail)
}

func (v vodRoutes) videoClockContext(ctx context.Context, kernel *api.Kernel, ref sourceRef, key string, metadata, video any, verifyTail bool) (vod.Clock, error) {
	clockKey := key
	if verifyTail {
		clockKey += "|" + vod.TailVersion
	}
	return v.probes.clocks.await(ctx, clockKey, func(work context.Context, check func() bool) (vod.Clock, error) {
		clock, err := vod.VideoClock(metadata, video, verifyTail, func(args []string, strict bool) ([]byte, error) {
			return v.metadataProcessContext(work, kernel, ref, args, probeOutput, check, strict)
		})
		return clock, mapped(err)
	})
}
