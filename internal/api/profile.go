package api

import (
	"context"
	"database/sql"
	"errors"

	"lantern/internal/store"
)

const DemoHousehold = "demo-household"

type Profile struct {
	ID          string `json:"id"`
	AccountID   string `json:"accountId"`
	AccountName any    `json:"accountName"`
	Name        any    `json:"name"`
	Avatar      any    `json:"avatar"`
	AgeLimit    any    `json:"ageLimit"`
	CanRequest  bool   `json:"canRequest"`
	CanRecord   bool   `json:"canRecord"`
	Locked      bool   `json:"locked"`
	IsManager   bool   `json:"isManager"`
}

type ProfileRow struct {
	ID, AccountID, AccountName, Name, Avatar              store.Value
	AgeLimit, AccountAgeLimit                             store.Value
	CanRequest, AccountCanRequest                         store.Value
	CanRecord, AccountCanRecord, Pin, IsManager, Disabled store.Value
}

const ProfileColumns = "p.id,p.account_id,a.name,p.name,p.avatar,p.age_limit,a.age_limit,p.can_request,a.can_request,p.can_record,a.can_record,p.pin,p.is_manager,p.disabled"

func (row *ProfileRow) Targets() []any {
	return []any{&row.ID, &row.AccountID, &row.AccountName, &row.Name, &row.Avatar, &row.AgeLimit, &row.AccountAgeLimit,
		&row.CanRequest, &row.AccountCanRequest, &row.CanRecord, &row.AccountCanRecord, &row.Pin, &row.IsManager, &row.Disabled}
}

func (row ProfileRow) DTO() Profile {
	id, _ := row.ID.Text()
	accountID, _ := row.AccountID.Text()
	return Profile{
		ID:          id,
		AccountID:   accountID,
		AccountName: row.AccountName.JS(),
		Name:        row.Name.JS(),
		Avatar:      row.Avatar.JS(),
		AgeLimit:    effectiveAgeLimit(row.AgeLimit, row.AccountAgeLimit),
		CanRequest:  row.CanRequest.Truthy() && row.AccountCanRequest.Truthy(),
		CanRecord:   row.CanRecord.Truthy() && row.AccountCanRecord.Truthy() && accountID != DemoHousehold,
		Locked:      row.Pin.Truthy(),
		IsManager:   row.IsManager.Truthy(),
	}
}

func effectiveAgeLimit(profile, account store.Value) any {
	switch {
	case account.IsNull():
		return profile.JS()
	case profile.IsNull():
		return account.JS()
	}
	return MathMin(profile.JS(), account.JS())
}

func (k *Kernel) active(ctx context.Context, q store.Querier, device string) (Profile, error) {
	var activeID store.Value
	err := q.QueryRow(ctx, "SELECT active_profile_id FROM devices WHERE token=? AND expires_at>?", device, k.now()).Scan(&activeID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return Profile{}, err
	}
	if !activeID.Truthy() {
		return Profile{}, Fail(401, MessageChooseProfile)
	}
	profiles, err := k.profiles(ctx, q, device)
	if err != nil {
		return Profile{}, err
	}
	for _, profile := range profiles {
		if wanted, ok := activeID.Text(); ok && profile.ID == wanted {
			return profile, nil
		}
	}
	return Profile{}, Fail(403, MessageProfileGone)
}

func (k *Kernel) profiles(ctx context.Context, q store.Querier, device string) ([]Profile, error) {
	now := k.now()
	rows, err := q.Query(ctx, `SELECT `+ProfileColumns+` FROM profiles p
    JOIN accounts a ON a.id=p.account_id JOIN account_sessions da ON da.account_id=a.id JOIN devices d ON d.token=da.device_token WHERE da.device_token=? AND (?=1 OR a.id<>'demo-household') AND a.disabled=0 AND p.disabled=0 AND da.expires_at>? AND d.expires_at>? ORDER BY a.created_at,p.rowid`,
		device, k.demoFlag(), now, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var profiles []Profile
	for rows.Next() {
		var row ProfileRow
		if err := rows.Scan(row.Targets()...); err != nil {
			return nil, err
		}
		profiles = append(profiles, row.DTO())
	}
	return profiles, rows.Err()
}

func (k *Kernel) demoFlag() int {
	if k.demo {
		return 1
	}
	return 0
}

const grantActivityInterval = 60000

func (k *Kernel) touchGrant(ctx context.Context, device, accountID string) error {
	now := k.now()
	var lastSeen store.Value
	err := k.store.QueryRow(ctx, "SELECT last_seen_at FROM account_sessions WHERE device_token=? AND account_id=?", device, accountID).Scan(&lastSeen)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if !lastSeen.IsNull() && Number(lastSeen.JS()) >= float64(now-grantActivityInterval) {
		return nil
	}
	err = k.store.ExecEphemeralWithoutWaiting(ctx,
		"UPDATE account_sessions SET last_seen_at=? WHERE device_token=? AND account_id=? AND (last_seen_at IS NULL OR last_seen_at<?)",
		now, device, accountID, now-grantActivityInterval)
	if errors.Is(err, store.ErrBusy) {
		return nil
	}
	return err
}
