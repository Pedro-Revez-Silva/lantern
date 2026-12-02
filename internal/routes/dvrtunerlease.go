package routes

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	"lantern/internal/api"
)

const (
	tunerStopLifetime  = 15 * 60_000
	tunerStopLimit     = 1024
	tunerPreemptedCode = "tuner-preempted"
)

type tunerStop struct {
	profile, device string
	at              int64
}

func isTunerPreempted(err error) bool {
	var problem *api.Error
	return errors.As(err, &problem) && problem.Code == tunerPreemptedCode
}

func (m *liveRegistry) endedSession(session *liveSession) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.preemptedLocked(session.id, session.profile, session.device, m.kernel.Now()); err != nil {
		return err
	}
	return api.Fail(410, liveExpired)
}

func (m *liveRegistry) preemptedLocked(id, profile, device string, now int64) error {
	if stop, ok := m.stopped[id]; ok && stop.profile == profile && stop.device == device && now-stop.at <= tunerStopLifetime {
		return &api.Error{Status: 410, Message: tunerPreemptedMessage, Code: tunerPreemptedCode}
	}
	return nil
}

func (m *liveRegistry) forgetPreemption(id, profile, device string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if stop, ok := m.stopped[id]; ok && stop.profile == profile && stop.device == device {
		delete(m.stopped, id)
		if index := slices.Index(m.stopOrder, id); index >= 0 {
			m.stopOrder = slices.Delete(m.stopOrder, index, index+1)
		}
	}
}

func (m *liveRegistry) preemptLocked(session *liveSession, now int64) {
	if m.stopped == nil {
		m.stopped = make(map[string]tunerStop)
	}
	if len(m.stopOrder) >= tunerStopLimit {
		delete(m.stopped, m.stopOrder[0])
		m.stopOrder = m.stopOrder[1:]
	}
	m.stopOrder = append(m.stopOrder, session.id)
	m.stopped[session.id] = tunerStop{profile: session.profile, device: session.device, at: now}
	m.releaseLocked(session)
}

func (m *liveRegistry) tunerSnapshot(now int64) tunerSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.tunerSnapshotLocked(now, false)
}

func (m *liveRegistry) tunerSnapshotLocked(now int64, ignoreHold bool) tunerSnapshot {
	out := tunerSnapshot{now: now, limit: m.policy.Limit}
	if len(m.policy.Groups) > 0 {
		out.groups = make(map[string]int, len(m.policy.Groups))
		for _, group := range m.policy.Groups {
			out.groups[group.ID] = group.Limit
		}
	}
	count := make(map[*liveSlot]int)
	for _, session := range m.sessions {
		count[session.slot]++
	}
	for source, slot := range m.slots {
		held := !ignoreHold && m.hold != nil && *m.hold == source
		occupancy := tunerOccupancy{
			key: tunerKey(source), channel: source.channel, source: tunerSource(source), group: source.group.ID,
			viewers: count[slot], created: slot.created, closing: slot.ctx.Err() != nil,
			protected: held || len(slot.captures) > 0,
		}
		if !occupancy.closing && occupancy.viewers == 0 && !held {
			for capture := range slot.captures {
				if end := capture.ends + 8000; end > float64(now) {
					occupancy.release = max(occupancy.release, end)
				}
			}
		}
		out.slots = append(out.slots, occupancy)
	}
	if !ignoreHold && m.hold != nil && m.slots[*m.hold] == nil {
		out.slots = append(out.slots, tunerOccupancy{
			key: "\x01hold:" + tunerKey(*m.hold), channel: m.hold.channel, source: tunerSource(*m.hold), group: m.hold.group.ID,
			created: now, protected: true,
		})
	}
	return out
}

func tunerCapacityError(err error) bool {
	var problem *api.Error
	return errors.As(err, &problem) &&
		(problem.Status == 409 && strings.Contains(problem.Message, "tuners") ||
			problem.Status == 503 && strings.Contains(problem.Message, "stopping"))
}

func (r *captureRun) canPreempt(ctx context.Context) (bool, error) {
	var allowed bool
	err := r.kernel.BackgroundRead(ctx, func(b *api.Background) error {
		if err := r.verifyAdmission(b); err != nil {
			return err
		}
		p, err := readDVRTunerPolicy(b)
		if err != nil || p.visibility().Mode != "preempt" {
			return err
		}
		reason, err := r.readGuideAdmission(b)
		if err != nil {
			return err
		}
		if reason != "" {
			return api.Fail(403, "Not captured: this schedule records only broadcasts the guide labels as new. "+reason+" Retry to check the guide again.")
		}
		actor, err := r.owner(b)
		if err != nil {
			return err
		}
		reason, _, err = r.live.readCaptureEpisodeCheck(&b.As(actor).Scope, r.recording, r.channel)
		if err != nil {
			return err
		}
		if reason != "" {
			return episodeIdentityRefusal(reason)
		}
		allowed = true
		return nil
	})
	return allowed, err
}

func (r *captureRun) tunerAdmission(ctx context.Context) (*liveSlot, func(), error) {
	if err := r.live.checkTunerPolicyActor(ctx, r.kernel); err != nil {
		return nil, nil, err
	}
	m := r.live.viewers
	defer func() {
		m.mu.Lock()
		if m.hold == &r.source {
			m.hold = nil
		}
		m.mu.Unlock()
	}()
	var refusal error
	for range 8 {
		m.sweep(ctx, r.live.check)
		slot, release, closing, err := r.tunerAdmissionRound(ctx)
		if slot != nil || !tunerCapacityError(err) {
			return slot, release, err
		}
		refusal = err
		if closing == nil {
			return nil, nil, refusal
		}
		if err := waitTunerCleanup(ctx, closing); err != nil {
			return nil, nil, err
		}
	}
	return nil, nil, refusal
}

func (r *captureRun) tunerAdmissionRound(ctx context.Context) (*liveSlot, func(), []<-chan struct{}, error) {
	m := r.live.viewers
	m.mu.Lock()
	defer m.mu.Unlock()
	slot, release, refusal := r.claimCaptureLocked(ctx)
	if !tunerCapacityError(refusal) {
		return slot, release, nil, refusal
	}
	allowed, err := r.canPreempt(ctx)
	if err != nil {
		return nil, nil, nil, err
	}
	if !allowed {
		return nil, nil, nil, refusal
	}
	now := r.kernel.Now()
	plan := tunerCapturePlan(m.tunerSnapshotLocked(now, m.hold == &r.source), r.source)
	if plan.kind != "wait" && plan.kind != "preempt" {
		return nil, nil, nil, refusal
	}
	m.hold = &r.source
	closing := make([]<-chan struct{}, 0, len(plan.keys))
	for _, key := range plan.keys {
		for source, victim := range m.slots {
			if tunerKey(source) != key {
				continue
			}
			if plan.kind == "preempt" {
				allowed, err := r.canPreempt(ctx)
				if err != nil {
					return nil, nil, nil, err
				}
				if !allowed {
					return nil, nil, nil, refusal
				}
				for _, session := range m.sessions {
					if session.slot == victim {
						m.preemptLocked(session, now)
					}
				}
			}
			closing = append(closing, victim.settled)
			break
		}
	}
	return nil, nil, closing, refusal
}

func waitTunerCleanup(ctx context.Context, closing []<-chan struct{}) error {
	timer := time.NewTimer(20 * time.Second)
	defer timer.Stop()
	for _, done := range closing {
		select {
		case <-done:
		case <-timer.C:
			return nil
		case <-ctx.Done():
			return api.Fail(499, "Recording stopped.")
		}
	}
	return nil
}
