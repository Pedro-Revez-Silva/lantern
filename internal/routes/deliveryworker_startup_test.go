package routes

import (
	"context"
	"net/http"

	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/delivery"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func waitForDelivery(t *testing.T, reason string, check func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !check() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", reason)
		}
		time.Sleep(time.Millisecond)
	}
}

func limitedDeliveryDatabase(t *testing.T, f *fixture) *store.Store {
	t.Helper()
	limits := store.DefaultLimits
	limits.WriteWait = 100 * time.Millisecond
	limits.WriteQueue = 1
	db, err := store.OpenWith(f.store.Path(), limits)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return db
}

func TestDeliveryWorkerRecoversAfterLocalWriteQueueTimeout(t *testing.T) {
	f := deliveryFixture(t)
	r := newRecipient(t, func(w http.ResponseWriter, n int) { w.WriteHeader(204) })
	interval := float64(10)
	worker := deliveryWorker(f, r, deliverySecret, delivery.Timing{IntervalMs: &interval})
	storetest.Exec(t, f.raw, "INSERT INTO settings (key,value) VALUES (?, 'on')", runtimeKey)
	if err := worker.enqueuePass(t.Context()); err != nil {
		t.Fatal(err)
	}

	db := limitedDeliveryDatabase(t, f)
	worker.kernel = api.NewKernel(api.Options{Store: db, Clock: func() time.Time { return time.UnixMilli(now) }})
	t.Cleanup(worker.kernel.Close)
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

	done := make(chan struct{})
	if !worker.kernel.Go(func(ctx context.Context) {
		defer close(done)
		worker.Run(ctx)
	}) {
		t.Fatal("kernel declined worker")
	}
	timer := time.NewTimer(250 * time.Millisecond)
	defer timer.Stop()
	exited := false
	select {
	case <-done:
		exited = true
	case <-timer.C:
	}
	unlock()
	if err := <-holderDone; err != nil {
		t.Fatal(err)
	}

	if exited {
		state, _ := deliveryState(t, f)
		t.Fatalf("worker stopped on a temporary write wait timeout; queued alert remains %q", state)
	}
	waitForDelivery(t, "queued alert delivery after writer recovers", func() bool { return r.received.Load() != 0 })
}
