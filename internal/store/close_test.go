package store

import (
	"context"
	"errors"
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestCloseStopsQueuedWritesAndJoinsTheWriter(t *testing.T) {
	s, raw := openTest(t)
	held, allow := make(chan struct{}), make(chan struct{})
	release := sync.OnceFunc(func() { close(allow) })
	defer release()
	active := make(chan error, 1)
	go func() {
		active <- s.Write(context.Background(), func(tx *Tx) error {
			close(held)
			<-allow
			_, err := tx.Exec(context.Background(), "INSERT INTO settings (key,value) VALUES ('late', '1')")
			return err
		})
	}()
	<-held
	waiting := make(chan error, 1)
	go func() {
		waiting <- s.Write(context.Background(), func(*Tx) error {
			return errors.New("queued callback ran during shutdown")
		})
	}()
	timeout := time.After(2 * time.Second)
	for s.waiting.Load() != 1 {
		select {
		case <-timeout:
			t.Fatal("write never entered the queue")
		default:
			runtime.Gosched()
		}
	}
	closed := make(chan error, 1)
	go func() { closed <- s.Close() }()
	select {
	case err := <-closed:
		release()
		activeErr := <-active
		queuedErr := <-waiting
		t.Fatalf("Close returned %v while the writer was active and queued request was waiting; late commit error %v, rows %d, queued error %v", err, activeErr, count(t, raw, "late"), queuedErr)
	case queuedErr := <-waiting:
		if !errors.Is(queuedErr, ErrClosed) {
			t.Fatalf("queued write returned %v during shutdown", queuedErr)
		}
	case <-time.After(time.Second):
		t.Fatal("shutdown left a queued request waiting")
	}
	release()
	if err := <-active; !errors.Is(err, ErrClosed) {
		t.Fatalf("active write returned %v during shutdown", err)
	}
	if rows := count(t, raw, "late"); rows != 0 {
		t.Fatalf("active write left %d committed rows", rows)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
}
