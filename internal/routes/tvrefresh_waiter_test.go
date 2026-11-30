package routes

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

type refreshWaiterContext struct {
	context.Context
	joined chan struct{}
	once   sync.Once
}

func (c *refreshWaiterContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.joined) })
	return c.Context.Done()
}

func TestRefreshWaiterSurvivesFirstRequestDisconnect(t *testing.T) {
	providerEntered := make(chan struct{})
	var refreshes atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt := refreshes.Add(1)
		if attempt == 2 {
			close(providerEntered)
			<-r.Context().Done()
			return
		}
		fmt.Fprintf(w, "#EXTM3U\n#EXTINF:-1 tvg-id='station',Channel %d\n/live.m3u8\n", attempt)
	}))
	t.Cleanup(provider.Close)
	env := nodeenv.Options{TV: nodeenv.TV{Playlist: provider.URL, PlaylistDefined: true}}
	f := newFixtureWith(t, env)
	g := newTVRefresh(env)
	refresh := func(ctx context.Context) error {
		return g.refresh(ctx, true, func(work func(*api.Writing) error) error {
			return f.kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				return work(b.As(api.Profile{}))
			})
		})
	}
	if err := refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	var oldGeneration, currentGeneration string
	readGeneration := func(dst *string) {
		t.Helper()
		if err := f.raw.QueryRow("SELECT value FROM settings WHERE key='tv_native_refresh_generation'").Scan(dst); err != nil {
			t.Fatal(err)
		}
	}
	readGeneration(&oldGeneration)
	first, disconnect := context.WithCancel(t.Context())
	defer disconnect()
	firstDone := make(chan error, 1)
	go func() { firstDone <- refresh(first) }()
	select {
	case <-providerEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("second provider request did not start")
	}
	readGeneration(&currentGeneration)
	if currentGeneration != oldGeneration {
		t.Fatal("uncommitted refresh changed the guide generation")
	}

	waiterDone := make(chan error, 2)
	for range 2 {
		waiter := &refreshWaiterContext{Context: t.Context(), joined: make(chan struct{})}
		go func() { waiterDone <- refresh(waiter) }()
		select {
		case <-waiter.joined:
		case <-time.After(5 * time.Second):
			t.Fatal("connected refresh caller did not join the active refresh")
		}
	}
	disconnect()
	if err := <-firstDone; !errors.Is(err, context.Canceled) {
		t.Fatal("disconnected refresh did not cancel", err)
	}
	for range 2 {
		if err := <-waiterDone; err != nil {
			t.Fatalf("a connected refresh request inherited another request's cancellation: %v", err)
		}
	}
	readGeneration(&currentGeneration)
	if currentGeneration == oldGeneration || refreshes.Load() != 3 {
		t.Fatal("connected callers did not share one published replacement", refreshes.Load(), currentGeneration)
	}
}
