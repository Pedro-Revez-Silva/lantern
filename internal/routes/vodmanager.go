package routes

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"math"
	"slices"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

func (m *vodManager) removeLocked(s *vodSession) {
	delete(m.sessions, sha256.Sum256([]byte(s.id)))
	if s.parts != nil {
		_, targets := s.parts.ownerResources()
		m.draining[s.owner] = targets
	} else {
		m.draining[s.owner] = []playbackTarget{s.target}
	}
}

func (m *vodManager) reapDrainingLocked() {
	for owner := range m.draining {
		select {
		case <-owner.settled:
			delete(m.draining, owner)
		default:
		}
	}
}

func (v vodRoutes) retireLocked(s *vodSession, explicit bool) func() {
	v.ownership.mu.Lock()
	defer v.ownership.mu.Unlock()
	v.manager.removeLocked(s)
	s.owner.ended = nil
	return v.ownership.endLocked(s.owner, explicit)
}

func (v vodRoutes) retire(s *vodSession, explicit bool) func() {
	v.manager.mu.Lock()
	defer v.manager.mu.Unlock()
	if v.manager.sessions[sha256.Sum256([]byte(s.id))] != s {
		return nil
	}
	return v.retireLocked(s, explicit)
}

func (v vodRoutes) expireLocked(now int64) []func() {
	var releases []func()
	for _, s := range v.manager.sessions {
		if !s.mu.TryLock() {
			continue
		}
		if s.dto.expiresAt < float64(now) {
			releases = append(releases, v.retireLocked(s, false))
		}
		s.mu.Unlock()
	}
	v.manager.reapDrainingLocked()
	return releases
}

func (v vodRoutes) sweep() {
	ticks := time.NewTicker(500 * time.Millisecond)
	defer ticks.Stop()
	for {
		select {
		case <-v.life.Done():
			return
		case <-ticks.C:
			m := v.manager
			m.mu.Lock()
			releases := v.expireLocked(v.kernel.Now())
			m.mu.Unlock()
			run(releases)
		}
	}
}

func (v vodRoutes) closeSessions() {
	m := v.manager
	m.mu.Lock()
	m.stopping = true
	sessions := make([]*vodSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		sessions = append(sessions, s)
	}
	m.mu.Unlock()
	for _, s := range sessions {
		s.mu.Lock()
		release := v.retire(s, false)
		s.mu.Unlock()
		run([]func(){release})
	}
	m.starts.Wait()
}

func (m *vodManager) capacityLocked(s *vodSession) (own []*vodSession, count int) {
	for _, current := range m.sessions {
		if (current.parts != nil) != (s.parts != nil) {
			continue
		}
		count++
		if current.device == s.device {
			own = append(own, current)
		}
	}
	slices.SortFunc(own, func(a, b *vodSession) int {
		switch {
		case a.last < b.last || a.last == b.last && a.sequence < b.sequence:
			return -1
		case a.last == b.last && a.sequence == b.sequence:
			return 0
		default:
			return 1
		}
	})
	return own, count
}

func (v vodRoutes) reservePublication(s *vodSession, now int64) ([]func(), error) {
	m := v.manager
	m.mu.Lock()
	defer m.mu.Unlock()
	releases := v.expireLocked(now)
	limit := serverSessionLimit
	if s.parts != nil {
		limit = partsServerLimit
	}
	for {
		if m.stopping {
			return releases, api.Fail(499, messageServerStopping)
		}
		own, count := m.capacityLocked(s)
		if len(own) < deviceSessionLimit {
			if count >= limit {
				return releases, api.Fail(503, messageSessionLimit)
			}
			return releases, nil
		}
		oldest := own[0]
		if !oldest.mu.TryLock() {
			m.mu.Unlock()
			oldest.mu.Lock()
			m.mu.Lock()
			own, _ = m.capacityLocked(s)
		}
		if !m.stopping && len(own) >= deviceSessionLimit && own[0] == oldest {
			releases = append(releases, v.retireLocked(oldest, false))
		}
		oldest.mu.Unlock()
	}
}

func (v vodRoutes) publish(r *api.Request, s *vodSession, original playbackSource, reservation uint64) (*jsjson.Object, error) {
	m := v.manager
	m.publish.Lock()
	defer m.publish.Unlock()
	releases, err := v.reservePublication(s, r.Now())
	defer run(releases)
	if err != nil {
		return nil, err
	}
	check := func() error { return v.checkStart(r, original, s.owner.claim) }
	if s.parts != nil {
		check = func() error { return v.checkParts(r, s.parts, s.owner.claim) }
	}
	if err := check(); err != nil {
		return nil, err
	}
	if s.src.reviewed != nil || s.parts != nil {
		grant, err := v.issueReviewedGrant(r, s)
		if err != nil {
			return nil, err
		}
		s.dto.reviewed.Set("progressGrant", grant)
		if err := check(); err != nil {
			return nil, err
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	v.ownership.mu.Lock()
	defer v.ownership.mu.Unlock()
	if m.stopping || s.owner.closed {
		return nil, api.Fail(499, messageServerStopping)
	}
	key := sha256.Sum256([]byte(s.id))
	if m.sessions[key] != nil {
		return nil, api.Fail(503, messageSessionLimit)
	}
	m.sequence++
	s.sequence, s.last = m.sequence, r.Now()
	m.sessions[key] = s
	delete(m.pending, reservation)
	s.owner.ended = func() {
		m.mu.Lock()
		defer m.mu.Unlock()
		if m.sessions[key] == s {
			m.removeLocked(s)
		}
	}
	return s.dto.value(), nil
}

func (v vodRoutes) sessionLocked(r *api.Request) (*vodSession, error) {
	v.metricsCache.Store(v.cache)
	id := r.Param("session")
	m := v.manager
	s := m.sessions[sha256.Sum256([]byte(id))]
	if s == nil || subtle.ConstantTimeCompare([]byte(s.id), []byte(id))&
		subtle.ConstantTimeCompare([]byte(s.device), []byte(r.Device))&
		subtle.ConstantTimeCompare([]byte(s.profile), []byte(r.Profile.ID)) != 1 {
		return nil, api.Fail(404, messageVodGone)
	}
	return s, nil
}

func (v vodRoutes) validateSession(r *api.Request, s *vodSession, claim *api.Claim) error {
	return v.live(r, func(scope *api.Scope) error { return v.validateSessionScope(scope, s, claim) })
}

func (v vodRoutes) validateSessionScope(scope *api.Scope, s *vodSession, claim *api.Claim) error {
	if s.parts != nil {
		return v.checkPartsScope(scope, s.parts, s.owner.claim)
	}
	current, err := v.source(scope, s.fileID, s.src.expected)
	if err != nil {
		return err
	}
	if current.fingerprint != s.fingerprint || current.binding != s.binding || !sameReviewedRange(current.reviewed, s.src.reviewed) ||
		!sameReadIdentity(s.src.identity, current.identity) {
		return api.Fail(409, messageSourceChanged)
	}
	if claim != nil {
		return claim.Check(scope)
	}
	return nil
}

func (v vodRoutes) withSession(r *api.Request, work func(*vodSession, *[]func()) error) error {
	return v.withSessionCheck(r, nil, work)
}

func (v vodRoutes) withSessionCheck(r *api.Request, check func(*api.Scope) error, work func(*vodSession, *[]func()) error) error {
	m := v.manager
	m.mu.Lock()
	s, err := v.sessionLocked(r)
	m.mu.Unlock()
	if err != nil {
		return err
	}
	s.mu.Lock()
	var releases []func()
	defer func() {
		s.mu.Unlock()
		run(releases)
	}()
	v.ownership.mu.Lock()
	closed := s.owner.closed
	v.ownership.mu.Unlock()
	if closed || s.dto.expiresAt < float64(r.Now()) {
		releases = append(releases, v.retire(s, false))
		return api.Fail(404, messageVodGone)
	}
	if err := v.live(r, func(scope *api.Scope) error {
		if err := v.validateSessionScope(scope, s, nil); err != nil {
			return err
		}
		if check != nil {
			return check(scope)
		}
		return nil
	}); err != nil {
		var gone *api.Error
		if s.parts != nil && errors.As(err, &gone) && gone.Status == 404 && gone.Message == messageVodGone {
			releases = append(releases, v.retire(s, false))
		}
		return err
	}
	v.ownership.mu.Lock()
	closed, tracked := s.owner.closed, s.owner.tracked
	v.ownership.mu.Unlock()
	if closed {
		releases = append(releases, v.retire(s, false))
		return api.Fail(404, messageVodGone)
	}
	m.mu.Lock()
	s.last = r.Now()
	if !tracked {
		s.dto.expiresAt = float64(s.last) + untrackedTTL
	}
	m.mu.Unlock()
	return work(s, &releases)
}

func (v vodRoutes) ownershipResponse(r *api.Request, heartbeat bool) (*jsjson.Object, error) {
	var response *jsjson.Object
	err := v.withSession(r, func(s *vodSession, releases *[]func()) error {
		v.ownership.mu.Lock()
		tracked := s.owner.tracked
		v.ownership.mu.Unlock()
		if heartbeat && !tracked {
			return api.Fail(409, messageNotOwned)
		}
		if !heartbeat && tracked {
			response = s.dto.value()
			return nil
		}
		err := r.RenewClaim(s.owner.claim, func(scope *api.Scope) error {
			return v.checkCurrentSessionRows(scope, s)
		})
		if err != nil {
			*releases = append(*releases, v.retire(s, false))
			return err
		}
		err = v.validateSession(r, s, s.owner.claim)
		if err == nil && !heartbeat {
			err = v.ownership.track(s.owner)
		}
		if err != nil {
			if !heartbeat {
				*releases = append(*releases, v.retire(s, false))
			}
			return err
		}
		v.ownership.mu.Lock()
		closed := s.owner.closed
		v.ownership.mu.Unlock()
		if closed {
			return api.Fail(404, messageVodGone)
		}
		if s.dto.expiresAt < float64(r.Now()) {
			*releases = append(*releases, v.retire(s, false))
			return api.Fail(404, messageVodGone)
		}
		s.dto.ownership = "tracked"
		v.manager.mu.Lock()
		s.dto.expiresAt = float64(r.Now()) + trackedLease
		v.manager.mu.Unlock()
		response = s.dto.value()
		return nil
	})
	return response, err
}

func (v vodRoutes) negotiate(r *api.Request, evidence vod.Evidence) (*jsjson.Object, error) {
	var result *jsjson.Object
	err := v.withSession(r, func(s *vodSession, releases *[]func()) error {
		if s.mode != "adaptive" {
			return api.Fail(409, messageAutoOnly)
		}
		if s.negotiated {
			return api.Fail(409, messageAlreadyChecked)
		}
		facts := offeredFacts(s.dto.capabilities)
		if vod.EvidenceProblem(facts, evidence) != "" {
			return api.Fail(400, messageCheckMismatch)
		}
		decision, ok := vod.DecideAuto(facts, evidence)
		if !ok {
			*releases = append(*releases, v.retire(s, false))
			return api.Fail(422, messageNoDecodableLevels)
		}
		s.negotiated = true
		s.dto.levels = s.dto.levels[:0]
		for _, level := range s.offered {
			if slices.Contains(decision.Allowed, level.ID) {
				s.dto.levels = append(s.dto.levels, level)
			}
		}
		offer := s.dto.capabilities
		negotiated := jsjson.NewObject()
		for _, key := range offer.Keys() {
			value, _ := offer.Get(key)
			negotiated.Set(key, value)
		}
		negotiated.Set("state", "negotiated")
		negotiated.Set("decision", decisionValue(decision))
		s.dto.capabilities = negotiated
		result = s.dto.value()
		return nil
	})
	return result, err
}

func (v vodRoutes) recordMetrics(r *api.Request, metrics *jsjson.Object) error {
	return v.withSession(r, func(s *vodSession, _ *[]func()) error {
		get := func(key string) any { value, _ := metrics.Get(key); return value }
		return r.WriteEphemeral(func(w *api.Writing) error {
			if err := v.checkCurrentSessionRows(&w.Scope, s); err != nil {
				return err
			}
			if err := s.owner.claim.Check(&w.Scope); err != nil {
				return err
			}
			if s.dto.expiresAt < float64(w.Now()) {
				return api.Fail(404, messageVodGone)
			}
			mode := s.mode
			if s.parts != nil {
				mode = "adaptive-parts"
			}
			_, err := w.Exec(`INSERT INTO playback_metrics (session_id,profile_id,title_id,file_id,mode,first_frame_ms,stalls,bandwidth,buffer_seconds,quality,dropped_frames,position) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(session_id) DO UPDATE SET first_frame_ms=COALESCE(playback_metrics.first_frame_ms,excluded.first_frame_ms),stalls=MAX(playback_metrics.stalls,excluded.stalls),bandwidth=excluded.bandwidth,buffer_seconds=excluded.buffer_seconds,quality=excluded.quality,dropped_frames=MAX(playback_metrics.dropped_frames,excluded.dropped_frames),position=excluded.position,updated_at=CURRENT_TIMESTAMP`,
				s.id, s.profile, s.target.titleID, s.fileID, mode, get("firstFrameMs"), get("stalls"), get("bandwidth"), get("buffer"), get("quality"), get("droppedFrames"), math.Min(get("position").(float64), s.dto.duration))
			return err
		})
	})
}

func (v vodRoutes) checkCurrentSessionRows(scope *api.Scope, s *vodSession) error {
	if s.parts != nil {
		return v.checkPartSessionRows(scope, s.parts)
	}
	return v.checkSessionRows(scope, s.src, s.target)
}

func (v vodRoutes) checkSessionRows(scope *api.Scope, source sourceRef, target playbackTarget) error {
	file, err := presentFile(scope, source.fileID)
	if err != nil {
		return err
	}
	if file == nil || !jsEqual(file["path"], source.rowPath) ||
		!sameLibrary(file["library_id"], source.libraryID) || !jsEqual(file["title_id"], target.titleID) {
		return api.Fail(409, messageSourceChanged)
	}
	if err := v.fileVisible(scope, file); err != nil {
		return err
	}
	if source.reviewed != nil {
		if err := versionMediaItem(scope, target.titleID, target.episodeID); err != nil {
			return err
		}
		_, err := checkRangeRows(scope, source)
		return err
	}
	if !vod.JSEqual(file["episode_id"].JS(), target.episodeID) {
		return api.Fail(409, messageSourceChanged)
	}
	if source.part != nil {
		_, member, err := checkPartRef(scope, source)
		if err != nil {
			return err
		}
		if played, err := firstRow(scope, "SELECT rowid file_rowid FROM files WHERE id=?", source.fileID); err != nil || !vod.JSEqual(played["file_rowid"].JS(), member["file_rowid"].JS()) {
			if err != nil {
				return err
			}
			return api.Fail(409, messageSourceChanged)
		}
		return nil
	}
	claimed, err := media.NewPointResolver(v.media, scope).FileClaimed(source.fileID)
	if err != nil {
		return err
	}
	if claimed {
		return api.Fail(404, messageWrongItem)
	}
	return nil
}
