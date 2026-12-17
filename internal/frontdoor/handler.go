package frontdoor

import (
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"lantern/internal/config"
	"lantern/internal/nodepath"
)

type Native interface {
	Claim(*http.Request) (http.Handler, bool)
}

type Deadlines struct {
	BodyProgress  time.Duration
	WriteProgress time.Duration
	UpstreamStall time.Duration
	UpstreamWrite time.Duration
}

func DefaultDeadlines() Deadlines {
	return Deadlines{
		BodyProgress:  30 * time.Second,
		WriteProgress: 120 * time.Second,
		UpstreamStall: 10 * time.Minute,
		UpstreamWrite: 30 * time.Second,
	}
}

func (d Deadlines) withDefaults() Deadlines {
	defaults := DefaultDeadlines()
	for _, pair := range []struct{ value, fallback *time.Duration }{
		{&d.BodyProgress, &defaults.BodyProgress},
		{&d.WriteProgress, &defaults.WriteProgress},
		{&d.UpstreamStall, &defaults.UpstreamStall},
		{&d.UpstreamWrite, &defaults.UpstreamWrite},
	} {
		if *pair.value <= 0 {
			*pair.value = *pair.fallback
		}
	}
	return d
}

type Options struct {
	Config    config.Config
	Native    Native
	Static    *StaticClient
	Logger    *slog.Logger
	Timeouts  UpstreamTimeouts
	Deadlines Deadlines
}

type Handler struct {
	logger              *slog.Logger
	clients             *clientLimiter
	verifyNodeSignOn    bool
	nativeHistoryImport bool
	limits              bodyLimits
	deadlines           Deadlines
	health              http.Handler
	native              Native
	static              *StaticClient
	policy              originPolicy
	proxy               http.Handler
}

func New(options Options) *Handler {
	logger := options.Logger
	if logger == nil {
		logger = slog.Default()
	}
	timeouts := options.Timeouts
	if timeouts == (UpstreamTimeouts{}) {
		timeouts = DefaultUpstreamTimeouts()
	}
	deadlines := options.Deadlines.withDefaults()
	transport := newTransport(timeouts, deadlines.UpstreamWrite)
	perClient := options.Config.MaxRequestsPerClient
	if perClient <= 0 {
		perClient = config.DefaultMaxRequestsPerClient
	}
	policy := originPolicy{public: options.Config.PublicOrigin, trust: options.Config.TrustedProxies}
	var health, fallback http.Handler = &standaloneHealth{}, http.HandlerFunc(standaloneAPI)
	if options.Config.Upstream != nil {
		health = newHealth(options.Config.Upstream, transport)
		fallback = newProxy(options.Config.Upstream, options.Config.InternalProxySecret, transport, deadlines.UpstreamStall, logger)
	}
	return &Handler{
		logger:              logger,
		clients:             newClientLimiter(perClient),
		verifyNodeSignOn:    options.Config.Upstream != nil && options.Config.SingleSignOnOrigin.IsZero(),
		nativeHistoryImport: options.Config.NativeRoutes.Standalone || slices.Contains(options.Config.NativeRoutes.Groups, "history-import"),
		limits:              bodyLimits{fallback: options.Config.MaxBodyBytes, larger: largerBodies},
		deadlines:           deadlines,
		health:              health,
		native:              options.Native,
		static:              options.Static,
		policy:              policy,
		proxy:               fallback,
	}
}

func (h *Handler) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	control := http.NewResponseController(rw)
	w := newProgressWriter(rw, control, h.deadlines.WriteProgress)
	defer h.reportStall(w, r)
	targetPath, _, _ := strings.Cut(r.RequestURI, "?")
	if targetPath == "*" || strings.Contains(targetPath, `\`) {
		h.refuse(w, r, control, http.StatusBadRequest, "Invalid URL")
		return
	}
	if name, nominated := nominatedProtectedHeader(r.Header); nominated {
		h.refuse(w, r, control, http.StatusBadRequest, "The Connection header lists "+name+", which must reach Lantern.")
		return
	}
	isHealth := r.URL.EscapedPath() == HealthPath
	if healthOnly(r.Context()) && !isHealth {
		w.Header().Set("Retry-After", "1")
		h.refuse(w, r, control, http.StatusServiceUnavailable, "Lantern is busy. Try again in a moment.")
		return
	}
	plan := h.policy.plan(r)
	if !isHealth {
		client := clientOf(r, plan)
		if !h.clients.acquire(client) {
			w.Header().Set("Retry-After", "1")
			h.refuse(w, r, control, http.StatusTooManyRequests, "Too many requests at once from your address. Try again in a moment.")
			return
		}
		defer h.clients.release(client)
	}
	pathname := nodePathname(r)
	if h.nativeHistoryImport && r.Method == http.MethodPost && historyUploadPath(pathname) {
		w.oversizeMessage = "This upload is too large."
	}
	limit := h.limits.forRequest(r.Method, pathname)
	if r.ContentLength > limit {
		h.refuse(w, r, control, http.StatusRequestEntityTooLarge, w.bodyMessage(bodyTooLarge))
		return
	}
	source := r.Body
	if r.ContentLength != 0 && source != nil && source != http.NoBody {
		w.body = newGuardedBody(source, control, limit, h.deadlines.BodyProgress)
		r.Body = w.body
		defer h.settle(w, r, control, source)
	}
	if refused, ok := plan.checkOrigin(r); ok {
		h.refuse(w, r, control, refused.status, refused.message)
		return
	}
	cleanRequest(r, plan)
	r = r.WithContext(withBody(withPlan(r.Context(), plan), w.body))
	if handler := h.route(r, plan); handler != nil {
		handler.ServeHTTP(w, r)
		return
	}
	if h.verifyNodeSignOn && plan.authoritative() && r.Method == http.MethodPost {
		if path, ok := nodeAPIPath(pathname); ok && path == "auth/oidc/start" {
			h.refuse(w, r, control, http.StatusServiceUnavailable, "Single sign-on cannot start on this address: lanternd was not given LANTERN_OIDC_REDIRECT_URI.")
			return
		}
	}
	h.proxy.ServeHTTP(w, r)
}

func (h *Handler) refuse(w *progressWriter, r *http.Request, control *http.ResponseController, status int, message string) {
	if r.ContentLength != 0 || healthOnly(r.Context()) {
		w.Header().Set("Connection", "close")
	}
	writeError(w, status, message)
	_ = w.FlushError()
	if status == http.StatusRequestEntityTooLarge {
		drainRefusedBody(r, r.Body, control, r.ContentLength, false)
	}
}

func (h *Handler) settle(w *progressWriter, r *http.Request, control *http.ResponseController, source io.Reader) {
	w.body.Close()
	outcome, _ := w.body.state()
	if outcome != bodyHealthy && !w.wroteHeader {
		w.WriteHeader(outcome.status())
	}
	if w.replaced == bodyTooLarge {
		drainRefusedBody(r, source, control, drainBytes, true)
	}
}

func (h *Handler) reportStall(w *progressWriter, r *http.Request) {
	if w.stalled {
		h.logger.Warn("client stopped reading; response cut", "method", r.Method, "after", h.deadlines.WriteProgress)
	}
	if outcome, _ := w.body.state(); outcome == bodyStalled {
		h.logger.Warn("request body stopped arriving; answered 408", "method", r.Method, "after", h.deadlines.BodyProgress)
	}
}

func reservedNotFound(w http.ResponseWriter, r *http.Request) {
	const payload = `{"error":"Not found."}`
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Content-Type", "application/json")
	h.Set("X-Content-Type-Options", "nosniff")
	if r.Method != http.MethodHead {
		h.Set("Content-Length", strconv.Itoa(len(payload)))
	}
	w.WriteHeader(http.StatusNotFound)
	if r.Method != http.MethodHead {
		_, _ = io.WriteString(w, payload)
	}
}

func (h *Handler) route(r *http.Request, plan requestPlan) http.Handler {
	pathname := nodePathname(r)
	if nodepath.AppleApp(pathname) {
		if h.native != nil && !plan.node.IsZero() {
			if handler, claimed := h.native.Claim(r); claimed {
				return handler
			}
		}
		return http.HandlerFunc(reservedNotFound)
	}
	if r.URL.EscapedPath() == HealthPath {
		if healthOnly(r.Context()) {
			return closing{h.health}
		}
		return h.health
	}
	if h.native != nil && !plan.node.IsZero() {
		if handler, ok := h.unsupportedAPI(r, nodePathname(r)); ok {
			return handler
		}
		if handler, ok := h.native.Claim(r); ok {
			return handler
		}
	}
	if h.static != nil {
		if handler, ok := h.static.claim(r); ok {
			return handler
		}
	}
	return nil
}
