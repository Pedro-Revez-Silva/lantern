package api

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"strings"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/scrypt"

	"lantern/internal/jsstring"
)

type HashLimits struct {
	Concurrent int
	Queue      int
	Wait       time.Duration
}

var DefaultHashLimits = HashLimits{Concurrent: 4, Queue: 64, Wait: 5 * time.Second}

type hasher struct {
	limits  HashLimits
	slots   chan struct{}
	waiting atomic.Int64
	derived atomic.Int64
	derive  func(password, salt []byte) ([]byte, error)
}

func newHasher(limits HashLimits) *hasher {
	if limits.Concurrent < 1 || limits.Queue < 1 || limits.Wait <= 0 {
		limits = DefaultHashLimits
	}
	return &hasher{limits: limits, slots: make(chan struct{}, limits.Concurrent), derive: deriveScrypt}
}

func deriveScrypt(password, salt []byte) ([]byte, error) {
	return scrypt.Key(password, salt, 16384, 8, 1, 64)
}

func busy() error {
	return &Error{Status: 503, Message: MessageBusy, RetryAfter: 1}
}

func (h *hasher) acquire(ctx context.Context) error {
	select {
	case h.slots <- struct{}{}:
		return nil
	default:
	}
	if h.waiting.Add(1) > int64(h.limits.Queue) {
		h.waiting.Add(-1)
		return busy()
	}
	defer h.waiting.Add(-1)
	timer := time.NewTimer(h.limits.Wait)
	defer timer.Stop()
	select {
	case h.slots <- struct{}{}:
		return nil
	case <-timer.C:
		return busy()
	case <-ctx.Done():
		return ctx.Err()
	}
}

const dummySalt = "00000000000000000000000000000000"

func scryptParts(encoded string) (salt, key string, ok bool) {
	parts := strings.Split(encoded, ":")
	if parts[0] != "scrypt" || len(parts) < 3 || parts[1] == "" || parts[2] == "" {
		return "", "", false
	}
	return parts[1], parts[2], true
}

func (h *hasher) key(ctx context.Context, secret, salt string) ([]byte, error) {
	if err := h.acquire(ctx); err != nil {
		return nil, err
	}
	defer func() { <-h.slots }()
	h.derived.Add(1)
	return h.derive([]byte(jsstring.WellFormed(secret)), []byte(jsstring.WellFormed(salt)))
}

func (h *hasher) verify(ctx context.Context, secret, encoded string) (bool, error) {
	salt, stored, ok := scryptParts(encoded)
	if !ok {
		return false, nil
	}
	actual, err := h.key(ctx, secret, salt)
	if err != nil {
		return false, err
	}
	expected := nodeHex(stored)
	return len(expected) == len(actual) && subtle.ConstantTimeCompare(expected, actual) == 1, nil
}

func (h *hasher) verifyAlways(ctx context.Context, secret, encoded string) (bool, error) {
	if _, _, ok := scryptParts(encoded); ok {
		return h.verify(ctx, secret, encoded)
	}
	_, err := h.key(ctx, secret, dummySalt)
	return false, err
}

func (h *hasher) hash(ctx context.Context, secret string) (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	salt := hex.EncodeToString(raw)
	key, err := h.key(ctx, secret, salt)
	if err != nil {
		return "", err
	}
	return "scrypt:" + salt + ":" + hex.EncodeToString(key), nil
}

func nodeHex(text string) []byte {
	units := jsstring.Units(text)
	decoded := make([]byte, 0, len(units)/2)
	for i := 0; i+1 < len(units); i += 2 {
		high, low := byte(units[i]), byte(units[i+1])
		if !isHex(high) || !isHex(low) {
			break
		}
		decoded = append(decoded, unhex(high)<<4|unhex(low))
	}
	return decoded
}

func (r *Request) VerifySecret(secret, encoded string) (bool, error) {
	return r.kernel.hasher.verify(r.Context(), secret, encoded)
}

func (r *Request) VerifySecretInConstantTime(secret, encoded string) (bool, error) {
	return r.kernel.hasher.verifyAlways(r.Context(), secret, encoded)
}

func (k *Kernel) Derivations() int64 {
	return k.hasher.derived.Load()
}

func (r *Request) HashSecret(secret string) (string, error) {
	return r.kernel.hasher.hash(r.Context(), secret)
}

func (k *Kernel) HashSecret(ctx context.Context, secret string) (string, error) {
	return k.hasher.hash(ctx, secret)
}
