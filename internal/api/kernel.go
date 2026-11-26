package api

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"lantern/internal/jsjson"
	"lantern/internal/origin"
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
}

func JSON(body any) Response {
	return Response{Status: http.StatusOK, Body: body}
}

type Handler func(*Request) (Response, error)

var lanternAuthorization = regexp.MustCompile(`^Lantern(?:Device|Pair) `)

func (k *Kernel) serve(handle Handler, params map[string]string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization, _ := header(r, "Authorization")
		response, err := k.run(r, handle, params)
		if err != nil {
			response = k.failure(r, err)
		}
		k.write(w, response, lanternAuthorization.MatchString(authorization))
	})
}

func (k *Kernel) run(r *http.Request, handle Handler, params map[string]string) (Response, error) {
	ctx := r.Context()
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		if err := k.checkMutation(ctx, r); err != nil {
			return Response{}, err
		}
	}
	device, current, err := k.resolve(ctx, k.store, r)
	if err != nil {
		return Response{}, err
	}
	if err := k.touchGrant(ctx, device, current.AccountID); err != nil {
		return Response{}, err
	}
	if err := expectProfile(r, current); err != nil {
		return Response{}, err
	}
	return handle(&Request{HTTP: r, Device: device, Profile: current, params: params, kernel: k})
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
	var known *Error
	if errors.As(err, &known) {
		body := errorBody{Error: known.Message}
		if known.Code != "" {
			body.Code = jsjson.Some(known.Code)
		}
		return Response{Status: known.Status, Body: body, RetryAfter: known.RetryAfter}
	}
	k.logger.Error("Lantern request failed", "method", r.Method, "path", r.URL.EscapedPath(), "error", err)
	return Response{Status: http.StatusInternalServerError, Body: errorBody{Error: MessageInternal}}
}

func (k *Kernel) write(w http.ResponseWriter, response Response, cors bool) {
	payload, err := jsjson.Marshal(response.Body)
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
	h.Set("Content-Type", "application/json")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Length", strconv.Itoa(len(payload)))
	if response.RetryAfter > 0 {
		h.Set("Retry-After", strconv.Itoa(response.RetryAfter))
	}
	if cors {
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Methods", "GET,HEAD,POST,PATCH,DELETE,OPTIONS")
		h.Set("Access-Control-Allow-Headers", "Authorization,Content-Type,X-Lantern-Request,X-Lantern-Profile")
		h.Set("Access-Control-Max-Age", "600")
	}
	w.WriteHeader(response.Status)
	_, _ = w.Write(payload)
}
