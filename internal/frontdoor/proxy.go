package frontdoor

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"lantern/internal/nodepath"
)

type UpstreamTimeouts struct {
	Dial           time.Duration
	ResponseHeader time.Duration
	IdleConnection time.Duration
}

func DefaultUpstreamTimeouts() UpstreamTimeouts {
	return UpstreamTimeouts{
		Dial:           5 * time.Second,
		ResponseHeader: 10 * time.Minute,
		IdleConnection: 3 * time.Second,
	}
}

var errUpstreamNotLoopback = errors.New("the upstream address is not a loopback address")

func onlyLoopback(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return errUpstreamNotLoopback
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.Unmap().IsLoopback() {
		return errUpstreamNotLoopback
	}
	return nil
}

type progressConn struct {
	net.Conn
	timeout time.Duration
	stalled atomic.Bool
}

func (c *progressConn) Write(p []byte) (int, error) {
	written := 0
	for written < len(p) {
		end := min(written+writeSlice, len(p))
		_ = c.Conn.SetWriteDeadline(time.Now().Add(c.timeout))
		n, err := c.Conn.Write(p[written:end])
		written += n
		if err != nil {
			if isTimeout(err) {
				c.stalled.Store(true)
			}
			return written, err
		}
	}
	return written, nil
}

func (c *progressConn) Close() error {
	if tcp, ok := c.Conn.(*net.TCPConn); ok && c.stalled.Load() {
		_ = tcp.SetLinger(0)
	}
	return c.Conn.Close()
}

func newTransport(timeouts UpstreamTimeouts, writeProgress time.Duration) *http.Transport {
	dialer := &net.Dialer{Timeout: timeouts.Dial, KeepAlive: 30 * time.Second, Control: onlyLoopback}
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := dialer.DialContext(ctx, network, address)
		if err != nil {
			return nil, err
		}
		return &progressConn{Conn: conn, timeout: writeProgress}, nil
	}
	return &http.Transport{
		Proxy:                 nil,
		DialContext:           dial,
		ResponseHeaderTimeout: timeouts.ResponseHeader,
		IdleConnTimeout:       timeouts.IdleConnection,
		MaxIdleConns:          128,
		MaxIdleConnsPerHost:   128,
		DisableCompression:    true,
		ForceAttemptHTTP2:     false,
	}
}

var errUpstreamStalled = errors.New("the upstream stopped sending the response body")

type proxy struct {
	reverse *httputil.ReverseProxy
	stall   time.Duration
	logger  *slog.Logger
}

type stallKey struct{}

type stallWatch struct {
	cancel context.CancelCauseFunc
	after  time.Duration
	logger *slog.Logger
}

func newProxy(upstream *url.URL, secret string, transport http.RoundTripper, stall time.Duration, logger *slog.Logger) *proxy {
	return &proxy{
		stall:  stall,
		logger: logger,
		reverse: &httputil.ReverseProxy{
			Rewrite:        func(pr *httputil.ProxyRequest) { rewrite(pr, upstream, secret) },
			Transport:      transport,
			FlushInterval:  -1,
			ModifyResponse: modifyResponse,
			ErrorHandler:   upstreamFailure(logger),
			ErrorLog:       slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
		},
	}
}

func (p *proxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	r.Header.Del("Upgrade")
	ctx, cancel := context.WithCancelCause(r.Context())
	defer cancel(nil)
	ctx = context.WithValue(ctx, stallKey{}, stallWatch{cancel: cancel, after: p.stall, logger: p.logger})
	p.reverse.ServeHTTP(w, r.WithContext(ctx))
}

func rewrite(pr *httputil.ProxyRequest, upstream *url.URL, secret string) {
	pr.SetURL(upstream)
	pr.Out.Host = pr.In.Host
	pr.Out.URL.RawQuery = pr.In.URL.RawQuery
	pr.Out.Trailer = pr.In.Trailer
	pr.Out.Header.Del("Expect")
	if family, ok := pr.In.Context().Value(countedRateLimitKey{}).(string); ok && secret != "" {
		pr.Out.Header.Set(countedRateLimitHeader, family)
		pr.Out.Header.Set(internalProxySecretHeader, secret)
	}
	for _, name := range forwardingHeaders {
		if values := pr.In.Header.Values(name); len(values) > 0 {
			pr.Out.Header[name] = append([]string(nil), values...)
		}
	}
}

func modifyResponse(response *http.Response) error {
	ctx := response.Request.Context()
	if planFrom(ctx).external.Secure() {
		addSecureToCookies(response.Header)
	}
	if _, finished := bodyFrom(ctx).state(); !finished {
		response.Header.Set("Connection", "close")
	}
	if watch, ok := ctx.Value(stallKey{}).(stallWatch); ok && watch.after > 0 && response.Body != nil && response.Body != http.NoBody {
		response.Body = watch.observe(response.Body, response.Request.Method)
	}
	return nil
}

type stallingBody struct {
	io.ReadCloser
	timer *time.Timer
	after time.Duration
}

func (w stallWatch) observe(body io.ReadCloser, method string) io.ReadCloser {
	timer := time.AfterFunc(w.after, func() {
		w.logger.Warn("upstream response stalled; cutting the request", "method", method, "after", w.after)
		w.cancel(errUpstreamStalled)
	})
	timer.Stop()
	return &stallingBody{ReadCloser: body, timer: timer, after: w.after}
}

func (b *stallingBody) Read(p []byte) (int, error) {
	b.timer.Reset(b.after)
	n, err := b.ReadCloser.Read(p)
	b.timer.Stop()
	return n, err
}

func (b *stallingBody) Close() error {
	b.timer.Stop()
	return b.ReadCloser.Close()
}

func addSecureToCookies(header http.Header) {
	cookies := header["Set-Cookie"]
	for i, cookie := range cookies {
		if !hasSecureAttribute(cookie) {
			cookies[i] = cookie + "; Secure"
		}
	}
}

func hasSecureAttribute(cookie string) bool {
	attributes := strings.Split(cookie, ";")
	for _, attribute := range attributes[1:] {
		name, _, _ := strings.Cut(attribute, "=")
		if strings.EqualFold(strings.TrimSpace(name), "Secure") {
			return true
		}
	}
	return false
}

func upstreamFailure(logger *slog.Logger) func(http.ResponseWriter, *http.Request, error) {
	return func(w http.ResponseWriter, r *http.Request, err error) {
		var body *bodyError
		switch {
		case errors.As(err, &body):
			writeError(w, body.outcome.status(), body.outcome.message())
		case r.Context().Err() != nil:
			logger.Debug("client went away before the upstream answered", "method", r.Method)
		case isTimeout(err):
			if strings.HasPrefix(nodepath.Pathname(r), "/api/apple-app/") {
				logger.Warn("Lantern Apple app upstream request failed", "method", r.Method, "error_type", fmt.Sprintf("%T", err))
			} else {
				logger.Warn("upstream timed out", "method", r.Method, "error", err)
			}
			writeError(w, http.StatusGatewayTimeout, "Lantern took too long to answer. Try again in a moment.")
		default:
			if strings.HasPrefix(nodepath.Pathname(r), "/api/apple-app/") {
				logger.Warn("Lantern Apple app upstream request failed", "method", r.Method, "error_type", fmt.Sprintf("%T", err))
			} else {
				logger.Warn("upstream unavailable", "method", r.Method, "error", err)
			}
			writeError(w, http.StatusBadGateway, "Lantern is not available right now. Try again in a moment.")
		}
	}
}

func isTimeout(err error) bool {
	var network net.Error
	return errors.As(err, &network) && network.Timeout()
}
