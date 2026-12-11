package routes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
	"lantern/internal/vod"
)

const ptPTIndexerRequired = "The configured PT-PT Prowlarr indexer is required."

type ptPTCases struct {
	Indexers []struct {
		Name             string          `json:"name"`
		ConfiguredID     *int            `json:"configuredId"`
		ConfiguredName   string          `json:"configuredName"`
		ReleaseIndexerID int             `json:"releaseIndexerId"`
		Indexer          json.RawMessage `json:"indexer"`
		Accepted         bool            `json:"accepted"`
	} `json:"indexers"`
	Titles []struct {
		Exceptions   string  `json:"exceptions"`
		Name         string  `json:"name"`
		OriginalName *string `json:"originalName"`
		Kind         string  `json:"kind"`
		Exception    bool    `json:"exception"`
	} `json:"titles"`
	ExceptionReasons []any `json:"exceptionReasons"`
	Signatures       []struct {
		Name           string          `json:"name"`
		Kind           string          `json:"kind"`
		ConfiguredID   *int            `json:"configuredId"`
		ConfiguredName string          `json:"configuredName"`
		Signed         json.RawMessage `json:"signed"`
	} `json:"signatures"`
}

func loadPTPTCases(t *testing.T) ptPTCases {
	t.Helper()
	raw, err := os.ReadFile("testdata/pt-pt-policy.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases ptPTCases
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases.Indexers) == 0 || len(cases.Titles) == 0 || len(cases.ExceptionReasons) == 0 || len(cases.Signatures) == 0 {
		t.Fatalf("incomplete fixture: %+v", cases)
	}
	return cases
}

func ptPTEnvironment(values map[string]string) nodeenv.Options {
	return nodeenv.Load(func(name string) (string, bool) {
		value, ok := values[name]
		return value, ok
	})
}

func TestPTPTIndexerIdentityMatchesNode(t *testing.T) {
	for _, c := range loadPTPTCases(t).Indexers {
		t.Run(c.Name, func(t *testing.T) {
			values := map[string]string{"LANTERN_PT_PT_INDEXER_NAME": c.ConfiguredName}
			if c.ConfiguredID != nil {
				values["LANTERN_PT_PT_INDEXER_ID"] = fmt.Sprint(*c.ConfiguredID)
			}
			parsed, err := jsjson.Parse(string(c.Indexer))
			if err != nil {
				t.Fatal(err)
			}
			indexer, _ := parsed.(*jsjson.Object)
			regional := newAcquisition(ptPTEnvironment(values)).ptPTIndexer()
			if got := regional.matches(float64(c.ReleaseIndexerID), indexer); got != c.Accepted {
				t.Fatalf("accepted %v, want %v", got, c.Accepted)
			}
		})
	}
}

func TestPTPTTitleExceptionsMatchNode(t *testing.T) {
	cases := loadPTPTCases(t)
	for i, c := range cases.Titles {
		t.Run(fmt.Sprintf("%d %s", i, c.Exceptions), func(t *testing.T) {
			configured := ptPTEnvironment(map[string]string{"LANTERN_PT_PT_TITLE_EXCEPTIONS": c.Exceptions})
			f := newFixtureWith(t, nodeenv.Options{PTPTTitleExceptions: configured.PTPTTitleExceptions})
			storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('story',?,?,2024,14)", c.Name, c.Kind)
			if c.OriginalName != nil {
				storetest.Exec(t, f.raw, "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('story',1,?,json_object('originalName',?))", c.Kind, *c.OriginalName)
			}
			router, _, err := api.NewRouter(t.Context(), f.kernel, newAcquisition(f.env).routes(), api.Selection{Groups: []string{AcquisitionGroup}})
			if err != nil {
				t.Fatal(err)
			}
			policy := metadataCall(t, router, http.MethodPost, "/api/acquisition/story/policy", ownerToken,
				`{"audioMode":"auto","originalLanguage":"en","minHeight":0,"maxHeight":null,"note":""}`, 200)
			want, reasons := "original", []any{"Original audio required: EN."}
			if c.Exception {
				want, reasons = "pt-PT", cases.ExceptionReasons
			}
			if got := vod.Optional(policy, "audio"); got != want {
				t.Fatalf("audio %v, want %v", got, want)
			}
			if got := vod.Optional(policy, "reasons"); fmt.Sprint(got) != fmt.Sprint(reasons) {
				t.Fatalf("reasons %v, want %v", got, reasons)
			}
		})
	}
}

type ptPTProwlarr struct {
	address    string
	definition atomic.Value
	query      atomic.Value
	release    string
	lookups    atomic.Int32
	changeAt   int32
}

func newPTPTProwlarr(t *testing.T, release string) *ptPTProwlarr {
	t.Helper()
	p := &ptPTProwlarr{release: release}
	p.definition.Store("RegionalDub")
	p.query.Store("")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/indexer":
			if at := p.lookups.Add(1); at == p.changeAt {
				p.definition.Store("Other")
			}
			fmt.Fprintf(w, `[{"id":7,"protocol":"torrent","name":"RegionalDub","definitionName":%q,"enable":true}]`, p.definition.Load())
		case "/api/v1/search":
			p.query.Store(r.URL.Query().Get("indexerIds"))
			fmt.Fprintf(w, `[{"title":%q,"protocol":"torrent","indexerId":7,"size":150,"seeders":5}]`, p.release)
		default:
			t.Errorf("unexpected indexer request %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	p.address = server.URL + "/"
	return p
}

func ptPTRefusal(t *testing.T, router *api.Router, path, body string) string {
	t.Helper()
	return downloaderValue(metadataCall(t, router, http.MethodPost, path, ownerToken, body, 409), "error")
}

func TestPTPTAcquisitionKeepsTheConfiguredIndexer(t *testing.T) {
	f, _ := newCombinedReviewFixture(t)
	seedTVGuide(t, f, "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('film','Harbour Lights','movie',2024,6)")
	prowlarr := newPTPTProwlarr(t, "Harbour.Lights.2024.720p.PT-PT")
	env := f.env
	env.ProwlarrURL, env.ProwlarrKey = prowlarr.address, "fixture"
	env.Media.DownloadRoot = t.TempDir()
	env.CompletedDownloader = nodeenv.CompletedDownloader{Kind: "qbittorrent", QBURL: "http://127.0.0.1:9/", QBUser: "fixture", QBPassword: "fixture"}
	acquisition := newAcquisition(env)
	router, _, err := api.NewRouter(t.Context(), f.kernel, acquisition.routes(), api.Selection{Groups: []string{AcquisitionGroup}})
	if err != nil {
		t.Fatal(err)
	}
	const search, dispatch = "/api/acquisition/film/search", "/api/acquisition/film/dispatch"
	if got := ptPTRefusal(t, router, search, "{}"); got != "Configure the PT-PT Prowlarr indexer ID before searching PT-PT acquisitions." {
		t.Fatal(got)
	}
	if prowlarr.lookups.Load() != 0 {
		t.Fatal("an unconfigured search reached Prowlarr")
	}
	acquisition.env.PTPTIndexerID = "7"
	first := func() any {
		t.Helper()
		found := metadataCall(t, router, http.MethodPost, search, ownerToken, "{}", 200)
		return vod.Optional(found, "results").([]any)[0]
	}
	if got := first(); fmt.Sprint(vod.Optional(got, "rejected")) != "[]" || prowlarr.query.Load() != "7" {
		t.Fatalf("rejected %v after searching indexer %v", vod.Optional(got, "rejected"), prowlarr.query.Load())
	}
	acquisition.env.PTPTIndexerName = "regional dub"
	chosen := first()
	if got := vod.Optional(chosen, "rejected"); fmt.Sprint(got) != "[]" {
		t.Fatal(got)
	}
	prowlarr.definition.Store("Other")
	if got := vod.Optional(first(), "rejected"); fmt.Sprint(got) != "["+ptPTIndexerRequired+"]" {
		t.Fatal(got)
	}
	body := fmt.Sprintf(`{"candidateId":%q,"mapping":"","seasons":null}`, downloaderValue(chosen, "id"))
	if got := ptPTRefusal(t, router, dispatch, body); got != ptPTIndexerRequired {
		t.Fatal(got)
	}
	storetest.Exec(t, f.raw, `INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by)
		VALUES ('job','film',?,'Harbour.Lights.2024.720p.PT-PT',7,'RegionalDub',?,'validating','owner')`, strings.Repeat("c", 40),
		`{"signature":"old","release":{"title":"Harbour.Lights.2024.720p.PT-PT","protocol":"torrent","indexerId":7,"size":150,"seeders":5}}`)
	const review, evidence = "/api/downloads/job/policy", `{"evidence":"Reviewed the release page."}`
	if got := ptPTRefusal(t, router, review, evidence); got != ptPTIndexerRequired {
		t.Fatal(got)
	}
	prowlarr.definition.Store("RegionalDub")
	if got := ptPTRefusal(t, router, dispatch, body); got != "No active approved request remains for this title." {
		t.Fatal(got)
	}
	metadataCall(t, router, http.MethodPost, review, ownerToken, evidence, 200)
}

func TestPTPTUpgradeChecksTheIndexerAgainBeforeDispatch(t *testing.T) {
	const refused = "The chosen release no longer qualifies: " + ptPTIndexerRequired
	if got := ptPTUpgradeMessage(t, 2); got != refused {
		t.Fatalf("changed indexer: %q", got)
	}
	if got := ptPTUpgradeMessage(t, 0); strings.Contains(got, "qualifies") || strings.Contains(got, ptPTIndexerRequired) {
		t.Fatalf("unchanged indexer: %q", got)
	}
}

func ptPTUpgradeMessage(t *testing.T, changeAt int32) string {
	t.Helper()
	f, router, upgrades, _ := upgradeReviewFixture(t)
	storetest.Exec(t, f.raw, "UPDATE acquisition_policies SET audio_mode='pt-PT'")
	prowlarr := newPTPTProwlarr(t, "Feature.2024.720p.WEB.PT-PT")
	prowlarr.changeAt = changeAt
	acquisition := upgrades.acquisition
	acquisition.env.ProwlarrURL, acquisition.env.ProwlarrKey = prowlarr.address, "fixture"
	acquisition.env.PTPTIndexerID, acquisition.env.PTPTIndexerName = "7", "RegionalDub"
	acquisition.env.CompletedDownloader = nodeenv.CompletedDownloader{Kind: "qbittorrent", QBURL: "http://127.0.0.1:9/", QBUser: "fixture", QBPassword: "fixture"}
	acquisition.client = newCompletedDownloader(acquisition.env.CompletedDownloader)
	result := metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews", ownerToken, upgradeTestIntent, 201)
	receipt := metadataCall(t, router, http.MethodPost, upgradeTestPrefix+"/reviews/"+downloaderValue(result, "id")+"/confirm", ownerToken,
		fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, downloaderValue(result, "digest")), 200)
	storetest.Exec(t, f.raw, `INSERT INTO settings (key,value) VALUES ('automation','{"acquisition":true,"actorId":"owner","revision":"revision"}')`)
	storetest.Exec(t, f.raw, "INSERT INTO background_jobs (id,kind,target,title_id) VALUES ('upgrade','upgrade',?,'film')", downloaderValue(vod.Optional(receipt, "policy"), "id"))
	worker := backgroundjobs.New(f.kernel, slog.New(slog.NewTextHandler(io.Discard, nil)), map[string]backgroundjobs.Handler{"upgrade": upgrades.background(f.kernel)})
	if ran, err := worker.RunOnce(t.Context()); err != nil || !ran {
		t.Fatal(ran, err)
	}
	var message string
	if err := f.raw.QueryRow("SELECT message FROM background_jobs WHERE id='upgrade'").Scan(&message); err != nil {
		t.Fatal(err)
	}
	if got := prowlarr.lookups.Load(); got != 2 {
		t.Fatalf("%d indexer lookups, want one for the search and one before dispatch", got)
	}
	return message
}

func TestPTPTIndexerNameIsPartOfTheUpgradeSettings(t *testing.T) {
	signature := func(id, name string) string {
		t.Helper()
		_, upgrades := newAcquisitionServices(ptPTEnvironment(map[string]string{
			"LANTERN_PT_PT_INDEXER_ID": id, "LANTERN_PT_PT_INDEXER_NAME": name,
		}))
		got, _, err := upgrades.settings()
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	for _, c := range []struct{ id, name, settings string }{
		{"", "", `["upgrade-settings-v1",null,null,null,null,null,null]`},
		{"0", "", `["upgrade-settings-v1",null,null,null,null,null,null]`},
		{"seven", "", `["upgrade-settings-v1",null,null,null,null,null,null]`},
		{"Infinity", "", `["upgrade-settings-v1",null,null,null,null,null,null]`},
		{"7", "", `["upgrade-settings-v1",null,null,null,null,null,7]`},
		{"7", " ", `["upgrade-settings-v1",null,null,null,null,null,7]`},
		{"7", "Regional Dub", `["upgrade-settings-v1",null,null,null,null,null,7,"regionaldub"]`},
		{"", "RegionalDub", `["upgrade-settings-v1",null,null,null,null,null,null,"regionaldub"]`},
	} {
		if got := signature(c.id, c.name); got != digestText(c.settings) {
			t.Errorf("settings for %q %q are not %s", c.id, c.name, c.settings)
		}
	}
}

func TestPTPTPolicySignaturesMatchNode(t *testing.T) {
	for _, c := range loadPTPTCases(t).Signatures {
		t.Run(c.Name, func(t *testing.T) {
			values := map[string]string{"LANTERN_PT_PT_INDEXER_NAME": c.ConfiguredName}
			if c.ConfiguredID != nil {
				values["LANTERN_PT_PT_INDEXER_ID"] = fmt.Sprint(*c.ConfiguredID)
			}
			configured := ptPTEnvironment(values)
			f := newFixtureWith(t, nodeenv.Options{PTPTIndexerID: configured.PTPTIndexerID, PTPTIndexerName: configured.PTPTIndexerName})
			storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('story','Harbour Lights',?,2024,14)", c.Kind)
			router, _, err := api.NewRouter(t.Context(), f.kernel, newAcquisition(f.env).routes(), api.Selection{Groups: []string{AcquisitionGroup}})
			if err != nil {
				t.Fatal(err)
			}
			var signed bytes.Buffer
			if err := json.Compact(&signed, c.Signed); err != nil {
				t.Fatal(err)
			}
			parsed, err := jsjson.Parse(signed.String())
			if err != nil {
				t.Fatal(err)
			}
			policy := metadataCall(t, router, http.MethodPost, "/api/acquisition/story/policy", ownerToken,
				fmt.Sprintf(`{"audioMode":%q,"originalLanguage":"en","minHeight":0,"maxHeight":null,"note":""}`, vod.Optional(parsed, "mode")), 200).(*jsjson.Object)
			if got := vod.Optional(policy, "signature"); got != digestText(signed.String()) {
				encoded, _ := jsjson.Marshal(policy)
				t.Fatalf("%s is not signed as %s", encoded, signed.String())
			}
			if binding, ok := policy.Get("ptPtIndexer"); ok {
				t.Fatalf("the reply names the indexer: %v", binding)
			}
		})
	}
}

func TestPTPTIndexerChangeRefusesPendingImports(t *testing.T) {
	f, _ := newCombinedReviewFixture(t)
	downloads := t.TempDir()
	film, pack := strings.Repeat("c", 40), strings.Repeat("d", 40)
	files := map[string]string{film: "film.mp4", pack: "pack.mp4"}
	sizes := map[string]int64{}
	for hash, name := range files {
		path := filepath.Join(downloads, name)
		realMovie(t, path)
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		sizes[hash] = info.Size()
	}
	downloader := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v2/auth/login":
			http.SetCookie(w, &http.Cookie{Name: "SID", Value: randomHex(16)})
			fmt.Fprint(w, "Ok.")
		case "/api/v2/torrents/info":
			hash := r.URL.Query().Get("hashes")
			fmt.Fprintf(w, `[{"hash":%q,"infohash_v1":%q,"state":"uploading","progress":1,"amount_left":0,"save_path":%q}]`, hash, hash, downloads)
		case "/api/v2/torrents/files":
			hash := r.URL.Query().Get("hash")
			fmt.Fprintf(w, `[{"index":0,"name":%q,"size":%d,"progress":1,"priority":1}]`, files[hash], sizes[hash])
		default:
			t.Errorf("unexpected downloader call %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(downloader.Close)
	seedTVGuide(t, f,
		"INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('film','Harbour Lights','movie',2024,6),('pack','Pack','series',2024,12)",
		"INSERT INTO episodes VALUES ('one','pack',1,1,'First'),('two','pack',1,2,'Second')",
		"INSERT INTO acquisition_policies (title_id,audio_mode) VALUES ('pack','pt-PT')",
	)
	var kernel *api.Kernel
	configure := func(id, name string) *api.Router {
		t.Helper()
		if kernel != nil {
			kernel.Close()
		}
		kernel = api.NewKernel(api.Options{Store: f.store, Clock: func() time.Time { return time.UnixMilli(now) }, PTPTIndexerID: id, PTPTIndexerName: name})
		t.Cleanup(kernel.Close)
		env, cache := f.env, t.TempDir()
		env.Media.DownloadRoot = downloads
		env.Media.PlaybackCacheRoot, env.Media.LiveCacheRoot, env.Media.NativeCacheRoot = cache+"/vod", cache+"/live", cache+"/native"
		env.CompletedDownloader = nodeenv.CompletedDownloader{QBURL: downloader.URL, QBUser: "fixture", QBPassword: "fixture"}
		router, disabled, err := api.NewRouter(t.Context(), kernel, All(env), api.Selection{Groups: []string{AcquisitionGroup, CombinedReviewGroup, LibraryScanGroup, "vod"}})
		if err != nil || len(disabled) != 0 {
			t.Fatal(err, disabled)
		}
		return router
	}
	router := configure("7", "RegionalDub")
	for title, hash := range map[string]string{"film": film, "pack": pack} {
		context := metadataCall(t, router, http.MethodGet, "/api/acquisition/"+title, ownerToken, "", 200)
		storetest.Exec(t, f.raw, `INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by)
			VALUES (?,?,?,'Release PT-PT',7,'RegionalDub',?,'validating','owner')`, title+"-job", title, hash,
			fmt.Sprintf(`{"signature":%q,"release":{"indexerId":7}}`, downloaderValue(vod.Optional(context, "policy"), "signature")))
		storetest.Exec(t, f.raw, "INSERT INTO acquisition_torrent_identities (job_id,title_id,v1,complete,confirmed) VALUES (?,?,?,1,1)", title+"-job", title, hash)
	}
	const combined = "/api/manage/combined-downloads"
	const importPath, importBody = "/api/downloads/film-job/import", `{"files":[{"index":0,"audioEvidence":"Portugal Portuguese dialogue verified."}]}`
	candidate := metadataCall(t, router, http.MethodGet, combined+"/jobs/pack-job/candidates/0", ownerToken, "", 200)
	review := metadataCall(t, router, http.MethodPost, combined+"/reviews", ownerToken,
		fmt.Sprintf(`{"candidateId":%q,"evidence":"Portugal Portuguese dialogue verified.","ranges":[{"episodeId":"one","start":0.5,"end":2},{"episodeId":"two","start":3,"end":5.5}]}`, downloaderValue(candidate, "candidateId")), 201)
	confirm, confirmBody := combined+"/reviews/"+downloaderValue(review, "id")+"/confirm", fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, downloaderValue(review, "digest"))

	for _, change := range []struct{ id, name string }{{"7", "Other"}, {"7", ""}, {"8", "RegionalDub"}, {"", "RegionalDub"}} {
		router = configure(change.id, change.name)
		if got := ptPTRefusal(t, router, importPath, importBody); got != downloadPolicy {
			t.Fatalf("import under %v: %s", change, got)
		}
		if got := ptPTRefusal(t, router, confirm, confirmBody); got != downloadPolicy {
			t.Fatalf("ranges under %v: %s", change, got)
		}
		inspected := metadataCall(t, router, http.MethodGet, combined+"/jobs/pack-job/candidates/0", ownerToken, "", 409)
		if got := downloaderValue(inspected, "error"); got != downloadPolicy {
			t.Fatalf("inspection under %v: %s", change, got)
		}
	}
	scanAssertCount(t, f, "SELECT count(*) FROM download_files", 0)
	scanAssertCount(t, f, "SELECT count(*) FROM combined_download_imports", 0)

	router = configure("7", "régional dub")
	if got := downloaderValue(metadataCall(t, router, http.MethodPost, importPath, ownerToken, importBody, 200), "state"); got != "imported" {
		t.Fatal(got)
	}
	receipt := metadataCall(t, router, http.MethodPost, confirm, ownerToken, confirmBody, 200)
	if got := vod.Optional(receipt, "segments").([]any); len(got) != 2 {
		t.Fatal(got)
	}
	scanAssertCount(t, f, "SELECT count(*) FROM combined_download_imports", 1)
}
