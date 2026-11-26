package api

import (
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
