package routes

import (
	"database/sql"
	"errors"

	"lantern/internal/api"
	"lantern/internal/store"
)

var pairingTables = []store.Table{{Name: "tv_pairing", Columns: []string{"code", "label", "expires_at", "approved_account_id"}}}

const pairingCodeLookups = 30

type pendingPairing struct {
	Label     any `json:"label"`
	ExpiresAt any `json:"expiresAt"`
}

func pairingCode(r *api.Request) (api.Response, error) {
	var pending pendingPairing
	err := r.Read(func(s *api.Scope) error {
		if _, err := s.RequireManager(); err != nil {
			return err
		}
		if err := r.RateLimit("tv-code:"+s.Profile.AccountID, pairingCodeLookups); err != nil {
			return err
		}
		if _, err := s.RequireManager(); err != nil {
			return err
		}
		var label, expires store.Value
		err := s.QueryRow("SELECT label,expires_at FROM tv_pairing WHERE code=? AND expires_at>? AND approved_account_id IS NULL", r.Param("code"), s.Now()).Scan(&label, &expires)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, "No pending TV connection matches this code.")
		}
		pending = pendingPairing{Label: label.JS(), ExpiresAt: expires.JS()}
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(pending), nil
}
