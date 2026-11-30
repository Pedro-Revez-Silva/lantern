package routes

import (
	"net/http"

	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/store/storetest"
)

func TestDeliveryRecoversWhenTheFinalClaimWasNeverSent(t *testing.T) {
	f := deliveryFixture(t)
	r := newRecipient(t, func(w http.ResponseWriter, n int) {
		if n < 8 {
			w.WriteHeader(503)
		} else {
			w.WriteHeader(204)
		}
	})
	db := limitedDeliveryDatabase(t, f)
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	worker.kernel = api.NewKernel(api.Options{Store: db, Clock: func() time.Time { return time.UnixMilli(now) }})
	t.Cleanup(worker.kernel.Close)
	if err := worker.enqueuePass(t.Context()); err != nil {
		t.Fatal(err)
	}
	due, err := worker.due(t.Context())
	if err != nil || len(due) != 1 {
		t.Fatalf("due %v, error %v", due, err)
	}
	for range 7 {
		if err := worker.deliver(t.Context(), due[0]); err != nil {
			t.Fatal(err)
		}
		storetest.Exec(t, f.raw, "UPDATE notification_deliveries SET next_at=? WHERE state='retry'", now)
	}
	claimed, err := worker.claim(t.Context(), due[0])
	if err != nil || claimed == nil || claimed.attempts != 8 {
		t.Fatalf("final claim %v, error %v", claimed, err)
	}
	worker.kernel.Close()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	storetest.Exec(t, f.raw, "UPDATE notification_deliveries SET lease_until=? WHERE state='sending'", now)
	restarted := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	if err := restarted.sendPass(t.Context()); err != nil {
		t.Fatal(err)
	}
	state, outcome := deliveryState(t, f)
	if got := r.received.Load(); got != 8 || state != "delivered" {
		t.Fatalf("recipient got %d attempts, final state %q: %s", got, state, outcome)
	}
}
