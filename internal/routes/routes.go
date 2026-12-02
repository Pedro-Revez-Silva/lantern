package routes

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const serverIDPending = "Node has not stored the Jellyfin-compatible server id yet"

const singleSignOnWithheld = "LANTERN_OIDC is set and single sign-on's part of the Bootstrap body is not ported"

func bootstrapReady(env nodeenv.Options) func(context.Context, store.Querier) (bool, error) {
	if !env.Compat.NeedsStoredServerID() {
		return nil
	}
	return func(ctx context.Context, q store.Querier) (bool, error) {
		var found any
		err := q.QueryRow(ctx, "SELECT 1 FROM settings WHERE key='jellyfin-compat:server-id'").Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return false, nil
		}
		return err == nil, err
	}
}

func All(env nodeenv.Options) []api.Route {
	return NewServices(env).Routes(env)
}

func (s *Services) Routes(env nodeenv.Options) []api.Route {
	h := sessions{env: env, sourceLogin: s.sourceLogin}
	ready := bootstrapReady(env)
	withheld := ""
	if env.SingleSignOnDefined && !env.NativeSingleSignOn {
		withheld = singleSignOnWithheld
	}
	signInWithheld := withheld
	if signInWithheld == "" && env.JellyfinURL != "" && !env.Standalone {
		signInWithheld = migrationWithheld
	}
	managementCount := manageFamily.countDevice(nil)
	createProfileCount := manageFamily.countDevice(func(r *api.Request) error {
		_, _, err := profileCreationInput(r)
		return err
	})
	protectProfileCount := manageFamily.countDevice(func(r *api.Request) error {
		_, _, _, err := protectedProfileInput(r)
		return err
	})
	signIn := signInReady(env)
	catalogue := catalogueRoutes{media: env.Media, acquisition: env.AcquisitionReady}
	recordings := recordingRoutes{env: newRecordingEnv(env), viewers: s.cleanup.viewers}
	playbackRoutes := append(recordings.routes(recordings.env), s.vod.routes()...)
	playbackRoutes = append(playbackRoutes, s.cleanup.routes()...)
	playbackRoutes = append(playbackRoutes, mediaKeepRoute(recordings.env), s.libraryCleanup.policyRoute(), s.libraryCleanup.retentionRoute())
	playbackRoutes = append(playbackRoutes, newOIDCRoutes(env).routes()...)
	playbackRoutes = append(playbackRoutes, s.operationalMetricsRoutes()...)
	playbackRoutes = append(playbackRoutes, newTVGuideRoutes(env)...)
	playbackRoutes = append(playbackRoutes, s.tv.routes()...)
	playbackRoutes = append(playbackRoutes, s.live.routes()...)
	playbackRoutes = append(playbackRoutes, s.capture.routes(s.live)...)
	playbackRoutes = append(playbackRoutes, subtitleEvidenceDefinitions(env)...)
	playbackRoutes = append(playbackRoutes, subtitleOwnerDefinitions(env)...)
	registered := personalRoutes(env, catalogue.routes(env), s.acquisition)
	registered = append(registered, playbackRoutes...)
	registered = append(registered, s.scanner.routes(env, &s.vod, s.acquisition.client)...)
	registered = append(registered, s.jobs.routes(env)...)
	registered = append(registered, s.acquisition.routes()...)
	registered = append(registered, s.upgrades.routes()...)
	registered = append(registered, s.arr.administration()...)
	seerr := newSeerrRoutes(s.arr)
	registered = append(registered, seerr.watchRoutes()...)
	registered = append(registered, seerr.migrationRoutes()...)
	registered = append(registered, historyImportRoutes()...)
	registered = append(registered, s.jobs.overviewRoutes(env)...)
	registered = append(registered, jobEventExportRoutes()...)
	migrationWithheld := ""
	if !env.Standalone {
		migrationWithheld = "Native Jellyfin migration requires standalone ownership"
	}
	registered = append(registered, s.jellyfinMove.routes(migrationWithheld)...)
	registered = append(registered, migrationArtworkRoutes()...)
	organisation := jellyfinSourceOrganisation{move: s.jellyfinMove}
	registered = append(registered, organisation.routes(migrationWithheld)...)
	registered = append(registered, jellyfinRouteWithVOD(env, &s.vod, s.sourceLogin), jellyfinRetiredPlayRoute())
	return slices.Concat(versionLabelsRoutes(env, withheld), []api.Route{
		APIFallbackRoute(),
		{Group: "preferences", Method: http.MethodGet, Path: "preferences", Tables: preferenceTables, Handle: readPreferences},
		{Group: "preferences", Method: http.MethodPost, Path: "preferences", Tables: preferenceTables, Handle: savePreferences},
		{Group: "household", Method: http.MethodGet, Path: "household", Tables: householdTables, Handle: household},
		{Group: "history", Method: http.MethodGet, Path: "history", Tables: historyTables, Handle: viewingHistory},
		{Group: "accounts", Method: http.MethodGet, Path: "manage/accounts", Tables: accountTables, Handle: managedAccounts},
		{Group: "pairing-code", Method: http.MethodGet, Path: "tv-pairing/...code", Except: []string{"tv-pairing/status"}, Tables: pairingTables, Handle: pairingCode},
		{Group: "taste-read", Method: http.MethodGet, Path: "recommendations/:title/feedback", Tables: feedbackTables, Handle: recommendationFeedback},
		{Group: "issues", Method: http.MethodGet, Path: "issues", Tables: issueTables, Handle: mediaIssues},
		{Group: "issues", Method: http.MethodPost, Path: "issues", Tables: issueTables, Handle: reportIssue},
		{Group: "issues", Method: http.MethodPost, Path: "issues/...issue", Tables: issueTables, Handle: commentIssue},
		{Group: "watchlist", Method: http.MethodPost, Path: "list/:title/*", Tables: watchlistTables, Handle: toggleWatchlist},
		{Group: "watchlist", Method: http.MethodPost, Path: "titles/:title/watch-later", Tables: watchlistTables, Handle: setWatchLater},
		{Group: "taste", Method: http.MethodPost, Path: "recommendations/:title/feedback", Tables: tasteTables, Handle: saveFeedback},
		{Group: "taste", Method: http.MethodPost, Path: "titles/:title/taste", Tables: tasteTables, Handle: saveTaste},
		{Group: "taste", Method: http.MethodPost, Path: "favorites/:title/*", Tables: tasteTables, Handle: setFavourite},
		{Group: "bootstrap", Method: http.MethodGet, Path: "bootstrap", Access: api.SessionAccess, Tables: identityTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Handle: h.bootstrap},
		{Group: "profile-selection", Method: http.MethodPost, Path: "profiles/select", Access: api.DeviceAccess, Tables: identityTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Handle: h.selectProfile},
		{Group: "profile-selection", Method: http.MethodPost, Path: "profiles/clear", Access: api.DeviceAccess, Tables: identityTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Handle: h.clearProfile},
		{Group: "session", Method: http.MethodPost, Path: "auth/demo", Access: api.SessionAccess, Tables: identityTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Handle: h.demo},
		{Group: "session", Method: http.MethodPost, Path: "auth/logout", Access: api.SessionAccess, Tables: identityTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Handle: h.logout},
		{Group: "sign-in", Method: http.MethodPost, Path: "auth/login", Access: api.SessionAccess, Tables: identityTables, Ready: signIn, ReadyReason: pendingActivations, Withheld: signInWithheld, Inspect: h.inspectLogin, InspectWhenUnready: true, Handle: h.login},
		{Group: "sign-in", Method: http.MethodPost, Path: "auth/register", Access: api.SessionAccess, Tables: identityTables, Ready: signIn, ReadyReason: pendingActivations, Withheld: signInWithheld, Inspect: h.inspectRegistration, InspectWhenUnready: true, Handle: h.register},
		{Group: "household-management", Method: http.MethodPost, Path: "profiles/create", Access: api.DeviceAccess, Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: createProfileCount, Handle: h.createProfile},
		{Group: "household-management", Method: http.MethodPost, Path: "profiles/protect", Access: api.DeviceAccess, Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: protectProfileCount, Handle: h.protectProfile},
		{Group: "household-management", Method: http.MethodPost, Path: "profiles/edit", Access: api.DeviceAccess, Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: managementCount, Handle: h.editProfile},
		{Group: "household-management", Method: http.MethodPost, Path: "household/password", Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: managementCount, Handle: h.changePassword},
		{Group: "household-management", Method: http.MethodPost, Path: "household/devices", Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: managementCount, Handle: h.deviceAction},
		{Group: "household-management", Method: http.MethodPost, Path: "manage/accounts", Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Inspect: h.inspectNewHousehold, ProxyCount: managementCount, Handle: h.createHousehold},
		{Group: "household-management", Method: http.MethodPost, Path: "manage/accounts/:account", Where: householdKey.MatchString, Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: managementCount, Handle: h.editHousehold},
		{Group: "household-management", Method: http.MethodPost, Path: "manage/accounts/:account/password", Where: resetKey.MatchString, Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, ProxyCount: managementCount, Handle: h.resetHouseholdPassword},
		{Group: "household-management", Method: http.MethodPost, Path: "media-versions/*", Where: labelsCounted, Tables: managementTables, Ready: ready, ReadyReason: serverIDPending, Withheld: withheld, Count: fallbackCount(managementCount)},
		{Group: "tv-pairing", Method: http.MethodPost, Path: "tv-pairing", Access: api.PairingAccess, Tables: tvPairingTables, Handle: startPairing},
		{Group: "tv-pairing", Method: http.MethodGet, Path: "tv-pairing/status", Access: api.OpenAccess, Tables: tvPairingTables, Handle: pairingStatus},
		{Group: "tv-pairing", Method: http.MethodPost, Path: "tv-pairing/approve", Tables: tvPairingTables, Handle: approvePairing},
		{Group: "tv-pairing", Method: http.MethodPost, Path: "tv-devices/disconnect", Access: api.DeviceAccess, Tables: tvPairingTables, Handle: disconnectTV},
	}, registered)
}

func recordingGroup(env nodeenv.Options) []api.Route {
	recordings := recordingRoutes{env: newRecordingEnv(env), viewers: newViewerRegistry()}
	return recordings.routes(recordings.env)
}

func personalRoutes(env nodeenv.Options, routes []api.Route, acquisition *acquisitionRoutes) []api.Route {
	routes = append(routes, collectionRoutes{media: env.Media}.routes(env)...)
	routes = append(routes, playlistRoutes{media: env.Media}.routes(env)...)
	routes = append(routes, watchedRoutes{media: env.Media}.routes(env)...)
	routes = append(routes, activityRoutes{media: env.Media}.routes(env)...)
	routes = append(routes, historyExportRoutes()...)
	routes = append(routes, deliveryRoutes{config: delivery.Resolve(env.Notification.Options()), media: env.Media}.routes(env)...)
	routes = append(routes, requestRoutes(env, acquisition)...)
	routes = append(routes, legacyProgressRoute(), titleClassificationRoute())
	routes = append(routes, libraryAccessRoutes(env)...)
	routes = append(routes, metadataArtworkRoute())
	routes = append(routes, numberingRoutes()...)
	return append(routes, accountSetupRoutes()...)
}
