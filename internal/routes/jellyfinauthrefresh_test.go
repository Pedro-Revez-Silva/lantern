package routes

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func expireCompatAPIKeySoon(t *testing.T, f *compatFixture) {
	t.Helper()
	storetest.Exec(t, f.db, "UPDATE jellyfin_compat_devices SET kind='api-key',last_seen_at=0")
	storetest.Exec(t, f.db, "UPDATE devices SET expires_at=?", now+86400000)
	storetest.Exec(t, f.db, "UPDATE account_sessions SET expires_at=?,last_seen_at=0", now+86400000)
}

func compatKeyRenewed(t *testing.T, f *compatFixture) bool {
	t.Helper()
	var deviceExpiry, grantExpiry, grantSeen, seen int64
	err := f.db.QueryRow(`SELECT d.expires_at,s.expires_at,s.last_seen_at,c.last_seen_at
		FROM jellyfin_compat_devices c JOIN devices d ON d.token=c.device_token
		JOIN account_sessions s ON s.device_token=d.token AND s.account_id=c.account_id`).
		Scan(&deviceExpiry, &grantExpiry, &grantSeen, &seen)
	if err != nil {
		t.Fatal(err)
	}
	return deviceExpiry == now+sessionDuration && grantExpiry == now+sessionDuration && grantSeen == now && seen == now
}

func TestJellyfinNativeRequestsRenewLiveAPIKeys(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, "INSERT INTO titles(id,name,kind,age_rating,poster) VALUES ('film','Film','movie',7,?)",
		"/api/artwork/film/poster/"+strings.Repeat("a", 32))
	addCompatMediaFile(t, f, root, "kids", "file", "film", nil)
	storetest.Exec(t, f.db, "INSERT INTO settings (key,value) VALUES ('jellyfin-compat:signing-key','fixture-signing-key')")
	storetest.Exec(t, f.db, "CREATE TABLE artwork_blobs (sha256 TEXT PRIMARY KEY, mime TEXT, size INTEGER, bytes BLOB)")
	storetest.Exec(t, f.db, "CREATE TABLE title_artwork (title_id TEXT, slot TEXT, sha256 TEXT)")
	storetest.Exec(t, f.db, "INSERT INTO artwork_blobs VALUES (?,'image/png',1,x'00')", strings.Repeat("a", 64))
	storetest.Exec(t, f.db, "INSERT INTO title_artwork VALUES ('film','poster',?)", strings.Repeat("a", 64))
	alias := jellyfinTestAlias(t, f, "movie", "film")
	detail := f.send("GET", "/Items/"+alias+"?Fields=Overview", jellyfinTestToken, "")
	var item struct{ ImageTags map[string]string }
	if err := json.Unmarshal(detail.Body.Bytes(), &item); err != nil || detail.Code != 200 || item.ImageTags["Primary"] == "" {
		t.Fatalf("image tag fixture: %d %s (%v)", detail.Code, detail.Body.String(), err)
	}
	for _, tc := range []struct {
		method, path, token string
		status              int
		renew               bool
	}{
		{"GET", "/Items?Recursive=true", jellyfinTestToken, 200, true},
		{"GET", "/Items/" + alias + "/Images/Primary", jellyfinTestToken, 200, true},
		{"GET", "/Items/" + alias + "/Images/Primary?tag=" + item.ImageTags["Primary"], "", 200, false},
		{"POST", "/Sessions/Capabilities", jellyfinTestToken, 204, true},
		{"POST", "/UserFavoriteItems/" + alias, jellyfinTestToken, 200, true},
	} {
		t.Run(tc.path, func(t *testing.T) {
			expireCompatAPIKeySoon(t, f)
			got := f.send(tc.method, tc.path, tc.token, "")
			if got.Code != tc.status {
				t.Fatalf("got %d %s, want %d", got.Code, got.Body.String(), tc.status)
			}
			if renewed := compatKeyRenewed(t, f); renewed != tc.renew {
				t.Errorf("renewed = %v, want %v", renewed, tc.renew)
			}
		})
	}
}

func TestJellyfinCatalogueRenewalRechecksTheLiveKeyInsideTheWrite(t *testing.T) {
	f := newCompatFixture(t)
	expireCompatAPIKeySoon(t, f)
	rec := compatWriteRace(t, f, "UPDATE profiles SET disabled=1 WHERE id='viewer'", func() *httptest.ResponseRecorder {
		return f.send("GET", "/Items?Recursive=true", jellyfinTestToken, "")
	})
	if rec.Code != 401 || compatKeyRenewed(t, f) {
		t.Errorf("revoked key's renewal: %d %s", rec.Code, rec.Body.String())
	}
	var expires int64
	if err := f.db.QueryRow("SELECT expires_at FROM devices WHERE token=?", api.Digest(jellyfinTestToken)).Scan(&expires); err != nil || expires != now+86400000 {
		t.Errorf("device expiry = %d (%v)", expires, err)
	}
}

func TestJellyfinQuickConnectApprovalRenewsLiveAPIKey(t *testing.T) {
	f := newCompatFixture(t)
	expireCompatAPIKeySoon(t, f)
	started := f.send("POST", "/QuickConnect/Initiate", "", "")
	var pending struct{ Code string }
	if err := json.Unmarshal(started.Body.Bytes(), &pending); started.Code != 200 || err != nil || len(pending.Code) != 6 {
		t.Fatalf("initiate: %d (%v)", started.Code, err)
	}
	path := "/QuickConnect/Authorize?Code=" + pending.Code
	rejected := httptest.NewRequest("POST", path, nil)
	rejected.Header.Set("X-Emby-Token", jellyfinTestToken)
	rejected.Header.Set("X-Lantern-Quick-Connect", "different-app")
	rec := httptest.NewRecorder()
	routeForTest(f.router).ServeHTTP(rec, rejected)
	if rec.Code != 409 || compatKeyRenewed(t, f) {
		t.Fatalf("mismatched approval: %d %s", rec.Code, rec.Body.String())
	}
	if got := f.send("POST", path, jellyfinTestToken, ""); got.Code != 200 || got.Body.String() != "true" {
		t.Fatalf("approval: %d %s", got.Code, got.Body.String())
	}
	if !compatKeyRenewed(t, f) {
		t.Fatal("approval did not renew the API key's device and account grant and refresh their activity")
	}
}
