package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/config"
	"lantern/internal/delivery"
	"lantern/internal/frontdoor"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
	"lantern/internal/store"
)

func selection(cfg config.Config) api.Selection {
	return api.Selection{All: cfg.NativeRoutes.All, Groups: cfg.NativeRoutes.Groups}
}

func validateFileRecords(env nodeenv.Options, chosen api.Selection) error {
	switch env.FileRecordOwner {
	case "", "node", "lanternd":
	default:
		return fmt.Errorf("%s must be node or lanternd", nodeenv.FileRecordOwnerVariable)
	}
	if slices.Contains(chosen.Groups, routes.LibraryScanGroup) != env.LanterndOwnsFileRecords() {
		return fmt.Errorf("%s and %s=lanternd must be selected together", routes.LibraryScanGroup, nodeenv.FileRecordOwnerVariable)
	}
	if env.LanterndOwnsFileRecords() {
		if reason := env.Media.NodeRelative(); reason != "" {
			return fmt.Errorf("file records cannot move to lanternd: %s", reason)
		}
	}
	return nil
}

func nativeRoutes(ctx context.Context, cfg config.Config, logger *slog.Logger) (frontdoor.Native, func(), error) {
	env := nodeenv.Load(os.LookupEnv)
	chosen := selection(cfg)
	env.NativeSingleSignOn = slices.Contains(chosen.Groups, routes.OIDCGroup)
	if env.NativeSingleSignOn && env.SingleSignOn.Config != nil && !chosen.All && !slices.Contains(chosen.Groups, "household-management") {
		chosen.Groups = append(slices.Clone(chosen.Groups), "household-management")
	}
	all := routes.All(env)
	if err := chosen.Validate(all); err != nil {
		return nil, nil, err
	}
	if slices.Contains(chosen.Groups, routes.VersionLabelsGroup) && !chosen.All && !slices.Contains(chosen.Groups, "household-management") {
		return nil, nil, errors.New("version-labels requires household-management for their shared request limit")
	}
	if err := validateFileRecords(env, chosen); err != nil {
		return nil, nil, err
	}
	tv, err := tvOwnership(env, chosen)
	tvHere := tv.playback || tv.guide
	if err != nil {
		return nil, nil, err
	}
	if tvHere && env.RecordingsConfigured && !tv.capture {
		return nil, nil, errors.New("TV ownership conflict: native TV ownership requires recordings to be unconfigured until DVR capture is ported")
	}
	deliveryHere := logDeliveryOwner(logger, env, chosen)
	db, err := store.OpenWith(cfg.Database, store.Limits{WriteWait: cfg.WriteWait, WriteQueue: cfg.WriteQueue, Fairness: store.Fairness{Window: cfg.WriteWindow, BurstWrites: cfg.WriteBurst, BurstHeld: cfg.WriteBurstHeld}})
	if err != nil {
		if cfg.SchemaOwner == config.SchemaOwnerGo || slices.Contains(chosen.Groups, routes.APIFallbackGroup) {
			return nil, nil, err
		}
		if env.LanterndOwnsFileRecords() {
			return nil, nil, fmt.Errorf("file records cannot move to lanternd: %w", err)
		}
		if tvHere {
			return nil, nil, err
		}
		logger.Warn("native routes are off: the database cannot be opened, so unclaimed requests are proxied to Node", "database", cfg.Database, "error", err)
		return routes.UnavailableVODSessions{}, func() {}, nil
	}
	if ready, reason := usable(ctx, db); !ready {
		if cfg.SchemaOwner == config.SchemaOwnerGo || slices.Contains(chosen.Groups, routes.APIFallbackGroup) {
			db.Close()
			return nil, nil, fmt.Errorf("%s", reason)
		}
		if env.LanterndOwnsFileRecords() {
			db.Close()
			return nil, nil, fmt.Errorf("file records cannot move to lanternd: %s", reason)
		}
		if tvHere {
			db.Close()
			return nil, nil, errors.New(reason)
		}
		logger.Warn("native routes are off: "+reason+"; unclaimed requests are proxied to Node", "database", db.Path())
		db.Close()
		return routes.UnavailableVODSessions{}, func() {}, nil
	}
	releaseFileRecords := func() {}
	if env.LanterndOwnsFileRecords() {
		releaseFileRecords, err = store.LockFileRecords(ctx, db.Path())
		if err != nil {
			db.Close()
			return nil, nil, err
		}
	}
	var owner, guideWriter *livetv.OwnerLock
	if tvHere {
		owner, err = livetv.ClaimOwner(db.Path())
		if err != nil {
			releaseFileRecords()
			db.Close()
			return nil, nil, err
		}
	}
	if tv.guide {
		guideWriter, err = livetv.ClaimGuideWriter(db.Path())
		if err != nil {
			owner.Close()
			releaseFileRecords()
			db.Close()
			return nil, nil, err
		}
	}
	capture := &routes.DVRCapture{}
	if tvHere {
		all = routes.AllWithDVRCapture(env, owner, capture)
	}
	kernel := api.NewKernel(api.Options{
		Store:         db,
		Demo:          cfg.Demo,
		Logger:        logger,
		Origin:        frontdoor.ExternalOrigin,
		SecureCookies: env.SecureCookies,
		Hashes:        api.HashLimits{Concurrent: cfg.Hashes, Queue: api.DefaultHashLimits.Queue, Wait: api.DefaultHashLimits.Wait},
	})
	closeRoutes := func() {
		kernel.Close()
		db.Close()
		releaseFileRecords()
		if guideWriter != nil {
			guideWriter.Close()
		}
		if owner != nil {
			owner.Close()
		}
	}
	router, disabled, err := api.NewRouter(ctx, kernel, all, chosen)
	if err != nil {
		if cfg.SchemaOwner == config.SchemaOwnerGo || slices.Contains(chosen.Groups, routes.APIFallbackGroup) {
			closeRoutes()
			return nil, nil, err
		}
		if env.LanterndOwnsFileRecords() {
			closeRoutes()
			return nil, nil, fmt.Errorf("file records cannot move to lanternd: %w", err)
		}
		if tvHere {
			closeRoutes()
			return nil, nil, err
		}
		logger.Warn("native routes are off: the schema cannot be checked, so unclaimed requests are proxied to Node", "database", db.Path(), "error", err)
		closeRoutes()
		return routes.UnavailableVODSessions{}, func() {}, nil
	}
	if env.NativeSingleSignOn && env.SingleSignOn.Config != nil && !slices.Contains(router.Enabled(), routes.OIDCGroup) {
		closeRoutes()
		return nil, nil, errors.New("Node must initialize the single sign-on tables before the native group starts")
	}
	if env.LanterndOwnsFileRecords() && !slices.Contains(router.Enabled(), routes.LibraryScanGroup) {
		closeRoutes()
		for _, group := range disabled {
			if group.Group == routes.LibraryScanGroup {
				return nil, nil, fmt.Errorf("file records cannot move to lanternd: %s (%s)", group.Reason, strings.Join(group.Missing, ", "))
			}
		}
		return nil, nil, fmt.Errorf("file records cannot move to lanternd: the scanner is unavailable")
	}
	if tv.guide && !slices.Contains(router.Enabled(), routes.TVRefreshGroup) {
		closeRoutes()
		return nil, nil, errors.New("tv-dvr schema is unavailable")
	}
	if tv.playback && !slices.Contains(router.Enabled(), routes.TVPlaybackGroup) {
		closeRoutes()
		return nil, nil, errors.New("tv-playback schema is unavailable")
	}
	if tv.capture {
		if !slices.Contains(router.Enabled(), routes.DVRCaptureGroup) {
			closeRoutes()
			for _, group := range disabled {
				if group.Group == routes.DVRCaptureGroup {
					return nil, nil, fmt.Errorf("dvr-hls-capture is unavailable: %s (%s)", group.Reason, strings.Join(group.Missing, ", "))
				}
			}
			return nil, nil, errors.New("dvr-hls-capture schema or configuration is unavailable")
		}
		if err := capture.Start(ctx, kernel); err != nil {
			closeRoutes()
			return nil, nil, err
		}
	} else if tvHere {
		if err := refusePendingCaptures(ctx, kernel); err != nil {
			closeRoutes()
			return nil, nil, err
		}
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
	if deliveryHere {
		worker := routes.NewDeliveryWorker(kernel, env, logger, os.LookupEnv, delivery.Timing{})
		kernel.Go(worker.Run)
	}
	version, _ := db.SQLiteVersion(ctx)
	logger.Info("native routes", "groups", strings.Join(router.Enabled(), ","), "waiting", strings.Join(router.Waiting(), ","), "available", strings.Join(api.Groups(all), ","), "LANTERN_NATIVE_ROUTES", cfg.NativeRoutes.String(), "database", db.Path(), "sqlite", version, "demo", cfg.Demo, "write_wait", cfg.WriteWait, "write_queue", cfg.WriteQueue)
	return router, closeRoutes, nil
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
