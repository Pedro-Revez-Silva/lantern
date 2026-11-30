package frontdoor

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

const ShutdownGrace = 8 * time.Second

var ErrShutdownForced = errors.New("in-flight requests were still running at the shutdown deadline and were cut")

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
		handler.ServeHTTP(w, r)
	})
	stopAdmission := func() {
		admission.Lock()
		stopping = true
		admission.Unlock()
	}
	defer pending.Wait()
	defer stopAdmission()

	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	select {
	case err := <-served:
		stopAdmission()
		_ = server.Close()
		return err
	case <-ctx.Done():
	}
	deadline, cancel := context.WithTimeout(context.Background(), grace)
	defer cancel()
	err := server.Shutdown(deadline)
	if errors.Is(err, context.DeadlineExceeded) {
		stopAdmission()
		_ = server.Close()
		err = ErrShutdownForced
	}
	if served := <-served; !errors.Is(served, http.ErrServerClosed) && err == nil {
		err = served
	}
	return err
}
