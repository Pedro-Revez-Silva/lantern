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

func CreateFirstAdministrator(ctx context.Context, database *store.Store, username, name, password string) error {
	key, name := jsunicode.UsernameKey(username), jsstring.Trim(name)
	_, canSignIn := api.Text(api.Trim, api.Length(1, 100))(username)
	if !canSignIn || jsstring.Length(key) < 3 {
		return api.Fail(400, "Use a username between 3 and 100 characters.")
	}
	if jsunicode.Deferred(username) {
		return unprovenUsername()
	}
	if length := jsstring.Length(name); length < 1 || length > 60 {
		return api.Fail(400, "Use a name between 1 and 60 characters.")
	}
	if length := jsstring.Length(password); length < 8 || length > 256 {
		return api.Fail(400, "Use a password between 8 and 256 characters.")
	}
	kernel := api.NewKernel(api.Options{Store: database})
	defer kernel.Close()
	encoded, err := kernel.HashSecret(ctx, password)
	if err != nil {
		return err
	}
	return kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		var found string
		err := b.QueryRow("SELECT id FROM accounts WHERE id<>'demo-household' AND external_id IS NULL LIMIT 1").Scan(&found)
		if err == nil {
			return api.Fail(409, "A native household already exists. Use reset-password if you cannot sign in.")
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		err = b.QueryRow("SELECT id FROM accounts WHERE username=?", key).Scan(&found)
		if err == nil {
			return api.Fail(409, messageUsernameTaken)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		account := randomHex(16)
		if _, err := b.Exec("INSERT INTO accounts (id,username,name,password,is_admin,external_id) VALUES (?,?,?,?,1,NULL)", account, key, name, encoded); err != nil {
			return err
		}
		if _, err := b.Exec("INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,?,'amber',1)", randomHex(16), account, name); err != nil {
			return err
		}
		return identityEvent(b, account, nil, "operator-admin-created", account, emptyDetail{})
	})
}
