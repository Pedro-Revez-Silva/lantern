package routes

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/media"
)

func migrationArtworkRoutes() []api.Route {
	return []api.Route{
		{Group: JellyfinMigrationGroup, Method: "*", Path: "jellyfin-migration/episode-art/:episode/:version", Where: migratedArtwork.MatchString, Handle: migrationArtwork},
		{Group: JellyfinMigrationGroup, Method: "*", Path: "jellyfin-migration/person-art/:title/:person/:version", Where: migratedArtwork.MatchString, Handle: migrationArtwork},
	}
}

func migrationArtwork(r *api.Request) (api.Response, error) {
	head := r.HTTP.Method == http.MethodHead
	if !head && r.HTTP.Method != http.MethodGet {
		return api.Response{}, api.Fail(405, "This artwork is read-only.")
	}
	var sha, mime string
	var size int64
	var data []byte
	missing := api.Fail(404, "This artwork is not available.")
	version := r.Param("version")
	err := r.Read(func(s *api.Scope) error {
		episode := r.Param("episode")
		if episode != "" {
			var title string
			err := s.QueryRow(`SELECT a.sha256,a.mime,a.size,a.bytes,e.title_id FROM jellyfin_migration_episode_art a
				JOIN episodes e ON e.id=a.episode_id WHERE a.episode_id=?`, episode).Scan(&sha, &mime, &size, &data, &title)
			if errors.Is(err, sql.ErrNoRows) {
				return missing
			}
			if err != nil {
				return err
			}
			restricted, allowed, err := s.LibraryAccess()
			if err != nil {
				return err
			}
			if restricted {
				rows, err := scanRows(s, "SELECT DISTINCT library_id FROM files WHERE episode_id=?", episode)
				if err != nil {
					return err
				}
				ok := len(rows) == 0
				for _, file := range rows {
					id := scanText(file, "library_id")
					for _, candidate := range allowed {
						if id == candidate && jellyfinMetadataLibrary.MatchString(id) {
							ok = true
						}
					}
				}
				if !ok {
					return missing
				}
			}
			if _, err := s.TitleRow(title); err != nil {
				return err
			}
		} else {
			title, person := r.Param("title"), r.Param("person")
			if _, err := s.TitleRow(title); err != nil {
				return err
			}
			var server, facts string
			err := s.QueryRow("SELECT server_id,facts FROM jellyfin_migration_title_facts WHERE title_id=?", title).Scan(&server, &facts)
			if errors.Is(err, sql.ErrNoRows) {
				return missing
			}
			if err != nil {
				return err
			}
			var details migrationTitleFacts
			if err := json.Unmarshal([]byte(facts), &details); err != nil {
				return err
			}
			var tag string
			for _, p := range details.Cast[:min(20, len(details.Cast))] {
				if p.Person != nil && *p.Person == person {
					if p.Photo != nil {
						tag = *p.Photo
					}
					break
				}
			}
			if tag == "" {
				return missing
			}
			err = s.QueryRow(`SELECT sha256,mime,size,bytes FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=? AND tag=?`,
				server, person, tag).Scan(&sha, &mime, &size, &data)
			if errors.Is(err, sql.ErrNoRows) {
				return missing
			}
			if err != nil {
				return err
			}
		}
		if !strings.HasPrefix(sha, version) {
			return missing
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	etag := `"` + sha + `"`
	conditional, _ := r.Header("If-None-Match")
	status := http.StatusOK
	if conditional == etag {
		status = http.StatusNotModified
	}
	return api.Response{Status: status, ContentType: mime, CacheControl: "private, no-cache", Stream: func(w http.ResponseWriter, status int) {
		headers := w.Header()
		headers.Set("ETag", etag)
		headers.Set("Content-Security-Policy", "default-src 'none'; sandbox")
		headers.Set("Cross-Origin-Resource-Policy", "same-origin")
		headers.Set("Content-Disposition", "inline")
		if status == http.StatusOK {
			headers.Set("Content-Length", strconv.FormatInt(size, 10))
		}
		w.WriteHeader(status)
		if status == http.StatusOK && !head {
			_, _ = w.Write(data)
		}
	}}, nil
}

func (v vodRoutes) migrationSubtitleOwner(s *api.Scope, id string) (media.Row, media.Row, error) {
	row, err := migrationFirstRow(s, "SELECT * FROM jellyfin_migration_subtitles WHERE id=?", id)
	if err != nil || row == nil {
		return nil, nil, err
	}
	owner, err := migrationFirstRow(s, "SELECT * FROM files WHERE id=?", scanText(row, "file_id"))
	if err != nil || owner == nil {
		return nil, nil, err
	}
	if _, err := s.TitleRow(scanText(owner, "title_id")); err != nil {
		return nil, nil, err
	}
	allowed, err := v.fileAllowed(s, owner)
	if err != nil {
		return nil, nil, err
	}
	if !allowed || !owner["present"].Truthy() {
		return nil, nil, api.Fail(404, messageSubtitleGone)
	}
	ranged, err := migrationEpisodeRanged(s, scanText(owner, "episode_id"))
	if err != nil {
		return nil, nil, err
	}
	if ranged {
		return nil, nil, api.Fail(404, messageSubtitleGone)
	}
	excluded, err := v.excluded(s, owner["id"].JS(), scanText(owner, "path"))
	if err != nil {
		return nil, nil, err
	}
	if excluded {
		return nil, nil, api.Fail(404, messageSubtitleGone)
	}
	return row, owner, nil
}

func (v vodRoutes) resolveMigrationSubtitle(s *api.Scope, id string) (subtitleSource, bool, error) {
	var out subtitleSource
	if !migrationID.MatchString(id) {
		return out, false, nil
	}
	exists, err := sourceTableExists(s, "jellyfin_migration_subtitles")
	if err != nil || !exists {
		return out, false, err
	}
	row, owner, err := v.migrationSubtitleOwner(s, id)
	if err != nil || row == nil {
		return out, false, err
	}
	out.subtitle, out.owner, out.migrated = row, owner, true
	resolver := media.NewPointResolver(v.media, s)
	out.sourcePath, err = resolver.MediaPath(scanText(owner, "path"))
	if err != nil {
		return out, true, refusal(err)
	}
	if scanText(row, "origin") != "local" {
		return out, true, nil
	}
	stored := scanText(row, "path")
	out.path, err = resolver.MediaPath(stored)
	if err != nil {
		return out, true, refusal(err)
	}
	if out.path != stored {
		return out, true, api.Fail(404, messageSubtitleGone)
	}
	out.identity, err = statPath(out.path)
	if err != nil {
		return out, true, api.Fail(500, api.MessageInternal)
	}
	out.ownerInfo, err = statPath(out.sourcePath)
	if err != nil {
		return out, true, api.Fail(500, api.MessageInternal)
	}
	if out.identity.Mode&syscall.S_IFMT != syscall.S_IFREG || out.ownerInfo.Mode&syscall.S_IFMT != syscall.S_IFREG || out.identity.Size > migrationSubtitleBytes {
		return out, true, api.Fail(404, messageSubtitleGone)
	}
	return out, true, nil
}

func (v vodRoutes) revalidateMigrationSubtitle(s *api.Scope, src subtitleSource) error {
	row, owner, err := v.migrationSubtitleOwner(s, scanText(src.subtitle, "id"))
	if err != nil {
		return err
	}
	if row == nil || !sameBinding(owner, src.owner) || scanText(row, "origin") != "local" ||
		!strictlyEqual(row["file_id"], src.subtitle["file_id"]) || !strictlyEqual(row["path"], src.subtitle["path"]) {
		return api.Fail(409, messageSubtitleChanged)
	}
	resolver := media.NewPointResolver(v.media, s)
	sourcePath, sourceErr := resolver.MediaPath(scanText(owner, "path"))
	path, pathErr := resolver.MediaPath(scanText(row, "path"))
	info, statErr := statPath(src.sourcePath)
	if sourceErr != nil || pathErr != nil || sourcePath != src.sourcePath || path != src.path || statErr != nil || !sameReadIdentity(src.ownerInfo, info) {
		return api.Fail(409, messageSubtitleChanged)
	}
	claimed, err := resolver.PathClaimed(path)
	if err == nil && claimed {
		return api.Fail(409, messageSubtitleChanged)
	}
	return err
}

func migrationSubtitleReply(data []byte, format string) (api.Response, error) {
	body, ok := migrationSubtitleText(data, format)
	if !ok {
		return api.Response{}, api.Fail(404, messageSubtitleGone)
	}
	if format == "srt" {
		body = "WEBVTT\n\n" + srtTimestamp.ReplaceAllString(body, "$1.$2")
	}
	return api.Response{Status: 200, ContentType: "text/vtt; charset=utf-8", CacheControl: "private, no-store", Stream: func(w http.ResponseWriter, status int) {
		headers := w.Header()
		headers.Set("Content-Security-Policy", "default-src 'none'; sandbox")
		headers.Set("Cross-Origin-Resource-Policy", "same-origin")
		headers.Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(status)
		_, _ = w.Write([]byte(body))
	}}, nil
}
