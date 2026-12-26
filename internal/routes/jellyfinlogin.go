package routes

import (
	"bytes"
	"database/sql"
	"errors"
	"io"
	"net/http"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/store"
)

const jellyfinBodyLimit = 262144

func jellyfinReadBody(r *api.Request) (*jsjson.Object, []byte, error) {
	if r.HTTP.ContentLength > jellyfinBodyLimit {
		return nil, nil, api.Fail(413, api.MessageTooLarge)
	}
	if r.HTTP.Body == nil {
		return jsjson.NewObject(), nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(r.HTTP.Body, jellyfinBodyLimit+1))
	var overflow *http.MaxBytesError
	if errors.As(err, &overflow) || len(data) > jellyfinBodyLimit {
		return nil, nil, api.Fail(413, api.MessageTooLarge)
	}
	if err != nil {
		return nil, nil, err
	}
	text := jsstring.Trim(jsstring.DecodeStrippingBOM(data))
	if text == "" {
		return jsjson.NewObject(), data, nil
	}
	value, err := jsjson.Parse(text)
	if err != nil {
		return nil, nil, api.Fail(400, "The request body is not valid JSON.")
	}
	object, ok := value.(*jsjson.Object)
	if !ok {
		return nil, nil, api.Fail(400, "Expected a JSON object.")
	}
	return object, data, nil
}

func jellyfinField(body *jsjson.Object, name string) any {
	for _, key := range body.Keys() {
		if jsunicode.ToLower(key) == name {
			value, _ := body.Get(key)
			return value
		}
	}
	return nil
}

type jellyfinClient struct {
	name, device, id, version string
}

func (c *jellyfinCall) client() jellyfinClient {
	fields := c.headerFields()
	clip := func(value, fallback string) string {
		text := jellyfinClip(jsstring.Trim(value), 100)
		if text == "" {
			return fallback
		}
		return text
	}
	deviceID, present := fields["deviceid"]
	if !present {
		deviceID = c.query.first["deviceid"]
	}
	return jellyfinClient{
		name: clip(fields["client"], "Jellyfin client"), device: clip(fields["device"], "Unknown device"),
		id: clip(deviceID, ""), version: clip(fields["version"], "0"),
	}
}

func (h jellyfinRoutes) login(c *jellyfinCall) (jellyfinResponse, error) {
	r := c.request
	body, raw, err := jellyfinReadBody(r)
	if err != nil {
		return jellyfinResponse{}, err
	}
	username, hasUsername := jellyfinField(body, "username").(string)
	password, hasPassword := jellyfinField(body, "pw").(string)
	if !hasUsername || !hasPassword || jsstring.Trim(username) == "" {
		return jellyfinResponse{}, api.Fail(400, "Enter a username and password.")
	}
	if jsstring.Length(username) > 200 || jsstring.Length(password) > 256 {
		return jellyfinResponse{}, api.Fail(400, api.MessageInvalidFields)
	}
	handle, profileName, _ := strings.Cut(jsstring.Trim(jsunicode.NFKC(username)), "/")
	handle = jsstring.WellFormed(jsunicode.ToLower(jsstring.Trim(handle)))
	if jsunicode.Deferred(handle) {
		if r.Standalone() {
			return jellyfinResponse{}, unprovenUsername()
		}
		r.HTTP.Body = io.NopCloser(bytes.NewReader(raw))
		return jellyfinResponse{}, api.ErrUnproven
	}
	key := jsstring.WellFormed(jsunicode.UsernameKey(handle))
	profileName = jsunicode.ToLower(jsstring.Trim(profileName))
	account, pending, err := jellyfinLookupAccount(r, handle, key)
	if err != nil {
		return jellyfinResponse{}, err
	}
	if pending && !r.Standalone() {
		r.HTTP.Body = io.NopCloser(bytes.NewReader(raw))
		return jellyfinResponse{}, api.ErrUnproven
	}
	if err := r.RateLimit("jellyfin-login:"+handle, 10); err != nil {
		return jellyfinResponse{}, err
	}
	claimed := false
	if r.Standalone() && account.id != "" {
		account, claimed, err = h.sourceLogin.claim(r, account, password)
		if err != nil {
			var failure *api.Error
			if errors.As(err, &failure) && failure.Status != 429 && failure.Status != 503 {
				return jellyfinResponse{}, api.Fail(401, messageIncorrect)
			}
			return jellyfinResponse{}, err
		}
	}
	if !claimed {
		matched, err := r.VerifySecretInConstantTime(password, account.password)
		if err != nil {
			return jellyfinResponse{}, err
		}
		if account.id == "" || !matched {
			return jellyfinResponse{}, api.Fail(401, messageIncorrect)
		}
	}
	client := c.client()
	token := randomHex(16)
	device := api.Digest(token)
	c.aliases = newJellyfinAliases(c.config)
	var answer jellyfinResponse
	err = r.WriteOpen(func(s *api.Session) error {
		if err := jellyfinCheckCredential(s, account); err != nil {
			return err
		}
		if !r.Standalone() {
			pending, err := activationPending(r.Context(), sessionQuerier{s}, account.id)
			if err != nil {
				return err
			}
			if pending {
				return api.Busy()
			}
		}
		profile, err := jellyfinChooseProfile(s, account.id, profileName)
		if err != nil {
			return err
		}
		if client.id == "" {
			return api.Fail(400, "The client did not identify its device.")
		}
		if err := jellyfinIssueDevice(s, device, account.id, profile, client, "session"); err != nil {
			return err
		}
		identity, err := jellyfinDeviceScope(s, device)
		if err != nil {
			return err
		}
		scope := identity.scope
		user, err := c.userDTO(scope, scope.Profile, r.Now())
		if err != nil {
			return err
		}
		session, err := c.sessionDTO(identity)
		if err != nil {
			return err
		}
		answer = jellyfinJSON(jellyfinRow{"User": user, "SessionInfo": session, "AccessToken": token, "ServerId": c.config.id})
		if err := answer.encode(); err != nil {
			return err
		}
		return c.aliases.insertPending(s)
	})
	if !r.Standalone() && errors.Is(err, api.ErrUnproven) {
		return jellyfinResponse{}, api.Busy()
	}
	return answer, err
}

func (c *jellyfinCall) issuedSession(token, device string) (jellyfinResponse, error) {
	return c.authenticatedRead(false, func(s *api.Session) (jellyfinIdentity, error) {
		return jellyfinDeviceScope(s, device)
	}, func(identity jellyfinIdentity) (jellyfinResponse, error) {
		scope := identity.scope
		user, err := c.userDTO(scope, scope.Profile, c.request.Now())
		if err != nil {
			return jellyfinResponse{}, err
		}
		session, err := c.sessionDTO(identity)
		if err != nil {
			return jellyfinResponse{}, err
		}
		return jellyfinJSON(jellyfinRow{"User": user, "SessionInfo": session, "AccessToken": token, "ServerId": c.config.id}), nil
	})
}

func jellyfinLookupAccount(r *api.Request, handle, key string) (storedAccount, bool, error) {
	var account storedAccount
	var pending bool
	err := r.ReadOpen(func(s *api.Session) error {
		var outerID string
		err := s.QueryRow("SELECT id FROM accounts WHERE username=?", handle).Scan(&outerID)
		if errors.Is(err, sql.ErrNoRows) || outerID == api.DemoHousehold && !s.Demo() {
			return nil
		}
		if err != nil {
			return err
		}
		var id string
		var password, disabled store.Value
		err = s.QueryRow("SELECT id,password,disabled FROM accounts WHERE username=?", key).Scan(&id, &password, &disabled)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if !disabled.Truthy() && (id != api.DemoHousehold || s.Demo()) {
			account.id = id
			account.password, _ = password.Text()
			if !r.Standalone() {
				pending, err = activationPending(r.Context(), sessionQuerier{s}, id)
			}
			return err
		}
		return nil
	})
	return account, pending, err
}

func jellyfinCheckCredential(s *api.Session, account storedAccount) error {
	var current string
	var disabled store.Value
	err := s.QueryRow("SELECT password,disabled FROM accounts WHERE id=?", account.id).Scan(&current, &disabled)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (disabled.Truthy() || current != account.password) {
		return api.Fail(401, messageIncorrect)
	}
	return err
}

func jellyfinChooseProfile(s *api.Session, accountID, profileName string) (string, error) {
	rows, err := s.Query("SELECT id,name,pin,is_manager FROM profiles WHERE account_id=? AND disabled=0 ORDER BY is_manager DESC,rowid", accountID)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var id string
	var locked bool
	for rows.Next() {
		var current, name string
		var pin, manager store.Value
		if err := rows.Scan(&current, &name, &pin, &manager); err != nil {
			return "", err
		}
		if profileName == "" && manager.Truthy() || profileName != "" && jsunicode.ToLower(name) == profileName {
			if id != "" {
				return "", api.Fail(401, messageIncorrect)
			}
			id, locked = current, pin.Truthy()
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	if id == "" {
		return "", api.Fail(401, messageIncorrect)
	}
	if locked {
		return "", api.Fail(401, "This profile is protected by a PIN. Connect it with Quick Connect instead.")
	}
	return id, nil
}

func jellyfinIssueDevice(s *api.Session, device, accountID, profileID string, client jellyfinClient, kind string) error {
	if kind == "session" {
		if _, err := s.Exec(`DELETE FROM devices WHERE token IN (
		SELECT device_token FROM jellyfin_compat_devices WHERE profile_id=? AND device_id=? AND kind='session')`, profileID, client.id); err != nil {
			return err
		}
	}
	if _, err := s.Exec("INSERT INTO devices (token,expires_at) VALUES (?,?)", device, s.Now()+sessionDuration); err != nil {
		return err
	}
	if err := attachGrant(s, device, accountID); err != nil {
		return err
	}
	if _, err := s.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", profileID, device); err != nil {
		return err
	}
	s.SelectionChanged(api.SelectionChange{Device: device})
	if _, err := s.ActiveScope(device); err != nil {
		return err
	}
	prefix, event := "Jellyfin", "jellyfin-signed-in"
	if kind == "api-key" {
		prefix, event = "Jellyfin API key", "jellyfin-api-key-created"
	}
	label := jellyfinClip(prefix+" · "+client.name+" · "+client.device, 120)
	if _, err := s.Exec("UPDATE account_sessions SET label=? WHERE device_token=? AND account_id=?", label, device, accountID); err != nil {
		return err
	}
	if _, err := s.Exec(`INSERT INTO jellyfin_compat_devices
		(device_token,key_id,kind,profile_id,account_id,client,device_name,device_id,app_version,created_at,last_seen_at)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)`, device, randomHex(16), kind, profileID, accountID,
		client.name, client.device, client.id, client.version, s.Now(), s.Now()); err != nil {
		return err
	}
	return identityEvent(s, accountID, profileID, event, nil, struct {
		Client string `json:"client"`
		Device string `json:"device"`
	}{client.name, client.device})
}
