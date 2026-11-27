package routes

import (
	"crypto/subtle"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/store"
)

var (
	jellyfinImagePath = regexp.MustCompile(`^items/([^/]+)/images/([a-z]+)(/[0-9]+)?$`)
	jellyfinTag       = regexp.MustCompile(`^[0-9a-f]{56}$`)
	jellyfinRawArtID  = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,100}$`)
)

const jellyfinImageNotFound = "Image not found."

func (c *jellyfinCall) image(match []string) (jellyfinResponse, error) {
	var slot string
	switch match[2] {
	case "primary":
		slot = "poster"
	case "backdrop", "thumb":
		slot = "backdrop"
	default:
		return jellyfinResponse{}, api.Fail(404, jellyfinImageNotFound)
	}
	var answer jellyfinResponse
	var device, profile string
	c.aliases = newJellyfinAliases(c.config)
	err := c.request.ReadOpen(func(s *api.Session) error {
		tag := c.query.text("tag")
		identity, err := c.imageIdentity(s, tag)
		if err != nil {
			return err
		}
		scope := identity.scope
		device, profile = scope.Device, scope.Profile.ID
		c.deviceKey = identity.device.key
		ref, err := c.requireRef(scope, match[1], "movie", "series", "episode", "person")
		if err != nil {
			return err
		}
		if c.token() != "" && identity.needsAuthRefresh(s.Now()) {
			if ref.kind == "episode" {
				if _, err := jellyfinEpisodeTitle(scope, ref.native); err != nil {
					return err
				}
			}
			return api.ErrUnproven
		}
		var art jellyfinArtwork
		if ref.kind == "episode" || ref.kind == "person" {
			if slot != "poster" {
				return api.Fail(404, jellyfinImageNotFound)
			}
			if ref.kind == "person" {
				art, err = jellyfinPersonArtwork(scope, ref.native)
				slot = "person"
			} else {
				art, err = c.episodeArtwork(scope, ref.native)
				slot = "still"
			}
		} else {
			art, err = jellyfinOwnedArtwork(scope, ref.native, slot)
		}
		if err != nil {
			return err
		}
		if tag != "" {
			id, err := c.aliases.id(scope, ref.kind, ref.native)
			if err != nil {
				return err
			}
			sha := art.sha
			if slot == "still" || slot == "person" {
				sha = jellyfinClip(sha, 32)
			}
			expected, err := c.imageTag(scope, id, slot, sha)
			if err != nil {
				return err
			}
			if subtle.ConstantTimeCompare([]byte(tag), []byte(expected)) != 1 {
				return api.Fail(404, jellyfinImageNotFound)
			}
		}
		answer = c.imageResponse(art)
		return nil
	})
	if err == nil {
		err = c.aliases.flush(c.request, device, profile)
	}
	return answer, err
}

func (c *jellyfinCall) imageIdentity(s *api.Session, tag string) (jellyfinIdentity, error) {
	if token := c.token(); token != "" {
		return jellyfinAuthenticate(s, token)
	}
	if !jellyfinTag.MatchString(tag) {
		return jellyfinIdentity{}, api.Fail(401, api.MessageSignIn)
	}
	var device string
	err := s.QueryRow("SELECT device_token FROM jellyfin_compat_devices WHERE key_id=?", tag[:32]).Scan(&device)
	if errors.Is(err, sql.ErrNoRows) {
		return jellyfinIdentity{}, api.Fail(401, api.MessageSignIn)
	}
	if err != nil {
		return jellyfinIdentity{}, err
	}
	return jellyfinDeviceScope(s, device)
}

type jellyfinArtwork struct {
	mime, sha string
	size      int64
	bytes     []byte
}

func jellyfinOwnedArtwork(s *api.Scope, native, slot string) (jellyfinArtwork, error) {
	if _, err := s.TitleRow(native); err != nil {
		return jellyfinArtwork{}, err
	}
	exists, err := jellyfinTableExists(s, "title_artwork")
	if err != nil {
		return jellyfinArtwork{}, err
	}
	if !exists {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	var stored, sha store.Value
	err = s.QueryRow("SELECT t."+slot+",a.sha256 FROM titles t JOIN title_artwork a ON a.title_id=t.id WHERE t.id=? AND a.slot=?", native, slot).Scan(&stored, &sha)
	if errors.Is(err, sql.ErrNoRows) {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	if err != nil {
		return jellyfinArtwork{}, err
	}
	version, _ := sha.Text()
	encoded, err := encodeURIComponent(native)
	if err != nil {
		return jellyfinArtwork{}, err
	}
	if stored.JS() != "/api/artwork/"+encoded+"/"+slot+"/"+jellyfinClip(version, 32) {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	if !jellyfinRawArtID.MatchString(native) {
		return jellyfinArtwork{}, api.ErrUnproven
	}
	return jellyfinArtworkRow(s.QueryRow("SELECT mime,sha256,size,bytes FROM artwork_blobs WHERE sha256=?", version))
}

func (c *jellyfinCall) episodeArtwork(s *api.Scope, id string) (jellyfinArtwork, error) {
	title, err := jellyfinEpisodeTitle(s, id)
	if err != nil {
		return jellyfinArtwork{}, err
	}
	if _, err := s.TitleRow(title); err != nil {
		return jellyfinArtwork{}, err
	}
	var season float64
	if err := s.QueryRow("SELECT season FROM episodes WHERE id=?", id).Scan(&season); err != nil {
		return jellyfinArtwork{}, err
	}
	fact, err := c.episodeFact(s, title, season, id)
	if err != nil {
		return jellyfinArtwork{}, err
	}
	if fact.sha == "" {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	if !jellyfinRawArtID.MatchString(id) {
		return jellyfinArtwork{}, api.ErrUnproven
	}
	return jellyfinArtworkRow(s.QueryRow("SELECT mime,sha256,size,bytes FROM jellyfin_migration_episode_art WHERE episode_id=?", id))
}

func jellyfinArtworkRow(row store.Row) (jellyfinArtwork, error) {
	var art jellyfinArtwork
	err := row.Scan(&art.mime, &art.sha, &art.size, &art.bytes)
	if errors.Is(err, sql.ErrNoRows) {
		return jellyfinArtwork{}, api.Fail(404, jellyfinImageNotFound)
	}
	if err != nil {
		return jellyfinArtwork{}, err
	}
	if art.size != int64(len(art.bytes)) {
		return jellyfinArtwork{}, api.ErrUnproven
	}
	return art, nil
}

func (c *jellyfinCall) imageResponse(art jellyfinArtwork) jellyfinResponse {
	etag := `"` + art.sha + `"`
	answer := jellyfinResponse{status: 200, raw: art.bytes, header: http.Header{
		"Content-Type": {art.mime}, "Cache-Control": {"private, no-cache"}, "Etag": {etag},
		"Content-Disposition": {"inline"}, "X-Content-Type-Options": {"nosniff"},
		"Content-Security-Policy": {"default-src 'none'; sandbox"}, "Cross-Origin-Resource-Policy": {"cross-origin"},
	}}
	if clientTag, _ := c.request.Header("If-None-Match"); clientTag == etag {
		answer.status, answer.raw = 304, nil
	} else {
		answer.header.Set("Content-Length", strconv.FormatInt(art.size, 10))
	}
	return answer
}
