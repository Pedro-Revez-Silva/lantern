package routes

import (
	"lantern/internal/api"
	"lantern/internal/store"
)

var householdTables = []store.Table{
	{Name: "account_sessions", Columns: []string{"id", "label", "device_token", "account_id", "created_at", "last_seen_at", "expires_at"}},
	{Name: "identity_events", Columns: []string{"id", "account_id", "kind", "subject_id", "detail", "at"}},
}

type householdAccess struct {
	Account  householdAccount `json:"account"`
	Profiles []managedProfile `json:"profiles"`
	Devices  []deviceSignIn   `json:"devices"`
	Events   []householdEvent `json:"events"`
}

type householdAccount struct {
	ID         any  `json:"id"`
	Name       any  `json:"name"`
	Username   any  `json:"username"`
	IsAdmin    bool `json:"isAdmin"`
	CanRequest bool `json:"canRequest"`
	CanRecord  bool `json:"canRecord"`
	AgeLimit   any  `json:"ageLimit"`
}

type managedProfile struct {
	api.Profile
	ConfiguredAgeLimit   any  `json:"configuredAgeLimit"`
	ConfiguredCanRequest bool `json:"configuredCanRequest"`
	ConfiguredCanRecord  bool `json:"configuredCanRecord"`
	Disabled             bool `json:"disabled"`
}

type deviceSignIn struct {
	ID         any  `json:"id"`
	Label      any  `json:"label"`
	Current    bool `json:"current"`
	CreatedAt  any  `json:"createdAt"`
	LastSeenAt any  `json:"lastSeenAt"`
	ExpiresAt  any  `json:"expiresAt"`
}

type householdEvent struct {
	ID        any `json:"id"`
	Kind      any `json:"kind"`
	SubjectID any `json:"subjectId"`
	At        any `json:"at"`
	Detail    any `json:"detail"`
}

func household(r *api.Request) (api.Response, error) {
	var access householdAccess
	err := r.Read(func(s *api.Scope) (err error) {
		access, err = householdOf(s)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(access), nil
}

func householdOf(s *api.Scope) (householdAccess, error) {
	account, err := s.RequireManager()
	if err != nil {
		return householdAccess{}, err
	}
	if err := s.RequireAttached(account.Key()); err != nil {
		return householdAccess{}, err
	}
	if account.Key() == api.DemoHousehold {
		return householdAccess{}, api.Fail(403, "Access management is unavailable for the public demo household.")
	}
	access := householdAccess{Account: householdAccount{
		ID:         account.ID.JS(),
		Name:       account.Name.JS(),
		Username:   account.Username.JS(),
		IsAdmin:    account.IsAdmin.Truthy(),
		CanRequest: account.CanRequest.Truthy(),
		CanRecord:  account.CanRecord.Truthy(),
		AgeLimit:   account.AgeLimit.JS(),
	}}
	if access.Profiles, err = managedProfiles(s, account.Key()); err != nil {
		return householdAccess{}, err
	}
	if access.Devices, err = deviceSignIns(s, account.Key()); err != nil {
		return householdAccess{}, err
	}
	if access.Events, err = householdEvents(s, account.Key()); err != nil {
		return householdAccess{}, err
	}
	return access, nil
}

func managedProfiles(s *api.Scope, accountID string) ([]managedProfile, error) {
	rows, err := s.Query("SELECT "+api.ProfileColumns+" FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE a.id=? ORDER BY p.rowid", accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	profiles := []managedProfile{}
	for rows.Next() {
		var row api.ProfileRow
		if err := rows.Scan(row.Targets()...); err != nil {
			return nil, err
		}
		profiles = append(profiles, managedProfile{
			Profile:              row.DTO(),
			ConfiguredAgeLimit:   row.AgeLimit.JS(),
			ConfiguredCanRequest: row.CanRequest.Truthy(),
			ConfiguredCanRecord:  row.CanRecord.Truthy(),
			Disabled:             row.Disabled.Truthy(),
		})
	}
	return profiles, rows.Err()
}

func deviceSignIns(s *api.Scope, accountID string) ([]deviceSignIn, error) {
	rows, err := s.Query("SELECT s.id,s.label,s.device_token,s.created_at,s.last_seen_at,MIN(s.expires_at,d.expires_at) expires_at FROM account_sessions s JOIN devices d ON d.token=s.device_token WHERE s.account_id=? ORDER BY s.last_seen_at DESC,s.rowid DESC", accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	devices := []deviceSignIn{}
	for rows.Next() {
		var id, label, token, createdAt, lastSeenAt, expiresAt store.Value
		if err := rows.Scan(&id, &label, &token, &createdAt, &lastSeenAt, &expiresAt); err != nil {
			return nil, err
		}
		current, isText := token.Text()
		devices = append(devices, deviceSignIn{
			ID:         id.JS(),
			Label:      label.JS(),
			Current:    isText && current == s.Device,
			CreatedAt:  createdAt.JS(),
			LastSeenAt: lastSeenAt.JS(),
			ExpiresAt:  expiresAt.JS(),
		})
	}
	return devices, rows.Err()
}

func householdEvents(s *api.Scope, accountID string) ([]householdEvent, error) {
	rows, err := s.Query("SELECT id,kind,subject_id,detail,at FROM identity_events WHERE account_id=? ORDER BY at DESC,rowid DESC LIMIT 100", accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	events := []householdEvent{}
	for rows.Next() {
		var id, kind, subject, detail, at store.Value
		if err := rows.Scan(&id, &kind, &subject, &detail, &at); err != nil {
			return nil, err
		}
		parsed, err := api.ParseColumn(detail.JS())
		if err != nil {
			return nil, err
		}
		events = append(events, householdEvent{ID: id.JS(), Kind: kind.JS(), SubjectID: subject.JS(), At: at.JS(), Detail: parsed})
	}
	return events, rows.Err()
}
