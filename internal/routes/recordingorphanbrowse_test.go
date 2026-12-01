package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/recordingcleanup"
	"lantern/internal/store/storetest"
)

func TestRecordingOrphanBrowsePagesReplayAndArchiveBinding(t *testing.T) {
	f, services, _ := cleanupFixture(t)
	t.Cleanup(services.cleanup.browses.close)
	root := f.env.Media.RecordingsRoot
	assets := filepath.Join(root, "assets")
	for i := range 513 {
		if err := os.WriteFile(filepath.Join(assets, fmt.Sprintf("ignored-%03d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	sentinel := filepath.Join(root, "sentinel")
	if err := os.WriteFile(sentinel, []byte("unrelated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sentinel, filepath.Join(assets, strings.Repeat("b", 64)+".bin")); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(sentinel, filepath.Join(assets, strings.Repeat("c", 64)+".bin")); err != nil {
		t.Fatal(err)
	}
	send := func(token, query string) (int, string) {
		return f.send("GET", "/api/"+orphanCandidatesPath+query, token, "")
	}
	status, body := send(memberToken, "?invalid=garbage")
	expect(t, status, body, 403, cleanupError(recordingCleanupRefusal))
	status, body = send(ownerToken, "?cursor=bad")
	expect(t, status, body, 400, cleanupError("Archive browsing takes only a cursor from the previous page."))

	const identity = "0123456789abcdef0123456789abcdef"
	lock, err := recordingcleanup.LockArchive(root, identity, true)
	if err != nil {
		t.Fatal(err)
	}
	status, body = send(ownerToken, "")
	lock.Close()
	expect(t, status, body, 409, cleanupError("The recording archive is being maintained. Try again after it finishes."))

	status, body = send(ownerToken, "")
	first := cleanupObject(t, status, body, 200)
	next := first["next"].(string)
	if first["cursor"] != nil || first["page"] != float64(1) || first["counts"].(map[string]any)["examined"] != float64(256) {
		t.Fatal(body)
	}
	status, body = send(ownerToken, "?cursor="+next)
	second := cleanupObject(t, status, body, 200)
	lastToken := second["next"].(string)
	status, body = send(ownerToken, "?cursor="+next)
	replay := cleanupObject(t, status, body, 200)
	if replay["replayed"] != true || replay["page"] != float64(2) || replay["next"] != lastToken ||
		replay["checkedAt"] != second["checkedAt"] {
		t.Fatal(body)
	}
	status, body = send(ownerToken, "?cursor="+lastToken)
	last := cleanupObject(t, status, body, 200)
	if last["next"] != nil || last["page"] != float64(3) {
		t.Fatal(body)
	}
	status, body = send(ownerToken, "?cursor="+next)
	expect(t, status, body, 410, cleanupError(orphanBrowseGone))
	if err := os.Rename(assets, assets+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(assets, 0o700); err != nil {
		t.Fatal(err)
	}
	status, body = send(ownerToken, "?cursor="+lastToken)
	expect(t, status, body, 410, cleanupError(orphanBrowseChanged))
	status, body = send(ownerToken, "?cursor="+lastToken)
	expect(t, status, body, 410, cleanupError(orphanBrowseGone))
	data, err := os.ReadFile(sentinel)
	if err != nil || string(data) != "unrelated" {
		t.Fatal(string(data), err)
	}
}

func TestRecordingOrphanBrowseOwnsNoDurableState(t *testing.T) {
	f, services, _ := cleanupFixture(t)
	t.Cleanup(services.cleanup.browses.close)
	assets := filepath.Join(f.env.Media.RecordingsRoot, "assets")
	for i := range 256 {
		if err := os.WriteFile(filepath.Join(assets, fmt.Sprintf("unrecognized-%03d", i)), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	url := "/api/" + orphanCandidatesPath
	written := writesOf(t, f, func() {
		status, body := f.send("GET", url, ownerToken, "")
		first := cleanupObject(t, status, body, 200)
		for range 2 {
			status, body = f.send("GET", url, ownerToken, "")
			cleanupObject(t, status, body, 200)
		}
		status, body = f.send("GET", url+"?cursor="+first["next"].(string), ownerToken, "")
		expect(t, status, body, 410, cleanupError(orphanBrowseGone))
	})
	if len(written) != 0 {
		t.Fatal(written)
	}
	storetest.Exec(t, f.raw, "DELETE FROM settings WHERE key='recording_storage_id'")
	status, body := f.send("GET", url, ownerToken, "")
	expect(t, status, body, 503, cleanupError("Recording archive identity is unavailable."))
	services.cleanup.browses.close()
	status, body = f.send("GET", url, ownerToken, "")
	expect(t, status, body, 503, cleanupError("This server is shutting down."))
}
