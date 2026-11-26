package routes

import (
	"context"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func seedTitle(t *testing.T, f *fixture, id string, rating any) {
	t.Helper()
	storetest.Exec(t, f.raw, "INSERT INTO titles (id, name, age_rating) VALUES (?, ?, ?)", id, "Title "+id, rating)
	storetest.Exec(t, f.raw, "INSERT INTO files (id, title_id, path, mime, library_id) VALUES (?, ?, ?, 'video/mp4', 'films')", "file-"+id, id, "/media/"+id+".mp4")
}

type reply struct {
	status int
	body   string
}

func changedBeforeTheWrite(t *testing.T, f *fixture, change []string, method, path, body string) reply {
	t.Helper()
	holder, err := f.raw.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer holder.Close()
	storetest.ExecConn(t, holder, "BEGIN IMMEDIATE")
	for _, statement := range change {
		storetest.ExecConn(t, holder, statement)
	}
	done := make(chan reply, 1)
	go func() {
		status, payload := f.send(method, path, ownerToken, body)
		done <- reply{status, payload}
	}()
	select {
	case early := <-done:
		storetest.ExecConn(t, holder, "ROLLBACK")
		t.Fatalf("the request finished before it reached its write transaction: %d %s", early.status, early.body)
	case <-time.After(300 * time.Millisecond):
	}
	storetest.ExecConn(t, holder, "COMMIT")
	select {
	case got := <-done:
		return got
	case <-time.After(5 * time.Second):
		t.Fatal("the request did not finish after the change committed")
		return reply{}
	}
}

func count(t *testing.T, f *fixture, query string) int {
	t.Helper()
	var n int
	if err := f.raw.QueryRow(query).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestIssueWritesAreAuthorisedInsideTheirTransaction(t *testing.T) {
	f := newFixture(t)
	seedTitle(t, f, "film", 10)
	device := "'" + api.Digest(ownerToken) + "'"
	got := changedBeforeTheWrite(t, f, []string{"UPDATE devices SET active_profile_id=NULL WHERE token=" + device}, "POST", "/api/issues", `{"titleId":"film","category":"other","description":"Something broke"}`)
	expect(t, got.status, got.body, 401, `{"error":"Choose a profile to continue."}`)
	storetest.Exec(t, f.raw, "UPDATE devices SET active_profile_id='owner' WHERE token="+device)
	storetest.Exec(t, f.raw, "INSERT INTO issues (id, profile_id, title_id, category, description) VALUES ('seeded', 'owner', 'film', 'other', 'Seeded report')")
	got = changedBeforeTheWrite(t, f, []string{"DELETE FROM device_accounts WHERE device_token=" + device}, "POST", "/api/issues/seeded", `{"message":"Still broken"}`)
	expect(t, got.status, got.body, 403, `{"error":"This profile is not available on this device."}`)
	if n := count(t, f, "SELECT COUNT(*) FROM issues") + count(t, f, "SELECT COUNT(*) FROM issue_comments") + count(t, f, "SELECT COUNT(*) FROM notifications"); n != 1 {
		t.Fatalf("%d rows were written after access changed", n-1)
	}
}
