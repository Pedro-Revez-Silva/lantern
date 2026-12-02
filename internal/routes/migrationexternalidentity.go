package routes

import (
	"database/sql"
	"errors"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/media"
)

var migrationExternalID = regexp.MustCompile(`^[!-~]{1,200}$`)
var migrationSeasonIdentity = regexp.MustCompile(`^(.+):(0|[1-9][0-9]{0,3})$`)

type migrationIdentityWriter interface {
	executor
	media.DB
}

func bindMigrationExternalIdentity(w migrationIdentityWriter, options media.Options, source, server, kind, external, native string) error {
	switch {
	case source != "jellyfin" && source != "seerr":
		return api.Fail(400, "The external identity source is invalid.")
	case !slices.Contains([]string{"user", "library", "movie", "series", "season", "episode", "media-source"}, kind):
		return api.Fail(400, "The external identity kind is invalid.")
	case !migrationExternalID.MatchString(server):
		return api.Fail(400, "The external identity server is invalid.")
	case !migrationExternalID.MatchString(external):
		return api.Fail(400, "The external identity id is invalid.")
	case !migrationExternalID.MatchString(native):
		return api.Fail(400, "The external identity native id is invalid.")
	}

	var current string
	err := w.QueryRow("SELECT native_id FROM external_identities WHERE source=? AND server_id=? AND kind=? AND external_id=?", source, server, kind, external).Scan(&current)
	if err == nil {
		if current != native {
			return api.Fail(409, "This external identity is already bound to another native record.")
		}
		return nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	present, err := migrationNativeIdentityExists(w, options, kind, native)
	if err != nil {
		return err
	}
	if !present {
		return api.Fail(404, "The native record for this external identity does not exist.")
	}
	if kind == "user" {
		present, err := sourceRowExists(w, "SELECT 1 FROM external_identities WHERE source=? AND server_id=? AND kind='user' AND native_id=? LIMIT 1", source, server, native)
		if err != nil {
			return err
		}
		if present {
			return api.Fail(409, "This native profile is already bound to another external user.")
		}
	}
	_, err = w.Exec("INSERT INTO external_identities (source,server_id,kind,external_id,native_id,created_at) VALUES (?,?,?,?,?,?)", source, server, kind, external, native, w.Now())
	return err
}

func migrationNativeIdentityExists(q media.DB, options media.Options, kind, id string) (bool, error) {
	switch kind {
	case "user":
		return sourceRowExists(q, "SELECT 1 FROM profiles WHERE id=?", id)
	case "library":
		if !jellyfinMetadataLibrary.MatchString(id) {
			return false, nil
		}
		return slices.ContainsFunc(media.NewResolver(options, q).Libraries().Libraries, func(library media.Library) bool {
			return library.ID == id
		}), nil
	case "movie", "series":
		return sourceRowExists(q, "SELECT 1 FROM titles WHERE id=? AND kind=?", id, kind)
	case "season":
		match := migrationSeasonIdentity.FindStringSubmatch(id)
		if match == nil {
			return false, nil
		}
		season, _ := strconv.Atoi(match[2])
		return sourceRowExists(q, `SELECT 1 FROM titles t WHERE t.id=? AND t.kind='series' AND (
			EXISTS (SELECT 1 FROM title_seasons s WHERE s.title_id=t.id AND s.number=?) OR
			EXISTS (SELECT 1 FROM episodes e WHERE e.title_id=t.id AND e.season=?))`, match[1], season, season)
	case "episode":
		return sourceRowExists(q, "SELECT 1 FROM episodes WHERE id=?", id)
	case "media-source":
		return sourceRowExists(q, "SELECT 1 FROM files WHERE id=?", id)
	}
	return false, nil
}
