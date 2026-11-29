package routes

import (
	"database/sql"
	"errors"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/identityprovider"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/store"
)

type oidcLink struct {
	Account, Subject, Method string
	CreatedAt                int64
	LastSignIn               *int64
}

func oidcSubjectLink(q identityRowQuery, issuer, subject string) (*oidcLink, error) {
	return readOIDCLink(q.QueryRow(`SELECT account_id,subject,method,created_at,last_sign_in_at
		FROM identity_provider_links WHERE issuer=? AND subject=?`, issuer, subject))
}

func oidcAccountLink(q identityRowQuery, issuer, account string) (*oidcLink, error) {
	return readOIDCLink(q.QueryRow(`SELECT account_id,subject,method,created_at,last_sign_in_at
		FROM identity_provider_links WHERE issuer=? AND account_id=?`, issuer, account))
}

func readOIDCLink(row store.Row) (*oidcLink, error) {
	var link oidcLink
	err := row.Scan(&link.Account, &link.Subject, &link.Method, &link.CreatedAt, &link.LastSignIn)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &link, err
}

type oidcAccount struct {
	ID, Name, Password string
	Disabled           bool
}

func oidcAccountOf(q identityRowQuery, account string) (*oidcAccount, error) {
	var row oidcAccount
	var disabled store.Value
	err := q.QueryRow("SELECT id,name,password,disabled FROM accounts WHERE id=?", account).Scan(&row.ID, &row.Name, &row.Password, &disabled)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	row.Disabled = disabled.Truthy()
	return &row, err
}

type oidcProviderDetail struct {
	Provider string `json:"provider"`
}

func (h *oidcRoutes) detail() oidcProviderDetail { return oidcProviderDetail{h.config.Name} }

type oidcResult struct {
	outcome, landing, cookie string
}

func (h *oidcRoutes) complete(r *api.Request, identity identityprovider.Identity, attempt oidcAttempt) (oidcResult, error) {
	if attempt.purpose == "password" &&
		(identity.AuthTime == nil || *identity.AuthTime < float64(attempt.created/1000)-30) {
		return oidcResult{outcome: "mismatch"}, nil
	}
	var result oidcResult
	err := r.WriteSession(func(s *api.Session) (err error) {
		switch attempt.purpose {
		case "sign-in":
			result, err = h.completeSignIn(r, s, identity)
		case "invitation":
			result, err = h.completeInvitation(r, s, identity, attempt)
		case "link", "password":
			result.outcome, err = h.completeOwner(s, r.Device, identity, attempt)
		default:
			result.outcome = "failed"
		}
		return err
	})
	return result, err
}

func (h *oidcRoutes) issueSignIn(r *api.Request, s *api.Session, identity identityprovider.Identity, accountID string) (oidcResult, error) {
	live, err := oidcAccountOf(s, accountID)
	if err != nil {
		return oidcResult{}, err
	}
	link, err := oidcSubjectLink(s, identity.Issuer, identity.Subject)
	if err != nil {
		return oidcResult{}, err
	}
	if live == nil || link == nil || link.Account != accountID {
		return oidcResult{outcome: "not-linked"}, nil
	}
	if live.Disabled || accountID == api.DemoHousehold {
		return oidcResult{outcome: "disabled"}, oidcRefuse(s, accountID)
	}
	now := s.Now()
	raw := randomHex(32)
	device := api.Digest(raw)
	if err := rotateDevice(s, s.Device, device); err != nil {
		return oidcResult{}, err
	}
	if err := attachAccount(s, s, device, accountID); err != nil {
		return oidcResult{}, err
	}
	if _, err := s.Exec("UPDATE account_sessions SET expires_at=MIN(expires_at,?) WHERE device_token=? AND account_id=?", now+h.config.SessionMS, device, accountID); err != nil {
		return oidcResult{}, err
	}
	if _, err := s.Exec("UPDATE identity_provider_links SET last_sign_in_at=? WHERE issuer=? AND subject=?", now, identity.Issuer, identity.Subject); err != nil {
		return oidcResult{}, err
	}
	if err := identityEvent(s, accountID, nil, "identity-provider-signed-in", nil, h.detail()); err != nil {
		return oidcResult{}, err
	}
	selected, err := activeProfileOf(s, device)
	if err != nil {
		return oidcResult{}, err
	}
	landing := "/profiles"
	if selected != nil && selected != "" {
		landing = "/"
	}
	return oidcResult{outcome: "signed-in", landing: landing, cookie: r.SessionCookie(raw)}, nil
}

func oidcRefuse(s executor, account string) error {
	return identityEvent(s, account, nil, "identity-provider-sign-in-refused", nil, struct {
		Reason string `json:"reason"`
	}{"disabled"})
}

func oidcCreationMarker(identity identityprovider.Identity) string {
	return "identity-provider:" + api.Digest(identity.Issuer+"\x00"+identity.Subject)
}

func (h *oidcRoutes) completeSignIn(r *api.Request, s *api.Session, identity identityprovider.Identity) (oidcResult, error) {
	link, err := oidcSubjectLink(s, identity.Issuer, identity.Subject)
	if err != nil {
		return oidcResult{}, err
	}
	if link != nil {
		return h.issueSignIn(r, s, identity, link.Account)
	}
	if h.config.CreateGroup == "" || !slices.Contains(identity.Groups, h.config.CreateGroup) {
		return oidcResult{outcome: "not-linked"}, nil
	}
	marker := oidcCreationMarker(identity)
	previous, err := present(s.QueryRow("SELECT 1 FROM accounts WHERE external_id=?", marker))
	if err != nil {
		return oidcResult{}, err
	}
	if previous {
		return oidcResult{outcome: "not-linked"}, nil
	}
	account, err := h.createOIDCAccount(s, identity, marker)
	if err != nil {
		return oidcResult{}, err
	}
	return h.issueSignIn(r, s, identity, account)
}

var oidcUsernameShape = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,59}$`)

func oidcUsername(q identityRowQuery, preferred string) (string, error) {
	candidate := jsunicode.ToLower(jsstring.Trim(jsunicode.NFKC(preferred)))
	if !oidcUsernameShape.MatchString(candidate) {
		candidate = "sso-" + randomHex(5)
	}
	for {
		taken, err := present(q.QueryRow("SELECT 1 FROM accounts WHERE username=?", candidate))
		if err != nil || !taken {
			return candidate, err
		}
		candidate = "sso-" + randomHex(5)
	}
}

func oidcSlice(s string, maximum int) string {
	units := jsstring.Units(s)
	if len(units) <= maximum {
		return s
	}
	return jsstring.FromUnits(units[:maximum])
}

func (h *oidcRoutes) createOIDCAccount(s *api.Session, identity identityprovider.Identity, marker string) (string, error) {
	name := jsstring.Trim(identity.Name)
	if name == "" {
		name = jsstring.Trim(identity.PreferredUsername)
	}
	if name == "" {
		name = "New household"
	}
	account, profile := randomHex(16), randomHex(16)
	username, err := oidcUsername(s, identity.PreferredUsername)
	if err != nil {
		return "", err
	}
	if _, err := s.Exec(`INSERT INTO accounts
		(id,username,name,password,is_admin,can_request,can_record,external_id)
		VALUES (?,?,?,?,0,0,0,?)`, account, username, oidcSlice(name, 60), oidcNoPassword+randomHex(16), marker); err != nil {
		return "", err
	}
	if _, err := s.Exec("INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,'amber',1)", profile, account, oidcSlice(name, 40)); err != nil {
		return "", err
	}
	if err := oidcInsertLink(s, identity, account, "created", nil); err != nil {
		return "", err
	}
	return account, identityEvent(s, account, nil, "identity-provider-account-created", account, struct {
		oidcProviderDetail
		Name string `json:"name"`
	}{h.detail(), name})
}

func oidcInsertLink(s *api.Session, identity identityprovider.Identity, account, method string, creator any) error {
	_, err := s.Exec(`INSERT INTO identity_provider_links
		(issuer,subject,account_id,method,created_by,created_at) VALUES (?,?,?,?,?,?)`,
		identity.Issuer, identity.Subject, account, method, creator, s.Now())
	return err
}

func (h *oidcRoutes) completeInvitation(r *api.Request, s *api.Session, identity identityprovider.Identity, attempt oidcAttempt) (oidcResult, error) {
	var account, creator string
	err := s.QueryRow(`SELECT account_id,created_by FROM identity_provider_invitations
		WHERE token_hash=? AND expires_at>?`, attempt.invitation, s.Now()).Scan(&account, &creator)
	if errors.Is(err, sql.ErrNoRows) || err == nil && account != attempt.account {
		return oidcResult{outcome: "expired"}, nil
	}
	if err != nil {
		return oidcResult{}, err
	}
	target, err := oidcAccountOf(s, account)
	if err != nil {
		return oidcResult{}, err
	}
	if target == nil {
		return oidcResult{outcome: "disabled"}, nil
	}
	if target.Disabled {
		return oidcResult{outcome: "disabled"}, oidcRefuse(s, account)
	}
	link, err := oidcSubjectLink(s, identity.Issuer, identity.Subject)
	if err != nil {
		return oidcResult{}, err
	}
	if link != nil && link.Account != account {
		return oidcResult{outcome: "conflict"}, nil
	}
	if link == nil {
		other, err := oidcAccountLink(s, identity.Issuer, account)
		if err != nil {
			return oidcResult{}, err
		}
		if other != nil {
			return oidcResult{outcome: "conflict"}, nil
		}
		if err := oidcInsertLink(s, identity, account, "invitation", creator); err != nil {
			return oidcResult{}, err
		}
	}
	if _, err := s.Exec("DELETE FROM identity_provider_invitations WHERE token_hash=?", attempt.invitation); err != nil {
		return oidcResult{}, err
	}
	if err := identityEvent(s, account, nil, "identity-provider-invitation-claimed", account, h.detail()); err != nil {
		return oidcResult{}, err
	}
	return h.issueSignIn(r, s, identity, account)
}

func (h *oidcRoutes) completeOwner(s *api.Session, admitted string, identity identityprovider.Identity, attempt oidcAttempt) (string, error) {
	if admitted == "" || s.Device != admitted || admitted != attempt.device {
		return "expired", nil
	}
	prior := api.Profile{ID: attempt.profile, AccountID: attempt.account}
	live, err := oidcCheckOwner(s, admitted, prior)
	var refusal *api.Error
	if errors.As(err, &refusal) {
		return "expired", nil
	}
	if err != nil {
		return "", err
	}
	if attempt.purpose == "password" {
		return oidcCreateProof(s, identity, live, attempt)
	}
	if api.Digest(live.password) != attempt.credential {
		return "expired", nil
	}
	existing, err := oidcSubjectLink(s, identity.Issuer, identity.Subject)
	if err != nil {
		return "", err
	}
	if existing != nil {
		if existing.Account == live.id {
			return "linked", nil
		}
		return "conflict", nil
	}
	link, err := oidcAccountLink(s, identity.Issuer, live.id)
	if err != nil {
		return "", err
	}
	if link != nil {
		return "conflict", nil
	}
	if err := oidcInsertLink(s, identity, live.id, "owner", attempt.profile); err != nil {
		return "", err
	}
	return "linked", identityEvent(s, live.id, attempt.profile, "identity-provider-linked", live.id, h.detail())
}

func oidcCreateProof(s *api.Session, identity identityprovider.Identity, live householdRow, attempt oidcAttempt) (string, error) {
	if oidcLocalPassword(live.password) {
		return "expired", nil
	}
	link, err := oidcAccountLink(s, identity.Issuer, live.id)
	if err != nil {
		return "", err
	}
	if link == nil || link.Subject != identity.Subject {
		return "mismatch", nil
	}
	now := s.Now()
	_, err = s.Exec(`INSERT INTO identity_provider_proofs
		(device_token,account_id,profile_id,issuer,subject,verified_at,expires_at) VALUES (?,?,?,?,?,?,?)
		ON CONFLICT(device_token,account_id) DO UPDATE SET profile_id=excluded.profile_id,issuer=excluded.issuer,
		subject=excluded.subject,verified_at=excluded.verified_at,expires_at=excluded.expires_at`,
		s.Device, live.id, attempt.profile, identity.Issuer, identity.Subject, now, now+oidcProofMS)
	if err != nil {
		return "", err
	}
	return "password", identityEvent(s, live.id, attempt.profile, "identity-provider-reauthenticated", live.id, emptyDetail{})
}
