package api

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strings"
)

const deviceCookie = "lantern_device"

var (
	nativeAuthorization = regexp.MustCompile(`^LanternDevice ([a-f0-9]{64})$`)
	deviceToken         = regexp.MustCompile(`^[a-f0-9]{64}$`)
)

func Digest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func (k *Kernel) session(ctx context.Context, r *http.Request) (string, error) {
	if authorization, _ := header(r, "Authorization"); strings.HasPrefix(authorization, "LanternDevice ") {
		return k.nativeSession(ctx, r)
	}
	token, ok := cookie(r, deviceCookie)
	if !ok || !deviceToken.MatchString(token) {
		return "", nil
	}
	hashed := Digest(token)
	return k.existing(ctx, "SELECT token FROM devices WHERE token=? AND expires_at>?", hashed)
}

func (k *Kernel) nativeSession(ctx context.Context, r *http.Request) (string, error) {
	authorization, _ := header(r, "Authorization")
	match := nativeAuthorization.FindStringSubmatch(authorization)
	if match == nil {
		return "", nil
	}
	hashed := Digest(match[1])
	return k.existing(ctx, "SELECT n.device_token FROM native_devices n JOIN devices d ON d.token=n.device_token WHERE d.token=? AND d.expires_at>?", hashed)
}

func (k *Kernel) existing(ctx context.Context, query, token string) (string, error) {
	var found any
	err := k.store.QueryRow(ctx, query, token, k.now()).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return token, nil
}
