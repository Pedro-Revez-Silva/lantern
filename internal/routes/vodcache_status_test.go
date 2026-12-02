package routes

import (
	"encoding/json"
	"net/http"
	"testing"

	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestPlaybackStatusReportsConfiguredCacheLimit(t *testing.T) {
	for _, test := range []struct {
		raw  string
		want float64
	}{
		{"256", 268435456},
		{"256.1", 268540313.6},
		{"0.01", 65536},
		{"0.062499523162841796875", 65536},
		{"0.0625", 65536},
		{"0.062500476837158203125", 65536.5},
		{"0", 2147483648},
		{"-1", 2147483648},
		{"Infinity", 2147483648},
		{"1e100", 1.048576e106},
		{"1e308", 2147483648},
		{"bad", 2147483648},
		{"", 2147483648},
	} {
		t.Run("config="+test.raw, func(t *testing.T) {
			f := newFixtureWith(t, nodeenv.Options{
				Playback: nodeenv.Playback{CacheMB: test.raw},
				Media:    media.Options{PlaybackCacheRoot: t.TempDir(), LiveCacheRoot: t.TempDir()},
			})
			storetest.Exec(t, f.raw, "UPDATE accounts SET age_limit=NULL WHERE id='home'")
			status, body := f.send(http.MethodGet, "/api/playback/status", ownerToken, "")
			if status != http.StatusOK {
				t.Fatalf("status %d: %s", status, body)
			}
			var result struct{ Maximum float64 }
			if err := json.Unmarshal([]byte(body), &result); err != nil {
				t.Fatal(err)
			}
			if result.Maximum != test.want {
				t.Errorf("maximum %.17g, Node %.17g", result.Maximum, test.want)
			}
		})
	}
}
