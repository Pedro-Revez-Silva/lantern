package routes

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

func TestAcquisitionPolicyAndProwlarrSearch(t *testing.T) {
	f, _ := newCombinedReviewFixture(t)
	seedTVGuide(t, f, "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('film','1917','movie',2019,14)")
	indexer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.RequestURI() {
		case "/index/api/v1/indexer":
			fmt.Fprint(w, `[{"id":7,"protocol":"torrent","name":"Fixture","enable":true}]`)
		case "/index/api/v1/search?query=1917+2019&type=search&limit=100":
			fmt.Fprint(w, `[{"title":"1917.2019.1080p.English","protocol":"torrent","indexerId":7,"size":150,"seeders":5}]`)
		default:
			t.Errorf("unexpected indexer request %s", r.URL.RequestURI())
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(indexer.Close)
	env := f.env
	env.ProwlarrURL, env.ProwlarrKey = indexer.URL+"/index/", "fixture"
	acquisition := newAcquisition(env)
	router, _, err := api.NewRouter(t.Context(), f.kernel, acquisition.routes(), api.Selection{Groups: []string{AcquisitionGroup}})
	if err != nil {
		t.Fatal(err)
	}
	base := "/api/acquisition/film"
	metadataCall(t, router, http.MethodGet, base, memberToken, "", 403)
	result := metadataCall(t, router, http.MethodPost, base+"/policy", ownerToken,
		`{"audioMode":"auto","originalLanguage":" EN ","minHeight":720,"maxHeight":1080,"note":" review "}`, 200)
	policy := result.(*jsjson.Object)
	signature, _ := policy.Get("signature")
	if signature != digestText(`{"mode":"auto","audio":"original","originalLanguage":"en","minHeight":720,"maxHeight":1080,"reasons":["Original audio required: EN."],"note":"review"}`) {
		encoded, _ := jsjson.Marshal(policy)
		t.Fatalf("unexpected policy %s", encoded)
	}
	result = metadataCall(t, router, http.MethodPost, base+"/search", ownerToken, "{}", 200)
	results, _ := result.(*jsjson.Object).Get("results")
	candidate := results.([]any)[0].(*jsjson.Object)
	rejected, _ := candidate.Get("rejected")
	evidence, _ := candidate.Get("evidence")
	if !reflect.DeepEqual(rejected, []any{}) || !reflect.DeepEqual(evidence, []any{"Exact title and year match.", "Original-language release label: EN."}) {
		t.Fatalf("release decisions %v, %v", rejected, evidence)
	}
	id, _ := candidate.Get("id")
	if entry, valid := acquisition.cached(id.(string)); !valid || entry.signature != signature {
		t.Fatal("candidate is not bound to its policy")
	}
}

func TestAcquisitionSourceNumbering(t *testing.T) {
	for name, want := range map[string]string{
		".S01E02":                "episode",
		".1x04":                  "episode",
		".S01E02-E03":            "unknown",
		".S01-S03":               "seasons",
		"Show - 07 (1080p)":      "coordinate",
		"Show.2024.02.29":        "coordinate",
		"Show.2023.02.29":        "unknown",
		"Show.S01E02.2024.02.29": "unknown",
		"Show - 07+08":           "unknown",
	} {
		got := classifyAcquisitionNumber(name)
		if got.kind != want {
			t.Errorf("%s: got %s (%s), want %s", name, got.kind, got.reason, want)
		}
	}
	coordinate, _ := recognizeAcquisitionCoordinate("Show - 2024-01-05 v2")
	if coordinate != nil {
		t.Fatal("versioned date was recognized")
	}
	rangeMatch := classifyAcquisitionNumber("Show.S01-S03.Pack")
	if !reflect.DeepEqual(rangeMatch.seasons, []int{1, 2, 3}) {
		t.Fatal(rangeMatch.seasons)
	}
	if got := classifyAcquisitionNumber("Show.S01E02.720p"); got.season != 1 || got.number != 2 || strings.Contains(got.reason, "review") {
		t.Fatalf("wrong episode: %+v", got)
	}
}
