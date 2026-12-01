package routes

import (
	"context"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
	"lantern/internal/tvsource"
)

const liveLeaseMillis = 45_000

type liveRegistry struct {
	mu        sync.Mutex
	started   sync.Once
	kernel    *api.Kernel
	life      context.Context
	sessions  map[string]*liveSession
	slots     map[liveSource]*liveSlot
	policy    tvsource.TunerPolicy
	policyErr error
	pool      *livetv.Pool
	hold      *liveSource
	stopped   map[string]tunerStop
	stopOrder []string
}

type liveSlot struct {
	id                 string
	created            int64
	source             liveSource
	ctx                context.Context
	cancel             context.CancelFunc
	settled            chan struct{}
	users              int
	reads              int
	shift              *liveArchive
	transport          *liveTransport
	discovery          chan struct{}
	unbufferedProvider bool
	captures           map[*captureHolder]bool
}

type liveSession struct {
	request  api.Request
	id       string
	device   string
	profile  string
	source   liveSource
	slot     *liveSlot
	ctx      context.Context
	cancel   context.CancelFunc
	implicit bool
	last     int64
	shiftMu  sync.Mutex
	clock    bool
	view     *liveShiftView
	catchup  *catchupAttempt
}

func newLiveRegistry(opt nodeenv.TV) *liveRegistry {
	policy, err := tvsource.ParseTuners(opt.Tuners, opt.TunerGroups)
	return &liveRegistry{sessions: map[string]*liveSession{}, slots: map[liveSource]*liveSlot{}, policy: policy, policyErr: err, pool: livetv.NewPool()}
}

func (m *liveRegistry) start(k *api.Kernel, check func(context.Context, *liveSession) error) {
	m.started.Do(func() {
		m.mu.Lock()
		m.kernel, m.life = k, k.Context()
		m.mu.Unlock()
		k.Go(func(ctx context.Context) {
			ticker := time.NewTicker(time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					m.sweep(ctx, check)
				}
			}
		})
	})
}

func (m *liveRegistry) sweep(ctx context.Context, check func(context.Context, *liveSession) error) {
	m.mu.Lock()
	sessions := make([]*liveSession, 0, len(m.sessions))
	for _, session := range m.sessions {
		if !m.expiredLocked(session, m.kernel.Now()) {
			sessions = append(sessions, session)
		}
	}
	m.mu.Unlock()
	for _, session := range sessions {
		if ctx.Err() != nil {
			return
		}
		session.shiftMu.Lock()
		session.viewAtLocked(m.kernel.Now())
		session.shiftMu.Unlock()
		if session.ctx.Err() == nil && check(ctx, session) != nil {
			m.release(session)
		}
	}
}

func (l *liveRoutes) claimViewer(r *api.Request, source liveSource, implicit bool, catchup *catchupAttempt) (*liveSession, error) {
	if l.env.recordsConfig {
		if err := l.checkTunerPolicyActor(r.Context(), r.Kernel()); err != nil {
			return nil, err
		}
	}
	m := l.viewers
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.life == nil || m.life.Err() != nil || r.Context().Err() != nil {
		return nil, api.Fail(503, "Live playback is unavailable.")
	}
	for _, session := range m.sessions {
		if m.expiredLocked(session, r.Now()) {
			continue
		}
		if implicit && session.implicit && session.source == source && session.device == r.Device && session.profile == r.Profile.ID {
			session.last = r.Now()
			return session, nil
		}
	}
	slot, err := m.admitSlotLocked(source, func() error {
		if !l.env.recordsConfig {
			return nil
		}
		return l.admitNewViewer(r, source, m.tunerSnapshotLocked(r.Now(), false))
	})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(slot.ctx)
	admitted := *r
	admitted.HTTP = nil
	session := &liveSession{
		id: newSessionID(), device: r.Device, profile: r.Profile.ID, source: source, slot: slot, request: admitted,
		ctx: ctx, cancel: cancel, implicit: implicit, last: r.Now(), catchup: catchup,
	}
	m.sessions[session.id] = session
	return session, nil
}

func (m *liveRegistry) acquireSlotLocked(source liveSource) (*liveSlot, error) {
	return m.admitSlotLocked(source, nil)
}

func (m *liveRegistry) admitSlotLocked(source liveSource, admit func() error) (*liveSlot, error) {
	subscribers := len(m.sessions)
	for _, slot := range m.slots {
		subscribers += len(slot.captures)
	}
	if subscribers >= 256 {
		return nil, api.Fail(503, "Too many live viewers are connected.")
	}
	slot := m.slots[source]
	if slot != nil && slot.ctx.Err() != nil {
		return nil, api.Fail(503, "This channel is stopping. Retry shortly.")
	}
	if slot == nil {
		held := m.hold != nil && *m.hold != source && m.slots[*m.hold] == nil
		count := len(m.slots)
		if held {
			count++
		}
		if count >= m.policy.Limit {
			return nil, api.Fail(409, "All live TV tuners are busy. Stop another channel and retry.")
		}
		if source.group.ID != "" {
			count := 0
			for active := range m.slots {
				if active.group.ID == source.group.ID {
					count++
				}
			}
			if held && m.hold.group.ID == source.group.ID {
				count++
			}
			if count >= source.group.Limit {
				return nil, api.Fail(409, "All live TV tuners for this channel’s provider are busy. Stop another channel from this provider and retry.")
			}
		}
		if admit != nil {
			if err := admit(); err != nil {
				return nil, err
			}
		}
		ctx, cancel := context.WithCancel(m.life)
		slot = &liveSlot{id: newSessionID(), created: m.kernel.Now(), source: source, ctx: ctx, cancel: cancel, settled: make(chan struct{})}
		m.slots[source] = slot
	}
	slot.users++
	return slot, nil
}

func (m *liveRegistry) find(r *api.Request, id, channel string) (*liveSession, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	session := m.sessions[id]
	if session == nil || m.expiredLocked(session, r.Now()) {
		if err := m.preemptedLocked(id, r.Profile.ID, r.Device, r.Now()); err != nil {
			return nil, err
		}
		return nil, api.Fail(410, liveExpired)
	}
	if session.device != r.Device || session.profile != r.Profile.ID || channel != "" && session.source.channel != channel {
		if channel != "" {
			return session, api.Fail(403, liveWrongSource)
		}
		return session, api.Fail(403, liveWrongViewer)
	}
	return session, nil
}

func (m *liveRegistry) expiredLocked(session *liveSession, now int64) bool {
	if now-session.last <= liveLeaseMillis && session.ctx.Err() == nil {
		return false
	}
	m.releaseLocked(session)
	return true
}

func (m *liveRegistry) touch(session *liveSession) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := m.kernel.Now()
	if m.expiredLocked(session, now) {
		return false
	}
	session.last = now
	return true
}

func (m *liveRegistry) current(session *liveSession) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[session.id] == session && !m.expiredLocked(session, m.kernel.Now())
}

func (m *liveRegistry) release(session *liveSession) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.releaseLocked(session)
}

func (m *liveRegistry) releaseLocked(session *liveSession) {
	if m.sessions[session.id] != session {
		return
	}
	delete(m.sessions, session.id)
	session.cancel()
	m.releaseSlotLocked(session.slot)
}

func (m *liveRegistry) releaseSlotLocked(slot *liveSlot) {
	slot.users--
	if slot.users == 0 {
		slot.cancel()
		if slot.reads == 0 {
			delete(m.slots, slot.source)
			close(slot.settled)
		}
	}
}

func (m *liveRegistry) borrow(r *api.Request, session *liveSession) (context.Context, func(), error) {
	ctx, done, _, err := m.borrowLive(r, session, false)
	return ctx, done, err
}

func (m *liveRegistry) borrowLive(r *api.Request, session *liveSession, transferable bool) (context.Context, func(), func(), error) {
	m.mu.Lock()
	if m.expiredLocked(session, r.Now()) {
		err := m.preemptedLocked(session.id, session.profile, session.device, r.Now())
		m.mu.Unlock()
		if err != nil {
			return nil, nil, nil, err
		}
		return nil, nil, nil, api.Fail(410, liveExpired)
	}
	slot := session.slot
	if slot.reads >= 512 {
		m.mu.Unlock()
		return nil, nil, nil, api.Fail(503, "Too many live requests are open. Retry shortly.")
	}
	slot.reads++
	m.mu.Unlock()

	parent := r.Context()
	if transferable {
		parent = slot.ctx
	}
	ctx, cancel := context.WithCancel(parent)
	stopRequest := context.AfterFunc(r.Context(), cancel)
	stopViewer := context.AfterFunc(session.ctx, cancel)
	detach := func() { stopRequest(); stopViewer() }
	settled := make(chan struct{})
	done := func() {
		detach()
		cancel()
		m.finishSlotRead(slot)
		close(settled)
	}
	if !m.kernel.Go(func(context.Context) { <-settled }) {
		done()
		return nil, nil, nil, api.Fail(503, "Live playback is unavailable.")
	}
	return ctx, done, detach, nil
}

func (m *liveRegistry) finishSlotRead(slot *liveSlot) {
	m.mu.Lock()
	defer m.mu.Unlock()
	slot.reads--
	if slot.users == 0 && slot.reads == 0 {
		delete(m.slots, slot.source)
		close(slot.settled)
	}
}

func (m *liveRegistry) retryTransport(ctx context.Context, source liveSource, implicit bool) error {
	m.mu.Lock()
	slot := m.slots[source]
	if slot == nil || slot.transport == nil || implicit && slot.ctx.Err() != nil {
		m.mu.Unlock()
		return nil
	}
	transport := slot.transport
	transport.mu.Lock()
	terminal := transport.err != nil || transport.ended
	transport.mu.Unlock()
	if terminal {
		for _, session := range m.sessions {
			if session.slot == slot {
				m.releaseLocked(session)
			}
		}
	}
	closing := slot.ctx.Err() != nil
	m.mu.Unlock()
	if !closing {
		return nil
	}
	select {
	case <-slot.settled:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *liveRegistry) slotViewers(slot *liveSlot) []*liveSession {
	m.mu.Lock()
	defer m.mu.Unlock()
	var viewers []*liveSession
	for _, session := range m.sessions {
		if session.slot == slot && !m.expiredLocked(session, m.kernel.Now()) {
			viewers = append(viewers, session)
		}
	}
	return viewers
}

func (l *liveRoutes) authorize(ctx context.Context, session *liveSession, renew bool) error {
	_, err := l.authorizeViewer(ctx, session, renew)
	return err
}

func (l *liveRoutes) authorizeViewer(ctx context.Context, session *liveSession, renew bool) (api.Profile, error) {
	if err := session.ctx.Err(); err != nil {
		return api.Profile{}, l.viewers.endedSession(session)
	}
	if err := ctx.Err(); err != nil {
		return api.Profile{}, err
	}
	profile, err := l.checkViewer(ctx, session)
	if err != nil {
		if ctx.Err() == nil {
			l.viewers.release(session)
		}
		return api.Profile{}, err
	}
	if renew && !l.viewers.touch(session) || session.ctx.Err() != nil {
		return api.Profile{}, l.viewers.endedSession(session)
	}
	return profile, nil
}

func (l *liveRoutes) checkSlot(ctx context.Context, slot *liveSlot) error {
	for _, session := range l.viewers.slotViewers(slot) {
		if l.authorize(ctx, session, false) == nil {
			return nil
		}
	}
	m := l.viewers
	m.mu.Lock()
	captures := make([]*captureHolder, 0, len(slot.captures))
	for capture := range slot.captures {
		captures = append(captures, capture)
	}
	m.mu.Unlock()
	for _, capture := range captures {
		if capture.ctx.Err() == nil && capture.check(ctx) == nil {
			return nil
		}
	}
	return api.Fail(499, "Live playback was cancelled.")
}
