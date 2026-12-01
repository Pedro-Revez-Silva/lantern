package routes

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

const (
	writeRecording = "11111111111111111111111111111111"
	writeAsset     = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
)

func recordingFixture(t *testing.T) *fixture {
	t.Helper()
	return recordingFixtureWithClock(t, func() time.Time { return time.UnixMilli(now) })
}

func recordingFixtureWithClock(t *testing.T, clock func() time.Time) *fixture {
	t.Helper()
	root := t.TempDir()
	archive := filepath.Join(root, "recordings")
	for _, dir := range []string{filepath.Join(archive, "assets"), filepath.Join(archive, "staging"), filepath.Join(root, "films")} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	identity := "0123456789abcdef0123456789abcdef"
	if err := os.WriteFile(filepath.Join(archive, ".owner"), []byte(`{"format":"lantern-recordings-v1","id":"`+identity+`"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(archive, "assets", writeAsset+".bin"), append([]byte{0x47}, make([]byte, 1000)...), 0o600); err != nil {
		t.Fatal(err)
	}
	f := newFixtureWithClock(t, nodeenv.Options{Media: media.Options{Libraries: `[{"id":"films","name":"Films","path":"` + filepath.Join(root, "films") + `","kind":"movies"}]`, RecordingsRoot: archive, PlaybackCacheRoot: filepath.Join(root, "cache", "vod"), LiveCacheRoot: filepath.Join(root, "cache", "live")}}, clock)
	for _, statement := range []string{
		"INSERT INTO settings VALUES ('recording_storage_id','" + identity + "')",
		"INSERT INTO tv_channels (id,guide_id,name,number,age_rating) VALUES ('ch','g','Channel',1,10)",
		"INSERT INTO dvr_recordings (id,profile_id,channel_id,title,starts_at,ends_at,age_rating,source_key,state,master,created_at,updated_at) VALUES ('" + writeRecording + "','owner','ch','News',1,2,10,'k','complete','#EXTM3U\ntrack/t1',1,1)",
		"INSERT INTO dvr_tracks (id,recording_id,track_index,kind,attributes) VALUES ('t1','" + writeRecording + "',0,'video','{}')",
		"INSERT INTO dvr_fragments (id,track_id,run_id,source_key,asset,duration,created_at) VALUES ('f1','t1','run','s','" + writeAsset + "',6,1)",
	} {
		storetest.Exec(t, f.raw, statement)
	}
	return f
}

func writesOf(t *testing.T, f *fixture, run func()) []string {
	t.Helper()
	var seen []string
	stop := f.store.WatchWrites(func(class store.Durability, table string) {
		kind := "durable"
		if class == store.Ephemeral {
			kind = "ephemeral"
		}
		seen = append(seen, kind+" "+table)
	})
	run()
	stop()
	slices.Sort(seen)
	return slices.Compact(seen)
}

func TestEphemeralRecordingRoutesWriteOnlyTheirListedTables(t *testing.T) {
	f := recordingFixture(t)
	claims := []string{"ephemeral media_claim_resources", "ephemeral media_claims"}
	var viewer string
	cases := []struct {
		name    string
		request func() (int, string)
		allowed []string
	}{
		{"opening a viewer", func() (int, string) {
			status, body := f.send(http.MethodPost, "/api/recordings/"+writeRecording+"/viewer", ownerToken, "{}")
			if at := strings.Index(body, `"id":"`); at >= 0 {
				viewer = body[at+6 : at+38]
			}
			return status, body
		}, claims},
		{"a viewer heartbeat", func() (int, string) {
			return f.send(http.MethodPost, "/api/recordings/"+writeRecording+"/viewer/"+viewer+"/heartbeat", ownerToken, "{}")
		}, claims},
		{"an asset read through the viewer", func() (int, string) {
			return f.send(http.MethodGet, "/api/recordings/"+writeRecording+"/asset/"+writeAsset+"?viewer="+viewer, ownerToken, "")
		}, claims},
		{"a legacy read", func() (int, string) {
			return f.send(http.MethodGet, "/api/recordings/"+writeRecording+"/master.m3u8", ownerToken, "")
		}, claims},
		{"closing the viewer", func() (int, string) {
			return f.send(http.MethodDelete, "/api/recordings/"+writeRecording+"/viewer/"+viewer, ownerToken, "{}")
		}, claims},
		{"saving recording progress", func() (int, string) {
			return f.send(http.MethodPost, "/api/recordings/"+writeRecording+"/progress", ownerToken, `{"position":3}`)
		}, []string{"ephemeral dvr_progress"}},
	}
	for _, c := range cases {
		var status int
		var body string
		got := writesOf(t, f, func() { status, body = c.request() })
		if status >= 400 {
			t.Fatalf("%s answered %d %s", c.name, status, body)
		}
		if len(got) == 0 {
			t.Fatalf("%s wrote nothing; the case no longer exercises its write", c.name)
		}
		for _, write := range got {
			if !slices.Contains(c.allowed, write) {
				t.Errorf("%s wrote %s; its listed tables are %v", c.name, write, c.allowed)
			}
		}
	}
	if got := writesOf(t, f, func() { f.send(http.MethodPost, "/api/preferences", ownerToken, `{"audioRole":"main"}`) }); fmt.Sprint(got) != "[durable profiles]" {
		t.Fatalf("an ordinary write ran as %v, want durable", got)
	}
}

func TestProgressCommitsBeforeReadingResponseEvents(t *testing.T) {
	f := recordingFixture(t)
	storetest.Exec(t, f.raw, "DROP TABLE dvr_events")
	status, body := f.send(http.MethodPost, "/api/recordings/"+writeRecording+"/progress", ownerToken, `{"position":10}`)
	expect(t, status, body, 500, failedRequest)
	var position, duration float64
	if err := f.raw.QueryRow("SELECT position,duration FROM dvr_progress WHERE recording_id=?", writeRecording).Scan(&position, &duration); err != nil || position != 6 || duration != 6 {
		t.Fatalf("progress after the failed event lookup: position=%v duration=%v, error=%v", position, duration, err)
	}
}
