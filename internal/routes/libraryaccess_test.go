package routes

import (
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestLibraryAccessChangesRestrictedProfilesCatalogue(t *testing.T) {
	root := t.TempDir()
	f := newFixtureWith(t, nodeenv.Options{Media: media.Options{MediaRoot: root, PlaybackCacheRoot: root + "-cache", LiveCacheRoot: root + "-live"}})
	seedTVGuide(t, f,
		"UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"INSERT INTO accounts (id,username,name,password) VALUES ('other','other','Other','')",
		"UPDATE profiles SET account_id='other' WHERE id='member'",
		"INSERT INTO device_accounts (device_token,account_id) SELECT device_token,'other' FROM account_sessions WHERE id='session-member'",
		"UPDATE account_sessions SET account_id='other' WHERE id='session-member'",
		"INSERT INTO titles (id,name,age_rating) VALUES ('visible','Visible',10),('old','Old',18)",
	)
	storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime,library_id) VALUES ('file','visible',?,'video/mp4','media')", filepath.Join(root, "visible.mp4"))
	assertCatalogue := func(ids ...string) {
		t.Helper()
		page := decode[cataloguePage](t, f, "/api/catalogue/page", memberToken)
		if !slices.Equal(pageIDs(page), ids) {
			t.Fatalf("catalogue = %v, want %v", pageIDs(page), ids)
		}
	}
	assertCatalogue("visible")
	status, body := f.send(http.MethodPost, "/api/manage/library-access", memberToken, "{}")
	expect(t, status, body, 403, `{"error":"Metadata sources are managed by an unrestricted native server administrator."}`)
	status, body = f.send(http.MethodPost, "/api/manage/library-access", ownerToken, `{"subject":"account","subjectId":"other","libraries":[],"revision":0}`)
	if status != 200 || !strings.Contains(body, `"libraries":[],"origin":"native","revision":1`) {
		t.Fatalf("set %d %s", status, body)
	}
	assertCatalogue()
	status, body = f.send(http.MethodPost, "/api/manage/library-access", ownerToken, `{"subject":"account","subjectId":"other","libraries":null,"revision":0}`)
	expect(t, status, body, 409, `{"error":"This library access changed since you opened it. Review it again."}`)
	status, body = f.send(http.MethodPost, "/api/manage/library-access", ownerToken, `{"subject":"account","subjectId":"other","libraries":null,"revision":1}`)
	if status != 200 || !strings.Contains(body, `"libraries":null,"origin":"native","revision":2`) {
		t.Fatalf("clear %d %s", status, body)
	}
	assertCatalogue("visible")
	var events string
	if err := f.raw.QueryRow("SELECT group_concat(action||':'||coalesce(before,'null')||':'||coalesce(after,'null')) FROM (SELECT * FROM library_access_events ORDER BY rowid)").Scan(&events); err != nil {
		t.Fatal(err)
	}
	if events != "set:null:[],cleared:[]:null" {
		t.Fatalf("events %s", events)
	}
}

func TestLibraryAccessLeavesFrameworkMethodsAndPreflightToEntryRouting(t *testing.T) {
	f := newFixture(t)
	for _, method := range []string{http.MethodOptions, http.MethodPut} {
		status, body := f.send(method, "/api/manage/library-access", ownerToken, "")
		expect(t, status, body, http.StatusTeapot, "")
	}
}
