package routes

import (
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

func assertInvolvementReply(t *testing.T, path, body, want string) {
	t.Helper()
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, body); err != nil {
		t.Fatal(err)
	}
	if err := conn.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(conn)
	if err != nil || string(got) != want {
		t.Errorf("involvement returned %q (%v), want %q", got, err, want)
	}
}

func TestVODInvolvementSocketReportsPendingLiveAndDrainingWork(t *testing.T) {
	root, err := os.MkdirTemp("", "vod-sock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	path := filepath.Join(root, "private", "involves")
	f := newSessionControlWithPlayback(t, nodeenv.Playback{InvolvementSocket: path})
	for name, mode := range map[string]os.FileMode{filepath.Dir(path): 0700, path: 0600} {
		stat, err := os.Lstat(name)
		if err != nil || stat.Mode().Perm() != mode {
			t.Fatalf("socket path permissions: %v %v", stat, err)
		}
	}
	if second, err := listenForInvolvement(path); err == nil {
		second.Close()
		second.release()
		t.Fatal("second listener replaced the active socket")
	}
	request := func(body, want string) {
		t.Helper()
		assertInvolvementReply(t, path, body, want)
	}
	request(`{"fileIds":["movie"]}`, "no\n")
	request(`{"fileIds":["movie"],"extra":true}`, "")
	request(`{"fileIds":["movie"]} {}`, "")
	m := f.v.manager
	m.mu.Lock()
	m.pending[100] = []playbackTarget{{fileID: "pending", episodeID: "episode"}}
	m.mu.Unlock()
	request(`{"episodeIds":["episode"]}`, "yes\n")
	m.mu.Lock()
	delete(m.pending, 100)
	m.mu.Unlock()
	session := f.session("direct")
	request(`{"fileIds":["movie"]}`, "yes\n")

	pendingIO := &vodOwner{settled: make(chan struct{})}
	m.mu.Lock()
	m.draining[pendingIO] = []playbackTarget{{fileID: "draining"}}
	m.mu.Unlock()
	request(`{"fileIds":["draining"]}`, "yes\n")
	close(pendingIO.settled)
	request(`{"fileIds":["draining"]}`, "no\n")
	if result := f.mutate(session, "stop"); result.Code != 200 {
		t.Fatalf("stop returned %d", result.Code)
	}
	request(`{"fileIds":["movie"]}`, "no\n")
	f.kernel.Close()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("socket survived kernel shutdown: %v", err)
	}
}

func TestVODInvolvementSocketReportsExpiredSessionsUntilTheirReadsClose(t *testing.T) {
	root, err := os.MkdirTemp("", "vod-sock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	path := filepath.Join(root, "private", "involves")
	f := newSessionControlWithPlayback(t, nodeenv.Playback{InvolvementSocket: path})
	session := f.session("direct")
	if response := f.mutate(session, "ownership"); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	read, err := f.v.ownership.admit(func(*api.Claim) error { return nil }, session.owner, false)
	if err != nil {
		t.Fatal(err)
	}
	defer read.done()
	query := `{"fileIds":["movie"]}`
	m := f.v.manager
	func() {
		session.mu.Lock()
		defer session.mu.Unlock()
		m.mu.Lock()
		session.dto.expiresAt = float64(f.kernel.Now() - 1)
		m.mu.Unlock()
		assertInvolvementReply(t, path, query, "yes\n")
	}()
	m.mu.Lock()
	releases := f.v.expireLocked(f.kernel.Now())
	m.mu.Unlock()
	run(releases)
	assertInvolvementReply(t, path, query, "yes\n")
	read.done()
	<-session.owner.settled
	assertInvolvementReply(t, path, query, "no\n")
}

func TestVODInvolvementSocketOnlyReplacesAStaleListener(t *testing.T) {
	root, err := os.MkdirTemp("", "vod-sock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	path := filepath.Join(root, "involves")
	previous, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer previous.Close()
	previous.SetUnlinkOnClose(false)
	if replacement, err := listenForInvolvement(path); err == nil {
		replacement.Close()
		replacement.release()
		t.Fatal("the live listener was replaced")
	}
	if err := previous.Close(); err != nil {
		t.Fatal(err)
	}
	replacement, err := listenForInvolvement(path)
	if err != nil {
		t.Fatal(err)
	}
	replacement.Close()
	replacement.release()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("closed listener did not remove its own socket: %v", err)
	}
}
