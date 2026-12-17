package api

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"lantern/internal/frontdoor"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/origin"
	"lantern/internal/store"
)

const MaxBodyBytes = 16384

type Request struct {
	HTTP          *http.Request
	Device        string
	Profile       Profile
	params        map[string]string
	kernel        *Kernel
	body          []byte
	bodyRead      bool
	countedFamily string
	scopeCheck    func(*Scope) error
}

func (r *Request) Standalone() bool {
	return r.kernel.standalone
}

func (r *Request) HandBack(needed bool, refusal error) (bool, error) {
	if needed && r.Standalone() {
		return false, refusal
	}
	return needed, nil
}

func (r *Request) Param(name string) string {
	return r.params[name]
}

func (r *Request) BindScope(request *http.Request, scope *Scope, params map[string]string, check func(*Scope) error) *Request {
	bound := *r
	bound.HTTP, bound.Device, bound.Profile, bound.params, bound.scopeCheck = request, scope.Device, scope.Profile, params, check
	return &bound
}

func (r *Request) bind(ctx context.Context, q store.Querier) (*Scope, error) {
	profile, err := r.kernel.active(ctx, q, r.Device)
	if err != nil {
		return nil, err
	}
	scope := &Scope{Device: r.Device, Profile: profile, ctx: ctx, q: q, kernel: r.kernel}
	if r.scopeCheck != nil {
		if err := r.scopeCheck(scope); err != nil {
			return nil, err
		}
	}
	return scope, nil
}

func (r *Request) Cookie(name string) (string, bool) {
	return cookie(r.HTTP, name)
}

func (r *Request) SearchParam(name string) (string, bool) {
	return searchParam(r.HTTP, name)
}

func (r *Request) Kernel() *Kernel {
	return r.kernel
}

func (r *Request) Context() context.Context {
	return r.HTTP.Context()
}

func (r *Request) Now() int64 {
	return r.kernel.now()
}

func (r *Request) ExternalOrigin() origin.Origin {
	if r.kernel.origin != nil {
		return r.kernel.origin(r.HTTP)
	}
	return origin.Origin{}
}

func (r *Request) SessionCookie(raw string) string {
	cookie := deviceCookie + "=" + raw + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"
	if r.kernel.secureCookies || (r.kernel.origin != nil && r.kernel.origin(r.HTTP).Secure()) {
		cookie += "; Secure"
	}
	return cookie
}

func (r *Request) LanternDeviceHeader() bool {
	authorization, _ := header(r.HTTP, "Authorization")
	return strings.HasPrefix(authorization, "LanternDevice ")
}

func (r *Request) Header(name string) (string, bool) {
	return header(r.HTTP, name)
}

func (r *Request) RateLimit(key string, maximum int) error {
	if err := r.kernel.limits.Hit(key, maximum); err != nil {
		return err
	}
	r.countedFamily, _, _ = strings.Cut(key, ":")
	return nil
}

func (r *Request) MarkRateLimitCounted() {
	frontdoor.MarkRateLimitCounted(r.HTTP, r.countedFamily)
}

type Scope struct {
	Device  string
	Profile Profile
	ctx     context.Context
	q       store.Querier
	kernel  *Kernel
	scope   libraryScope
}

func (s *Scope) Standalone() bool {
	return s.kernel.standalone
}

func (s *Scope) ServesJellyfinMigrationAssets() bool {
	return !s.kernel.standalone || s.kernel.nativeJellyfinMigration
}

func (s *Scope) PTPTTitleExceptions() []string {
	return s.kernel.ptPTTitleExceptions
}

func (s *Scope) PTPTIndexer() (id, name string) {
	return s.kernel.ptPTIndexerID, s.kernel.ptPTIndexerName
}

func (s *Scope) Context() context.Context {
	return s.ctx
}

func (s *Scope) Now() int64 {
	return s.kernel.now()
}

func (s *Scope) QueryRow(query string, args ...any) store.Row {
	return s.q.QueryRow(s.ctx, query, args...)
}

func (s *Scope) Query(query string, args ...any) (*sql.Rows, error) {
	return s.q.Query(s.ctx, query, args...)
}

func (s *Scope) TableInfo(table string) ([]store.Column, error) {
	if tx, ok := s.q.(interface {
		TableInfo(context.Context, string) ([]store.Column, error)
	}); ok {
		return tx.TableInfo(s.ctx, table)
	}
	return nil, errReadOnly
}

func (s *Scope) IndexColumns(index string) ([]string, error) {
	if tx, ok := s.q.(interface {
		IndexColumns(context.Context, string) ([]string, error)
	}); ok {
		return tx.IndexColumns(s.ctx, index)
	}
	return nil, errReadOnly
}

type Writing struct {
	Scope
	tx *store.Tx
}

func (w *Writing) Exec(query string, args ...any) (sql.Result, error) {
	return w.tx.Exec(w.ctx, query, args...)
}

func (w *Writing) SelectionChanged(change SelectionChange) {
	w.kernel.selectionChanged(w.tx, change)
}

func (r *Request) Read(work func(*Scope) error) error {
	ctx := r.Context()
	return r.kernel.store.Read(ctx, func(tx *store.ReadTx) error {
		if r.scopeCheck != nil {
			scope, err := r.bind(ctx, tx)
			if err != nil {
				return err
			}
			return work(scope)
		}
		device, current, err := r.kernel.resolve(ctx, tx, r.HTTP)
		if err != nil {
			return err
		}
		if r.Profile.ID != "" && current.ID != r.Profile.ID {
			return Fail(409, MessageProfileSwitched)
		}
		if err := expectProfile(r.HTTP, current); err != nil {
			return err
		}
		return work(&Scope{Device: device, Profile: current, ctx: ctx, q: tx, kernel: r.kernel})
	})
}

func (r *Request) ReadLive(work func(*Scope) error) error {
	ctx := r.Context()
	return r.kernel.store.Read(ctx, func(tx *store.ReadTx) error {
		scope, err := r.bind(ctx, tx)
		if err != nil {
			return err
		}
		return work(scope)
	})
}

func (r *Request) Write(work func(*Writing) error) error {
	return r.write(r.kernel.store.Write, work)
}

func (r *Request) write(open func(context.Context, func(*store.Tx) error) error, work func(*Writing) error) error {
	return r.writeContext(r.Context(), open, work)
}

func (r *Request) writeContext(ctx context.Context, open func(context.Context, func(*store.Tx) error) error, work func(*Writing) error) error {
	err := open(ctx, func(tx *store.Tx) error {
		scope, err := r.bind(ctx, tx)
		if err != nil {
			return err
		}
		if scope.Profile.ID != r.Profile.ID {
			return Fail(409, MessageProfileSwitched)
		}
		return work(&Writing{Scope: *scope, tx: tx})
	})
	if errors.Is(err, store.ErrOverloaded) || errors.Is(err, store.ErrLocked) {
		return busy()
	}
	return err
}

func (s *Scope) Profiles(device string) ([]Profile, error) {
	return s.kernel.profiles(s.ctx, s.q, device)
}

type Session struct {
	Device string
	ctx    context.Context
	q      store.Querier
	tx     *store.Tx
	kernel *Kernel
}

var errReadOnly = errors.New("api: this session reads only; use Request.WriteSession")

func (s *Session) Now() int64 {
	return s.kernel.now()
}

func (s *Session) Demo() bool {
	return s.kernel.demo
}

func (s *Session) AllowDemoAdministration() bool {
	return s.kernel.allowDemoAdministration || s.kernel.allowDemoAcquisition
}

func (s *Session) QueryRow(query string, args ...any) store.Row {
	return s.q.QueryRow(s.ctx, query, args...)
}

func (s *Session) Query(query string, args ...any) (*sql.Rows, error) {
	return s.q.Query(s.ctx, query, args...)
}

func (s *Session) Exec(query string, args ...any) (sql.Result, error) {
	if s.tx == nil {
		return nil, errReadOnly
	}
	return s.tx.Exec(s.ctx, query, args...)
}

func (s *Session) SelectionChanged(change SelectionChange) {
	s.kernel.selectionChanged(s.tx, change)
}

func (s *Session) Profiles(device string) ([]Profile, error) {
	return s.kernel.profiles(s.ctx, s.q, device)
}

func (s *Session) ActiveProfile(device string) (Profile, error) {
	return s.kernel.active(s.ctx, s.q, device)
}

func (s *Session) ActiveScope(device string) (*Scope, error) {
	profile, err := s.ActiveProfile(device)
	if err != nil {
		return nil, err
	}
	scope := &Scope{Device: device, Profile: profile, ctx: s.ctx, q: s.q, kernel: s.kernel}
	if _, err := scope.libraryScope(); err != nil {
		return nil, err
	}
	return scope, nil
}

func (s *Session) ActiveWriting(device string) (*Writing, error) {
	if s.tx == nil {
		return nil, errReadOnly
	}
	scope, err := s.ActiveScope(device)
	if err != nil {
		return nil, err
	}
	return &Writing{Scope: *scope, tx: s.tx}, nil
}

func (r *Request) ReadOpen(work func(*Session) error) error {
	ctx := r.Context()
	return r.kernel.store.Read(ctx, func(tx *store.ReadTx) error {
		return work(&Session{ctx: ctx, q: tx, kernel: r.kernel})
	})
}

func (r *Request) WriteOpen(work func(*Session) error) error {
	return r.writeOpen(r.Context(), work)
}

func (r *Request) WriteOpenCleanup(timeout time.Duration, work func(*Session) error) error {
	if !r.kernel.startTask() {
		return context.Canceled
	}
	defer r.kernel.pending.Done()
	ctx, cancel := context.WithTimeout(r.kernel.Context(), timeout)
	defer cancel()
	return r.writeOpen(ctx, work)
}

func (r *Request) writeOpen(ctx context.Context, work func(*Session) error) error {
	err := r.kernel.store.Write(ctx, func(tx *store.Tx) error {
		return work(&Session{ctx: ctx, q: tx, tx: tx, kernel: r.kernel})
	})
	if errors.Is(err, store.ErrOverloaded) || errors.Is(err, store.ErrLocked) {
		return busy()
	}
	return err
}

func (r *Request) ReadSession(work func(*Session) error) error {
	ctx := r.Context()
	return r.kernel.store.Read(ctx, func(tx *store.ReadTx) error {
		device, err := r.kernel.session(ctx, tx, r.HTTP)
		if err != nil {
			return err
		}
		return work(&Session{Device: device, ctx: ctx, q: tx, kernel: r.kernel})
	})
}

func (r *Request) WriteSession(work func(*Session) error) error {
	ctx := r.Context()
	err := r.kernel.store.Write(ctx, func(tx *store.Tx) error {
		device, err := r.kernel.session(ctx, tx, r.HTTP)
		if err != nil {
			return err
		}
		return work(&Session{Device: device, ctx: ctx, q: tx, tx: tx, kernel: r.kernel})
	})
	if errors.Is(err, store.ErrOverloaded) || errors.Is(err, store.ErrLocked) {
		return busy()
	}
	return err
}

func (r *Request) readBody() ([]byte, error) {
	if r.bodyRead {
		return r.body, nil
	}
	if r.HTTP.ContentLength > MaxBodyBytes {
		return nil, Fail(413, MessageTooLarge)
	}
	raw, err := io.ReadAll(io.LimitReader(r.HTTP.Body, MaxBodyBytes+1))
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return nil, Fail(413, MessageTooLarge)
	}
	if err != nil {
		return nil, err
	}
	if len(raw) > MaxBodyBytes {
		return nil, Fail(413, MessageTooLarge)
	}
	r.body, r.bodyRead = raw, true
	return raw, nil
}

func (r *Request) restoreBody() {
	if r.bodyRead {
		r.HTTP.Body = io.NopCloser(bytes.NewReader(r.body))
	}
}

func (r *Request) ReadJSON() (any, error) {
	raw, err := r.readBody()
	if err != nil {
		return nil, err
	}
	text := jsstring.DecodeStrippingBOM(raw)
	if text == "" {
		text = "{}"
	}
	value, err := jsjson.Parse(text)
	if err != nil {
		return nil, invalidFields()
	}
	return value, nil
}

func (r *Request) ReadStrictJSON(message string) (any, error) {
	raw, err := r.readBody()
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(raw) {
		return nil, Fail(400, message)
	}
	value, err := jsjson.Parse(jsstring.Decode(raw))
	if err != nil {
		return nil, Fail(400, message)
	}
	return value, nil
}

func (s *Scope) DatabaseStats() (store.DatabaseStats, error) {
	if tx, ok := s.q.(*store.ReadTx); ok {
		return tx.DatabaseStats(s.ctx)
	}
	return store.DatabaseStats{}, errReadOnly
}
