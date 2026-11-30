package routes

import (
	"cmp"
	"errors"
	"math"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

type tvManagementDTO struct {
	Tuners          tvTunerStats       `json:"tuners"`
	SourceRevision  string             `json:"sourceRevision"`
	Configured      bool               `json:"configured"`
	GuideConfigured bool               `json:"guideConfigured"`
	GuideCurrent    bool               `json:"guideCurrent"`
	Total           int                `json:"total"`
	Channels        []tvManagedChannel `json:"channels"`
	Guides          []tvManagedGuide   `json:"guides"`
	GuideTotal      int                `json:"guideTotal"`
	RatingTotal     int                `json:"ratingTotal"`
	Ratings         []tvManagedRating  `json:"ratings"`
	Events          []tvGuideEvent     `json:"events"`
	Selection       tvManagedSelection `json:"programmeSelection"`
}

type tvManagedChannel struct {
	ID                  string                `json:"id"`
	Name                any                   `json:"name"`
	ProviderGuideID     any                   `json:"providerGuideId"`
	Mode                any                   `json:"mode"`
	GuideID             any                   `json:"guideId"`
	GuideName           any                   `json:"guideName"`
	Programmes          int                   `json:"programmes"`
	AgeRating           any                   `json:"ageRating"`
	ClassificationStale bool                  `json:"classificationStale"`
	GuideReviewRequired jsjson.Optional[bool] `json:"guideReviewRequired"`
	ProgrammeSource     tvManagedSource       `json:"programmeSource"`
}

type tvManagedGuide struct {
	ID         any `json:"id"`
	Name       any `json:"name"`
	Programmes any `json:"programmes"`
}

type tvManagedRating struct {
	System     string `json:"system"`
	Value      string `json:"value"`
	Programmes int    `json:"programmes"`
	Custom     bool   `json:"custom"`
	Age        any    `json:"age"`
}

type tvGuideEvent struct {
	ID     any `json:"id"`
	Kind   any `json:"kind"`
	Detail any `json:"detail"`
	At     any `json:"at"`
}

type tvManagedSelection struct {
	State           string  `json:"state"`
	Error           *string `json:"error"`
	Selections      int     `json:"selections"`
	UnknownChannels int     `json:"unknownChannels"`
	StaleChannels   int     `json:"staleChannels"`
}

type tvManagedSource struct {
	Revision  *string `json:"revision"`
	Programme *int    `json:"programme"`
	State     string  `json:"state"`
}

func (g *tvRefresh) manage(r *api.Request) (api.Response, error) {
	if err := g.refreshForManager(r); err != nil {
		return api.Response{}, err
	}
	if err := g.ensureGuideRevision(r); err != nil {
		return api.Response{}, refreshProfileError(err, true)
	}
	var dto tvManagementDTO
	for range 3 {
		tuners := g.tunerStatus()
		err := r.Read(func(s *api.Scope) error {
			if err := requireTVAdministrator(s); err != nil {
				return err
			}
			var err error
			dto, err = g.management(s, r.SearchEntries(), tuners)
			return err
		})
		switch {
		case errors.Is(err, errTVSourceSalt):
			if err := r.Write(ensureTVSourceSalt); err != nil {
				return api.Response{}, refreshProfileError(err, true)
			}
		case errors.Is(err, errTVCatalogChanged):
			continue
		case err != nil:
			return api.Response{}, refreshProfileError(err, true)
		default:
			return api.JSON(dto), nil
		}
	}
	return api.Response{}, api.Busy()
}

func (g *tvRefresh) management(s *api.Scope, filters map[string]string, tuners tvTunerStats) (tvManagementDTO, error) {
	if err := tuners.resolveChannelNames(s); err != nil {
		return tvManagementDTO{}, err
	}
	dto := tvManagementDTO{
		Tuners: tuners, Configured: g.keys.tv.Playlist != "", GuideConfigured: g.keys.tv.Guide != "",
		Channels: []tvManagedChannel{}, Guides: []tvManagedGuide{}, Ratings: []tvManagedRating{}, Events: []tvGuideEvent{},
	}
	revision, err := g.currentGuideRevision(s)
	if err != nil {
		return dto, err
	}
	dto.SourceRevision = revision.Revision
	dto.GuideCurrent, err = g.guideIsCurrent(s)
	if err != nil {
		return dto, err
	}
	catalog := g.currentCatalog()
	generation, err := firstRow(s, "SELECT value FROM settings WHERE key='tv_native_refresh_generation'")
	if err != nil {
		return dto, err
	}
	if catalog.generation != nil && !jsEqual(generation["value"], *catalog.generation) {
		return dto, errTVCatalogChanged
	}
	salt, err := currentTVSourceSalt(s)
	if err != nil {
		return dto, err
	}
	rows, err := scanRows(s, "SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,name,rowid")
	if err != nil {
		return dto, err
	}
	dto.Selection = g.managementSelection(rows, catalog, salt)
	limit := api.Number(filters["limit"])
	if limit == 0 || math.IsNaN(limit) {
		limit = 60
	}
	limit = min(500, max(1, limit))
	for _, row := range rows {
		if !tvManagementMatches(row["name"].JS(), row["guide_id"].JS(), filters["q"]) {
			continue
		}
		dto.Total++
		if len(dto.Channels) >= int(limit) {
			continue
		}
		id, ok := row["id"].Text()
		if !ok {
			return dto, api.ErrUnproven
		}
		binding := g.selection.binding(id)
		state, err := g.keys.tvGuideState(s, row, binding)
		if err != nil {
			return dto, err
		}
		channel := tvManagedChannel{
			ID: id, Name: row["name"].JS(), ProviderGuideID: row["guide_id"].JS(), Mode: state.mode,
			GuideID: state.id, GuideName: state.name,
		}
		if state.review {
			channel.GuideReviewRequired = jsjson.Some(true)
		}
		if state.status == "matched" {
			if err := s.QueryRow("SELECT COUNT(*) FROM tv_guide_programmes WHERE guide_id=?", state.id).Scan(&channel.Programmes); err != nil {
				return dto, err
			}
		}
		key := g.keys.playlistKey
		if binding != "" {
			key = digestText(key + binding)
		}
		channel.AgeRating, err = tvClassificationAge(row, key)
		if err != nil {
			return dto, err
		}
		channel.ClassificationStale = !jsEqual(row["source_key"], key)
		if _, loaded := catalog.channels[id]; loaded && salt == nil {
			return dto, errTVSourceSalt
		}
		channel.ProgrammeSource = g.managementSource(id, catalog, salt)
		dto.Channels = append(dto.Channels, channel)
	}
	if dto.Selection.StaleChannels > 0 && salt == nil && len(catalog.channels) != 0 {
		return dto, errTVSourceSalt
	}
	if dto.GuideCurrent {
		if err := g.managementListings(s, filters, &dto); err != nil {
			return dto, err
		}
	}
	events, err := scanRows(s, "SELECT * FROM tv_guide_events ORDER BY at DESC,rowid DESC LIMIT 30")
	if err != nil {
		return dto, err
	}
	for _, row := range events {
		text, ok := row["detail"].Text()
		if !ok {
			return dto, api.ErrUnproven
		}
		detail, err := jsjson.Parse(text)
		if err != nil {
			return dto, api.ErrUnproven
		}
		dto.Events = append(dto.Events, tvGuideEvent{row["id"].JS(), row["kind"].JS(), detail, row["at"].JS()})
	}
	return dto, nil
}

func tvManagementMatches(first, second any, query string) bool {
	return query == "" || strings.Contains(jsunicode.ToLower(api.JSString(first)+" "+api.JSString(second)), jsunicode.ToLower(query))
}

func (g *tvRefresh) managementSource(id string, catalog tvCatalog, salt []byte) tvManagedSource {
	dto := tvManagedSource{State: "unselected"}
	if channel, loaded := catalog.channels[id]; loaded && salt != nil {
		dto.Revision = tvProgrammeSourceRevision(id, channel.URL.String(), salt)
	}
	if g.selection.problem != "" {
		dto.State = "invalid"
	} else if entry, found := g.selection.entries[id]; found {
		dto.State, dto.Programme = "stale", &entry.programme
		if dto.Revision != nil && *dto.Revision == entry.revision {
			dto.State = "active"
		}
	}
	return dto
}

func (g *tvRefresh) managementSelection(rows []media.Row, catalog tvCatalog, salt []byte) tvManagedSelection {
	dto := tvManagedSelection{State: "not-configured", Selections: len(g.selection.entries)}
	if g.selection.problem != "" {
		problem := "Problem: " + g.selection.problem + "."
		dto.State, dto.Error = "invalid", &problem
	} else if dto.Selections != 0 {
		dto.State = "configured"
		dto.UnknownChannels = dto.Selections
		for _, row := range rows {
			id, _ := row["id"].Text()
			if _, selected := g.selection.entries[id]; selected {
				dto.UnknownChannels--
				if g.managementSource(id, catalog, salt).State == "stale" {
					dto.StaleChannels++
				}
			}
		}
	}
	return dto
}

func (g *tvRefresh) managementListings(s *api.Scope, filters map[string]string, dto *tvManagementDTO) error {
	guides, err := scanRows(s, `SELECT g.*,(SELECT COUNT(*) FROM tv_guide_programmes p WHERE p.guide_id=g.id) programmes
		FROM tv_guide_channels g ORDER BY name,id`)
	if err != nil {
		return err
	}
	for _, row := range guides {
		if tvManagementMatches(row["id"].JS(), row["name"].JS(), filters["guideq"]) {
			dto.GuideTotal++
			if len(dto.Guides) < 100 {
				dto.Guides = append(dto.Guides, tvManagedGuide{row["id"].JS(), row["name"].JS(), row["programmes"].JS()})
			}
		}
	}
	ratings, err := scanRows(s, `SELECT l.system,l.value,l.programmes,r.age custom_age FROM tv_guide_ratings l
		LEFT JOIN tv_rating_rules r ON r.source_key=? AND r.system=l.system AND r.value=l.value
		UNION ALL SELECT r.system,r.value,0,r.age FROM tv_rating_rules r WHERE r.source_key=?
		AND NOT EXISTS (SELECT 1 FROM tv_guide_ratings l WHERE l.system=r.system AND l.value=r.value)`, g.keys.guideKey, g.keys.guideKey)
	if err != nil {
		return err
	}
	for _, row := range ratings {
		system, systemOK := row["system"].Text()
		value, valueOK := row["value"].Text()
		count, countOK := number(row["programmes"])
		if !systemOK || !valueOK || !countOK {
			return api.ErrUnproven
		}
		if !tvManagementMatches(system, value, filters["ratingq"]) {
			continue
		}
		age := row["custom_age"].JS()
		custom := age != nil
		if !custom {
			age = builtinAge(system, value)
		}
		dto.Ratings = append(dto.Ratings, tvManagedRating{system, value, int(count), custom, age})
	}
	dto.RatingTotal = len(dto.Ratings)
	slices.SortStableFunc(dto.Ratings, func(a, b tvManagedRating) int {
		if a.Age == nil && b.Age != nil {
			return -1
		}
		if a.Age != nil && b.Age == nil {
			return 1
		}
		return cmp.Compare(b.Programmes, a.Programmes)
	})
	dto.Ratings = dto.Ratings[:min(100, len(dto.Ratings))]
	return nil
}
