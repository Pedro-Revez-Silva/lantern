package routes

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const (
	messageIncorrect      = "The username or password is incorrect."
	messageUsernameTaken  = "That username already exists."
	messageSignupDisabled = "Household registration is disabled."
	pendingActivations    = "a Jellyfin migration activation is pending, or Node has not stored the Jellyfin-compatible server id yet"
	migrationWithheld     = "JELLYFIN_URL is set and first sign-in with a Jellyfin password is not ported"
)

var loginFields = []api.Field{
	{Name: "username", Check: api.Text(api.Trim, api.Length(1, 100))},
	{Name: "password", Check: api.Text(api.Length(1, 256))},
}

var registerFields = []api.Field{
	{Name: "username", Check: api.Text(api.Trim, api.Length(3, 100))},
	{Name: "password", Check: api.Text(api.Length(8, 256))},
	{Name: "name", Check: api.Text(api.Trim, api.Length(1, 60))},
}

type credentials struct {
	username string
	password string
	name     string
}

func readCredentials(r *api.Request, fields []api.Field) (credentials, error) {
	if r.LanternDeviceHeader() {
		return credentials{}, api.Fail(403, messageTVSignIn)
	}
	body, err := r.ReadJSON()
	if err != nil {
		return credentials{}, err
	}
	input, err := api.Shape(body, fields...)
	if err != nil {
		return credentials{}, err
	}
	text := func(name string) string {
		value, _ := input.Get(name)
		found, _ := value.(string)
		return found
	}
	return credentials{username: text("username"), password: text("password"), name: text("name")}, nil
}

func signInReady(env nodeenv.Options) func(context.Context, store.Querier) (bool, error) {
	bootstrap := bootstrapReady(env)
	return func(ctx context.Context, q store.Querier) (bool, error) {
		if bootstrap != nil {
			if ready, err := bootstrap(ctx, q); err != nil || !ready {
				return false, err
			}
		}
		pending, err := activationPending(ctx, q, "")
		return !pending, err
	}
}

func activationPending(ctx context.Context, q store.Querier, accountID string) (bool, error) {
	var found any
	err := q.QueryRow(ctx, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_activations'").Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if accountID == "" {
		err = q.QueryRow(ctx, "SELECT 1 FROM jellyfin_migration_activations WHERE state='pending' LIMIT 1").Scan(&found)
	} else {
		err = q.QueryRow(ctx, "SELECT 1 FROM jellyfin_migration_activations WHERE state='pending' AND account_id=?", accountID).Scan(&found)
	}
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

type sessionQuerier struct{ s *api.Session }

func (q sessionQuerier) QueryRow(ctx context.Context, query string, args ...any) store.Row {
	return q.s.QueryRow(query, args...)
}

func (q sessionQuerier) Query(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	return q.s.Query(query, args...)
}

func (h sessions) inspectLogin(r *api.Request) (bool, error) {
	input, err := readCredentials(r, loginFields)
	if err != nil {
		return false, err
	}
	return jsunicode.Deferred(input.username), nil
}

func (h sessions) inspectRegistration(r *api.Request) (bool, error) {
	if r.LanternDeviceHeader() {
		return false, api.Fail(403, messageTVSignIn)
	}
	if !h.env.AllowSignup {
		return false, api.Fail(403, messageSignupDisabled)
	}
	input, err := readCredentials(r, registerFields)
	if err != nil || !jsunicode.Deferred(input.username) {
		return false, err
	}
	if err := registrationFamily.hit(r, ""); err != nil {
		return false, err
	}
	return true, nil
}

type storedAccount struct {
	id       string
	password string
	disabled bool
}

func (h sessions) login(r *api.Request) (api.Response, error) {
	input, err := readCredentials(r, loginFields)
	if err != nil {
		return api.Response{}, err
	}
	key := jsunicode.UsernameKey(input.username)
	if err := loginFamily.hit(r, jsstring.WellFormed(key)); err != nil {
		return api.Response{}, err
	}
	var account storedAccount
	found, pending := false, false
	err = r.ReadSession(func(s *api.Session) error {
		var id, password, disabled store.Value
		err := s.QueryRow("SELECT id,password,disabled FROM accounts WHERE username=?", key).Scan(&id, &password, &disabled)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		found = true
		account.id, _ = id.Text()
		account.password, _ = password.Text()
		account.disabled = disabled.Truthy() || (account.id == api.DemoHousehold && !s.Demo())
		if account.disabled {
			return nil
		}
		pending, err = activationPending(r.Context(), sessionQuerier{s}, account.id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if pending {
		return api.Response{}, &api.Error{Status: http.StatusServiceUnavailable, Message: api.MessageBusy, RetryAfter: 1}
	}
	stored := account.password
	if !found || account.disabled {
		stored = ""
	}
	matched, err := r.VerifySecretInConstantTime(input.password, stored)
	if err != nil {
		return api.Response{}, err
	}
	if !found || account.disabled || !matched {
		return api.Response{}, api.Fail(401, messageIncorrect)
	}
	err = r.ReadSession(func(s *api.Session) error {
		var password, disabled store.Value
		err := s.QueryRow("SELECT password,disabled FROM accounts WHERE id=?", account.id).Scan(&password, &disabled)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(401, messageIncorrect)
		}
		if err != nil {
			return err
		}
		if live, _ := password.Text(); disabled.Truthy() || live != account.password {
			return api.Fail(401, messageIncorrect)
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.openSession(r, account.id, &account.password, nil)
}

func (h sessions) register(r *api.Request) (api.Response, error) {
	if r.LanternDeviceHeader() {
		return api.Response{}, api.Fail(403, messageTVSignIn)
	}
	if !h.env.AllowSignup {
		return api.Response{}, api.Fail(403, messageSignupDisabled)
	}
	input, err := readCredentials(r, registerFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := registrationFamily.hit(r, ""); err != nil {
		return api.Response{}, err
	}
	username := jsunicode.UsernameKey(input.username)
	taken := func(s *api.Session) error {
		var found any
		err := s.QueryRow("SELECT id FROM accounts WHERE username=?", username).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err == nil {
			return api.Fail(409, messageUsernameTaken)
		}
		return err
	}
	if err := r.ReadSession(taken); err != nil {
		return api.Response{}, err
	}
	encoded, err := r.HashSecret(input.password)
	if err != nil {
		return api.Response{}, err
	}
	accountID := randomHex(16)
	create := func(s *api.Session) error {
		if err := taken(s); err != nil {
			return err
		}
		var existing any
		err := s.QueryRow("SELECT id FROM accounts WHERE id<>'demo-household' AND external_id IS NULL LIMIT 1").Scan(&existing)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		first := errors.Is(err, sql.ErrNoRows)
		if _, err := s.Exec("INSERT INTO accounts (id,username,name,password,is_admin,external_id) VALUES (?,?,?,?,?,?)", accountID, username, input.name, encoded, flag(first), nil); err != nil {
			return err
		}
		_, err = s.Exec("INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,?,1)", randomHex(16), accountID, input.name, "amber")
		return err
	}
	return h.openSession(r, accountID, &encoded, create)
}

func (h sessions) openSession(r *api.Request, accountID string, credential *string, before func(*api.Session) error) (api.Response, error) {
	raw := randomHex(16) + randomHex(16)
	device := api.Digest(raw)
	var answer bootstrapBody
	err := r.WriteSession(func(s *api.Session) error {
		if before != nil {
			if err := before(s); err != nil {
				return err
			}
		}
		var password, disabled store.Value
		err := s.QueryRow("SELECT password,disabled FROM accounts WHERE id=?", accountID).Scan(&password, &disabled)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(401, messageAccessChanged)
		}
		if err != nil {
			return err
		}
		if live, _ := password.Text(); disabled.Truthy() || (credential != nil && live != *credential) {
			return api.Fail(401, messageAccessChanged)
		}
		if err := rotateDevice(s, s.Device, device); err != nil {
			return err
		}
		if err := attachAccount(s, s, device, accountID); err != nil {
			return err
		}
		if err := identityEvent(s, accountID, nil, "signed-in", nil, emptyDetail{}); err != nil {
			return err
		}
		answer, err = bootstrapOf(s, h.env, device)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.Response{Status: http.StatusOK, Body: answer, SetCookie: r.SessionCookie(raw)}, nil
}
