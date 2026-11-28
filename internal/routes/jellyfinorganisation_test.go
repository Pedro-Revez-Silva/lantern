package routes

import (
	"encoding/json"
	"slices"
	"testing"

	"lantern/internal/store/storetest"
)

func TestJellyfinFirstViewsIncludeScopedLibrariesAndCollectionsWithoutPlaylists(t *testing.T) {
	f, _ := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, "DROP TABLE playlist_entries")
	storetest.Exec(t, f.db, "DROP TABLE playlists")
	storetest.Exec(t, f.db, "INSERT INTO profiles(id,account_id,name,avatar) VALUES ('other','home','Other','amber')")
	storetest.Exec(t, f.db, `INSERT INTO collections(id,profile_id,name,created_at,updated_at) VALUES
		('own','viewer','Own collection',1,1),('other','other','Other collection',1,1)`)
	user := jellyfinTestAlias(t, f, "user", "viewer")
	if got := jellyfinPageNames(t, f, "/Library/MediaFolders", 1); !slices.Equal(got, []string{"Kids"}) {
		t.Fatalf("library folders: %v", got)
	}
	for _, path := range []string{"/UserViews", "/Users/" + user + "/Views"} {
		t.Run(path, func(t *testing.T) {
			if got := jellyfinPageNames(t, f, path, 2); !slices.Equal(got, []string{"Kids", "Collections"}) {
				t.Errorf("views: %v", got)
			}
		})
	}
	if got := jellyfinPageNames(t, f, "/Items?IncludeItemTypes=BoxSet,Playlist", 1); !slices.Equal(got, []string{"Own collection"}) {
		t.Errorf("organisation items: %v", got)
	}
}

func TestJellyfinOrganisationProjectsOnlyVisibleMediaSources(t *testing.T) {
	f, root := newScopedCompatMediaFixture(t)
	storetest.Exec(t, f.db, `INSERT INTO titles(id,name,kind,age_rating) VALUES
		('movie','Listed Movie','movie',7),('adult','Age excluded','movie',18),('outside','Library excluded','movie',7),
		('series','Listed Series','series',7)`)
	storetest.Exec(t, f.db, "INSERT INTO episodes VALUES ('allowed','series',1,1,'Listed Episode'),('hidden','series',1,2,'Excluded Episode')")
	addCompatMediaFile(t, f, root, "kids", "movie", "movie", nil)
	addCompatMediaFile(t, f, root, "movies", "movie-hidden", "movie", nil)
	addCompatMediaFile(t, f, root, "kids", "adult", "adult", nil)
	addCompatMediaFile(t, f, root, "movies", "outside", "outside", nil)
	addCompatMediaFile(t, f, root, "kids", "episode", "series", "allowed")
	addCompatMediaFile(t, f, root, "movies", "episode-hidden", "series", "hidden")
	storetest.Exec(t, f.db, "INSERT INTO collections(id,profile_id,name,created_at,updated_at) VALUES ('set','viewer','Set',1,1)")
	storetest.Exec(t, f.db, "INSERT INTO collection_titles VALUES ('set','movie',1),('set','adult',2),('set','outside',3)")
	storetest.Exec(t, f.db, "INSERT INTO playlists(id,profile_id,name,created_at,updated_at) VALUES ('list','viewer','List',1,1)")
	storetest.Exec(t, f.db, `INSERT INTO playlist_entries VALUES
		('entry-movie','list',1,'movie',NULL,1),('entry-adult','list',2,'adult',NULL,1),('entry-outside','list',3,'outside',NULL,1),
		('entry-episode','list',4,'series','allowed',1),('entry-hidden','list',5,'series','hidden',1)`)
	set := jellyfinTestAlias(t, f, "collection", "set")
	list := jellyfinTestAlias(t, f, "playlist", "list")
	for _, tc := range []struct {
		path            string
		names, entryIDs []string
	}{
		{"/Items?ParentId=" + set + "&Fields=MediaSources", []string{"Listed Movie"}, []string{""}},
		{"/Items?ParentId=" + list + "&Fields=MediaSources", []string{"Listed Movie", "Listed Episode"}, []string{"entry-movie", "entry-episode"}},
		{"/Playlists/" + list + "/Items?Fields=MediaSources", []string{"Listed Movie", "Listed Episode"}, []string{"entry-movie", "entry-episode"}},
	} {
		t.Run(tc.path, func(t *testing.T) {
			response := f.send("GET", tc.path, jellyfinTestToken, "")
			var page struct {
				Items []struct {
					ID, Name, PlaylistItemID string
					MediaSources             []struct{ ID, Name string }
				}
				TotalRecordCount int
			}
			if err := json.Unmarshal(response.Body.Bytes(), &page); err != nil || response.Code != 200 ||
				len(page.Items) != len(tc.names) || page.TotalRecordCount != len(tc.names) {
				t.Fatalf("got %d %s (%v), want %v", response.Code, response.Body.String(), err, tc.names)
			}
			for i, item := range page.Items {
				if item.Name != tc.names[i] || item.PlaylistItemID != tc.entryIDs[i] ||
					len(item.MediaSources) != 1 || item.MediaSources[0].ID != item.ID || item.MediaSources[0].Name != "Version 1" {
					t.Errorf("unexpected item: %+v", item)
				}
			}
		})
	}
}
