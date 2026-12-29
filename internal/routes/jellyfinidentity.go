package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/store"
)

const jellyfinInvalidSession = "This Jellyfin sign-in is no longer valid."

var (
	jellyfinHeaderScheme = regexp.MustCompile(`(?i)^(MediaBrowser|Emby)\s+`)
	jellyfinHeaderField  = regexp.MustCompile(`([A-Za-z]+)="([^"]*)"`)
	jellyfinUserPath     = regexp.MustCompile(`^users/[0-9a-f-]{32,36}$`)
)

func (c *jellyfinCall) headerFields() map[string]string {
	value, present := c.request.Header("Authorization")
	if !present {
		value, _ = c.request.Header("X-Emby-Authorization")
	}
	fields := map[string]string{}
	value = jellyfinHeaderScheme.ReplaceAllString(value, "")
	for _, match := range jellyfinHeaderField.FindAllStringSubmatch(value, -1) {
		decoded, err := url.QueryUnescape(match[2])
		if err != nil || !validJellyfinEscapes(match[2]) {
			decoded = match[2]
		}
		fields[strings.ToLower(match[1])] = decoded
	}
	return fields
}

func (c *jellyfinCall) token() string {
	if token := c.headerFields()["token"]; token != "" {
		return token
	}
	for _, header := range []string{"X-Emby-Token", "X-MediaBrowser-Token"} {
		if token, _ := c.request.Header(header); token != "" {
			return token
		}
	}
	return c.query.token
}

type jellyfinDevice struct {
	key, kind, profileID, accountID, client, name, id, version, capabilities string
	lastSeen, grantSeen, grantExpiry, expiry                                 store.Value
}

type jellyfinIdentity struct {
	scope  *api.Scope
	device jellyfinDevice
}

func jellyfinAuthenticate(s *api.Session, token string) (jellyfinIdentity, error) {
	if !jellyfinGUID.MatchString(token) {
		return jellyfinIdentity{}, api.Fail(401, api.MessageSignIn)
	}
	return jellyfinDeviceScope(s, api.Digest(token))
}

func jellyfinDeviceScope(s *api.Session, device string) (jellyfinIdentity, error) {
	var row jellyfinDevice
	err := s.QueryRow(`SELECT c.key_id,c.kind,c.profile_id,c.account_id,c.client,c.device_name,c.device_id,c.app_version,c.capabilities,c.last_seen_at,g.last_seen_at,g.expires_at,d.expires_at
		FROM jellyfin_compat_devices c JOIN devices d ON d.token=c.device_token
		LEFT JOIN account_sessions g ON g.device_token=c.device_token AND g.account_id=c.account_id
		WHERE c.device_token=? AND d.expires_at>?`, device, s.Now()).Scan(
		&row.key, &row.kind, &row.profileID, &row.accountID, &row.client, &row.name, &row.id, &row.version,
		&row.capabilities, &row.lastSeen, &row.grantSeen, &row.grantExpiry, &row.expiry)
	if errors.Is(err, sql.ErrNoRows) {
		return jellyfinIdentity{}, api.Fail(401, jellyfinInvalidSession)
	}
	if err != nil {
		return jellyfinIdentity{}, err
	}
	scope, err := s.ActiveScope(device)
	var known *api.Error
	if errors.As(err, &known) || err == nil && scope.Profile.ID != row.profileID {
		return jellyfinIdentity{}, api.Fail(401, jellyfinInvalidSession)
	}
	if err != nil {
		return jellyfinIdentity{}, err
	}
	if scope.Profile.AccountID != row.accountID {
		return jellyfinIdentity{}, api.Fail(401, jellyfinInvalidSession)
	}
	return jellyfinIdentity{scope: scope, device: row}, nil
}

func (identity jellyfinIdentity) needsActivityRefresh(now int64) bool {
	d := identity.device
	return d.lastSeen.IsNull() || api.Number(d.lastSeen.JS()) < float64(now-60000) ||
		d.grantSeen.IsNull() || api.Number(d.grantSeen.JS()) < float64(now-60000)
}

func (identity jellyfinIdentity) needsKeyRenewal(now int64) bool {
	d := identity.device
	return d.kind == "api-key" &&
		min(api.Number(d.expiry.JS()), api.Number(d.grantExpiry.JS())) <= float64(now+sessionDuration-7*86400000)
}

func renewJellyfinKey(s *api.Session, identity jellyfinIdentity) error {
	now := s.Now()
	if !identity.needsKeyRenewal(now) {
		return nil
	}
	device := identity.scope.Device
	expiry := now + sessionDuration
	if _, err := s.Exec("UPDATE devices SET expires_at=? WHERE token=?", expiry, device); err != nil {
		return err
	}
	if _, err := s.Exec(`UPDATE account_sessions SET last_seen_at=?,expires_at=?
		WHERE device_token=? AND account_id=?`, now, expiry, device, identity.scope.Profile.AccountID); err != nil {
		return err
	}
	_, err := s.Exec(`UPDATE jellyfin_compat_devices SET last_seen_at=?
		WHERE device_token=? AND (last_seen_at IS NULL OR last_seen_at<?)`, now, device, now-60000)
	return err
}

func touchJellyfinActivity(s *api.Session, identity jellyfinIdentity) error {
	now := s.Now()
	if !identity.needsActivityRefresh(now) {
		return nil
	}
	device := identity.scope.Device
	if _, err := s.Exec(`UPDATE account_sessions SET last_seen_at=?
  WHERE device_token=? AND account_id=? AND (last_seen_at IS NULL OR last_seen_at<?)`,
		now, device, identity.scope.Profile.AccountID, now-60000); err != nil {
		return err
	}
	_, err := s.Exec(`UPDATE jellyfin_compat_devices SET last_seen_at=?
  WHERE device_token=? AND (last_seen_at IS NULL OR last_seen_at<?)`, now, device, now-60000)
	return err
}

func (c *jellyfinCall) requireSelf(s *api.Scope, value string) error {
	if value == "" || jsunicode.ToLower(value) == "me" {
		return nil
	}
	id, err := c.aliases.id(s, "user", s.Profile.ID)
	if err != nil {
		return err
	}
	if jellyfinID(value) != id {
		return api.Fail(403, "This sign-in cannot access another user.")
	}
	return nil
}

func (c *jellyfinCall) requireRequestUser(s *api.Scope) error {
	if err := c.requireSelf(s, c.query.text("userId")); err != nil {
		return err
	}
	if len(c.parts) > 1 && strings.EqualFold(c.parts[0], "users") && jellyfinID(c.parts[1]) != "" {
		return c.requireSelf(s, c.parts[1])
	}
	return nil
}

func (h jellyfinRoutes) authenticated(c *jellyfinCall) (jellyfinResponse, error) {
	return c.authenticatedRead(c.hasCatalogueRead(),
		func(s *api.Session) (jellyfinIdentity, error) { return jellyfinAuthenticate(s, c.token()) },
		func(identity jellyfinIdentity) (jellyfinResponse, error) {
			if err := c.requireRequestUser(identity.scope); err != nil {
				return jellyfinResponse{}, err
			}
			if c.hasNativeRead() {
				return h.readAuthenticated(c, identity)
			}
			if strings.HasPrefix(c.path, "playlists/") || c.path == "playlists" {
				return jellyfinResponse{}, api.Fail(501, "Lantern’s Jellyfin-compatible API does not change playlists.")
			}
			if c.method == http.MethodPost || c.method == http.MethodDelete {
				return jellyfinResponse{}, api.Fail(501, "Lantern’s Jellyfin-compatible API does not provide this feature.")
			}
			return jellyfinResponse{}, api.Fail(404, "Not found.")
		})
}

func (c *jellyfinCall) authenticatedRead(
	content bool,
	identify func(*api.Session) (jellyfinIdentity, error),
	render func(jellyfinIdentity) (jellyfinResponse, error),
) (jellyfinResponse, error) {
	var answer jellyfinResponse
	var authenticated jellyfinIdentity
	var refresh, renew bool
	c.aliases = newJellyfinAliases(c.config)
	err := c.request.ReadOpen(func(s *api.Session) error {
		identity, err := identify(s)
		if err != nil {
			if errors.Is(err, api.ErrUnproven) {
				return api.Busy()
			}
			return err
		}
		scope := identity.scope
		privateContent := false
		if content {
			restricted, _, err := scope.LibraryAccess()
			if err != nil {
				return err
			}
			privateContent = restricted || scope.Profile.AgeLimit != nil
		}
		c.deviceKey = identity.device.key
		authenticated = identity
		answer, err = render(identity)
		if errors.Is(err, api.ErrUnproven) && content && (privateContent || !c.visibleTarget) {
			return api.Busy()
		}
		if err != nil {
			return err
		}
		now := s.Now()
		renew = c.token() != "" && identity.needsKeyRenewal(now)
		refresh = c.token() != "" && identity.needsActivityRefresh(now)
		return nil
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	if err := answer.encode(); err != nil {
		return jellyfinResponse{}, err
	}
	return answer, c.aliases.flush(c.request, authenticated, renew, refresh)
}

func (c *jellyfinCall) hasNativeRead() bool {
	if c.method != http.MethodGet {
		return false
	}
	switch c.path {
	case "system/info", "system/endpoint", "playback/bitratetest", "users", "users/me", "sessions":
		return true
	}
	return jellyfinUserPath.MatchString(c.path) || jellyfinPreferencePath.MatchString(c.path) || c.hasCatalogueRead() || c.hasClientRead()
}

func (h jellyfinRoutes) readAuthenticated(c *jellyfinCall, identity jellyfinIdentity) (jellyfinResponse, error) {
	switch c.path {
	case "system/info":
		return jellyfinJSON(c.systemInfo()), nil
	case "system/endpoint":
		return jellyfinJSON(map[string]any{"IsLocal": false, "IsInNetwork": false}), nil
	case "playback/bitratetest":
		return c.bitrateTest()
	case "sessions":
		item, err := c.sessionDTO(identity)
		return jellyfinJSON([]any{item}), err
	case "users":
		users, err := c.users(identity)
		return jellyfinJSON(users), err
	case "users/me":
		user, err := c.userDTO(identity.scope, identity.scope.Profile, identity.device.lastSeen.JS())
		return jellyfinJSON(user), err
	}
	if jellyfinUserPath.MatchString(c.path) {
		user, err := c.userDTO(identity.scope, identity.scope.Profile, identity.device.lastSeen.JS())
		return jellyfinJSON(user), err
	}
	if jellyfinPreferencePath.MatchString(c.path) {
		return c.readPreferences(identity)
	}
	if c.hasClientRead() {
		return h.readClient(c, identity.scope)
	}
	return h.readCatalogue(c, identity.scope)
}

func (c *jellyfinCall) loginName(s *api.Scope, profile api.Profile) (string, error) {
	var username string
	if err := s.QueryRow("SELECT username FROM accounts WHERE id=?", profile.AccountID).Scan(&username); err != nil {
		return "", err
	}
	if profile.IsManager {
		return username, nil
	}
	return username + "/" + api.JSString(profile.Name), nil
}

func jellyfinDate(value any) any {
	if !truthy(value) {
		return nil
	}
	if milliseconds, ok := value.(int64); ok {
		value = float64(milliseconds)
	}
	date, err := jsdate.ISOString(api.Number(value))
	if err != nil {
		return nil
	}
	return date
}

func jellyfinObject(value string) *jsjson.Object {
	parsed, _ := jsjson.Parse(value)
	object, ok := parsed.(*jsjson.Object)
	if !ok {
		return jsjson.NewObject()
	}
	return object
}

func (c *jellyfinCall) userDTO(s *api.Scope, profile api.Profile, lastSeen any) (map[string]any, error) {
	var administrator store.Value
	if err := s.QueryRow("SELECT is_admin FROM accounts WHERE id=?", profile.AccountID).Scan(&administrator); err != nil {
		return nil, err
	}
	name, err := c.loginName(s, profile)
	if err != nil {
		return nil, err
	}
	id, err := c.aliases.id(s, "user", profile.ID)
	if err != nil {
		return nil, err
	}
	var storedPrefs string
	if err := s.QueryRow("SELECT preferences FROM profiles WHERE id=?", profile.ID).Scan(&storedPrefs); err != nil {
		return nil, err
	}
	parsed, parseErr := jsjson.Parse(storedPrefs)
	if parseErr == nil && parsed == nil {
		return nil, api.Fail(500, api.MessageInternal)
	}
	prefs, _ := parsed.(*jsjson.Object)
	if prefs == nil {
		prefs = jsjson.NewObject()
	}
	audioValue, _ := prefs.Get("audioLanguage")
	audio, _ := audioValue.(string)
	if audio == "original" {
		audio = ""
	}
	subtitleValue, _ := prefs.Get("subtitleLanguage")
	subtitle, _ := subtitleValue.(string)
	unrated := []string{}
	policy := map[string]any{
		"IsAdministrator": administrator.Truthy() && profile.IsManager && profile.AccountID != api.DemoHousehold,
		"IsHidden":        true, "EnableCollectionManagement": false, "EnableSubtitleManagement": false,
		"EnableLyricManagement": false, "IsDisabled": false, "BlockedTags": []any{}, "AllowedTags": []any{},
		"EnableUserPreferenceAccess": false, "AccessSchedules": []any{},
		"EnableRemoteControlOfOtherUsers": false, "EnableSharedDeviceControl": false, "EnableRemoteAccess": true,
		"EnableLiveTvManagement": false, "EnableLiveTvAccess": false, "EnableMediaPlayback": true,
		"EnableAudioPlaybackTranscoding": false, "EnableVideoPlaybackTranscoding": true, "EnablePlaybackRemuxing": false,
		"ForceRemoteSourceTranscoding": false, "EnableContentDeletion": false, "EnableContentDeletionFromFolders": []any{},
		"EnableContentDownloading": false, "EnableSyncTranscoding": false, "EnableMediaConversion": false,
		"EnabledDevices": []any{}, "EnableAllDevices": true, "EnabledChannels": []any{}, "EnableAllChannels": false,
		"EnabledFolders": []any{}, "EnableAllFolders": true, "InvalidLoginAttemptCount": 0, "LoginAttemptsBeforeLockout": -1,
		"MaxActiveSessions": 0, "EnablePublicSharing": false, "BlockedMediaFolders": []any{}, "BlockedChannels": []any{},
		"RemoteClientBitrateLimit": 0, "AuthenticationProviderId": "Lantern", "PasswordResetProviderId": "Lantern",
		"SyncPlayAccess": "None",
	}
	if profile.AgeLimit != nil {
		policy["MaxParentalRating"] = profile.AgeLimit
		unrated = []string{"Movie", "Series"}
	}
	policy["BlockUnratedItems"] = unrated
	return map[string]any{
		"Name": name, "ServerId": c.config.id, "ServerName": c.config.name, "Id": id,
		"HasPassword": true, "HasConfiguredPassword": true, "HasConfiguredEasyPassword": false, "EnableAutoLogin": false,
		"LastLoginDate": jellyfinDate(lastSeen), "LastActivityDate": jellyfinDate(lastSeen),
		"Configuration": map[string]any{
			"AudioLanguagePreference": audio, "PlayDefaultAudioTrack": true, "SubtitleLanguagePreference": subtitle,
			"DisplayMissingEpisodes": false, "GroupedFolders": []any{}, "SubtitleMode": "Default",
			"DisplayCollectionsView": false, "EnableLocalPassword": false, "OrderedViews": []any{},
			"LatestItemsExcludes": []any{}, "MyMediaExcludes": []any{}, "HidePlayedInLatest": true,
			"RememberAudioSelections": true, "RememberSubtitleSelections": true,
			"EnableNextEpisodeAutoPlay": true, "CastReceiverId": "",
		},
		"Policy": policy,
	}, nil
}

func (c *jellyfinCall) users(identity jellyfinIdentity) ([]any, error) {
	s := identity.scope
	account, err := s.RequireAdministrator()
	if err != nil {
		var known *api.Error
		if !errors.As(err, &known) {
			return nil, err
		}
	}
	if err != nil || account.Key() == api.DemoHousehold {
		user, err := c.userDTO(s, s.Profile, identity.device.lastSeen.JS())
		return []any{user}, err
	}
	rows, err := s.Query(`SELECT ` + api.ProfileColumns + ` FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE a.disabled=0 AND p.disabled=0 AND a.id<>'demo-household' ORDER BY a.created_at,p.rowid LIMIT 1000`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	users := []any{}
	for rows.Next() {
		var row api.ProfileRow
		if err := rows.Scan(row.Targets()...); err != nil {
			return nil, err
		}
		user, err := c.userDTO(s, row.DTO(), nil)
		if err != nil {
			return nil, err
		}
		users = append(users, user)
	}
	return users, rows.Err()
}

func (c *jellyfinCall) sessionDTO(identity jellyfinIdentity) (map[string]any, error) {
	s, row := identity.scope, identity.device
	name, err := c.loginName(s, s.Profile)
	if err != nil {
		return nil, err
	}
	id, err := c.aliases.id(s, "user", s.Profile.ID)
	if err != nil {
		return nil, err
	}
	decoded, parseErr := jsjson.Parse(row.capabilities)
	if parseErr == nil && decoded == nil {
		return nil, api.Fail(500, api.MessageInternal)
	}
	playable, _ := jellyfinObject(row.capabilities).Get("PlayableMediaTypes")
	if playable == nil {
		playable = []any{}
	}
	now := jellyfinDate(s.Now())
	last := jellyfinDate(row.lastSeen.JS())
	if last == nil {
		last = now
	}
	return map[string]any{
		"PlayState":       map[string]any{"CanSeek": false, "IsPaused": false, "IsMuted": false, "RepeatMode": "RepeatNone", "PlaybackOrder": "Default"},
		"AdditionalUsers": []any{},
		"Capabilities": map[string]any{
			"PlayableMediaTypes": playable, "SupportedCommands": []any{},
			"SupportsMediaControl": false, "SupportsPersistentIdentifier": true,
		},
		"RemoteEndPoint": "", "PlayableMediaTypes": playable, "Id": row.key,
		"UserId": id, "UserName": name, "Client": row.client, "LastActivityDate": last,
		"LastPlaybackCheckIn": now, "DeviceName": row.name, "DeviceId": row.id,
		"ApplicationVersion": row.version, "IsActive": true, "SupportsMediaControl": false,
		"SupportsRemoteControl": false, "NowPlayingQueue": []any{}, "NowPlayingQueueFullItems": []any{},
		"HasCustomDeviceName": false, "ServerId": c.config.id, "SupportedCommands": []any{},
	}, nil
}
