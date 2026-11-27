package routes

import (
	"database/sql"
	"errors"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

type jellyfinRef struct {
	kind, native string
}

type jellyfinAlias struct {
	ref jellyfinRef
	id  string
}

type jellyfinAliases struct {
	config  jellyfinConfig
	cache   map[jellyfinRef]string
	pending []jellyfinAlias
}

func newJellyfinAliases(config jellyfinConfig) *jellyfinAliases {
	return &jellyfinAliases{config: config, cache: map[jellyfinRef]string{}}
}

func validJellyfinEscapes(text string) bool {
	return nodepath.Decodable(text)
}

var jellyfinNativeID = regexp.MustCompile(`^[\x21-\x7e]{1,200}$`)
var jellyfinSeason = regexp.MustCompile(`^(.+):(0|[1-9][0-9]{0,3})$`)
var jellyfinLegacyKinds = []string{"user", "library", "movie", "series", "season", "episode", "media-source"}

func jellyfinTableExists(q interface {
	QueryRow(string, ...any) store.Row
}, name string) (bool, error) {
	var found int
	err := q.QueryRow("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func (ids *jellyfinAliases) id(s *api.Scope, kind, native string) (string, error) {
	ref := jellyfinRef{kind, native}
	if value, found := ids.cache[ref]; found {
		return value, nil
	}
	if ids.config.legacy != "" && slices.Contains(jellyfinLegacyKinds, kind) {
		if !jellyfinNativeID.MatchString(native) {
			return "", api.Fail(400, "The external identity native id is invalid.")
		}
		if exists, err := jellyfinTableExists(s, "external_identities"); err != nil {
			return "", err
		} else if !exists {
			return "", api.ErrUnproven
		}
		rows, err := s.Query(`SELECT external_id FROM external_identities
			WHERE source='jellyfin' AND server_id=? AND kind=? AND native_id=? ORDER BY created_at,rowid`, ids.config.legacy, kind, native)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		for rows.Next() {
			var external string
			if err := rows.Scan(&external); err != nil {
				return "", err
			}
			if id := jellyfinID(external); id != "" {
				ids.cache[ref] = id
				return id, nil
			}
		}
		if err := rows.Err(); err != nil {
			return "", err
		}
	}
	var id string
	err := s.QueryRow("SELECT alias FROM jellyfin_compat_aliases WHERE kind=? AND native_id=?", kind, native).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		id = api.Digest("lantern-jellyfin-compat:v1\x00" + ids.config.id + "\x00" + kind + "\x00" + native)[:32]
		ids.pending = append(ids.pending, jellyfinAlias{ref, id})
	} else if err != nil {
		return "", err
	}
	ids.cache[ref] = id
	return id, nil
}

func (ids *jellyfinAliases) flush(r *api.Request, device, profile string) error {
	for batch := range slices.Chunk(ids.pending, 128) {
		err := r.WriteOpen(func(s *api.Session) error {
			identity, err := jellyfinDeviceScope(s, device)
			if err != nil {
				return err
			}
			if identity.scope.Profile.ID != profile {
				return api.Fail(401, jellyfinInvalidSession)
			}
			for _, alias := range batch {
				if _, err := s.Exec("INSERT OR IGNORE INTO jellyfin_compat_aliases (alias,kind,native_id) VALUES (?,?,?)", alias.id, alias.ref.kind, alias.ref.native); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (ids *jellyfinAliases) resolve(s *api.Scope, value string, kinds ...string) (jellyfinRef, error) {
	guid := jellyfinID(value)
	if guid == "" {
		return jellyfinRef{}, nil
	}
	if ids.config.legacy != "" {
		if exists, err := jellyfinTableExists(s, "external_identities"); err != nil {
			return jellyfinRef{}, err
		} else if !exists {
			return jellyfinRef{}, api.ErrUnproven
		}
		rows, err := s.Query("SELECT kind,native_id FROM external_identities WHERE source='jellyfin' AND server_id=? AND external_id=? ORDER BY kind", ids.config.legacy, guid)
		if err != nil {
			return jellyfinRef{}, err
		}
		defer rows.Close()
		var bindings, wanted []jellyfinRef
		for rows.Next() {
			var ref jellyfinRef
			if err := rows.Scan(&ref.kind, &ref.native); err != nil {
				return jellyfinRef{}, err
			}
			bindings = append(bindings, ref)
			if slices.Contains(kinds, ref.kind) {
				wanted = append(wanted, ref)
			}
		}
		if err := rows.Err(); err != nil {
			return jellyfinRef{}, err
		}
		if len(wanted) == 1 {
			allOwned := true
			for _, ref := range bindings {
				if ref == wanted[0] {
					continue
				}
				owned, err := jellyfinOwnsSource(s, wanted[0], ref)
				if err != nil {
					return jellyfinRef{}, err
				}
				allOwned = allOwned && owned
			}
			if allOwned {
				return jellyfinCurrentRef(s, wanted[0])
			}
		}
		if len(wanted) != 0 || len(bindings) > 1 {
			return jellyfinRef{}, api.Fail(409, "This item identifier is ambiguous.")
		}
	}
	var ref jellyfinRef
	err := s.QueryRow("SELECT kind,native_id FROM jellyfin_compat_aliases WHERE alias=?", guid).Scan(&ref.kind, &ref.native)
	if errors.Is(err, sql.ErrNoRows) {
		return jellyfinRef{}, nil
	}
	if err != nil {
		return jellyfinRef{}, err
	}
	if !slices.Contains(kinds, ref.kind) {
		return jellyfinRef{}, nil
	}
	return jellyfinCurrentRef(s, ref)
}

func jellyfinOwnsSource(s *api.Scope, item, source jellyfinRef) (bool, error) {
	if source.kind != "media-source" {
		return false, nil
	}
	var predicate string
	switch item.kind {
	case "movie":
		predicate = "title_id=? AND episode_id IS NULL"
	case "episode":
		predicate = "episode_id=?"
	default:
		return false, nil
	}
	var found int
	err := s.QueryRow("SELECT 1 FROM files WHERE id=? AND "+predicate, source.native, item.native).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func jellyfinCurrentRef(s *api.Scope, ref jellyfinRef) (jellyfinRef, error) {
	title, suffix := ref.native, ""
	switch ref.kind {
	case "season":
		parts := jellyfinSeason.FindStringSubmatch(ref.native)
		if parts == nil {
			return ref, nil
		}
		title, suffix = parts[1], ":"+parts[2]
	case "movie", "series":
	default:
		return ref, nil
	}
	found, err := jellyfinTableExists(s, "title_redirects")
	if err != nil || !found {
		return ref, err
	}
	err = s.QueryRow("SELECT title_id FROM title_redirects WHERE old_id=?", title).Scan(&title)
	if errors.Is(err, sql.ErrNoRows) {
		return ref, nil
	}
	ref.native = strings.Join([]string{title, suffix}, "")
	return ref, err
}
