package routes

import (
	"fmt"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const (
	attachmentSeasons           = 40
	attachmentEpisodeLimit      = 1500
	attachmentEpisodesPerSeason = 300
	attachmentBodyLimit         = 196608
	attachmentPreviewMS         = 10 * 60 * 1000
	attachmentReplayMS          = 24 * 60 * 60 * 1000
)

func metadataDigest(value any) (string, error) {
	data, err := jsjson.Marshal(value)
	if err != nil {
		return "", err
	}
	return api.Digest(string(data)), nil
}

func metadataCoordinate(season, episode int64) string {
	return strconv.FormatInt(season, 10) + ":" + strconv.FormatInt(episode, 10)
}

type attachmentProviderEpisode struct {
	Number  int64   `json:"number"`
	Name    string  `json:"name"`
	AirDate *string `json:"airDate"`
}

type attachmentProviderSeason struct {
	Number   int64                       `json:"number"`
	Name     string                      `json:"name"`
	Episodes []attachmentProviderEpisode `json:"episodes"`
}

type attachmentRating struct {
	Label   *string `json:"label"`
	Country string  `json:"country"`
}

type attachmentProviderFacts struct {
	ProviderID       int64                      `json:"providerId"`
	ProviderDigest   string                     `json:"providerDigest"`
	Name             string                     `json:"name"`
	OriginalName     string                     `json:"originalName"`
	Year             float64                    `json:"year"`
	OriginalLanguage string                     `json:"originalLanguage"`
	Certification    attachmentRating           `json:"certification"`
	Overview         string                     `json:"overview"`
	Genres           []string                   `json:"genres"`
	Seasons          []attachmentProviderSeason `json:"seasons"`
	EpisodeCount     int                        `json:"episodeCount"`
}

type attachmentPayload struct {
	ProviderName string         `json:"providerName"`
	Details      *jsjson.Object `json:"details"`
	Overview     string         `json:"overview"`
	Genres       []string       `json:"genres"`
	Poster       string         `json:"poster"`
	Backdrop     string         `json:"backdrop"`
	IMDb         string         `json:"imdb"`
	Episodes     *jsjson.Object `json:"episodes"`
	IDs          *jsjson.Object `json:"ids"`
}

func (h MetadataService) gatherAttachment(r *api.Request, id int64) (attachmentProviderFacts, attachmentPayload, error) {
	var facts attachmentProviderFacts
	var payload attachmentPayload
	data, err := h.tmdb.get(r.Context(), r.Kernel(), "tv/"+strconv.FormatInt(id, 10), metadataParameter{"append_to_response", "credits,content_ratings,videos,external_ids"})
	if err != nil {
		return facts, payload, err
	}
	if metadataField(data, "id") != float64(id) || metadataField(data, "adult") == true {
		return facts, payload, api.Fail(404, "This series is not available from the metadata provider.")
	}
	name := metadataText(metadataField(data, "name"), 300)
	if name == "" {
		return facts, payload, api.Fail(502, "The provider returned incomplete series metadata.")
	}
	label, _, err := metadataCertification(data, "series", h.tmdb.country)
	if err != nil {
		return facts, payload, err
	}
	details := buildMetadataDetails(data, h.tmdb.country, label, r.Now())
	encoded, err := jsjson.Marshal(details)
	if err != nil {
		return facts, payload, err
	}
	parsed, err := jsjson.Parse(string(encoded))
	if err != nil {
		return facts, payload, err
	}
	stable := jsjson.NewObject()
	for _, key := range parsed.(*jsjson.Object).Keys() {
		if key != "refreshedAt" {
			stable.Set(key, metadataField(parsed, key))
		}
	}
	listed := metadataSeasons(data)
	if len(listed) > attachmentSeasons {
		return facts, payload, api.Fail(422, fmt.Sprintf("This series has more than %d provider seasons, more than one review supports.", attachmentSeasons))
	}
	slices.SortFunc(listed, func(a, b metadataSeason) int { return int(a.number - b.number) })
	for i := 1; i < len(listed); i++ {
		if listed[i].number == listed[i-1].number {
			return facts, payload, api.Fail(502, metadataSeasonMalformed)
		}
	}
	facts = attachmentProviderFacts{
		ProviderID: id, Name: name, OriginalName: details.OriginalName, Year: metadataYear(metadataField(data, "first_air_date")),
		OriginalLanguage: details.OriginalLanguage, Certification: attachmentRating{Label: label, Country: h.tmdb.country},
		Genres: metadataGenres(data), Seasons: []attachmentProviderSeason{},
	}
	payload = attachmentPayload{
		ProviderName: name, Details: stable,
		Overview: metadataText(metadataField(data, "overview"), 4000), Genres: facts.Genres,
		Poster: metadataImage(metadataField(data, "poster_path"), "w342"), Backdrop: metadataImage(metadataField(data, "backdrop_path"), "w1280"),
		IMDb:     metadataText(metadataField(metadataField(data, "external_ids"), "imdb_id"), 30),
		Episodes: jsjson.NewObject(), IDs: jsjson.NewObject(),
	}
	facts.Overview = metadataText(payload.Overview, 600)
	idsComplete := true
	seenIDs := map[int64]bool{}
	for _, summary := range listed {
		if summary.count == 0 {
			continue
		}
		data, err := h.tmdb.get(r.Context(), r.Kernel(), metadataSeasonPath(id, summary.number))
		if err != nil {
			return facts, payload, err
		}
		episodes, ok := metadataField(data, "episodes").([]any)
		if !ok || metadataField(data, "season_number") != float64(summary.number) {
			return facts, payload, api.Fail(502, metadataSeasonMalformed)
		}
		if len(episodes) > attachmentEpisodesPerSeason {
			return facts, payload, api.Fail(422, fmt.Sprintf("A provider season has more than %d episodes.", attachmentEpisodesPerSeason))
		}
		var seasonEpisodes []attachmentProviderEpisode
		for _, row := range episodes {
			number, ok := metadataInt(metadataField(row, "episode_number"), 1, metadataSafeInt)
			if !ok {
				continue
			}
			k := metadataCoordinate(summary.number, number)
			if _, repeated := payload.Episodes.Get(k); repeated {
				return facts, payload, api.Fail(502, "The provider listed one episode twice.")
			}
			name := metadataText(metadataField(row, "name"), 300)
			if name == "" {
				name = "Episode " + strconv.FormatInt(number, 10)
			}
			payload.Episodes.Set(k, name)
			if id, ok := metadataInt(metadataField(row, "id"), 1, 2147483647); ok {
				idsComplete = idsComplete && !seenIDs[id]
				seenIDs[id] = true
				payload.IDs.Set(k, id)
			} else {
				idsComplete = false
			}
			var airDate *string
			if day := presentationDay(metadataField(row, "air_date")); day != "" {
				airDate = &day
			}
			seasonEpisodes = append(seasonEpisodes, attachmentProviderEpisode{Number: number, Name: name, AirDate: airDate})
		}
		slices.SortFunc(seasonEpisodes, func(a, b attachmentProviderEpisode) int { return int(a.Number - b.Number) })
		facts.EpisodeCount += len(seasonEpisodes)
		if facts.EpisodeCount > attachmentEpisodeLimit {
			return facts, payload, api.Fail(422, fmt.Sprintf("This series has more than %d provider episodes.", attachmentEpisodeLimit))
		}
		if len(seasonEpisodes) > 0 {
			facts.Seasons = append(facts.Seasons, attachmentProviderSeason{Number: summary.number, Name: summary.name, Episodes: seasonEpisodes})
		}
	}
	if facts.EpisodeCount == 0 {
		return facts, payload, api.Fail(422, "The provider lists no episodes for this series.")
	}
	if !idsComplete {
		payload.IDs = nil
	}
	facts.ProviderDigest, err = metadataDigest([]any{"tmdb-series-v1", id, facts.Year, payload, facts.Seasons})
	return facts, payload, err
}
