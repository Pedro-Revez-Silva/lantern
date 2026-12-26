package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"slices"
	"strings"
	"sync"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/config"
	"lantern/internal/delivery"
	"lantern/internal/frontdoor"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
	"lantern/internal/routes"
	"lantern/internal/shutdown"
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
	if slices.Contains(chosen.Groups, routes.CombinedReviewGroup) {
		for _, group := range []string{routes.LibraryScanGroup, "vod", "jellyfin"} {
			if !slices.Contains(chosen.Groups, group) {
				return fmt.Errorf("%s requires %s to be selected explicitly", routes.CombinedReviewGroup, group)
			}
		}
	}
	if env.LanterndOwnsFileRecords() {
		if reason := env.Media.NodeRelative(); reason != "" {
			return fmt.Errorf("file records cannot move to lanternd: %s", reason)
		}
	}
	return nil
}

func validateSubtitleOwner(env nodeenv.Options, chosen api.Selection) error {
	switch env.SubtitleOwner.Owner {
	case "", "node", "lanternd":
	default:
		return fmt.Errorf("%s must be node or lanternd", nodeenv.SubtitleRequestOwnerVariable)
	}
	if slices.Contains(chosen.Groups, routes.SubtitleOwnerGroup) != (env.SubtitleOwner.Owner == "lanternd") {
		return fmt.Errorf("%s and %s=lanternd must be selected together", routes.SubtitleOwnerGroup, nodeenv.SubtitleRequestOwnerVariable)
	}
	return nil
}

func nativeRoutes(ctx context.Context, cfg config.Config, logger *slog.Logger) (frontdoor.Native, func(), error) {
	return startNativeRoutes(ctx, cfg, logger, (*routes.Services).PrepareBackground)
}

func startNativeRoutes(ctx context.Context, cfg config.Config, logger *slog.Logger, prepareBackground func(*routes.Services, *api.Kernel, *slog.Logger) *backgroundjobs.Worker) (frontdoor.Native, func(), error) {
	lookup := os.LookupEnv
	if cfg.NativeRoutes.Standalone {
		standaloneLookup, err := nodeenv.StandaloneLookup(lookup)
		if err != nil {
			return nil, nil, err
		}
		lookup = standaloneLookup
	}
	env := nodeenv.Load(lookup)
	env.Standalone = cfg.Upstream == nil
	env.Media.Standalone = cfg.NativeRoutes.Standalone
	chosen := selection(cfg)
	env.NativeAcquisition = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.AcquisitionGroup)
	env.NativeUpgrades = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.AcquisitionUpgradesGroup)
	env.NativeArr = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.ArrGroup)
	env.NativeSeerrMigration = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.SeerrGroup)
	env.NativeHistoryImport = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.HistoryImportGroup)
	env.NativeDownloadReview = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.CombinedReviewGroup)
	env.NativeRecordingCleanup = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.RecordingCleanupGroup)
	env.NativeLibraryCleanup = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.LibraryCleanupGroup)
	env.NativeJellyfinMigration = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.JellyfinMigrationGroup)
	env.NativeJellyfinOrganisation = cfg.NativeRoutes.Standalone || slices.Contains(chosen.Groups, routes.JellyfinOrganisationGroup)
	env.NativeSingleSignOn = cfg.NativeRoutes.SelectsSingleSignOn()
	if env.NativeSingleSignOn && env.SingleSignOn.Config != nil && !chosen.All && !slices.Contains(chosen.Groups, "household-management") {
		chosen.Groups = append(slices.Clone(chosen.Groups), "household-management")
	}
	services := routes.NewServices(env)
	if env.NativeLibraryCleanup {
		if err := services.ConfigureLibraryCleanup(lookup); err != nil {
			return nil, nil, err
		}
	}
	metadata := routes.NewMetadataService(lookup, env.Media)
	services.SetAcquisitionMetadata(&metadata)
	var androidApp routes.AndroidApp
	appleApp := routes.NewAppleApp(routes.AppleOptions{
		PublicOrigin:      cfg.PublicOrigin,
		SourceStateDir:    cfg.AppleSourceStateDir,
		EnterpriseEnabled: cfg.AppleEnterpriseEnabled,
	})
	all := slices.Concat(metadata.Routes(), services.Routes(env), androidApp.Routes(), appleApp.Routes())
	if cfg.NativeRoutes.Standalone {
		chosen = api.Selection{Groups: routes.StandaloneGroups(all)}
	}
	if err := chosen.Validate(all, env.Standalone); err != nil {
		return nil, nil, err
	}
	if env.NativeSeerrMigration && (!slices.Contains(chosen.Groups, routes.MetadataGroup) || !slices.Contains(chosen.Groups, "request-review")) {
		return nil, nil, errors.New("seerr-migration requires the native metadata and request-review groups")
	}
	if slices.Contains(chosen.Groups, routes.VersionLabelsGroup) && !chosen.All && !slices.Contains(chosen.Groups, "household-management") {
		return nil, nil, errors.New("version-labels requires household-management for their shared request limit")
	}
	deliveryHere, err := deliverySelection(logger, env, chosen)
	if err != nil {
		return nil, nil, err
	}
	if err := validateFileRecords(env, chosen); err != nil {
		return nil, nil, err
	}
	if env.NativeAcquisition {
		if !env.LanterndOwnsFileRecords() || !slices.Contains(chosen.Groups, routes.BackgroundWorkGroup) ||
			!slices.Contains(chosen.Groups, "request-review") {
			return nil, nil, errors.New("acquisition requires library-scanning, background-work and request-review with lanternd ownership")
		}
		if env.MetadataConfigured && !slices.Contains(chosen.Groups, routes.MetadataGroup) {
			return nil, nil, errors.New("acquisition requires the native metadata group when TMDB is configured")
		}
	}
	if env.NativeUpgrades && !env.NativeAcquisition {
		return nil, nil, errors.New("acquisition-upgrades requires the native acquisition group")
	}
	if env.NativeArr && !env.NativeAcquisition {
		return nil, nil, errors.New("arr requires the native acquisition group")
	}
	if err := validateSubtitleOwner(env, chosen); err != nil {
		return nil, nil, err
	}
	subtitleHere := env.SubtitleOwner.Owner == "lanternd"
	tv, err := tvOwnership(env, chosen)
	if err != nil {
		return nil, nil, err
	}
	tvHere := tv.playback || tv.guide
	backgroundHere, err := backgroundSelection(env, chosen)
	if err != nil {
		return nil, nil, err
	}
	recordingCleanupHere := slices.Contains(chosen.Groups, routes.RecordingCleanupGroup)
	libraryCleanupHere := slices.Contains(chosen.Groups, routes.LibraryCleanupGroup)
	if recordingCleanupHere && (!backgroundHere || !slices.Contains(chosen.Groups, "recordings")) {
		return nil, nil, errors.New("recording-cleanup requires recordings and background-work with LANTERN_BACKGROUND_WORK_OWNER=lanternd")
	}
	if libraryCleanupHere && (!backgroundHere || !slices.Contains(chosen.Groups, "recordings") || !slices.Contains(chosen.Groups, "vod")) {
		return nil, nil, errors.New("library-cleanup requires recordings, vod and background-work with LANTERN_BACKGROUND_WORK_OWNER=lanternd")
	}
	if backgroundHere && !slices.Contains(chosen.Groups, routes.OperatorStatusGroup) {
		chosen.Groups = append(slices.Clone(chosen.Groups), routes.OperatorStatusGroup)
	}
	if tvHere && env.RecordingsConfigured && !tv.capture {
		return nil, nil, errors.New("TV ownership conflict: native TV ownership with recording storage requires explicit dvr-hls-capture selection")
	}
	metadataHere := slices.Contains(chosen.Groups, routes.MetadataGroup)
	releaseMetadata, err := lockMetadataMode(cfg.Database, metadataHere)
	if err != nil {
		return nil, nil, err
	}
	keepMetadata := false
	defer func() {
		if !keepMetadata {
			releaseMetadata()
		}
	}()
	db, err := store.OpenWith(cfg.Database, store.Limits{WriteWait: cfg.WriteWait, WriteQueue: cfg.WriteQueue, Fairness: store.Fairness{Window: cfg.WriteWindow, BurstWrites: cfg.WriteBurst, BurstHeld: cfg.WriteBurstHeld}})
	if err != nil {
		if cfg.SchemaOwner == config.SchemaOwnerGo || slices.Contains(chosen.Groups, routes.APIFallbackGroup) {
			return nil, nil, err
		}
		if env.LanterndOwnsFileRecords() {
			return nil, nil, fmt.Errorf("file records cannot move to lanternd: %w", err)
		}
		if tvHere || backgroundHere || subtitleHere || metadataHere || deliveryHere || libraryCleanupHere {
			return nil, nil, err
		}
		logger.Warn("native routes are off: the database cannot be opened, so unclaimed requests are proxied to Node", "database", cfg.Database, "error", err)
		keepMetadata = true
		return routes.UnavailableVODSessions{}, releaseMetadata, nil
	}
	kernel := api.NewKernel(api.Options{
		Store:                   db,
		Demo:                    cfg.Demo,
		Logger:                  logger,
		Origin:                  frontdoor.ExternalOrigin,
		SecureCookies:           env.SecureCookies,
		Standalone:              env.Standalone,
		NativeJellyfinMigration: env.NativeJellyfinMigration,
		PTPTTitleExceptions:     env.PTPTTitleExceptions,
		PTPTIndexerID:           env.PTPTIndexerID,
		PTPTIndexerName:         env.PTPTIndexerName,
		Hashes:                  api.HashLimits{Concurrent: cfg.Hashes, Queue: api.DefaultHashLimits.Queue, Wait: api.DefaultHashLimits.Wait},
		Shutdown:                shutdown.From(ctx),
	})
	var owner, guideWriter *livetv.OwnerLock
	var releaseFileRecords, releaseBackground, releaseSubtitleOwner, releaseDelivery, releaseRecordingCleanup func()
	closeRoutes := sync.OnceFunc(func() {
		kernel.Close()
		androidApp.Close()
		appleApp.Close()
		if guideWriter != nil {
			guideWriter.Close()
		}
		if owner != nil {
			owner.Close()
		}
		db.Close()
		if releaseDelivery != nil {
			releaseDelivery()
		}
		if releaseFileRecords != nil {
			releaseFileRecords()
		}
		if releaseBackground != nil {
			releaseBackground()
		}
		if releaseSubtitleOwner != nil {
			releaseSubtitleOwner()
		}
		if releaseRecordingCleanup != nil {
			releaseRecordingCleanup()
		}
	})
	started := false
	defer func() {
		if !started {
			closeRoutes()
		}
	}()
	if ready, reason := usable(ctx, db); !ready {
		if cfg.SchemaOwner == config.SchemaOwnerGo || slices.Contains(chosen.Groups, routes.APIFallbackGroup) {
			return nil, nil, fmt.Errorf("%s", reason)
		}
		if env.LanterndOwnsFileRecords() {
			return nil, nil, fmt.Errorf("file records cannot move to lanternd: %s", reason)
		}
		if tvHere || backgroundHere || deliveryHere || libraryCleanupHere {
			return nil, nil, errors.New(reason)
		}
		if metadataHere {
			return nil, nil, fmt.Errorf("metadata cutover unavailable: %s", reason)
		}
		logger.Warn("native routes are off: "+reason+"; unclaimed requests are proxied to Node", "database", db.Path())
		keepMetadata = true
		return routes.UnavailableVODSessions{}, releaseMetadata, nil
	}
	if slices.Contains(chosen.Groups, routes.AndroidAppGroup) {
		if err := androidApp.Load(cfg.AndroidReleaseDir); err != nil {
			logger.Warn("Android package unavailable", "error", err)
		}
	}
	if slices.Contains(chosen.Groups, routes.AppleAppGroup) {
		if !appleApp.OwnSelections(kernel) {
			logger.Info("Apple over-the-air installs are off while Node can change profile selections; downloads and store sources stay available")
		}
		if err := appleApp.Load(cfg.AppleReleaseDir); err != nil {
			logger.Warn("Apple package unavailable", "error", err)
		}
	}
	if env.LanterndOwnsFileRecords() {
		releaseFileRecords, err = store.LockFileRecords(ctx, db.Path())
		if err != nil {
			return nil, nil, err
		}
	}
	if cfg.SchemaOwner == config.SchemaOwnerGo {
		if err := routes.ClearRetiredDemoArtwork(ctx, kernel); err != nil {
			return nil, nil, fmt.Errorf("demo artwork cleanup: %w", err)
		}
	}
	if cfg.NativeRoutes.Standalone && cfg.Demo {
		if err := routes.SeedDemo(ctx, kernel); err != nil {
			return nil, nil, fmt.Errorf("demo setup: %w", err)
		}
	}
	if tvHere {
		owner, err = livetv.ClaimOwner(db.Path())
		if err != nil {
			return nil, nil, err
		}
		services.SetTVTunerOwner(owner)
	}
	if tv.guide {
		guideWriter, err = livetv.ClaimGuideWriter(db.Path())
		if err != nil {
			return nil, nil, err
		}
	}
	if subtitleHere {
		releaseSubtitleOwner, err = store.LockSubtitleOwner(ctx, db.Path())
		if err != nil {
			return nil, nil, err
		}
	}
	if !backgroundHere {
		if err := rejectUnownedBackgroundJobs(ctx, kernel, env.LanterndOwnsFileRecords(), tv.guide); err != nil {
			return nil, nil, err
		}
	}
	if recordingCleanupHere || libraryCleanupHere {
		releaseRecordingCleanup, err = store.LockRecordingCleanup(ctx, db.Path())
		if err != nil {
			return nil, nil, err
		}
	}
	var worker *backgroundjobs.Worker
	if backgroundHere {
		releaseBackground, err = store.LockBackgroundWork(ctx, db.Path())
		if err != nil {
			return nil, nil, err
		}
		worker = prepareBackground(services, kernel, logger)
		if (recordingCleanupHere || libraryCleanupHere) && worker.Timers == nil {
			worker.Timers = make(map[string]backgroundjobs.Timer)
		}
		if libraryCleanupHere {
			worker.Timers["library-retention"] = services.LibraryRetentionTimer(kernel, logger)
		}
		if recordingCleanupHere {
			worker.Timers["recording-retention"] = services.RecordingRetentionTimer(kernel, logger)
		}
		worker.Parked = map[string]bool{"library": !env.LanterndOwnsFileRecords(), "iptv": !tv.guide}
		if err := worker.Validate(ctx); err != nil {
			return nil, nil, err
		}
	}
	router, disabled, err := api.NewRouter(ctx, kernel, all, chosen)
	if err != nil {
		if cfg.SchemaOwner == config.SchemaOwnerGo || slices.Contains(chosen.Groups, routes.APIFallbackGroup) {
			return nil, nil, err
		}
		if env.LanterndOwnsFileRecords() {
			return nil, nil, fmt.Errorf("file records cannot move to lanternd: %w", err)
		}
		if tvHere || backgroundHere || subtitleHere || metadataHere || deliveryHere || libraryCleanupHere {
			return nil, nil, err
		}
		logger.Warn("native routes are off: the schema cannot be checked, so unclaimed requests are proxied to Node", "database", db.Path(), "error", err)
		keepMetadata = true
		return routes.UnavailableVODSessions{}, releaseMetadata, nil
	}
	if env.NativeSingleSignOn && env.SingleSignOn.Config != nil && !slices.Contains(router.Enabled(), routes.OIDCGroup) {
		return nil, nil, errors.New("Node must initialize the single sign-on tables before the native group starts")
	}
	if metadataHere && !slices.Contains(router.Enabled(), routes.MetadataGroup) {
		return nil, nil, fmt.Errorf("metadata cutover requires the initialized metadata schema")
	}
	if env.LanterndOwnsFileRecords() && !slices.Contains(router.Enabled(), routes.LibraryScanGroup) {
		for _, group := range disabled {
			if group.Group == routes.LibraryScanGroup {
				return nil, nil, fmt.Errorf("file records cannot move to lanternd: %s (%s)", group.Reason, strings.Join(group.Missing, ", "))
			}
		}
		return nil, nil, fmt.Errorf("file records cannot move to lanternd: the scanner is unavailable")
	}
	if slices.Contains(chosen.Groups, routes.CombinedReviewGroup) {
		for _, group := range []string{"vod", "jellyfin", routes.CombinedReviewGroup} {
			if !slices.Contains(router.Enabled(), group) {
				return nil, nil, fmt.Errorf("%s cannot start because %s is unavailable%s", routes.CombinedReviewGroup, group, withheldReason(disabled, group))
			}
		}
	}
	if env.NativeAcquisition && !slices.Contains(router.Enabled(), routes.AcquisitionGroup) {
		return nil, nil, errors.New("native acquisition schema is unavailable")
	}
	if env.NativeUpgrades && !slices.Contains(router.Enabled(), routes.AcquisitionUpgradesGroup) {
		return nil, nil, errors.New("native acquisition upgrade schema is unavailable")
	}
	if env.NativeHistoryImport && !slices.Contains(router.Enabled(), routes.HistoryImportGroup) {
		return nil, nil, errors.New("native history import schema is unavailable")
	}
	if env.NativeArr && !slices.Contains(router.Enabled(), routes.ArrGroup) {
		return nil, nil, errors.New("native Arr schema is unavailable")
	}
	if subtitleHere && !slices.Contains(router.Enabled(), routes.SubtitleOwnerGroup) {
		return nil, nil, errors.New("subtitle owner schema is unavailable")
	}
	if tv.guide && !slices.Contains(router.Enabled(), routes.TVRefreshGroup) {
		return nil, nil, errors.New("tv-dvr schema is unavailable")
	}
	if tv.playback && !slices.Contains(router.Enabled(), routes.TVPlaybackGroup) {
		return nil, nil, errors.New("tv-playback schema is unavailable")
	}
	if tv.capture {
		if !slices.Contains(router.Enabled(), routes.DVRCaptureGroup) {
			for _, group := range disabled {
				if group.Group == routes.DVRCaptureGroup {
					return nil, nil, fmt.Errorf("dvr-hls-capture is unavailable: %s (%s)", group.Reason, strings.Join(group.Missing, ", "))
				}
			}
			return nil, nil, errors.New("dvr-hls-capture schema or configuration is unavailable")
		}
		if err := services.StartDVRCapture(ctx, kernel); err != nil {
			return nil, nil, err
		}
	} else if tvHere {
		if err := refusePendingCaptures(ctx, kernel); err != nil {
			return nil, nil, err
		}
	}
	if recordingCleanupHere {
		if !slices.Contains(router.Enabled(), routes.RecordingCleanupGroup) || !slices.Contains(router.Enabled(), "recordings") {
			return nil, nil, errors.New("recording cleanup schema or recording routes are unavailable")
		}
		if err := services.StartRecordingCleanup(ctx, kernel); err != nil {
			return nil, nil, err
		}
	}
	if libraryCleanupHere {
		enabled := router.Enabled()
		if !slices.Contains(enabled, routes.LibraryCleanupGroup) || !slices.Contains(enabled, "recordings") || !slices.Contains(enabled, "vod") {
			return nil, nil, errors.New("library cleanup schema or playback routes are unavailable")
		}
		if err := services.StartLibraryCleanup(ctx, kernel); err != nil {
			return nil, nil, err
		}
	}
	if worker != nil {
		if !slices.Contains(router.Enabled(), routes.BackgroundWorkGroup) {
			return nil, nil, errors.New("native background work schema is unavailable")
		}
		services.StartMetrics(kernel)
		if err := worker.Start(ctx); err != nil {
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
		if !slices.Contains(router.Enabled(), routes.NotificationDeliveryGroup) && !slices.Contains(router.Waiting(), routes.NotificationDeliveryGroup) {
			return nil, nil, errors.New("native notification delivery is unavailable")
		}
		releaseDelivery, err = store.LockNotificationDelivery(ctx, db.Path())
		if err != nil {
			return nil, nil, err
		}
		worker := routes.NewDeliveryWorker(kernel, env, logger, os.LookupEnv, delivery.Timing{})
		kernel.Go(worker.Run)
	}
	version, _ := db.SQLiteVersion(ctx)
	logger.Info("native routes", "groups", strings.Join(router.Enabled(), ","), "waiting", strings.Join(router.Waiting(), ","), "available", strings.Join(api.Groups(all), ","), "LANTERN_NATIVE_ROUTES", cfg.NativeRoutes.String(), "database", db.Path(), "sqlite", version, "demo", cfg.Demo, "write_wait", cfg.WriteWait, "write_queue", cfg.WriteQueue)
	started = true
	keepMetadata = true
	return router, func() { closeRoutes(); releaseMetadata() }, nil
}

func withheldReason(disabled []api.Disabled, group string) string {
	for _, withheld := range disabled {
		if withheld.Group == group && withheld.Reason != "" {
			return ": " + withheld.Reason
		}
	}
	return ""
}

func deliverySelection(logger *slog.Logger, env nodeenv.Options, chosen api.Selection) (bool, error) {
	if !env.Notification.LanterndOwns() {
		logger.Info("Node owns notification delivery", delivery.OwnerVariable, env.Notification.Owner)
		return false, nil
	}
	if !chosen.All && !slices.Contains(chosen.Groups, routes.NotificationDeliveryGroup) {
		return false, errors.New(delivery.OwnerVariable + "=lanternd requires the notification-delivery route group")
	}
	logger.Info("lanternd owns notification delivery; Node does not start its worker", delivery.OwnerVariable, delivery.OwnerLanternd)
	return true, nil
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
