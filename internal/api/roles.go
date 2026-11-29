package api

import (
	"database/sql"
	"errors"

	"lantern/internal/store"
)

type Account struct {
	ID, Name, Username, IsAdmin, CanRequest, CanRecord, AgeLimit, IsManager store.Value
}

func (a Account) Key() string {
	id, _ := a.ID.Text()
	return id
}

func (s *Scope) RequireManager() (Account, error) {
	var account Account
	err := s.QueryRow(
		"SELECT a.id,a.name,a.username,a.is_admin,a.can_request,a.can_record,a.age_limit,p.is_manager FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE a.id=? AND p.id=? AND a.disabled=0 AND p.disabled=0",
		s.Profile.AccountID, s.Profile.ID,
	).Scan(&account.ID, &account.Name, &account.Username, &account.IsAdmin, &account.CanRequest, &account.CanRecord, &account.AgeLimit, &account.IsManager)
	if errors.Is(err, sql.ErrNoRows) {
		return Account{}, Fail(403, MessageOwnerOnly)
	}
	if err != nil {
		return Account{}, err
	}
	if !account.IsManager.Truthy() {
		return Account{}, Fail(403, MessageOwnerOnly)
	}
	return account, nil
}

func (s *Scope) RequireAdministrator() (Account, error) {
	account, err := s.RequireManager()
	if err != nil {
		return Account{}, err
	}
	if !account.IsAdmin.Truthy() {
		return Account{}, Fail(403, MessageOwnerOnly)
	}
	if account.Key() == DemoHousehold && !s.kernel.allowDemoAdministration && !s.kernel.allowDemoAcquisition {
		return Account{}, Fail(403, MessageDemoAdmin)
	}
	return account, nil
}

func (s *Scope) RequireAcquisitionAdministrator() error {
	account, err := s.RequireAdministrator()
	if err != nil {
		return err
	}
	if account.Key() == DemoHousehold && !s.kernel.allowDemoAcquisition {
		return Fail(403, "Demo profiles cannot access configured acquisition services. Use a native administrator account.")
	}
	return nil
}

func (s *Scope) RequireNonDemoAdministrator() (Account, error) {
	account, err := s.RequireAdministrator()
	if err != nil {
		return Account{}, err
	}
	if account.Key() == DemoHousehold {
		return Account{}, Fail(403, MessageNativeAdmin)
	}
	return account, nil
}

func (s *Scope) RequireAttached(accountID string) error {
	now := s.Now()
	var found any
	err := s.QueryRow(
		`SELECT a.id FROM accounts a JOIN account_sessions s ON s.account_id=a.id JOIN devices d ON d.token=s.device_token
    WHERE s.device_token=? AND a.id=? AND a.disabled=0 AND s.expires_at>? AND d.expires_at>? AND (?=1 OR a.id<>'demo-household')`,
		s.Device, accountID, now, now, s.kernel.demoFlag(),
	).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(403, MessageSignInHousehold)
	}
	return err
}

func (s *Scope) DemoFlag() int {
	return s.kernel.demoFlag()
}
