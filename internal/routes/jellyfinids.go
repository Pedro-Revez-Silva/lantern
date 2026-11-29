package routes

import (
	"database/sql"
	"errors"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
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
	checked map[jellyfinRef]bool
	pending []jellyfinAlias
}

func newJellyfinAliases(config jellyfinConfig) *jellyfinAliases {
	return &jellyfinAliases{config: config, cache: map[jellyfinRef]string{}, checked: map[jellyfinRef]bool{}}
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
	if ids.checked[ref] {
		return ids.generated(ref), nil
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
		return ids.generated(ref), nil
	} else if err != nil {
		return "", err
	}
	ids.cache[ref] = id
	return id, nil
}

func (ids *jellyfinAliases) generated(ref jellyfinRef) string {
	id := api.Digest("lantern-jellyfin-compat:v1\x00" + ids.config.id + "\x00" + ref.kind + "\x00" + ref.native)[:32]
	ids.pending = append(ids.pending, jellyfinAlias{ref, id})
	ids.cache[ref] = id
	return id
}

func (ids *jellyfinAliases) loadTitleIDs(s *api.Scope, titles []media.Row) error {
	byKind := map[string][]string{}
	for _, row := range titles {
		ref := jellyfinRef{rowText(row, "kind"), rowText(row, "id")}
		if _, found := ids.cache[ref]; found || ids.checked[ref] {
			continue
		}
		if ids.config.legacy != "" && !jellyfinNativeID.MatchString(ref.native) {
			continue
		}
		byKind[ref.kind] = append(byKind[ref.kind], ref.native)
	}
	for _, kind := range []string{"movie", "series"} {
		native := byKind[kind]
		if len(native) == 0 {
			continue
		}
		encoded, err := jsjson.Marshal(native)
		if err != nil {
			return err
		}
		if ids.config.legacy != "" {
			exists, err := jellyfinTableExists(s, "external_identities")
			if err != nil {
				return err
			}
			if !exists {
				return api.ErrUnproven
			}
			legacy, err := scanAll(s, `SELECT native_id,external_id FROM external_identities
				WHERE source='jellyfin' AND server_id=? AND kind=? AND native_id IN (SELECT value FROM json_each(?))
				ORDER BY created_at,rowid`, ids.config.legacy, kind, string(encoded))
			if err != nil {
				return err
			}
			for _, row := range legacy {
				ref := jellyfinRef{kind, rowText(row, "native_id")}
				if id := jellyfinID(rowText(row, "external_id")); ids.cache[ref] == "" && id != "" {
					ids.cache[ref] = id
				}
			}
		}
		known, err := scanAll(s, `SELECT native_id,alias FROM jellyfin_compat_aliases
			WHERE kind=? AND native_id IN (SELECT value FROM json_each(?))`, kind, string(encoded))
		if err != nil {
			return err
		}
		for _, row := range known {
			ref := jellyfinRef{kind, rowText(row, "native_id")}
			if _, found := ids.cache[ref]; !found {
				ids.cache[ref] = rowText(row, "alias")
			}
		}
		for _, id := range native {
			ids.checked[jellyfinRef{kind, id}] = true
		}
	}
	return nil
}

func (ids *jellyfinAliases) flush(r *api.Request, previous jellyfinIdentity, renew, refresh bool) error {
	if !renew && !refresh && len(ids.pending) == 0 {
		return nil
	}
	batch, err := ids.encodePending()
	if err != nil {
		return err
	}
	return r.WriteOpen(func(s *api.Session) error {
		identity, err := jellyfinDeviceScope(s, previous.scope.Device)
		if err != nil {
			return err
		}
		if identity.scope.Profile.ID != previous.scope.Profile.ID || identity.device.key != previous.device.key ||
			identity.device.kind != previous.device.kind {
			return api.Fail(401, jellyfinInvalidSession)
		}
		if renew {
			if err := renewJellyfinKey(s, identity); err != nil {
				return err
			}
		}
		if refresh {
			if err := touchJellyfinActivity(s, identity); err != nil {
				return err
			}
		}
		if len(ids.pending) == 0 {
			return nil
		}
		return insertJellyfinAliases(s, batch)
	})
}

func (ids *jellyfinAliases) encodePending() (string, error) {
	batch := make([][3]string, len(ids.pending))
	for i, alias := range ids.pending {
		batch[i] = [3]string{alias.id, alias.ref.kind, alias.ref.native}
	}
	data, err := jsjson.Marshal(batch)
	return string(data), err
}

func (ids *jellyfinAliases) insertPending(s *api.Session) error {
	if len(ids.pending) == 0 {
		return nil
	}
	batch, err := ids.encodePending()
	if err != nil {
		return err
	}
	return insertJellyfinAliases(s, batch)
}

func insertJellyfinAliases(s *api.Session, batch string) error {
	_, err := s.Exec(`INSERT OR IGNORE INTO jellyfin_compat_aliases (alias,kind,native_id)
		SELECT value->>0,value->>1,value->>2 FROM json_each(?)`, batch)
	return err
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
