package routes

import (
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (h *jellyfinMigration) applyTitle(w *api.Writing, run media.Row, work migrationItemPrep, options jellyfinMigrationOptions, grouped bool, images map[string]*metadataImageFile, country string) (bool, *string, error) {
	server, id, titleID, item := scanText(run, "server_id"), scanText(run, "id"), scanText(work.row, "title_id"), work.item
	title, err := migrationFirstRow(w, "SELECT * FROM titles WHERE id=?", titleID)
	if err != nil {
		return false, nil, err
	}
	if title == nil {
		return false, migrationPtr("This Lantern title no longer exists."), nil
	}
	kind := scanText(title, "kind")
	if err := bindMigrationExternalIdentity(w, h.media, "jellyfin", server, kind, item.ID, titleID); err != nil {
		return false, nil, err
	}
	plan, err := planMigrationTitle(w, server, country, item, title, options, grouped)
	if err != nil {
		return false, nil, err
	}
	before, after := jsjson.NewObject(), jsjson.NewObject()
	overview, genres := title["overview"].JS(), title["genres"].JS()
	name, year := title["name"].JS(), title["year"].JS()
	poster, backdrop := title["poster"].JS(), title["backdrop"].JS()
	if updated, exists := plan.details.Get("overview"); exists {
		before.Set("overview", overview)
		after.Set("overview", updated)
		overview = updated
	}
	if updated, exists := plan.details.Get("genres"); exists {
		prior, err := api.ParseColumn(genres)
		if err != nil {
			return false, nil, err
		}
		before.Set("genres", prior)
		after.Set("genres", updated)
		genres, err = migrationJSON(updated)
		if err != nil {
			return false, nil, err
		}
	}
	if updated, exists := plan.details.Get("name"); exists {
		before.Set("name", []any{name, year})
		name = updated
		if next, found := plan.details.Get("year"); found && next != nil {
			year = next
		}
		after.Set("name", []any{name, year})
	}
	change := randomHex(16)
	var incoming int64
	for _, slot := range plan.art.Keys() {
		if image := images[item.ID+":"+slot]; image != nil {
			incoming += int64(len(image.data))
		}
	}
	if incoming > 0 {
		var used int64
		if err := w.QueryRow("SELECT COALESCE(SUM(size),0) FROM artwork_blobs").Scan(&used); err != nil {
			return false, nil, err
		}
		if used+incoming > 2*1024*1048576 {
			return false, nil, api.Fail(507, "Lantern’s imported artwork storage is full. Nothing in this batch was changed.")
		}
	}
	for _, slot := range []string{"poster", "backdrop"} {
		tag := migrationObjectText(plan.art, slot)
		image := images[item.ID+":"+slot]
		if tag == "" || image == nil {
			continue
		}
		before.Set(slot, title[slot].JS())
		url, err := publishImportedArtwork(w, titleID, slot, "jellyfin-migration", server, item.ID, change+":"+tag, w.Now(), *image)
		if err != nil {
			return false, nil, err
		}
		after.Set(slot, url)
		if slot == "poster" {
			poster = url
		} else {
			backdrop = url
		}
	}
	if _, err := w.Exec("UPDATE titles SET name=?,year=?,overview=?,genres=?,poster=?,backdrop=? WHERE id=?", name, year, overview, genres, poster, backdrop, titleID); err != nil {
		return false, nil, err
	}
	if plan.classification != nil {
		before.Set("ageRating", title["age_rating"].JS())
		after.Set("ageRating", plan.classification.Age)
		if _, err := w.Exec("UPDATE titles SET age_rating=? WHERE id=?", plan.classification.Age, titleID); err != nil {
			return false, nil, err
		}
	}
	for _, key := range []string{"overview", "genres", "name", "ageRating", "poster", "backdrop"} {
		value, exists := after.Get(key)
		if !exists {
			continue
		}
		field := key
		if key == "ageRating" {
			field = "age_rating"
		}
		sum, err := metadataDigest(value)
		if err != nil {
			return false, nil, err
		}
		if _, err := w.Exec(`INSERT INTO jellyfin_migration_fields (title_id,field,server_id,item_id,value_digest,migration_id,at)
			VALUES (?,?,?,?,?,?,?) ON CONFLICT(title_id,field) DO UPDATE SET server_id=excluded.server_id,item_id=excluded.item_id,
			value_digest=excluded.value_digest,migration_id=excluded.migration_id,at=excluded.at`, titleID, field, server, item.ID, sum, id, w.Now()); err != nil {
			return false, nil, err
		}
	}
	if plan.facts != nil {
		encoded, err := migrationJSON(plan.facts)
		if err != nil {
			return false, nil, err
		}
		if _, err := w.Exec(`INSERT INTO jellyfin_migration_title_facts (title_id,server_id,item_id,facts,migration_id,at) VALUES (?,?,?,?,?,?)
			ON CONFLICT(title_id) DO UPDATE SET server_id=excluded.server_id,item_id=excluded.item_id,facts=excluded.facts,migration_id=excluded.migration_id,at=excluded.at`,
			titleID, server, item.ID, encoded, id, w.Now()); err != nil {
			return false, nil, err
		}
		after.Set("facts", true)
	}
	for _, provider := range plan.providers {
		if _, err := w.Exec(`INSERT INTO jellyfin_migration_provider_ids (title_id,provider,value,server_id,item_id,migration_id,at) VALUES (?,?,?,?,?,?,?)
			ON CONFLICT(title_id,provider) DO UPDATE SET value=excluded.value,server_id=excluded.server_id,item_id=excluded.item_id,migration_id=excluded.migration_id,at=excluded.at`,
			titleID, provider.provider, provider.value, server, item.ID, id, w.Now()); err != nil {
			return false, nil, err
		}
		after.Set("provider:"+provider.provider, provider.value)
	}
	if plan.tmdb == "record" {
		text, _ := item.ProviderIDs.TMDB.Get()
		tmdb, err := strconv.ParseInt(text, 10, 64)
		if err != nil {
			return false, nil, err
		}
		if _, err := w.Exec(`INSERT INTO metadata_source_identities (source,server_id,item_id,kind,provider,provider_id,title_id,review_id,change_id,actor_id,at)
			VALUES ('jellyfin',?,?,?,'tmdb',?,?,?,?,?,?)`, server, item.ID, kind, tmdb, titleID, id, change, w.Profile.ID, w.Now()); err != nil {
			return false, nil, err
		}
		after.Set("identity", tmdb)
	}
	if after.Len() > 0 {
		keys, err := migrationJSON(after.Keys())
		if err != nil {
			return false, nil, err
		}
		diffBefore, err := migrationJSON(before)
		if err != nil {
			return false, nil, err
		}
		diffAfter, err := migrationJSON(after)
		if err != nil {
			return false, nil, err
		}
		if _, err := w.Exec(`INSERT INTO jellyfin_migration_changes (id,migration_id,title_id,item_id,fields,before,after,actor_id,at)
			VALUES (?,?,?,?,?,?,?,?,?)`, change, id, titleID, item.ID, keys, diffBefore, diffAfter, w.Profile.ID, w.Now()); err != nil {
			return false, nil, err
		}
	}
	var reason *string
	if len(plan.kept) > 0 {
		reason = migrationPtr("Kept Lantern’s " + strings.Join(plan.kept, ", ") + ".")
	}
	return true, reason, nil
}
