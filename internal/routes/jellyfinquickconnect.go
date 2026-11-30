package routes

import (
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
)

var (
	jellyfinQuickCode   = regexp.MustCompile(`^[0-9]{6}$`)
	jellyfinQuickSecret = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

type jellyfinPending struct {
	hash, code       string
	client           jellyfinClient
	created, expires int64
	profile, account sql.NullString
	approved         sql.NullInt64
}

func (p jellyfinPending) binding() string {
	return api.Digest("lantern-quick-connect-binding\x00" + p.hash)[:32]
}

func (p jellyfinPending) result(secret string) jellyfinRow {
	return jellyfinRow{"Authenticated": p.approved.Int64 != 0, "Secret": secret, "Code": p.code, "DeviceId": p.client.id,
		"DeviceName": p.client.device, "AppName": p.client.name, "AppVersion": p.client.version, "DateAdded": jellyfinTime(p.created)}
}

func jellyfinPendingRow(s *api.Session, lookup, value string) (jellyfinPending, error) {
	var p jellyfinPending
	err := s.QueryRow(`SELECT secret_hash,code,client,device_name,device_id,app_version,created_at,expires_at,profile_id,account_id,approved_at
  FROM jellyfin_compat_quick_connect WHERE expires_at>? AND `+lookup, s.Now(), value).Scan(&p.hash, &p.code, &p.client.name,
		&p.client.device, &p.client.id, &p.client.version, &p.created, &p.expires, &p.profile, &p.account, &p.approved)
	if errors.Is(err, sql.ErrNoRows) {
		if lookup == "secret_hash=?" {
			return p, api.Fail(404, "Unknown Quick Connect request.")
		}
		return p, api.Fail(404, "Unknown Quick Connect code.")
	}
	return p, err
}

func (c *jellyfinCall) quickConnectRoute() bool {
	switch c.path {
	case "quickconnect/initiate", "quickconnect/authorize":
		return c.method == http.MethodGet || c.method == http.MethodPost
	case "quickconnect/connect":
		return c.method == http.MethodGet
	case "users/authenticatewithquickconnect":
		return c.method == http.MethodPost
	}
	return false
}

func (h jellyfinRoutes) quickConnect(c *jellyfinCall) (jellyfinResponse, error) {

	switch c.path {
	case "quickconnect/initiate":
		return c.initiateQuickConnect()
	case "quickconnect/authorize":
		return c.authorizeQuickConnect()
	case "users/authenticatewithquickconnect":
		return c.exchangeQuickConnect()
	}
	if err := c.request.RateLimit("jellyfin-quick-connect-poll", 600); err != nil {
		return jellyfinResponse{}, err
	}
	secret := c.query.text("secret")
	if !jellyfinQuickSecret.MatchString(secret) {
		return jellyfinResponse{}, api.Fail(404, "Unknown Quick Connect request.")
	}
	var p jellyfinPending
	err := c.request.ReadOpen(func(s *api.Session) (err error) {
		p, err = jellyfinPendingRow(s, "secret_hash=?", api.Digest(secret))
		return err
	})
	return jellyfinJSON(p.result(secret)), err
}

func (c *jellyfinCall) initiateQuickConnect() (jellyfinResponse, error) {
	if !c.config.quick {
		return jellyfinResponse{}, api.Fail(401, "Quick Connect is disabled on this server.")
	}
	client := c.client()
	if client.id == "" {
		return jellyfinResponse{}, api.Fail(400, "The client did not identify its device.")
	}
	if err := c.request.RateLimit("jellyfin-quick-connect", 30); err != nil {
		return jellyfinResponse{}, err
	}
	secret := randomHex(32)
	p := jellyfinPending{hash: api.Digest(secret), client: client}
	err := c.request.WriteOpen(func(s *api.Session) error {
		p.created = s.Now()
		p.expires = p.created + 600000
		if _, err := s.Exec("DELETE FROM jellyfin_compat_quick_connect WHERE expires_at<?", p.created); err != nil {
			return err
		}
		var count int
		if err := s.QueryRow("SELECT COUNT(*) FROM jellyfin_compat_quick_connect").Scan(&count); err != nil {
			return err
		}
		if count >= 100 {
			return api.Fail(429, "Too many pending Quick Connect requests. Try again later.")
		}
		for {
			code, err := rand.Int(rand.Reader, big.NewInt(1000000))
			if err != nil {
				return err
			}
			p.code = fmt.Sprintf("%06d", code.Int64())
			result, err := s.Exec(`INSERT INTO jellyfin_compat_quick_connect
    (secret_hash,code,client,device_name,device_id,app_version,created_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(code) DO NOTHING`, p.hash, p.code, client.name, client.device, client.id, client.version, p.created, p.expires)
			if err != nil {
				return err
			}
			affected, err := result.RowsAffected()
			if err != nil || affected == 1 {
				return err
			}
		}
	})
	return jellyfinJSON(p.result(secret)), err
}

func (c *jellyfinCall) cookieActor(s *api.Session) (*api.Scope, error) {
	var raw string
	cookies, _ := c.request.Header("Cookie")
	for _, part := range strings.Split(cookies, ";") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(part), "lantern_device="); ok {
			raw = value
			break
		}
	}
	if !jellyfinQuickSecret.MatchString(raw) {
		return nil, api.Fail(401, api.MessageSignIn)
	}
	if marker, _ := c.request.Header("X-Lantern-Request"); marker != "1" {
		return nil, api.Fail(403, "This request must originate from Lantern.")
	}
	if origin, _ := c.request.Header("Origin"); origin != "" && origin != c.address().String() {
		return nil, api.Fail(403, "Cross-origin requests are not allowed.")
	}
	device := api.Digest(raw)
	var compat int
	if err := s.QueryRow("SELECT 1 FROM jellyfin_compat_devices c JOIN devices d ON d.token=c.device_token WHERE c.device_token=? AND d.expires_at>?", device, s.Now()).Scan(&compat); !errors.Is(err, sql.ErrNoRows) {
		if err != nil {
			return nil, err
		}
		return nil, api.Fail(401, api.MessageSignIn)
	}
	scope, err := s.ActiveScope(device)
	if err != nil {
		return nil, err
	}
	if profile, _ := c.request.Header("X-Lantern-Profile"); profile != scope.Profile.ID {
		return nil, api.Fail(409, "The active profile changed. Choose your profile again.")
	}
	return scope, nil
}

func (c *jellyfinCall) quickActor(s *api.Session, token string) (jellyfinIdentity, error) {
	if token == "" {
		scope, err := c.cookieActor(s)
		return jellyfinIdentity{scope: scope}, err
	}
	return jellyfinAuthenticate(s, token)
}

func (c *jellyfinCall) authorizeQuickConnect() (jellyfinResponse, error) {
	if !c.config.quick {
		return jellyfinResponse{}, api.Fail(401, "Quick Connect is disabled on this server.")
	}
	token := c.token()
	approve := c.method == http.MethodPost
	if !approve && token != "" {
		return jellyfinResponse{}, api.Fail(405, "Approve Quick Connect requests from Lantern.")
	}
	binding, hasBinding := c.request.Header("X-Lantern-Quick-Connect")
	code := c.query.text("code")
	lookup := func(s *api.Session) (jellyfinPending, jellyfinIdentity, error) {
		actor, err := c.quickActor(s, token)
		if err != nil {
			return jellyfinPending{}, jellyfinIdentity{}, err
		}
		profile := actor.scope.Profile
		if approve && c.query.text("userId") != "" {
			c.aliases = newJellyfinAliases(c.config)
			id, err := c.aliases.id(actor.scope, "user", profile.ID)
			if err != nil {
				return jellyfinPending{}, jellyfinIdentity{}, err
			}
			if jellyfinID(c.query.text("userId")) != id {
				return jellyfinPending{}, jellyfinIdentity{}, api.Fail(403, "This sign-in cannot authorize another user.")
			}
		}
		if approve && token == "" && binding == "" {
			return jellyfinPending{}, jellyfinIdentity{}, api.Fail(409, "Look up this code again before approving it.")
		}
		if err := c.request.RateLimit("jellyfin-quick-connect-authorize:"+profile.ID, 10); err != nil {
			return jellyfinPending{}, jellyfinIdentity{}, err
		}
		if !jellyfinQuickCode.MatchString(code) {
			return jellyfinPending{}, jellyfinIdentity{}, api.Fail(404, "Unknown Quick Connect code.")
		}
		p, err := jellyfinPendingRow(s, "code=? AND approved_at IS NULL", code)
		return p, actor, err
	}
	if !approve {
		var p jellyfinPending
		var actor jellyfinIdentity
		err := c.request.ReadOpen(func(s *api.Session) (err error) {
			p, actor, err = lookup(s)
			return err
		})
		if err != nil {
			return jellyfinResponse{}, err
		}
		return jellyfinJSON(jellyfinRow{"Code": p.code, "AppName": p.client.name, "AppVersion": p.client.version, "DeviceName": p.client.device,
			"DateAdded": jellyfinTime(p.created), "ExpiresAt": jellyfinTime(p.expires), "Binding": p.binding(), "ProfileId": actor.scope.Profile.ID, "ProfileName": actor.scope.Profile.Name}), nil
	}
	err := c.request.WriteOpen(func(s *api.Session) error {
		p, actor, err := lookup(s)
		if err != nil {
			return err
		}
		if hasBinding && binding != p.binding() {
			return api.Fail(409, "This code now belongs to a different app. Look it up again.")
		}
		profile := actor.scope.Profile
		if _, err := s.Exec("UPDATE jellyfin_compat_quick_connect SET profile_id=?,account_id=?,approved_at=? WHERE secret_hash=?",
			profile.ID, profile.AccountID, s.Now(), p.hash); err != nil {
			return err
		}
		if c.aliases != nil {
			if err := c.aliases.insertPending(s); err != nil {
				return err
			}
		}
		if token != "" {
			if err := renewJellyfinKey(s, actor); err != nil {
				return err
			}
			if err := touchJellyfinActivity(s, actor); err != nil {
				return err
			}
		}
		return identityEvent(s, profile.AccountID, profile.ID, "jellyfin-quick-connect-approved", nil,
			struct {
				Client string `json:"client"`
				Device string `json:"device"`
			}{p.client.name, p.client.device})
	})
	return jellyfinJSON(true), err
}

func (c *jellyfinCall) exchangeQuickConnect() (jellyfinResponse, error) {
	body, _, err := jellyfinReadBody(c.request)
	if err != nil {
		return jellyfinResponse{}, err
	}
	secret, _ := jellyfinField(body, "secret").(string)
	if !jellyfinQuickSecret.MatchString(secret) {
		return jellyfinResponse{}, api.Fail(404, "Unknown Quick Connect request.")
	}
	client := c.client()
	token := randomHex(16)
	device := api.Digest(token)
	err = c.request.WriteOpen(func(s *api.Session) error {
		p, err := jellyfinPendingRow(s, "secret_hash=?", api.Digest(secret))
		if err != nil {
			return err
		}
		if p.approved.Int64 == 0 || p.profile.String == "" {
			return api.Fail(401, "This Quick Connect request is not approved.")
		}
		if client.id == "" {
			return api.Fail(400, "The client did not identify its device.")
		}
		var account string
		err = s.QueryRow("SELECT account_id FROM profiles WHERE id=? AND disabled=0", p.profile.String).Scan(&account)
		if errors.Is(err, sql.ErrNoRows) || err == nil && account != p.account.String {
			return api.Fail(401, "This profile cannot sign in.")
		}
		if err != nil {
			return err
		}
		var enabled bool
		if err := s.QueryRow("SELECT EXISTS(SELECT 1 FROM accounts WHERE id=? AND disabled=0)", account).Scan(&enabled); err != nil {
			return err
		}
		if !enabled {
			return api.Fail(401, "Household access changed. Sign in again.")
		}
		if _, err := s.Exec("DELETE FROM jellyfin_compat_quick_connect WHERE secret_hash=?", p.hash); err != nil {
			return err
		}
		return jellyfinIssueDevice(s, device, account, p.profile.String, client, "session")
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	return c.issuedSession(token, device)
}
