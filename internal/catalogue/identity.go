package catalogue

import (
	"math"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const explicitProviderIdentity = `(t.id IN (SELECT title_id FROM title_metadata)
  OR (json_valid(t.external_ids) AND json_extract(t.external_ids,'$.tmdb') IS NOT NULL))`

func (m *Model) exactIdentities() ([]string, map[string][]string, error) {
	sources := []string{
		`SELECT m.title_id id, m.kind||':'||m.provider_id key FROM title_metadata m
     JOIN titles t ON t.id=m.title_id AND t.kind=m.kind`,
		`SELECT id, kind||':'||CAST(json_extract(external_ids,'$.tmdb') AS TEXT) key FROM titles
     WHERE json_valid(external_ids) AND json_extract(external_ids,'$.tmdb') IS NOT NULL`,
	}
	recorded, err := m.table("metadata_source_identities")
	if err != nil {
		return nil, nil, err
	}
	if recorded {
		sources = append(sources, `SELECT i.title_id id, i.kind||':'||i.provider_id key FROM metadata_source_identities i
           JOIN titles t ON t.id=i.title_id AND t.kind=i.kind
           WHERE i.provider='tmdb' AND NOT `+explicitProviderIdentity)
	}
	var keys []string
	members := map[string][]string{}
	for _, query := range sources {
		identityRows, err := m.all(query)
		if err != nil {
			return nil, nil, err
		}
		for _, row := range identityRows {
			key, id := api.JSString(js(row, "key")), api.JSString(js(row, "id"))
			if _, ok := members[key]; !ok {
				keys = append(keys, key)
			}
			if !slices.Contains(members[key], id) {
				members[key] = append(members[key], id)
			}
		}
	}
	return keys, members, nil
}

func (m *Model) ExactProviderIdentities() (map[string][]string, error) {
	_, identities, err := m.exactIdentities()
	return identities, err
}

type identityRank struct {
	row       media.Row
	owned     bool
	requested bool
}

func compareIdentityRank(a, b identityRank, names func(string, string) int) int {
	if a.owned != b.owned {
		if a.owned {
			return -1
		}
		return 1
	}
	if a.requested != b.requested {
		if a.requested {
			return -1
		}
		return 1
	}
	if d := api.Number(js(b.row, "year")) - api.Number(js(a.row, "year")); d != 0 && !math.IsNaN(d) {
		if d < 0 {
			return -1
		}
		return 1
	}
	if d := names(api.JSString(js(a.row, "name")), api.JSString(js(b.row, "name"))); d != 0 {
		return d
	}
	return compareUnits(api.JSString(js(a.row, "id")), api.JSString(js(b.row, "id")))
}

type ProviderMatches struct {
	model      *Model
	identities map[string][]string
	unmatched  map[string]int
}

func (m *Model) ProviderMatches() (*ProviderMatches, error) {
	_, identities, err := m.exactIdentities()
	if err != nil {
		return nil, err
	}
	filter := ""
	recorded, err := m.table("metadata_source_identities")
	if err != nil {
		return nil, err
	}
	if recorded {
		filter = " AND t.id NOT IN (SELECT title_id FROM metadata_source_identities)"
	}
	rows, err := m.all(`SELECT t.* FROM titles t WHERE EXISTS (SELECT 1 FROM files f WHERE f.title_id=t.id) AND NOT ` + explicitProviderIdentity + filter)
	if err != nil {
		return nil, err
	}
	unmatched := map[string]int{}
	for _, title := range rows {
		visible, err := m.Visible(title)
		if err != nil {
			return nil, err
		}
		if visible {
			unmatched[text(title, "kind")]++
		}
	}
	return &ProviderMatches{model: m, identities: identities, unmatched: unmatched}, nil
}

func (p *ProviderMatches) Unmatched(kind string) int {
	if kind == "movie" || kind == "series" {
		return p.unmatched[kind]
	}
	return p.unmatched["movie"] + p.unmatched["series"]
}

type ProviderMatch struct {
	TitleID   *string
	Library   *string
	Requested bool
}

func (p *ProviderMatches) Match(kind string, providerID int64) (ProviderMatch, error) {
	var result ProviderMatch
	ids := p.identities[kind+":"+strconv.FormatInt(providerID, 10)]
	var rows []media.Row
	if len(ids) != 0 {
		encoded, err := jsjson.Marshal(ids)
		if err != nil {
			return result, err
		}
		rows, err = p.model.all("SELECT * FROM titles WHERE kind=? AND id IN (SELECT value FROM json_each(?)) ORDER BY id", kind, string(encoded))
		if err != nil {
			return result, err
		}
	}
	var chosen *identityRank
	library := "none"
	for _, row := range rows {
		visible, err := p.model.Visible(row)
		if err != nil {
			return result, err
		}
		if !visible {
			continue
		}
		titleID := text(row, "id")
		requested, err := p.model.exists("SELECT 1 FROM interests WHERE profile_id=? AND title_id=? AND withdrawn=0", p.model.profile.ID, titleID)
		if err != nil {
			return result, err
		}
		state, err := p.model.libraryState(row)
		if err != nil {
			return result, err
		}
		if state == "complete" || library == "none" {
			library = state
		}
		result.Requested = result.Requested || requested
		rank := identityRank{row: row, owned: state != "none", requested: requested}
		if chosen == nil || compareIdentityRank(rank, *chosen, compareUnits) < 0 {
			chosen = &rank
			result.TitleID = &titleID
		}
	}
	if chosen != nil || p.Unmatched(kind) == 0 {
		result.Library = &library
	}
	return result, nil
}

type TitleIdentity struct {
	Provider   string `json:"provider"`
	Kind       string `json:"kind"`
	ProviderID int64  `json:"providerId"`
	Source     string `json:"source"`
}

func (m *Model) ProviderIdentity(titleID, kind string) (*TitleIdentity, error) {
	if kind != "series" {
		kind = "movie"
	}
	meta, err := m.one("SELECT kind,provider_id FROM title_metadata WHERE title_id=?", titleID)
	if err != nil {
		return nil, err
	}
	var linked int64
	hasLinked := meta != nil && text(meta, "kind") == kind
	if hasLinked {
		linked = int64(api.Number(js(meta, "provider_id")))
	}
	row, err := m.one(`SELECT CAST(json_extract(external_ids,'$.tmdb') AS TEXT) tmdb
		FROM titles WHERE id=? AND json_valid(external_ids)`, titleID)
	if err != nil {
		return nil, err
	}
	external := text(row, "tmdb")
	extID, parseErr := strconv.ParseInt(external, 10, 64)
	if parseErr == nil && extID > 0 && len(external) <= 10 && strconv.FormatInt(extID, 10) == external {
		if hasLinked && linked != extID {
			return nil, nil
		}
		linked, hasLinked = extID, true
	}
	if hasLinked {
		return &TitleIdentity{Provider: "tmdb", Kind: kind, ProviderID: linked, Source: "linked"}, nil
	}
	if meta != nil || js(row, "tmdb") != nil {
		return nil, nil
	}
	present, err := m.table("metadata_source_identities")
	if err != nil || !present {
		return nil, err
	}
	reviewed, err := m.all("SELECT DISTINCT provider_id FROM metadata_source_identities WHERE title_id=? AND kind=? AND provider='tmdb'", titleID, kind)
	if err != nil || len(reviewed) != 1 {
		return nil, err
	}
	provider := api.Number(js(reviewed[0], "provider_id"))
	if provider <= 0 || provider > 1<<53-1 || provider != math.Trunc(provider) {
		return nil, nil
	}
	return &TitleIdentity{Provider: "tmdb", Kind: kind, ProviderID: int64(provider), Source: "reviewed"}, nil
}
