package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"runtime/debug"
	"slices"
	"syscall"

	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/routes"
	"lantern/internal/store"
)

const usage = `Usage: lanternd [-h | --help | --version]
       lanternd ops <backup|verify|restore|inspect|status> [options]
       lanternd reset-password --username <household-username>

lanternd is Lantern's front door: it serves the routes it owns natively and
proxies remaining requests when a Node upstream is configured. Server
settings use environment variables, starting with LANTERN_LISTEN,
LANTERN_UPSTREAM, LANTERN_DB and LANTERN_NATIVE_ROUTES.
`

func version() string {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return "unknown"
	}
	revision, modified := "", false
	for _, setting := range info.Settings {
		switch setting.Key {
		case "vcs.revision":
			revision = setting.Value
		case "vcs.modified":
			modified = setting.Value == "true"
		}
	}
	if revision == "" {
		return info.Main.Version + " " + info.GoVersion
	}
	if modified {
		revision += " with uncommitted changes"
	}
	return revision + " " + info.GoVersion
}

func commandLine(args []string, out, problems io.Writer) (int, bool) {
	switch {
	case len(args) > 0 && (args[0] == "ops" || args[0] == "reset-password"):
		return operatorCommand(args, os.Stdin, out, problems), true
	case len(args) == 0:
		return 0, false
	case len(args) == 1 && (args[0] == "-h" || args[0] == "--help"):
		fmt.Fprint(out, usage)
		return 0, true
	case len(args) == 1 && args[0] == "--version":
		fmt.Fprintln(out, "lanternd", version())
		return 0, true
	}
	fmt.Fprintf(problems, "lanternd: unexpected argument %q\n\n%s", args[0], usage)
	return 2, true
}

func main() {
	if code, done := commandLine(os.Args[1:], os.Stdout, os.Stderr); done {
		os.Exit(code)
	}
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
	var static *frontdoor.StaticClient
	if cfg.StaticClient != "" {
		static, err = frontdoor.OpenStaticClient(cfg.StaticClient)
		if err != nil {
			return fmt.Errorf("LANTERN_STATIC_CLIENT_DIR: %w", err)
		}
		defer static.Close()
	}
	if cfg.Upstream != nil && slices.Contains(cfg.NativeRoutes.Groups, routes.APIFallbackGroup) && !static.HasUnsupportedAPI() {
		return errors.New("api-fallback requires the static client build with the unsupported API document")
	}
	database, releaseSchema, err := store.PrepareSchema(ctx, cfg.Database, cfg.SchemaOwner == config.SchemaOwnerGo)
	if err != nil {
		return fmt.Errorf("%s: %w", config.SchemaOwnerVariable, err)
	}
	defer releaseSchema()
	cfg.Database = database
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
	handler := frontdoor.New(frontdoor.Options{Config: cfg, Native: native, Static: static, Logger: logger})
	server := frontdoor.NewServer(handler, logger)
	logger.Info("lanternd listening", "address", listener.Addr().String(), "upstream", cfg.Upstream, "public_origin", cfg.PublicOrigin.String(), "trusted_proxies", len(cfg.TrustedProxies), "max_body_bytes", cfg.MaxBodyBytes, "max_connections", cfg.MaxConnections, "max_requests_per_client", cfg.MaxRequestsPerClient)
	if cfg.Upstream != nil && !cfg.NativeRoutes.SelectsSingleSignOn() && !cfg.PublicOrigin.IsZero() && cfg.SingleSignOnOrigin.IsZero() {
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
