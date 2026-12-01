package routes

import (
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
	"lantern/internal/store/storetest"
)

func arrTestJob(t *testing.T, series bool) (arrJob, *fixture) {
	t.Helper()
	root := t.TempDir()
	mediaKind := "movies"
	if series {
		mediaKind = "series"
	}
	env := nodeenv.Options{Media: media.Options{
		Libraries: fmt.Sprintf(`[{"id":"local","name":"Local","kind":%q,"path":%q}]`, mediaKind, root),
	}}
	path, release, err := store.PrepareSchema(t.Context(), filepath.Join(t.TempDir(), "arr.sqlite"), true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(release)
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	kernel := api.NewKernel(api.Options{Store: db, Clock: func() time.Time { return time.UnixMilli(now) }})
	t.Cleanup(kernel.Close)
	f := &fixture{raw: storetest.Raw(t, path), env: env, kernel: kernel}
	storetest.Exec(t, f.raw, "INSERT INTO accounts (id,username,name,password,is_admin) VALUES ('home','owner','Home','',1)")
	storetest.Exec(t, f.raw, "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES ('owner','home','Owner','amber',1)")
	tables := arrTableGroup(series)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,age_rating,external_ids) VALUES ('title','Feature',?,14,?)", tables.kind, `{"tmdb":10,"tvdb":20}`)
	storetest.Exec(t, f.raw, "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('title',10,?,?)", tables.kind, `{"originalLanguage":"en"}`)
	storetest.Exec(t, f.raw, "INSERT INTO interests (id,title_id,profile_id) VALUES ('request','title','owner')")
	if series {
		storetest.Exec(t, f.raw, "INSERT INTO request_decisions (interest_id,state,seasons) VALUES ('request','approved','[1]')")
		storetest.Exec(t, f.raw, "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('title',1,'Season',1,1)")
		storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES ('episode','title',1,1,'First')")
	}
	job := arrJob{service: newArrRoutes(f.env), titleID: "title", tables: tables}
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
		job.title, err = firstRow(s, "SELECT * FROM titles WHERE id='title'")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	return job, f
}

func TestArrSubmissionClaimHasOneOwner(t *testing.T) {
	for _, series := range []bool{false, true} {
		t.Run(arrTableGroup(series).app, func(t *testing.T) {
			job, f := arrTestJob(t, series)
			library := f.env.Media.Resolve().Libraries[0]
			_, device, inode, err := arrStat(library.Physical)
			if err != nil {
				t.Fatal(err)
			}
			raw := fmt.Sprintf(`{"root":{"id":1,"path":%q,"libraryId":"local","device":%q,"inode":%q},"profile":{"name":"Profile","upgradeAllowed":false,"allowedHeights":[480]},"audio":{"original":{"customFormatId":1}}}`, library.Physical, device, inode)
			translation, err := jsjson.Parse(raw)
			if err != nil {
				t.Fatal(err)
			}
			err = job.access.write(func(w *api.Writing) error {
				target := arrTarget{id: "managed", app: "radarr", revision: "target"}
				if series {
					target.app = "sonarr"
				}
				if err := job.tables.enable(w, arrObservation{target: target, fingerprint: "fingerprint"}, "review", raw); err != nil {
					return err
				}
				if series {
					intent, err := job.seriesIntent(&w.Scope, []int{1}, []arrNativeEpisode{{"episode", 1, 1, 123}}, "review")
					if err != nil {
						return err
					}
					if _, err := w.Exec(`INSERT INTO arr_series_submissions
						(id,title_id,tier,target_id,config_revision,fingerprint,translation_digest,translation,tvdb_id,scope,intent,phase,state,created_by,created_at,updated_at)
						VALUES ('submission','title','standard','managed','target','fingerprint','review',?,20,'[1]',?,'monitor','planned','owner',1,1)`, raw, intent); err != nil {
						return err
					}
					_, err = w.Exec("INSERT INTO arr_series_episodes (submission_id,episode_id,season,number,tvdb_episode_id) VALUES ('submission','episode',1,1,123)")
					return err
				}
				intent, err := job.movieIntent(&w.Scope, job.title, "review")
				if err != nil {
					return err
				}
				_, err = w.Exec(`INSERT INTO arr_submissions
					(id,title_id,kind,tier,target_id,config_revision,fingerprint,translation_digest,translation,tmdb_id,intent,state,search_on_add,created_by,created_at,updated_at)
					VALUES ('submission','title','movie','standard','managed','target','fingerprint','review',?,10,?,'planned',1,'owner',1,1)`, raw, intent)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			_, submission, err := job.status()
			if err != nil {
				t.Fatal(err)
			}
			var group sync.WaitGroup
			start := make(chan struct{})
			claims := make(chan string, 8)
			for range cap(claims) {
				group.Go(func() {
					<-start
					var owner string
					var err error
					if series {
						owner, err = job.claimSeries(submission, translation, "monitor", "sending", nil)
					} else {
						owner, _, err = job.claimMovie(submission, translation)
					}
					if err != nil {
						t.Error(err)
					}
					if owner != "" {
						claims <- owner
					}
				})
			}
			close(start)
			group.Wait()
			if len(claims) != 1 {
				t.Fatalf("got %d submission owners", len(claims))
			}
			owner := <-claims
			var recorded string
			var until int64
			if err := f.raw.QueryRow("SELECT claim_owner,claim_until FROM "+job.tables.submissions).Scan(&recorded, &until); err != nil || recorded != owner || until != now+arrClaimMillis {
				t.Fatalf("durable claim state %q %d %v", recorded, until, err)
			}
			var count int
			if err := f.raw.QueryRow("SELECT COUNT(*) FROM " + job.tables.events).Scan(&count); err != nil || count != 1 {
				t.Fatalf("submission claim events %d, %v", count, err)
			}
		})
	}
}

func TestArrRouteAndNativeDispatchCannotBothClaimTheTitle(t *testing.T) {
	job, f := arrTestJob(t, false)
	start := make(chan struct{})
	results := make(chan error, 2)
	var group sync.WaitGroup
	group.Go(func() {
		<-start
		results <- job.access.write(func(w *api.Writing) error {
			if err := job.tables.refuseNativeWork(&w.Scope); err != nil {
				return err
			}
			target := arrTarget{id: "radarr", app: "radarr", revision: "revision"}
			return job.tables.enable(w, arrObservation{target: target, fingerprint: "fingerprint"}, "review", "{}")
		})
	})
	group.Go(func() {
		<-start
		results <- job.access.write(func(w *api.Writing) error {
			if err := job.service.NativeScope(&w.Scope, job.titleID); err != nil {
				return err
			}
			_, err := w.Exec(`INSERT INTO download_jobs
				(id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,state,selected_by)
				VALUES ('download','title',?,'Release',1,'Indexer','{}','submitting','owner')`, strings.Repeat("a", 40))
			return err
		})
	})
	close(start)
	group.Wait()
	first, second := <-results, <-results
	if first == nil && !arrIsConflict(second) || second == nil && !arrIsConflict(first) || first != nil && second != nil {
		t.Fatalf("got concurrent results %v and %v", first, second)
	}
	var routes, downloads int
	if err := f.raw.QueryRow("SELECT (SELECT COUNT(*) FROM arr_routes),(SELECT COUNT(*) FROM download_jobs)").Scan(&routes, &downloads); err != nil || routes+downloads != 1 {
		t.Fatalf("durable owner rows %d and %d, %v", routes, downloads, err)
	}
}
