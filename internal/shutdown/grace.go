package shutdown

import (
	"context"
	"sync"
	"time"
)

type Grace struct {
	signal context.Context
	cancel context.CancelFunc
	period time.Duration
	once   sync.Once
	end    time.Time
}

type graceKey struct{}

func New(signal context.Context, period time.Duration) *Grace {
	ctx, cancel := context.WithCancel(signal)
	return &Grace{signal: ctx, cancel: cancel, period: period}
}

func (g *Grace) Start() {
	g.Deadline()
	g.cancel()
}

func From(ctx context.Context) *Grace {
	grace, _ := ctx.Value(graceKey{}).(*Grace)
	return grace
}

func (g *Grace) Attach(ctx context.Context) context.Context {
	if g == nil {
		return ctx
	}
	return context.WithValue(ctx, graceKey{}, g)
}

func (g *Grace) Done() <-chan struct{} {
	if g == nil {
		return nil
	}
	return g.signal.Done()
}

func (g *Grace) Deadline() time.Time {
	g.once.Do(func() { g.end = time.Now().Add(g.period) })
	return g.end
}

func (g *Grace) HelperDeadline() time.Time {
	return g.Deadline().Add(-min(3*time.Second, g.period/2))
}

func (g *Grace) ConnectionDeadline() time.Time {
	return g.Deadline().Add(-min(time.Second, g.period/4))
}
