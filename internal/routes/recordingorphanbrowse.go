package routes

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/recordingcleanup"
	"lantern/internal/store"
)

const (
	orphanCandidatesPath  = "manage/recording-orphans/candidates"
	orphanBrowseGone      = "This archive browse is no longer available. Start again from the first page."
	orphanBrowseChanged   = "The recording archive changed during browsing. Start again from the first page."
	orphanBrowseIdleMs    = 2 * 60 * 1000
	orphanBrowseMaximumMs = 15 * 60 * 1000
)

var orphanCursorToken = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

type orphanCandidate struct {
	Hash  string `json:"hash"`
	Bytes int64  `json:"bytes"`
}

type orphanCandidateCounts struct {
	Examined   int `json:"examined"`
	Ignored    int `json:"ignored"`
	Referenced int `json:"referenced"`
	Protected  int `json:"protected"`
	Unresolved int `json:"unresolved"`
}

func (c *orphanCandidateCounts) add(state string) {
	switch state {
	case "referenced":
		c.Referenced++
	case "protected":
		c.Protected++
	default:
		c.Unresolved++
	}
}

type orphanCandidatePage struct {
	BrowseOnly bool                  `json:"browseOnly"`
	Cursor     *string               `json:"cursor"`
	Page       int                   `json:"page"`
	Replayed   bool                  `json:"replayed"`
	Next       *string               `json:"next"`
	CheckedAt  int64                 `json:"checkedAt"`
	ExpiresAt  int64                 `json:"expiresAt"`
	Items      []orphanCandidate     `json:"items"`
	Counts     orphanCandidateCounts `json:"counts"`
}

type orphanBrowseActor struct {
	profile, account string
}

type orphanCursor struct {
	actor                    orphanBrowseActor
	archive                  string
	directory                *recordingcleanup.AssetDirectory
	created, touched, expiry int64
	last                     orphanCandidatePage
	timer                    *time.Timer
	done                     chan struct{}
}

type orphanBrowses struct {
	mu      sync.Mutex
	cursors []*orphanCursor
	closed  bool
}

func (b *orphanBrowses) forget(c *orphanCursor) {
	b.cursors = slices.DeleteFunc(b.cursors, func(other *orphanCursor) bool { return c == other })
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	if c.done == nil && c.directory != nil {
		c.directory.Close()
	}
}

func (b *orphanBrowses) close() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	for len(b.cursors) > 0 {
		b.forget(b.cursors[0])
	}
}

func (b *orphanBrowses) prune(now int64) {
	for _, c := range slices.Clone(b.cursors) {
		if c.expiry != 0 && c.expiry <= now {
			b.forget(c)
		}
	}
}

func (b *orphanBrowses) reserve(actor orphanBrowseActor, now int64, token string) (*orphanCursor, <-chan struct{}, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil, nil, api.Fail(503, "This server is shutting down.")
	}
	b.prune(now)
	if token != "" {
		for _, c := range b.cursors {
			if !sameOrphanToken(token, c.last.Next) && !sameOrphanToken(token, c.last.Cursor) {
				continue
			}
			if c.actor != actor {
				break
			}
			if c.done != nil {
				return nil, c.done, nil
			}
			c.done = make(chan struct{})
			return c, nil, nil
		}
		return nil, nil, api.Fail(410, orphanBrowseGone)
	}
	own := make([]*orphanCursor, 0, 2)
	var finished *orphanCursor
	for _, c := range b.cursors {
		if c.actor.profile == actor.profile {
			own = append(own, c)
		}
		if c.done == nil && c.last.Next == nil && (finished == nil || c.touched < finished.touched) {
			finished = c
		}
	}
	if len(own) >= 2 {
		b.forget(own[0])
	}
	if len(b.cursors) >= 8 {
		if finished == nil {
			return nil, nil, api.Fail(429, "Too many archive browses are open on this server. Try again in a few minutes.")
		}
		b.forget(finished)
	}
	c := &orphanCursor{actor: actor, created: now, done: make(chan struct{})}
	b.cursors = append(b.cursors, c)
	return c, nil, nil
}

func sameOrphanToken(value string, token *string) bool {
	return token != nil && value == *token
}

func (b *orphanBrowses) finish(c *orphanCursor, forget bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	close(c.done)
	c.done = nil
	if forget || !slices.Contains(b.cursors, c) {
		b.forget(c)
	}
}

func (b *orphanBrowses) save(c *orphanCursor, page orphanCandidatePage, now int64) (orphanCandidatePage, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return orphanCandidatePage{}, api.Fail(503, "This server is shutting down.")
	}
	if !slices.Contains(b.cursors, c) {
		return orphanCandidatePage{}, api.Fail(410, orphanBrowseGone)
	}
	if c.timer != nil {
		c.timer.Stop()
	}
	c.touched = now
	c.expiry = min(now+orphanBrowseIdleMs, c.created+orphanBrowseMaximumMs)
	page.ExpiresAt = c.expiry
	if !page.Replayed {
		c.last = page
		if page.Next == nil {
			c.directory.Close()
		}
	}
	var timer *time.Timer
	timer = time.AfterFunc(max(time.Millisecond, time.Duration(c.expiry-now)*time.Millisecond), func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		if c.timer == timer {
			b.forget(c)
		}
	})
	c.timer = timer
	return page, nil
}

func (c *recordingCleanup) orphanCandidates(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("recording-orphans:read:"+r.Device, 120); err != nil {
		return api.Response{}, err
	}
	if err := r.Read(recordingAdmin); err != nil {
		return api.Response{}, err
	}
	var token string
	pairs := r.QueryPairs()
	if len(pairs) != 0 {
		if len(pairs) != 1 || pairs[0].Key != "cursor" || !orphanCursorToken.MatchString(pairs[0].Value) {
			return api.Response{}, api.Fail(400, "Archive browsing takes only a cursor from the previous page.")
		}
		token = pairs[0].Value
	}
	for {
		var actor orphanBrowseActor
		var now int64
		err := r.Read(func(s *api.Scope) error {
			actor, now = orphanBrowseActor{s.Profile.ID, s.Profile.AccountID}, s.Now()
			return recordingAdmin(s)
		})
		if err != nil {
			return api.Response{}, err
		}
		cursor, done, err := c.browses.reserve(actor, now, token)
		if err != nil {
			return api.Response{}, err
		}
		if done != nil {
			select {
			case <-done:
				continue
			case <-r.Context().Done():
				return api.Response{}, r.Context().Err()
			}
		}
		page, err := c.orphanBrowse(r, cursor, token)
		response := api.JSON(page)
		response.CacheControl = "private, no-store"
		return response, err
	}
}

func orphanArchiveID(s *api.Scope, root string) (string, error) {
	if root == "" {
		return "", api.Fail(409, "No recording archive is configured.")
	}
	var id store.Value
	if s.QueryRow("SELECT value FROM settings WHERE key='recording_storage_id'").Scan(&id) != nil {
		return "", api.Fail(503, "Recording archive identity is unavailable.")
	}
	value, ok := id.Text()
	if !ok || !fileeffects.ValidID(value) {
		return "", api.Fail(503, "Recording archive identity is unavailable.")
	}
	return value, nil
}

func (c *recordingCleanup) orphanBrowse(r *api.Request, cursor *orphanCursor, token string) (orphanCandidatePage, error) {
	var page orphanCandidatePage
	first := token == ""
	forget := first
	defer func() { c.browses.finish(cursor, forget) }()
	var identity string
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		var err error
		identity, err = orphanArchiveID(s, c.root)
		return err
	})
	if err != nil {
		return page, err
	}
	if !first && identity != cursor.archive {
		forget = true
		return page, api.Fail(410, orphanBrowseChanged)
	}
	archive, err := recordingcleanup.LockArchive(c.root, identity, false)
	if errors.Is(err, recordingcleanup.ErrArchiveBusy) {
		return page, api.Fail(409, "The recording archive is being maintained. Try again after it finishes.")
	}
	if err != nil {
		return page, api.Fail(503, recordingcleanup.ErrArchiveOwnership.Error())
	}
	defer archive.Close()
	if first {
		cursor.archive = identity
		cursor.directory, err = archive.BrowseAssets()
		if err != nil {
			return page, err
		}
	}
	if !cursor.directory.Bound(archive) {
		forget = true
		return page, api.Fail(410, orphanBrowseChanged)
	}
	if !first && sameOrphanToken(token, cursor.last.Cursor) {
		var now int64
		err := r.Read(func(s *api.Scope) error {
			now = s.Now()
			return c.orphanBrowseActor(s, cursor)
		})
		if err != nil {
			forget = errors.Is(err, errOrphanBrowseChanged)
			return page, err
		}
		page = cursor.last
		page.Replayed = true
		return c.browses.save(cursor, page, now)
	}
	forget = true
	page, err = c.readOrphanPage(r, archive, cursor, token)
	if err != nil {
		return page, err
	}
	page, err = c.browses.save(cursor, page, page.CheckedAt)
	forget = err != nil
	return page, err
}

type seenOrphanCandidate struct {
	hash  string
	clock recordingcleanup.OrphanAssetClock
}

func (c *recordingCleanup) orphanBrowseActor(s *api.Scope, cursor *orphanCursor) error {
	if err := recordingAdmin(s); err != nil {
		return err
	}
	id, err := orphanArchiveID(s, c.root)
	if err != nil {
		return err
	}
	if id != cursor.archive {
		return errOrphanBrowseChanged
	}
	return nil
}

var errOrphanBrowseChanged = api.Fail(410, orphanBrowseChanged)

func (c *recordingCleanup) readOrphanPage(r *api.Request, archive *recordingcleanup.Archive, cursor *orphanCursor, token string) (orphanCandidatePage, error) {
	page := orphanCandidatePage{BrowseOnly: true, Page: cursor.last.Page + 1, Items: []orphanCandidate{}}
	if token != "" {
		page.Cursor = &token
	}
	seen := make([]seenOrphanCandidate, 0, 24)
	eof := false
	for page.Counts.Examined < 256 && len(seen) < 24 {
		name, err := cursor.directory.Next()
		if errors.Is(err, io.EOF) {
			eof = true
			break
		}
		if err != nil {
			return page, err
		}
		page.Counts.Examined++
		hash, valid := strings.CutSuffix(name, ".bin")
		if !valid || !fileeffects.ValidHash(hash) {
			if err := r.Read(recordingAdmin); err != nil {
				return page, err
			}
			page.Counts.Ignored++
			continue
		}
		clock, decision, err := cursor.directory.Observe(hash)
		if err != nil {
			return page, err
		}
		err = r.Read(func(s *api.Scope) error {
			if err := recordingAdmin(s); err != nil || decision.State != "" {
				return err
			}
			var err error
			decision, err = orphanCandidateDecision(s, hash, clock)
			return err
		})
		if err != nil {
			return page, err
		}
		if decision.State == "" {
			seen = append(seen, seenOrphanCandidate{hash, clock})
		} else {
			page.Counts.add(decision.State)
		}
	}
	if !cursor.directory.Bound(archive) {
		return page, api.Fail(410, orphanBrowseChanged)
	}
	err := r.Read(func(s *api.Scope) error {
		if err := c.orphanBrowseActor(s, cursor); err != nil {
			return err
		}
		page.CheckedAt = s.Now()
		for _, item := range seen {
			clock, decision, err := cursor.directory.Observe(item.hash)
			if err != nil {
				return err
			}
			if decision.State != "" || clock != item.clock {
				page.Counts.Unresolved++
				continue
			}
			decision, err = orphanCandidateDecision(s, item.hash, clock)
			if err != nil {
				return err
			}
			if decision.State != "" {
				page.Counts.add(decision.State)
				continue
			}
			page.Items = append(page.Items, orphanCandidate{item.hash, clock.Bytes()})
		}
		return nil
	})
	if err != nil {
		return page, err
	}
	if !cursor.directory.Bound(archive) {
		return page, api.Fail(410, orphanBrowseChanged)
	}
	if err := r.Read(func(s *api.Scope) error { return c.orphanBrowseActor(s, cursor) }); err != nil {
		return page, err
	}
	if !eof {
		var bytes [32]byte
		if _, err := rand.Read(bytes[:]); err != nil {
			return page, err
		}
		next := base64.RawURLEncoding.EncodeToString(bytes[:])
		page.Next = &next
	}
	return page, nil
}

func orphanCandidateDecision(s *api.Scope, hash string, clock recordingcleanup.OrphanAssetClock) (recordingcleanup.OrphanDecision, error) {
	decision, err := recordingcleanup.OrphanCandidateFence(s, hash, clock, s.Now())
	if errors.Is(err, recordingcleanup.ErrOrphanSchema) {
		err = api.Fail(503, err.Error())
	}
	return decision, err
}

func (c *recordingCleanup) orphanCandidateRoute() api.Route {
	return api.Route{Group: RecordingCleanupGroup, Method: http.MethodGet, Path: orphanCandidatesPath,
		NotReady: "recording cleanup awaits review", StartupOnly: true, Handle: c.orphanCandidates}
}
