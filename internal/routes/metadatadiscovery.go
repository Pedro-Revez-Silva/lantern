package routes

import (
	"math"
	"net/http"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

type MetadataService struct {
	tmdb         *tmdbClient
	presentation *presentationGate
	sources      *metadataSources
	media        media.Options
}

type discoveryItem struct {
	ProviderID int64                   `json:"providerId"`
	Kind       string                  `json:"kind"`
	Name       string                  `json:"name"`
	Year       float64                 `json:"year"`
	Overview   string                  `json:"overview"`
	Poster     string                  `json:"poster"`
	Backdrop   jsjson.Optional[string] `json:"backdrop"`
	TitleID    *string                 `json:"titleId"`
	Library    *string                 `json:"library"`
	Requested  bool                    `json:"requested"`
}

type discoveryResult struct {
	Configured      bool                 `json:"configured"`
	Page            int                  `json:"page"`
	Pages           float64              `json:"pages"`
	Results         []discoveryItem      `json:"results"`
	Restricted      bool                 `json:"restricted"`
	UnlinkedLibrary jsjson.Optional[int] `json:"unlinkedLibrary"`
}

func (h MetadataService) providerDiscovery(r *api.Request) (api.Response, error) {
	rawPage, _ := r.SearchParam("page")
	page := int(min(50, max(1, math.Floor(metadataNumber(rawPage, 1)))))
	out := discoveryResult{Page: page, Results: []discoveryItem{}, Restricted: r.Profile.AgeLimit != nil}
	if h.tmdb.token == "" {
		return api.JSON(out), nil
	}
	query, _ := r.SearchParam("q")
	query = metadataText(jsstring.Trim(query), 160)
	kind, _ := r.SearchParam("kind")
	scope, _ := r.SearchParam("scope")
	source := "multi"
	if kind == "movie" || kind == "series" {
		source = metadataMedia(kind)
	}
	params := []metadataParameter{{"page", strconv.Itoa(page)}, {"include_adult", "false"}}
	path := "trending/" + source + "/week"
	if source == "multi" {
		path = "trending/all/week"
	}
	if query != "" {
		path = "search/" + source
		params = append(params, metadataParameter{"query", query})
	}
	data, err := h.tmdb.get(r.Context(), r.Kernel(), path, params...)
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		model, err := catalogue.NewModel(s, h.media)
		if err != nil {
			return err
		}
		matches, err := model.ProviderMatches()
		if err != nil {
			return err
		}
		unmatched := matches.Unmatched(kind)
		out.UnlinkedLibrary = jsjson.Some(unmatched)
		out.Restricted = s.Profile.AgeLimit != nil
		for _, row := range metadataArray(metadataField(data, "results"), 40) {
			mediaType := metadataField(row, "media_type")
			if !metadataTruthy(mediaType) && source != "multi" {
				mediaType = source
			}
			item, err := matchDiscovery(matches, out.Restricted, row, mediaType, false)
			if err != nil {
				return err
			}
			if item != nil && (scope != "missing" || item.Library == nil || *item.Library == "none") {
				out.Results = append(out.Results, *item)
			}
		}
		return nil
	})
	out.Configured, out.Pages = true, min(50, max(1, metadataNumber(metadataField(data, "total_pages"), 1)))
	return api.Response{Status: http.StatusOK, Body: out}, err
}

func matchDiscovery(matches *catalogue.ProviderMatches, restricted bool, row, mediaType any, backdrop bool) (*discoveryItem, error) {
	providerID, valid := metadataInt(metadataField(row, "id"), 1, metadataSafeInt)
	if !valid || (mediaType != "movie" && mediaType != "tv") || metadataField(row, "adult") == true {
		return nil, nil
	}
	kind := "series"
	if mediaType == "movie" {
		kind = "movie"
	}
	match, err := matches.Match(kind, providerID)
	if err != nil || restricted && match.TitleID == nil {
		return nil, err
	}
	name := metadataText(metadataFirst(metadataField(row, "title"), metadataField(row, "name")), 300)
	if name == "" {
		return nil, nil
	}
	item := &discoveryItem{
		ProviderID: providerID, Kind: kind, Name: name,
		Year:     metadataYear(metadataFirst(metadataField(row, "release_date"), metadataField(row, "first_air_date"))),
		Overview: metadataText(metadataField(row, "overview"), 4000),
		Poster:   metadataImage(metadataField(row, "poster_path"), "w342"),
		TitleID:  match.TitleID, Library: match.Library, Requested: match.Requested,
	}
	if backdrop {
		if image := metadataImage(metadataField(row, "backdrop_path"), "w780"); image != "" {
			item.Backdrop = jsjson.Some(image)
		}
	}
	return item, nil
}
