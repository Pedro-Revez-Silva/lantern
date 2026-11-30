package routes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"

	"lantern/internal/jsdate"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
)

func TestReviewedCatchupUsesBoundGuideEvidenceAndOneTuner(t *testing.T) {
	iso := func(value int64) string {
		t.Helper()
		text, err := jsdate.ISOString(float64(value))
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	start, end := now-3_600_000, now-1_800_000
	channel := liveChannel("family", "Family")
	var providerURL string
	var archiveReads atomic.Int64
	media := bytes.Repeat(append([]byte{0x47, 0, 0, 0x10}, make([]byte, 184)...), 4)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			fmt.Fprintf(w, `#EXTM3U
#EXTINF:-1 tvg-id="family" catchup="default" catchup-source="%s/archive.m3u8?at={utc}&length={duration}" catchup-days="1",Family
%s/live.m3u8
`, providerURL, providerURL)
		case "/archive.m3u8":
			archiveReads.Add(1)
			if r.URL.Query().Get("at") != strconv.FormatInt(start/1000, 10) {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", playlistType)
			fmt.Fprintf(w, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:%s\n#EXTINF:2,\narchive.ts\n#EXT-X-ENDLIST\n", iso(start))
		case "/archive.ts":
			if r.Header.Get("Range") != "" {
				http.Error(w, "unexpected provider range", 500)
				return
			}
			w.Header().Set("Content-Type", "video/mp2t")
			w.Write(media)
		case "/live.m3u8":
			io.WriteString(w, "#EXTM3U\n#EXTINF:1,\nlive.ts\n")
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(provider.Close)
	providerURL = provider.URL
	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: providerURL + "/channels", PlaylistDefined: true, Guide: providerURL + "/guide", GuideDefined: true,
		TunerOwner: "lanternd", Tuners: "1", Catchup: "reviewed",
	}}
	f := newFixtureWith(t, env)
	refresh := newTVRefresh(env)
	_, catalog, err := refresh.loadPlaylist(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	item := catalog.channels[channel]
	parsed, ok := livetv.ParseCatchup(catalog.catchups[channel], item.URL.String())
	if !ok {
		t.Fatal("invalid fixture declaration")
	}
	source := digestText(refresh.signature + ":" + item.URL.String())
	binding := hashCatchup([]any{"tv-catchup-v1", channel, source, parsed.Binding(), refresh.keys.guideKey, "auto", "family"})
	seedTVGuide(t, f,
		"UPDATE accounts SET age_limit=NULL WHERE id='home'",
		"INSERT INTO tv_guide_channels (id,name) VALUES ('family','Fixture')",
		"INSERT INTO settings VALUES ('tv_guide_source','"+refresh.keys.guideKey+"')",
		"INSERT INTO settings VALUES ('tv_playback_catalog_revision','"+catalog.revision+"')",
		"INSERT INTO settings VALUES ('tv_catchup_catalog_revision','"+catalog.catchupRevision+"')",
	)
	insert := func(statement string, args ...any) {
		t.Helper()
		if _, err := f.raw.Exec(statement, args...); err != nil {
			t.Fatal(err)
		}
	}
	insert("INSERT INTO tv_channels (id,guide_id,name,number,age_rating,source_key) VALUES (?,?,?,1,6,?)",
		channel, "family", "Family", refresh.keys.playlistKey)
	insert("INSERT INTO tv_programmes (id,channel_id,title,description,starts_at,ends_at) VALUES ('past',?,'Past programme','A reviewed programme',?,?)",
		channel, iso(start), iso(end))
	insert("INSERT INTO tv_programme_declared_ends VALUES ('past',?)", iso(end))
	insert("INSERT INTO tv_programme_ratings VALUES ('past',?)", `[{"system":"age","value":"6"}]`)
	liveRouter(t, f, true, nil)
	call := func(method, path, device, data string, want int) string {
		t.Helper()
		got, raw := f.send(method, path, device, data)
		if got != want {
			t.Fatalf("%s %s: %d %s, want %d", method, path, got, raw, want)
		}
		return raw
	}
	manage := "/api/manage/tv-catchup"
	call("GET", manage, memberToken, "", 403)
	call("GET", manage+"//reviews/"+newID(), ownerToken, "", 404)
	call("GET", manage+"///", ownerToken, "", 404)
	management := call("GET", manage, ownerToken, "", 200)
	if !strings.Contains(management, binding[:32]) || strings.Contains(management, providerURL) || archiveReads.Load() != 0 {
		t.Fatal(management)
	}
	call("POST", manage+"/reviews", ownerToken, fmt.Sprintf(`{"channelId":%q,"revision":%q,"windowHours":25}`, channel, binding[:32]), 409)
	previewBody := fmt.Sprintf(`{"channelId":%q,"revision":%q,"windowHours":24}`, channel, binding[:32])
	var preview catchupReviewDTO
	create := func() string {
		data := call("POST", manage+"/reviews", ownerToken, previewBody, 201)
		if err := json.Unmarshal([]byte(data), &preview); err != nil || preview.State != "pending" || len(preview.Facts) != 8 {
			t.Fatal(err, data)
		}
		return manage + "/reviews/" + preview.ID.(string)
	}
	cancelling := create()
	call("POST", cancelling+"/cancel", ownerToken, "{}", 200)
	call("POST", cancelling+"/cancel", ownerToken, "{}", 200)
	call("POST", cancelling+"/confirm", ownerToken, "{}", 409)
	review := create()
	pending := call("GET", review, ownerToken, "", 200)
	if !strings.Contains(pending, `"facts":[]`) {
		t.Fatal(pending)
	}
	approved := call("POST", review+"/confirm", ownerToken, "{}", 200)
	replayed := call("POST", review+"/confirm", ownerToken, "{}", 200)
	if replayed != approved || archiveReads.Load() != 0 {
		t.Fatal(approved, replayed)
	}
	for _, device := range []string{ownerToken, memberToken} {
		got := call("GET", "/api/tv/catchup/"+channel, device, "", 200)
		if !strings.Contains(got, `"available":true`) || !strings.Contains(got, `"playable":true`) {
			t.Fatal(got)
		}
	}
	input := fmt.Sprintf(`{"channelId":%q,"programmeId":"past"}`, channel)
	raw := call("POST", "/api/tv/catchup/playback", memberToken, input, 200)
	var lease catchupLeaseDTO
	if err := json.Unmarshal([]byte(raw), &lease); err != nil || lease.Alignment != "verified" || lease.Duration != 2 || lease.Profile != "member" {
		t.Fatal(raw, err)
	}
	call("POST", "/api/tv/playback/"+channel, ownerToken, "", 409)
	call("POST", "/api/tv/catchup/session/"+lease.ID, ownerToken, `{}`, 403)
	call("POST", "/api/tv/catchup/session/"+lease.ID, memberToken, `{}`, 200)
	playlist := call("GET", lease.StreamURL, memberToken, "", 200)
	if strings.Contains(playlist, providerURL) || !strings.Contains(playlist, "#EXT-X-ENDLIST") {
		t.Fatal(playlist)
	}
	var resource string
	for line := range strings.SplitSeq(playlist, "\n") {
		if strings.HasPrefix(line, "/api/") {
			resource = line
		}
	}
	if resource == "" {
		t.Fatal(playlist)
	}
	request, err := http.NewRequest("GET", f.server.URL+resource, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Cookie", "lantern_device="+memberToken)
	request.Header.Set("Range", "bytes=188-375")
	resp, err := f.server.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(resp.Body)
	resp.Body.Close()
	if err != nil || resp.StatusCode != 206 || !bytes.Equal(body, media[188:376]) ||
		resp.Header.Get("Content-Range") != "bytes 188-375/752" {
		t.Fatal(resp.Status, resp.Header, err)
	}
	call("HEAD", resource, memberToken, "", 200)
	if archiveReads.Load() != 1 {
		t.Fatalf("reopened the frozen archive %d times", archiveReads.Load())
	}
	insert("UPDATE tv_programmes SET title='Corrected' WHERE id='past'")
	call("GET", resource, memberToken, "", 409)
	call("GET", resource, memberToken, "", 410)
	call("DELETE", "/api/tv/catchup/session/"+lease.ID, memberToken, "", 200)
	insert("UPDATE accounts SET is_admin=0 WHERE id='home'")
	list := call("GET", "/api/tv/catchup/"+channel, ownerToken, "", 200)
	if !strings.Contains(list, `"reason":"paused"`) {
		t.Fatal(list)
	}
	var eventCount int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM tv_catchup_events WHERE kind='paused'").Scan(&eventCount); err != nil || eventCount != 1 {
		t.Fatal(eventCount, err)
	}
}
