package routes

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"lantern/internal/api"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const (
	accountSetupGroup = "account-setup"
	setupPrefix       = "manage/account-setup/"
	setupLifetime     = 24 * 3600000
	setupExpired      = "This setup link has expired or was already used. Ask your Lantern administrator for a new one."
	setupIneligible   = "This household is not waiting for its first sign-in, so it cannot get a setup link."
	setupNoInvitation = "No setup link is waiting for this household."
	setupAdminOnly    = "Metadata sources are managed by an unrestricted native server administrator."
)

var (
	setupPath              = regexp.MustCompile(`^([a-f0-9]{32})/invitation(/cancel)?$`)
	identityLinkTokenShape = regexp.MustCompile(`^[a-f0-9]{64}$`)
	setupIdentifier        = regexp.MustCompile(`^[\x21-\x7e]{1,200}$`)
	setupBody              = []api.Field{
		{Name: "token", Check: api.Text(api.Matches(identityLinkTokenShape))},
		{Name: "password", Check: newSecret},
	}
	setupProofBody = []api.Field{{Name: "password", Check: secret}}
)

type identityRowQuery interface {
	QueryRow(string, ...any) store.Row
}

func accountSetupRoutes() []api.Route {
	return []api.Route{
		{
			Group: accountSetupGroup, NotReady: "account setup awaits independent review",
			MatchPath: func(r *http.Request) bool {
				if r.Method != http.MethodOptions {
					return false
				}
				pathname := nodepath.Pathname(r)
				path, ok := nodepath.APIPath(pathname)
				return ok && nodepath.Decodable(pathname) && (path == "auth/setup" || strings.HasPrefix(path, setupPrefix))
			},
			ClaimOpen: func(r *api.Request) (http.Handler, bool) {
				return api.ReservedRouteProtocol(r.HTTP.Method, true), true
			},
		},
		{
			Group: accountSetupGroup, Method: "*", Path: "auth/setup", Access: api.SessionAccess,
			Tables: identityTables, Inspect: inspectAccountSetup, Handle: completeAccountSetup,
		},
		{
			Group: accountSetupGroup, Method: "*", Path: setupPrefix + "...target",
			Tables: identityTables, Inspect: inspectSetupManagement, Handle: manageAccountSetup,
		},
	}
}

func inspectAccountSetup(r *api.Request) (bool, error) {
	if r.LanternDeviceHeader() {
		return false, api.Fail(403, messageTVSignIn)
	}
	if r.HTTP.Method != http.MethodPost {
		return false, api.Fail(405, "Use POST.")
	}
	if err := setupGlobalFamily.hit(r, ""); err != nil {
		return false, err
	}
	input, err := shaped(r, true, setupBody)
	if err != nil {
		return false, err
	}
	hash := api.Digest(input.text("token"))
	if err := setupTokenFamily.hit(r, hash); err != nil {
		return false, err
	}
	err = r.ReadOpen(func(s *api.Session) error {
		household, err := liveSetupInvitation(s, "token_hash", hash, s.Now())
		if err == nil && household == nil {
			return api.Fail(404, setupExpired)
		}
		return err
	})
	if errors.Is(err, api.ErrUnproven) {
		return true, nil
	}
	return false, err
}

func inspectSetupManagement(r *api.Request) (bool, error) {
	if err := setupManagementFamily.hit(r, r.Device); err != nil {
		return false, err
	}
	match := setupPath.FindStringSubmatch(r.Param("target"))
	if match == nil {
		return false, api.Fail(404, "Unknown endpoint.")
	}
	if r.HTTP.Method != http.MethodPost {
		return false, api.Fail(405, "Use POST.")
	}
	if _, err := shaped(r, true, setupProofBody); err != nil {
		return false, err
	}
	var missing bool
	err := r.ReadOpen(func(s *api.Session) error {
		exists, err := identityTablePresent(s, "account_setup_invitations")
		if err != nil || !exists {
			missing = !exists
			return err
		}
		if match[2] != "" {
			_, err := liveSetupInvitation(s, "account_id", match[1], s.Now())
			return err
		}
		_, err = waitingSetupHousehold(s, match[1])
		return err
	})
	if r.Standalone() {
		if missing {
			return false, api.Fail(503, "Account setup is unavailable until the server's setup schema is initialized.")
		}
		return false, err
	}
	return missing || err != nil, nil
}

type setupHousehold struct {
	id, username, sentinel, server, sourceUser string
}

const setupWaitingSelect = `SELECT a.username,v.sentinel,v.%s,v.source_user_id,p.id
	FROM %s v JOIN accounts a ON a.id=v.account_id
	JOIN profiles p ON p.id=v.profile_id AND p.account_id=a.id
	WHERE a.id=? AND a.id<>'demo-household' AND a.disabled=0 AND a.password=v.sentinel AND %s`

var (
	setupJellyfinQuery = fmt.Sprintf(setupWaitingSelect, "server_id", "jellyfin_migration_activations", "v.state IN ('pending','needs-password')")
	setupSeerrQuery    = fmt.Sprintf(setupWaitingSelect, "instance_id", "seerr_migration_activations", "p.disabled=0")
)

func waitingSetupHousehold(q identityRowQuery, account string) (*setupHousehold, error) {
	for _, migration := range []struct {
		schema, source, query string
	}{
		{"jellyfin_migrations", "jellyfin", setupJellyfinQuery},
		{"seerr_migration_activations", "seerr", setupSeerrQuery},
	} {
		exists, err := identityTablePresent(q, migration.schema)
		if err != nil {
			return nil, err
		}
		if !exists {
			continue
		}
		candidate, err := setupCandidate(q, migration.query, migration.source, account)
		if err != nil || candidate != nil {
			return candidate, err
		}
	}
	return nil, nil
}

func identityTablePresent(q identityRowQuery, name string) (bool, error) {
	return present(q.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name))
}

func setupCandidate(q identityRowQuery, query, source, account string) (*setupHousehold, error) {
	var username, sentinel, server, sourceUser, profile store.Value
	err := q.QueryRow(query, account).Scan(&username, &sentinel, &server, &sourceUser, &profile)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	name, nameOK := username.Text()
	credential, credentialOK := sentinel.Text()
	serverID, serverOK := server.Text()
	sourceID, sourceOK := sourceUser.Text()
	profileID, profileOK := profile.Text()
	if !nameOK || !credentialOK || !serverOK || !sourceOK || !profileOK {
		return nil, api.ErrUnproven
	}
	if source == "seerr" && !strings.HasPrefix(credential, "seerr-migration-pending:") {
		return nil, nil
	}
	exists, err := identityTablePresent(q, "external_identities")
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, api.ErrUnproven
	}
	if !setupIdentifier.MatchString(serverID) {
		return nil, api.Fail(400, "The external identity server is invalid.")
	}
	if !setupIdentifier.MatchString(sourceID) {
		return nil, api.Fail(400, "The external identity id is invalid.")
	}
	var bound store.Value
	err = q.QueryRow(
		"SELECT native_id FROM external_identities WHERE source=? AND server_id=? AND kind='user' AND external_id=?",
		source, serverID, sourceID,
	).Scan(&bound)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if bound.JS() != profileID {
		return nil, nil
	}
	if source == "seerr" {
		serverID = "seerr:" + serverID
	}
	return &setupHousehold{account, name, credential, serverID, sourceID}, nil
}

func liveSetupInvitation(q identityRowQuery, column, key string, now int64) (*setupHousehold, error) {
	exists, err := identityTablePresent(q, "account_setup_invitations")
	if err != nil || !exists {
		return nil, err
	}
	var account, server, sourceUser, credential, events, issuer, expiry store.Value
	err = q.QueryRow(`SELECT account_id,server_id,source_user_id,credential_hash,events_before,created_by,expires_at
		FROM account_setup_invitations WHERE `+column+`=?`, key).Scan(&account, &server, &sourceUser, &credential, &events, &issuer, &expiry)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	expiresAt, ok := expiry.JS().(float64)
	if !ok {
		return nil, api.ErrUnproven
	}
	if expiresAt <= float64(now) {
		return nil, nil
	}
	accountID, accountOK := account.Text()
	serverID, serverOK := server.Text()
	sourceID, sourceOK := sourceUser.Text()
	hash, hashOK := credential.Text()
	profile, profileOK := issuer.Text()
	eventsBefore, eventsOK := events.JS().(float64)
	if !accountOK || !serverOK || !sourceOK || !hashOK || !profileOK || !eventsOK {
		return nil, api.ErrUnproven
	}
	household, err := waitingSetupHousehold(q, accountID)
	if err != nil || household == nil {
		return nil, err
	}
	if household.server != serverID || household.sourceUser != sourceID || api.Digest(household.sentinel) != hash {
		return nil, nil
	}
	disabled, err := present(q.QueryRow(`SELECT 1 FROM identity_events WHERE account_id=? AND rowid>? AND kind='account-updated'
		AND json_extract(detail,'$.disabled')=1`, accountID, eventsBefore))
	if err != nil || disabled {
		return nil, err
	}
	admin, err := present(q.QueryRow(`SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.id=? AND p.disabled=0 AND p.is_manager=1 AND p.age_limit IS NULL
		AND a.disabled=0 AND a.is_admin=1 AND a.age_limit IS NULL AND a.id<>'demo-household'`, profile))
	if err != nil || !admin {
		return nil, err
	}
	return household, nil
}

func setupAdministrator(s *api.Scope) (string, error) {
	if s.Profile.AccountID == api.DemoHousehold || s.Profile.AgeLimit != nil {
		return "", api.Fail(403, setupAdminOnly)
	}
	account, err := s.RequireManager()
	var failure *api.Error
	if errors.As(err, &failure) && failure.Status == 403 {
		return "", api.Fail(403, setupAdminOnly)
	}
	if err != nil {
		return "", err
	}
	if !account.IsAdmin.Truthy() {
		return "", api.Fail(403, setupAdminOnly)
	}
	if err := s.RequireAttached(account.Key()); err != nil {
		return "", err
	}
	var password store.Value
	err = s.QueryRow("SELECT password FROM accounts WHERE id=?", account.Key()).Scan(&password)
	encoded, _ := password.Text()
	return encoded, err
}

type accountSetupExpiry struct {
	ExpiresAt int64 `json:"expiresAt"`
}

type accountSetupIssued struct {
	AccountID string `json:"accountId"`
	Token     string `json:"token"`
	accountSetupExpiry
}

type accountSetupCancelled struct {
	AccountID string `json:"accountId"`
}

type accountSetupCompleted struct {
	Username string `json:"username"`
}

func manageAccountSetup(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, setupProofBody)
	if err != nil {
		return api.Response{}, err
	}
	var prior string
	if err := r.Read(func(s *api.Scope) (err error) {
		prior, err = setupAdministrator(s)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	matched, err := r.VerifySecret(input.text("password"), prior)
	if err != nil {
		return api.Response{}, err
	}
	if !matched {
		return api.Response{}, api.Fail(403, messagePasswordIncorrect)
	}
	match := setupPath.FindStringSubmatch(r.Param("target"))
	account, cancel := match[1], match[2] != ""
	var token string
	if !cancel {
		token = randomHex(32)
	}
	at := r.Now()
	expiry := accountSetupExpiry{ExpiresAt: at + setupLifetime}
	err = r.Write(func(w *api.Writing) error {
		live, err := setupAdministrator(&w.Scope)
		if err != nil {
			return err
		}
		if live != prior {
			return api.Fail(409, messageAccessChanged)
		}
		if cancel {
			return cancelSetupInvitation(w, account)
		}
		return issueSetupInvitation(w, account, api.Digest(token), at, expiry)
	})
	if err != nil {
		return api.Response{}, err
	}
	if cancel {
		return api.Response{Status: 200, Body: accountSetupCancelled{account}, CacheControl: "private, no-store"}, nil
	}
	return api.Response{Status: 201, Body: accountSetupIssued{account, token, expiry}, CacheControl: "private, no-store"}, nil
}

func cancelSetupInvitation(w *api.Writing, account string) error {
	live, err := liveSetupInvitation(w, "account_id", account, w.Now())
	if err != nil {
		return err
	}
	if live == nil {
		return api.Fail(404, setupNoInvitation)
	}
	if _, err := w.Exec("DELETE FROM account_setup_invitations WHERE account_id=?", account); err != nil {
		return err
	}
	return identityEvent(w, account, w.Profile.ID, "account-setup-invitation-cancelled", account, emptyDetail{})
}

func issueSetupInvitation(w *api.Writing, account, tokenHash string, createdAt int64, expiry accountSetupExpiry) error {
	household, err := waitingSetupHousehold(w, account)
	if err != nil {
		return err
	}
	if household == nil {
		return api.Fail(409, setupIneligible)
	}
	var event int64
	if err := w.QueryRow("SELECT COALESCE(MAX(rowid),0) FROM identity_events").Scan(&event); err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO account_setup_invitations
		(account_id,token_hash,server_id,source_user_id,credential_hash,events_before,created_by,created_at,expires_at)
		VALUES (?,?,?,?,?,?,?,?,?)
		ON CONFLICT(account_id) DO UPDATE SET token_hash=excluded.token_hash,server_id=excluded.server_id,
		source_user_id=excluded.source_user_id,credential_hash=excluded.credential_hash,
		events_before=excluded.events_before,created_by=excluded.created_by,
		created_at=excluded.created_at,expires_at=excluded.expires_at`,
		account, tokenHash, household.server, household.sourceUser, api.Digest(household.sentinel), event, w.Profile.ID, createdAt, expiry.ExpiresAt)
	if err != nil {
		return err
	}
	return identityEvent(w, account, w.Profile.ID, "account-setup-invitation-created", account, expiry)
}

func completeAccountSetup(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, setupBody)
	if err != nil {
		return api.Response{}, err
	}
	hash := api.Digest(input.text("token"))
	encoded, err := r.HashSecret(input.text("password"))
	if err != nil {
		return api.Response{}, err
	}
	var username string
	err = r.WriteOpen(func(s *api.Session) error {
		live, err := liveSetupInvitation(s, "token_hash", hash, s.Now())
		if err != nil {
			return err
		}
		if live == nil {
			return api.Fail(404, setupExpired)
		}
		result, err := s.Exec("UPDATE accounts SET password=? WHERE id=? AND password=?", encoded, live.id, live.sentinel)
		if err != nil {
			return err
		}
		if changed, err := result.RowsAffected(); err != nil {
			return err
		} else if changed != 1 {
			return api.Fail(404, setupExpired)
		}
		if _, err := s.Exec("DELETE FROM account_setup_invitations WHERE account_id=?", live.id); err != nil {
			return err
		}
		if err := revokeHousehold(s, live.id, nil); err != nil {
			return err
		}
		username = live.username
		return identityEvent(s, live.id, nil, "account-setup-completed", live.id, emptyDetail{})
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: 200, Body: accountSetupCompleted{username}, CacheControl: "private, no-store"}, nil
}
