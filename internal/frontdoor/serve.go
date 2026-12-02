package frontdoor

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"lantern/internal/shutdown"
)

const ShutdownGrace = 8 * time.Second

var ErrShutdownForced = errors.New("lanternd did not finish draining within the shutdown grace")

func NewServer(handler http.Handler, logger *slog.Logger) *http.Server {
	return &http.Server{
		Handler:                      handler,
		DisableGeneralOptionsHandler: true,
		ConnContext:                  connectionContext,
		ReadHeaderTimeout:            10 * time.Second,
		IdleTimeout:                  5 * time.Minute,
		ErrorLog:                     slog.NewLogLogger(logger.Handler(), slog.LevelWarn),
	}
}

func Serve(ctx context.Context, server *http.Server, listener net.Listener, grace time.Duration) error {
	drain := shutdown.From(ctx)
	if drain == nil {
		drain = shutdown.New(ctx, grace)
	}
	handler := server.Handler
	if handler == nil {
		handler = http.DefaultServeMux
	}
	var admission sync.Mutex
	var pending sync.WaitGroup
	stopping := false
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		admission.Lock()
		if stopping {
			admission.Unlock()
			http.Error(w, http.StatusText(http.StatusServiceUnavailable), http.StatusServiceUnavailable)
			return
		}
		pending.Add(1)
		admission.Unlock()
		defer pending.Done()
		handler.ServeHTTP(w, r.WithContext(drain.Attach(r.Context())))
	})
	stopAdmission := func() {
		admission.Lock()
		stopping = true
		admission.Unlock()
	}
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	var serveErr error
	alreadyStopped := false
	select {
	case serveErr = <-served:
		alreadyStopped = true
		drain.Start()
	case <-ctx.Done():
	}
	stopAdmission()
	deadline, cancel := context.WithDeadline(context.Background(), drain.ConnectionDeadline())
	defer cancel()
	err := server.Shutdown(deadline)
	if errors.Is(err, context.DeadlineExceeded) {
		_ = server.Close()
		err = ErrShutdownForced
	}
	pending.Wait()
	if !alreadyStopped {
		serveErr = <-served
	}
	if err == nil && (alreadyStopped || !errors.Is(serveErr, http.ErrServerClosed)) {
		err = serveErr
	}
	return err
}
