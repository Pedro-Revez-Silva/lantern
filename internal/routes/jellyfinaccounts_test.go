package routes

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func TestJellyfinQuickConnectConsumesAnApprovalOnce(t *testing.T) {
	f := newCompatFixture(t)

	started := f.send("POST", "/QuickConnect/Initiate", "", "")
	var pending struct{ Code, Secret string }
	if err := json.Unmarshal(started.Body.Bytes(), &pending); err != nil || started.Code != 200 || len(pending.Code) != 6 || len(pending.Secret) != 64 {
		t.Fatalf("initiate: %d (%v)", started.Code, err)
	}
	body := fmt.Sprintf(`{"Secret":%q}`, pending.Secret)
	if got := f.send("POST", "/Users/AuthenticateWithQuickConnect", "", body); got.Code != 401 {
		t.Fatalf("pending: %d %s", got.Code, got.Body.String())
	}
	raw := strings.Repeat("e", 64)
	device := api.Digest(raw)
	storetest.Exec(t, f.db, "INSERT INTO devices (token,active_profile_id,expires_at) VALUES (?,'viewer',?)", device, now+600000)
	storetest.Exec(t, f.db, "INSERT INTO device_accounts (device_token,account_id) VALUES (?,'home')", device)
	storetest.Exec(t, f.db, "INSERT INTO account_sessions (id,device_token,account_id,created_at,last_seen_at,expires_at) VALUES ('pending-grant',?,'home',?,?,?)", device, now, now, now+600000)
	send := func(method, binding string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/QuickConnect/Authorize?Code="+pending.Code, nil)
		r.Header.Set("X-Lantern-Request", "1")
		r.Header.Set("X-Lantern-Profile", "viewer")
		r.Header.Set("X-Lantern-Quick-Connect", binding)
		r.AddCookie(&http.Cookie{Name: "lantern_device", Value: raw})
		rec := httptest.NewRecorder()
		routeForTest(f.router).ServeHTTP(rec, r)
		return rec
	}
	preview := send("GET", "")
	var approval struct{ Binding, ProfileId string }
	if err := json.Unmarshal(preview.Body.Bytes(), &approval); err != nil || preview.Code != 200 || approval.ProfileId != "viewer" || len(approval.Binding) != 32 {
		t.Fatalf("preview: %d (%v)", preview.Code, err)
	}
	if got := send("POST", "wrong"); got.Code != 409 {
		t.Fatalf("changed approval: %d %s", got.Code, got.Body.String())
	}
	if got := send("POST", approval.Binding); got.Code != 200 || got.Body.String() != "true" {
		t.Fatalf("approve: %d %s", got.Code, got.Body.String())
	}
	var requests sync.WaitGroup
	statuses := make(chan int, 2)
	for range 2 {
		requests.Go(func() { statuses <- f.send("POST", "/Users/AuthenticateWithQuickConnect", "", body).Code })
	}
	requests.Wait()
	close(statuses)
	counts := map[int]int{}
	for code := range statuses {
		counts[code]++
	}
	if counts[200] != 1 || counts[404] != 1 {
		t.Fatalf("exchange statuses: %v", counts)
	}
}

func TestJellyfinKeysAreRevealedOnlyToTheirCreatorAndRevoked(t *testing.T) {
	f := newCompatFixture(t)
	storetest.Exec(t, f.db, "UPDATE accounts SET is_admin=1 WHERE id='home'")
	if got := f.send("POST", "/Auth/Keys?App=Parity", jellyfinTestToken, ""); got.Code != 204 {
		t.Fatalf("create: %d %s", got.Code, got.Body.String())
	}
	list := func(token string) string {
		t.Helper()
		r := f.send("GET", "/Auth/Keys", token, "")
		var body struct {
			Items []struct{ AccessToken, AppName string }
		}
		if err := json.Unmarshal(r.Body.Bytes(), &body); err != nil || r.Code != 200 || len(body.Items) != 1 || body.Items[0].AppName != "Parity" {
			t.Fatalf("list: %d (%v)", r.Code, err)
		}
		return body.Items[0].AccessToken
	}
	token := list(jellyfinTestToken)
	if !jellyfinGUID.MatchString(token) || list(token) != "" {
		t.Fatal("reveal did not stay with the creator")
	}
	if got := f.send("DELETE", "/Auth/Keys/"+token+"/trailing", jellyfinTestToken, ""); got.Code != 204 {
		t.Fatalf("revoke: %d %s", got.Code, got.Body.String())
	}
	if got := f.send("GET", "/Users/Me", token, ""); got.Code != 401 {
		t.Fatalf("revoked key: %d", got.Code)
	}
}
