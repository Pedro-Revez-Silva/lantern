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
	count("SELECT COUNT(*) FROM titles WHERE sample=1", 9)
	count("SELECT COUNT(*) FROM titles WHERE id='sintel' AND name='A real movie'", 1)
	count("SELECT COUNT(*) FROM episodes WHERE title_id='film-club'", 2)
	count("SELECT COUNT(*) FROM request_events WHERE kind='requested' AND id LIKE 'initial-%'", 6)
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
