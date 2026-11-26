package main

import (
	"context"
	"log/slog"
	"os"
	"strings"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/frontdoor"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
	"lantern/internal/store"
)

func selection(cfg config.Config) api.Selection {
	return api.Selection{All: cfg.NativeRoutes.All, Groups: cfg.NativeRoutes.Groups}
}

func nativeRoutes(ctx context.Context, cfg config.Config, logger *slog.Logger) (frontdoor.Native, func(), error) {
	env := nodeenv.Load(os.LookupEnv)
	all := routes.All(env)
	chosen := selection(cfg)
	if err := chosen.Validate(all); err != nil {
		return nil, nil, err
	}
	if !chosen.All && len(chosen.Groups) == 0 {
		logger.Info("native routes are off; every request is proxied to Node", "LANTERN_NATIVE_ROUTES", cfg.NativeRoutes.String())
		return nil, func() {}, nil
	}
	db, err := store.OpenWith(cfg.Database, store.Limits{WriteWait: cfg.WriteWait, WriteQueue: cfg.WriteQueue})
	if err != nil {
		logger.Warn("native routes are off: the database cannot be opened, so every request is proxied to Node", "database", cfg.Database, "error", err)
		return nil, func() {}, nil
	}
	if ready, reason := usable(ctx, db); !ready {
		logger.Warn("native routes are off: "+reason+"; every request is proxied to Node", "database", db.Path())
		db.Close()
		return nil, func() {}, nil
	}
	kernel := api.NewKernel(api.Options{
		Store:         db,
		Demo:          cfg.Demo,
		Logger:        logger,
		Origin:        frontdoor.ExternalOrigin,
		SecureCookies: env.SecureCookies,
		Hashes:        api.HashLimits{Concurrent: cfg.Hashes, Queue: api.DefaultHashLimits.Queue, Wait: api.DefaultHashLimits.Wait},
	})
	router, disabled, err := api.NewRouter(ctx, kernel, all, chosen)
	if err != nil {
		logger.Warn("native routes are off: the schema cannot be checked, so every request is proxied to Node", "database", db.Path(), "error", err)
		db.Close()
		return nil, func() {}, nil
	}
	for _, group := range disabled {
		if group.Waiting && group.Reason != "" {
			logger.Info("route group proxied to Node for now; it goes native without a restart", "group", group.Group, "reason", group.Reason)
			continue
		}
		if group.Waiting {
			logger.Info("route group proxied to Node until Node creates what it needs; it goes native without a restart", "group", group.Group, "missing", strings.Join(group.Missing, ", "))
			continue
		}
		if group.Reason != "" {
			logger.Warn("route group proxied to Node", "group", group.Group, "reason", group.Reason)
			continue
		}
		logger.Warn("route group proxied to Node: the kernel's own tables are missing", "group", group.Group, "missing", strings.Join(group.Missing, ", "))
	}
	version, _ := db.SQLiteVersion(ctx)
	logger.Info("native routes", "groups", strings.Join(router.Enabled(), ","), "waiting", strings.Join(router.Waiting(), ","), "available", strings.Join(api.Groups(all), ","), "LANTERN_NATIVE_ROUTES", cfg.NativeRoutes.String(), "database", db.Path(), "sqlite", version, "demo", cfg.Demo, "write_wait", cfg.WriteWait, "write_queue", cfg.WriteQueue)
	return router, func() { db.Close() }, nil
}

func usable(ctx context.Context, db *store.Store) (bool, string) {
	mode, err := db.JournalMode(ctx)
	if err != nil {
		return false, "the journal mode cannot be read (" + err.Error() + ")"
	}
	if mode != "wal" {
		return false, "the database is in " + mode + " journal mode, not WAL (Node has not opened it yet)"
	}
	return true, ""
}
