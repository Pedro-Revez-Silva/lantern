package routes

import (
	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type seerrDigestRows struct {
	name, query string
	columns     []string
}

var seerrDigestSections = []seerrDigestRows{
	{"excluded-titles", `SELECT title_kind,tmdb_id,revision FROM seerr_migration_read_failures
		WHERE migration_id=? AND state='excluded' ORDER BY title_kind,tmdb_id`, []string{"title_kind", "tmdb_id", "revision"}},
	{"title-identities", `SELECT kind,tmdb_id,tvdb_id,tvdb_state,imdb_id FROM seerr_migration_titles WHERE migration_id=?
		AND state='described' AND (tvdb_id IS NOT NULL OR tvdb_state IS NOT NULL OR imdb_id IS NOT NULL) ORDER BY kind,tmdb_id`,
		[]string{"kind", "tmdb_id", "tvdb_id", "tvdb_state", "imdb_id"}},
	{"request-routes", `SELECT source_request_id,route_digest FROM seerr_migration_requests WHERE migration_id=?
		AND route_digest IS NOT NULL ORDER BY CAST(source_request_id AS INTEGER)`, []string{"source_request_id", "route_digest"}},
}

func seerrMigrationDigest(s *api.Scope, m media.Row, config arrSeerrConfig, people []media.Row, plan []seerrPlannedRequest) (string, error) {
	users, identity, err := seerrMigrationPeopleDigest(s, people, seerrScopeOf(config))
	if err != nil {
		return "", err
	}
	requests := make([]any, 0, len(plan))
	for _, p := range plan {
		requests = append(requests, []any{p.id, downloadNullable(p.fingerprint), p.outcome, downloadNullable(p.profile), downloadNullable(p.title),
			p.newTitle, seerrSeasonList(p.imported), downloadNullable(p.group), downloadNullable(p.reviewer), downloadNullable(p.access),
			downloadNullable(p.jellyfinBasis)})
	}
	data := []any{"seerr-review-1", config.revision, m["instance_id"].JS(), m["id"].JS(), users, []any{"identity", identity}, requests}
	for _, section := range seerrDigestSections {
		rows, err := scanAll(s, section.query, m["id"].JS())
		if err != nil {
			return "", err
		}
		if len(rows) == 0 {
			continue
		}
		items := make([]any, 0, len(rows))
		for _, row := range rows {
			fields := make([]any, 0, len(section.columns))
			for _, column := range section.columns {
				fields = append(fields, row[column].JS())
			}
			items = append(items, fields)
		}
		data = append(data, []any{section.name, items})
	}
	return arrHash(data), nil
}

func seerrMigrationPeopleDigest(s *api.Scope, people []media.Row, scope seerrIdentityScope) ([]any, []any, error) {
	users := make([]any, 0, len(people))
	identity := make([]any, 0, len(people))
	for _, p := range people {
		id := scanText(p, "source_user_id")
		raw, err := jsjson.Parse(scanText(p, "decision"))
		if err != nil {
			return nil, nil, err
		}
		d := seerrDecisionFromValue(raw)
		var details, basis any
		earlier, err := seerrEarlierProfile(s, scope.instance, id)
		if err != nil {
			return nil, nil, err
		}
		ids := []any{id, downloadNullable(earlier)}
		if d.kind == "profile" {
			profile, live, err := s.LiveProfile(d.profile)
			if err != nil {
				return nil, nil, err
			}
			if live {
				details = []any{profile.AccountID, profile.AgeLimit, profile.CanRequest, profile.Name}
			}
			basis, err = seerrJellyfinBasis(s, scope, p, d.profile)
			if err != nil {
				return nil, nil, err
			}
		} else if d.newTarget() {
			basis, err = seerrJellyfinBasis(s, scope, p, "")
			if err != nil {
				return nil, nil, err
			}
		}
		ids = append(ids, basis)
		if d.newTarget() {
			target, err := seerrTargetBasis(s, d)
			if err != nil {
				return nil, nil, err
			}
			ids = append(ids, target)
		}
		identity = append(identity, ids)
		users = append(users, []any{id, p["fingerprint"].JS(), raw, details})
	}
	return users, identity, nil
}
