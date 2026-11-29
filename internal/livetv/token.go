package livetv

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"sync"

	"lantern/internal/api"
)

const (
	capabilityTTL = 6 * 3600 * 1000
	maxTokens     = 10000
)

var InvalidResource = api.Fail(403, "This stream address is invalid or expired. Reload the channel.")

type ResourceBinding struct {
	Address string
	Channel string
	Profile string
	Source  string
}

type capability struct {
	ResourceBinding
	Expires int64
}

type token struct {
	encoded string
	expires int64
}

type Tokens struct {
	cipher cipher.AEAD
	mu     sync.Mutex
	cache  map[ResourceBinding]token
	order  []ResourceBinding
}

func NewTokens() *Tokens {
	var key [32]byte
	_, _ = rand.Read(key[:])
	block, _ := aes.NewCipher(key[:])
	aead, _ := cipher.NewGCM(block)
	return &Tokens{cipher: aead, cache: map[ResourceBinding]token{}}
}

func (t *Tokens) Seal(binding ResourceBinding, now int64) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if existing, ok := t.cache[binding]; ok {
		if existing.expires > now+60_000 {
			return existing.encoded
		}
	} else {
		if len(t.order) == maxTokens {
			delete(t.cache, t.order[0])
			t.order[0] = ResourceBinding{}
			t.order = t.order[1:]
		}
		t.order = append(t.order, binding)
	}
	claim := capability{ResourceBinding: binding, Expires: now + capabilityTTL}
	plain, _ := json.Marshal(claim)
	nonce := make([]byte, t.cipher.NonceSize(), t.cipher.NonceSize()+len(plain)+t.cipher.Overhead())
	_, _ = rand.Read(nonce)
	encoded := base64.RawURLEncoding.EncodeToString(t.cipher.Seal(nonce, nonce, plain, nil))
	t.cache[binding] = token{encoded, claim.Expires}
	return encoded
}

func (t *Tokens) Open(raw string, current ResourceBinding, now int64) (string, error) {
	if len(raw) > 12000 {
		return "", InvalidResource
	}
	data, err := base64.RawURLEncoding.DecodeString(raw)
	nonceSize := t.cipher.NonceSize()
	if err != nil || len(data) < nonceSize+t.cipher.Overhead() {
		return "", InvalidResource
	}
	plain, err := t.cipher.Open(nil, data[:nonceSize], data[nonceSize:], nil)
	if err != nil {
		return "", InvalidResource
	}
	var claim capability
	if err := json.Unmarshal(plain, &claim); err != nil || claim.Expires < now || claim.Channel != current.Channel ||
		claim.Profile != current.Profile || claim.Source != current.Source {
		return "", InvalidResource
	}
	return claim.Address, nil
}
