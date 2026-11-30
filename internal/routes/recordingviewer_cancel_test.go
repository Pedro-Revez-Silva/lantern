package routes

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func TestCancellingAViewerRequestRollsBackItsNewClaim(t *testing.T) {
	f := recordingFixture(t)
	storetest.Exec(t, f.raw, `CREATE TABLE review_claim_activity (claim_id TEXT);
		CREATE TRIGGER review_claim_insert AFTER INSERT ON media_claims
		BEGIN INSERT INTO review_claim_activity VALUES (NEW.id); END`)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	stop := f.store.WatchWrites(func(_ store.Durability, table string) {
		if table == "media_claims" {
			cancel()
		}
	})
	defer stop()

	path := "/api/recordings/" + writeRecording + "/viewer"
	request := httptest.NewRequestWithContext(ctx, http.MethodPost, path, strings.NewReader("{}"))
	request.Header.Set("Cookie", "lantern_device="+ownerToken)
	request.Header.Set("X-Lantern-Request", "1")
	handler, claimed := f.router.Claim(request)
	if !claimed {
		t.Fatal("the viewer route was not claimed")
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if ctx.Err() == nil || response.Code == http.StatusCreated {
		t.Fatalf("the request did not cancel before creating a viewer: status %d, context %v", response.Code, ctx.Err())
	}
	if committed := count(t, f, "SELECT COUNT(*) FROM review_claim_activity"); committed != 0 {
		live := count(t, f, "SELECT COUNT(*) FROM media_claims")
		t.Fatalf("the cancelled viewer request committed %d new claims before cleanup, with %d left after handling", committed, live)
	}
}
