package api

import (
	"context"
	"sync"
	"testing"
)

func TestKernelCloseCancelsAndJoinsGroupedTasks(t *testing.T) {
	f := claimFixture(t)
	tasks := f.kernel.Tasks()
	signal, stop := context.WithCancel(t.Context())
	defer stop()
	ctx, cancel := f.kernel.WithCancellation(t.Context(), signal)
	defer cancel()
	cancelled := make(chan struct{})
	settle := make(chan struct{})
	var once sync.Once
	release := func() { once.Do(func() { close(settle) }) }
	defer release()
	if !tasks.Go(func() {
		<-ctx.Done()
		close(cancelled)
		<-settle
	}) {
		t.Fatal("the kernel refused the task before shutdown")
	}
	done := make(chan struct{})
	go func() {
		f.kernel.Close()
		close(done)
	}()
	<-cancelled
	select {
	case <-done:
		t.Fatal("the kernel closed before its cancelled task settled")
	default:
	}
	if tasks.Go(func() {}) {
		t.Fatal("the kernel admitted a task while closing")
	}
	release()
	<-done
	tasks.Wait()
}
