package routes

import (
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
