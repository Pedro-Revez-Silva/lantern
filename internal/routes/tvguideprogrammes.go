package routes

import (
	"math"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type tvProgrammeDTO struct {
	GuideEpisode jsjson.Optional[*jsjson.Object] `json:"guideEpisode"`
	ID           string                          `json:"id"`
	Title        string                          `json:"title"`
	Description  string                          `json:"description"`
	Start        string                          `json:"start"`
	End          *string                         `json:"end"`
	Category     string                          `json:"category"`
	Ratings      []any                           `json:"ratings"`
	AgeRating    any                             `json:"ageRating"`
	Restricted   bool                            `json:"restricted"`
}

func (m tvGuideModel) restricted(age any) bool {
	limit := m.scope.Profile.AgeLimit
	return limit != nil && (age == nil || api.Number(age) > api.Number(limit))
}

func (m tvGuideModel) classify(p tvProgrammeDTO, age any) tvProgrammeDTO {
	p.AgeRating = age
	if m.restricted(age) {
		p.GuideEpisode = jsjson.Optional[*jsjson.Object]{}
		p.Title, p.Description, p.Category = "Restricted programme", "", ""
		p.Ratings, p.AgeRating, p.Restricted = []any{}, nil, true
	}
	return p
}

func guideEpisodeLabel(row media.Row) (jsjson.Optional[*jsjson.Object], error) {
	var none jsjson.Optional[*jsjson.Object]
	raw := row["episode_evidence"]
	if raw.IsNull() || !raw.Truthy() {
		return none, nil
	}
	text, ok := raw.Text()
	if !ok {
		return none, api.ErrUnproven
	}
	decoded, err := jsjson.Parse(text)
	obj, ok := decoded.(*jsjson.Object)
	if err != nil || !ok {
		return none, api.ErrUnproven
	}
	label := jsjson.NewObject()
	for _, key := range []string{"newness", "premiere", "coordinates", "onScreen"} {
		value, exists := obj.Get(key)
		if !exists {
			return none, api.ErrUnproven
		}
		if key == "coordinates" {
			coordinates, ok := value.(*jsjson.Object)
			if !ok {
				return none, api.ErrUnproven
			}
			for _, field := range coordinates.Keys() {
				switch field {
				case "status", "season", "seasonTotal", "episode", "episodeTotal", "part", "partTotal":
				default:
					return none, api.ErrUnproven
				}
			}
		}
		label.Set(key, value)
	}
	return jsjson.Some(label), nil
}

func (m tvGuideModel) storedProgramme(row media.Row, floor any) (tvProgrammeDTO, error) {
	p := tvProgrammeDTO{}
	columns := []struct {
		key    string
		target *string
	}{
		{"id", &p.ID}, {"title", &p.Title}, {"description", &p.Description},
		{"starts_at", &p.Start}, {"category", &p.Category},
	}
	for _, column := range columns {
		value, ok := row[column.key].Text()
		if !ok {
			return p, api.ErrUnproven
		}
		*column.target = value
	}
	if end := row["ends_at"]; !end.IsNull() {
		text, ok := end.Text()
		if !ok {
			return p, api.ErrUnproven
		}
		p.End = &text
	}
	var err error
	p.GuideEpisode, err = guideEpisodeLabel(row)
	if err != nil {
		return p, err
	}
	p.Ratings, err = tvProgrammeRatings(row)
	if err != nil {
		return p, err
	}
	age, err := m.queries.tvProgrammeAge(m.scope, floor, p.Ratings)
	return m.classify(p, age), err
}

func (m tvGuideModel) demoProgrammes(channel tvChannelDTO, at float64) ([]tvProgrammeDTO, error) {
	title := "Sintel · trailer loop"
	if channel.ID == "demo-family" {
		title = "Big Buck Bunny · trailer loop"
	}
	start := math.Floor(at/1800000) * 1800000
	programmes := make([]tvProgrammeDTO, 0, 8)
	for i := range 8 {
		instant := start + float64(i)*1800000
		from, err := jsdate.ISOString(instant)
		if err != nil {
			return nil, err
		}
		end, err := jsdate.ISOString(instant + 1800000)
		if err != nil {
			return nil, err
		}
		programmes = append(programmes, m.classify(tvProgrammeDTO{
			ID: channel.ID + "-" + jsjson.FormatNumber(instant), Title: title,
			Description: "Demonstration schedule. This channel repeats an official trailer; it is not a live broadcast.",
			Start:       from, End: &end, Category: "Demo", Ratings: []any{},
		}, channel.AgeRating))
	}
	return programmes, nil
}

func (m tvGuideModel) programmes(channel tvChannelDTO, at float64) ([]tvProgrammeDTO, *tvProgrammeDTO, *tvProgrammeDTO, error) {
	programmes := []tvProgrammeDTO{}
	if channel.Sample {
		var err error
		programmes, err = m.demoProgrammes(channel, at)
		if err != nil {
			return nil, nil, nil, err
		}
	} else if channel.GuideStatus == "matched" {
		from, err := jsdate.ISOString(at)
		if err != nil {
			return nil, nil, nil, err
		}
		until, err := jsdate.ISOString(at + 6*3600000)
		if err != nil {
			return nil, nil, nil, err
		}
		rows, err := scanRows(m.scope, `SELECT p.*,r.ratings,e.evidence episode_evidence FROM tv_programmes p
			LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
			LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
			WHERE p.channel_id=? AND (p.ends_at>? OR p.ends_at IS NULL) AND p.starts_at<?
			ORDER BY p.starts_at,p.id LIMIT 100`, channel.ID, from, until)
		if err != nil {
			return nil, nil, nil, err
		}
		for _, row := range rows {
			p, err := m.storedProgramme(row, channel.AgeRating)
			if err != nil {
				return nil, nil, nil, err
			}
			programmes = append(programmes, p)
		}
	}
	var current, next *tvProgrammeDTO
	for i := range programmes {
		p := &programmes[i]
		start, ok := jsdate.Parse(p.Start)
		if !ok {
			return nil, nil, nil, api.ErrUnproven
		}
		end := math.Inf(1)
		if p.End != nil {
			end, ok = jsdate.Parse(*p.End)
			if !ok {
				return nil, nil, nil, api.ErrUnproven
			}
		}
		if start <= at && end > at && (current == nil || p.Restricted && !current.Restricted) {
			current = p
		}
		if start > at && next == nil {
			next = p
		}
	}
	return programmes, current, next, nil
}

func (m tvGuideModel) playback(channel, status string, age any) (bool, any, error) {
	allowed := !m.restricted(age)
	restrictedProfile := m.scope.Profile.AgeLimit != nil
	if restrictedProfile && (status == "unmapped" || status == "unavailable") {
		allowed = false
	}
	if status == "matched" {
		current, err := scanRows(m.scope, `SELECT p.*,r.ratings FROM tv_programmes p
			LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
			WHERE p.channel_id=? AND p.starts_at<=? AND (p.ends_at>? OR p.ends_at IS NULL)`, channel, m.nowText, m.nowText)
		if err != nil {
			return false, nil, err
		}
		if restrictedProfile && len(current) == 0 {
			allowed = false
		}
		for _, row := range current {
			if restrictedProfile && !row["ends_at"].Truthy() {
				allowed = false
			}
			ratings, err := tvProgrammeRatings(row)
			if err != nil {
				return false, nil, err
			}
			classification, err := m.queries.tvProgrammeAge(m.scope, age, ratings)
			if err != nil {
				return false, nil, err
			}
			if m.restricted(classification) {
				allowed = false
				break
			}
		}
	}
	boundary, err := firstRow(m.scope, `SELECT MIN(time) time FROM (
		SELECT starts_at time FROM tv_programmes WHERE channel_id=? AND starts_at>?
		UNION ALL SELECT ends_at time FROM tv_programmes WHERE channel_id=? AND ends_at>?)`,
		channel, m.nowText, channel, m.nowText)
	return allowed, boundary["time"].JS(), err
}
