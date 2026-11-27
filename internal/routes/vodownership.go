package routes

import (
	"context"
	"strings"
	"sync"

	"lantern/internal/api"
)

const (
	messageVodUntrackedRefused = "Update Lantern on this device before playing this media during maintenance."
	messageVodGone             = "This playback session is no longer available. Reopen the player."
	messageVodUntrackedOpened  = "This playback already opened media without ownership. Reopen playback."
)

type vodOwner struct {
	scope                                []api.ClaimResource
	key                                  string
	claim                                *api.Claim
	ctx                                  context.Context
	cancel                               context.CancelFunc
	reads                                int
	tracked, delivered, closed, explicit bool
	finished                             bool
	settled                              chan struct{}
	ended                                func()
}

type vodFence struct {
	claim     *api.Claim
	holders   map[*vodOwner]bool
	permanent bool
}

type vodRawRead struct {
	ctx     context.Context
	cancel  context.CancelFunc
	settled chan struct{}
}

type vodOwnership struct {
	draining sync.Mutex
	drains   sync.WaitGroup
	fencing  sync.Mutex
	mu       sync.Mutex
	kernel   *api.Kernel
	owners   map[*vodOwner]bool
	raw      map[*vodRawRead]bool
	fences   map[string]*vodFence
	strict   bool
	started  bool
}

type vodRead struct {
	ctx       context.Context
	check     func() error
	delivered func() error
	done      func()
}

func newVodOwnership() *vodOwnership {
	return &vodOwnership{owners: map[*vodOwner]bool{}, raw: map[*vodRawRead]bool{}, fences: map[string]*vodFence{}}
}

func vodScopeKey(scope []api.ClaimResource) string {
	var key strings.Builder
	for _, r := range scope {
		key.WriteString(r.Scope + "\x00" + r.ID + "\x00" + r.LibraryID + "\x00" + r.Device + "\x00" + r.Inode + "\x01")
	}
	return key.String()
}

func libraryCutover(q recordingQueries) (bool, error) {
	present, err := firstRow(q, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_lifecycle_policy'")
	if err != nil || present == nil {
		return false, err
	}
	row, err := firstRow(q, "SELECT state FROM media_lifecycle_policy WHERE id='library'")
	if err != nil || row == nil {
		return false, err
	}
	return jsEqual(row["state"], "active") || jsEqual(row["state"], "draining"), nil
}

func (o *vodOwnership) start(kernel *api.Kernel) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.started {
		return
	}
	o.started, o.kernel = true, kernel
}

func (o *vodOwnership) observe(q recordingQueries) error {
	strict, err := libraryCutover(q)
	if err != nil || !strict {
		return err
	}
	o.mu.Lock()
	already := o.strict
	o.strict = true
	if !already {
		for entry := range o.raw {
			entry.cancel()
		}
		o.drains.Go(o.requireSourceOwnership)
	}
	o.mu.Unlock()
	return nil
}

func (o *vodOwnership) isStrict() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.strict
}

func (o *vodOwnership) fence(scope []api.ClaimResource) (*vodFence, error) {
	o.fencing.Lock()
	defer o.fencing.Unlock()
	key := vodScopeKey(scope)
	o.mu.Lock()
	if o.strict {
		o.mu.Unlock()
		return nil, api.Fail(409, messageVodUntrackedRefused)
	}
	existing := o.fences[key]
	o.mu.Unlock()
	if existing != nil {
		return existing, nil
	}
	claim, err := o.kernel.AcquireClaim(context.Background(), "playback", scope)
	if err != nil {
		return nil, err
	}
	created := &vodFence{claim: claim, holders: map[*vodOwner]bool{}}
	o.mu.Lock()
	o.fences[key] = created
	o.mu.Unlock()
	return created, nil
}

func (o *vodOwnership) settleLocked(owner *vodOwner) func() {
	if !owner.closed || owner.reads > 0 || owner.finished {
		return nil
	}
	owner.finished = true
	var releases []func()
	if f := o.fences[owner.key]; f != nil && f.holders[owner] {
		delete(f.holders, owner)
		if !owner.explicit {
			f.permanent = true
		}
		if !f.permanent && len(f.holders) == 0 {
			delete(o.fences, owner.key)
			releases = append(releases, func() { f.claim.Release() })
		}
	}
	delete(o.owners, owner)
	return func() {
		run(releases)
		owner.claim.Release()
		close(owner.settled)
	}
}

func (o *vodOwnership) endLocked(owner *vodOwner, explicit bool) func() {
	var ended func()
	if !owner.closed {
		owner.closed = true
		owner.explicit = explicit
		owner.cancel()
		ended, owner.ended = owner.ended, nil
	}
	settle := o.settleLocked(owner)
	return func() {
		if ended != nil {
			ended()
		}
		run([]func(){settle})
	}
}

func (o *vodOwnership) end(owner *vodOwner, explicit bool) {
	o.mu.Lock()
	release := o.endLocked(owner, explicit)
	o.mu.Unlock()
	release()
}

func (o *vodOwnership) open(scope []api.ClaimResource) (*vodOwner, error) {
	claim, err := o.kernel.AcquireClaim(context.Background(), "playback", scope)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	owner := &vodOwner{scope: scope, key: vodScopeKey(scope), claim: claim, ctx: ctx, cancel: cancel, settled: make(chan struct{})}
	o.mu.Lock()
	o.owners[owner] = true
	o.mu.Unlock()
	go func() {
		select {
		case <-claim.Done():
			o.end(owner, false)
		case <-owner.settled:
		}
	}()
	return owner, nil
}

func (o *vodOwnership) track(owner *vodOwner) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	switch {
	case owner.closed:
		return api.Fail(404, messageVodGone)
	case owner.tracked:
		return nil
	case owner.delivered:
		return api.Fail(409, messageVodUntrackedOpened)
	}
	owner.tracked = true
	return nil
}

func (o *vodOwnership) admit(s *api.Scope, owner *vodOwner, head bool) (*vodRead, error) {
	o.mu.Lock()
	if owner.closed {
		o.mu.Unlock()
		return nil, api.Fail(404, messageVodGone)
	}
	if o.strict && !owner.tracked {
		o.mu.Unlock()
		return nil, api.Fail(409, messageVodUntrackedRefused)
	}
	owner.reads++
	o.mu.Unlock()
	var once sync.Once
	done := func() {
		once.Do(func() {
			o.mu.Lock()
			owner.reads--
			release := o.settleLocked(owner)
			o.mu.Unlock()
			run([]func(){release})
		})
	}
	if err := owner.claim.Check(s); err != nil {
		done()
		return nil, err
	}
	return &vodRead{
		ctx: owner.ctx,
		check: func() error {
			o.mu.Lock()
			closed := owner.closed
			o.mu.Unlock()
			if closed || owner.claim.Lost() {
				return api.Fail(404, messageVodGone)
			}
			return nil
		},
		delivered: func() error {
			o.mu.Lock()
			if head || owner.tracked || owner.delivered {
				o.mu.Unlock()
				return nil
			}
			if owner.closed {
				o.mu.Unlock()
				return api.Fail(404, messageVodGone)
			}
			o.mu.Unlock()
			f, err := o.fence(owner.scope)
			if err != nil {
				return err
			}
			o.mu.Lock()
			f.holders[owner] = true
			owner.delivered = true
			o.mu.Unlock()
			return nil
		},
		done: done,
	}, nil
}

func (o *vodOwnership) rawRead(scope api.ClaimResource, head bool) (*vodRead, error) {
	o.mu.Lock()
	if o.strict {
		o.mu.Unlock()
		return nil, api.Fail(409, messageVodUntrackedRefused)
	}
	ctx, cancel := context.WithCancel(context.Background())
	entry := &vodRawRead{ctx: ctx, cancel: cancel, settled: make(chan struct{})}
	o.raw[entry] = true
	o.mu.Unlock()
	var once sync.Once
	var fencing sync.Mutex
	fenced := false
	return &vodRead{
		ctx: ctx,
		check: func() error {
			if ctx.Err() != nil {
				return api.Fail(409, messageVodUntrackedRefused)
			}
			return nil
		},
		delivered: func() error {
			if head {
				return nil
			}
			fencing.Lock()
			defer fencing.Unlock()
			if fenced {
				return nil
			}
			f, err := o.fence([]api.ClaimResource{scope})
			if err != nil {
				return err
			}
			o.mu.Lock()
			f.permanent = true
			o.mu.Unlock()
			fenced = true
			return nil
		},
		done: func() {
			once.Do(func() {
				o.mu.Lock()
				delete(o.raw, entry)
				o.mu.Unlock()
				cancel()
				close(entry.settled)
			})
		},
	}, nil
}

func (o *vodOwnership) requireSourceOwnership() {
	o.draining.Lock()
	defer o.draining.Unlock()
	o.mu.Lock()
	o.strict = true
	var owners []*vodOwner
	for owner := range o.owners {
		if !owner.tracked && (owner.delivered || owner.reads > 0) {
			owners = append(owners, owner)
		}
	}
	var raws []*vodRawRead
	for entry := range o.raw {
		raws = append(raws, entry)
	}
	var releases []func()
	for _, owner := range owners {
		releases = append(releases, o.endLocked(owner, false))
	}
	o.mu.Unlock()
	run(releases)
	for _, entry := range raws {
		entry.cancel()
	}
	for _, owner := range owners {
		<-owner.settled
	}
	for _, entry := range raws {
		<-entry.settled
	}
	o.mu.Lock()
	fences := o.fences
	o.fences = map[string]*vodFence{}
	o.mu.Unlock()
	for _, f := range fences {
		f.claim.Release()
	}
}

type vodOwnershipState struct {
	Owners, Tracked, Reads, Raw, Fences int
	Strict                              bool
}

func (o *vodOwnership) state() vodOwnershipState {
	o.mu.Lock()
	defer o.mu.Unlock()
	state := vodOwnershipState{Owners: len(o.owners), Raw: len(o.raw), Fences: len(o.fences), Strict: o.strict}
	for owner := range o.owners {
		if owner.tracked {
			state.Tracked++
		}
		state.Reads += owner.reads
	}
	return state
}
