package routes

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"

	"lantern/internal/nodeenv"
)

func TestStandaloneBootstrapSeparatesFeatureSupportFromConfiguration(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true, AcquisitionReady: true, JellyfinURL: "http://127.0.0.1"})
	status, body := f.send(http.MethodGet, "/api/bootstrap", "", "")
	var value bootstrapBody
	if status != http.StatusOK || json.Unmarshal([]byte(body), &value) != nil {
		t.Fatalf("bootstrap returned %d %s", status, body)
	}
	if value.Acquisition || !value.JellyfinMigration || value.Capabilities != (serverCapabilities{}) {
		t.Fatalf("bootstrap offered unsupported features: %s", body)
	}
	if !strings.Contains(body, `"capabilities":{"acquisition":false,"completedDownloadReview":false,"mediaProtection":false,"libraryLifecycle":false,"recordingLifecycle":false,"jellyfinMigration":false,"jellyfinOrganisation":false,"seerrMigration":false,"historyImport":false}`) {
		t.Fatalf("bootstrap omitted the feature contract: %s", body)
	}
}

func TestStandaloneGroupsIncludeAppleApp(t *testing.T) {
	app := NewAppleApp(AppleOptions{PublicOrigin: appleTestOrigin})
	groups := StandaloneGroups(app.Routes())
	if !slices.Contains(groups, AppleAppGroup) {
		t.Fatalf("standalone groups %v omit %s", groups, AppleAppGroup)
	}
}

func TestStandaloneAdvertisesCompletedDownloadReviewSeparately(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true, NativeDownloadReview: true})
	status, body := f.send(http.MethodGet, "/api/bootstrap", "", "")
	if status != http.StatusOK || !strings.Contains(body, `"acquisition":false,"completedDownloadReview":true`) {
		t.Fatalf("bootstrap returned %d %s", status, body)
	}
}

func TestStandalonePlaybackFromAnEarlierRuntimeHasExpired(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{Standalone: true})
	id := strings.Repeat("a", 32)
	cases := []struct {
		method, path, body string
		code               int
		message            string
	}{
		{http.MethodGet, "/api/playback/" + id + "/master.m3u8", "", 404, messageVodGone},
		{http.MethodPost, "/api/playback/" + id + "/ownership", "{}", 404, messageVodGone},
		{http.MethodPost, "/api/playback/" + id + "/heartbeat?x=1", "{}", 400, "Playback ownership requests do not accept query parameters."},
		{http.MethodPost, "/api/tv/session/" + id, "", 410, liveExpired},
		{http.MethodGet, "/api/tv/stream/tv-example?resource=retired", "", 410, liveExpired},
		{http.MethodPost, "/api/tv/catchup/session/" + id, "{}", 410, catchupEnded},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			status, body := f.send(tc.method, tc.path, ownerToken, tc.body)
			expect(t, status, body, tc.code, `{"error":"`+tc.message+`"}`)
		})
	}
}

func TestRecordingCursorAcceptsNodeBase64Forms(t *testing.T) {
	raw := base64.RawURLEncoding.EncodeToString([]byte(`{"at":1,"id":"0123456789abcdef0123456789abcdef","scope":"fixture"}`))
	for _, form := range []string{raw, raw[:2] + "!\t" + raw[2:], raw + "==ignored", "\u0100" + raw} {
		at, id, err := recordingCursor(form, "fixture")
		if err != nil || at != 1 || id != "0123456789abcdef0123456789abcdef" {
			t.Fatalf("invalid cursor round trip: %v %q %v", at, id, err)
		}
	}
}
