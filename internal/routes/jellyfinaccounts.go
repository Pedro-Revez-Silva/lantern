package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsstring"
)

var jellyfinAppName = regexp.MustCompile(`^[ -~]{1,60}$`)

type jellyfinReveal struct {
	token, creator string
	until          int64
}

func jellyfinTime(ms int64) string {
	return time.UnixMilli(ms).UTC().Format("2006-01-02T15:04:05.000Z")
}

func (c *jellyfinCall) keyRoute() bool {
	switch c.method {
	case http.MethodGet, http.MethodPost:
		return c.path == "auth/keys"
	case http.MethodDelete:
		return len(c.parts) >= 3 && strings.HasPrefix(c.path, "auth/keys/")
	}
	return false
}

func jellyfinAdministrator(s *api.Session, p api.Profile) error {
	if p.AccountID == api.DemoHousehold {
		return api.Fail(403, "Use a native administrator account.")
	}
	_, err := requireManager(s, p, true)
	return err
}

func (c *jellyfinCall) current(s *api.Session, previous jellyfinIdentity) (jellyfinIdentity, error) {
	identity, err := jellyfinAuthenticate(s, c.token())
	if err != nil {
		return jellyfinIdentity{}, err
	}
	if previous.scope != nil && (identity.scope.Profile.ID != previous.scope.Profile.ID || identity.device.key != previous.device.key) {
		return jellyfinIdentity{}, api.Fail(401, jellyfinInvalidSession)
	}
	if err := c.requireRequestUser(identity.scope); err != nil {
		return jellyfinIdentity{}, err
	}
	return identity, nil
}

func (h jellyfinRoutes) accountAction(c *jellyfinCall) (jellyfinResponse, error) {
	c.aliases = newJellyfinAliases(c.config)
	if c.method == http.MethodGet {
		return h.listKeys(c)
	}
	var current jellyfinIdentity
	var issuedDevice, issuedToken, revoked string
	logout := c.path == "sessions/logout"
	err := c.request.WriteOpen(func(s *api.Session) error {
		identity, err := c.current(s, jellyfinIdentity{})
		if err != nil {
			return err
		}
		current = identity
		p := identity.scope.Profile
		if logout {
			if err := jellyfinClientEvent(s, p, "jellyfin-signed-out", identity.device.client); err != nil {
				return err
			}
			_, err := s.Exec("DELETE FROM devices WHERE token=?", identity.scope.Device)
			return err
		}
		if err := jellyfinAdministrator(s, p); err != nil {
			return err
		}
		if c.method == http.MethodPost {
			app := jsstring.Trim(c.query.text("app"))
			if !jellyfinAppName.MatchString(app) {
				return api.Fail(400, "Name the application for this key.")
			}
			if err := c.request.RateLimit("jellyfin-api-key:"+p.AccountID, 10); err != nil {
				return err
			}
			issuedToken = randomHex(16)
			issuedDevice = api.Digest(issuedToken)
			client := jellyfinClient{name: app, device: "API key", id: "api-key-" + randomHex(16), version: "0"}
			if err := jellyfinIssueDevice(s, issuedDevice, p.AccountID, p.ID, client, "api-key"); err != nil {
				return err
			}
		} else {
			raw := c.parts[2]
			if !jellyfinGUID.MatchString(raw) {
				return api.Fail(404, "Unknown API key.")
			}
			revoked = api.Digest(raw)
			var client string
			err := s.QueryRow("SELECT client FROM jellyfin_compat_devices WHERE device_token=? AND kind='api-key' AND account_id=?", revoked, p.AccountID).Scan(&client)
			if errors.Is(err, sql.ErrNoRows) {
				return api.Fail(404, "Unknown API key.")
			}
			if err != nil {
				return err
			}
			if _, err := s.Exec("DELETE FROM devices WHERE token=?", revoked); err != nil {
				return err
			}
			if err := jellyfinClientEvent(s, p, "jellyfin-api-key-revoked", client); err != nil {
				return err
			}
		}
		if err := renewJellyfinKey(s, identity); err != nil {
			return err
		}
		return touchJellyfinActivity(s, identity)
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	if logout {
		h.vod.stopJellyfinDevice(current.scope.Device)
	} else if revoked != "" {
		h.vod.stopJellyfinDevice(revoked)
	}
	h.state.mu.Lock()
	defer h.state.mu.Unlock()
	delete(h.state.keys, revoked)
	if issuedDevice != "" {
		now := c.request.Now()
		for device, key := range h.state.keys {
			if key.until < now {
				delete(h.state.keys, device)
			}
		}
		h.state.keys[issuedDevice] = jellyfinReveal{issuedToken, current.scope.Device, now + 300000}
	}
	return jellyfinEmpty(), nil
}

func jellyfinClientEvent(s *api.Session, p api.Profile, kind, client string) error {
	return identityEvent(s, p.AccountID, p.ID, kind, nil, struct {
		Client string `json:"client"`
	}{client})
}

func (h jellyfinRoutes) listKeys(c *jellyfinCall) (jellyfinResponse, error) {
	return c.authenticatedRead(false, func(s *api.Session) (jellyfinIdentity, error) {
		identity, err := c.current(s, jellyfinIdentity{})
		if err != nil {
			return jellyfinIdentity{}, err
		}
		return identity, jellyfinAdministrator(s, identity.scope.Profile)
	}, func(identity jellyfinIdentity) (jellyfinResponse, error) {
		s := identity.scope
		rows, err := s.Query(`SELECT c.device_token,c.profile_id,c.device_id,c.client,c.app_version,c.device_name,c.created_at,c.last_seen_at
   FROM jellyfin_compat_devices c JOIN devices d ON d.token=c.device_token
   WHERE c.kind='api-key' AND c.account_id=? AND d.expires_at>? ORDER BY c.created_at,c.rowid`, s.Profile.AccountID, s.Now())
		if err != nil {
			return jellyfinResponse{}, err
		}
		defer rows.Close()
		items := []any{}
		for rows.Next() {
			var device, profile, id, name, version, deviceName string
			var created int64
			var seen sql.NullInt64
			if err := rows.Scan(&device, &profile, &id, &name, &version, &deviceName, &created, &seen); err != nil {
				return jellyfinResponse{}, err
			}
			user, err := c.aliases.id(s, "user", profile)
			if err != nil {
				return jellyfinResponse{}, err
			}
			h.state.mu.Lock()
			reveal := h.state.keys[device]
			h.state.mu.Unlock()
			token := ""
			if reveal.creator == s.Device && reveal.until > s.Now() {
				token = reveal.token
			}
			var activity any
			if seen.Valid && seen.Int64 != 0 {
				activity = jellyfinTime(seen.Int64)
			}
			items = append(items, jellyfinRow{"Id": 0, "AccessToken": token, "DeviceId": id, "AppName": name, "AppVersion": version,
				"DeviceName": deviceName, "UserId": user, "IsActive": true, "DateCreated": jellyfinTime(created), "DateRevoked": nil, "DateLastActivity": activity, "UserName": nil})
		}
		return jellyfinJSON(jellyfinRow{"Items": items, "TotalRecordCount": len(items), "StartIndex": 0}), rows.Err()
	})
}
