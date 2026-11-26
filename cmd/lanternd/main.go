package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"syscall"

	"lantern/internal/config"
	"lantern/internal/frontdoor"
)

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	if err := run(logger); err != nil {
		logger.Error("lanternd stopped", "error", err)
		os.Exit(1)
	}
}

func run(logger *slog.Logger) error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return fmt.Errorf("invalid configuration:\n%w", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	native, closeNative, err := nativeRoutes(ctx, cfg, logger)
	if err != nil {
		return fmt.Errorf("invalid configuration:\nLANTERN_NATIVE_ROUTES: %w", err)
	}
	defer closeNative()
	listener, err := net.Listen("tcp", cfg.Listen)
	if err != nil {
		return err
	}
	listener = frontdoor.LimitConnections(listener, cfg.MaxConnections)
	handler := frontdoor.New(frontdoor.Options{Config: cfg, Native: native, Logger: logger})
	server := frontdoor.NewServer(handler, logger)
	logger.Info("lanternd listening", "address", listener.Addr().String(), "upstream", cfg.Upstream.String(), "public_origin", cfg.PublicOrigin.String(), "trusted_proxies", len(cfg.TrustedProxies), "max_body_bytes", cfg.MaxBodyBytes, "max_connections", cfg.MaxConnections, "max_requests_per_client", cfg.MaxRequestsPerClient)
	if !cfg.PublicOrigin.IsZero() && cfg.SingleSignOnOrigin.IsZero() {
		logger.Warn("single sign-on start is refused on the public origin: lanternd was not given LANTERN_OIDC_REDIRECT_URI, so it cannot check that Node's callback is on " + cfg.PublicOrigin.String())
	}
	err = frontdoor.Serve(ctx, server, listener, frontdoor.ShutdownGrace)
	if errors.Is(err, frontdoor.ErrShutdownForced) {
		logger.Warn("lanternd stopped after the shutdown deadline", "error", err)
		return nil
	}
	if err == nil {
		logger.Info("lanternd stopped")
	}
	return err
}
