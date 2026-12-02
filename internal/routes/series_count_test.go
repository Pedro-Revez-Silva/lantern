package routes

import (
	"math"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store/storetest"
)

func TestStoredEpisodeCountsControlAcquisitionAndSonarr(t *testing.T) {
	job, f := arrTestJob(t, true)
	storetest.Exec(t, f.raw, `INSERT INTO series_sources (id,title_id,kind,indexer_id,name,mode,evidence,revision,actor_id)
		VALUES ('source','title','prowlarr',1,'Source','native','reviewed','r1','owner')`)
	release := jsjson.NewObject()
	release.Set("title", "Feature.S01.1080p")
	release.Set("indexerId", 1.0)
	for _, tt := range []struct {
		stored              any
		arrReady, automatic bool
	}{
		{0, false, false},
		{-1, false, true},
		{1, true, true},
		{1.5, false, true},
		{500.5, false, false},
		{1<<53 - 1, false, false},
		{1e308, false, false},
		{math.Inf(1), false, false},
		{math.Inf(-1), false, true},
		{"0x1", true, true},
		{"", false, false},
		{"bad", false, true},
	} {
		storetest.Exec(t, f.raw, "UPDATE title_seasons SET episode_count=? WHERE title_id='title'", tt.stored)
		err := job.access.read(func(s *api.Scope) error {
			episodes, outcome, err := job.nativeEpisodes(s, []int{1})
			if err != nil {
				return err
			}
			if got := len(episodes) == 1; got != tt.arrReady {
				t.Errorf("Sonarr expected count %v: got ready=%t and %q, want %t", tt.stored, got, outcome.Message, tt.arrReady)
			}
			title, err := firstRow(s, "SELECT * FROM titles WHERE id='title'")
			if err != nil {
				return err
			}
			match, err := matchSeriesRelease(s, title, "", release, []int{1})
			if err != nil {
				return err
			}
			if match.Automatic != tt.automatic {
				t.Errorf("pack expected count %v: got automatic=%t and %q, want %t", tt.stored, match.Automatic, match.Message, tt.automatic)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
}
