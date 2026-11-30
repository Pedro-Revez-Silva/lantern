package routes

import (
	"context"
	"database/sql"
	"errors"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/store"
)

func RecoverAccount(ctx context.Context, database *store.Store, username, password string) error {
	if length := len(jsstring.Units(password)); length < 8 || length > 256 {
		return api.Fail(400, "Use a password between 8 and 256 characters.")
	}
	kernel := api.NewKernel(api.Options{Store: database})
	defer kernel.Close()
	encoded, err := kernel.HashSecret(ctx, password)
	if err != nil {
		return err
	}
	normalized := jsunicode.UsernameKey(username)
	return kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		var account string
		err := b.QueryRow("SELECT id FROM accounts WHERE username=? AND id<>'demo-household'", normalized).Scan(&account)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, "Native household not found.")
		}
		if err != nil {
			return err
		}
		if _, err := b.Exec("UPDATE accounts SET password=? WHERE id=?", encoded, account); err != nil {
			return err
		}
		if err := revokeHousehold(b, account, nil); err != nil {
			return err
		}
		return identityEvent(b, account, nil, "operator-password-reset", account, emptyDetail{})
	})
}
