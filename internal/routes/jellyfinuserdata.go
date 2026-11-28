package routes

import (
	"errors"
	"net/http"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/media"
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
		scope = identity.scope
		c.aliases = newJellyfinAliases(c.config)
		c.deviceKey = identity.device.key
		if err := c.requireRequestUser(scope); err != nil {
			return err
		}
		ref, err = c.requireRef(scope, id, jellyfinUserDataKinds...)
		if err != nil {
			return err
		}
		if ref.kind != "movie" && ref.kind != "series" {
			return api.Fail(400, "Lantern favourites apply to movies and series only.")
		}
		if _, err := h.itemFor(c, scope, ref); err != nil {
			return err
		}
		if exists, err := jellyfinTableExists(scope, "taste_choice_events"); err != nil {
			return err
		} else if !exists {
			return api.Busy()
		}
		return nil
	})
	if errors.Is(err, api.ErrUnproven) {
		return jellyfinResponse{}, api.Busy()
	}
	if err != nil {
		return jellyfinResponse{}, err
	}
	hadProfile := scope.Profile.ID
	var answer jellyfinResponse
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
		c.aliases = newJellyfinAliases(c.config)
		if err := c.requireRequestUser(&w.Scope); err != nil {
			return err
		}
		current, err := c.aliases.resolve(&w.Scope, id, jellyfinUserDataKinds...)
		if err != nil {
			return err
		}
		if current != ref {
			return api.Fail(404, "Item not found.")
		}
		if _, err := w.TitleRow(ref.native); err != nil {
			return err
		}
		if err := applyTaste(w, ref.native, func(taste personalTaste) string {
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
		}); err != nil {
			return err
		}
		id, err := c.aliases.id(&w.Scope, ref.kind, ref.native)
		if err != nil {
			return err
		}
		var states map[string]media.Row
		if ref.kind == "movie" {
			states, err = jellyfinProgress(&w.Scope, []string{ref.native})
			if err != nil {
				return err
			}
		}
		favorites, err := jellyfinFavorites(&w.Scope, []string{ref.native})
		if err != nil {
			return err
		}
		data, err := jellyfinUserData(id, states[ref.native], favorites[ref.native])
		if err != nil {
			return err
		}
		answer = jellyfinJSON(data)
		if err := answer.encode(); err != nil {
			return err
		}
		if err := renewJellyfinKey(s, identity); err != nil {
			return err
		}
		return c.aliases.insertPending(s)
	})
	if errors.Is(err, api.ErrUnproven) {
		return jellyfinResponse{}, api.Busy()
	}
	return answer, err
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
