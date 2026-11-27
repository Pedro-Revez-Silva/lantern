package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/jsstring"
)

type scryptCase struct {
	Variant string   `json:"variant"`
	Secret  []uint16 `json:"secret"`
	Encoded string   `json:"encoded"`
	Matches bool     `json:"matches"`
}

func TestVerificationMatchesNodeCheckPassword(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-scrypt.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []scryptCase
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("%d cases, %v", len(cases), err)
	}
	h := newHasher(HashLimits{Concurrent: 8, Queue: 8, Wait: time.Second})
	for i, c := range cases {
		got, err := h.verify(context.Background(), jsstring.FromUnits(c.Secret), c.Encoded)
		if err != nil {
			t.Fatal(err)
		}
		if got != c.Matches {
			t.Errorf("case %d (%s, secret of %d units): got %v, Node said %v", i, c.Variant, len(c.Secret), got, c.Matches)
		}
	}
}

func TestVerificationDerivesEvenWhenTheStoredKeyHasTheWrongLength(t *testing.T) {
	h := newHasher(HashLimits{Concurrent: 1, Queue: 1, Wait: time.Second})
	var derived atomic.Int64
	h.derive = func(password, salt []byte) ([]byte, error) {
		derived.Add(1)
		return deriveScrypt(password, salt)
	}
	for _, encoded := range []string{"scrypt:00112233445566778899aabbccddeeff:abcd", "scrypt:00112233445566778899aabbccddeeff:zz"} {
		if matched, err := h.verify(context.Background(), "secret", encoded); err != nil || matched {
			t.Fatalf("%s: %v %v", encoded, matched, err)
		}
	}
	if derived.Load() != 2 {
		t.Fatalf("the key was derived %d times for 2 well-formed records", derived.Load())
	}
	if matched, _ := h.verify(context.Background(), "secret", "identity-provider:no-local-password:x"); matched || derived.Load() != 2 {
		t.Fatal("a record that is not scrypt was hashed or matched; Node refuses it without hashing")
	}
}

func TestConcurrentVerificationsAreBounded(t *testing.T) {
	h := newHasher(HashLimits{Concurrent: 1, Queue: 1, Wait: 300 * time.Millisecond})
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	h.derive = func(password, salt []byte) ([]byte, error) {
		started <- struct{}{}
		<-release
		return make([]byte, 64), nil
	}
	encoded := "scrypt:00112233445566778899aabbccddeeff:" + strings.Repeat("00", 64)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, _ = h.verify(context.Background(), "first", encoded)
	}()
	<-started
	type outcome struct {
		err    error
		waited time.Duration
	}
	results := make(chan outcome, 2)
	for range 2 {
		go func() {
			begun := time.Now()
			_, err := h.verify(context.Background(), "later", encoded)
			results <- outcome{err, time.Since(begun)}
		}()
	}
	var immediate, afterWait int
	for range 2 {
		got := <-results
		var refused *Error
		if !errors.As(got.err, &refused) || refused.Status != 503 || refused.RetryAfter != 1 || refused.Message != MessageBusy {
			t.Fatalf("an over-bound verification returned %v", got.err)
		}
		if got.waited < 150*time.Millisecond {
			immediate++
		} else {
			afterWait++
		}
	}
	close(release)
	wg.Wait()
	if immediate != 1 || afterWait != 1 {
		t.Fatalf("%d refused at once and %d after waiting; want 1 and 1", immediate, afterWait)
	}
}

func TestUnusableRecordsStillCostOneDerivationInsideTheBound(t *testing.T) {
	h := newHasher(HashLimits{Concurrent: 1, Queue: 1, Wait: 200 * time.Millisecond})
	var derived atomic.Int64
	h.derive = func(password, salt []byte) ([]byte, error) {
		derived.Add(1)
		return deriveScrypt(password, salt)
	}
	for _, encoded := range []string{"", "identity-provider:no-local-password:abc", "jellyfin-migration-pending:abc", "scrypt::", "bcrypt:salt:key"} {
		if matched, err := h.verifyAlways(context.Background(), "secret", encoded); err != nil || matched {
			t.Fatalf("%q: %v %v", encoded, matched, err)
		}
	}
	if derived.Load() != 5 {
		t.Fatalf("%d derivations for 5 unusable records", derived.Load())
	}
	h.slots <- struct{}{}
	h.waiting.Store(1)
	_, err := h.verifyAlways(context.Background(), "secret", "identity-provider:no-local-password:abc")
	var refused *Error
	if !errors.As(err, &refused) || refused.Status != 503 {
		t.Fatalf("a dummy verification skipped the bound: %v", err)
	}
}

func TestNewHashesUseNodeFormatAndVerify(t *testing.T) {
	h := newHasher(HashLimits{Concurrent: 2, Queue: 2, Wait: time.Second})
	encoded, err := h.hash(context.Background(), "pässwörd \U0001F600")
	if err != nil {
		t.Fatal(err)
	}
	parts := strings.Split(encoded, ":")
	if len(parts) != 3 || parts[0] != "scrypt" || len(parts[1]) != 32 || len(parts[2]) != 128 || strings.Trim(parts[1]+parts[2], "0123456789abcdef") != "" {
		t.Fatalf("hash %q is not in Node's format", encoded)
	}
	other, _ := h.hash(context.Background(), "pässwörd \U0001F600")
	if other == encoded {
		t.Fatal("two hashes share a salt")
	}
	for secret, want := range map[string]bool{"pässwörd \U0001F600": true, "pässwörd": false} {
		if got, err := h.verify(context.Background(), secret, encoded); err != nil || got != want {
			t.Fatalf("verify %q: %v %v", secret, got, err)
		}
	}
}

func TestStoredRecordsAreReadAsNodeReadsThem(t *testing.T) {
	raw, err := os.ReadFile("testdata/node-password-records.json")
	if err != nil {
		t.Fatal(err)
	}
	var data struct {
		Node  string
		Cases []struct {
			Name     string
			Encoded  []uint16
			Secret   []uint16
			Accepted bool
		}
		Hex []struct {
			Input []uint16
			Bytes []byte
		}
	}
	if err := json.Unmarshal(raw, &data); err != nil || data.Node != "v24.22.3" || len(data.Cases) < 300 {
		t.Fatalf("%v %s %d", err, data.Node, len(data.Cases))
	}
	for _, c := range data.Hex {
		if got := nodeHex(jsstring.FromUnits(c.Input)); !bytes.Equal(got, c.Bytes) {
			t.Errorf("hex %x: %x, Node %x", c.Input, got, c.Bytes)
		}
	}
	h := newHasher(HashLimits{Concurrent: 8, Queue: 400, Wait: time.Minute})
	accepted := 0
	for _, c := range data.Cases {
		got, err := h.verify(context.Background(), jsstring.FromUnits(c.Secret), jsstring.FromUnits(c.Encoded))
		if err != nil || got != c.Accepted {
			t.Errorf("%s with secret %x: accepted %v %v, Node %v", c.Name, c.Secret, got, err, c.Accepted)
		}
		if got {
			accepted++
		}
	}
	if accepted < 20 {
		t.Fatalf("only %d records accepted; the cases do not cover acceptance", accepted)
	}
}
