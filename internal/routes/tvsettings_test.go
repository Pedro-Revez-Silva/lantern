package routes

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/nodeenv"
)

func TestTVManagementRevisionsAndMutations(t *testing.T) {
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/channels":
			io.WriteString(w, "#EXTM3U\n#EXTINF:-1 tvg-id='family',Family TV\n/live.ts")
		case "/guide":
			io.WriteString(w, `<tv><channel id="family"/><channel id="other"/>
				<programme channel="family" start="20261118123000" stop="20261119003000">
				<title>Family show</title><rating system="age"><value>6+</value></rating></programme>
				<programme channel="other" start="20261118123000" stop="20261119003000">
				<title>Otherwise mapped</title></programme></tv>`)
		default:
			t.Errorf("provider opened a media URL %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer provider.Close()

	env := nodeenv.Options{TV: nodeenv.TV{
		Playlist: provider.URL + "/channels", PlaylistDefined: true, Guide: provider.URL + "/guide", GuideDefined: true,
		TVDVROwner: "lanternd", Tuners: "3", VideoMode: "copy", TimeshiftMinutes: "5", CacheMB: "128",
	}}
	f := newFixtureWith(t, env)
	id := "tv-" + digestText("family:Family TV")[:24]
	seedTVGuide(t, f, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	router, _, err := api.NewRouter(t.Context(), f.kernel, All(env), api.Selection{Groups: []string{TVRefreshGroup}})
	if err != nil || len(router.Waiting()) != 0 {
		t.Fatal(router.Waiting(), err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		handler, ok := router.Claim(r)
		if !ok {
			w.WriteHeader(418)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	defer server.Close()
	f.server = server
	check := func(method, path, token, body string, expected int) string {
		t.Helper()
		code, response := f.send(method, "/api/"+path, token, body)
		if code != expected {
			t.Fatalf("%s %s = %d, want %d: %s", method, path, code, expected, response)
		}
		return response
	}
	check("GET", "tv/manage", memberToken, "", 403)
	reply := check("GET", "tv/manage?q=family", ownerToken, "", 200)
	var management struct {
		SourceRevision string       `json:"sourceRevision"`
		Total          int          `json:"total"`
		Tuners         tvTunerStats `json:"tuners"`
	}
	if err := json.Unmarshal([]byte(reply), &management); err != nil || !tvRevisionID.MatchString(management.SourceRevision) ||
		management.Total != 1 || management.Tuners.Limit != 3 || management.Tuners.VideoMode != "copy" || management.Tuners.Timeshift.MaximumSeconds != 300 {
		t.Fatal(reply, err)
	}
	revision := management.SourceRevision
	check("PATCH", "tv/channel/"+id, ownerToken, `{"ageRating":6,"classificationRevision":"`+strings.Repeat("0", 32)+`"}`, 409)
	check("PATCH", "tv/channel/"+id, ownerToken, `{"ageRating":6}`, 200)
	check("POST", "tv/favorite/"+id, memberToken, `{"favorite":true}`, 200)
	reply = check("GET", "tv?favorite=true", memberToken, "", 200)
	if !strings.Contains(reply, id) {
		t.Fatal(reply)
	}
	check("POST", "tv/manage/mapping", ownerToken,
		`{"channelId":"`+id+`","mode":"manual","guideId":"missing","reason":"test mapping","sourceRevision":"`+revision+`"}`, 409)
	check("POST", "tv/manage/rating", ownerToken,
		`{"system":" age ","value":" 6+ ","age":18,"reason":" test rating ","sourceRevision":"`+revision+`"}`, 200)
	reply = check("GET", "tv/channel/"+id, memberToken, "", 200)
	if !strings.Contains(reply, "Restricted programme") || strings.Contains(reply, "Family show") {
		t.Fatal(reply)
	}
	check("POST", "tv/manage/mapping/unused", ownerToken,
		`{"channelId":"`+id+`","mode":"manual","guideId":"other","reason":"test mapping","sourceRevision":"`+revision+`"}`, 200)
	reply = check("GET", "tv/manage", ownerToken, "", 200)
	if !strings.Contains(reply, `"mode":"manual","guideId":"other"`) || !strings.Contains(reply, `"kind":"rating-rule"`) ||
		!strings.Contains(reply, `"value":"6+","age":18,"reason":"test rating"`) {
		t.Fatal(reply)
	}
	check("POST", "tv/favorite/"+id, memberToken, `{"favorite":false}`, 200)
	reply = check("GET", "tv?favorite=true", memberToken, "", 200)
	if !strings.Contains(reply, `"channels":[]`) {
		t.Fatal(reply)
	}
}
