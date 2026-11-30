package routes

import (
	"compress/gzip"
	"context"
	_ "embed"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store/storetest"
)

//go:embed testdata/metadata-schema.sql
var metadataSchema string

type testMetadataTransport struct {
	remote *url.URL
	base   http.RoundTripper
}

func (rt testMetadataTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != "https" || r.URL.Host != "api.themoviedb.org" {
		return nil, fmt.Errorf("unexpected provider origin")
	}
	r = r.Clone(r.Context())
	r.URL.Scheme, r.URL.Host = rt.remote.Scheme, rt.remote.Host
	return rt.base.RoundTrip(r)
}

func metadataFake(t *testing.T, handler http.HandlerFunc) *tmdbClient {
	t.Helper()
	provider := httptest.NewServer(handler)
	t.Cleanup(provider.Close)
	remote, err := url.Parse(provider.URL)
	if err != nil {
		t.Fatal(err)
	}
	return newTMDBClient(&http.Client{
		Transport:     testMetadataTransport{remote, provider.Client().Transport},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}, randomHex(16), "", "")
}

func TestTMDBCacheAndBoundedFailures(t *testing.T) {
	kernel := api.NewKernel(api.Options{})
	t.Cleanup(kernel.Close)
	var good, retry, wrongHost atomic.Int32
	provider := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" || r.Header.Get("Accept") != "application/json" {
			t.Error("missing provider request headers")
		}
		switch r.URL.Path {
		case "/3/good":
			good.Add(1)
			if r.URL.RawQuery != "language=en&query=a+%7E*%25" {
				t.Errorf("wrong query %s", r.URL.RawQuery)
			}
			fmt.Fprint(w, `{"reply":true}`)
		case "/3/retry":
			if retry.Add(1) == 1 {
				w.WriteHeader(429)
				return
			}
			fmt.Fprint(w, "{}")
		case "/3/redirect":
			w.Header().Set("Location", "/3/target")
			w.WriteHeader(302)
		case "/3/target":
			wrongHost.Add(1)
		case "/3/large":
			w.Header().Set("Content-Encoding", "gzip")
			gz := gzip.NewWriter(w)
			_, _ = gz.Write([]byte(strings.Repeat("z", tmdbResponseBytes+1)))
			_ = gz.Close()
		}
	})
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			obj, err := provider.get(t.Context(), kernel, "good", metadataParameter{"query", "a ~*%"})
			if err != nil || metadataField(obj, "reply") != true {
				t.Errorf("get %v", err)
			}
		})
	}
	wg.Wait()
	if good.Load() != 1 {
		t.Fatalf("received %d provider lookups", good.Load())
	}
	for _, tc := range []struct {
		path    string
		status  int
		message string
	}{
		{"retry", 503, tmdbBusy},
		{"retry", 200, ""},
		{"redirect", 502, tmdbUnreachable},
		{"large", 502, "The metadata response is too large."},
	} {
		_, err := provider.get(t.Context(), kernel, tc.path)
		if tc.status == 200 {
			if err != nil {
				t.Fatal(err)
			}
		} else if failure, ok := err.(*api.Error); !ok || failure.Status != tc.status || failure.Message != tc.message {
			t.Fatalf("%s: %v", tc.path, err)
		}
	}
	if wrongHost.Load() != 0 {
		t.Fatal("followed the provider redirect")
	}
}

func newMetadataFixture(t *testing.T, client *tmdbClient) (*fixture, MetadataService, *api.Router) {
	t.Helper()
	f := newFixture(t)
	storetest.Exec(t, f.raw, metadataSchema)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	h := MetadataService{tmdb: client, media: f.env.Media, presentation: &presentationGate{}, sources: &metadataSources{}}
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, h.Routes(), api.Selection{Groups: []string{MetadataGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	return f, h, router
}

func metadataCall(t *testing.T, router *api.Router, method, path, token, body string, want int) any {
	t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.Header.Set("X-Lantern-Request", "1")
	r.Header.Set("Cookie", "lantern_device="+token)
	handle, ok := router.Claim(r)
	if !ok {
		t.Fatalf("metadata route did not claim %s %s", method, path)
	}
	w := httptest.NewRecorder()
	handle.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: %d %s, want %d", method, path, w.Code, w.Body.String(), want)
	}
	decoded, err := jsjson.Parse(w.Body.String())
	if err != nil {
		t.Fatal(err)
	}
	return decoded
}

func TestMetadataDiscoveryImportPresentationAndJobUseOneProvider(t *testing.T) {
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/3/search/tv":
			fmt.Fprint(w, `{"total_pages":4,"results":[{"id":44,"name":"Provider show","first_air_date":"2022-03-03"}]}`)
		case "/3/tv/44":
			fmt.Fprint(w, `{"id":44,"name":"Provider show","first_air_date":"2022-03-03","credits":{"cast":[{"name":"Performer","character":"Role"}]},"seasons":[{"season_number":1,"episode_count":1},{"season_number":2,"episode_count":1}],"external_ids":{"tvdb_id":55},"content_ratings":{"results":[{"iso_3166_1":"PT","rating":"M/12"}]}}`)
		case "/3/tv/44/season/1":
			fmt.Fprint(w, `{"season_number":1,"episodes":[{"episode_number":1,"name":"Provider one"}]}`)
		case "/3/tv/44/season/2":
			fmt.Fprint(w, `{"season_number":2,"episodes":[{"episode_number":1,"name":"Provider two"}]}`)
		default:
			w.WriteHeader(404)
		}
	})
	f, h, router := newMetadataFixture(t, client)
	imported := metadataCall(t, router, "POST", "/api/metadata/import", ownerToken, `{"kind":"series","providerId":44}`, 200)
	id := metadataField(imported, "id").(string)
	if metadataField(imported, "name") != "Provider show" || lenOfMetadataArray(metadataField(imported, "episodes")) != 1 {
		t.Fatalf("unexpected import %v", imported)
	}
	search := metadataCall(t, router, "GET", "/api/discovery?kind=series&q=show", memberToken, "", 200)
	results := metadataField(search, "results").([]any)
	if len(results) != 1 || metadataField(results[0], "titleId") != id {
		t.Fatal(search)
	}
	show := metadataCall(t, router, "GET", "/api/titles/"+id+"/presentation", ownerToken, "", 200)
	if metadataField(show, "state") != "ready" || lenOfMetadataArray(metadataField(show, "cast")) != 1 {
		t.Fatal(show)
	}
	storetest.Exec(t, f.raw, `INSERT INTO background_jobs(id,kind,target,title_id,state,owner,lease_until) VALUES('acquire-1','acquire',?,?,'running','jobs',?)`, id, id, now+10000)
	waiting, err := h.LoadAcquisitionMetadata(t.Context(), f.kernel, "acquire-1", "jobs", func(*api.Background, string) (MetadataJobApproval, error) {
		return MetadataJobApproval{ActorID: "owner", Approved: true, Seasons: []int64{2}}, nil
	})
	if err != nil || waiting {
		t.Fatal(waiting, err)
	}
	var first string
	if err := f.raw.QueryRow("SELECT name FROM episodes WHERE title_id=? AND season=2", id).Scan(&first); err != nil || first != "Provider two" {
		t.Fatal(first, err)
	}
}

func TestMetadataAttachmentConfirmationAndReplay(t *testing.T) {
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/3/tv/44":
			fmt.Fprint(w, `{"id":44,"name":"Provider show","overview":"A series","seasons":[{"season_number":1,"episode_count":2}]}`)
		case "/3/tv/44/season/1":
			fmt.Fprint(w, `{"season_number":1,"episodes":[{"episode_number":1,"id":300,"name":"Provider one"},{"episode_number":2,"id":301,"name":"Provider two"}]}`)
		default:
			w.WriteHeader(404)
		}
	})
	f, _, router := newMetadataFixture(t, client)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind) VALUES('metadata-series','Native series','series')")
	storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES('native-ep','metadata-series',7,7,'Native numbering')")
	path := "/api/metadata-attachment/titles/metadata-series"
	state := metadataCall(t, router, "GET", path, ownerToken, "", 200)
	data := metadataCall(t, router, "GET", path+"/provider/44", ownerToken, "", 200)
	proposal := fmt.Sprintf(`{"providerId":44,"providerDigest":%q,"nativeRevision":%q,"links":[{"season":1,"episode":1,"episodeId":"native-ep"}],"unlinked":[{"season":1,"episode":2}],"evidence":"Reviewed both"}`, metadataField(data, "providerDigest"), metadataField(state, "nativeRevision"))
	preview := metadataCall(t, router, "POST", path+"/previews", ownerToken, proposal, 201)
	id := metadataField(preview, "id").(string)
	post := fmt.Sprintf(`{"digest":%q,"acknowledge":true}`, metadataField(preview, "digest"))
	confirmPath := path + "/previews/" + id + "/confirm"
	metadataCall(t, router, "POST", confirmPath, ownerToken, post, 200)
	replayed := metadataCall(t, router, "POST", confirmPath, ownerToken, post, 200)
	if metadataField(replayed, "replayed") != true {
		t.Fatal(replayed)
	}
	var name string
	if err := f.raw.QueryRow("SELECT name FROM episodes WHERE id='native-ep' AND season=7 AND number=7").Scan(&name); err != nil || name != "Provider one" {
		t.Fatal(name, err)
	}
	storetest.Exec(t, f.raw, "UPDATE titles SET overview='Reviewed overview' WHERE id='metadata-series'")
	refreshed := metadataCall(t, router, "POST", "/api/metadata/import", ownerToken, `{"kind":"series","providerId":44}`, 200)
	if metadataField(refreshed, "overview") != "Reviewed overview" {
		t.Errorf("attached series lost reviewed overview: %v", metadataField(refreshed, "overview"))
	}

	if _, err := client.get(context.Background(), f.kernel, "tv/44/season/1"); err != nil {
		t.Fatal(err)
	}
}

func TestMetadataJobRechecksLeaseAfterProviderWait(t *testing.T) {
	var f *fixture
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/3/tv/44/season/2" {
			t.Errorf("unexpected provider path %s", r.URL.Path)
		}
		if _, err := f.raw.Exec("UPDATE background_jobs SET owner='new-worker' WHERE id='acquire-1'"); err != nil {
			t.Error(err)
			w.WriteHeader(500)
			return
		}
		fmt.Fprint(w, `{"season_number":2,"episodes":[{"episode_number":1,"name":"The refused write"}]}`)
	})
	var h MetadataService
	f, h, _ = newMetadataFixture(t, client)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind) VALUES('job-series','Series','series')")
	storetest.Exec(t, f.raw, "INSERT INTO title_metadata(title_id,provider_id,kind,details) VALUES('job-series',44,'series','{}')")
	storetest.Exec(t, f.raw, "INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES('job-series',2,'Season 2',1)")
	storetest.Exec(t, f.raw, `INSERT INTO background_jobs(id,kind,target,title_id,state,owner,lease_until)
		VALUES('acquire-1','acquire','job-series','job-series','running','worker',?)`, now+10000)
	waiting, err := h.LoadAcquisitionMetadata(t.Context(), f.kernel, "acquire-1", "worker",
		func(*api.Background, string) (MetadataJobApproval, error) {
			return MetadataJobApproval{ActorID: "owner", Approved: true}, nil
		})
	failure, ok := err.(*api.Error)
	if waiting || !ok || failure.Status != 499 {
		t.Fatal(waiting, err)
	}
	if count(t, f, "SELECT COUNT(*) FROM episodes WHERE title_id='job-series'") != 0 {
		t.Fatal("a lost acquisition lease wrote a provider episode")
	}
}

func TestJellyfinMetadataTransportKeepsArtworkOnConfiguredOrigin(t *testing.T) {
	var calls atomic.Int32
	var accepted atomic.Bool
	key := randomHex(16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if !strings.Contains(r.Header.Get("Authorization"), `Token="`+key+`"`) {
			t.Error("metadata authorization was missing")
		}
		if r.URL.Path == "/base/Items/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Images/Primary" &&
			r.URL.RawQuery == "tag=tag1&quality=90&maxWidth=780" &&
			r.Header.Get("Accept") == "image/jpeg, image/png, image/webp" {
			accepted.Store(true)
		}
		w.Header().Set("Location", "http://127.0.0.1:1/unexpected")
		w.WriteHeader(302)
	}))
	t.Cleanup(server.Close)
	base, err := jellyfinMetadataBase(server.URL + "/base/")
	if err != nil {
		t.Fatal(err)
	}
	client := metadataHTTPClient(func(string) (string, bool) { return "", false })
	config := jellyfinMetadataConfig{base: base, key: key, client: client}
	if _, _, _, err := config.get(t.Context(), "../outside", nil, "", 16); err == nil {
		t.Fatal("request path escaped the configured prefix")
	}
	state, image, err := config.image(t.Context(), strings.Repeat("a", 32), "poster", "tag1")
	if err != nil || state != "unavailable" || image != nil || !accepted.Load() || calls.Load() != 1 {
		t.Fatal(state, image, err, calls.Load())
	}
}

func TestMetadataSeasonSkipsEpisodesOutsideSafeIntegerRange(t *testing.T) {
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"season_number":2,"episodes":[{"episode_number":1,"name":"Ordinary episode"},{"episode_number":9007199254740992,"name":"Oversized episode"},{"episode_number":9007199254740991,"name":"Largest safe episode"}]}`)
	})
	f, _, router := newMetadataFixture(t, client)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind) VALUES('metadata-series','Series','series')")
	storetest.Exec(t, f.raw, "INSERT INTO title_metadata(title_id,provider_id,kind,details) VALUES('metadata-series',84,'series','{}')")
	storetest.Exec(t, f.raw, "INSERT INTO title_seasons(title_id,number,name,episode_count) VALUES('metadata-series',2,'Season 2',3)")
	metadataCall(t, router, "POST", "/api/metadata/metadata-series/seasons/2", ownerToken, "", 200)
	if got := count(t, f, "SELECT COUNT(*) FROM episodes WHERE title_id='metadata-series'"); got != 2 {
		t.Fatalf("stored %d episodes", got)
	}
	if got := count(t, f, "SELECT COUNT(*) FROM episodes WHERE title_id='metadata-series' AND (number=1 AND name='Ordinary episode' OR number=9007199254740991 AND name='Largest safe episode')"); got != 2 {
		t.Fatalf("stored %d safe provider episodes", got)
	}
	if got := count(t, f, "SELECT loaded FROM title_seasons WHERE title_id='metadata-series' AND number=2"); got != 1 {
		t.Fatalf("season loaded=%d", got)
	}
}

func TestMetadataImportIgnoresNonStringTrailerKeys(t *testing.T) {
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"id":85,"title":"Film","videos":{"results":[{"site":"YouTube","type":"Trailer","official":true,"key":["Abc12345xY_"]}]}}`)
	})
	f, _, router := newMetadataFixture(t, client)
	title := metadataCall(t, router, "POST", "/api/metadata/import", ownerToken, `{"kind":"movie","providerId":85}`, 200)
	if got := metadataField(metadataField(title, "metadata"), "trailer"); got != nil {
		t.Fatalf("returned trailer %v", got)
	}
	if got := count(t, f, "SELECT COUNT(*) FROM title_metadata WHERE provider_id=85 AND json_type(details,'$.trailer')='null'"); got != 1 {
		t.Fatal("the stored trailer was not null")
	}
}

func TestMalformedTMDBCertificationLeavesTheRestrictedCatalogueUnchanged(t *testing.T) {
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"id":82,"title":"Malformed refresh","overview":"Changed overview","poster_path":"/changed.jpg","release_dates":{"results":{}}}`)
	})
	f, _, router := newMetadataFixture(t, client)
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,age_rating,overview,poster) VALUES('metadata-film','Rated film','movie',15,'Original overview','original.jpg')")
	storetest.Exec(t, f.raw, "INSERT INTO title_metadata(title_id,provider_id,kind,details) VALUES('metadata-film',82,'movie','{}')")
	storetest.Exec(t, f.raw, "UPDATE profiles SET age_limit=15 WHERE id='member'")
	path := "/api/catalogue/page"
	status, before := f.send("GET", path, memberToken, "")
	if status != 200 || !strings.Contains(before, `"id":"metadata-film"`) {
		t.Fatalf("restricted catalogue before refresh: %d %s", status, before)
	}
	r := httptest.NewRequest("POST", "/api/metadata/import", strings.NewReader(`{"kind":"movie","providerId":82}`))
	r.Header.Set("X-Lantern-Request", "1")
	r.Header.Set("Cookie", "lantern_device="+ownerToken)
	handler, ok := router.Claim(r)
	if !ok {
		t.Fatal("metadata import was not claimed")
	}
	refreshed := httptest.NewRecorder()
	handler.ServeHTTP(refreshed, r)
	status, after := f.send("GET", path, memberToken, "")
	if status != 200 || after != before {
		t.Errorf("restricted catalogue changed after refresh: %d %s, before %s", status, after, before)
	}
	if refreshed.Code != 500 || !strings.Contains(refreshed.Body.String(), "Lantern could not complete this request.") {
		t.Errorf("malformed refresh: %d %s", refreshed.Code, refreshed.Body.String())
	}
	if got := count(t, f, "SELECT COUNT(*) FROM titles WHERE id='metadata-film' AND name='Rated film' AND age_rating=15 AND overview='Original overview' AND poster='original.jpg'"); got != 1 {
		t.Error("malformed certification changed the stored title")
	}
}

func TestTMDBImportSurvivesItsFirstWaiterLeaving(t *testing.T) {
	var calls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{}, 1)
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			fmt.Fprint(w, `{"id":82,"title":"Shared import"}`)
		case <-r.Context().Done():
		}
	})
	defer close(release)
	f, _, router := newMetadataFixture(t, client)
	waiting := make(chan struct{})
	var watchClock atomic.Bool
	clock := client.now
	client.now = func() time.Time {
		if watchClock.Swap(false) {
			close(waiting)
		}
		return clock()
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	first, disconnect := context.WithCancel(ctx)
	defer disconnect()
	send := func(ctx context.Context) <-chan int {
		result := make(chan int, 1)
		r := httptest.NewRequestWithContext(ctx, "POST", "/api/metadata/import", strings.NewReader(`{"kind":"movie","providerId":82}`))
		r.Header.Set("X-Lantern-Request", "1")
		r.Header.Set("Cookie", "lantern_device="+ownerToken)
		handler, ok := router.Claim(r)
		if !ok {
			t.Fatal("metadata import was not claimed")
		}
		go func() {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			result <- w.Code
		}()
		return result
	}
	firstResult := send(first)
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("provider request did not start")
	}
	watchClock.Store(true)
	secondResult := send(ctx)
	select {
	case <-waiting:
	case <-ctx.Done():
		t.Fatal("the second import did not join the provider request")
	}
	disconnect()
	select {
	case <-firstResult:
	case <-ctx.Done():
		t.Fatal("the disconnected import kept waiting for its provider")
	}
	release <- struct{}{}
	select {
	case status := <-secondResult:
		if status != 200 {
			t.Errorf("the remaining import answered %d", status)
		}
	case <-ctx.Done():
		t.Fatal("the remaining import did not finish")
	}
	if calls.Load() != 1 || count(t, f, "SELECT COUNT(*) FROM title_metadata WHERE provider_id=82") != 1 {
		t.Errorf("expected one provider call and one committed title, got %d calls", calls.Load())
	}
}

func TestMetadataSeasonHandlesLegacyDatesBeforeCommitting(t *testing.T) {
	for _, tc := range []struct {
		name, date string
		status     int
		loaded     int
	}{
		{"supported", "31 Dec 1999", 200, 1},
		{"unproven", "31 December 1999 GMT", 409, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				fmt.Fprint(w, `{"season_number":2,"episodes":[{"episode_number":1,"name":"Refreshed episode"}]}`)
			})
			f, _, router := newMetadataFixture(t, client)
			storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind) VALUES('metadata-series','Series','series')")
			storetest.Exec(t, f.raw, "INSERT INTO title_metadata(title_id,provider_id,kind,details) VALUES('metadata-series',84,'series',?)", fmt.Sprintf(`{"refreshedAt":%q}`, tc.date))
			storetest.Exec(t, f.raw, "INSERT INTO title_seasons(title_id,number,name,episode_count) VALUES('metadata-series',2,'Season 2',1)")
			storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES('native-ep','metadata-series',2,1,'Original episode')")
			r := httptest.NewRequest("POST", "/api/metadata/metadata-series/seasons/2", nil)
			r.Header.Set("X-Lantern-Request", "1")
			r.Header.Set("Cookie", "lantern_device="+ownerToken)
			handler, ok := router.Claim(r)
			if !ok {
				t.Fatal("metadata season route was not claimed")
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Errorf("season load returned %d %s, want %d", w.Code, w.Body.String(), tc.status)
			}
			if tc.loaded == 1 && (!strings.Contains(w.Body.String(), fmt.Sprintf(`"refreshedAt":%q`, tc.date)) ||
				!strings.Contains(w.Body.String(), `"name":"Refreshed episode"`)) {
				t.Errorf("season response lost its date or updated episode: %s", w.Body.String())
			}
			if got := count(t, f, "SELECT loaded FROM title_seasons WHERE title_id='metadata-series'"); got != tc.loaded {
				t.Errorf("stored loaded=%d, want %d", got, tc.loaded)
			}
			if got := count(t, f, "SELECT COUNT(*) FROM episodes WHERE id='native-ep' AND name='Refreshed episode'"); got != tc.loaded {
				t.Errorf("stored %d refreshed episodes, want %d", got, tc.loaded)
			}
			if got := calls.Load(); int(got) != tc.loaded {
				t.Errorf("provider was called %d times, want %d", got, tc.loaded)
			}
		})
	}
}

func TestTMDBRefreshKeepsConfirmedSourceFieldsAndPublishedArtwork(t *testing.T) {
	client := metadataFake(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"id":1855,"title":"Automatic provider name","overview":"Automatic overview","release_date":"2021-08-03","poster_path":"/new.jpg","backdrop_path":"/backdrop.jpg","genres":[{"name":"Drama"}],"tagline":"New provider details"}`)
	})
	f, h, _ := newMetadataFixture(t, client)
	router, disabled, err := api.NewRouter(t.Context(), f.kernel, append(h.Routes(), metadataArtworkRoute()), api.Selection{Groups: []string{MetadataGroup, artworkGroup}})
	if err != nil || len(disabled) != 0 {
		t.Fatal(err, disabled)
	}
	const hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const titleID = "library-reviewed"
	poster := "/api/artwork/" + titleID + "/poster/" + hash[:32]
	storetest.Exec(t, f.raw, "INSERT INTO titles(id,name,kind,year,overview,age_rating,poster) VALUES(?, 'Reviewed name', 'movie', 2000, 'Reviewed overview', 15, ?)", titleID, poster)
	storetest.Exec(t, f.raw, `INSERT INTO metadata_source_changes(id,review_id,title_id,source,server_id,item_id,actor_id,actor_account_id,fields,before,after,at)
		VALUES('change-1','confirmed-review',?,'jellyfin','server','item','owner','home','["name","overview","poster","identity"]','{}','{}',1)`, titleID)
	storetest.Exec(t, f.raw, `INSERT INTO metadata_source_identities(source,server_id,item_id,kind,provider,provider_id,title_id,review_id,change_id,actor_id,at)
		VALUES('jellyfin','server','item','movie','tmdb',1855,?,'confirmed-review','change-1','owner',1)`, titleID)
	storetest.Exec(t, f.raw, "INSERT INTO artwork_blobs(sha256,mime,width,height,size,bytes,created_at) VALUES(?,'image/png',64,64,4,?,1)", hash, []byte("test"))
	storetest.Exec(t, f.raw, "INSERT INTO title_artwork(title_id,slot,sha256,source,source_server,source_item,change_id,at) VALUES(?,'poster',?,'jellyfin','server','item','change-1',1)", titleID, hash)
	for _, input := range []string{
		`{"kind":"movie","providerId":1855,"targetId":"library-reviewed"}`,
		`{"kind":"movie","providerId":1855}`,
	} {
		title := metadataCall(t, router, "POST", "/api/metadata/import", ownerToken, input, 200)
		want := map[string]any{
			"name": "Reviewed name", "overview": "Reviewed overview", "ageRating": float64(15), "poster": poster,
			"year": float64(2021), "backdrop": "https://image.tmdb.org/t/p/w1280/backdrop.jpg",
		}
		for field, expected := range want {
			if actual := metadataField(title, field); actual != expected {
				t.Errorf("%s = %v, want %v", field, actual, expected)
			}
		}
		if genre := metadataArray(metadataField(title, "genres"), 1); len(genre) != 1 || genre[0] != "Drama" {
			t.Errorf("unreviewed genres did not refresh: %v", genre)
		}
		if tagline := metadataField(metadataField(title, "metadata"), "tagline"); tagline != "New provider details" {
			t.Errorf("provider details did not refresh: %v", tagline)
		}
	}
	r := httptest.NewRequest("GET", poster, nil)
	r.Header.Set("Cookie", "lantern_device="+ownerToken)
	handler, ok := router.Claim(r)
	if !ok {
		t.Fatal("metadata artwork was not claimed")
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	expect(t, w.Code, w.Body.String(), 200, "test")
}

func TestJellyfinMetadataBaseMatchesNodeURL(t *testing.T) {
	for _, tc := range []struct{ raw, canonical string }{
		{"http://127.0.0.1/unused/../jelly/", "http://127.0.0.1/jelly/"},
		{`  HtTP:\0x7f.01:00080\old\.%2E\jelly\\  `, "http://127.0.0.1/jelly/"},
		{"http:0177.1:00081/jelly", "http://127.0.0.1:81/jelly/"},
		{"https:////127.1:00443/one/%2e%2E/jelly//", "https://127.0.0.1/jelly/"},
		{"https://%E2%98%83.Example:/p/é%2f%zz|^[]{}", "https://xn--n3h.example/p/%C3%A9%2f%zz|%5E[]%7B%7D/"},
		{"http://[0:0:0:0:0:ffff:127.0.0.1]:080/a//b//", "http://[::ffff:7f00:1]/a//b/"},
		{"http://:@EXAMPLE.com/a?", "http://example.com/a/?"},
		{"http://@EXAMPLE.com/a#", "http://example.com/a/#"},
		{"http://EXAMPLE.com/a?#", "http://example.com/a/?#"},
		{"http://EXAMP\tLE.com/je\nlly", "http://example.com/jelly/"},
		{"http://a_b--.Local./a;=+!'(),$~", "http://a_b--.local./a;=+!'(),$~/"},
		{"http://xn--a/a", "http://xn--a/a/"},
		{"http://ࡻb/a", "http://xn--b-0ld/a/"},
		{"http://क्‍ष/a", "http://xn--11b2ezcw70k/a/"},
		{"http://اب࢚ب.com/a", ""},
		{"http://é.xn--a/a", ""},
		{"http://127.0.0.9:65536/jelly", ""},
		{"http://127.0.0.09/jelly", ""},
		{"http://[::1%25lo]/jelly", ""},
		{"http://user@localhost/jelly", ""},
		{"http://localhost/jelly?a", ""},
		{"http://localhost/jelly#x", ""},
		{"ftp://localhost/jelly", ""},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			base, err := jellyfinMetadataBase(tc.raw)
			if tc.canonical == "" {
				if err == nil {
					t.Errorf("accepted a disallowed URL as %s", base)
				}
			} else if err != nil || base.String() != tc.canonical {
				t.Errorf("got %v, %v, want %s", base, err, tc.canonical)
			}
		})
	}
}

func TestJellyfinMetadataInternationalHostUsesNodesByteLimit(t *testing.T) {
	for _, size := range []int{8192, 8193} {
		_, err := jellyfinMetadataBase("http://" + strings.Repeat("é", size))
		if want := size == 8192; (err == nil) != want {
			t.Errorf("%d-byte host: %v, accepted=%v, want %v", size*2, err, err == nil, want)
		}
	}
}

func TestJellyfinMetadataTransportUsesTheCanonicalBasePath(t *testing.T) {
	for _, tc := range []struct{ rawPath, requestPath string }{
		{"/unused/../jelly/", "/jelly/System/Info"},
		{"/unused/%2e%2E//jelly%2fwith|pipe//", "//jelly%2fwith|pipe/System/Info"},
	} {
		t.Run(tc.requestPath, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				requestPath := strings.TrimPrefix(r.RequestURI, "http://"+r.Host)
				if requestPath != tc.requestPath {
					t.Errorf("requested %s", requestPath)
					http.NotFound(w, r)
					return
				}
				fmt.Fprint(w, `{"ServerName":"Fixture Jellyfin"}`)
			}))
			t.Cleanup(server.Close)
			base, err := jellyfinMetadataBase(server.URL + tc.rawPath)
			if err != nil {
				t.Fatal(err)
			}
			config := jellyfinMetadataConfig{base: base, client: server.Client()}
			info, err := config.getJSON(t.Context(), "System/Info")
			if err != nil || metadataField(info, "ServerName") != "Fixture Jellyfin" {
				t.Errorf("health check gave %v, %v", info, err)
			}
			for _, outside := range []string{"../outside", "%2e%2e/outside", "http://127.0.0.1:1/outside"} {
				if _, err := config.getJSON(t.Context(), outside); err == nil {
					t.Errorf("transport accepted an endpoint outside the canonical base: %q", outside)
				}
			}
			if calls.Load() != 1 {
				t.Errorf("expected one in-base request, got %d", calls.Load())
			}
		})
	}
}
