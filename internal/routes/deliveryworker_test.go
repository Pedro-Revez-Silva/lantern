package routes

import (
	"context"
	"crypto/x509"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/delivery"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

const deliverySecret = "fixture-shared-secret-0123456789abcdef"

type recipient struct {
	server   *httptest.Server
	received atomic.Int32
	respond  func(w http.ResponseWriter, n int)
	mu       sync.Mutex
	bodies   []string
}

func newRecipient(t *testing.T, respond func(w http.ResponseWriter, n int)) *recipient {
	r := &recipient{respond: respond}
	r.server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		n := int(r.received.Add(1))
		r.mu.Lock()
		r.bodies = append(r.bodies, string(body))
		r.mu.Unlock()
		r.respond(w, n)
	}))
	t.Cleanup(r.server.Close)
	return r
}

func deliveryWorker(f *fixture, r *recipient, secret string, timing delivery.Timing) *DeliveryWorker {
	url := r.server.URL + "/hook"
	config := delivery.Resolve(delivery.Options{Defined: true, Enabled: true, URL: &url, Secret: &secret, Timing: timing})
	if !config.Ready() {
		f.t.Fatalf("test destination %s is not ready: %s", url, config.Problem)
	}
	roots := x509.NewCertPool()
	roots.AddCert(r.server.Certificate())
	return &DeliveryWorker{kernel: f.kernel, config: config, owner: newID(), logger: slog.New(slog.NewTextHandler(io.Discard, nil)), client: deliveryClient(roots), wake: make(chan struct{}, 1)}
}

func deliveryFixture(t *testing.T) *fixture {
	return deliveryFixtureWith(t, nodeenv.Options{})
}

func deliveryFixtureWith(t *testing.T, env nodeenv.Options) *fixture {
	f := newFixtureWith(t, env)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, age_rating) VALUES ('film', 'Film', 10)")
	storetest.Exec(t, f.raw, "INSERT INTO notification_delivery_profiles (profile_id, enabled, updated_at) VALUES ('owner', 1, 1)")
	storetest.Exec(t, f.raw, "INSERT INTO notifications (id, profile_id, title_id, event_key, kind, message) VALUES ('n1', 'owner', 'film', 'k1', 'issue', 'A message')")
	return f
}

func deliveryState(t *testing.T, f *fixture) (string, string) {
	var state, outcome string
	if err := f.raw.QueryRow("SELECT state, outcome FROM notification_deliveries WHERE notification_id='n1'").Scan(&state, &outcome); err != nil {
		t.Fatal(err)
	}
	return state, outcome
}

func TestTwoWorkersOnOneDatabaseSendEachDeliveryOnce(t *testing.T) {
	f := deliveryFixture(t)
	r := newRecipient(t, func(w http.ResponseWriter, n int) {
		time.Sleep(50 * time.Millisecond)
		w.WriteHeader(204)
	})
	first, second := deliveryWorker(f, r, deliverySecret, delivery.Timing{}), deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	var wait sync.WaitGroup
	for _, worker := range []*DeliveryWorker{first, second, first, second} {
		wait.Go(func() {
			if err := worker.Pass(t.Context()); err != nil {
				t.Error(err)
			}
		})
	}
	wait.Wait()
	if got := r.received.Load(); got != 1 {
		t.Fatalf("the recipient got %d requests for one delivery", got)
	}
	if state, _ := deliveryState(t, f); state != "delivered" {
		t.Fatalf("state %s", state)
	}
}

func TestTheClaimRechecksTheNotificationTheProfileAndTheDestination(t *testing.T) {
	for _, c := range []struct {
		name, change, state, outcome string
		otherSecret                  bool
	}{
		{"read in Lantern", "UPDATE notifications SET read_at=CURRENT_TIMESTAMP", "cancelled", "Already read in Lantern.", false},
		{"notification deleted", "DELETE FROM notifications", "cancelled", "This notification is no longer available to the profile.", false},
		{"alerts turned off", "UPDATE notification_delivery_profiles SET enabled=0", "cancelled", outcomeTurnedOff, false},
		{"household disabled", "UPDATE accounts SET disabled=1", "cancelled", outcomeProfileGone, false},
		{"destination changed", "", "held", outcomeHeldDestination, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := deliveryFixture(t)
			r := newRecipient(t, func(w http.ResponseWriter, n int) { w.WriteHeader(204) })
			worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
			if err := worker.enqueuePass(t.Context()); err != nil {
				t.Fatal(err)
			}
			if c.change != "" {
				storetest.Exec(t, f.raw, "PRAGMA foreign_keys=OFF")
				storetest.Exec(t, f.raw, c.change)
			}
			if c.otherSecret {
				worker = deliveryWorker(f, r, "another-shared-secret-0123456789abcdef", delivery.Timing{})
			}
			if err := worker.sendPass(t.Context()); err != nil {
				t.Fatal(err)
			}
			if r.received.Load() != 0 {
				t.Fatal("the alert was sent after the re-check should have stopped it")
			}
			if state, outcome := deliveryState(t, f); state != c.state || outcome != c.outcome {
				t.Fatalf("%s %q", state, outcome)
			}
		})
	}
}

func TestALiveLeaseIsNotReclaimedAndAnExpiredOneIs(t *testing.T) {
	f := deliveryFixture(t)
	r := newRecipient(t, func(w http.ResponseWriter, n int) { w.WriteHeader(204) })
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	if err := worker.enqueuePass(t.Context()); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "UPDATE notification_deliveries SET state='sending', lease_owner='someone else', lease_until=?, attempts=1", now+1)
	if err := worker.sendPass(t.Context()); err != nil || r.received.Load() != 0 {
		t.Fatalf("a live lease was taken over (%v, %d requests)", err, r.received.Load())
	}
	storetest.Exec(t, f.raw, "UPDATE notification_deliveries SET lease_until=?", now)
	if err := worker.sendPass(t.Context()); err != nil || r.received.Load() != 1 {
		t.Fatalf("an expired lease was not resent (%v, %d requests)", err, r.received.Load())
	}
	if state, _ := deliveryState(t, f); state != "delivered" {
		t.Fatalf("state %s", state)
	}
}

func TestOutcomesFollowNodesRules(t *testing.T) {
	for _, c := range []struct {
		name    string
		respond func(w http.ResponseWriter, n int)
		state   string
		outcome string
		nextAt  int64
	}{
		{"redirect", func(w http.ResponseWriter, n int) { w.Header().Set("Location", "/elsewhere"); w.WriteHeader(302) }, "dead", "Redirect refused. The recipient must answer directly.", 0},
		{"rejected", func(w http.ResponseWriter, n int) { w.WriteHeader(404) }, "dead", "The recipient rejected the alert (HTTP 404).", 0},
		{"busy with Retry-After", func(w http.ResponseWriter, n int) { w.Header().Set("Retry-After", "120"); w.WriteHeader(503) }, "retry", "The recipient answered HTTP 503. Will retry.", now + 120000},
		{"busy", func(w http.ResponseWriter, n int) { w.WriteHeader(429) }, "retry", "The recipient answered HTTP 429. Will retry.", now + 30000},
		{"hanging", func(w http.ResponseWriter, n int) { time.Sleep(300 * time.Millisecond); w.WriteHeader(204) }, "retry", outcomeTimedOut + " Will retry.", now + 30000},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := deliveryFixture(t)
			r := newRecipient(t, c.respond)
			timeout := float64(100)
			worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{TimeoutMs: &timeout})
			if err := worker.Pass(t.Context()); err != nil {
				t.Fatal(err)
			}
			state, outcome := deliveryState(t, f)
			var next int64
			if err := f.raw.QueryRow("SELECT next_at FROM notification_deliveries").Scan(&next); err != nil {
				t.Fatal(err)
			}
			if state != c.state || outcome != c.outcome || next != c.nextAt {
				t.Fatalf("%s %q next %d; want %s %q next %d", state, outcome, next, c.state, c.outcome, c.nextAt)
			}
		})
	}
}

func TestAShutdownDuringAnAttemptLeavesTheLeaseForAResend(t *testing.T) {
	f := deliveryFixture(t)
	started := make(chan struct{})
	r := newRecipient(t, func(w http.ResponseWriter, n int) {
		close(started)
		time.Sleep(500 * time.Millisecond)
		w.WriteHeader(204)
	})
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-started; cancel() }()
	if err := worker.Pass(ctx); err != nil {
		t.Fatal(err)
	}
	var state, owner string
	var lease int64
	if err := f.raw.QueryRow("SELECT state, lease_owner, lease_until FROM notification_deliveries").Scan(&state, &owner, &lease); err != nil {
		t.Fatal(err)
	}
	if state != "sending" || owner != worker.owner || lease <= now {
		t.Fatalf("after shutdown: %s owned by %q until %d", state, owner, lease)
	}
}

func TestADestinationOutsideTheSubsetHoldsUnsentAlerts(t *testing.T) {
	url, secret, enabled := "https://bücher.example/hook", deliverySecret, "true"
	f := deliveryFixtureWith(t, nodeenv.Options{Notification: delivery.Env{WebhookEnabled: &enabled, WebhookURL: &url, WebhookSecret: &secret}})
	storetest.Exec(t, f.raw, "INSERT INTO notification_deliveries (id,profile_id,notification_id,kind,source_key,state,fingerprint,next_at,occurred_at,created_at,updated_at) VALUES ('d','owner','n1','notification','n1','queued','f',0,1,1,1)")
	worker := &DeliveryWorker{kernel: f.kernel, config: delivery.Resolve(delivery.Options{Defined: true, Enabled: true, URL: &url, Secret: &secret}), owner: newID(), logger: slog.New(slog.NewTextHandler(io.Discard, nil)), wake: make(chan struct{}, 1)}
	if worker.start(t.Context()) {
		t.Fatal("a worker started for a destination lanternd cannot check")
	}
	if state, outcome := deliveryState(t, f); state != "held" || outcome != outcomeHeldOutside {
		t.Fatalf("%s %q", state, outcome)
	}
	status, body := f.send(http.MethodGet, "/api/notification-delivery", ownerToken, "")
	if status != 200 || !strings.Contains(body, `"server":"unavailable"`) || !strings.Contains(body, delivery.MessageOutsideSubset) || !strings.Contains(body, outcomeHeldOutside) {
		t.Fatalf("%d %s", status, body)
	}
}

func TestANotificationWhoseOwnIDNamesAHiddenTitleIsNotQueuedLikeNodesLibraryHidden(t *testing.T) {
	f := deliveryFixture(t)
	storetest.Exec(t, f.raw, `INSERT INTO library_access_scopes (subject, subject_id, libraries, origin, revision, updated_at) VALUES ('profile', 'owner', '["films"]', 'native', 1, 1)`)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, age_rating) VALUES ('n1', 'Kids Only Film', 6)")
	storetest.Exec(t, f.raw, "INSERT INTO files (id, title_id, path, mime, library_id) VALUES ('kids-file', 'n1', '/kids/film.mp4', 'video/mp4', 'kids')")
	r := newRecipient(t, func(w http.ResponseWriter, n int) { w.WriteHeader(204) })
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	if err := worker.enqueuePass(t.Context()); err != nil {
		t.Fatal(err)
	}
	var queued int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM notification_deliveries WHERE notification_id='n1'").Scan(&queued); err != nil {
		t.Fatal(err)
	}
	if queued != 0 {
		t.Fatalf("queued %d deliveries for a notification Node hides", queued)
	}
}
