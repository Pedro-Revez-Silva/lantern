package routes

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store/storetest"
)

func TestTitleDTOsAdvertiseServedMigrationAssets(t *testing.T) {
	for _, test := range []struct {
		name                  string
		standalone, migration bool
	}{
		{name: "mixed"},
		{name: "standalone without migration", standalone: true},
		{name: "standalone with migration", standalone: true, migration: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			root := t.TempDir()
			mediaRoot := filepath.Join(root, "media")
			if err := os.Mkdir(mediaRoot, 0700); err != nil {
				t.Fatal(err)
			}
			library := filepath.Join(mediaRoot, "film.mp4")
			sidecar := filepath.Join(mediaRoot, "film.en.vtt")
			for _, name := range []string{library, sidecar} {
				if err := os.WriteFile(name, []byte("fixture"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			options := nodeenv.Options{Standalone: test.standalone, NativeJellyfinMigration: test.migration, Media: media.Options{MediaRoot: mediaRoot, PlaybackCacheRoot: filepath.Join(root, "cache", "vod"), LiveCacheRoot: filepath.Join(root, "cache", "live")}}
			f := newFixtureWith(t, options)
			seedTVGuide(t, f,
				"CREATE TABLE jellyfin_migrations(id TEXT PRIMARY KEY)",
				"CREATE TABLE jellyfin_migration_title_facts(title_id TEXT PRIMARY KEY, server_id TEXT, facts TEXT)",
				"CREATE TABLE jellyfin_migration_episode_facts(episode_id TEXT PRIMARY KEY, facts TEXT)",
				"CREATE TABLE jellyfin_migration_person_art(server_id TEXT, person_id TEXT, tag TEXT, sha256 TEXT)",
				"CREATE TABLE jellyfin_migration_episode_art(episode_id TEXT PRIMARY KEY, sha256 TEXT)",
				"CREATE TABLE jellyfin_migration_subtitles(id TEXT PRIMARY KEY, file_id TEXT, origin TEXT, path TEXT, language TEXT, label TEXT, format TEXT, bytes BLOB)",
			)
			caption, person, hash := strings.Repeat("a", 32), strings.Repeat("b", 32), strings.Repeat("c", 64)
			seedTVGuide(t, f,
				"INSERT INTO titles (id,name,kind,age_rating) VALUES ('film','Film','movie',10),('show','Show','series',10)",
				"INSERT INTO episodes (id,title_id,season,number,name) VALUES ('episode','show',1,1,'One')",
			)
			storetest.Exec(t, f.raw, "INSERT INTO files (id,title_id,path,mime,duration) VALUES ('file','film',?,'video/mp4',5)", library)
			storetest.Exec(t, f.raw, "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('native','file',?,'en','Native')", sidecar)
			storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_title_facts VALUES ('film','server',?)", `{"cast":[{"name":"Fixture Actor","role":"Lead","person":"`+person+`","photo":"tag"}],"crew":[]}`)
			storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_person_art VALUES ('server',?,'tag',?)", person, hash)
			storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_episode_art VALUES ('episode',?)", hash)
			captions := "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nImported\n"
			storetest.Exec(t, f.raw, "INSERT INTO jellyfin_migration_subtitles (id,file_id,origin,language,label,format,bytes) VALUES (?,'file','copied','en','Imported','vtt',?)", caption, []byte(captions))
			storetest.Exec(t, f.raw, metadataSchema)
			metadata := NewMetadataService(func(string) (string, bool) { return "", false }, options.Media)
			registered := append(metadata.Routes(), All(options)...)
			groups := []string{MetadataGroup, "catalogue"}
			if test.standalone {
				groups = append(groups, APIFallbackGroup)
			}
			router, _, err := api.NewRouter(t.Context(), f.kernel, registered, api.Selection{Groups: groups})
			if err != nil {
				t.Fatal(err)
			}
			for _, tc := range []struct{ path, retained, imported string }{
				{"/api/titles/film/presentation", "Fixture Actor", "/api/jellyfin-migration/person-art/"},
				{"/api/titles/show/presentation/seasons/1", "episode", "/api/jellyfin-migration/episode-art/"},
				{"/api/titles/film", "Native", caption},
			} {
				value := metadataCall(t, router, http.MethodGet, tc.path, ownerToken, "", 200)
				body, err := jsjson.Marshal(value)
				servesMigrationAssets := !test.standalone || test.migration
				if err != nil || !strings.Contains(string(body), tc.retained) || strings.Contains(string(body), tc.imported) != servesMigrationAssets {
					t.Errorf("%s: %s (%v)", tc.path, body, err)
				}
			}
			if test.migration {
				status, body := f.send(http.MethodGet, "/api/subtitles/"+caption, ownerToken, "")
				expect(t, status, body, 200, captions)
			}
			if test.standalone && !test.migration {
				metadataCall(t, router, http.MethodGet, "/api/jellyfin-migration/episode-art/episode/"+hash[:32], ownerToken, "", 501)
				metadataCall(t, router, http.MethodGet, "/api/jellyfin-migration/person-art/film/"+person+"/"+hash[:32], ownerToken, "", 501)
			}
		})
	}
}
