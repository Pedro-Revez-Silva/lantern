package routes

import (
	"net/http"

	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestAcknowledgedDeliverySurvivesAWriterQueueTimeout(t *testing.T) {
	f := deliveryFixture(t)
	replied := make(chan struct{})
	reportReply := sync.OnceFunc(func() { close(replied) })
	r := newRecipient(t, func(w http.ResponseWriter, n int) {
		w.WriteHeader(204)
		w.(http.Flusher).Flush()
		reportReply()
	})
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	if err := worker.enqueuePass(t.Context()); err != nil {
		t.Fatal(err)
	}
	due, err := worker.due(t.Context())
	if err != nil || len(due) != 1 {
		t.Fatalf("due %v, error %v", due, err)
	}

	db := limitedDeliveryDatabase(t, f)
	worker.kernel = api.NewKernel(api.Options{Store: db, Clock: func() time.Time { return time.UnixMilli(now) }})
	t.Cleanup(worker.kernel.Close)
	claimed, err := worker.claim(t.Context(), due[0])
	if err != nil || claimed == nil {
		t.Fatalf("claim %v, error %v", claimed, err)
	}
	held, release := make(chan struct{}), make(chan struct{})
	unlock := sync.OnceFunc(func() { close(release) })
	defer unlock()
	holderDone := make(chan error, 1)
	go func() {
		holderDone <- db.Write(t.Context(), func(*store.Tx) error {
			close(held)
			<-release
			return nil
		})
	}()
	<-held

	sent := make(chan error, 1)
	go func() { sent <- worker.send(t.Context(), claimed) }()
	select {
	case <-replied:
	case <-time.After(2 * time.Second):
		t.Fatal("the recipient did not acknowledge the alert")
	}
	time.Sleep(250 * time.Millisecond)
	unlock()
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	if err := <-holderDone; err != nil {
		t.Fatal(err)
	}
	if r.received.Load() != 1 {
		t.Fatalf("recipient got %d attempts before restart", r.received.Load())
	}
	storetest.Exec(t, f.raw, "UPDATE notification_deliveries SET lease_until=? WHERE state='sending'", now)
	restarted := deliveryWorker(f, r, deliverySecret, delivery.Timing{})
	if err := restarted.sendPass(t.Context()); err != nil {
		t.Fatal(err)
	}
	state, _ := deliveryState(t, f)
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.bodies) != 1 || state != "delivered" {
		t.Fatalf("acknowledged alert sent %d times, identical payload %v, final state %q", len(r.bodies), len(r.bodies) == 2 && r.bodies[0] == r.bodies[1], state)
	}
}
