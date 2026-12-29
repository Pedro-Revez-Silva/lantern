package routes

import (
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func unratedDownloadPolicy(t *testing.T, f *fixture, titleID string) downloadJobPolicy {
	t.Helper()
	var policy downloadJobPolicy
	err := f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
		profile, found, err := b.LiveProfile("owner")
		if err != nil {
			return err
		}
		if !found {
			return fmt.Errorf("owner profile unavailable")
		}
		scope := &b.As(profile).Scope
		title, err := firstRow(scope, "SELECT * FROM titles WHERE id=?", titleID)
		if err != nil {
			return err
		}
		if title == nil {
			return fmt.Errorf("title %s unavailable", titleID)
		}
		policy, _, err = downloadPolicyFor(scope, title)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return policy
}

func TestUnratedNonFamilyPolicyDefaultsToOriginalAudio(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{})
	insert := func(id, kind, genres string, rating any, provider int, language string) {
		storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES (?,?,?,2024,?,?)", id, id, kind, rating, genres)
		if language != "" {
			storetest.Exec(t, f.raw, `INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)`, id, provider, kind, `{"originalLanguage":"`+language+`"}`)
		}
	}
	insert("unrated", "movie", "[]", nil, 1, "en")
	insert("family", "movie", `["Family"]`, nil, 2, "en")
	insert("animation", "movie", `["Animation"]`, nil, 3, "en")
	insert("restricted", "movie", "[]", nil, 4, "en")
	insert("declined", "movie", "[]", nil, 5, "en")
	insert("show", "series", `["Drama"]`, nil, 6, "en")
	insert("family-series", "series", `["Family","Animation"]`, nil, 9, "en")
	insert("rated", "movie", "[]", 6, 7, "")
	insert("nolanguage", "movie", "[]", nil, 8, "")

	unrated := unratedDownloadPolicy(t, f, "unrated")
	if unrated.Audio != "original" || fmt.Sprint(unrated.Reasons) != "[Unrated non-family title defaults to original audio. Original audio required: EN.]" {
		t.Fatalf("unrated policy = %+v", unrated)
	}
	for _, id := range []string{"family", "animation", "rated"} {
		if policy := unratedDownloadPolicy(t, f, id); policy.Audio != "pt-PT" {
			t.Fatalf("%s policy = %+v", id, policy)
		}
	}
	if policy := unratedDownloadPolicy(t, f, "show"); policy.Audio != "original" {
		t.Fatalf("series policy = %+v", policy)
	}
	familySeries := unratedDownloadPolicy(t, f, "family-series")
	if familySeries.Audio != "blocked" || fmt.Sprint(familySeries.Reasons) != "[Classify this title before acquisition; an unknown rating is not an older-audience classification.]" {
		t.Fatalf("family series policy = %+v", familySeries)
	}
	nolanguage := unratedDownloadPolicy(t, f, "nolanguage")
	if nolanguage.Audio != "blocked" || fmt.Sprint(nolanguage.Reasons) != "[Unrated non-family title defaults to original audio. Record the original audio language before selecting a release.]" {
		t.Fatalf("missing language policy = %+v", nolanguage)
	}

	storetest.Exec(t, f.raw, "UPDATE profiles SET age_limit=13 WHERE id='member'")
	storetest.Exec(t, f.raw, "INSERT INTO interests (id,profile_id,title_id,withdrawn) VALUES ('restricted-interest','member','restricted',0),('declined-interest','member','declined',0)")
	storetest.Exec(t, f.raw, "INSERT INTO request_decisions (interest_id,state) VALUES ('declined-interest','declined')")
	restricted := unratedDownloadPolicy(t, f, "restricted")
	if restricted.Audio != "blocked" || !strings.Contains(fmt.Sprint(restricted.Reasons), "Classify this title before acquisition; an unknown rating is not an older-audience classification.") {
		t.Fatalf("age-limited policy = %+v", restricted)
	}
	if policy := unratedDownloadPolicy(t, f, "declined"); policy.Audio != "original" {
		t.Fatalf("declined requester policy = %+v", policy)
	}
}

func TestUnratedHouseholdAgeLimitBlocksAcquisition(t *testing.T) {
	f := newFixtureWith(t, nodeenv.Options{})
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,year,age_rating,genres) VALUES ('household','Household Film','movie',2024,NULL,'[]')")
	storetest.Exec(t, f.raw, `INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('household',10,'movie','{"originalLanguage":"en"}')`)
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id,username,name,password,age_limit) VALUES ('limited-home','limited-home','Limited Home','',10)")
	storetest.Exec(t, f.raw, "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('limited-profile','limited-home','Limited Profile','blue',NULL)")
	storetest.Exec(t, f.raw, "INSERT INTO interests (id,profile_id,title_id,withdrawn) VALUES ('unrestricted-interest','owner','household',0),('limited-interest','limited-profile','household',0)")
	storetest.Exec(t, f.raw, "INSERT INTO request_decisions (interest_id,state) VALUES ('unrestricted-interest','approved'),('limited-interest','approved')")
	blocked := unratedDownloadPolicy(t, f, "household")
	if blocked.Audio != "blocked" || !strings.Contains(fmt.Sprint(blocked.Reasons), "Classify this title before acquisition; an unknown rating is not an older-audience classification.") {
		t.Fatalf("household limited approved policy = %+v", blocked)
	}
	storetest.Exec(t, f.raw, "UPDATE request_decisions SET state='pending' WHERE interest_id='limited-interest'")
	if policy := unratedDownloadPolicy(t, f, "household"); policy.Audio != "blocked" {
		t.Fatalf("household limited pending policy = %+v", policy)
	}
	storetest.Exec(t, f.raw, "UPDATE request_decisions SET state='declined' WHERE interest_id='limited-interest'")
	if policy := unratedDownloadPolicy(t, f, "household"); policy.Audio != "original" {
		t.Fatalf("household limited declined policy = %+v", policy)
	}
	storetest.Exec(t, f.raw, "UPDATE request_decisions SET state='approved' WHERE interest_id='limited-interest'")
	storetest.Exec(t, f.raw, "UPDATE interests SET withdrawn=1 WHERE id='limited-interest'")
	if policy := unratedDownloadPolicy(t, f, "household"); policy.Audio != "original" {
		t.Fatalf("household limited withdrawn policy = %+v", policy)
	}
}

func TestUnratedSeriesFamilyBlocksSonarrPlan(t *testing.T) {
	job, f := arrTestJob(t, true)
	storetest.Exec(t, f.raw, "UPDATE titles SET age_rating=NULL, genres='[\"Family\",\"Animation\"]' WHERE id='title'")
	storetest.Exec(t, f.raw, `INSERT INTO arr_series_routes (kind,tier,target_id,config_revision,fingerprint,translation,digest,enabled_by,enabled_at)
		VALUES ('series','standard','managed','revision','fingerprint','{"root":{},"profile":{},"audio":{"original":{"customFormatId":1}}}','review','owner',1)`)
	var policy downloadJobPolicy
	var refusal error
	var route media.Row
	err := job.access.read(func(s *api.Scope) error {
		title, err := firstRow(s, "SELECT * FROM titles WHERE id='title'")
		if err != nil {
			return err
		}
		job.title = title
		policy, _, err = downloadPolicyFor(s, title)
		if err != nil {
			return err
		}
		translation, err := jsjson.Parse(`{"audio":{"original":{"customFormatId":1}},"profile":{"name":"Profile","allowedHeights":[720]}}`)
		if err != nil {
			return err
		}
		refusal = job.seriesRefusal(s, title, translation)
		route, err = firstRow(s, "SELECT * FROM arr_series_routes WHERE kind='series' AND tier='standard'")
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if policy.Audio != "blocked" || !strings.Contains(fmt.Sprint(policy.Reasons), "Classify this title before acquisition; an unknown rating is not an older-audience classification.") {
		t.Fatalf("family series policy = %+v", policy)
	}
	if refusal == nil || !strings.Contains(refusal.Error(), "Classify this title before acquisition") {
		t.Fatalf("Sonarr refusal = %v", refusal)
	}
	outcome, err := job.planSeries(route)
	if err != nil {
		t.Fatal(err)
	}
	if outcome.State != "review" || !strings.Contains(outcome.Message, "Classify this title before acquisition") || !strings.Contains(outcome.Message, "Nothing was sent to Sonarr.") {
		t.Fatalf("Sonarr plan outcome = %+v", outcome)
	}
	var submissions int
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM arr_series_submissions").Scan(&submissions); err != nil || submissions != 0 {
		t.Fatalf("Sonarr submissions = %d, %v", submissions, err)
	}
	storetest.Exec(t, f.raw, "UPDATE titles SET genres='[\"Drama\"]' WHERE id='title'")
	if policy := unratedDownloadPolicyFromJob(t, job); policy.Audio != "original" {
		t.Fatalf("drama series policy = %+v", policy)
	}
	var dramaRefusal error
	err = job.access.read(func(s *api.Scope) error {
		title, err := firstRow(s, "SELECT * FROM titles WHERE id='title'")
		if err != nil {
			return err
		}
		translation, err := jsjson.Parse(`{"audio":{"original":{"customFormatId":1}},"profile":{"name":"Profile","allowedHeights":[720]}}`)
		if err != nil {
			return err
		}
		dramaRefusal = job.seriesRefusal(s, title, translation)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if dramaRefusal != nil {
		t.Fatalf("drama Sonarr refusal = %v", dramaRefusal)
	}
}

func unratedDownloadPolicyFromJob(t *testing.T, job arrJob) downloadJobPolicy {
	t.Helper()
	var policy downloadJobPolicy
	err := job.access.read(func(s *api.Scope) error {
		title, err := firstRow(s, "SELECT * FROM titles WHERE id='title'")
		if err != nil {
			return err
		}
		policy, _, err = downloadPolicyFor(s, title)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return policy
}

func createMovieArrTables(t *testing.T, db *sql.DB) {
	t.Helper()
	for _, statement := range []string{
		`CREATE TABLE IF NOT EXISTS arr_targets (
			id TEXT PRIMARY KEY, app TEXT NOT NULL CHECK(app IN ('radarr')), config_revision TEXT NOT NULL,
			fingerprint TEXT NOT NULL, version TEXT NOT NULL, facts TEXT NOT NULL,
			verified_by TEXT NOT NULL REFERENCES profiles(id), verified_at INTEGER NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS arr_routes (
			kind TEXT NOT NULL CHECK(kind IN ('movie')), tier TEXT NOT NULL CHECK(tier IN ('standard')),
			target_id TEXT NOT NULL, config_revision TEXT NOT NULL, fingerprint TEXT NOT NULL,
			translation TEXT NOT NULL, digest TEXT NOT NULL,
			upgrade_acknowledged INTEGER NOT NULL CHECK(upgrade_acknowledged IN (0,1)),
			enabled_by TEXT NOT NULL REFERENCES profiles(id), enabled_at INTEGER NOT NULL, PRIMARY KEY(kind,tier))`,
		`CREATE TABLE IF NOT EXISTS arr_route_events (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, tier TEXT NOT NULL,
			action TEXT NOT NULL CHECK(action IN ('enabled','disabled')), target_id TEXT NOT NULL,
			digest TEXT NOT NULL, actor_id TEXT NOT NULL REFERENCES profiles(id), at INTEGER NOT NULL)`,
		`CREATE TABLE IF NOT EXISTS arr_submissions (
			id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id),
			kind TEXT NOT NULL CHECK(kind IN ('movie')), tier TEXT NOT NULL CHECK(tier IN ('standard')),
			target_id TEXT NOT NULL, config_revision TEXT NOT NULL, fingerprint TEXT NOT NULL,
			translation_digest TEXT NOT NULL, translation TEXT NOT NULL, tmdb_id INTEGER NOT NULL,
			arr_id INTEGER, intent TEXT NOT NULL,
			state TEXT NOT NULL CHECK(state IN ('planned','submitting','unknown','failed','added','adopted','mismatch','conflict','removed','searching','downloading','importing','arr-imported','nonconforming','available')),
			message TEXT NOT NULL DEFAULT '', progress REAL,
			search_on_add INTEGER NOT NULL CHECK(search_on_add IN (0,1)), sent_at INTEGER,
			claim_owner TEXT, claim_until INTEGER NOT NULL DEFAULT 0, file_id TEXT, proof TEXT,
			created_by TEXT NOT NULL REFERENCES profiles(id), created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL, resolved_at INTEGER, resolved_by TEXT REFERENCES profiles(id),
			resolution TEXT)`,
		`CREATE UNIQUE INDEX IF NOT EXISTS arr_submissions_open ON arr_submissions(title_id,tier) WHERE resolved_at IS NULL`,
		`CREATE INDEX IF NOT EXISTS arr_submissions_title ON arr_submissions(title_id,created_at)`,
		`CREATE TABLE IF NOT EXISTS arr_submission_events (
			id TEXT PRIMARY KEY, submission_id TEXT NOT NULL REFERENCES arr_submissions(id),
			kind TEXT NOT NULL, message TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', at INTEGER NOT NULL)`,
		`CREATE INDEX IF NOT EXISTS arr_submission_events_submission ON arr_submission_events(submission_id,at)`,
	} {
		storetest.Exec(t, db, statement)
	}
}

func TestUnratedNonFamilyRadarrJobSubmits(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	keyFile := filepath.Join(t.TempDir(), "radarr.key")
	if err := os.WriteFile(keyFile, []byte(strings.Repeat("r", 32)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var (
		mu         sync.Mutex
		posts      []string
		created    bool
		filmPath   = filepath.Join(root, "Feature (2024)")
		radarrRoot = root
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/system/status":
			fmt.Fprint(w, `{"appName":"Radarr","instanceName":"Radarr","urlBase":"","version":"6.4.4.10685"}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/qualityprofile":
			fmt.Fprint(w, `[{"id":1,"name":"Original required","upgradeAllowed":false,"cutoff":7,"minFormatScore":10,"cutoffFormatScore":0,"language":{"id":-2,"name":"Original"},"items":[{"quality":{"id":4,"name":"720p","resolution":720},"items":[],"allowed":true}],"formatItems":[{"format":1,"score":10}]}]`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/rootfolder":
			fmt.Fprintf(w, `[{"id":1,"path":%q}]`, radarrRoot)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/tag":
			fmt.Fprint(w, `[{"id":1,"label":"lantern"}]`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/customformat":
			fmt.Fprint(w, `[{"id":1,"name":"Original audio","specifications":[{"implementation":"LanguageSpecification","negate":false,"required":true,"fields":[{"name":"value","value":-2},{"name":"exceptLanguage","value":false}]}]}]`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/movie":
			mu.Lock()
			hasFilm := created
			mu.Unlock()
			if hasFilm {
				fmt.Fprintf(w, `[{"id":1,"tmdbId":10,"title":"Feature","monitored":true,"qualityProfileId":1,"rootFolderPath":%q,"path":%q,"tags":[1],"hasFile":false}]`, radarrRoot, filmPath)
			} else {
				fmt.Fprint(w, `[]`)
			}
		case r.Method == http.MethodPost && r.URL.Path == "/api/v3/movie":
			raw, _ := io.ReadAll(r.Body)
			mu.Lock()
			posts = append(posts, string(raw))
			created = true
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			fmt.Fprintf(w, `{"id":1,"tmdbId":10,"title":"Feature","monitored":true,"qualityProfileId":1,"rootFolderPath":%q,"path":%q,"tags":[1],"hasFile":false}`, radarrRoot, filmPath)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/queue":
			fmt.Fprint(w, `{"page":1,"pageSize":50,"totalRecords":0,"records":[]}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v3/moviefile":
			fmt.Fprint(w, `[]`)
		default:
			t.Errorf("unexpected Radarr request %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)

	env := nodeenv.Options{
		ArrTargets: fmt.Sprintf(`[{"id":"radarr","app":"radarr","url":%q,"apiKeyFile":%q}]`, server.URL+"/", keyFile),
		Media: media.Options{
			Libraries:         fmt.Sprintf(`[{"id":"films","name":"Films","path":%q,"kind":"movies"}]`, root),
			PlaybackCacheRoot: filepath.Join(t.TempDir(), "vod"),
			LiveCacheRoot:     filepath.Join(t.TempDir(), "live"),
		},
	}
	f := newFixtureWith(t, env)
	createMovieArrTables(t, f.raw)
	storetest.Exec(t, f.raw, `INSERT INTO titles (id,name,kind,year,age_rating,genres,external_ids) VALUES ('unrated','Feature','movie',2024,NULL,'[]','{"tmdb":10}')`)
	storetest.Exec(t, f.raw, `INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('unrated',10,'movie','{"originalLanguage":"en"}')`)
	storetest.Exec(t, f.raw, `INSERT INTO interests (id,title_id,profile_id,withdrawn) VALUES ('request','unrated','owner',0)`)
	storetest.Exec(t, f.raw, `INSERT INTO request_decisions (interest_id,state,seasons) VALUES ('request','approved','null')`)
	storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")

	service := newArrRoutes(f.env)
	target, err := configuredArrTarget(service.targets, service.problems, "radarr")
	if err != nil {
		t.Fatal(err)
	}
	observation, err := service.observe(t.Context(), target)
	if err != nil {
		t.Fatal(err)
	}
	raw := fmt.Sprintf(`{"targetId":"radarr","kind":"movie","tier":"standard","qualityProfileId":1,"rootFolderPath":%q,"tags":[1],"minimumAvailability":"released","searchOnAdd":true,"audio":{"original":{"customFormatId":1}}}`, radarrRoot)
	parsed, err := jsjson.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	review, err := service.reviewTranslation(observation, parsed.(*jsjson.Object))
	if err != nil {
		t.Fatal(err)
	}
	stored, err := review.stored()
	if err != nil {
		t.Fatal(err)
	}
	if err := f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
		profile, _, err := b.LiveProfile("owner")
		if err != nil {
			return err
		}
		w := b.As(profile)
		if err := saveArrObservation(w, observation); err != nil {
			return err
		}
		return radarrTables.enable(w, observation, review.Digest, stored)
	}); err != nil {
		t.Fatal(err)
	}

	job := arrJob{service: service, titleID: "unrated", tables: radarrTables}
	job.access.ctx, job.access.kernel = t.Context(), f.kernel
	job.access.read = func(fn func(*api.Scope) error) error {
		return f.kernel.BackgroundRead(t.Context(), func(b *api.Background) error {
			profile, _, err := b.LiveProfile("owner")
			if err != nil {
				return err
			}
			return fn(&b.As(profile).Scope)
		})
	}
	job.access.write = func(fn func(*api.Writing) error) error {
		return f.kernel.BackgroundWrite(t.Context(), func(b *api.Background) error {
			profile, _, err := b.LiveProfile("owner")
			if err != nil {
				return err
			}
			return fn(b.As(profile))
		})
	}
	if err := job.access.read(func(s *api.Scope) error {
		var err error
		job.title, err = firstRow(s, "SELECT * FROM titles WHERE id='unrated'")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	outcome, err := job.runMovie()
	if err != nil {
		t.Fatal(err)
	}
	if outcome.State == "review" {
		t.Fatalf("unrated film stopped for review: %s", outcome.Message)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(posts) != 1 || !strings.Contains(posts[0], `"tmdbId":10`) {
		t.Fatalf("Radarr posts = %v", posts)
	}
	var state string
	if err := f.raw.QueryRow("SELECT state FROM arr_submissions WHERE title_id='unrated'").Scan(&state); err != nil || state != "searching" {
		t.Fatalf("submission state = %q, %v", state, err)
	}
}
