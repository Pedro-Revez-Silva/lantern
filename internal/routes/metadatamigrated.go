package routes

import (
	"database/sql"
	"errors"
	"math"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/store"
)

const migrationTable = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migrations'"

func migratedTitlePresentation(s *api.Scope, title presentedTitle) (*titleProviderPresentation, error) {
	exists, err := catalogueHas(s, migrationTable)
	if err != nil || !exists {
		return nil, err
	}
	var raw, serverID string
	err = s.QueryRow("SELECT facts,server_id FROM jellyfin_migration_title_facts WHERE title_id=?", title.id).Scan(&raw, &serverID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	facts, err := jsjson.Parse(raw)
	if err != nil {
		return nil, api.ErrUnproven
	}
	var overview, genres, runtime, backdrop store.Value
	err = s.QueryRow("SELECT overview,genres,duration,backdrop FROM titles WHERE id=?", title.id).
		Scan(&overview, &genres, &runtime, &backdrop)
	if err != nil {
		return nil, err
	}
	decoded := any([]string{})
	if genres.Truthy() {
		if decoded, err = api.ParseColumn(genres.JS()); err != nil {
			return nil, api.ErrUnproven
		}
	}
	out := emptyTitlePresentation("ready", title.identity, "")
	out.Source = jsjson.Some("jellyfin")
	out.Facts = &titlePresentationFacts{
		Overview: overview.JS(), Tagline: metadataField(facts, "tagline"), Genres: decoded,
		Released: metadataText(metadataField(facts, "premiere"), 10), Status: metadataField(facts, "status"),
		OriginalName: metadataField(facts, "originalName"), Languages: []string{},
		Countries: metadataField(facts, "countries"), Studios: metadataField(facts, "studios"), Networks: []string{},
		Certification: metadataFirst(metadataField(facts, "officialRating"), nil),
	}
	if text, ok := backdrop.Text(); ok && text != "" {
		out.Facts.Backdrop = jsjson.Some(text)
	}
	if title.kind == "movie" {
		if value := api.Number(runtime.JS()); value > 0 {
			out.Facts.Runtime = math.Floor(value/60 + .5)
		}
	} else {
		var seasons, episodes int64
		err := s.QueryRow("SELECT COUNT(DISTINCT CASE WHEN season>0 THEN season END),COUNT(*) FROM episodes WHERE title_id=?", title.id).Scan(&seasons, &episodes)
		if err != nil {
			return nil, err
		}
		if seasons > 0 {
			out.Facts.Seasons = seasons
		}
		if episodes > 0 {
			out.Facts.Episodes = episodes
		}
		if title.kind == "series" {
			out.Facts.LastAired = metadataText(metadataField(facts, "endDate"), 10)
		}
	}
	for _, p := range metadataArray(metadataField(facts, "cast"), 20) {
		person := presentationPerson{Name: metadataField(p, "name"), Role: metadataField(p, "role")}
		personID, _ := metadataField(p, "person").(string)
		tag, _ := metadataField(p, "photo").(string)
		if s.ServesJellyfinMigrationAssets() && personID != "" && tag != "" {
			var hash string
			err := s.QueryRow("SELECT sha256 FROM jellyfin_migration_person_art WHERE server_id=? AND person_id=? AND tag=?", serverID, personID, tag).Scan(&hash)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
			if hash != "" {
				id, err := encodeURIComponent(title.id)
				if err != nil {
					return nil, api.ErrUnproven
				}
				person.Image = "/api/jellyfin-migration/person-art/" + id + "/" + personID + "/" + metadataText(hash, 32)
			}
		}
		out.Cast = append(out.Cast, person)
	}
	for _, p := range metadataArray(metadataField(facts, "crew"), 8) {
		out.Crew = append(out.Crew, presentationPerson{Name: metadataField(p, "name"), Role: metadataField(p, "role")})
	}
	return &out, nil
}

func migratedSeasonPresentation(s *api.Scope, titleID string, season int64) (*seasonProviderPresentation, error) {
	exists, err := catalogueHas(s, migrationTable)
	if err != nil || !exists {
		return nil, err
	}
	rows, err := s.Query(`SELECT e.id,e.name,f.facts,a.sha256 FROM episodes e
		LEFT JOIN jellyfin_migration_episode_facts f ON f.episode_id=e.id
		LEFT JOIN jellyfin_migration_episode_art a ON a.episode_id=e.id
		WHERE e.title_id=? AND e.season=? AND (f.episode_id IS NOT NULL OR a.episode_id IS NOT NULL)
		ORDER BY e.number`, titleID, season)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := &seasonProviderPresentation{State: "ready", Source: jsjson.Some("jellyfin"), Episodes: []presentationEpisode{}}
	for rows.Next() {
		var episode presentationEpisode
		var name, raw, hash store.Value
		if err := rows.Scan(&episode.EpisodeID, &name, &raw, &hash); err != nil {
			return nil, err
		}
		facts, err := api.ParseColumn(raw.JS())
		if err != nil {
			return nil, api.ErrUnproven
		}
		episode.Name = metadataFirst(metadataField(facts, "name"), name.JS())
		episode.Overview = metadataField(facts, "overview")
		if episode.Overview == nil {
			episode.Overview = ""
		}
		if ticks := metadataField(facts, "runtimeTicks"); metadataTruthy(ticks) {
			episode.Runtime = math.Floor(api.Number(ticks)/600000000 + .5)
		}
		if sha, ok := hash.Text(); s.ServesJellyfinMigrationAssets() && ok && sha != "" {
			id, err := encodeURIComponent(episode.EpisodeID)
			if err != nil {
				return nil, api.ErrUnproven
			}
			episode.Still = "/api/jellyfin-migration/episode-art/" + id + "/" + metadataText(sha, 32)
		}
		out.Episodes = append(out.Episodes, episode)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(out.Episodes) == 0 {
		return nil, nil
	}
	return out, nil
}
