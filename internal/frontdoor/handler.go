package frontdoor

import (
	"io"
	"log/slog"
	"net/http"
	"time"

	"lantern/internal/config"
)

type Native interface {
	Claim(*http.Request) (http.Handler, bool)
}

type Deadlines struct {
	BodyProgress  time.Duration
	WriteProgress time.Duration
	UpstreamStall time.Duration
}

func DefaultDeadlines() Deadlines {
	return Deadlines{
		BodyProgress:  30 * time.Second,
		WriteProgress: 120 * time.Second,
		UpstreamStall: 10 * time.Minute,
	}
}

type Options struct {
	Config    config.Config
	Native    Native
	Logger    *slog.Logger
	Timeouts  UpstreamTimeouts
	Deadlines Deadlines
}

type Handler struct {
	logger    *slog.Logger
	limits    bodyLimits
	deadlines Deadlines
	health    http.Handler
	native    Native
	policy    originPolicy
	proxy     http.Handler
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
	deadlines := options.Deadlines
	if deadlines == (Deadlines{}) {
		deadlines = DefaultDeadlines()
	}
	transport := newTransport(timeouts)
	policy := originPolicy{public: options.Config.PublicOrigin, trust: options.Config.TrustedProxies}
	return &Handler{
		logger:    logger,
		limits:    bodyLimits{fallback: options.Config.MaxBodyBytes, larger: largerBodies},
		deadlines: deadlines,
		health:    newHealth(options.Config.Upstream, transport),
		native:    options.Native,
		policy:    policy,
		proxy:     newProxy(options.Config.Upstream, transport, deadlines.UpstreamStall, logger),
	}
}

func (h *Handler) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	control := http.NewResponseController(rw)
	w := newProgressWriter(rw, control, h.deadlines.WriteProgress)
	defer h.reportStall(w, r)
	if name, nominated := nominatedProtectedHeader(r.Header); nominated {
		h.refuse(w, r, control, http.StatusBadRequest, "The Connection header lists "+name+", which must reach Lantern.")
		return
	}
	limit := h.limits.forRequest(r.Method, nodePathname(r))
	if r.ContentLength > limit {
		h.refuse(w, r, control, http.StatusRequestEntityTooLarge, bodyTooLarge.message())
		return
	}
	source := r.Body
	if r.ContentLength != 0 && source != nil && source != http.NoBody {
		w.body = newGuardedBody(source, control, limit, h.deadlines.BodyProgress)
		r.Body = w.body
		defer h.settle(w, r, control, source)
	}
	plan := h.policy.plan(r)
	if refused, ok := plan.checkOrigin(r); ok {
		h.refuse(w, r, control, refused.status, refused.message)
		return
	}
	cleanRequest(r, plan)
	r = r.WithContext(withBody(withPlan(r.Context(), plan), w.body))
	h.route(r, plan).ServeHTTP(w, r)
}

func (h *Handler) refuse(w *progressWriter, r *http.Request, control *http.ResponseController, status int, message string) {
	if r.ContentLength != 0 {
		w.Header().Set("Connection", "close")
	}
	writeError(w, status, message)
	_ = w.FlushError()
	if status == http.StatusRequestEntityTooLarge {
		drainRefusedBody(r, r.Body, control, r.ContentLength)
	}
}

func (h *Handler) settle(w *progressWriter, r *http.Request, control *http.ResponseController, source io.Reader) {
	w.body.Close()
	outcome, _ := w.body.state()
	if outcome != bodyHealthy && !w.wroteHeader {
		w.WriteHeader(outcome.status())
	}
	if w.replaced == bodyTooLarge {
		drainRefusedBody(r, source, control, drainBytes)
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

func (h *Handler) route(r *http.Request, plan requestPlan) http.Handler {
	if r.URL.EscapedPath() == HealthPath {
		return h.health
	}
	if h.native != nil && !plan.node.IsZero() {
		if handler, ok := h.native.Claim(r); ok {
			return handler
		}
	}
	return h.proxy
}
