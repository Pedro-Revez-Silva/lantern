package routes

import (
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/store"
)

const artworkGroup = "metadata-artwork"

var artworkPath = regexp.MustCompile(`^artwork/[a-zA-Z0-9._:-]{1,100}/(poster|backdrop)/[a-f0-9]{32}$`)

func metadataArtworkRoute() api.Route {
	return api.Route{
		Group: artworkGroup, Method: "*", Path: "artwork/:title/:slot/:version",
		Where: artworkPath.MatchString, NotReady: "pending independent review",
		Tables: []store.Table{{Name: "titles", Columns: []string{"id", "age_rating", "poster", "backdrop"}}},
		Handle: storedMetadataArtwork,
	}
}

func storedMetadataArtwork(r *api.Request) (api.Response, error) {
	head := r.HTTP.Method == http.MethodHead
	if !head && r.HTTP.Method != http.MethodGet {
		return api.Response{}, api.Fail(405, "Artwork is read-only.")
	}
	missing := api.Fail(404, "This artwork is not available.")
	titleID, slot, version := r.Param("title"), r.Param("slot"), r.Param("version")
	var mime, sha string
	var size int64
	var data []byte
	err := r.Read(func(s *api.Scope) error {
		if _, err := s.TitleRow(titleID); err != nil {
			return err
		}
		var found int
		err := s.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name='title_artwork'").Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return missing
		}
		if err != nil {
			return err
		}
		var stored string
		err = s.QueryRow(`SELECT t.`+slot+`, b.mime,b.size,b.bytes,b.sha256
			FROM title_artwork a JOIN titles t ON t.id=a.title_id
			JOIN artwork_blobs b ON b.sha256=a.sha256
			WHERE a.title_id=? AND a.slot=?`, titleID, slot).Scan(&stored, &mime, &size, &data, &sha)
		if errors.Is(err, sql.ErrNoRows) {
			return missing
		}
		if err != nil {
			return err
		}
		encoded, err := encodeURIComponent(titleID)
		if err != nil {
			return err
		}
		if !strings.HasPrefix(sha, version) || stored != "/api/artwork/"+encoded+"/"+slot+"/"+version {
			return missing
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	tag := `"` + sha + `"`
	conditional, _ := r.Header("If-None-Match")
	status := http.StatusOK
	if conditional == tag {
		status = http.StatusNotModified
	}
	return api.Response{
		Status: status, ContentType: mime, CacheControl: "private, no-cache",
		Stream: func(w http.ResponseWriter, status int) {
			h := w.Header()
			h.Set("ETag", tag)
			h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
			h.Set("Cross-Origin-Resource-Policy", "same-origin")
			h.Set("Content-Disposition", "inline")
			if status == http.StatusOK {
				h.Set("Content-Length", strconv.FormatInt(size, 10))
			}
			w.WriteHeader(status)
			if status == http.StatusOK && !head {
				_, _ = w.Write(data)
			}
		},
	}, nil
}
