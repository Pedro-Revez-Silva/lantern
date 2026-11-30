package routes

import (
	"math"
	"regexp"
	"slices"
	"strconv"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
)

const presentationUnavailable = "Cast, details and suggestions are unavailable right now."

type presentationGate struct {
	mu          sync.Mutex
	active      int
	waiting     []chan struct{}
	failedUntil map[string]time.Time
	failedOrder []string
}

func (g *presentationGate) enter(path string, now time.Time) error {
	g.mu.Lock()
	if g.failedUntil[path].After(now) {
		g.mu.Unlock()
		return api.Fail(503, presentationUnavailable)
	}
	if g.active < 4 {
		g.active++
		g.mu.Unlock()
		return nil
	}
	if len(g.waiting) >= 24 {
		g.mu.Unlock()
		return api.Fail(503, tmdbBusy)
	}
	ready := make(chan struct{})
	g.waiting = append(g.waiting, ready)
	g.mu.Unlock()
	<-ready
	return nil
}

func (g *presentationGate) leave() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.waiting) == 0 {
		g.active--
		return
	}
	ready := g.waiting[0]
	g.waiting[0] = nil
	g.waiting = g.waiting[1:]
	close(ready)
}

func (g *presentationGate) paused(path string, now time.Time) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.failedUntil[path].After(now)
}

func (g *presentationGate) pause(path string, now time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.failedUntil == nil {
		g.failedUntil = map[string]time.Time{}
	}
	if len(g.failedOrder) >= 200 {
		delete(g.failedUntil, g.failedOrder[0])
		g.failedOrder = g.failedOrder[1:]
	}
	if _, ok := g.failedUntil[path]; !ok {
		g.failedOrder = append(g.failedOrder, path)
	}
	g.failedUntil[path] = now.Add(30 * time.Second)
}

func (h MetadataService) readPresentation(r *api.Request, path string, held func() bool, query ...metadataParameter) (*jsjson.Object, error) {
	if err := h.presentation.enter(path, h.tmdb.now()); err != nil {
		return nil, err
	}
	defer h.presentation.leave()
	if h.presentation.paused(path, h.tmdb.now()) {
		return nil, api.Fail(503, presentationUnavailable)
	}
	data, err := h.tmdb.get(r.Context(), r.Kernel(), path, query...)
	if err != nil && r.Context().Err() == nil && held() {
		h.presentation.pause(path, h.tmdb.now())
	}
	return data, err
}

type presentationPerson struct {
	Name  any    `json:"name"`
	Role  any    `json:"role"`
	Image string `json:"image"`
}

type titlePresentationFacts struct {
	Overview             any                     `json:"overview"`
	Tagline              any                     `json:"tagline"`
	Genres               any                     `json:"genres"`
	Released             string                  `json:"released"`
	LastAired            string                  `json:"lastAired"`
	Runtime              any                     `json:"runtime"`
	Seasons              any                     `json:"seasons"`
	Episodes             any                     `json:"episodes"`
	Status               any                     `json:"status"`
	OriginalName         any                     `json:"originalName"`
	OriginalLanguage     string                  `json:"originalLanguage"`
	Languages            []string                `json:"languages"`
	Countries            any                     `json:"countries"`
	Studios              any                     `json:"studios"`
	Networks             []string                `json:"networks"`
	Certification        any                     `json:"certification"`
	CertificationCountry string                  `json:"certificationCountry"`
	Backdrop             jsjson.Optional[string] `json:"backdrop"`
}

type titleProviderPresentation struct {
	State    string                   `json:"state"`
	Source   jsjson.Optional[string]  `json:"source"`
	Identity *catalogue.TitleIdentity `json:"identity"`
	Message  string                   `json:"message"`
	Facts    *titlePresentationFacts  `json:"facts"`
	Cast     []presentationPerson     `json:"cast"`
	Crew     []presentationPerson     `json:"crew"`
	Related  []discoveryItem          `json:"related"`
}

func emptyTitlePresentation(state string, identity *catalogue.TitleIdentity, message string) titleProviderPresentation {
	return titleProviderPresentation{
		State: state, Identity: identity, Message: message,
		Cast: []presentationPerson{}, Crew: []presentationPerson{}, Related: []discoveryItem{},
	}
}

var metadataDay = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

func presentationDay(value any) string {
	day := metadataText(value, 10)
	if !metadataDay.MatchString(day) {
		return ""
	}
	return day
}

func presentationPositive(value any) any {
	if n, ok := metadataInt(value, 1, metadataSafeInt); ok {
		return n
	}
	return nil
}

func presentationNames(value any, key string, limit int) []string {
	names := []string{}
	for _, v := range metadataArray(value, math.MaxInt) {
		name := metadataText(metadataField(v, key), 200)
		if name != "" && !slices.Contains(names, name) {
			names = append(names, name)
		}
		if len(names) == limit {
			break
		}
	}
	return names
}

func presentationFacts(data any, kind, country string) (*titlePresentationFacts, error) {
	label, _, err := metadataCertification(data, kind, country)
	if err != nil {
		return nil, err
	}
	backdrop := metadataImage(metadataField(data, "backdrop_path"), "w1280")
	out := &titlePresentationFacts{
		Overview:         metadataText(metadataField(data, "overview"), 4000),
		Tagline:          metadataText(metadataField(data, "tagline"), 500),
		Genres:           presentationNames(metadataField(data, "genres"), "name", 10),
		Released:         presentationDay(metadataFirst(metadataField(data, "release_date"), metadataField(data, "first_air_date"))),
		Status:           metadataText(metadataField(data, "status"), 100),
		OriginalName:     metadataText(metadataFirst(metadataField(data, "original_title"), metadataField(data, "original_name")), 300),
		OriginalLanguage: metadataText(metadataField(data, "original_language"), 20),
		Languages:        presentationNames(metadataField(data, "spoken_languages"), "english_name", 6),
		Countries:        presentationNames(metadataField(data, "production_countries"), "name", 6),
		Studios:          presentationNames(metadataField(data, "production_companies"), "name", 6),
		Networks:         []string{},
		Certification:    label, CertificationCountry: country, Backdrop: jsjson.Some(backdrop),
	}
	if kind == "movie" {
		out.Runtime = presentationPositive(metadataField(data, "runtime"))
	} else {
		if runtimes := metadataArray(metadataField(data, "episode_run_time"), 1); len(runtimes) != 0 {
			out.Runtime = presentationPositive(runtimes[0])
		}
		out.LastAired = presentationDay(metadataField(data, "last_air_date"))
		out.Seasons = presentationPositive(metadataField(data, "number_of_seasons"))
		out.Episodes = presentationPositive(metadataField(data, "number_of_episodes"))
		out.Networks = presentationNames(metadataField(data, "networks"), "name", 4)
	}
	return out, nil
}

func presentationPeople(out *titleProviderPresentation, data any, kind string) {
	credits := metadataField(data, "credits")
	for _, person := range metadataArray(metadataField(credits, "cast"), math.MaxInt) {
		if name := metadataText(metadataField(person, "name"), 200); name != "" {
			out.Cast = append(out.Cast, presentationPerson{Name: name, Role: metadataText(metadataField(person, "character"), 200), Image: metadataImage(metadataField(person, "profile_path"), "w185")})
		}
		if len(out.Cast) == 20 {
			break
		}
	}
	crew := metadataArray(metadataField(credits, "crew"), math.MaxInt)
	if kind == "series" {
		crew = metadataArray(metadataField(data, "created_by"), math.MaxInt)
	}
	seen := map[string]bool{}
	for _, person := range crew {
		name := metadataText(metadataField(person, "name"), 200)
		role := "Creator"
		if kind != "series" {
			switch metadataField(person, "job") {
			case "Director":
				role = "Director"
			case "Screenplay", "Writer":
				role = "Writer"
			default:
				continue
			}
		}
		key := role + ":" + name
		if name == "" || seen[key] {
			continue
		}
		seen[key] = true
		out.Crew = append(out.Crew, presentationPerson{Name: name, Role: role, Image: metadataImage(metadataField(person, "profile_path"), "w185")})
		if len(out.Crew) == 8 {
			break
		}
	}
}

type presentedTitle struct {
	model    *catalogue.Model
	kind     string
	id       string
	identity *catalogue.TitleIdentity
}

func (h MetadataService) presentedTitle(s *api.Scope, titleID string) (presentedTitle, error) {
	out := presentedTitle{id: titleID}
	if _, err := s.TitleRow(titleID); err != nil {
		return out, err
	}
	if err := s.QueryRow("SELECT kind FROM titles WHERE id=?", titleID).Scan(&out.kind); err != nil {
		return out, err
	}
	model, err := catalogue.NewModel(s, h.media)
	if err != nil {
		return out, err
	}
	out.model = model
	out.identity, err = model.ProviderIdentity(titleID, out.kind)
	return out, err
}

func sameMetadataIdentity(a, b *catalogue.TitleIdentity) bool {
	return a != nil && b != nil && a.Kind == b.Kind && a.ProviderID == b.ProviderID
}

func presentationRelated(model *catalogue.Model, restricted bool, titleID string, identity *catalogue.TitleIdentity, data any) ([]discoveryItem, error) {
	matches, err := model.ProviderMatches()
	if err != nil {
		return nil, err
	}
	out := []discoveryItem{}
	for _, row := range metadataArray(metadataField(data, "results"), 40) {
		mediaType := metadataField(row, "media_type")
		if mediaType == nil {
			mediaType = metadataMedia(identity.Kind)
		}
		item, err := matchDiscovery(matches, restricted, row, mediaType, true)
		if err != nil {
			return nil, err
		}
		if item == nil || item.TitleID != nil && *item.TitleID == titleID ||
			item.Kind == identity.Kind && item.ProviderID == identity.ProviderID ||
			slices.ContainsFunc(out, func(other discoveryItem) bool {
				return other.Kind == item.Kind && other.ProviderID == item.ProviderID
			}) {
			continue
		}
		out = append(out, *item)
		if len(out) == 20 {
			break
		}
	}
	return out, nil
}

func (h MetadataService) titlePresentation(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("title-presentation:"+r.Device, 120); err != nil {
		return api.Response{}, err
	}
	if number := r.Param("season"); number != "" {
		season, _ := strconv.ParseInt(number, 10, 64)
		out, err := h.seasonPresentation(r, r.Param("title"), season)
		return presentationResponse(out), err
	}
	out, err := h.providerTitlePresentation(r, r.Param("title"))
	return presentationResponse(out), err
}

func presentationResponse(value any) api.Response {
	response := api.JSON(value)
	response.CacheControl = "private, no-store"
	return response
}

func (h MetadataService) providerTitlePresentation(r *api.Request, titleID string) (titleProviderPresentation, error) {
	var identity *catalogue.TitleIdentity
	var migrated *titleProviderPresentation
	read := func(s *api.Scope) error {
		t, err := h.presentedTitle(s, titleID)
		if err != nil {
			return err
		}
		identity = t.identity
		migrated, err = migratedTitlePresentation(s, t)
		return err
	}
	if err := r.Read(read); err != nil {
		return titleProviderPresentation{}, err
	}
	if migrated != nil && (identity == nil || identity.Source != "linked") && (identity == nil || h.tmdb.token == "") {
		return *migrated, nil
	}
	if identity == nil {
		return emptyTitlePresentation("unidentified", nil, ""), nil
	}
	if h.tmdb.token == "" {
		if migrated != nil {
			return *migrated, nil
		}
		return emptyTitlePresentation("unavailable", identity, "The metadata provider is not configured."), nil
	}

	original := identity
	migrationFirst := migrated != nil && original.Source != "linked"
	path := metadataMedia(original.Kind) + "/" + strconv.FormatInt(original.ProviderID, 10)
	ratings := "release_dates"
	if original.Kind == "series" {
		ratings = "content_ratings"
	}
	query := []metadataParameter{{"append_to_response", "credits,recommendations," + ratings}}
	if migrationFirst {
		path += "/recommendations"
		query = nil
	}
	held := func() bool {
		return r.Read(func(s *api.Scope) error {
			current, err := h.presentedTitle(s, titleID)
			if err == nil && !sameMetadataIdentity(original, current.identity) {
				err = api.ErrUnproven
			}
			return err
		}) == nil
	}
	data, providerError := h.readPresentation(r, path, held, query...)
	out := emptyTitlePresentation("unavailable", original, presentationUnavailable)
	err := r.Read(func(s *api.Scope) error {
		t, err := h.presentedTitle(s, titleID)
		if err != nil {
			return err
		}
		confirmed := t.identity
		if migrationFirst || providerError != nil || metadataField(data, "id") != float64(original.ProviderID) || !sameMetadataIdentity(original, confirmed) {
			fallback, err := migratedTitlePresentation(s, t)
			if err != nil {
				return err
			}
			if fallback != nil {
				out = *fallback
				if migrationFirst && providerError == nil && sameMetadataIdentity(original, confirmed) && confirmed.Source == original.Source {
					out.Related, err = presentationRelated(t.model, s.Profile.AgeLimit != nil, titleID, original, data)
				}
				return err
			}
			if confirmed == nil {
				out = emptyTitlePresentation("unidentified", nil, "")
			} else if !sameMetadataIdentity(original, confirmed) {
				out.Identity = confirmed
			}
			return nil
		}
		out.State, out.Message = "ready", ""
		out.Facts, err = presentationFacts(data, original.Kind, h.tmdb.country)
		if err != nil {
			return err
		}
		presentationPeople(&out, data, original.Kind)
		out.Related, err = presentationRelated(t.model, s.Profile.AgeLimit != nil, titleID, original, metadataField(data, "recommendations"))
		return err
	})
	return out, err
}

type presentationEpisode struct {
	EpisodeID string `json:"episodeId"`
	Name      any    `json:"name"`
	Overview  any    `json:"overview"`
	Still     string `json:"still"`
	Runtime   any    `json:"runtime"`
}

type seasonProviderPresentation struct {
	State    string                  `json:"state"`
	Source   jsjson.Optional[string] `json:"source"`
	Episodes []presentationEpisode   `json:"episodes"`
}

type presentedEpisode struct {
	id              string
	season, episode int64
}

func providerAttachmentID(s *api.Scope, titleID string) (int64, error) {
	present, err := reviewedMetadata(s, titleID)
	if err != nil || !present {
		return 0, err
	}
	var id int64
	err = s.QueryRow("SELECT provider_id FROM metadata_attachments WHERE title_id=?", titleID).Scan(&id)
	return id, err
}

func providerEpisodesForSeason(s *api.Scope, titleID string, season int64) ([]presentedEpisode, error) {
	rows, err := s.Query(`SELECT a.provider_season,a.provider_episode,e.id FROM metadata_attachment_episodes a
		JOIN episodes e ON e.id=a.episode_id AND e.title_id=a.title_id
		WHERE a.title_id=? AND e.season=? AND a.episode_id IS NOT NULL ORDER BY e.number`, titleID, season)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var episodes []presentedEpisode
	for rows.Next() {
		var episode presentedEpisode
		if err := rows.Scan(&episode.season, &episode.episode, &episode.id); err != nil {
			return nil, err
		}
		episodes = append(episodes, episode)
	}
	return episodes, rows.Err()
}

func (h MetadataService) seasonPresentation(r *api.Request, titleID string, season int64) (seasonProviderPresentation, error) {
	out := seasonProviderPresentation{State: "unidentified", Episodes: []presentationEpisode{}}
	var providerSeasons []int64
	var identity *catalogue.TitleIdentity
	err := r.Read(func(s *api.Scope) error {
		title, err := h.presentedTitle(s, titleID)
		if err != nil {
			return err
		}
		if title.kind != "series" {
			return api.Fail(404, "Only series have seasons.")
		}
		identity = title.identity
		id, err := providerAttachmentID(s, titleID)
		if err != nil {
			return err
		}
		if identity != nil {
			out.State = "unmapped"
			if identity.ProviderID == id {
				mapped, err := providerEpisodesForSeason(s, titleID, season)
				if err != nil {
					return err
				}
				for _, ep := range mapped {
					if !slices.Contains(providerSeasons, ep.season) {
						providerSeasons = append(providerSeasons, ep.season)
					}
				}
			}
		}
		return nil
	})
	if err != nil {
		return out, err
	}
	seasons := map[int64]*jsjson.Object{}
	mapped := func(s *api.Scope) (bool, error) {
		current, err := h.presentedTitle(s, titleID)
		if err != nil || !sameMetadataIdentity(current.identity, identity) {
			return false, err
		}
		attached, err := providerAttachmentID(s, titleID)
		return attached == identity.ProviderID, err
	}
	holds := func() bool {
		return r.Read(func(s *api.Scope) error {
			ok, err := mapped(s)
			if err == nil && !ok {
				err = api.ErrUnproven
			}
			return err
		}) == nil
	}
	if len(providerSeasons) > 0 && len(providerSeasons) <= 3 {
		out.State = "unavailable"
		if h.tmdb.token != "" {
			for _, providerSeason := range providerSeasons {
				read, err := h.readPresentation(r, metadataSeasonPath(identity.ProviderID, providerSeason), holds)
				if err != nil {
					break
				}
				if !holds() {
					break
				}
				seasons[providerSeason] = read
			}
		}
	}
	err = r.Read(func(s *api.Scope) error {
		if len(providerSeasons) > 0 && len(providerSeasons) <= 3 {
			ok, err := mapped(s)
			if err != nil {
				return err
			}
			if !ok {
				out.State = "unmapped"
			} else if len(seasons) == len(providerSeasons) {
				episodes, err := providerEpisodesForSeason(s, titleID, season)
				if err != nil {
					return err
				}
				for _, ep := range episodes {
					data := seasons[ep.season]
					if metadataField(data, "season_number") != float64(ep.season) {
						continue
					}
					for _, candidate := range metadataArray(metadataField(data, "episodes"), math.MaxInt) {
						if metadataField(candidate, "episode_number") != float64(ep.episode) {
							continue
						}
						out.Episodes = append(out.Episodes, presentationEpisode{
							EpisodeID: ep.id, Name: metadataText(metadataField(candidate, "name"), 300),
							Overview: metadataText(metadataField(candidate, "overview"), 2000), Still: metadataImage(metadataField(candidate, "still_path"), "w500"),
							Runtime: presentationPositive(metadataField(candidate, "runtime")),
						})
						break
					}
				}
				out.State = "unmapped"
				if len(out.Episodes) > 0 {
					out.State = "ready"
				}
			}
		}
		if out.State == "ready" {
			return nil
		}
		if _, err := s.TitleRow(titleID); err != nil {
			return err
		}
		migrated, err := migratedSeasonPresentation(s, titleID, season)
		if migrated != nil {
			out = *migrated
		}
		return err
	})
	return out, err
}
