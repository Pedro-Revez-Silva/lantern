package routes

import (
	"database/sql"
	"errors"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var identityTables = []store.Table{
	{Name: "devices", Columns: []string{"token", "active_profile_id", "expires_at"}},
	{Name: "device_accounts", Columns: []string{"device_token", "account_id"}},
	{Name: "account_sessions", Columns: []string{"id", "device_token", "account_id", "label", "created_at", "last_seen_at", "expires_at"}},
	{Name: "identity_events", Columns: []string{"id", "account_id", "actor_id", "kind", "subject_id", "detail", "at"}},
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
}

func bootstrapOf(s *api.Session, env nodeenv.Options, device string) (bootstrapBody, error) {
	body := bootstrapBody{
		Accounts:             []bootstrapAccount{},
		Profiles:             []api.Profile{},
		Demo:                 s.Demo(),
		JellyfinMigration:    env.JellyfinMigration,
		RecordingsConfigured: env.RecordingsConfigured,
		Acquisition:          env.AcquisitionReady,
		AllowSignup:          env.AllowSignup,
		JellyfinQuickConnect: env.Compat.QuickConnectAvailable(),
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
