package routes

import (
	"encoding/json"
	"strings"
	"testing"

	"lantern/internal/store/storetest"
)

func TestJellyfinScopedAlternateVersionsKeepTheirOwnSourceAndVisibility(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, `INSERT INTO titles(id,name,kind,age_rating,duration) VALUES
		('movie','Listed Movie','movie',7,90),('adult','Excluded Movie','movie',18,90)`)
	addCompatMediaFile(t, f, root, "kids", "first", "movie", nil)
	addCompatMediaFile(t, f, root, "kids", "second", "movie", nil)
	addCompatMediaFile(t, f, root, "movies", "hidden", "movie", nil)
	addCompatMediaFile(t, f, root, "kids", "adult", "adult", nil)
	storetest.Exec(t, f.db, "UPDATE files SET duration=120,resolution='1080p' WHERE id='second'")
	storetest.Exec(t, f.db, "INSERT INTO media_version_labels(file_id,label,revision,actor_id,updated_at) VALUES ('second','Extended cut',1,'viewer',1)")
	storetest.Exec(t, f.db, "INSERT INTO progress(profile_id,item_id,title_id,position,duration,activity_order) VALUES ('viewer','movie','movie',15,90,1)")
	movie := jellyfinTestAlias(t, f, "movie", "movie")
	first := jellyfinTestAlias(t, f, "media-source", "first")
	second := jellyfinTestAlias(t, f, "media-source", "second")
	hidden := jellyfinTestAlias(t, f, "media-source", "hidden")
	adult := jellyfinTestAlias(t, f, "media-source", "adult")
	for _, id := range []string{hidden, adult} {
		got := f.send("GET", "/Items/"+id, jellyfinTestToken, "")
		if got.Code != 404 || !strings.Contains(got.Body.String(), `"title":"Item not found."`) {
			t.Errorf("excluded version %s returned %d %s", id, got.Code, got.Body.String())
		}
	}
	for _, tc := range []struct {
		id, name, fallback string
		duration, position int64
		percentage         string
	}{
		{first, "Version 1", second, 900000000, 150000000, "16.666666666666664"},
		{second, "Extended cut", movie, 1200000000, 0, ""},
	} {
		t.Run(tc.id, func(t *testing.T) {
			got := f.send("GET", "/Items/"+tc.id+"?Fields=Overview", jellyfinTestToken, "")
			var item struct {
				ID, Name     string
				RunTimeTicks int64
				MediaSources []struct{ ID, ETag, Name string }
				UserData     struct {
					ItemID, Key           string
					PlaybackPositionTicks int64
					PlayedPercentage      json.RawMessage
				}
			}
			if err := json.Unmarshal(got.Body.Bytes(), &item); err != nil || got.Code != 200 {
				t.Fatalf("got %d %s (%v)", got.Code, got.Body.String(), err)
			}
			if item.ID != tc.id || item.Name != "Listed Movie" || item.RunTimeTicks != tc.duration ||
				item.UserData.ItemID != tc.id || item.UserData.Key != tc.id ||
				item.UserData.PlaybackPositionTicks != tc.position || string(item.UserData.PlayedPercentage) != tc.percentage ||
				len(item.MediaSources) != 2 || item.MediaSources[0].ID != tc.id || item.MediaSources[0].ETag != tc.id ||
				item.MediaSources[0].Name != tc.name || item.MediaSources[1].ID != tc.fallback {
				t.Errorf("incorrect alternate version: %s", got.Body.String())
			}
		})
	}
}
