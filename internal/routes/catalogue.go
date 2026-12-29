package routes

import (
	"regexp"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

var catalogueTables = []store.Table{
	{Name: "titles", Columns: []string{"id", "name", "kind", "year", "overview", "genres", "age_rating", "duration", "poster", "backdrop", "sample", "external_ids"}},
	{Name: "files", Columns: []string{"id", "title_id", "episode_id", "path", "present", "source", "library_id", "duration", "resolution"}},
	{Name: "episodes", Columns: []string{"id", "title_id", "name", "season", "number"}},
	{Name: "progress", Columns: []string{"profile_id", "title_id", "item_id", "position", "duration", "completed", "activity_order", "updated_at"}},
	{Name: "interests", Columns: []string{"id", "profile_id", "title_id", "withdrawn"}},
	{Name: "request_decisions", Columns: []string{"interest_id", "seasons"}},
	{Name: "watchlist", Columns: []string{"profile_id", "title_id"}},
	{Name: "favorites", Columns: []string{"profile_id", "title_id"}},
	{Name: "recommendation_feedback", Columns: []string{"profile_id", "title_id", "signal"}},
	{Name: "title_seasons", Columns: []string{"title_id", "number", "name", "episode_count", "loaded"}},
	{Name: "title_metadata", Columns: []string{"title_id", "kind", "provider_id", "details"}},
	{Name: "subtitles", Columns: []string{"id", "file_id", "language", "label", "path"}},
	{Name: "library_sources", Columns: []string{"id", "name", "kind", "state", "message", "scanned_at", "succeeded_at", "skipped"}},
	{Name: "library_probes", Columns: []string{"path", "ok"}},
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "accounts", Columns: []string{"id", "is_admin"}},
}

const (
	messageCatalogueQuery = "Choose valid catalogue filters and one page."
	messageCataloguePage  = "Choose a valid catalogue page."
)

var pageKeys = map[string]bool{"q": true, "kind": true, "available": true, "genre": true, "favorite": true, "liked": true, "watched": true, "sort": true, "year": true, "library": true, "sourceLibrary": true, "offset": true, "limit": true}

var (
	pageNumber            = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)
	titlePresentationPath = regexp.MustCompile(`^titles/[^/]+/presentation(/seasons/[0-9]{1,3})?$`)
)

type catalogueRoutes struct {
	media media.Options
	env   nodeenv.Options
}

func catalogueWithheld(env nodeenv.Options) string {
	if reason := env.Media.NodeRelative(); reason != "" {
		return reason
	}
	return ""
}

func (c catalogueRoutes) routes(env nodeenv.Options) []api.Route {
	withheld := catalogueWithheld(env)
	route := func(path string, handle func(*api.Request) (api.Response, error)) api.Route {
		return api.Route{Group: "catalogue", Method: "GET", Path: path, Tables: catalogueTables, Withheld: withheld, Handle: handle, FallbackOnError: catalogue.ErrUnprovenDate}
	}
	title := route("titles/:title/*", c.title)
	title.Where = func(path string) bool { return !titlePresentationPath.MatchString(path) }
	routes := []api.Route{
		route("catalogue", c.catalogue),
		route("catalogue/page", c.page),
		route("catalogue/facets", c.facets),
		title,
		route("list", c.watchlist),
	}
	if !env.LanterndOwnsFileRecords() {
		routes = append(routes, route("library/status", c.status))
	}
	return routes
}

func filters(r *api.Request) catalogue.Filters {
	out := catalogue.Filters{}
	for _, pair := range r.QueryPairs() {
		out[pair.Key] = pair.Value
	}
	return out
}

func (c catalogueRoutes) model(r *api.Request, work func(*catalogue.Model) error) error {
	return r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, c.media)
		if err != nil {
			return err
		}
		return work(m)
	})
}

func (c catalogueRoutes) catalogue(r *api.Request) (api.Response, error) {
	var titles []*catalogue.Title
	err := c.model(r, func(m *catalogue.Model) (err error) {
		titles, err = m.Catalogue(filters(r))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(titles), nil
}

func pageBound(value string, present bool, fallback, maximum, minimum int) (int, error) {
	if !present {
		return fallback, nil
	}
	if !pageNumber.MatchString(value) {
		return 0, api.Fail(400, messageCataloguePage)
	}
	number, err := strconv.ParseFloat(value, 64)
	if err != nil || number < float64(minimum) || number > float64(maximum) {
		return 0, api.Fail(400, messageCataloguePage)
	}
	return int(number), nil
}

func (c catalogueRoutes) page(r *api.Request) (api.Response, error) {
	pairs := r.QueryPairs()
	seen := map[string]int{}
	for _, pair := range pairs {
		seen[pair.Key]++
	}
	first := map[string]string{}
	for _, pair := range pairs {
		if !pageKeys[pair.Key] || seen[pair.Key] != 1 {
			return api.Response{}, api.Fail(400, messageCatalogueQuery)
		}
		first[pair.Key] = pair.Value
	}
	offsetText, hasOffset := first["offset"]
	offset, err := pageBound(offsetText, hasOffset, 0, 1_000_000, 0)
	if err != nil {
		return api.Response{}, err
	}
	limitText, hasLimit := first["limit"]
	limit, err := pageBound(limitText, hasLimit, 48, 60, 1)
	if err != nil {
		return api.Response{}, err
	}
	var page *catalogue.Page
	err = c.model(r, func(m *catalogue.Model) (err error) {
		page, err = m.Page(catalogue.Filters(first), offset, limit)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(page), nil
}

func (c catalogueRoutes) facets(r *api.Request) (api.Response, error) {
	var facets *catalogue.Facets
	err := c.model(r, func(m *catalogue.Model) (err error) {
		facets, err = m.Facets()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(facets), nil
}

func (c catalogueRoutes) title(r *api.Request) (api.Response, error) {
	var title *catalogue.Title
	err := c.model(r, func(m *catalogue.Model) (err error) {
		title, err = m.TitleByID(r.Param("title"))
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(title), nil
}

func (c catalogueRoutes) watchlist(r *api.Request) (api.Response, error) {
	var titles []*catalogue.Title
	err := c.model(r, func(m *catalogue.Model) (err error) {
		titles, err = m.Watchlist()
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(titles), nil
}

func (c catalogueRoutes) status(r *api.Request) (api.Response, error) {
	var status *catalogue.Status
	err := r.Read(func(s *api.Scope) error {
		m, err := catalogue.NewModel(s, c.media)
		if err != nil {
			return err
		}
		acquisition, err := acquisitionConnected(s, c.env)
		if err != nil {
			return err
		}
		if status, err = m.Status(acquisition); err != nil {
			return err
		}
		administrator, err := m.Administrator()
		if err != nil || administrator {
			return err
		}
		status.Libraries, status.ConfigurationError, status.UnassignedFiles = []catalogue.LibrarySource{}, nil, float64(0)
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(status), nil
}
