package routes

import (
	"encoding/json"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (ids *migrationProviderIDs) UnmarshalJSON(data []byte) error {
	var raw struct {
		TMDB *string `json:"tmdb"`
		IMDB *string `json:"imdb"`
		TVDB *string `json:"tvdb"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*ids = migrationProviderIDs{}
	if raw.TMDB != nil {
		ids.TMDB = jsjson.Some(*raw.TMDB)
	}
	if raw.IMDB != nil {
		ids.IMDB = jsjson.Some(*raw.IMDB)
	}
	if raw.TVDB != nil {
		ids.TVDB = jsjson.Some(*raw.TVDB)
	}
	return nil
}

func stagedMigrationItem(raw string) (*migrationSourceItem, error) {
	var out migrationSourceItem
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return nil, err
	}
	return &out, nil
}

type migrationCast struct {
	Name   string  `json:"name"`
	Role   string  `json:"role"`
	Person *string `json:"person"`
	Photo  *string `json:"photo"`
}
type migrationCrew struct {
	Name string `json:"name"`
	Role string `json:"role"`
}
type migrationTitleFacts struct {
	Tagline         string          `json:"tagline"`
	OriginalName    string          `json:"originalName"`
	Premiere        *string         `json:"premiere"`
	EndDate         *string         `json:"endDate"`
	Studios         []string        `json:"studios"`
	Countries       []string        `json:"countries"`
	OfficialRating  string          `json:"officialRating"`
	CommunityRating *float64        `json:"communityRating"`
	CriticRating    *float64        `json:"criticRating"`
	Status          string          `json:"status"`
	Cast            []migrationCast `json:"cast"`
	Crew            []migrationCrew `json:"crew"`
}

func migrationFactsOf(item *migrationSourceItem) migrationTitleFacts {
	f := migrationTitleFacts{item.Tagline, item.OriginalTitle, item.Premiere, item.EndDate, item.Studios, item.Countries,
		item.OfficialRating, item.CommunityRating, item.CriticRating, item.Status, []migrationCast{}, []migrationCrew{}}
	for _, p := range item.People {
		if p.Type == "Actor" || p.Type == "GuestStar" {
			cast := migrationCast{Name: p.Name, Role: p.Role, Person: p.ID}
			if p.ID != nil && len(f.Cast) < 20 {
				cast.Photo = p.Image
			}
			f.Cast = append(f.Cast, cast)
		} else {
			f.Crew = append(f.Crew, migrationCrew{p.Name, p.Type})
		}
	}
	return f
}

func (f migrationTitleFacts) hasFacts() bool {
	return f.Tagline != "" || f.OriginalName != "" || f.Premiere != nil || len(f.Studios) > 0 || f.OfficialRating != "" || f.CommunityRating != nil || len(f.Cast) > 0 || len(f.Crew) > 0
}

type migrationProviderPlan struct {
	provider, value string
}
type migrationRatingPlan struct {
	Label  string  `json:"label"`
	Age    *int64  `json:"age"`
	Reason *string `json:"reason"`
}
type migrationTitlePlan struct {
	details, art                 *jsjson.Object
	kept                         []string
	facts                        *migrationTitleFacts
	providers                    []migrationProviderPlan
	providerConflicts            []string
	tmdb                         string
	classification, unclassified *migrationRatingPlan
}

func migrationFieldOwner(q recordingQueries, title, field string) (media.Row, error) {
	return migrationFirstRow(q, "SELECT * FROM jellyfin_migration_fields WHERE title_id=? AND field=?", title, field)
}

func migrationWritable(q recordingQueries, title, field string, current any, empty bool) (bool, error) {
	owned, err := migrationFieldOwner(q, title, field)
	if err != nil || owned == nil {
		return empty, err
	}
	sum, err := metadataDigest(current)
	return err == nil && scanText(owned, "value_digest") == sum, err
}

func migrationNativeProviderIDs(title media.Row) any {
	raw, _ := jsjson.Parse(scanText(title, "external_ids"))
	return raw
}

func migrationAuthoritative(q recordingQueries, title media.Row) (bool, error) {
	if metadataField(migrationNativeProviderIDs(title), "tmdb") != nil {
		return true, nil
	}
	return sourceRowExists(q, `SELECT 1 WHERE EXISTS(SELECT 1 FROM title_metadata WHERE title_id=?)
		OR EXISTS(SELECT 1 FROM metadata_attachments WHERE title_id=? )`, scanText(title, "id"), scanText(title, "id"))
}

func migrationTMDBState(q recordingQueries, server string, item *migrationSourceItem, title media.Row) (string, error) {
	value, ok := item.ProviderIDs.TMDB.Get()
	if !ok || value == "" {
		return "none", nil
	}
	providerID, _ := strconv.ParseInt(value, 10, 64)
	id, kind := scanText(title, "id"), scanText(title, "kind")
	linked, err := migrationFirstRow(q, "SELECT provider_id FROM title_metadata WHERE title_id=?", id)
	if err != nil {
		return "", err
	}
	if linked != nil {
		if int64(scanInt(linked, "provider_id")) == providerID {
			return "already", nil
		}
		return "conflict", nil
	}
	if explicit := metadataField(migrationNativeProviderIDs(title), "tmdb"); explicit != nil && credentialValueString(explicit) != value {
		return "conflict", nil
	}
	recorded, err := migrationFirstRow(q, `SELECT * FROM metadata_source_identities WHERE source='jellyfin' AND server_id=? AND item_id=? AND provider='tmdb'`, server, item.ID)
	if err != nil {
		return "", err
	}
	if recorded != nil {
		if int64(scanInt(recorded, "provider_id")) == providerID && scanText(recorded, "title_id") == id {
			return "already", nil
		}
		return "conflict", nil
	}
	for _, comparison := range []struct{ operator, outcome string }{{"<>", "conflict"}, {"=", "already"}} {
		check, err := sourceRowExists(q, "SELECT 1 FROM metadata_source_identities WHERE title_id=? AND provider='tmdb' AND provider_id"+comparison.operator+"? LIMIT 1", id, providerID)
		if err != nil {
			return "", err
		}
		if check {
			return comparison.outcome, nil
		}
	}
	found, err := sourceRowExists(q, `SELECT 1 WHERE
		EXISTS(SELECT 1 FROM title_metadata WHERE kind=? AND provider_id=? AND title_id<>?)
		OR EXISTS(SELECT 1 FROM metadata_source_identities WHERE kind=? AND provider='tmdb' AND provider_id=? AND title_id<>?)
		OR EXISTS(SELECT 1 FROM titles WHERE kind=? AND id<>? AND json_valid(external_ids) AND CAST(json_extract(external_ids,'$.tmdb') AS TEXT)=?)`,
		kind, providerID, id, kind, providerID, id, kind, id, value)
	if err != nil {
		return "", err
	}
	if found {
		return "conflict", nil
	}
	return "record", nil
}

func (p *migrationTitlePlan) planRating(q recordingQueries, item *migrationSourceItem, title media.Row, country string, authoritative bool) error {
	label := item.OfficialRating
	source := migrationClassification{Reason: migrationPtr("missing")}
	if label != "" {
		source = migrationSourceClassification(label, country)
	}
	id := scanText(title, "id")
	locked, err := sourceRowExists(q, "SELECT 1 FROM title_overrides WHERE title_id=?", id)
	if err != nil {
		return err
	}
	current := title["age_rating"].JS()
	writable := false
	if !authoritative && !locked {
		empty := current == nil && source.Age != nil
		writable, err = migrationWritable(q, id, "age_rating", current, empty)
		if err != nil {
			return err
		}
	}
	if source.Age == nil {
		if writable && current != nil {
			p.classification = &migrationRatingPlan{label, nil, source.Reason}
		} else if current == nil && label != "" {
			p.unclassified = &migrationRatingPlan{label, nil, source.Reason}
		}
		return nil
	}
	if current == float64(*source.Age) {
		return nil
	}
	if writable {
		p.classification = &migrationRatingPlan{label, source.Age, nil}
	} else {
		p.kept = append(p.kept, "classification")
	}
	return nil
}

func (p *migrationTitlePlan) planDetails(q recordingQueries, item *migrationSourceItem, title media.Row, authoritative bool) error {
	id := scanText(title, "id")
	overview := scanText(title, "overview")
	if item.Overview != "" && item.Overview != overview {
		empty := overview == "" || overview == "Discovered in your media library. Metadata and age classification can be added by the administrator."
		writable, err := migrationWritable(q, id, "overview", overview, empty)
		if err != nil {
			return err
		}
		if !authoritative && writable {
			p.details.Set("overview", item.Overview)
		} else {
			p.kept = append(p.kept, "overview")
		}
	}
	genres, err := migrationStrings(scanText(title, "genres"))
	if err != nil {
		return err
	}
	if len(item.Genres) > 0 && !slices.Equal(item.Genres, genres) {
		writable, err := migrationWritable(q, id, "genres", genres, len(genres) == 0)
		if err != nil {
			return err
		}
		if !authoritative && writable {
			p.details.Set("genres", item.Genres)
		} else {
			p.kept = append(p.kept, "genres")
		}
	}
	name, year := scanText(title, "name"), title["year"].JS()
	if item.Name != "" && (item.Name != name || item.Year != nil && year != float64(*item.Year)) {
		writable, err := migrationWritable(q, id, "name", []any{name, year}, strings.HasPrefix(id, "library-"))
		if err != nil {
			return err
		}
		if item.Year != nil {
			year = *item.Year
		}
		clash, err := sourceRowExists(q, "SELECT 1 FROM titles WHERE kind=? AND id<>? AND name=? AND year=?", scanText(title, "kind"), id, item.Name, year)
		if err != nil {
			return err
		}
		if !authoritative && writable && !clash {
			p.details.Set("name", item.Name)
			p.details.Set("year", year)
		} else {
			p.kept = append(p.kept, "name")
		}
	}
	return nil
}

func (p *migrationTitlePlan) planArt(q recordingQueries, item *migrationSourceItem, title media.Row) error {
	id := scanText(title, "id")
	for _, asset := range []struct {
		slot string
		tag  *string
	}{{"poster", item.Poster}, {"backdrop", item.Backdrop}} {
		if asset.tag == nil {
			continue
		}
		owned, err := migrationFieldOwner(q, id, asset.slot)
		if err != nil {
			return err
		}
		current := scanText(title, asset.slot)
		sum, err := metadataDigest(current)
		if err != nil {
			return err
		}
		if owned != nil && scanText(owned, "value_digest") == sum {
			row, err := migrationFirstRow(q, "SELECT change_id FROM title_artwork WHERE title_id=? AND slot=? AND source='jellyfin-migration'", id, asset.slot)
			if err != nil {
				return err
			}
			split := strings.Split(scanText(row, "change_id"), ":")
			previous := ""
			if len(split) > 1 {
				previous = split[1]
			}
			if scanText(owned, "item_id") != item.ID || current == "" || previous != *asset.tag {
				p.art.Set(asset.slot, *asset.tag)
			}
		} else if current == "" {
			p.art.Set(asset.slot, *asset.tag)
		} else {
			p.kept = append(p.kept, asset.slot)
		}
	}
	return nil
}

func (p *migrationTitlePlan) planProviders(q recordingQueries, server string, item *migrationSourceItem, title media.Row) error {
	id, kind := scanText(title, "id"), scanText(title, "kind")
	native := migrationNativeProviderIDs(title)
	for _, f := range []struct {
		name  string
		value jsjson.Optional[string]
	}{{"tmdb", item.ProviderIDs.TMDB}, {"imdb", item.ProviderIDs.IMDB}, {"tvdb", item.ProviderIDs.TVDB}} {
		value, ok := f.value.Get()
		if !ok || value == "" {
			continue
		}
		explicit := metadataField(native, f.name)
		elsewhere, err := sourceRowExists(q, `SELECT 1 FROM jellyfin_migration_provider_ids p JOIN titles t ON t.id=p.title_id
			WHERE p.provider=? AND p.value=? AND p.title_id<>? AND t.kind=?`, f.name, value, id, kind)
		if err != nil {
			return err
		}
		if explicit != nil && credentialValueString(explicit) != value || elsewhere {
			p.providerConflicts = append(p.providerConflicts, f.name)
			continue
		}
		current, err := migrationFirstRow(q, "SELECT value FROM jellyfin_migration_provider_ids WHERE title_id=? AND provider=?", id, f.name)
		if err != nil {
			return err
		}
		if scanText(current, "value") != value {
			p.providers = append(p.providers, migrationProviderPlan{f.name, value})
		}
	}
	state, err := migrationTMDBState(q, server, item, title)
	if err != nil {
		return err
	}
	p.tmdb = state
	return nil
}

func planMigrationTitle(q recordingQueries, server, country string, item *migrationSourceItem, title media.Row, options jellyfinMigrationOptions, grouped bool) (migrationTitlePlan, error) {
	plan := migrationTitlePlan{details: jsjson.NewObject(), art: jsjson.NewObject(), kept: []string{}, providers: []migrationProviderPlan{}, providerConflicts: []string{}, tmdb: "none"}
	if grouped {
		return plan, nil
	}
	authoritative, err := migrationAuthoritative(q, title)
	if err != nil {
		return plan, err
	}
	if options.Classification {
		if err := plan.planRating(q, item, title, country, authoritative); err != nil {
			return plan, err
		}
	}
	if options.Details {
		if err := plan.planDetails(q, item, title, authoritative); err != nil {
			return plan, err
		}
	}
	if options.Artwork {
		if err := plan.planArt(q, item, title); err != nil {
			return plan, err
		}
	}
	if options.People {
		facts := migrationFactsOf(item)
		if facts.hasFacts() {
			current, err := migrationFirstRow(q, "SELECT facts FROM jellyfin_migration_title_facts WHERE title_id=?", scanText(title, "id"))
			if err != nil {
				return plan, err
			}
			encoded, err := migrationJSON(facts)
			if err != nil {
				return plan, err
			}
			if current == nil || scanText(current, "facts") != encoded {
				plan.facts = &facts
			}
		}
	}
	if options.ProviderIDs {
		if err := plan.planProviders(q, server, item, title); err != nil {
			return plan, err
		}
	}
	return plan, nil
}

func migrationClassCountry(country string) string {
	if country == "" {
		return "PT"
	}
	return strings.ToUpper(country)
}

func migrationCheckCountry(row media.Row, country string) error {
	reviewed := scanText(row, "classification_country")
	if reviewed == country {
		return nil
	}
	before, restore := reviewed, reviewed
	if reviewed == "" {
		before, restore = "no country recorded", "the reviewed country"
	}
	return api.Fail(409, "Lantern’s metadata country is "+country+", but this migration was confirmed with "+before+". Nothing was changed: restore "+restore+", or cancel and start a new migration.")
}
