package backgroundjobs

import (
	"context"
	"slices"
	"testing"
	"time"

	"lantern/internal/api"
	"lantern/internal/store/storetest"
)

func TestStoredJobPayloadDoesNotBlockLaterJobs(t *testing.T) {
	for _, test := range []struct {
		name, data, finalData string
		recover               bool
		wantCalls, attempts   int
		events                []string
	}{
		{"array", "[]", "[]", false, 1, 1, []string{"started", "review", "started", "review"}},
		{"recovered array", `[ "legacy" ]`, `["legacy"]`, true, 1, 2, []string{"recovered", "review", "started", "review"}},
		{"malformed JSON", "{", "{", false, 0, 0, []string{"review", "started", "review"}},
		{"null", "null", "null", false, 0, 0, []string{"review", "started", "review"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			now := fixtureTime
			calls := map[string]int{}
			handler := Handler{Run: func(_ context.Context, a *Attempt) (Outcome, error) {
				calls[a.Kind]++
				return Outcome{}, api.Fail(400, "Source unavailable")
			}}
			w, db, _ := workerFixture(t, func() time.Time { return time.UnixMilli(now) }, map[string]Handler{
				"library": handler, "iptv": handler,
			})
			configLibrary(t, db)
			if test.recover {
				storetest.Exec(t, db, `INSERT INTO background_jobs
					(id,kind,target,signature,state,data,attempts,owner,lease_until)
					VALUES ('legacy','library','default','a','running',?,1,'previous-owner',?)`, test.data, now+1)
				run(t, w, false)
				if calls["library"] != 0 || readJob(t, db).attempts != 1 {
					t.Fatal("live lease was reclaimed")
				}
				now++
			} else {
				storetest.Exec(t, db, `INSERT INTO background_jobs (id,kind,target,signature,data)
					VALUES ('legacy','library','default','a',?)`, test.data)
			}
			storetest.Exec(t, db, "UPDATE settings SET value=json_set(value, '$.iptv', json('true')) WHERE key='automation'")
			storetest.Exec(t, db, "INSERT INTO background_jobs (id,kind,target,signature) VALUES ('next','iptv','default','a')")

			run(t, w, true)
			run(t, w, true)
			run(t, w, false)
			if calls["library"] != test.wantCalls || calls["iptv"] != 1 {
				t.Fatal(calls)
			}
			want := jobState{"review", test.finalData, test.attempts, now + 30000}
			if got := readJob(t, db); got != want {
				t.Fatalf("library job = %+v, want %+v", got, want)
			}
			var cleared, visible bool
			if err := db.QueryRow(`SELECT owner IS NULL AND lease_until=0, message<>''
				FROM background_jobs WHERE id='legacy'`).Scan(&cleared, &visible); err != nil || !cleared || !visible {
				t.Fatal(cleared, visible, err)
			}
			if got := readEvents(t, db); !slices.Equal(got, test.events) {
				t.Fatalf("events = %v, want %v", got, test.events)
			}
		})
	}
}
