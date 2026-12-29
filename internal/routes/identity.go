package routes

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const sessionDuration = 30 * 86400000

var identityTables = []store.Table{
	{Name: "devices", Columns: []string{"token", "active_profile_id", "expires_at"}},
	{Name: "device_accounts", Columns: []string{"device_token", "account_id"}},
	{Name: "account_sessions", Columns: []string{"id", "device_token", "account_id", "label", "created_at", "last_seen_at", "expires_at"}},
	{Name: "identity_events", Columns: []string{"id", "account_id", "actor_id", "kind", "subject_id", "detail", "at"}},
}

type executor interface {
	QueryRow(query string, args ...any) store.Row
	Exec(query string, args ...any) (sql.Result, error)
	Now() int64
	SelectionChanged(api.SelectionChange)
}

func randomHex(bytes int) string {
	raw := make([]byte, bytes)
	if _, err := rand.Read(raw); err != nil {
		panic(err)
	}
	return hex.EncodeToString(raw)
}

func identityEvent(x executor, accountID string, actorID any, kind string, subjectID any, detail any) error {
	encoded, err := jsjson.Marshal(detail)
	if err != nil {
		return err
	}
	_, err = x.Exec("INSERT INTO identity_events VALUES (?,?,?,?,?,?,?)", randomHex(16), accountID, actorID, kind, subjectID, string(encoded), x.Now())
	return err
}

type emptyDetail struct{}

func attachGrant(x executor, device, accountID string) error {
	now := x.Now()
	var expiry store.Value
	err := x.QueryRow("SELECT expires_at FROM devices WHERE token=? AND expires_at>?", device, now).Scan(&expiry)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var account any
	accountErr := x.QueryRow("SELECT id FROM accounts WHERE id=? AND disabled=0", accountID).Scan(&account)
	if accountErr != nil && !errors.Is(accountErr, sql.ErrNoRows) {
		return accountErr
	}
	if !expiry.Truthy() || errors.Is(accountErr, sql.ErrNoRows) {
		return api.Fail(401, api.MessageSignIn)
	}
	if _, err := x.Exec("INSERT OR IGNORE INTO device_accounts (device_token,account_id) VALUES (?,?)", device, accountID); err != nil {
		return err
	}
	_, err = x.Exec(`INSERT INTO account_sessions (id,device_token,account_id,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(device_token,account_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,expires_at=excluded.expires_at`,
		randomHex(16), device, accountID, now, now, min(api.Number(expiry.JS()), float64(now+sessionDuration)))
	return err
}

type profileLister interface {
	Profiles(device string) ([]api.Profile, error)
}

func attachAccount(x executor, lister profileLister, device, accountID string) error {
	if err := attachGrant(x, device, accountID); err != nil {
		return err
	}
	available, err := lister.Profiles(device)
	if err != nil {
		return err
	}
	var selected any
	if len(available) == 1 && !available[0].Locked {
		selected = available[0].ID
	}
	if _, err := x.Exec("UPDATE devices SET active_profile_id=? WHERE token=?", selected, device); err != nil {
		return err
	}
	x.SelectionChanged(api.SelectionChange{Device: device})
	return nil
}

func rotateDevice(x executor, previous, next string) error {
	if _, err := x.Exec("INSERT INTO devices (token,expires_at) VALUES (?,?)", next, x.Now()+sessionDuration); err != nil {
		return err
	}
	if previous == "" {
		return nil
	}
	if _, err := x.Exec("UPDATE device_accounts SET device_token=? WHERE device_token=?", next, previous); err != nil {
		return err
	}
	_, err := x.Exec("DELETE FROM devices WHERE token=?", previous)
	return err
}

type bootstrapAccount struct {
	ID         any  `json:"id"`
	Name       any  `json:"name"`
	Username   any  `json:"username"`
	IsAdmin    bool `json:"isAdmin"`
	CanRequest bool `json:"canRequest"`
	CanRecord  bool `json:"canRecord"`
	AgeLimit   any  `json:"ageLimit"`
}

type bootstrapBody struct {
	Accounts             []bootstrapAccount `json:"accounts"`
	Profiles             []api.Profile      `json:"profiles"`
	ActiveProfile        *api.Profile       `json:"activeProfile"`
	Demo                 bool               `json:"demo"`
	JellyfinMigration    bool               `json:"jellyfinMigration"`
	RecordingsConfigured bool               `json:"recordingsConfigured"`
	Acquisition          bool               `json:"acquisition"`
	AllowSignup          bool               `json:"allowSignup"`
	IdentityProvider     any                `json:"identityProvider"`
	JellyfinQuickConnect bool               `json:"jellyfinQuickConnect"`
	Capabilities         serverCapabilities `json:"capabilities"`
}

func bootstrapOf(s *api.Session, env nodeenv.Options, device string) (bootstrapBody, error) {
	acquisition, err := acquisitionConnected(s, env)
	if err != nil {
		return bootstrapBody{}, err
	}
	body := bootstrapBody{
		Accounts:             []bootstrapAccount{},
		Profiles:             []api.Profile{},
		Demo:                 s.Demo(),
		JellyfinMigration:    env.JellyfinURL != "",
		RecordingsConfigured: env.RecordingsConfigured,
		Acquisition:          acquisition,
		AllowSignup:          env.AllowSignup,
		IdentityProvider:     env.SingleSignOn.Bootstrap(),
		JellyfinQuickConnect: env.Compat.QuickConnectAvailable(),
		Capabilities:         capabilities(env),
	}
	if device == "" {
		return body, nil
	}
	now := s.Now()
	rows, err := s.Query(`SELECT a.id,a.name,a.username,a.is_admin,a.can_request,a.can_record,a.age_limit FROM accounts a JOIN account_sessions da ON a.id=da.account_id JOIN devices d ON d.token=da.device_token WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household') AND a.disabled=0 AND da.expires_at>? AND d.expires_at>?`,
		device, flag(s.Demo()), now, now)
	if err != nil {
		return body, err
	}
	for rows.Next() {
		var id, name, username, admin, canRequest, canRecord, ageLimit store.Value
		if err := rows.Scan(&id, &name, &username, &admin, &canRequest, &canRecord, &ageLimit); err != nil {
			rows.Close()
			return body, err
		}
		key, _ := id.Text()
		body.Accounts = append(body.Accounts, bootstrapAccount{
			ID: id.JS(), Name: name.JS(), Username: username.JS(),
			IsAdmin:    admin.Truthy() && (key != api.DemoHousehold || s.AllowDemoAdministration()),
			CanRequest: canRequest.Truthy(),
			CanRecord:  canRecord.Truthy() && key != api.DemoHousehold,
			AgeLimit:   ageLimit.JS(),
		})
	}
	if err := errors.Join(rows.Err(), rows.Close()); err != nil {
		return body, err
	}
	if body.Profiles, err = s.Profiles(device); err != nil {
		return body, err
	}
	if body.Profiles == nil {
		body.Profiles = []api.Profile{}
	}
	var current store.Value
	err = s.QueryRow("SELECT active_profile_id FROM devices WHERE token=?", device).Scan(&current)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return body, err
	}
	if wanted, ok := current.Text(); ok {
		for i := range body.Profiles {
			if body.Profiles[i].ID == wanted {
				body.ActiveProfile = &body.Profiles[i]
				break
			}
		}
	}
	return body, nil
}
