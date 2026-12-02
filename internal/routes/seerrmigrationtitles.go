package routes

import (
	"fmt"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (h *seerrRoutes) seerrExactIdentities(s *api.Scope) (map[string][]string, error) {
	model, err := catalogue.NewModel(s, h.source.env.Media)
	if err != nil {
		return nil, err
	}
	return model.ExactProviderIdentities()
}

type seerrNewTitle struct {
	Kind        string `json:"kind"`
	TMDB        int    `json:"tmdbId"`
	Fingerprint string `json:"fingerprint"`
}

type seerrTitlePlan struct {
	state    string
	row      media.Row
	provider any
	newTitle *seerrNewTitle
	seasons  []int
	age      any
	detail   string
}

type seerrAlternateKey struct {
	key, label string
}

func seerrTitleAlternateKeys(desc media.Row, provider any) []seerrAlternateKey {
	var keys []seerrAlternateKey
	kind := scanText(desc, "kind")
	imdb := scanText(desc, "imdb_id")
	if imdb == "" {
		imdb = strings.ToLower(metadataText(arrValue(arrValue(provider, "external_ids"), "imdb_id"), 30))
	}
	if imdb != "" {
		keys = append(keys, seerrAlternateKey{kind + ":imdb:" + imdb, "IMDb id " + imdb})
	}
	if kind == "series" && scanText(desc, "tvdb_state") == "validated" && !desc["tvdb_id"].IsNull() {
		tvdb := api.JSString(desc["tvdb_id"].JS())
		keys = append(keys, seerrAlternateKey{"series:tvdb:" + tvdb, "TVDB id " + tvdb})
	}
	return keys
}

func seerrMigrationAlternateIndex(s *api.Scope, m media.Row) (watchAlternates, error) {
	held, err := seerrHeldAlternateKeys(s)
	if err != nil {
		return watchAlternates{}, err
	}
	rows, err := scanAll(s, "SELECT * FROM seerr_migration_titles WHERE migration_id=? AND state='described'", m["id"].JS())
	if err != nil {
		return watchAlternates{}, err
	}
	result := watchAlternates{held: held, staged: map[string]int{}}
	for _, row := range rows {
		provider, err := jsjson.Parse(scanText(row, "provider"))
		if err != nil {
			return watchAlternates{}, err
		}
		for _, key := range seerrTitleAlternateKeys(row, provider) {
			result.staged[key.key]++
		}
	}
	return result, nil
}

func seerrAlternateConflict(index watchAlternates, desc media.Row, provider any) string {
	for _, key := range seerrTitleAlternateKeys(desc, provider) {
		if index.held[key.key] {
			return "Another Lantern title already has " + key.label + "."
		}
		if index.staged[key.key] > 1 {
			return "Another title in this move from Seerr has " + key.label + "."
		}
	}
	return ""
}

func (p *seerrPlanner) titleFor(key seerrWatchItem) (seerrTitlePlan, error) {
	if cached, ok := p.titles[key]; ok {
		return cached, nil
	}
	plan, err := p.planTitle(key)
	if err == nil {
		p.titles[key] = plan
	}
	return plan, err
}

func (p *seerrPlanner) planTitle(key seerrWatchItem) (seerrTitlePlan, error) {
	s, m := p.s, p.m
	excluded, err := present(s.QueryRow(`SELECT 1 FROM seerr_migration_read_failures
		WHERE migration_id=? AND title_kind=? AND tmdb_id=? AND state='excluded'`, m["id"].JS(), key.kind, key.id))
	if err != nil || excluded {
		return seerrTitlePlan{state: "source-error"}, err
	}
	ids := p.identities[watchItemKey(key.kind, key.id)]
	prior, err := firstRow(s, `SELECT t.id FROM seerr_imported_titles i JOIN titles t ON t.id=i.title_id AND t.kind=i.kind
		WHERE i.instance_id=? AND i.kind=? AND i.tmdb_id=?`, m["instance_id"].JS(), key.kind, key.id)
	if err != nil {
		return seerrTitlePlan{}, err
	}
	if prior != nil {
		ids = append(append([]string{}, ids...), scanText(prior, "id"))
	}
	resolved, err := watchResolved(s, ids)
	if err != nil {
		return seerrTitlePlan{}, err
	}
	var title media.Row
	for _, id := range resolved {
		row, err := firstRow(s, "SELECT * FROM titles WHERE id=? AND kind=?", id, key.kind)
		if err != nil {
			return seerrTitlePlan{}, err
		}
		if row == nil {
			continue
		}
		if title != nil {
			return seerrTitlePlan{state: "conflict"}, nil
		}
		title = row
	}
	if title != nil {
		seasons, err := seerrKnownSeasons(s, title["id"].JS())
		return seerrTitlePlan{state: "existing", row: title, seasons: seasons, age: title["age_rating"].JS()}, err
	}
	desc, err := firstRow(s, `SELECT * FROM seerr_migration_titles WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='described'`,
		m["id"].JS(), key.kind, key.id)
	if err != nil || desc == nil {
		return seerrTitlePlan{state: "unavailable"}, err
	}
	return p.planDescribedTitle(key, desc)
}

func seerrKnownSeasons(s *api.Scope, title any) ([]int, error) {
	rows, err := scanAll(s, `SELECT number season FROM title_seasons WHERE title_id=?
		UNION SELECT season FROM episodes WHERE title_id=? ORDER BY 1`, title, title)
	if err != nil {
		return nil, err
	}
	seasons := make([]int, 0, len(rows))
	for _, row := range rows {
		seasons = append(seasons, scanInt(row, "season"))
	}
	return seasons, nil
}

func (p *seerrPlanner) planDescribedTitle(key seerrWatchItem, desc media.Row) (seerrTitlePlan, error) {
	out := seerrTitlePlan{state: "unavailable"}
	provider, err := jsjson.Parse(scanText(desc, "provider"))
	if err != nil || arrFlag(provider, "adult") {
		return out, err
	}
	if watchDescriptorName(key.kind, provider) == "" {
		out.detail = "Seerr gave this title no name."
		return out, nil
	}
	seasons := []int{}
	seen := map[int]bool{}
	if key.kind == "series" {
		for _, season := range metadataSeasons(provider) {
			n := int(season.number)
			if seen[n] {
				out.detail = fmt.Sprintf("Seerr lists season %d more than once for this series.", n)
				return out, nil
			}
			seen[n] = true
			seasons = append(seasons, n)
		}
	}
	if scanText(desc, "tvdb_state") == "disputed" {
		tvdb := desc["tvdb_id"].JS()
		other, err := seerrOtherTVDB(p.s, p.m, key.id, tvdb)
		if err != nil {
			return out, err
		}
		if other == nil {
			other = "another"
		}
		return seerrTitlePlan{state: "identity-conflict", detail: fmt.Sprintf(
			"Seerr’s request names TVDB id %s for this series, but Seerr’s description of it names TVDB id %s.",
			api.JSString(other), api.JSString(tvdb))}, nil
	}
	if p.alternates == nil {
		index, err := seerrMigrationAlternateIndex(p.s, p.m)
		if err != nil {
			return out, err
		}
		p.alternates = &index
	}
	if conflict := seerrAlternateConflict(*p.alternates, desc, provider); conflict != "" {
		return seerrTitlePlan{state: "identity-conflict", detail: conflict}, nil
	}
	_, age, err := metadataCertification(provider, key.kind, p.country)
	if err != nil {
		return out, err
	}
	var classification any
	if age != nil {
		classification = float64(*age)
	}
	return seerrTitlePlan{state: "new", provider: provider, row: desc, newTitle: &seerrNewTitle{key.kind, key.id, scanText(desc, "fingerprint")},
		seasons: seasons, age: classification}, nil
}

func (h *seerrRoutes) createMigratedSeerrTitle(w *api.Writing, m media.Row, p seerrPlannedRequest, now int64) (string, error) {
	s := &w.Scope
	key := seerrWatchItem{p.request.Kind, p.request.TMDB}
	index, err := h.seerrExactIdentities(s)
	if err != nil {
		return "", err
	}
	planner := seerrPlanner{s: s, m: m, country: h.country, identities: index}
	title, err := planner.planTitle(key)
	if err != nil || title.state != "new" || title.newTitle.Fingerprint != p.newTitle.Fingerprint ||
		arrNumber(title.provider, "id") != float64(key.id) {
		return "", err
	}
	desc := title.row
	imdb := scanText(desc, "imdb_id")
	if imdb == "" {
		imdb = strings.ToLower(metadataText(arrValue(arrValue(title.provider, "external_ids"), "imdb_id"), 30))
	}
	var tvdb any
	if scanText(desc, "tvdb_state") == "validated" {
		tvdb = desc["tvdb_id"].JS()
	}
	name := watchDescriptorName(key.kind, title.provider)
	id, err := insertSeerrNativeTitle(w, key.kind, h.country, name, title.provider, imdb, tvdb, metadataSeasons(title.provider), now)
	if err != nil {
		return "", err
	}
	_, err = w.Exec(`INSERT INTO seerr_imported_titles (instance_id,kind,tmdb_id,title_id,migration_id,created_at)
		VALUES (?,?,?,?,?,?)`, m["instance_id"].JS(), key.kind, key.id, id, m["id"].JS(), now)
	return id, err
}
