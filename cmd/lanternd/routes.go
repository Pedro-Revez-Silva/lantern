package main

import (
	"context"
	"log/slog"
	"os"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/delivery"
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
	deliveryHere := logDeliveryOwner(logger, env, chosen)
	if !chosen.All && len(chosen.Groups) == 0 {
		logger.Info("native routes are off; every request is proxied to Node", "LANTERN_NATIVE_ROUTES", cfg.NativeRoutes.String())
		return nil, func() {}, nil
	}
	db, err := store.OpenWith(cfg.Database, store.Limits{WriteWait: cfg.WriteWait, WriteQueue: cfg.WriteQueue, Fairness: store.Fairness{Window: cfg.WriteWindow, BurstWrites: cfg.WriteBurst, BurstHeld: cfg.WriteBurstHeld}})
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
		kernel.Close()
		db.Close()
		return nil, func() {}, nil
	}
	for _, group := range disabled {
		if group.NotReady != "" {
			logger.Info("route group left to Node: it is not ready, so \"all\" does not include it; name it in LANTERN_NATIVE_ROUTES to run it", "group", group.Group, "reason", group.NotReady)
			continue
		}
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
	stopDelivery := func() {}
	if deliveryHere {
		stopDelivery = startDelivery(ctx, kernel, env, logger)
	}
	version, _ := db.SQLiteVersion(ctx)
	logger.Info("native routes", "groups", strings.Join(router.Enabled(), ","), "waiting", strings.Join(router.Waiting(), ","), "available", strings.Join(api.Groups(all), ","), "LANTERN_NATIVE_ROUTES", cfg.NativeRoutes.String(), "database", db.Path(), "sqlite", version, "demo", cfg.Demo, "write_wait", cfg.WriteWait, "write_queue", cfg.WriteQueue)
	return router, func() { stopDelivery(); kernel.Close(); db.Close() }, nil
}

func logDeliveryOwner(logger *slog.Logger, env nodeenv.Options, chosen api.Selection) bool {
	selected := chosen.All || slices.Contains(chosen.Groups, "notification-delivery")
	switch {
	case env.Notification.LanterndOwns() && selected:
		logger.Info("lanternd owns notification delivery; Node does not start its worker", delivery.OwnerVariable, delivery.OwnerLanternd)
		return true
	case env.Notification.LanterndOwns():
		logger.Warn("notification delivery runs nowhere: " + delivery.OwnerVariable + "=lanternd stops Node's worker, but LANTERN_NATIVE_ROUTES does not include notification-delivery")
	default:
		logger.Info("Node owns notification delivery", delivery.OwnerVariable, env.Notification.Owner)
	}
	return false
}

func startDelivery(ctx context.Context, kernel *api.Kernel, env nodeenv.Options, logger *slog.Logger) func() {
	worker := routes.NewDeliveryWorker(kernel, env, logger, os.LookupEnv, delivery.Timing{})
	runCtx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		worker.Run(runCtx)
	}()
	return func() {
		cancel()
		<-done
	}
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
