package api

import (
	"context"
	"sync"
)

type Tasks struct {
	kernel *Kernel
	mu     sync.Mutex
	closed bool
	active sync.WaitGroup
}

func (k *Kernel) Tasks() *Tasks {
	return &Tasks{kernel: k}
}

func (tasks *Tasks) Go(work func()) bool {
	tasks.mu.Lock()
	defer tasks.mu.Unlock()
	if tasks.closed {
		return false
	}
	tasks.active.Add(1)
	if !tasks.kernel.Go(func(context.Context) {
		defer tasks.active.Done()
		work()
	}) {
		tasks.active.Done()
		return false
	}
	return true
}

func (tasks *Tasks) Wait() {
	tasks.mu.Lock()
	tasks.closed = true
	tasks.mu.Unlock()
	tasks.active.Wait()
}

func (k *Kernel) Context() context.Context {
	return k.life
}

func (k *Kernel) WithCancellation(parent, signal context.Context) (context.Context, context.CancelFunc) {
	ctx, cancel := context.WithCancel(parent)
	if ctx.Err() != nil {
		return ctx, cancel
	}
	if signal.Err() != nil || !k.Go(func(life context.Context) {
		select {
		case <-life.Done():
			cancel()
		case <-signal.Done():
			cancel()
		case <-ctx.Done():
		}
	}) {
		cancel()
	}
	return ctx, cancel
}
