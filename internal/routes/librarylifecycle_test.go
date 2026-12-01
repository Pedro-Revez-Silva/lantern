package routes

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/store/storetest"
)

func TestLibraryLifecycleSettingsAreReviewedAndKeepStrictAdmission(t *testing.T) {
	f := mediaKeepFixture(t)
	base := "/api/" + libraryLifecyclePath
	call := func(method, path, token, body string) (int, string) {
		return f.send(method, base+"/"+path, token, body)
	}
	status, body := call("POST", "policy-previews", ownerToken, "invalid")
	expect(t, status, body, 403, cleanupError(libraryLifecycleRefusal))
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	status, body = call("POST", "policy-previews", ownerToken, "\xef\xbb\xbf{}")
	expect(t, status, body, 400, cleanupError(libraryLifecycleFields))
	enable, confirmEnable := cleanupReview(t, call, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	other, confirmOther := cleanupReview(t, call, "policy-previews", `{"action":"enable","expectedRevision":0}`)
	status, body = call("POST", "policy-previews/"+enable+"/confirm", ownerToken, confirmEnable)
	enabled := cleanupObject(t, status, body, 200)["policy"].(map[string]any)
	if enabled["state"] != "active" || enabled["revision"] != float64(1) ||
		enabled["strictAdmission"] != true || enabled["localCutover"] != "complete" {
		t.Fatal(body)
	}
	status, body = call("POST", "policy-previews/"+other+"/confirm", ownerToken, confirmOther)
	expect(t, status, body, 409, cleanupError("Library recovery settings changed after this review. Review again."))
	disable, confirmDisable := cleanupReview(t, call, "policy-previews", `{"action":"disable","expectedRevision":1}`)
	status, body = call("POST", "policy-previews/"+disable+"/confirm", ownerToken, confirmDisable)
	policy := cleanupObject(t, status, body, 200)["policy"].(map[string]any)
	if policy["state"] != "off" || policy["strictAdmission"] != true || policy["localCutover"] != "complete" {
		t.Fatal(body)
	}
	status, body = call("POST", "policy-previews/"+enable+"/confirm", ownerToken, confirmEnable)
	replay := cleanupObject(t, status, body, 200)
	if replay["appliedRevision"] != float64(1) || replay["superseded"] != true || replay["replayed"] != true {
		t.Fatal(body)
	}
}

func TestLibraryLifecycleActivationWaitsForBothPlaybackOwners(t *testing.T) {
	f := mediaKeepFixture(t)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	storetest.Exec(t, f.raw, "UPDATE media_lifecycle_policy SET state='draining',revision=1,profile_id='owner',account_id='home' WHERE id='library'")
	services := NewServices(f.env)
	k, c := f.kernel, &services.libraryCleanup
	rawContext, cancelRaw := context.WithCancel(t.Context())
	t.Cleanup(cancelRaw)
	raw := &vodRawRead{ctx: rawContext, cancel: cancelRaw, settled: make(chan struct{})}
	c.vod.raw[raw] = true
	recordingContext, cancelRecording := context.WithCancel(t.Context())
	t.Cleanup(cancelRecording)
	recording := &viewerEntry{ctx: recordingContext, cancel: cancelRecording, settled: make(chan struct{}), reads: 1}
	c.viewers.legacyOwners[recording] = true

	if err := c.refreshPolicy(t.Context(), k); err != nil {
		t.Fatal(err)
	}
	if !c.vod.isStrict() || !c.viewers.isStrict() || c.cutoverState() != "draining" {
		t.Fatal("strict admission was not synchronous")
	}
	state := func() string {
		t.Helper()
		var value string
		if err := f.raw.QueryRow("SELECT state FROM media_lifecycle_policy WHERE id='library'").Scan(&value); err != nil {
			t.Fatal(err)
		}
		return value
	}
	if state() != "draining" || recordingContext.Err() == nil {
		t.Fatal("legacy recording was not stopped, or policy already promoted")
	}
	<-rawContext.Done()
	close(raw.settled)
	if state() != "draining" || c.cutoverState() != "draining" {
		t.Fatal("legacy recording still open")
	}
	close(recording.settled)
	<-c.drained
	if err := c.refreshPolicy(t.Context(), k); err != nil || state() != "active" {
		t.Fatal(state(), err)
	}

	storetest.Exec(t, f.raw, "UPDATE accounts SET is_admin=0 WHERE id='home'")
	if err := c.refreshPolicy(t.Context(), k); err != nil || state() != "paused" {
		t.Fatal(state(), err)
	}
	if count(t, f, "SELECT count(*) FROM media_lifecycle_policy_events WHERE state='paused' AND revision=2 AND reason='administrator-changed'") != 1 {
		t.Fatal(fmt.Sprintf("non-durable pause, state %s", state()))
	}
}

func TestLibraryScanRechecksRetainedInodesAtPublication(t *testing.T) {
	f := mediaKeepFixture(t)
	loadScanBindings(t, f)
	storetest.Exec(t, f.raw, `INSERT INTO files (id,title_id,path,mime,library_id) VALUES
		('old','film','/media/films/old.mp4','video/mp4','films'),
		('unrelated','other','/media/films/unrelated.mp4','video/mp4','films');
		INSERT INTO catalogued_file_identities VALUES ('old','/media/films/old.mp4','10','20','30','40');`)
	commit := scanCommit{
		root:       scanRoot{Library: media.Library{ID: "films", Name: "Films", Kind: "movies"}},
		configured: map[string]bool{"films": true},
		outcome:    scanOutcome{State: "ready"},
		items: []*scanItem{{
			scanLocated: scanLocated{verified: "/media/films/new.mp4", identity: scanIdentity{"10", "20", "30", "40"}},
			id:          "new", title: "film", name: "Keep fixture", mime: "video/mp4",
			probe: scanProbe{ok: true, duration: float64(120)},
		}},
	}
	write := func(work func(scanWriter) error) error {
		return f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error { return work(b) })
	}
	access := scanAccess{kernel: f.kernel, write: write}
	err := commit.publish(access, func(scanWriter) error { return nil }, func() error {
		storetest.Exec(t, f.raw, "INSERT INTO media_file_availability VALUES ('old','pending','operation',1)")
		return nil
	})
	var failure *scanFailure
	if !errors.As(err, &failure) || failure.status != 409 {
		t.Fatalf("publication did not refuse retained inode: %v", err)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='new'", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM files WHERE id='unrelated' AND present=1 AND duration=0", 1)
	scanAssertCount(t, f, "SELECT count(*) FROM catalogued_file_identities", 1)
}
