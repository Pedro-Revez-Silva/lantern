package routes

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestJellyfinOrganisationSourcePreservesPlaylistOccurrencesAndRefusesIncompleteInventory(t *testing.T) {
	id := strings.Repeat("a", 32)
	user := strings.Repeat("b", 32)
	item := strings.Repeat("c", 32)
	entry := strings.Repeat("d", 32)
	for _, test := range []struct {
		name, state string
		total       int
		limit       int
		entries     int
	}{
		{name: "duplicates", state: "read", total: 3, limit: 3, entries: 3},
		{name: "incomplete", state: "unstable", total: 5, limit: 3},
		{name: "excessive", state: "too-large", total: 1001, limit: 3},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != "/Playlists/"+id+"/Items" || r.URL.Query().Get("userId") != user {
					t.Errorf("unexpected playlist request: %s %s", r.Method, r.URL)
				}
				var entries []any
				if r.URL.Query().Get("StartIndex") == "0" {
					for i := 0; i < test.limit; i++ {
						playlistEntry := entry
						if i == 2 {
							playlistEntry = ""
						}
						entries = append(entries, map[string]any{"Id": item, "Type": "Movie", "PlaylistItemId": playlistEntry})
					}
				} else {
					entries = []any{}
				}
				if err := json.NewEncoder(w).Encode(map[string]any{"TotalRecordCount": test.total, "Items": entries}); err != nil {
					t.Error(err)
				}
			}))
			defer server.Close()
			base, err := jellyfinMetadataBase(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			config := jellyfinMetadataConfig{base: base, client: server.Client()}
			state, members, err := config.readOrganisationMembers(t.Context(), id, "playlist", user)
			if err != nil || state != test.state || len(members) != test.entries {
				t.Fatalf("state %q and %d entries, error %v", state, len(members), err)
			}
			if state == "read" && (members[0].Key != entry+":1" || members[1].Key != entry+":2" || members[2].Key != item+":1") {
				t.Fatalf("unexpected occurrence keys: %v", members)
			}
		})
	}
}
