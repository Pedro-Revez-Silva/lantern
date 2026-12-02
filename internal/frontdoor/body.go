package frontdoor

import (
	"context"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

type largerBody struct {
	method   string
	pathname string
	bytes    int64
}

var largerBodies = []largerBody{
	{method: http.MethodPost, pathname: "/api/history-import/previews", bytes: 4 << 20},
}

var historyBodyPath = regexp.MustCompile(`^/api/history-import/(?:previews(?:/[a-f0-9]{32}/(?:decisions|commit|discard))?|sources/[a-f0-9]{64}/unlink)/?$`)

func historyUploadPath(path string) bool { return historyBodyPath.MatchString(path) }

type bodyLimits struct {
	fallback int64
	larger   []largerBody
}

func (l bodyLimits) forRequest(method, pathname string) int64 {
	for _, entry := range l.larger {
		if method == entry.method && strings.TrimSuffix(pathname, "/") == entry.pathname {
			return max(l.fallback, entry.bytes)
		}
	}
	return l.fallback
}

type bodyOutcome int

const (
	bodyHealthy bodyOutcome = iota
	bodyTooLarge
	bodyStalled
)

type bodyError struct {
	outcome bodyOutcome
}

func (e *bodyError) Error() string {
	return e.outcome.message()
}

func (o bodyOutcome) status() int {
	if o == bodyStalled {
		return http.StatusRequestTimeout
	}
	return http.StatusRequestEntityTooLarge
}

func (o bodyOutcome) message() string {
	if o == bodyStalled {
		return "The request body stopped arriving. Try again."
	}
	return "Request too large."
}

type guardedBody struct {
	mu        sync.Mutex
	source    io.ReadCloser
	control   *http.ResponseController
	progress  time.Duration
	remaining int64
	closed    bool
	sawEOF    bool
	outcome   bodyOutcome
}

func newGuardedBody(source io.ReadCloser, control *http.ResponseController, limit int64, progress time.Duration) *guardedBody {
	body := &guardedBody{source: source, control: control, progress: progress, remaining: limit}
	_ = control.SetReadDeadline(time.Now().Add(progress))
	return body
}

func (b *guardedBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return 0, http.ErrBodyReadAfterClose
	}
	if b.outcome != bodyHealthy {
		outcome := b.outcome
		b.mu.Unlock()
		return 0, &bodyError{outcome: outcome}
	}
	if b.sawEOF {
		b.mu.Unlock()
		return 0, io.EOF
	}
	_ = b.control.SetReadDeadline(time.Now().Add(b.progress))
	if int64(len(p)) > b.remaining+1 {
		p = p[:b.remaining+1]
	}
	b.mu.Unlock()
	n, err := b.source.Read(p)
	b.mu.Lock()
	defer b.mu.Unlock()
	if int64(n) > b.remaining {
		n = int(b.remaining)
		b.remaining = 0
		b.outcome = bodyTooLarge
		return n, &bodyError{outcome: bodyTooLarge}
	}
	b.remaining -= int64(n)
	switch {
	case errors.Is(err, io.EOF):
		b.sawEOF = true
	case isTimeout(err):
		b.outcome = bodyStalled
		return n, &bodyError{outcome: bodyStalled}
	}
	return n, err
}

func (b *guardedBody) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.closed = true
	return nil
}

func (b *guardedBody) state() (bodyOutcome, bool) {
	if b == nil {
		return bodyHealthy, true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.outcome, b.sawEOF
}

type bodyKey struct{}

func withBody(ctx context.Context, body *guardedBody) context.Context {
	return context.WithValue(ctx, bodyKey{}, body)
}

func bodyFrom(ctx context.Context) *guardedBody {
	body, _ := ctx.Value(bodyKey{}).(*guardedBody)
	return body
}

const (
	drainBytes = 8 << 20
	drainTime  = 5 * time.Second
)

func drainRefusedBody(r *http.Request, source io.Reader, control *http.ResponseController, budget int64, continued bool) {
	if (!continued && strings.EqualFold(r.Header.Get("Expect"), "100-continue")) || source == nil || source == http.NoBody {
		return
	}
	_ = control.SetReadDeadline(time.Now().Add(drainTime))
	_, _ = io.CopyN(io.Discard, source, min(budget, drainBytes))
}
