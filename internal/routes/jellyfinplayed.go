package routes

import (
	"errors"
	"net/http"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/catalogue"
)

var jellyfinPlayedPath = regexp.MustCompile(`^(?:userplayeditems|users/[^/]+/playeditems)/([^/]+)$`)

func (h jellyfinRoutes) writePlayed(c *jellyfinCall, id string) (jellyfinResponse, error) {
	c.aliases = newJellyfinAliases(c.config)
	var prior jellyfinIdentity
	var ref jellyfinRef
	err := c.request.WriteOpen(func(s *api.Session) (err error) {
		prior, err = c.current(s, jellyfinIdentity{})
		if err != nil {
			return err
		}
		ref, err = c.requireRef(prior.scope, id, jellyfinUserDataKinds...)
		if err != nil {
			return err
		}
		w, err := s.ActiveWriting(prior.scope.Device)
		if err != nil {
			return err
		}
		if err := h.markJellyfinItems(w, ref, c.method == http.MethodPost); err != nil {
			return err
		}
		if err := renewJellyfinKey(s, prior); err != nil {
			return err
		}
		return touchJellyfinActivity(s, prior)
	})
	if err != nil {
		return jellyfinResponse{}, jellyfinAfterAdmission(err)
	}
	return h.jellyfinDataAfterWrite(c, prior, ref)
}

func (h jellyfinRoutes) jellyfinDataAfterWrite(c *jellyfinCall, prior jellyfinIdentity, ref jellyfinRef) (jellyfinResponse, error) {
	return c.authenticatedRead(true, func(s *api.Session) (jellyfinIdentity, error) {
		return c.current(s, prior)
	}, func(identity jellyfinIdentity) (jellyfinResponse, error) {
		item, err := h.itemFor(c, identity.scope, ref)
		if err != nil {
			return jellyfinResponse{}, jellyfinAfterAdmission(err)
		}
		data, ok := item.(jellyfinRow)["UserData"]
		if !ok {
			data = jellyfinRow{}
		}
		return jellyfinJSON(data), nil
	})
}

func (h jellyfinRoutes) markJellyfinItems(w *api.Writing, ref jellyfinRef, watched bool) error {
	titleID := ref.native
	var season int
	var err error
	switch ref.kind {
	case "episode":
		titleID, err = jellyfinEpisodeTitle(&w.Scope, ref.native)
	case "season":
		titleID, season, err = jellyfinParseSeason(ref.native)
	}
	if err != nil {
		return err
	}
	model, err := catalogue.NewModel(&w.Scope, h.options.Media)
	if err != nil {
		return err
	}
	title, err := model.WatchedTitle(titleID)
	if err != nil {
		return err
	}
	if title.Kind == "movie" {
		if ref.kind != "movie" {
			return api.Fail(404, "Item not found.")
		}
		return markItems(w, title.ID, []watchItem{{id: title.ID, duration: title.Duration}}, watched)
	}
	if ref.kind == "movie" {
		return api.Fail(404, "Item not found.")
	}
	if ref.kind == "series" && watched {
		for _, season := range title.Seasons {
			count := 0.0
			for _, episode := range title.Episodes {
				if same(episode.Season, season.Number) {
					count++
				}
			}
			if !season.Loaded || count < season.EpisodeCount {
				return api.Fail(409, messageSeasonsLoading)
			}
		}
	}
	var items []watchItem
	for _, episode := range title.Episodes {
		if ref.kind == "episode" && episode.ID != ref.native || ref.kind == "season" && (int(api.Number(episode.Season)) != season || episode.Playable == nil) {
			continue
		}
		if _, err := jellyfinEpisodeTitle(&w.Scope, api.JSString(episode.ID)); err != nil {
			var problem *api.Error
			if ref.kind == "series" && errors.As(err, &problem) && problem.Status == 404 {
				continue
			}
			return err
		}
		items = append(items, watchItem{id: episode.ID, duration: episode.Duration})
	}
	if len(items) == 0 && ref.kind != "series" {
		if ref.kind == "episode" {
			return api.Fail(404, messageEpisodeGone)
		}
		return api.Fail(404, "Item not found.")
	}
	if ref.kind == "season" {
		for _, item := range items {
			if err := markItems(w, title.ID, []watchItem{item}, watched); err != nil {
				return err
			}
		}
		return nil
	}
	return markItems(w, title.ID, items, watched)
}
