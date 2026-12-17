package routes

import (
	"database/sql"
	"errors"
	"strings"

	"lantern/internal/api"
	"lantern/internal/store"
)

type oidcHouseholdView struct {
	Provider struct {
		Name string `json:"name"`
	} `json:"provider"`
	Account *oidcHouseholdAccount `json:"account"`
}

type oidcHouseholdAccount struct {
	ID                string `json:"id"`
	Name              string `json:"name"`
	Linked            bool   `json:"linked"`
	LinkedAt          *int64 `json:"linkedAt"`
	LastSignInAt      *int64 `json:"lastSignInAt"`
	HasLocalPassword  bool   `json:"hasLocalPassword"`
	MovedFromJellyfin bool   `json:"movedFromJellyfin"`
	ProofExpiresAt    *int64 `json:"proofExpiresAt"`
}

type oidcProof struct {
	Profile string
	Expiry  int64
}

func oidcProofOf(s *api.Session, device, account string) (*oidcProof, error) {
	var proof oidcProof
	err := s.QueryRow(`SELECT profile_id,expires_at FROM identity_provider_proofs
		WHERE device_token=? AND account_id=? AND expires_at>?`, device, account, s.Now()).Scan(&proof.Profile, &proof.Expiry)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return &proof, err
}

func (h *oidcRoutes) readHousehold(r *api.Request) (api.Response, error) {
	var result oidcHouseholdView
	result.Provider.Name = h.config.Name
	err := r.ReadSession(func(s *api.Session) error {
		profile, err := oidcCurrent(r, s)
		if err != nil || !profile.IsManager || profile.AccountID == api.DemoHousehold {
			return err
		}
		home, err := oidcOwner(s, profile)
		if err != nil {
			return err
		}
		account, err := oidcAccountOf(s, home.id)
		if err != nil {
			return err
		}
		link, err := oidcAccountLink(s, h.config.Issuer, home.id)
		if err != nil {
			return err
		}
		proof, err := oidcProofOf(s, s.Device, home.id)
		if err != nil {
			return err
		}
		view := &oidcHouseholdAccount{
			ID: home.id, Name: account.Name, Linked: link != nil,
			HasLocalPassword:  oidcLocalPassword(home.password),
			MovedFromJellyfin: strings.HasPrefix(home.password, oidcPendingMigration),
		}
		if link != nil {
			view.LinkedAt, view.LastSignInAt = &link.CreatedAt, link.LastSignIn
		}
		if proof != nil && proof.Profile == profile.ID {
			view.ProofExpiresAt = &proof.Expiry
		}
		result.Account = view
		return nil
	})
	return api.JSON(result), err
}

var oidcNewPasswordFields = []api.Field{{Name: "password", Check: newSecret}}

func (h *oidcRoutes) setPassword(r *api.Request) (api.Response, error) {
	profile, home, err := oidcReadOwner(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, oidcNewPasswordFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.ReadSession(func(s *api.Session) error {
		proof, err := oidcProofOf(s, r.Device, home.id)
		if err == nil && proof == nil {
			return api.Fail(403, oidcConfirm)
		}
		return err
	}); err != nil {
		return api.Response{}, err
	}
	encoded, err := r.HashSecret(input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	raw := randomHex(32)
	device := api.Digest(raw)
	response, err := h.answerBootstrap(r, 200, device, func(s *api.Session) error {
		var confirmed string
		proofErr := s.QueryRow(`DELETE FROM identity_provider_proofs WHERE device_token=? AND account_id=? AND expires_at>?
			RETURNING profile_id`, r.Device, home.id, s.Now()).Scan(&confirmed)
		live, err := attachedHousehold(s, r.Device, home.id)
		if err != nil {
			return err
		}
		if errors.Is(proofErr, sql.ErrNoRows) || proofErr == nil && confirmed != profile.ID {
			return api.Fail(403, oidcConfirm)
		}
		if proofErr != nil {
			return proofErr
		}
		if _, err := oidcCheckOwner(s, r.Device, profile); err != nil {
			return err
		}
		if oidcLocalPassword(live.password) || live.password != home.password {
			return api.Fail(409, messageTryAgain)
		}
		if _, err := s.Exec("UPDATE accounts SET password=? WHERE id=?", encoded, home.id); err != nil {
			return err
		}
		if err := rotateDevice(s, s.Device, device); err != nil {
			return err
		}
		if _, err := s.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", profile.ID, device); err != nil {
			return err
		}
		s.SelectionChanged(api.SelectionChange{Device: device})
		return identityEvent(s, home.id, profile.ID, "identity-provider-password-set", home.id, emptyDetail{})
	})
	if err == nil {
		response.SetCookie = r.SessionCookie(raw)
	}
	return response, err
}

func (h *oidcRoutes) unlinkOwn(r *api.Request) (api.Response, error) {
	profile, home, err := oidcReadOwner(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := manageFamily.hit(r, r.Device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, oidcPasswordFields)
	if err != nil {
		return api.Response{}, err
	}
	if input.text("accountId") != home.id {
		return api.Response{}, api.Fail(403, "Manage your own household here.")
	}
	if err := oidcPasswordMatches(r, input.text("password"), home.password); err != nil {
		return api.Response{}, err
	}
	return h.answerBootstrap(r, 200, r.Device, func(s *api.Session) error {
		live, err := attachedHousehold(s, r.Device, home.id)
		if err != nil {
			return err
		}
		if live.password != home.password {
			return api.Fail(409, messageAccessChanged)
		}
		if _, err := oidcCheckOwner(s, r.Device, profile); err != nil {
			return err
		}
		return h.unlink(s, live.id, profile.ID, r.Device)
	})
}

type oidcManagedView struct {
	Accounts []oidcManagedAccount `json:"accounts"`
}

type oidcManagedAccount struct {
	ID                  string  `json:"id"`
	Name                string  `json:"name"`
	Username            string  `json:"username"`
	Disabled            bool    `json:"disabled"`
	Linked              bool    `json:"linked"`
	LinkedAt            *int64  `json:"linkedAt"`
	LinkMethod          *string `json:"linkMethod"`
	LastSignInAt        *int64  `json:"lastSignInAt"`
	HasLocalPassword    bool    `json:"hasLocalPassword"`
	PendingMigration    bool    `json:"pendingMigration"`
	InvitationExpiresAt *int64  `json:"invitationExpiresAt"`
}

func (h *oidcRoutes) readManaged(r *api.Request) (api.Response, error) {
	var body oidcManagedView
	err := r.ReadSession(func(s *api.Session) (err error) {
		profile, err := oidcCurrent(r, s)
		if err != nil {
			return err
		}
		if err := oidcAdmin(s, profile); err != nil {
			return err
		}
		body, err = h.managed(s)
		return err
	})
	return api.JSON(body), err
}

func (h *oidcRoutes) managed(s *api.Session) (oidcManagedView, error) {
	out := oidcManagedView{Accounts: []oidcManagedAccount{}}
	migrations, err := identityTablePresent(s, "jellyfin_migration_activations")
	if err != nil {
		return out, err
	}
	pending := "0"
	if migrations {
		pending = `EXISTS(SELECT 1 FROM jellyfin_migration_activations v WHERE v.account_id=a.id
			AND v.state IN ('pending','needs-password') AND a.password=v.sentinel)`
	}
	rows, err := s.Query(`SELECT a.id,a.name,a.username,a.password,a.disabled,l.created_at,l.method,l.last_sign_in_at,
		i.expires_at,`+pending+` FROM accounts a
		LEFT JOIN identity_provider_links l ON l.account_id=a.id AND l.issuer=?
		LEFT JOIN identity_provider_invitations i ON i.account_id=a.id AND i.expires_at>?
		WHERE a.id<>'demo-household' ORDER BY a.name,a.rowid`, h.config.Issuer, s.Now())
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var account oidcManagedAccount
		var password string
		var disabled store.Value
		if err := rows.Scan(&account.ID, &account.Name, &account.Username, &password, &disabled,
			&account.LinkedAt, &account.LinkMethod, &account.LastSignInAt, &account.InvitationExpiresAt, &account.PendingMigration); err != nil {
			return out, err
		}
		account.Disabled = disabled.Truthy()
		account.Linked = account.LinkedAt != nil
		account.HasLocalPassword = oidcLocalPassword(password)
		out.Accounts = append(out.Accounts, account)
	}
	return out, rows.Err()
}

func oidcAdminProof(r *api.Request, password string) (api.Profile, proof, error) {
	var profile api.Profile
	var home householdRow
	err := r.ReadSession(func(s *api.Session) (err error) {
		profile, err = oidcCurrent(r, s)
		if err != nil {
			return err
		}
		if err := oidcAdmin(s, profile); err != nil {
			return err
		}
		home, err = attachedHousehold(s, r.Device, profile.AccountID)
		return err
	})
	if err != nil {
		return profile, nil, err
	}
	if err := oidcPasswordMatches(r, password, home.password); err != nil {
		return profile, nil, err
	}
	return profile, func(s *api.Session) (householdRow, error) {
		live, err := attachedHousehold(s, r.Device, home.id)
		if err != nil {
			return householdRow{}, err
		}
		if live.password != home.password {
			return householdRow{}, api.Fail(409, messageAccessChanged)
		}
		current, err := s.ActiveProfile(r.Device)
		if err != nil {
			return householdRow{}, err
		}
		if current.ID != profile.ID || current.AccountID != profile.AccountID {
			return householdRow{}, api.Fail(409, api.MessageProfileSwitched)
		}
		return live, oidcAdmin(s, current)
	}, nil
}

func (h *oidcRoutes) manage(r *api.Request, action string) (api.Response, error) {
	device := r.Device
	if device == "" {
		device = "null"
	}
	if err := manageFamily.hit(r, device); err != nil {
		return api.Response{}, err
	}
	input, err := shaped(r, true, oidcPasswordFields)
	if err != nil {
		return api.Response{}, err
	}
	profile, verify, err := oidcAdminProof(r, input.text("password"))
	if err != nil {
		return api.Response{}, err
	}

	account := input.text("accountId")
	var token string
	var expiresAt int64
	if action == "invite" {
		token = randomHex(32)
		expiresAt = r.Now() + oidcInvitationMS
	}
	err = r.WriteSession(func(s *api.Session) error {
		if _, err := verify(s); err != nil {
			return err
		}
		target, err := oidcAccountOf(s, account)
		if err != nil {
			return err
		}
		if target == nil || target.ID == api.DemoHousehold {
			return api.Fail(404, messageHouseholdGone)
		}
		switch action {
		case "invite":
			return h.invite(s, target, profile.ID, api.Digest(token), expiresAt)
		case "cancel":
			return oidcCancel(s, account, profile.ID)
		default:
			var except any
			if account == profile.AccountID {
				except = r.Device
			}
			return h.unlink(s, account, profile.ID, except)
		}
	})
	if err != nil {
		return api.Response{}, err
	}
	if action == "invite" {
		return api.Response{Status: 201, Body: struct {
			URL       string `json:"url"`
			ExpiresAt int64  `json:"expiresAt"`
		}{h.config.Origin + "/signin?sso-invitation=" + token, expiresAt}}, nil
	}
	var response oidcManagedView
	err = r.ReadOpen(func(s *api.Session) (err error) {
		response, err = h.managed(s)
		return err
	})
	return api.JSON(response), err
}

func (h *oidcRoutes) invite(s *api.Session, target *oidcAccount, actor, hash string, expiry int64) error {
	if target.Disabled {
		return api.Fail(409, "Enable this household before inviting it.")
	}
	link, err := oidcAccountLink(s, h.config.Issuer, target.ID)
	if err != nil {
		return err
	}
	if link != nil {
		return api.Fail(409, oidcAlreadyLinked)
	}
	_, err = s.Exec(`INSERT INTO identity_provider_invitations (token_hash,account_id,created_by,created_at,expires_at)
		VALUES (?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET token_hash=excluded.token_hash,created_by=excluded.created_by,
		created_at=excluded.created_at,expires_at=excluded.expires_at`, hash, target.ID, actor, s.Now(), expiry)
	if err != nil {
		return err
	}
	return identityEvent(s, target.ID, actor, "identity-provider-invitation-created", target.ID, h.detail())
}

func oidcCancel(s *api.Session, account, actor string) error {
	result, err := s.Exec("DELETE FROM identity_provider_invitations WHERE account_id=?", account)
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if changed == 0 {
		return api.Fail(404, "No invitation is waiting for this household.")
	}
	return identityEvent(s, account, actor, "identity-provider-invitation-cancelled", account, emptyDetail{})
}

func (h *oidcRoutes) unlink(s *api.Session, account, actor string, except any) error {
	result, err := s.Exec("DELETE FROM identity_provider_links WHERE issuer=? AND account_id=?", h.config.Issuer, account)
	if err != nil {
		return err
	}
	changed, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if changed == 0 {
		return api.Fail(404, oidcNotLinked)
	}
	if _, err := s.Exec("DELETE FROM identity_provider_proofs WHERE account_id=?", account); err != nil {
		return err
	}
	if err := revokeHousehold(s, account, except); err != nil {
		return err
	}
	return identityEvent(s, account, actor, "identity-provider-unlinked", account, h.detail())
}
