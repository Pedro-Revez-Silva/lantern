package routes

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"net/http"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/store"
)

const (
	metadataLinkConflict    = "This provider identity is already linked to another native title."
	metadataChangeIdentity  = "Changing an established provider identity requires a separate matching review."
	metadataConcurrentLink  = "Another metadata identity was linked while this request was running. Refresh and review the match."
	metadataLocalNumbering  = "This series already has local episode numbering. A scene/broadcast mapping is required before linking metadata."
	metadataSeasonMissing   = "This season does not have a provider mapping."
	metadataAttachedSeason  = "This series was linked through a reviewed episode attachment. Provider seasons are not loaded, because their numbering would be read as native episodes. Native episodes and files are unchanged; new provider episodes need a separate review."
	metadataSeasonMalformed = "The provider returned unexpected season metadata."
)

type importMetadataInput struct {
	kind       string
	providerID int64
	targetID   string
}

func (h MetadataService) importMetadata(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("metadata:"+r.Profile.AccountID, 10); err != nil {
		return api.Response{}, err
	}
	body, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.Shape(body,
		api.Field{Name: "kind", Check: api.OneOf("movie", "series")},
		api.Field{Name: "providerId", Check: api.Integer(1, 2147483647)},
		api.Field{Name: "targetId", Check: api.Text(api.Length(0, 100)), Optional: true},
	)
	if err != nil {
		return api.Response{}, err
	}
	targetID, _ := metadataField(input, "targetId").(string)
	kind := metadataField(input, "kind").(string)
	providerID, _ := metadataInt(metadataField(input, "providerId"), 1, 2147483647)
	return h.receiveMetadata(r, importMetadataInput{kind: kind, providerID: providerID, targetID: targetID})
}

type metadataImportBasis struct {
	id             string
	linked         string
	attached       bool
	localNumbering bool
	locked         bool
	name           store.Value
	year           store.Value
	overview       store.Value
	genres         store.Value
	poster         store.Value
	backdrop       store.Value
	duration       store.Value
	age            store.Value
	external       store.Value
}

func catalogueHas(s *api.Scope, query string, args ...any) (bool, error) {
	var exists int
	err := s.QueryRow(query, args...).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func reviewedMetadata(s *api.Scope, titleID string) (bool, error) {
	exists, err := catalogueHas(s, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_attachments'")
	if err != nil || !exists {
		return false, err
	}
	return catalogueHas(s, "SELECT 1 FROM metadata_attachments WHERE title_id=?", titleID)
}

func metadataBasis(s *api.Scope, input importMetadataInput, initialID *string) (metadataImportBasis, error) {
	var basis metadataImportBasis
	if input.targetID != "" {
		if _, err := s.RequireAdministrator(); err != nil {
			return basis, err
		}
	}
	err := s.QueryRow("SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?", input.kind, input.providerID).Scan(&basis.linked)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return basis, err
	}
	if basis.linked != "" && input.targetID != "" && basis.linked != input.targetID {
		return basis, api.Fail(409, metadataLinkConflict)
	}
	basis.id = input.targetID
	if basis.id == "" {
		basis.id = basis.linked
	}
	if initialID != nil {
		if basis.linked != "" && basis.linked != *initialID && input.targetID == "" {
			_, err := s.TitleRow(basis.linked)
			return basis, err
		}
		if input.targetID == "" && *initialID != "" {
			basis.id = *initialID
		}
	}
	if basis.id == "" {
		return basis, nil
	}
	if _, err := s.TitleRow(basis.id); err != nil {
		return basis, err
	}
	var kind string
	err = s.QueryRow("SELECT kind,name,year,overview,genres,poster,backdrop,age_rating,duration,external_ids FROM titles WHERE id=?", basis.id).
		Scan(&kind, &basis.name, &basis.year, &basis.overview, &basis.genres, &basis.poster, &basis.backdrop, &basis.age, &basis.duration, &basis.external)
	if err != nil {
		return basis, err
	}
	if kind != input.kind {
		return basis, api.Fail(400, "Choose a provider title with the same media type.")
	}
	var established int64
	var establishedKind string
	err = s.QueryRow("SELECT kind,provider_id FROM title_metadata WHERE title_id=?", basis.id).Scan(&establishedKind, &established)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return basis, err
	}
	prior := err == nil
	if prior && (established != input.providerID || initialID != nil && establishedKind != input.kind) {
		conflict := metadataChangeIdentity
		if initialID != nil {
			conflict = metadataConcurrentLink
		}
		return basis, api.Fail(409, conflict)
	}
	if prior {
		basis.attached, err = reviewedMetadata(s, basis.id)
		if err != nil {
			return basis, err
		}
	} else {
		basis.localNumbering, err = catalogueHas(s, "SELECT 1 FROM episodes WHERE title_id=? LIMIT 1", basis.id)
		if err != nil {
			return basis, err
		}
	}
	basis.locked = basis.attached || !prior && !basis.age.IsNull()
	if !basis.locked {
		basis.locked, err = catalogueHas(s, "SELECT 1 FROM title_overrides WHERE title_id=?", basis.id)
	}
	return basis, err
}

func importMetadataAge(s api.Profile, basis metadataImportBasis, age *int64) (any, error) {
	var applied any
	if basis.locked {
		applied = basis.age.JS()
	} else if age != nil {
		applied = *age
	}
	if s.AgeLimit != nil {
		value, integer := applied.(int64)
		number := api.Number(applied)
		if integer {
			number = float64(value)
		}
		if applied == nil || !(number <= api.Number(s.AgeLimit)) {
			return nil, api.Fail(404, "This title is not classified for this profile.")
		}
	}
	return applied, nil
}

func metadataExternalIDs(basis metadataImportBasis, input importMetadataInput, data any) (*jsjson.Object, error) {
	ids := jsjson.NewObject()
	if basis.id != "" {
		existing, err := api.ParseColumn(basis.external.JS())
		if err != nil {
			return nil, api.ErrUnproven
		}
		jsjson.Spread(ids, existing)
	}
	ids.Set("tmdb", input.providerID)
	external := metadataField(data, "external_ids")
	if imdb := metadataText(metadataField(external, "imdb_id"), 30); imdb != "" {
		ids.Set("imdb", imdb)
	}
	if tvdb, ok := metadataInt(metadataField(external, "tvdb_id"), 1, metadataSafeInt); ok && input.kind == "series" {
		prev, _ := ids.Get("tvdb")
		switch {
		case prev == nil:
			ids.Set("tvdb", tvdb)
		case !storedMetadataID(prev, tvdb):
			ids.Set("tvdb_conflict", tvdb)
		}
	}
	return ids, nil
}

func storedMetadataID(value any, want int64) bool {
	if v, ok := value.(string); ok {
		return v == strconv.FormatInt(want, 10)
	}
	n, ok := metadataInt(value, 1, metadataSafeInt)
	return ok && n == want
}

func (h MetadataService) receiveMetadata(r *api.Request, input importMetadataInput) (api.Response, error) {
	var basis metadataImportBasis
	err := r.Read(func(s *api.Scope) error {
		var err error
		basis, err = metadataBasis(s, input, nil)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	ratings := "release_dates"
	if input.kind == "series" {
		ratings = "content_ratings"
	}
	data, err := h.tmdb.get(r.Context(), r.Kernel(), metadataMedia(input.kind)+"/"+strconv.FormatInt(input.providerID, 10),
		metadataParameter{"append_to_response", "credits," + ratings + ",videos,external_ids"})
	if err != nil {
		return api.Response{}, err
	}
	if metadataField(data, "id") != float64(input.providerID) || metadataField(data, "adult") == true {
		return api.Response{}, api.Fail(404, "This title is not available.")
	}
	label, age, err := metadataCertification(data, input.kind, h.tmdb.country)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := importMetadataAge(r.Profile, basis, age); err != nil {
		return api.Response{}, err
	}
	name := metadataText(metadataFirst(metadataField(data, "title"), metadataField(data, "name")), 300)
	if name == "" {
		return api.Response{}, api.Fail(502, "The provider returned incomplete title metadata.")
	}
	if basis.localNumbering {
		return api.Response{}, api.Fail(409, metadataLocalNumbering)
	}
	var seasons []metadataSeason
	if input.kind == "series" {
		seasons = metadataSeasons(data)
	}
	var firstEpisodes *jsjson.Object
	var firstNumber int64
	if basis.id == "" {
		for _, season := range seasons {
			if season.number > 0 && season.count > 0 {
				firstNumber = season.number
				firstEpisodes, err = h.tmdb.get(r.Context(), r.Kernel(), metadataSeasonPath(input.providerID, firstNumber))
				if err != nil {
					return api.Response{}, err
				}
				break
			}
		}
	}
	details, err := jsjson.Marshal(buildMetadataDetails(data, h.tmdb.country, label, r.Now()))
	if err != nil {
		return api.Response{}, err
	}
	genres, err := jsjson.Marshal(metadataGenres(data))
	if err != nil {
		return api.Response{}, err
	}
	titleID := basis.id
	err = r.Write(func(w *api.Writing) error {
		current, err := metadataBasis(&w.Scope, input, &basis.id)
		if err != nil {
			return err
		}
		if current.linked != "" && current.linked != basis.id && input.targetID == "" {
			titleID = current.linked
			return nil
		}
		if current.localNumbering {
			return api.Fail(409, metadataLocalNumbering)
		}
		rating, err := importMetadataAge(w.Profile, current, age)
		if err != nil {
			return err
		}
		externalIDs, err := metadataExternalIDs(current, input, data)
		if err != nil {
			return err
		}
		external, err := jsjson.Marshal(externalIDs)
		if err != nil {
			return err
		}

		if titleID == "" {
			titleID = randomHex(16)
		}
		confirmed, err := confirmedJellyfinFields(&w.Scope, titleID)
		if err != nil {
			return err
		}
		choose := func(field string, stored store.Value, fromProvider any) any {
			if current.attached || confirmed[field] {
				return stored.JS()
			}
			return fromProvider
		}
		year := metadataYear(metadataFirst(metadataField(data, "release_date"), metadataField(data, "first_air_date")))
		runtime := math.Max(0, math.Min(1440, metadataNumber(metadataField(data, "runtime"), 0))) * 60
		_, err = w.Exec(`INSERT INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,external_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name,year=excluded.year,overview=excluded.overview,genres=excluded.genres,age_rating=excluded.age_rating,duration=excluded.duration,poster=excluded.poster,backdrop=excluded.backdrop,external_ids=excluded.external_ids`,
			titleID, choose("name", current.name, name), input.kind, choose("year", current.year, year),
			choose("overview", current.overview, metadataText(metadataField(data, "overview"), 4000)),
			choose("genres", current.genres, string(genres)), rating, choose("duration", current.duration, runtime),
			choose("poster", current.poster, metadataImage(metadataField(data, "poster_path"), "w342")),
			choose("backdrop", current.backdrop, metadataImage(metadataField(data, "backdrop_path"), "w1280")), string(external))
		if err != nil {
			return err
		}
		if current.locked && !current.attached {
			if _, err := w.Exec("INSERT OR IGNORE INTO title_overrides (title_id) VALUES (?)", titleID); err != nil {
				return err
			}
		}
		if _, err := w.Exec(`INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)
			ON CONFLICT(title_id) DO UPDATE SET details=excluded.details,updated_at=CURRENT_TIMESTAMP`, titleID, input.providerID, input.kind, string(details)); err != nil {
			return err
		}
		if current.attached {
			return nil
		}
		for _, season := range seasons {
			if _, err := w.Exec(`INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,?,?,?)
				ON CONFLICT(title_id,number) DO UPDATE SET name=excluded.name,episode_count=excluded.episode_count`, titleID, season.number, season.name, season.count); err != nil {
				return err
			}
		}
		if firstEpisodes != nil {
			return writeMetadataEpisodes(w, titleID, firstNumber, firstEpisodes)
		}
		return nil
	})
	return h.metadataTitleResponse(r, titleID, err)
}

func metadataSeasonPath(providerID, season int64) string {
	return "tv/" + strconv.FormatInt(providerID, 10) + "/season/" + strconv.FormatInt(season, 10)
}

func (h MetadataService) metadataTitleResponse(r *api.Request, titleID string, err error) (api.Response, error) {
	if err != nil {
		return api.Response{}, err
	}
	var response *catalogue.Title
	err = r.Read(func(s *api.Scope) error {
		response, err = h.metadataTitle(s, titleID)
		return err
	})
	return api.JSON(response), err
}

func (h MetadataService) metadataTitle(s *api.Scope, titleID string) (*catalogue.Title, error) {
	model, err := catalogue.NewModel(s, h.media)
	if err != nil {
		return nil, err
	}
	return model.TitleByID(titleID)
}

func writeMetadataEpisodes(w *api.Writing, titleID string, number int64, data any) error {
	episodes, ok := metadataField(data, "episodes").([]any)
	if !ok || metadataField(data, "season_number") != float64(number) {
		return api.Fail(502, metadataSeasonMalformed)
	}
	for _, episode := range episodes[:min(1000, len(episodes))] {
		n, valid := metadataInt(metadataField(episode, "episode_number"), 1, metadataSafeInt)
		if !valid {
			continue
		}
		name := metadataText(metadataField(episode, "name"), 300)
		if name == "" {
			name = "Episode " + strconv.FormatInt(n, 10)
		}
		if _, err := w.Exec(`INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)
			ON CONFLICT(title_id,season,number) DO UPDATE SET name=excluded.name`, randomHex(16), titleID, number, n, name); err != nil {
			return err
		}
	}
	_, err := w.Exec("UPDATE title_seasons SET loaded=1 WHERE title_id=? AND number=?", titleID, number)
	return err
}

type metadataSeasonMapping struct {
	providerID int64
	details    string
}

func seasonMapping(s *api.Scope, titleID string, number int64) (metadataSeasonMapping, error) {
	var mapping metadataSeasonMapping
	if _, err := s.TitleRow(titleID); err != nil {
		return mapping, err
	}
	err := s.QueryRow("SELECT provider_id,CASE WHEN typeof(details)='text' THEN details ELSE '' END FROM title_metadata WHERE title_id=? AND kind='series'", titleID).
		Scan(&mapping.providerID, &mapping.details)
	if errors.Is(err, sql.ErrNoRows) {
		return mapping, api.Fail(404, metadataSeasonMissing)
	}
	if err != nil {
		return mapping, err
	}
	attached, err := reviewedMetadata(s, titleID)
	if err != nil {
		return mapping, err
	}
	if attached {
		return mapping, api.Fail(409, metadataAttachedSeason)
	}
	season, err := catalogueHas(s, "SELECT 1 FROM title_seasons WHERE title_id=? AND number=?", titleID, number)
	if err != nil {
		return mapping, err
	}
	if !season {
		return mapping, api.Fail(404, metadataSeasonMissing)
	}
	return mapping, nil
}

func (h MetadataService) loadMetadataSeason(r *api.Request) (api.Response, error) {
	if err := r.RateLimit("metadata-season:"+r.Profile.AccountID, 10); err != nil {
		return api.Response{}, err
	}
	number, _ := strconv.ParseInt(r.Param("season"), 10, 64)
	titleID := r.Param("title")
	if err := h.populateSeason(r.Context(), r.Kernel(), r.Read, r.Write, titleID, number, true); err != nil {
		return api.Response{}, err
	}
	response, err := h.metadataTitleResponse(r, titleID, nil)
	if err == nil {
		payload, err := jsjson.Marshal(response.Body)
		if err == nil {
			return api.Response{Status: http.StatusOK, Payload: payload}, nil
		}
	}
	return api.JSON(nil), nil
}

func (h MetadataService) populateSeason(ctx context.Context, kernel *api.Kernel, read func(func(*api.Scope) error) error, write func(func(*api.Writing) error) error, titleID string, number int64, requireTitleResponse bool) error {
	var mapping metadataSeasonMapping
	err := read(func(s *api.Scope) error {
		var err error
		mapping, err = seasonMapping(s, titleID, number)
		if err != nil || !requireTitleResponse {
			return err
		}
		_, err = h.metadataTitle(s, titleID)
		if errors.Is(err, catalogue.ErrUnprovenDate) {
			return api.Fail(409, "The stored metadata refresh date cannot be read. The season was not changed.")
		}
		if errors.Is(err, api.ErrUnproven) {
			return api.UnprovenData()
		}
		return err
	})
	if err != nil {
		return err
	}
	data, err := h.tmdb.get(ctx, kernel, metadataSeasonPath(mapping.providerID, number))
	if err != nil {
		return err
	}
	return write(func(w *api.Writing) error {
		current, err := seasonMapping(&w.Scope, titleID, number)
		if err != nil {
			return err
		}
		if current.providerID != mapping.providerID {
			return api.Fail(409, metadataConcurrentLink)
		}
		if requireTitleResponse && current.details != mapping.details {
			return api.Fail(409, "Title metadata changed while this request was running. Refresh and try again.")
		}
		return writeMetadataEpisodes(w, titleID, number, data)
	})
}
