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

	"lantern/internal/store"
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

func (k *Kernel) session(ctx context.Context, q store.Querier, r *http.Request) (string, error) {
	if authorization, _ := header(r, "Authorization"); strings.HasPrefix(authorization, "LanternDevice ") {
		return k.nativeSession(ctx, q, r)
	}
	token, ok := cookie(r, deviceCookie)
	if !ok || !deviceToken.MatchString(token) {
		return "", nil
	}
	return k.existing(ctx, q, "SELECT token FROM devices WHERE token=? AND expires_at>?", Digest(token))
}

func (k *Kernel) nativeSession(ctx context.Context, q store.Querier, r *http.Request) (string, error) {
	authorization, _ := header(r, "Authorization")
	match := nativeAuthorization.FindStringSubmatch(authorization)
	if match == nil {
		return "", nil
	}
	return k.existing(ctx, q, "SELECT n.device_token FROM native_devices n JOIN devices d ON d.token=n.device_token WHERE d.token=? AND d.expires_at>?", Digest(match[1]))
}

func (k *Kernel) existing(ctx context.Context, q store.Querier, query, token string) (string, error) {
	var found any
	err := q.QueryRow(ctx, query, token, k.now()).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return token, nil
}

func (k *Kernel) resolve(ctx context.Context, q store.Querier, r *http.Request) (string, Profile, error) {
	device, err := k.session(ctx, q, r)
	if err != nil {
		return "", Profile{}, err
	}
	if device == "" {
		return "", Profile{}, Fail(401, MessageSignIn)
	}
	current, err := k.active(ctx, q, device)
	return device, current, err
}

func expectProfile(r *http.Request, current Profile) error {
	expected, _ := header(r, "X-Lantern-Profile")
	if expected == "" {
		expected, _ = searchParam(r, "profile")
	}
	if expected != "" && expected != current.ID {
		return Fail(409, MessageProfileChanged)
	}
	return nil
}
