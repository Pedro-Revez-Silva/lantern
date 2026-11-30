package frontdoor

import (
	"errors"
	"net/http"
	"sync"
	"testing"
	"time"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestForcedShutdownJoinsTheCancelledHandlerBeforeDatabaseClose(t *testing.T) {
	path := storetest.NewDatabase(t)
	database, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	raw := storetest.Raw(t, path)
	entered, cancelled, allow := make(chan struct{}), make(chan struct{}), make(chan struct{})
	handlerDone := make(chan error, 1)
	release := sync.OnceFunc(func() { close(allow) })
	defer release()
	address, stop, stopped := startServing(t, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		handlerDone <- database.Write(r.Context(), func(tx *store.Tx) error {
			if _, err := tx.Exec(r.Context(), "INSERT INTO settings (key,value) VALUES ('forced-late', '1')"); err != nil {
				return err
			}
			close(entered)
			<-r.Context().Done()
			close(cancelled)
			<-allow
			return nil
		})
	}), 50*time.Millisecond)
	clientDone := make(chan struct{})
	go func() {
		defer close(clientDone)
		response, err := http.Get(address + "/api/preferences")
		if err == nil {
			response.Body.Close()
		}
	}()
	select {
	case <-entered:
	case err := <-handlerDone:
		t.Fatal(err)
	case <-time.After(2 * time.Second):
		t.Fatal("request did not enter its write")
	}
	stop()
	select {
	case <-cancelled:
	case <-time.After(2 * time.Second):
		t.Fatal("the forced shutdown did not cancel the HTTP request")
	}
	select {
	case err := <-stopped:
		if !errors.Is(err, ErrShutdownForced) {
			t.Fatalf("Serve returned %v", err)
		}
		if err := database.Close(); err != nil {
			t.Fatal(err)
		}
		release()
		writeErr := <-handlerDone
		<-clientDone
		var rows int
		if err := raw.QueryRow("SELECT COUNT(*) FROM settings WHERE key='forced-late'").Scan(&rows); err != nil {
			t.Fatal(err)
		}
		t.Fatalf("Serve returned before the cancelled handler settled; write error after database close %v, committed rows %d", writeErr, rows)
	case <-time.After(100 * time.Millisecond):
	}
	release()
	<-handlerDone
	<-clientDone
	if err := <-stopped; !errors.Is(err, ErrShutdownForced) {
		t.Fatalf("Serve returned %v", err)
	}
}
