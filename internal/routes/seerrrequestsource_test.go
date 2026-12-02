package routes

import (
	"strings"
	"testing"

	"lantern/internal/jsjson"
)

func TestSeerrSourceRequestParsesOnlyReviewedFacts(t *testing.T) {
	raw, err := jsjson.Parse(`{
		"id": "1234567890", "status": 4, "type": "tv", "is4k": true,
		"createdAt": "2024-06-02T03:04:05+01:00", "updatedAt":"2024-06-02T03:04:05.001Z",
		"media":{"id":10,"tmdbId":11,"tvdbId":12,"imdbId":"incorrect","mediaType":"tv","status":2,"status4k":4},
		"seasons":[{"seasonNumber":2,"status":3},{"seasonNumber":1,"status":1},{"seasonNumber":2,"status":5}],
		"requestedBy":{"id":1,"userType":3,"jellyfinUsername":"shown","username":"person@example.invalid","displayName":"person@example.invalid","jellyfinUserId":"01234567-89ab-cdef-0123-456789abcdef","password":"ignored"},
		"serverId":0,"profileId":null,"rootFolder":"", "languageProfileId":1,"tags":[0,1]
	}`)
	if err != nil {
		t.Fatal(err)
	}
	request := parseSeerrSourceRequest(raw)
	if request == nil {
		t.Fatal("valid Seerr request was refused")
	}
	if request.RequestedBy.Name != "shown" || request.RequestedBy.Username != nil || request.IMDb != nil ||
		request.CreatedAt != "2024-06-02T02:04:05.000Z" || request.Status != "failed" ||
		request.Availability != "partially-available" || request.Quality != "4k" || seerrJSON(request.Seasons) != `[{"season":1,"status":"pending"},{"season":2,"status":"completed"}]` {
		t.Fatalf("unexpected normalized request %s", seerrJSON(request))
	}
	if text := seerrJSON(request); strings.Contains(text, "example.invalid") || strings.Contains(text, "password") {
		t.Fatal("source contact or credential field was retained")
	}
	route := parseSeerrSourceRoute(raw, request.Kind)
	want := `{"v":1,"kind":"series","fields":{"serverId":{"f":"value","v":0},"profileId":{"f":"unset"},"rootFolder":{"f":"unreadable"},"languageProfileId":{"f":"value","v":1},"tags":{"f":"value","v":[0,1]}}}`
	if route.canonical != want || route.state != "malformed" || route.digest != digestText(want) {
		t.Fatalf("unexpected route %#v", route)
	}
}

func TestSeerrInventoryKeepsLegacySourceDates(t *testing.T) {
	for stamp, want := range map[string]string{
		"2024-06-02 03:004:05Z":             "2024-06-02T03:04:05.000Z",
		"2024-06-02 03:04:05 +0000 UTC":     "2024-06-02T03:04:05.000Z",
		"2024-06-02T03:04:05.0010000+0000":  "2024-06-02T03:04:05.001Z",
		"2024-06-02T03:04:05.0010000+01:00": "2024-06-02T02:04:05.001Z",
	} {
		raw := jsjson.NewObject()
		raw.Set("id", float64(1))
		raw.Set("status", float64(2))
		raw.Set("type", "movie")
		raw.Set("createdAt", stamp)
		raw.Set("updatedAt", stamp)
		raw.Set("media", seerrObject("id", float64(10), "tmdbId", float64(391), "mediaType", "movie", "status", float64(2)))
		raw.Set("requestedBy", seerrObject("id", float64(1)))
		request := parseSeerrSourceRequest(raw)
		if request == nil || request.CreatedAt != want || request.UpdatedAt != want {
			t.Errorf("%s normalized to %#v, want %s", stamp, request, want)
		}
	}
}
