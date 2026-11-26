package frontdoor

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

func startServing(t *testing.T, handler http.Handler, grace time.Duration) (string, context.CancelFunc, chan error) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	stopped := make(chan error, 1)
	go func() { stopped <- Serve(ctx, NewServer(handler, quietLogger()), listener, grace) }()
	t.Cleanup(cancel)
	return "http://" + listener.Addr().String(), cancel, stopped
}

func TestShutdownLetsInFlightResponsesFinish(t *testing.T) {
	started := make(chan struct{})
	address, stop, stopped := startServing(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		time.Sleep(300 * time.Millisecond)
		_, _ = w.Write([]byte("finished"))
	}), 5*time.Second)
	result := make(chan string, 1)
	go func() {
		response, err := http.Get(address + "/api/library")
		if err != nil {
			result <- err.Error()
			return
		}
		defer response.Body.Close()
		body, _ := io.ReadAll(response.Body)
		result <- string(body)
	}()
	<-started
	stop()
	if got := <-result; got != "finished" {
		t.Fatalf("in-flight response: %q", got)
	}
	select {
	case err := <-stopped:
		if err != nil {
			t.Fatalf("Serve returned %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return after the in-flight response finished")
	}
	if _, err := http.Get(address + "/api/library"); err == nil {
		t.Fatal("the server still accepts connections after shutdown")
	}
}

func TestShutdownCutsRequestsStillRunningAtTheDeadline(t *testing.T) {
	started := make(chan struct{})
	cancelled := make(chan struct{})
	address, stop, stopped := startServing(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
		close(cancelled)
	}), 200*time.Millisecond)
	go func() {
		response, err := http.Get(address + "/api/stream/endless")
		if err == nil {
			_, _ = io.Copy(io.Discard, response.Body)
			response.Body.Close()
		}
	}()
	<-started
	stop()
	select {
	case err := <-stopped:
		if !errors.Is(err, ErrShutdownForced) {
			t.Fatalf("Serve returned %v, want ErrShutdownForced", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return after the shutdown deadline")
	}
	select {
	case <-cancelled:
	case <-time.After(5 * time.Second):
		t.Fatal("the request still running at the deadline was not cancelled")
	}
}
