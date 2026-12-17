package api

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"lantern/internal/frontdoor"
	"lantern/internal/jsjson"
	"lantern/internal/nodepath"
	"lantern/internal/origin"
	"lantern/internal/shutdown"
	"lantern/internal/store"
)

type Options struct {
	Store                   *store.Store
	Demo                    bool
	AllowDemoAdministration bool
	AllowDemoAcquisition    bool
	Logger                  *slog.Logger
	Clock                   func() time.Time
	Origin                  func(*http.Request) origin.Origin
	Hashes                  HashLimits
	SecureCookies           bool
	Standalone              bool
	NativeJellyfinMigration bool
	PTPTTitleExceptions     []string
	PTPTIndexerID           string
	PTPTIndexerName         string
	Shutdown                *shutdown.Grace
}

type Kernel struct {
	store                   *store.Store
	demo                    bool
	allowDemoAdministration bool
	allowDemoAcquisition    bool
	logger                  *slog.Logger
	clock                   func() time.Time
	origin                  func(*http.Request) origin.Origin
	limits                  *RateLimiter
	hasher                  *hasher
	secureCookies           bool
	standalone              bool
	nativeJellyfinMigration bool
	ptPTTitleExceptions     []string
	ptPTIndexerID           string
	ptPTIndexerName         string
	life                    context.Context
	cancel                  context.CancelFunc
	closing                 sync.Mutex
	closers                 []func()
	closed                  bool
	closeDone               chan struct{}
	pending                 sync.WaitGroup
	claims                  map[*Claim]bool
	selections              sync.RWMutex
	selectionListeners      []func(SelectionChange)
}

type SelectionChange struct {
	Device  string
	Profile string
	Account string
}

func (k *Kernel) Standalone() bool {
	return k.standalone
}

func (k *Kernel) OnSelectionChange(listener func(SelectionChange)) {
	if listener == nil {
		return
	}
	k.selections.Lock()
	k.selectionListeners = append(k.selectionListeners, listener)
	k.selections.Unlock()
}

func (k *Kernel) selectionChanged(tx *store.Tx, change SelectionChange) {
	if tx == nil || change == (SelectionChange{}) {
		return
	}
	tx.AfterCommit(func() {
		k.selections.RLock()
		listeners := k.selectionListeners
		k.selections.RUnlock()
		for _, listener := range listeners {
			listener(change)
		}
	})
}

func (k *Kernel) startTask() bool {
	k.closing.Lock()
	defer k.closing.Unlock()
	if k.closed {
		return false
	}
	k.pending.Add(1)
	return true
}

func (k *Kernel) Go(task func(context.Context)) bool {
	k.closing.Lock()
	defer k.closing.Unlock()
	if k.closed {
		return false
	}
	k.pending.Go(func() { task(k.life) })
	return true
}

func (k *Kernel) OnClose(close func()) {
	k.closing.Lock()
	if k.closed {
		k.closing.Unlock()
		close()
		return
	}
	k.closers = append(k.closers, close)
	k.closing.Unlock()
}

func (k *Kernel) Close() {
	k.closing.Lock()
	if k.closed {
		k.closing.Unlock()
		<-k.closeDone
		return
	}
	k.closed = true
	closers := k.closers
	k.closers = nil
	k.closing.Unlock()
	defer close(k.closeDone)
	k.cancel()
	for _, close := range closers {
		close()
	}
	k.pending.Wait()
	k.closing.Lock()
	claims := k.claims
	k.claims = nil
	k.closing.Unlock()
	releaseCtx := context.Background()
	grace := shutdown.From(k.life)
	select {
	case <-grace.Done():
		bounded, cancel := context.WithDeadline(releaseCtx, grace.Deadline())
		defer cancel()
		releaseCtx = bounded
	default:
	}
	for claim, release := range claims {
		if release {
			claim.releasePastTheLocalQueue(releaseCtx)
		}
	}
}

func NewKernel(options Options) *Kernel {
	clock := options.Clock
	if clock == nil {
		clock = time.Now
	}
	logger := options.Logger
	if logger == nil {
		logger = slog.Default()
	}
	life, cancel := context.WithCancel(options.Shutdown.Attach(context.Background()))
	return &Kernel{
		store:                   options.Store,
		demo:                    options.Demo,
		allowDemoAdministration: options.AllowDemoAdministration,
		allowDemoAcquisition:    options.AllowDemoAcquisition,
		logger:                  logger,
		clock:                   clock,
		origin:                  options.Origin,
		limits:                  NewRateLimiter(clock),
		hasher:                  newHasher(options.Hashes),
		secureCookies:           options.SecureCookies,
		standalone:              options.Standalone,
		nativeJellyfinMigration: options.NativeJellyfinMigration,
		ptPTTitleExceptions:     options.PTPTTitleExceptions,
		ptPTIndexerID:           options.PTPTIndexerID,
		ptPTIndexerName:         options.PTPTIndexerName,
		life:                    life,
		cancel:                  cancel,
		closeDone:               make(chan struct{}),
		claims:                  make(map[*Claim]bool),
	}
}

func (k *Kernel) now() int64 {
	return k.clock().UnixMilli()
}

type Response struct {
	Status       int
	Body         any
	CacheControl string
	RetryAfter   int
	SetCookie    string
	Payload      []byte
	ContentType  string
	Disposition  string
	Stream       func(w http.ResponseWriter, status int)
}

func JSON(body any) Response {
	return Response{Status: http.StatusOK, Body: body}
}

type Handler func(*Request) (Response, error)

var lanternAuthorization = regexp.MustCompile(`^Lantern(?:Device|Pair) `)

func (k *Kernel) serve(handle Handler, access Access, params map[string]string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		request, err := k.admit(r, access, params)
		if err != nil {
			k.reply(w, r, Response{}, err)
			return
		}
		response, err := handle(request)
		k.reply(w, r, response, err)
	})
}

func (k *Kernel) proceed(request *Request, handle Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		response, err := handle(request)
		k.reply(w, r, response, err)
	})
}

func (k *Kernel) refuse(err error) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		k.reply(w, r, Response{}, err)
	})
}

func (k *Kernel) reply(w http.ResponseWriter, r *http.Request, response Response, err error) {
	if err != nil {
		response = k.failure(r, err)
	}
	authorization, _ := header(r, "Authorization")
	pathname := nodepath.Pathname(r)
	pairing := pathname == "/api/tv-pairing" || pathname == "/api/tv-pairing/status"
	if strings.HasPrefix(pathname, "/api/apple-app/") || pathname == "/api/apple-app" {
		w.Header().Set("Referrer-Policy", "no-referrer")
	}
	k.write(w, response, pairing || lanternAuthorization.MatchString(authorization), r.Method == http.MethodHead)
}

func (k *Kernel) admit(r *http.Request, access Access, params map[string]string) (*Request, error) {
	ctx := r.Context()
	request := &Request{HTTP: r, params: params, kernel: k}
	switch access {
	case OpenAccess:
		return request, nil
	case PairingAccess:
		if marker, _ := header(r, "X-Lantern-Request"); marker != "1" {
			return nil, Fail(403, MessageNotFromLantern)
		}
		return request, nil
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		if err := k.checkMutation(ctx, r); err != nil {
			return nil, err
		}
	}
	if access == SessionAccess || access == DeviceAccess {
		device, err := k.session(ctx, k.store, r)
		if err != nil {
			return nil, err
		}
		if device == "" && access == DeviceAccess {
			return nil, Fail(401, MessageSignIn)
		}
		request.Device = device
		return request, nil
	}
	device, current, err := k.resolve(ctx, k.store, r)
	if err != nil {
		return nil, err
	}
	if err := k.touchGrant(ctx, device, current.AccountID); err != nil {
		return nil, err
	}
	if err := expectProfile(r, current); err != nil {
		return nil, err
	}
	request.Device, request.Profile = device, current
	return request, nil
}

func (k *Kernel) counted(r *http.Request, access Access, params map[string]string, count *Count) (http.Handler, bool) {
	return k.countedWithReply(r, access, params, count, nil)
}

func (k *Kernel) countedWithReply(r *http.Request, access Access, params map[string]string, count *Count, reply Handler) (http.Handler, bool) {
	request, err := k.admit(r, access, params)
	if err != nil {
		return k.refuse(err), true
	}
	if count.When != nil && !count.When(request) {
		return nil, false
	}
	if count.Before != nil {
		if err := count.Before(request); err != nil {
			return k.refuse(err), true
		}
	}
	if err := request.RateLimit(count.Key(request), count.Limit); err != nil {
		return k.refuse(err), true
	}
	if reply != nil {
		return k.proceed(request, reply), true
	}
	request.restoreBody()
	frontdoor.MarkRateLimitCounted(r, request.countedFamily)
	return nil, false
}

func (k *Kernel) inspected(r *http.Request, access Access, params map[string]string, inspect func(*Request) (bool, error), handle Handler) (http.Handler, bool) {
	request, err := k.admit(r, access, params)
	if err != nil {
		return k.refuse(err), true
	}
	toNode, err := inspect(request)
	if err != nil {
		return k.refuse(err), true
	}
	if toNode || handle == nil {
		if k.standalone {
			if handle == nil {
				return k.refuse(nativeUnavailable()), true
			}
			return k.refuse(UnprovenData()), true
		}
		request.restoreBody()
		frontdoor.MarkRateLimitCounted(r, request.countedFamily)
		return nil, false
	}
	return k.proceed(request, handle), true
}

func (k *Kernel) checkMutation(ctx context.Context, r *http.Request) error {
	if marker, _ := header(r, "X-Lantern-Request"); marker != "1" {
		return Fail(403, MessageNotFromLantern)
	}
	claimed, _ := header(r, "Origin")
	if claimed == "" || claimed == k.externalOrigin(r) {
		return nil
	}
	native, err := k.nativeSession(ctx, k.store, r)
	if err != nil {
		return err
	}
	if native == "" {
		return Fail(403, MessageCrossOrigin)
	}
	return nil
}

func (k *Kernel) externalOrigin(r *http.Request) string {
	if k.origin == nil {
		return ""
	}
	return k.origin(r).String()
}

type errorBody struct {
	Error string                  `json:"error"`
	Code  jsjson.Optional[string] `json:"code"`
}

func (k *Kernel) failure(r *http.Request, err error) Response {
	if errors.Is(err, ErrUnproven) {
		err = busy()
		if k.standalone {
			err = UnprovenData()
		}
	}
	var known *Error
	if errors.As(err, &known) {
		body := errorBody{Error: known.Message}
		if known.Code != "" {
			body.Code = jsjson.Some(known.Code)
		}
		return Response{Status: known.Status, Body: body, RetryAfter: known.RetryAfter}
	}
	path := r.URL.EscapedPath()
	pathname := nodepath.Pathname(r)
	if strings.HasPrefix(pathname, "/api/playback/") {
		k.logger.Error("Lantern playback request failed", "method", r.Method, "error_type", fmt.Sprintf("%T", err))
	} else if strings.HasPrefix(pathname, "/api/apple-app/") || pathname == "/api/apple-app" {
		k.logger.Error("Lantern Apple app request failed", "method", r.Method, "status", http.StatusInternalServerError, "error_type", fmt.Sprintf("%T", err))
	} else {
		k.logger.Error("Lantern request failed", "method", r.Method, "path", path, "error", err)
	}
	return Response{Status: http.StatusInternalServerError, Body: errorBody{Error: MessageInternal}}
}

func (k *Kernel) write(w http.ResponseWriter, response Response, cors, head bool) {
	if response.Stream != nil {
		h := w.Header()
		h.Set("Cache-Control", response.CacheControl)
		h.Set("Content-Type", response.ContentType)
		h.Set("X-Content-Type-Options", "nosniff")
		corsHeaders(h, cors)
		response.Stream(w, response.Status)
		return
	}
	payload, err := response.Payload, error(nil)
	if payload == nil {
		payload, err = jsjson.Marshal(response.Body)
	}
	if err != nil {
		k.logger.Error("Lantern could not encode a response", "error", err)
		response = Response{Status: http.StatusInternalServerError}
		payload, _ = jsjson.Marshal(errorBody{Error: MessageInternal})
	}
	cacheControl := response.CacheControl
	if cacheControl == "" {
		cacheControl = "no-store"
	}
	h := w.Header()
	h.Set("Cache-Control", cacheControl)
	contentType := response.ContentType
	if contentType == "" {
		contentType = "application/json"
	}
	h.Set("Content-Type", contentType)
	if response.Disposition != "" {
		h.Set("Content-Disposition", response.Disposition)
	}
	h.Set("X-Content-Type-Options", "nosniff")
	if !head {
		h.Set("Content-Length", strconv.Itoa(len(payload)))
	}
	if response.RetryAfter > 0 {
		h.Set("Retry-After", strconv.Itoa(response.RetryAfter))
	}
	if response.SetCookie != "" {
		h.Set("Set-Cookie", response.SetCookie)
	}
	corsHeaders(h, cors)
	w.WriteHeader(response.Status)
	if !head {
		_, _ = w.Write(payload)
	}
}

func corsHeaders(h http.Header, cors bool) {
	if cors {
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Methods", "GET,HEAD,POST,PATCH,DELETE,OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Authorization,Content-Type,X-Lantern-Request,X-Lantern-Profile")
		h.Set("Access-Control-Max-Age", "600")
	}
}
