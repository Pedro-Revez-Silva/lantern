package routes

import (
	"database/sql"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/identityprovider"
	"lantern/internal/jsstring"
	"lantern/internal/nodeenv"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	OIDCGroup            = identityprovider.RouteGroup
	oidcPrefix           = "auth/oidc/"
	oidcBrowserCookie    = "lantern_oidc_browser"
	oidcAttemptMS        = 600000
	oidcProofMS          = 300000
	oidcInvitationMS     = 86400000
	oidcNoPassword       = "identity-provider:no-local-password:"
	oidcPendingMigration = "jellyfin-migration-pending:"
	oidcNotLinked        = "This household is not linked to single sign-on."
	oidcAlreadyLinked    = "This household is already linked to single sign-on."
	oidcConfirm          = "Confirm your identity with single sign-on first."
	oidcInviteExpired    = "This invitation has expired or was already used."
)

var (
	oidcTables = append(append([]store.Table{}, identityTables...),
		store.Table{Name: "identity_provider_links", Columns: []string{"issuer", "subject", "account_id", "method", "created_by", "created_at", "last_sign_in_at"}},
		store.Table{Name: "identity_provider_attempts", Columns: []string{"state_hash", "purpose", "browser_hash", "verifier", "nonce", "issuer", "client_id", "redirect_uri", "device_token", "account_id", "profile_id", "credential_hash", "invitation_hash", "created_at", "expires_at"}},
		store.Table{Name: "identity_provider_invitations", Columns: []string{"token_hash", "account_id", "created_by", "created_at", "expires_at"}},
		store.Table{Name: "identity_provider_proofs", Columns: []string{"device_token", "account_id", "profile_id", "issuer", "subject", "verified_at", "expires_at"}},
	)
	oidcToken          = api.Text(api.Matches(identityLinkTokenShape))
	oidcPasswordFields = []api.Field{{Name: "accountId", Check: api.Text(api.Length(1, 100))}, {Name: "password", Check: secret}}
)

type oidcRoutes struct {
	sessions
	config   *identityprovider.Config
	provider *identityprovider.Provider
}

func newOIDCRoutes(env nodeenv.Options) *oidcRoutes {
	return &oidcRoutes{sessions: sessions{env: env}, config: env.SingleSignOn.Config}
}

func (h *oidcRoutes) routes() []api.Route {
	var start func(*api.Kernel) string
	tables := identityTables
	if h.config != nil {
		tables = oidcTables
		start = func(kernel *api.Kernel) string {
			h.provider = identityprovider.NewProvider(h.config, trustedRoots(slog.Default(), os.LookupEnv))
			kernel.OnClose(h.provider.Close)
			return ""
		}
	}
	return []api.Route{
		{
			Group: OIDCGroup, NotReady: "OpenID Connect awaits independent review",
			MatchPath: func(r *http.Request) bool {
				if r.Method != http.MethodOptions {
					return false
				}
				pathname := nodepath.Pathname(r)
				path, ok := nodepath.APIPath(pathname)
				return ok && nodepath.Decodable(pathname) && strings.HasPrefix(path, oidcPrefix)
			},
			ClaimOpen: func(r *api.Request) (http.Handler, bool) {
				return api.ReservedRouteProtocol(r.HTTP.Method, true), true
			},
		},
		{
			Group: OIDCGroup, Method: "*", Path: oidcPrefix + "...target", Tables: tables,
			StartupOnly: true, Access: api.SessionAccess, Start: start, Handle: h.handle,
		},
	}
}

func (h *oidcRoutes) handle(r *api.Request) (api.Response, error) {
	if r.LanternDeviceHeader() {
		return api.Response{}, api.Fail(403, messageTVSignIn)
	}
	if h.config == nil {
		if h.env.SingleSignOn.Problem != "" {
			return api.Response{}, api.Fail(503, "Single sign-on is misconfigured. Ask the server operator to check it.")
		}
		return api.Response{}, api.Fail(404, "Single sign-on is not enabled on this server.")
	}
	target, method := r.Param("target"), r.HTTP.Method
	switch {
	case method == http.MethodPost && target == "start":
		return h.start(r)
	case method == http.MethodGet && target == "callback":
		return h.callback(r)
	case method == http.MethodGet && target == "household":
		return h.readHousehold(r)
	case method == http.MethodPost && target == "password":
		return h.setPassword(r)
	case method == http.MethodPost && target == "unlink":
		return h.unlinkOwn(r)
	case method == http.MethodGet && target == "manage":
		return h.readManaged(r)
	case method == http.MethodPost && target == "manage/invitation":
		return h.manage(r, "invite")
	case method == http.MethodPost && target == "manage/invitation/cancel":
		return h.manage(r, "cancel")
	case method == http.MethodPost && target == "manage/unlink":
		return h.manage(r, "unlink")
	case method == http.MethodPost:
		return api.Response{}, api.Fail(404, "Unknown endpoint.")
	default:
		if r.Device == "" {
			return api.Response{}, api.Fail(401, api.MessageSignIn)
		}
		err := r.Read(func(*api.Scope) error { return api.Fail(404, "Unknown endpoint.") })
		return api.Response{}, err
	}
}

func oidcLimit(r *api.Request, key string, maximum int) error {
	if err := r.RateLimit("oidc-"+key, maximum); err != nil {
		return api.Fail(429, "Too many single sign-on attempts. Try again in a minute.")
	}
	return nil
}

func oidcCurrent(r *api.Request, s *api.Session) (api.Profile, error) {
	if s.Device == "" {
		return api.Profile{}, api.Fail(401, api.MessageSignIn)
	}
	profile, err := s.ActiveProfile(s.Device)
	if err != nil {
		return api.Profile{}, err
	}
	if expected, _ := r.Header("X-Lantern-Profile"); expected != "" && expected != profile.ID {
		return api.Profile{}, api.Fail(409, api.MessageProfileChanged)
	}
	return profile, nil
}

func oidcOwner(s *api.Session, profile api.Profile) (householdRow, error) {
	account, err := requireManager(s, profile, false)
	if err != nil {
		return householdRow{}, err
	}
	if account == api.DemoHousehold {
		return householdRow{}, api.Fail(403, "Single sign-on is unavailable for the public demo household.")
	}
	return attachedHousehold(s, s.Device, account)
}

func oidcAdmin(s *api.Session, profile api.Profile) error {
	account, err := requireManager(s, profile, true)
	if err != nil {
		return err
	}
	if account == api.DemoHousehold {
		return api.Fail(403, "Use a native administrator account.")
	}
	return nil
}

func oidcLocalPassword(value string) bool { return strings.HasPrefix(value, "scrypt:") }

func oidcPasswordMatches(r *api.Request, password, encoded string) error {
	if oidcLocalPassword(encoded) {
		match, err := r.VerifySecret(password, encoded)
		if err != nil {
			return err
		}
		if match {
			return nil
		}
	}
	return api.Fail(403, messagePasswordIncorrect)
}

func oidcReadOwner(r *api.Request) (api.Profile, householdRow, error) {
	var profile api.Profile
	var household householdRow
	err := r.ReadSession(func(s *api.Session) (err error) {
		profile, err = oidcCurrent(r, s)
		if err != nil {
			return err
		}
		household, err = oidcOwner(s, profile)
		return err
	})
	return profile, household, err
}

func oidcCheckOwner(s *api.Session, device string, prior api.Profile) (householdRow, error) {
	live, err := attachedHousehold(s, device, prior.AccountID)
	if err != nil {
		return householdRow{}, err
	}
	current, err := s.ActiveProfile(device)
	if err != nil {
		return householdRow{}, err
	}
	if current.ID != prior.ID || current.AccountID != prior.AccountID {
		return householdRow{}, api.Fail(409, api.MessageProfileSwitched)
	}
	_, err = requireManager(s, current, false)
	return live, err
}

func oidcBrowser(r *api.Request) string {
	browser, _ := r.Cookie(oidcBrowserCookie)
	if !identityLinkTokenShape.MatchString(browser) {
		return ""
	}
	return browser
}

func (h *oidcRoutes) browserCookie(value, age string) string {
	cookie := oidcBrowserCookie + "=" + value + "; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=" + age
	if h.config.Secure {
		cookie += "; Secure"
	}
	return cookie
}

type oidcAttempt struct {
	identityprovider.Attempt
	purpose, browserHash, issuer, client, redirect   string
	device, account, profile, credential, invitation string
	created, expiry                                  int64
}

var oidcPurpose = api.Field{Name: "purpose", Check: api.OneOf("sign-in", "invitation", "link", "password")}

func oidcStartInput(r *api.Request) (fields, error) {
	input, err := shaped(r, false, []api.Field{oidcPurpose})
	if err != nil {
		return input, err
	}
	spec := []api.Field{oidcPurpose}
	switch input.text("purpose") {
	case "invitation":
		spec = append(spec, api.Field{Name: "invitation", Check: oidcToken})
	case "link":
		spec = append(spec, oidcPasswordFields...)
	}
	return shaped(r, true, spec)
}

func (h *oidcRoutes) start(r *api.Request) (api.Response, error) {
	if claimed, _ := r.Header("Origin"); claimed != "" && claimed != h.config.Origin {
		return api.Response{Status: 409, Body: struct {
			Error  string `json:"error"`
			Code   string `json:"code"`
			Origin string `json:"origin"`
		}{"Start single sign-on from " + h.config.Origin + ".", "identity-provider-origin", h.config.Origin}}, nil
	}
	if err := oidcLimit(r, "start", 60); err != nil {
		return api.Response{}, err
	}
	input, err := oidcStartInput(r)
	if err != nil {
		return api.Response{}, err
	}
	purpose := input.text("purpose")
	var prior api.Profile
	var home householdRow
	if purpose == "link" || purpose == "password" {
		prior, home, err = oidcReadOwner(r)
		if err != nil {
			return api.Response{}, err
		}
		if purpose == "link" {
			if input.text("accountId") != prior.AccountID {
				return api.Response{}, api.Fail(403, "Link single sign-on to your own household.")
			}
			if err := manageFamily.hit(r, r.Device); err != nil {
				return api.Response{}, err
			}
			if err := oidcPasswordMatches(r, input.text("password"), home.password); err != nil {
				return api.Response{}, err
			}
		}
	}
	browser := oidcBrowser(r)
	if browser == "" {
		browser = randomHex(32)
	}
	attempt := identityprovider.NewAttempt(purpose != "sign-in", purpose == "password")
	stateHash := api.Digest(attempt.State)
	if err := h.saveAttempt(r, purpose, input.text("invitation"), prior, home, attempt, stateHash, api.Digest(browser)); err != nil {
		return api.Response{}, err
	}
	target, err := h.provider.AuthorizationURL(r.Context(), attempt)
	if err != nil {
		cleanupErr := r.WriteOpenCleanup(5*time.Second, func(s *api.Session) error {
			_, cleanupErr := s.Exec("DELETE FROM identity_provider_attempts WHERE state_hash=?", stateHash)
			return cleanupErr
		})
		if cleanupErr != nil {
			return api.Response{}, cleanupErr
		}
		return api.Response{}, api.Fail(502, h.config.Name+" is unavailable right now. You can still sign in with a password.")
	}
	return api.Response{Status: 200, Body: struct {
		URL string `json:"authorizationUrl"`
	}{target}, SetCookie: h.browserCookie(browser, "600")}, nil
}

func (h *oidcRoutes) saveAttempt(r *api.Request, purpose, invitation string, prior api.Profile, home householdRow, attempt identityprovider.Attempt, stateHash, browserHash string) error {
	full := false
	err := r.WriteSession(func(s *api.Session) error {
		now := s.Now()
		var account, device, profile, credential, invitationHash any
		switch purpose {
		case "invitation":
			invitationHash = api.Digest(invitation)
			err := s.QueryRow("SELECT account_id FROM identity_provider_invitations WHERE token_hash=? AND expires_at>?", invitationHash, now).Scan(&account)
			if errors.Is(err, sql.ErrNoRows) {
				return api.Fail(404, oidcInviteExpired)
			}
			if err != nil {
				return err
			}
		case "link", "password":
			live, err := oidcCheckOwner(s, r.Device, prior)
			if err != nil {
				return err
			}
			link, err := oidcAccountLink(s, h.config.Issuer, live.id)
			if err != nil {
				return err
			}
			if purpose == "link" {
				if live.password != home.password {
					return api.Fail(409, messageAccessChanged)
				}
				if link != nil {
					return api.Fail(409, oidcAlreadyLinked)
				}
				credential = api.Digest(live.password)
			} else {
				if link == nil {
					return api.Fail(409, oidcNotLinked)
				}
				if oidcLocalPassword(live.password) {
					return api.Fail(409, "Use Change password for this household.")
				}
				if strings.HasPrefix(live.password, oidcPendingMigration) {
					return api.Fail(409, "This household moved from Jellyfin. Ask an administrator to finish its sign-in.")
				}
			}
			account, device, profile = live.id, r.Device, prior.ID
		}
		for _, table := range []string{"identity_provider_attempts", "identity_provider_proofs"} {
			if _, err := s.Exec("DELETE FROM "+table+" WHERE expires_at<=?", now); err != nil {
				return err
			}
		}
		var pending int
		if err := s.QueryRow("SELECT count(*) FROM identity_provider_attempts").Scan(&pending); err != nil {
			return err
		}
		if pending >= 200 {
			full = true
			return nil
		}
		_, err := s.Exec(`INSERT INTO identity_provider_attempts
			(state_hash,purpose,browser_hash,verifier,nonce,issuer,client_id,redirect_uri,device_token,account_id,profile_id,credential_hash,invitation_hash,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			stateHash, purpose, browserHash, attempt.Verifier, attempt.Nonce, h.config.Issuer, h.config.ClientID, h.config.RedirectURI,
			device, account, profile, credential, invitationHash, now, now+oidcAttemptMS)
		return err
	})
	if err == nil && full {
		return api.Fail(429, "Too many single sign-on attempts are waiting. Try again in a few minutes.")
	}
	return err
}

func (h *oidcRoutes) callback(r *api.Request) (api.Response, error) {
	if err := oidcLimit(r, "callback", 120); err != nil {
		return api.Response{}, err
	}
	state, _ := r.SearchParam("state")
	if state == "" || len(jsstring.Units(state)) > 512 {
		return h.finish("", "expired", "", "", nil), nil
	}
	browser := oidcBrowser(r)
	var attempt oidcAttempt
	var outcome, clear bool
	err := r.WriteOpen(func(s *api.Session) error {
		err := s.QueryRow(`DELETE FROM identity_provider_attempts WHERE state_hash=? RETURNING
			purpose,browser_hash,verifier,nonce,issuer,client_id,redirect_uri,COALESCE(device_token,''),
			COALESCE(account_id,''),COALESCE(profile_id,''),COALESCE(credential_hash,''),COALESCE(invitation_hash,''),created_at,expires_at`,
			api.Digest(state)).Scan(&attempt.purpose, &attempt.browserHash, &attempt.Verifier, &attempt.Nonce, &attempt.issuer, &attempt.client, &attempt.redirect,
			&attempt.device, &attempt.account, &attempt.profile, &attempt.credential, &attempt.invitation, &attempt.created, &attempt.expiry)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		outcome = attempt.expiry > s.Now()
		if outcome && browser != "" && api.Digest(browser) == attempt.browserHash {
			hasOther, err := present(s.QueryRow("SELECT 1 FROM identity_provider_attempts WHERE browser_hash=?", attempt.browserHash))
			clear = !hasOther
			return err
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	if !outcome {
		return h.finish("", "expired", "", "", nil), nil
	}
	if browser == "" || api.Digest(browser) != attempt.browserHash {
		return h.finish(attempt.purpose, "browser", "", "", nil), nil
	}
	var cookies []string
	if clear {
		cookies = append(cookies, h.browserCookie("", "0"))
	}
	if attempt.issuer != h.config.Issuer || attempt.client != h.config.ClientID || attempt.redirect != h.config.RedirectURI {
		return h.finish(attempt.purpose, "expired", "", "", cookies), nil
	}
	attempt.State, attempt.Fresh = state, attempt.purpose == "password"
	identity, err := h.provider.Complete(r.Context(), attempt.Attempt, r.SearchPairs(), func() time.Time { return time.UnixMilli(r.Now()) })
	if err != nil {
		var failure identityprovider.Failure
		if !errors.As(err, &failure) {
			return api.Response{}, api.Fail(500, api.MessageInternal)
		}
		return h.finish(attempt.purpose, string(failure), "", "", cookies), nil
	}
	result, err := h.complete(r, identity, attempt)
	var failure *api.Error
	if errors.As(err, &failure) && failure.Status != 503 {
		result.outcome = "failed"
		if failure.Status == 401 || failure.Status == 403 {
			result.outcome = "disabled"
		}
	} else if err != nil {
		return api.Response{}, err
	}
	return h.finish(attempt.purpose, result.outcome, result.landing, result.cookie, cookies), nil
}

func (h *oidcRoutes) finish(purpose, outcome, landing, sessionCookie string, cookies []string) api.Response {
	if outcome != "signed-in" {
		landing = "/signin"
		if purpose == "link" || purpose == "password" {
			landing = "/household"
		}
		landing += "?sso=" + outcome
	}
	if sessionCookie != "" {
		cookies = append(cookies, sessionCookie)
	}
	return api.Response{Status: 303, CacheControl: "no-store", Stream: func(w http.ResponseWriter, status int) {
		header := w.Header()
		header.Del("Content-Type")
		header.Del("X-Content-Type-Options")
		header.Set("Location", h.config.Origin+landing)
		header.Set("Referrer-Policy", "no-referrer")
		header.Set("Transfer-Encoding", "chunked")
		for _, cookie := range cookies {
			header.Add("Set-Cookie", cookie)
		}
		w.WriteHeader(status)
	}}
}
