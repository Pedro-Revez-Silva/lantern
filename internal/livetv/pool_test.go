package livetv

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPoolSharesPendingBytesAndKeepsTheOtherReaderWhenOneCancels(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	pool := NewPool()
	target, err := url.Parse("http://127.0.0.1/fixture")
	if err != nil {
		t.Fatal(err)
	}
	reader, writer := io.Pipe()
	defer writer.Close()
	var opens atomic.Int64
	gate := make(chan struct{})
	open := func(ctx context.Context) (Result, error) {
		if opens.Add(1) > 1 {
			t.Error("provider was opened more than once")
			return Result{}, io.ErrClosedPipe
		}
		select {
		case <-ctx.Done():
			return Result{}, ctx.Err()
		case <-gate:
		}
		return Result{
			Address: target, Status: 200, Length: 4, Body: reader,
			Headers: http.Header{"Content-Type": {"video/mp4"}},
		}, nil
	}
	resource := Resource{Address: target.String()}
	first, stopFirst := context.WithCancel(ctx)
	defer stopFirst()
	type response struct {
		result Result
		err    error
	}
	got := make(chan response, 2)
	var wait sync.WaitGroup
	for _, subscriber := range []context.Context{first, ctx} {
		wait.Go(func() {
			result, err := pool.Open(subscriber, ctx, "shared", resource, open)
			got <- response{result, err}
		})
	}
	defer wait.Wait()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		pool.mu.Lock()
		readers := pool.readers
		pool.mu.Unlock()
		if readers == 2 {
			break
		}
		select {
		case <-ctx.Done():
			close(gate)
			t.Fatal("both readers did not join")
		case <-ticker.C:
		}
	}
	stopFirst()
	if one := <-got; one.err == nil {
		t.Fatal("cancelled reader received headers")
	}
	close(gate)
	two := <-got
	if two.err != nil {
		t.Fatal(two.err)
	}
	defer two.result.Body.Close()
	wait.Go(func() {
		io.Copy(writer, strings.NewReader("mp4!"))
		writer.Close()
	})
	body, err := io.ReadAll(two.result.Body)
	if err != nil || string(body) != "mp4!" || opens.Load() != 1 {
		t.Fatalf("body = %q, opens = %d, error = %v", body, opens.Load(), err)
	}
}
