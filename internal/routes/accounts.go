package routes

import (
	"lantern/internal/api"
	"lantern/internal/store"
)

var accountTables = []store.Table{
	{Name: "accounts", Columns: []string{"id", "name", "username", "is_admin", "can_request", "can_record", "age_limit", "disabled", "request_limit"}},
	{Name: "request_policies", Columns: []string{"account_id", "requires_approval"}},
}

type managedAccount struct {
	ID               any  `json:"id"`
	Name             any  `json:"name"`
	Username         any  `json:"username"`
	IsAdmin          bool `json:"isAdmin"`
	CanRequest       bool `json:"canRequest"`
	CanRecord        bool `json:"canRecord"`
	AgeLimit         any  `json:"ageLimit"`
	Disabled         bool `json:"disabled"`
	RequestLimit     any  `json:"requestLimit"`
	RequiresApproval bool `json:"requiresApproval"`
	Profiles         any  `json:"profiles"`
}

func managedAccounts(r *api.Request) (api.Response, error) {
	var accounts []managedAccount
	err := r.Read(func(s *api.Scope) error {
		if _, err := s.RequireNonDemoAdministrator(); err != nil {
			return err
		}
		rows, err := s.Query("SELECT a.id,a.name,a.username,a.is_admin,a.can_request,a.can_record,a.age_limit,a.disabled,a.request_limit,r.requires_approval,(SELECT COUNT(*) FROM profiles p WHERE p.account_id=a.id AND p.disabled=0) profile_count FROM accounts a LEFT JOIN request_policies r ON r.account_id=a.id WHERE a.id<>'demo-household' ORDER BY a.name,a.rowid")
		if err != nil {
			return err
		}
		defer rows.Close()
		accounts = []managedAccount{}
		for rows.Next() {
			var id, name, username, isAdmin, canRequest, canRecord, ageLimit, disabled, requestLimit, requiresApproval, profiles store.Value
			if err := rows.Scan(&id, &name, &username, &isAdmin, &canRequest, &canRecord, &ageLimit, &disabled, &requestLimit, &requiresApproval, &profiles); err != nil {
				return err
			}
			accounts = append(accounts, managedAccount{
				ID: id.JS(), Name: name.JS(), Username: username.JS(), IsAdmin: isAdmin.Truthy(),
				CanRequest: canRequest.Truthy(), CanRecord: canRecord.Truthy(), AgeLimit: ageLimit.JS(),
				Disabled: disabled.Truthy(), RequestLimit: requestLimit.JS(), RequiresApproval: requiresApproval.Truthy(), Profiles: profiles.JS(),
			})
		}
		return rows.Err()
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(accounts), nil
}
