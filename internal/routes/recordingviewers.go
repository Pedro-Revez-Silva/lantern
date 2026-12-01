package routes

import (
	"context"
	"errors"
	"math"
	"regexp"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
)

const (
	viewerTTL                = 60000
	viewerLimit              = 256
	viewerDeviceLimit        = 8
	messageViewerExpired     = "This recording viewer expired. Open the recording again."
	messageViewerUnavailable = "This recording viewer is unavailable. Open the recording again."
	messageViewerInvalid     = "Invalid recording viewer."
	messageViewerStrict      = "Update Lantern on this device before playing recordings during media maintenance."
	messageViewerTooMany     = "Close another recording player before opening this one."
	viewerForever            = math.MaxInt64
)

var viewerToken = regexp.MustCompile(`^[a-f0-9]{32}$`)

type viewerEntry struct {
	id, recording, profile, account, device string
	expires                                 int64
	claim                                   *api.Claim
	ctx                                     context.Context
	cancel                                  context.CancelFunc
	reads                                   int
	closed, releaseAllowed                  bool
	delivered, finished                     bool
	settled                                 chan struct{}
}

type viewerRegistry struct {
	choosing     sync.Mutex
	mu           sync.Mutex
	kernel       *api.Kernel
	entries      map[string]*viewerEntry
	pending      map[string]int
	legacy       *viewerEntry
	legacyOwners map[*viewerEntry]bool
	strict       bool
	started      bool
}

func newViewerRegistry() *viewerRegistry {
	return &viewerRegistry{entries: map[string]*viewerEntry{}, pending: map[string]int{}, legacyOwners: map[*viewerEntry]bool{}}
}

func (v *viewerRegistry) start(kernel *api.Kernel) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.started {
		return
	}
	v.started, v.kernel = true, kernel
	kernel.Go(func(ctx context.Context) {
		ticker := time.NewTicker(500 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				v.sweep(ctx)
			}
		}
	})
}

func (v *viewerRegistry) now() int64 {
	return v.kernel.Now()
}

func (v *viewerRegistry) sweep(ctx context.Context) {
	if !v.isStrict() {
		if strict, err := lifecycleCutover(ctx, v.kernel); err == nil && strict {
			v.goStrict()
		}
	}
	v.mu.Lock()
	var releases []func()
	now := v.now()
	for _, e := range v.entries {
		if e.expires <= now || e.claim.Lost() {
			releases = append(releases, v.end(e))
		}
	}
	v.mu.Unlock()
	run(releases)
}

func (v *viewerRegistry) isStrict() bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	return v.strict
}

func (v *viewerRegistry) goStrict() {
	v.beginStrict()
}

func (v *viewerRegistry) beginStrict() []<-chan struct{} {
	v.mu.Lock()
	v.strict = true
	var releases []func()
	var pending []<-chan struct{}
	for e := range v.legacyOwners {
		pending = append(pending, e.settled)
		e.releaseAllowed = true
		releases = append(releases, v.end(e))
	}
	v.mu.Unlock()
	run(releases)
	return pending
}

func lifecycleCutover(ctx context.Context, kernel *api.Kernel) (bool, error) {
	strict := false
	err := kernel.BackgroundRead(ctx, func(b *api.Background) error {
		for _, table := range []string{"recording_lifecycle_policy", "media_lifecycle_policy"} {
			present, err := firstRow(b, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
			if err != nil || present == nil {
				if err != nil {
					return err
				}
				continue
			}
			rows, err := scanRows(b, "SELECT state FROM "+table+" WHERE state IN ('active','draining') LIMIT 1")
			if err != nil {
				return err
			}
			if len(rows) > 0 {
				strict = true
			}
		}
		return nil
	})
	return strict, err
}

func run(releases []func()) {
	for _, release := range releases {
		if release != nil {
			release()
		}
	}
}

func (v *viewerRegistry) settle(e *viewerEntry) func() {
	if !e.closed || e.reads > 0 || e.finished || !e.releaseAllowed {
		return nil
	}
	e.finished = true
	delete(v.entries, e.id)
	delete(v.legacyOwners, e)
	if v.legacy == e {
		v.legacy = nil
	}
	return func() {
		e.claim.Release()
		close(e.settled)
	}
}

func (v *viewerRegistry) end(e *viewerEntry) func() {
	if !e.closed {
		e.closed = true
		e.cancel()
	}
	return v.settle(e)
}

func (v *viewerRegistry) create(r *api.Request, p api.Profile, device, recording string, legacy bool) (*viewerEntry, error) {
	resource := api.RecordingScope(recording)
	if legacy {
		resource = api.ArchiveScope()
	}
	claim, err := r.Kernel().AcquireIOClaim(r.Context(), "playback", []api.ClaimResource{resource})
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(context.Background())
	e := &viewerEntry{id: newID(), recording: recording, profile: p.ID, account: p.AccountID, device: device, expires: v.now() + viewerTTL, claim: claim, ctx: ctx, cancel: cancel, releaseAllowed: !legacy, settled: make(chan struct{})}
	if legacy {
		e.expires = viewerForever
	}
	if !r.Kernel().Go(func(context.Context) {
		select {
		case <-claim.Done():
			v.mu.Lock()
			release := v.end(e)
			v.mu.Unlock()
			run([]func(){release})
		case <-e.settled:
		}
	}) {
		e.cancel()
		claim.Release()
		return nil, api.Fail(499, "The server is stopping.")
	}
	if legacy {
		v.mu.Lock()
		if v.strict {
			e.releaseAllowed = true
			release := v.end(e)
			v.mu.Unlock()
			run([]func(){release})
			return nil, api.Fail(409, messageViewerStrict)
		}
		v.legacyOwners[e] = true
		v.mu.Unlock()
	}
	return e, nil
}

func (v *viewerRegistry) pin(s *api.Scope, e *viewerEntry) error {
	v.mu.Lock()
	if release, refused := v.holdLocked(e); refused {
		v.mu.Unlock()
		run([]func(){release})
		return api.Fail(410, messageViewerExpired)
	}
	v.mu.Unlock()
	return v.confirm(s, e)
}

func (v *viewerRegistry) holdLocked(e *viewerEntry) (func(), bool) {
	if e.closed || e.expires <= v.now() {
		return v.end(e), true
	}
	e.reads++
	return nil, false
}

func (v *viewerRegistry) confirm(s *api.Scope, e *viewerEntry) error {
	if err := e.claim.Check(s); err != nil {
		v.mu.Lock()
		e.reads--
		release := v.end(e)
		v.mu.Unlock()
		run([]func(){release})
		return err
	}
	return nil
}

func (v *viewerRegistry) lookup(p api.Profile, device, recording, token string) (*viewerEntry, error) {
	v.mu.Lock()
	e := v.entries[token]
	v.mu.Unlock()
	if e == nil || !e.matches(p, device, recording) {
		return nil, api.Fail(410, messageViewerUnavailable)
	}
	return e, nil
}

func (v *viewerRegistry) check(s *api.Scope, e *viewerEntry) error {
	v.mu.Lock()
	if e.closed || e.expires <= v.now() {
		release := v.end(e)
		v.mu.Unlock()
		run([]func(){release})
		return api.Fail(410, messageViewerExpired)
	}
	v.mu.Unlock()
	if err := e.claim.Check(s); err != nil {
		v.mu.Lock()
		release := v.end(e)
		v.mu.Unlock()
		run([]func(){release})
		return err
	}
	return nil
}

func (e *viewerEntry) matches(p api.Profile, device, recording string) bool {
	return e.profile == p.ID && e.account == p.AccountID && e.device == device && e.recording == recording
}

func (v *viewerRegistry) known(token string) bool {
	v.mu.Lock()
	defer v.mu.Unlock()
	_, ok := v.entries[token]
	return ok
}

func (v *viewerRegistry) viewer(s *api.Scope, p api.Profile, device, recording, token string) (*viewerEntry, error) {
	e, err := v.lookup(p, device, recording, token)
	if err != nil {
		return nil, err
	}
	return e, v.check(s, e)
}

type viewerDTO struct {
	Protocol         int    `json:"protocol"`
	ID               string `json:"id"`
	RecordingID      string `json:"recordingId"`
	ProfileID        string `json:"profileId"`
	ExpiresAt        int64  `json:"expiresAt"`
	HeartbeatSeconds int    `json:"heartbeatSeconds"`
	MasterURL        string `json:"masterUrl"`
}

func (e *viewerEntry) dto(expires int64) (viewerDTO, error) {
	recording, err := encodeURIComponent(e.recording)
	if err != nil {
		return viewerDTO{}, err
	}
	return viewerDTO{Protocol: 1, ID: e.id, RecordingID: e.recording, ProfileID: e.profile, ExpiresAt: expires, HeartbeatSeconds: 15, MasterURL: "/api/recordings/" + recording + "/master.m3u8?" + formEncode([][2]string{{"profile", e.profile}, {"viewer", e.id}})}, nil
}

func (v *viewerRegistry) open(r *api.Request, recording string, verify func(*api.Scope) error) (viewerDTO, error) {
	var p api.Profile
	if err := r.Read(func(s *api.Scope) error {
		p = s.Profile
		return verify(s)
	}); err != nil {
		return viewerDTO{}, err
	}
	device := r.Device
	v.mu.Lock()
	var releases []func()
	now := v.now()
	for _, e := range v.entries {
		if e.expires <= now {
			releases = append(releases, v.end(e))
		}
	}
	onDevice := v.pending[device]
	for _, e := range v.entries {
		if e.device == device {
			onDevice++
		}
	}
	total := len(v.entries)
	for _, n := range v.pending {
		total += n
	}
	if total >= viewerLimit || onDevice >= viewerDeviceLimit {
		v.mu.Unlock()
		run(releases)
		return viewerDTO{}, api.Fail(429, messageViewerTooMany)
	}
	v.pending[device]++
	v.mu.Unlock()
	run(releases)
	defer func() {
		v.mu.Lock()
		if v.pending[device]--; v.pending[device] == 0 {
			delete(v.pending, device)
		}
		v.mu.Unlock()
	}()
	e, err := v.create(r, p, device, recording, false)
	if err != nil {
		return viewerDTO{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		if err := verify(s); err != nil {
			return err
		}
		if s.Profile.ID != p.ID || s.Profile.AccountID != p.AccountID {
			return api.Fail(409, api.MessageProfileSwitched)
		}
		return e.claim.Check(s)
	})
	if err != nil {
		v.mu.Lock()
		release := v.end(e)
		v.mu.Unlock()
		run([]func(){release})
		return viewerDTO{}, err
	}
	v.mu.Lock()
	v.entries[e.id] = e
	expires := e.expires
	v.mu.Unlock()
	return e.dto(expires)
}

func (v *viewerRegistry) renew(r *api.Request, recording, token string, verify func(*api.Scope) error) (viewerDTO, error) {
	var e *viewerEntry
	err := r.Read(func(s *api.Scope) error {
		if err := verify(s); err != nil {
			return err
		}
		var err error
		e, err = v.viewer(s, s.Profile, r.Device, recording, token)
		return err
	})
	if err != nil {
		return viewerDTO{}, err
	}
	if err := e.claim.Renew(context.Background()); err != nil {
		return viewerDTO{}, err
	}
	if err := r.Read(verify); err != nil {
		return viewerDTO{}, err
	}
	v.mu.Lock()
	if e.closed {
		v.mu.Unlock()
		return viewerDTO{}, api.Fail(410, messageViewerExpired)
	}
	e.expires = v.now() + viewerTTL
	expires := e.expires
	v.mu.Unlock()
	return e.dto(expires)
}

func (v *viewerRegistry) close(r *api.Request, p api.Profile, recording, token string) {
	v.mu.Lock()
	e := v.entries[token]
	if e == nil || !e.matches(p, r.Device, recording) {
		v.mu.Unlock()
		return
	}
	release := v.end(e)
	v.mu.Unlock()
	run([]func(){release})
	<-e.settled
}

type recordingRead struct {
	registry *viewerRegistry
	entry    *viewerEntry
	token    bool
	head     bool
	verify   func(*api.Scope) error
	once     sync.Once
}

func (v *viewerRegistry) borrow(r *api.Request, recording string, token *string, verify func(*api.Scope) error, head bool) (*recordingRead, error) {
	if err := r.Read(verify); err != nil {
		return nil, err
	}
	var e *viewerEntry
	if token != nil {
		if !viewerToken.MatchString(*token) {
			return nil, api.Fail(400, messageViewerInvalid)
		}
		if err := r.Read(func(s *api.Scope) error {
			var err error
			if e, err = v.lookup(s.Profile, s.Device, recording, *token); err != nil {
				return err
			}
			return v.pin(s, e)
		}); err != nil {
			return nil, err
		}
	} else {
		var err error
		if e, err = v.borrowLegacy(r, recording, head); err != nil {
			return nil, err
		}
	}
	return &recordingRead{registry: v, entry: e, token: token != nil, head: head, verify: verify}, nil
}

func (v *viewerRegistry) borrowLegacy(r *api.Request, recording string, head bool) (*viewerEntry, error) {
	if v.isStrict() {
		return nil, api.Fail(409, messageViewerStrict)
	}
	if head {
		e, err := v.create(r, r.Profile, r.Device, recording, false)
		if err != nil {
			return nil, err
		}
		return e, r.Read(func(s *api.Scope) error { return v.pin(s, e) })
	}
	v.choosing.Lock()
	defer v.choosing.Unlock()
	v.mu.Lock()
	e := v.legacy
	held := false
	var release func()
	if e != nil {
		var refused bool
		release, refused = v.holdLocked(e)
		held = !refused
	}
	v.mu.Unlock()
	run([]func(){release})
	if !held {
		var err error
		if e, err = v.create(r, r.Profile, r.Device, recording, true); err != nil {
			return nil, err
		}
		v.mu.Lock()
		v.legacy = e
		v.mu.Unlock()
		return e, r.Read(func(s *api.Scope) error { return v.pin(s, e) })
	}
	return e, r.Read(func(s *api.Scope) error { return v.confirm(s, e) })
}

func (read *recordingRead) check(s *api.Scope) error {
	err := read.verify(s)
	if err == nil {
		err = read.registry.check(s, read.entry)
	}
	if err != nil && (read.token || read.head) {
		read.registry.mu.Lock()
		release := read.registry.end(read.entry)
		read.registry.mu.Unlock()
		run([]func(){release})
	}
	return err
}

func (read *recordingRead) delivered() {
	read.registry.mu.Lock()
	read.entry.delivered = true
	read.registry.mu.Unlock()
}

func (read *recordingRead) done() {
	read.once.Do(func() {
		v, e := read.registry, read.entry
		v.mu.Lock()
		e.reads--
		var release func()
		switch {
		case !read.token && e.reads == 0 && !e.delivered:
			e.releaseAllowed = true
			release = v.end(e)
		case read.head && !read.token:
			release = v.end(e)
		default:
			release = v.settle(e)
		}
		v.mu.Unlock()
		run([]func(){release})
	})
}

func (read *recordingRead) aborted() <-chan struct{} {
	return read.entry.ctx.Done()
}

func encodeURIComponent(text string) (string, error) {
	var out strings.Builder
	for i := 0; i < len(text); {
		c := text[i]
		if c < 0x80 {
			if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
				out.WriteByte(c)
			} else {
				out.WriteString("%" + strings.ToUpper(hexByte(c)))
			}
			i++
			continue
		}
		r, size := decodeWTF8(text[i:])
		if r < 0 {
			return "", errors.New("URI malformed")
		}
		for _, b := range []byte(text[i : i+size]) {
			out.WriteString("%" + strings.ToUpper(hexByte(b)))
		}
		i += size
	}
	return out.String(), nil
}

func hexByte(b byte) string {
	const digits = "0123456789abcdef"
	return string([]byte{digits[b>>4], digits[b&15]})
}

func decodeWTF8(s string) (rune, int) {
	b := s[0]
	size := 2
	switch {
	case b >= 0xF0:
		size = 4
	case b >= 0xE0:
		size = 3
	}
	if len(s) < size {
		return -1, 1
	}
	if size == 3 && b == 0xED && s[1] >= 0xA0 {
		return -1, 3
	}
	return 0, size
}

func formEncode(pairs [][2]string) string {
	var parts []string
	for _, pair := range pairs {
		parts = append(parts, formComponent(pair[0])+"="+formComponent(pair[1]))
	}
	return strings.Join(parts, "&")
}

func formComponent(text string) string {
	var out strings.Builder
	for _, b := range []byte(strings.ToValidUTF8(text, "�")) {
		switch {
		case b >= 'A' && b <= 'Z' || b >= 'a' && b <= 'z' || b >= '0' && b <= '9' || b == '*' || b == '-' || b == '.' || b == '_':
			out.WriteByte(b)
		case b == ' ':
			out.WriteByte('+')
		default:
			out.WriteString("%" + strings.ToUpper(hexByte(b)))
		}
	}
	return out.String()
}
