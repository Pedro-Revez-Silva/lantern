package routes

import (
	"os"
	"path/filepath"
	"testing"

	"lantern/internal/media"
	"lantern/internal/store/storetest"
)

func TestDemoSeedingPreservesExistingRowsAndRegistersMediaOnLaterBoot(t *testing.T) {
	t.Chdir(t.TempDir())
	f := newFixture(t)
	storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,genres) VALUES ('sintel','A real movie','movie','[]')")
	seed := func() {
		t.Helper()
		if err := SeedDemo(t.Context(), f.kernel); err != nil {
			t.Fatal(err)
		}
	}
	count := func(query string, expected int) {
		t.Helper()
		var value int
		if err := f.raw.QueryRow(query).Scan(&value); err != nil || value != expected {
			t.Fatalf("%s: got %d, want %d, %v", query, value, expected, err)
		}
	}
	seed()
	count("SELECT COUNT(*) FROM accounts", 2)
	count("SELECT COUNT(*) FROM profiles WHERE account_id='demo-household'", 3)
	count("SELECT COUNT(*) FROM titles WHERE sample=1", 5)
	count("SELECT COUNT(*) FROM titles WHERE id='sintel' AND name='A real movie'", 1)
	count("SELECT COUNT(*) FROM episodes WHERE title_id='film-club'", 2)
	count("SELECT COUNT(*) FROM request_events WHERE kind='requested' AND id LIKE 'initial-%'", 5)
	count("SELECT COUNT(*) FROM files", 0)

	root := media.DemoRoot
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, payload := range map[string]string{
		"sintel.mp4":        "fixture",
		"sintel.mp4.en.vtt": "WEBVTT\n",
		"manifest.json":     `{"sintel":{"duration":2.5,"resolution":"360p"}}`,
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(payload), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	storetest.Exec(t, f.raw, "DELETE FROM watchlist WHERE profile_id='pedro'")
	seed()
	count("SELECT COUNT(*) FROM files WHERE source='demo' AND duration=2.5 AND resolution='360p'", 2)
	count("SELECT COUNT(*) FROM subtitles WHERE language='en'", 2)
	count("SELECT COUNT(*) FROM watchlist WHERE profile_id='pedro'", 0)
	storetest.Exec(t, f.raw, "UPDATE files SET present=0,duration=15 WHERE id='demo-sintel'")
	seed()
	count("SELECT COUNT(*) FROM files WHERE id='demo-sintel' AND present=1 AND duration=15", 1)
}

func TestDemoManifestRegistrationMatchesNode(t *testing.T) {
	const defaults = "demo-big-buck-bunny=0:null,demo-film-club-1=0:null,demo-film-club-2=0:null,demo-sintel=0:null"
	for _, test := range []struct {
		name, content, message, want string
		media                        bool
	}{
		{"missing", "", "", defaults, true},
		{"empty", "", "", defaults, true},
		{"bad JSON", "{", "", defaults, true},
		{"null", "null", "Cannot read properties of null (reading 'sintel')", "", true},
		{"null without sample files", "null", "", "", false},
		{"non-object root", "[null]", "", defaults, true},
		{"null entry and unused fields", `{"sintel":null,"big-buck-bunny":{"duration":"12.5","resolution":false,"extra":{}}}`,
			"", "demo-big-buck-bunny=12.5:0,demo-film-club-1=0:null,demo-film-club-2=12.5:0,demo-sintel=0:null", true},
		{"object resolution", `{"sintel":{"resolution":{}}}`, "Provided value cannot be bound to SQLite parameter 7.", "", true},
		{"array duration after valid entry", `{"sintel":{"duration":1.2,"resolution":"108p"},"big-buck-bunny":{"duration":[]}}`,
			"Provided value cannot be bound to SQLite parameter 6.", "demo-sintel=1.2:108p", true},
		{"invalid UTF-8", "{\"sintel\":{\"resolution\":\"\xed\xa0\x80\"}}", "",
			"demo-big-buck-bunny=0:null,demo-film-club-1=0:���,demo-film-club-2=0:null,demo-sintel=0:���", true},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Chdir(t.TempDir())
			f := newFixture(t)
			storetest.Exec(t, f.raw, "INSERT INTO accounts (id,username,name,password) VALUES ('demo-household','demo','Demo','')")
			storetest.Exec(t, f.raw, "INSERT INTO titles (id,name,kind,genres) VALUES ('sintel','Sintel','movie','[]'),('big-buck-bunny','Big Buck Bunny','movie','[]'),('film-club','Film Club','series','[]')")
			storetest.Exec(t, f.raw, "INSERT INTO episodes VALUES ('film-club-1','film-club',1,1,'Sintel'),('film-club-2','film-club',1,2,'Big Buck Bunny')")
			if err := os.MkdirAll(media.DemoRoot, 0o700); err != nil {
				t.Fatal(err)
			}
			if test.name != "missing" {
				if err := os.WriteFile(filepath.Join(media.DemoRoot, "manifest.json"), []byte(test.content), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if test.media {
				for _, name := range []string{"sintel.mp4", "big-buck-bunny.mp4"} {
					if err := os.WriteFile(filepath.Join(media.DemoRoot, name), []byte("fixture"), 0o600); err != nil {
						t.Fatal(err)
					}
				}
			}
			err := SeedDemo(t.Context(), f.kernel)
			if test.message == "" && err != nil || test.message != "" && (err == nil || err.Error() != test.message) {
				t.Fatalf("startup error = %v, want %q", err, test.message)
			}
			var got string
			if err := f.raw.QueryRow(`SELECT COALESCE(group_concat(id || '=' || printf('%g', duration) || ':' || COALESCE(resolution,'null')), '')
				FROM (SELECT * FROM files WHERE source='demo' ORDER BY id)`).Scan(&got); err != nil || got != test.want {
				t.Fatalf("registrations = %q, want %q, %v", got, test.want, err)
			}
		})
	}
}

func TestDemoSeedingClearsRetiredSampleArtworkOnUpgrade(t *testing.T) {
	t.Chdir(t.TempDir())
	f := newFixture(t)
	if err := SeedDemo(t.Context(), f.kernel); err != nil {
		t.Fatal(err)
	}
	for _, legacy := range [][2]string{
		{"agent-327", "/art/agent-327.jpg"},
		{"tears-of-steel", "/art/tears-of-steel.jpg"},
		{"charge", "/art/charge.jpg"},
		{"wing-it", "/art/wing-it.jpg"},
	} {
		storetest.Exec(t, f.raw,
			"INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES (?,?,'movie','[]',?,?,1)",
			legacy[0], legacy[0], legacy[1], legacy[1],
		)
	}
	storetest.Exec(t, f.raw,
		"INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES ('custom-title','Custom','movie','[]','/art/charge.jpg','/art/charge.jpg',0)")
	storetest.Exec(t, f.raw, "INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES ('pedro','tears-of-steel','tears-of-steel',42,100)")
	storetest.Exec(t, f.raw, "INSERT INTO watchlist (profile_id,title_id) VALUES ('pedro','charge')")
	if err := SeedDemo(t.Context(), f.kernel); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"agent-327", "tears-of-steel", "charge", "wing-it"} {
		var poster, backdrop string
		if err := f.raw.QueryRow("SELECT poster,backdrop FROM titles WHERE id=?", id).Scan(&poster, &backdrop); err != nil {
			t.Fatalf("%s missing after upgrade: %v", id, err)
		}
		if poster != "" || backdrop != "" {
			t.Fatalf("%s retained retired artwork: poster=%q backdrop=%q", id, poster, backdrop)
		}
	}
	var sintelPoster, customPoster string
	var pos float64
	var watchlistCount int
	if err := f.raw.QueryRow("SELECT poster FROM titles WHERE id='sintel'").Scan(&sintelPoster); err != nil || sintelPoster != "/art/sintel.jpg" {
		t.Fatalf("sintel poster = %q, %v", sintelPoster, err)
	}
	if err := f.raw.QueryRow("SELECT poster FROM titles WHERE id='custom-title'").Scan(&customPoster); err != nil || customPoster != "/art/charge.jpg" {
		t.Fatalf("non-sample title poster changed: %q, %v", customPoster, err)
	}
	if err := f.raw.QueryRow("SELECT position FROM progress WHERE profile_id='pedro' AND title_id='tears-of-steel'").Scan(&pos); err != nil || pos != 42 {
		t.Fatalf("progress lost: %v, %v", pos, err)
	}
	if err := f.raw.QueryRow("SELECT COUNT(*) FROM watchlist WHERE profile_id='pedro' AND title_id='charge'").Scan(&watchlistCount); err != nil || watchlistCount != 1 {
		t.Fatalf("watchlist lost: %d, %v", watchlistCount, err)
	}
}
