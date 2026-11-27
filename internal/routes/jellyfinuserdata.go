package routes

import (
	"errors"
	"net/http"
	"regexp"

	"lantern/internal/api"
)

var jellyfinFavoritePath = regexp.MustCompile(`^(?:userfavoriteitems|users/[^/]+/favoriteitems)/([^/]+)$`)

var jellyfinUserDataKinds = []string{"movie", "series", "season", "episode"}

func (h jellyfinRoutes) writeFavorite(c *jellyfinCall, id string) (jellyfinResponse, error) {
	r := c.request
	token := c.token()
	var scope *api.Scope
	var ref jellyfinRef
	value := c.method == http.MethodPost
	err := r.ReadOpen(func(s *api.Session) error {
		identity, err := jellyfinAuthenticate(s, token)
		if err != nil {
			return err
		}
		if identity.needsAuthRefresh(s.Now()) {
			return api.ErrUnproven
		}
		scope = identity.scope
		c.aliases = newJellyfinAliases(c.config)
		c.deviceKey = identity.device.key
		if err := c.requireSelf(scope, c.query.text("userId")); err != nil {
			return err
		}
		if len(c.parts) > 2 && jellyfinID(c.parts[1]) != "" {
			if err := c.requireSelf(scope, c.parts[1]); err != nil {
				return err
			}
		}
		ref, err = c.requireRef(scope, id, jellyfinUserDataKinds...)
		if err != nil {
			return err
		}
		if ref.kind != "movie" && ref.kind != "series" {
			return api.Fail(400, "Lantern favourites apply to movies and series only.")
		}
		if exists, err := jellyfinTableExists(scope, "taste_choice_events"); err != nil {
			return err
		} else if !exists {
			return api.ErrUnproven
		}
		_, err = h.itemFor(c, scope, ref)
		return err
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	hadProfile := scope.Profile.ID
	err = r.WriteOpen(func(s *api.Session) error {
		identity, err := jellyfinAuthenticate(s, token)
		if err != nil {
			return err
		}
		if identity.scope.Profile.ID != hadProfile {
			return api.Fail(401, jellyfinInvalidSession)
		}
		w, err := s.ActiveWriting(identity.scope.Device)
		if err != nil {
			return err
		}
		ids := newJellyfinAliases(c.config)
		current, err := ids.resolve(&w.Scope, id, jellyfinUserDataKinds...)
		if err != nil {
			return err
		}
		if current != ref {
			return api.Fail(404, "Item not found.")
		}
		if _, err := w.TitleRow(ref.native); err != nil {
			return err
		}
		return applyTaste(w, ref.native, func(taste personalTaste) string {
			if value {
				return "like"
			}
			if !taste.Liked {
				return ""
			}
			switch taste.RecommendationSignal {
			case "dislike":
				return "dislike"
			case "hide":
				return "hide"
			default:
				return "none"
			}
		})
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	var data any
	c.aliases = newJellyfinAliases(c.config)
	err = r.ReadOpen(func(s *api.Session) error {
		identity, err := jellyfinAuthenticate(s, token)
		if err != nil {
			return err
		}
		if identity.scope.Profile.ID != hadProfile {
			return api.Fail(401, jellyfinInvalidSession)
		}
		c.deviceKey = identity.device.key
		item, err := h.itemFor(c, identity.scope, ref)
		if err == nil {
			data = item.(jellyfinRow)["UserData"]
		}
		return err
	})
	if errors.Is(err, api.ErrUnproven) {
		return jellyfinResponse{}, api.Busy()
	}
	if err != nil {
		return jellyfinResponse{}, err
	}
	if err := c.aliases.flush(r, scope.Device, hadProfile); err != nil {
		return jellyfinResponse{}, err
	}
	return jellyfinJSON(data), nil
}

func (c *jellyfinCall) favoriteMutation() string {
	if c.method != http.MethodPost && c.method != http.MethodDelete {
		return ""
	}
	if match := jellyfinFavoritePath.FindStringSubmatch(c.path); match != nil {
		return match[1]
	}
	return ""
}
