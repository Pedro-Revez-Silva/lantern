package routes

import (
	"crypto/sha1"
	"crypto/sha256"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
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

func TestAcquisitionParsesExactArtifactIdentity(t *testing.T) {
	pieces := strings.Repeat("x", 20)
	root := strings.Repeat("y", 32)
	v1Info := "d6:lengthi80e4:name11:Feature.mp412:piece lengthi16384e6:pieces20:" + pieces + "e"
	v2Info := "d9:file treed11:Feature.mp4d0:d6:lengthi80e11:pieces root32:" + root + "eee12:meta versioni2e4:name11:Feature.mp412:piece lengthi16384ee"
	hybridInfo := strings.Replace(v2Info, "12:meta version", "6:lengthi80e12:meta version", 1)
	hybridInfo = strings.TrimSuffix(hybridInfo, "e") + "6:pieces20:" + pieces + "e"
	for _, tc := range []struct {
		name, info string
		v1, v2     bool
	}{
		{"v1", v1Info, true, false},
		{"v2", v2Info, false, true},
		{"hybrid", hybridInfo, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity, err := parseTorrentArtifact([]byte("d4:info" + tc.info + "e"))
			if err != nil || !identity.complete || (identity.v1 != "") != tc.v1 || (identity.v2 != "") != tc.v2 {
				t.Fatalf("identity %+v, %v", identity, err)
			}
			if tc.v1 && fmt.Sprintf("%x", sha1.Sum([]byte(tc.info))) != identity.v1 ||
				tc.v2 && fmt.Sprintf("%x", sha256.Sum256([]byte(tc.info))) != identity.v2 {
				t.Fatalf("incorrect raw info hash %+v", identity)
			}
			artifact := torrentArtifact{identity: identity}
			if err := artifact.recordArtifactClaim(strings.Repeat("a", 64)); err == nil {
				t.Fatal("an artifact/claim disagreement did not fail")
			}
		})
	}
	for body, expected := range map[string]string{
		"d4:info" + v1Info + "e!": "Trailing data",
		"d4:infod4:name11:Feature.mp46:lengthi80e12:piece lengthi16384e6:pieces20:" + pieces + "ee": "not canonically encoded",
		"d4:info" + strings.Replace(v2Info, "i2e", "i3e", 1) + "e":                                  "newer BitTorrent metadata",
	} {
		if _, err := parseTorrentArtifact([]byte(body)); err == nil || !strings.Contains(err.Error(), expected) {
			t.Errorf("expected %q, got %v", expected, err)
		}
	}
	v1, v2 := strings.Repeat("a", 40), strings.Repeat("b", 64)
	magnet := "magnet:?xt.1=urn:btih:" + v1 + "&xt.2=urn:btmh:1220" + v2
	identity, err := parseAcquisitionMagnet(magnet)
	if err != nil || identity.complete || identity.v1 != v1 || identity.v2 != v2 {
		t.Fatalf("invalid hybrid magnet proof %+v %v", identity, err)
	}
	if _, err := parseAcquisitionMagnet(magnet + "&xt=urn:btih:" + strings.Repeat("c", 40)); err == nil {
		t.Fatal("conflicting v1 magnet declarations were accepted")
	}
}

func TestImportReviewRejectsExtensionOnlyVideoNames(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, ".mp4")
	if err := os.WriteFile(path, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	payload := acquisitionPayload{root: root, files: []completedPayloadFile{{Name: ".mp4", Complete: true, Selected: true}}}
	reads := 0
	access := acquisitionAccess{ctx: t.Context(), read: func(work func(*api.Scope) error) error {
		reads++
		if reads > 1 {
			t.Fatal("extension-only file passed acquisition format review")
		}
		return work(nil)
	}}
	_, err := prepareAcquisitionFile(access, payload, acquisitionImportPlan{}, importFileMapping{})
	var refusal *api.Error
	if !errors.As(err, &refusal) || refusal.Status != 400 || refusal.Message != "Choose a supported video file." {
		t.Fatalf("ordinary import returned %v", err)
	}
	bridge, err := (&arrRoutes{}).proveLocal(acquisitionAccess{}, nil, path, media.Library{}, nil, arrTables{}, arrFileSource{label: "This file"})
	if err != nil || bridge.state != "review" || bridge.message != "This file is not a video format Lantern catalogues." {
		t.Fatalf("Arr import returned %+v, %v", bridge, err)
	}
}

func TestAutomaticAcquisitionHoldsReleaseWithUnprovenOriginalAudio(t *testing.T) {
	f, _ := newCombinedReviewFixture(t)
	seedTVGuide(t, f, "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('film','Feature','movie',2024,14)")
	seedTVGuide(t, f, `INSERT INTO title_metadata (title_id,provider_id,kind,details)
		VALUES ('film',10,'movie','{"originalLanguage":"EN"}')`)
	indexer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/indexer":
			fmt.Fprint(w, `[{"id":7,"protocol":"torrent","name":"Fixture","enable":true}]`)
		case "/api/v1/search":
			fmt.Fprint(w, `[{"title":"Feature.2024.480p.en","protocol":"torrent","indexerId":7,"size":150,"seeders":5}]`)
		default:
			t.Errorf("unexpected dispatch request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer indexer.Close()
	env := f.env
	env.ProwlarrURL, env.ProwlarrKey = indexer.URL, "fixture"
	env.CompletedDownloader.QBURL = indexer.URL
	acquisition := newAcquisition(env)
	defer acquisition.client.client.CloseIdleConnections()
	const path = "acquisition-test/automatic"
	routes := []api.Route{{Group: AcquisitionGroup, Method: http.MethodPost, Path: path, Handle: func(r *api.Request) (api.Response, error) {
		access := acquisitionRequest(r)
		var title media.Row
		var original string
		if err := access.read(func(s *api.Scope) error {
			var err error
			title, original, err = acquisitionTitle(s, "film")
			return err
		}); err != nil {
			return api.Response{}, err
		}
		result, err := acquisition.searchAcquisitionJob(access, title, original, &catalogue.Title{Kind: "movie"}, acquisitionScope{}, nil)
		return api.JSON(seerrObject("state", result.State, "message", result.Message)), err
	}}}
	router, _, err := api.NewRouter(t.Context(), f.kernel, routes, api.Selection{Groups: []string{AcquisitionGroup}})
	if err != nil {
		t.Fatal(err)
	}
	outcome := metadataCall(t, router, http.MethodPost, "/api/"+path, ownerToken, "{}", 200)
	if arrText(outcome, "state") != "review" || !strings.Contains(arrText(outcome, "message"), "needs recorded review") {
		t.Fatalf("release outcome = %s", seerrJSON(outcome))
	}
}
