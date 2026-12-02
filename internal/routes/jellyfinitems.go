package routes

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/store"
)

type jellyfinRow = map[string]any

func rowText(row media.Row, key string) string {
	v, _ := row[key].Text()
	return v
}

func (c *jellyfinCall) titleItems(s *api.Scope, rows []media.Row, parent string) ([]any, error) {
	items := make([]any, 0, len(rows))
	if len(rows) == 0 {
		return items, nil
	}
	if err := c.aliases.loadTitleIDs(s, rows); err != nil {
		return nil, err
	}
	var titles, series, movies []string
	for _, row := range rows {
		id := rowText(row, "id")
		titles = append(titles, id)
		if rowText(row, "kind") == "series" {
			series = append(series, id)
		} else {
			movies = append(movies, id)
		}
	}
	states, err := c.progress(s, movies)
	if err != nil {
		return nil, err
	}
	favorites, err := jellyfinFavorites(s, titles)
	if err != nil {
		return nil, err
	}
	counts, err := jellyfinSeriesCounts(s, series)
	if err != nil {
		return nil, err
	}
	art, err := jellyfinTitleArtwork(s, rows, titles)
	if err != nil {
		return nil, err
	}
	ratings, err := jellyfinRatings(s, titles)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		native := rowText(row, "id")
		kind := rowText(row, "kind")
		id, err := c.aliases.id(s, kind, native)
		if err != nil {
			return nil, err
		}
		created, err := jellyfinStoredISO(row["created_at"].JS())
		if err != nil {
			return nil, err
		}
		genres, err := api.ParseColumn(jellyfinFalsyDefault(row["genres"].JS(), "[]"))
		if err != nil {
			return nil, err
		}
		item := jellyfinRow{
			"Name": row["name"].JS(), "SortName": jsunicode.ToLower(api.JSString(row["name"].JS())),
			"ServerId": c.config.id, "Id": id, "DateCreated": created, "CanDelete": false, "CanDownload": false,
			"Genres": genres, "ProviderIds": jellyfinProviderIDs(row), "PlayAccess": "Full",
			"LocationType": "FileSystem", "EnableMediaSourceDisplay": true,
		}
		if year := row["year"]; year.Truthy() {
			item["ProductionYear"] = year.JS()
			item["PremiereDate"] = api.JSString(year.JS()) + "-01-01T00:00:00.0000000Z"
		}
		if overview := row["overview"]; overview.Truthy() {
			item["Overview"] = overview.JS()
		}
		var certification any
		if details := jellyfinObject(rowText(row, "tmdb_details")); details != nil {
			certification, _ = details.Get("certification")
		}
		if text, ok := certification.(string); ok && text != "" {
			item["OfficialRating"] = jellyfinClip(text, 20)
		} else if rating := row["age_rating"]; !rating.IsNull() {
			item["OfficialRating"] = api.JSString(rating.JS())
		}
		for key, value := range ratings[native] {
			item[key] = value
		}
		if parent != "" {
			item["ParentId"] = parent
		}
		imageTags := map[string]string{}
		backdrops := []string{}
		for _, slot := range []string{"poster", "backdrop"} {
			if sha := art[native][slot]; sha != "" {
				tag, err := c.imageTag(s, id, slot, sha)
				if err != nil {
					return nil, err
				}
				if slot == "poster" {
					imageTags["Primary"] = tag
				} else {
					backdrops = append(backdrops, tag)
				}
			}
		}
		item["ImageTags"], item["BackdropImageTags"] = imageTags, backdrops
		if kind == "series" {
			count := counts[native]
			item["Type"], item["IsFolder"] = "Series", true
			item["ChildCount"], item["RecursiveItemCount"] = count.seasons, count.episodes
			user, err := jellyfinUserData(id, nil, favorites[native])
			if err != nil {
				return nil, err
			}
			user["UnplayedItemCount"] = count.episodes - count.played
			user["Played"] = count.episodes > 0 && count.played == count.episodes
			item["UserData"] = user
		} else {
			item["Type"], item["IsFolder"] = "Movie", false
			item["MediaType"], item["VideoType"] = "Video", "VideoFile"
			if duration := api.Number(row["duration"].JS()); duration > 0 {
				item["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
			}
			user, err := jellyfinUserData(id, states[native], favorites[native])
			if err != nil {
				return nil, err
			}
			item["UserData"] = user
		}
		items = append(items, item)
	}
	return items, nil
}

func jellyfinFalsyDefault(value, fallback any) any {
	if truthy(value) {
		return value
	}
	return fallback
}

var jellyfinOffsetSuffix = regexp.MustCompile(`[+-][0-9]{2}:?[0-9]{2}$`)

func jellyfinStoredISO(value any) (any, error) {
	if value == nil || value == "" {
		return nil, nil
	}
	text := api.JSString(value)
	if !strings.ContainsAny(text, "zZ") && !jellyfinOffsetSuffix.MatchString(text) {
		text = strings.Replace(text, " ", "T", 1) + "Z"
	}
	if !jsdate.Known(text) && !strings.Contains(text, "T") {
		iso := strings.Replace(text, " ", "T", 1)
		if _, valid := jsdate.Parse(iso); valid {
			text = iso
		}
	}
	if !jsdate.Known(text) {
		return nil, api.ErrUnproven
	}
	instant, valid := jsdate.Parse(text)
	if !valid {
		return nil, nil
	}
	return jsdate.ISOString(instant)
}

func jellyfinProviderIDs(row media.Row) map[string]string {
	obj := jellyfinObject(rowText(row, "external_ids"))
	result := map[string]string{}
	for _, kind := range []struct{ lower, key string }{{"tmdb", "Tmdb"}, {"imdb", "Imdb"}, {"tvdb", "Tvdb"}} {
		value, _ := obj.Get(kind.lower)
		switch value.(type) {
		case string, float64:
			result[kind.key] = api.JSString(value)
		}
	}
	if provider := row["tmdb_id"]; !provider.IsNull() {
		result["Tmdb"] = api.JSString(provider.JS())
	}
	return result
}

func jellyfinUserData(id string, state media.Row, favorite bool) (jellyfinRow, error) {
	completed := state["completed"].Truthy()
	data := jellyfinRow{
		"PlaybackPositionTicks": 0, "PlayCount": flag(completed), "IsFavorite": favorite,
		"Played": completed, "Key": id, "ItemId": id,
	}
	if state == nil {
		return data, nil
	}
	position, duration := api.Number(state["position"].JS()), api.Number(state["duration"].JS())
	if !completed {
		data["PlaybackPositionTicks"] = math.Floor(position*jellyfinTicks + 0.5)
		if duration > 0 {
			data["PlayedPercentage"] = min(100, (position/duration)*100)
		}
	}
	played, err := jellyfinStoredISO(state["updated_at"].JS())
	data["LastPlayedDate"] = played
	return data, err
}

func (c *jellyfinCall) progress(s *api.Scope, ids []string) (map[string]media.Row, error) {
	out := map[string]media.Row{}
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, `SELECT item_id,title_id,position,duration,completed,updated_at FROM progress
		WHERE profile_id=? AND item_id IN (SELECT value FROM json_each(?))`, s.Profile.ID, string(encoded))
	if err != nil {
		return nil, err
	}
	active := []string{}
	for _, row := range rows {
		if !row["completed"].Truthy() && api.Number(row["position"].JS()) > 0 {
			active = append(active, rowText(row, "item_id"))
		}
		out[rowText(row, "item_id")] = row
	}
	ordinary, err := jellyfinOrdinaryProgress(s, active)
	if err != nil {
		return nil, err
	}
	if ordinary {
		return out, nil
	}
	if c.vod == nil || c.vod.runner == nil {
		return nil, api.ErrUnproven
	}
	if err := jellyfinVersionsReady(s); err != nil {
		return nil, err
	}
	for _, itemID := range active {
		row := out[itemID]
		title := rowText(row, "title_id")
		item := versionItem{title: title, item: itemID}
		if title != itemID {
			item.episode = itemID
		}
		if err := versionMediaItem(s, item.title, item.episode); err != nil {
			var problem *api.Error
			if errors.As(err, &problem) {
				continue
			}
			return nil, err
		}
		listed, err := c.vod.versionList(s, item)
		if err != nil {
			return nil, err
		}
		for _, entry := range jellyfinTrackEntries(jellyfinObjectValue(listed, "versions")) {
			if jellyfinObjectValue(entry, "selected") != true {
				continue
			}
			resume := jellyfinObjectValue(entry, "resume")
			position := jellyfinObjectValue(resume, "position")
			if jellyfinObjectValue(resume, "completed") == true {
				position = 0.0
			}
			var value store.Value
			if err := value.Scan(position); err != nil {
				return nil, err
			}
			row["position"] = value
			if duration := jellyfinObjectValue(resume, "duration"); api.Number(duration) > 0 {
				if err := value.Scan(duration); err != nil {
					return nil, err
				}
				row["duration"] = value
			}
			break
		}
	}
	return out, nil
}

func jellyfinFavorites(s *api.Scope, ids []string) (map[string]bool, error) {
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, `WITH ids AS (SELECT value FROM json_each(?))
		SELECT title_id FROM favorites WHERE profile_id=? AND title_id IN ids
		UNION SELECT title_id FROM recommendation_feedback WHERE profile_id=? AND signal='like' AND title_id IN ids`,
		string(encoded), s.Profile.ID, s.Profile.ID)
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, row := range rows {
		out[rowText(row, "title_id")] = true
	}
	return out, nil
}

type jellyfinSeriesCount struct {
	episodes, seasons, played int64
}

func jellyfinSeriesCounts(s *api.Scope, ids []string) (map[string]jellyfinSeriesCount, error) {
	out := map[string]jellyfinSeriesCount{}
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	scope, scopeArgs, err := jellyfinFileScope(s)
	if err != nil {
		return nil, err
	}
	sources := "'library','download'"
	if s.DemoFlag() == 1 {
		sources += ",'demo'"
	}
	rows, err := s.Query(`SELECT e.title_id,COUNT(*),COUNT(DISTINCT e.season),
		SUM(CASE WHEN EXISTS (SELECT 1 FROM progress p WHERE p.profile_id=? AND p.item_id=e.id AND p.completed=1) THEN 1 ELSE 0 END)
		FROM episodes e WHERE e.title_id IN (SELECT value FROM json_each(?))
		AND EXISTS (SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1 AND f.source IN (`+sources+`) AND `+scope+`) GROUP BY e.title_id`,
		append([]any{s.Profile.ID, string(encoded)}, scopeArgs...)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var count jellyfinSeriesCount
		if err := rows.Scan(&id, &count.episodes, &count.seasons, &count.played); err != nil {
			return nil, err
		}
		out[id] = count
	}
	return out, rows.Err()
}

func jellyfinRatings(s *api.Scope, ids []string) (map[string]jellyfinRow, error) {
	exists, err := jellyfinTableExists(s, "jellyfin_migrations")
	if err != nil || !exists {
		return nil, err
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, "SELECT title_id,facts FROM jellyfin_migration_title_facts WHERE title_id IN (SELECT value FROM json_each(?))", string(encoded))
	if err != nil {
		return nil, err
	}
	out := map[string]jellyfinRow{}
	for _, row := range rows {
		parsed, err := api.ParseColumn(row["facts"].JS())
		if err != nil || parsed == nil {
			return nil, api.Fail(500, api.MessageInternal)
		}
		value, ok := parsed.(*jsjson.Object)
		if !ok {
			continue
		}
		fields := jellyfinRow{}
		for _, key := range []string{"CommunityRating", "CriticRating"} {
			if rating, _ := value.Get(strings.ToLower(key[:1]) + key[1:]); rating != nil {
				fields[key] = rating
			}
		}
		out[rowText(row, "title_id")] = fields
	}
	return out, nil
}

func jellyfinTitleArtwork(s *api.Scope, titles []media.Row, ids []string) (map[string]map[string]string, error) {
	exists, err := jellyfinTableExists(s, "title_artwork")
	if err != nil || !exists {
		return nil, err
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return nil, err
	}
	rows, err := scanAll(s, "SELECT title_id,slot,sha256 FROM title_artwork WHERE title_id IN (SELECT value FROM json_each(?))", string(encoded))
	if err != nil {
		return nil, err
	}
	byID := map[string]media.Row{}
	for _, title := range titles {
		byID[rowText(title, "id")] = title
	}
	art := map[string]map[string]string{}
	for _, row := range rows {
		id, slot, sha := rowText(row, "title_id"), rowText(row, "slot"), rowText(row, "sha256")
		encodedID, err := encodeURIComponent(id)
		if err != nil {
			return nil, err
		}
		if rowText(byID[id], slot) != "/api/artwork/"+encodedID+"/"+slot+"/"+jellyfinClip(sha, 32) {
			continue
		}
		if art[id] == nil {
			art[id] = map[string]string{}
		}
		art[id][slot] = sha
	}
	return art, nil
}

func (c *jellyfinCall) imageTag(s *api.Scope, item, slot, sha string) (string, error) {
	if c.signingKey == "" {
		if err := s.QueryRow("SELECT value FROM settings WHERE key='jellyfin-compat:signing-key'").Scan(&c.signingKey); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return "", api.ErrUnproven
			}
			return "", err
		}
	}
	mac := hmac.New(sha256.New, []byte(c.signingKey))
	_, _ = mac.Write([]byte(c.deviceKey + "\x00" + item + "\x00" + slot + "\x00" + sha))
	return c.deviceKey + hex.EncodeToString(mac.Sum(nil))[:24], nil
}

func (h jellyfinRoutes) itemDetail(c *jellyfinCall, s *api.Scope, value string) (any, error) {
	ref, err := c.aliases.resolve(s, value, "movie", "series", "season", "episode", "library", "view", "playlist", "collection")
	if err != nil {
		return nil, err
	}
	if ref.kind == "" {
		if other, err := c.aliases.resolve(s, value, "media-source", "media-version"); err != nil {
			return nil, err
		} else if other.kind != "" {
			if c.vod != nil && c.vod.runner != nil {
				return h.jellyfinVersionDetail(c, s, value)
			}
			if other.kind == "media-source" {
				return h.alternateMediaItem(c, s, other.native, jellyfinID(value))
			}
			return nil, api.ErrUnproven
		}
		return nil, api.Fail(404, "Item not found.")
	}
	if ref.kind == "view" || ref.kind == "playlist" || ref.kind == "collection" {
		o, err := h.organisation(c, s)
		if err != nil {
			return nil, err
		}
		return o.detail(ref)
	}
	item, err := h.itemFor(c, s, ref)
	if err != nil {
		return nil, err
	}
	c.visibleTarget = true
	fields := c.query.lowerList("fields")
	if (ref.kind == "movie" || ref.kind == "episode") && (len(fields) == 0 || slices.Contains(fields, "mediasources")) {
		if err := c.addMediaSources(s, item.(jellyfinRow), ref); err != nil {
			return nil, err
		}
	}
	if ref.kind == "movie" || ref.kind == "series" {
		if err := c.addCredits(s, item.(jellyfinRow), ref.native); err != nil {
			return nil, err
		}
	}
	return item, nil
}

func (h jellyfinRoutes) item(c *jellyfinCall, s *api.Scope, id string, kinds []string) (any, error) {
	ref, err := c.requireRef(s, id, kinds...)
	if err != nil {
		return nil, err
	}
	return h.itemFor(c, s, ref)
}

func (h jellyfinRoutes) itemFor(c *jellyfinCall, s *api.Scope, ref jellyfinRef) (any, error) {
	switch ref.kind {
	case "movie", "series":
		row, err := jellyfinTitleRow(s, ref.native, ref.kind)
		if err != nil {
			return nil, err
		}
		items, err := c.titleItems(s, []media.Row{row}, "")
		if err != nil {
			return nil, err
		}
		return items[0], nil
	case "library":
		items, err := h.views(c, s, false)
		if err != nil {
			return nil, err
		}
		id, err := c.aliases.id(s, "library", ref.native)
		if err != nil {
			return nil, err
		}
		for _, item := range items {
			if item.(map[string]any)["Id"] == id {
				return item, nil
			}
		}
	case "season":
		title, season, err := jellyfinParseSeason(ref.native)
		if err != nil {
			return nil, err
		}
		row, model, err := h.series(c, s, title)
		if err != nil {
			return nil, err
		}
		if slices.Contains(jellyfinSeasonNumbers(model), season) {
			return c.seasonItem(s, row, model, season)
		}
	case "episode":
		titleID, err := jellyfinEpisodeTitle(s, ref.native)
		if err != nil {
			return nil, err
		}
		row, model, err := h.series(c, s, titleID)
		if err != nil {
			return nil, err
		}
		for _, episode := range model.Episodes {
			if episode.ID == ref.native {
				states, err := c.progress(s, []string{ref.native})
				if err != nil {
					return nil, err
				}
				return c.episodeItem(s, row, model, episode, states[ref.native])
			}
		}
	}
	return nil, api.Fail(404, "Item not found.")
}

func jellyfinTitleRow(s *api.Scope, id, kind string) (media.Row, error) {
	if _, err := s.TitleRow(id); err != nil {
		return nil, err
	}
	rows, err := scanAll(s, jellyfinTitleSelect+" WHERE t.id=?", id)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 || rowText(rows[0], "kind") != kind {
		return nil, api.Fail(404, "Item not found.")
	}
	return rows[0], nil
}

func jellyfinEpisodeTitle(s *api.Scope, episode string) (string, error) {
	var title string
	err := s.QueryRow("SELECT title_id FROM episodes WHERE id=?", episode).Scan(&title)
	if errors.Is(err, sql.ErrNoRows) {
		return "", api.Fail(404, "Item not found.")
	}
	if err != nil {
		return "", err
	}
	fileScope, args, err := jellyfinFileScope(s)
	if err != nil {
		return "", err
	}
	if fileScope != "1" {
		var visible bool
		err := s.QueryRow(`SELECT NOT EXISTS (SELECT 1 FROM files WHERE episode_id=?) OR EXISTS
			(SELECT 1 FROM files f WHERE f.episode_id=? AND `+fileScope+")", append([]any{episode, episode}, args...)...).Scan(&visible)
		if err != nil {
			return "", err
		}
		if !visible {
			return "", api.Fail(404, "Item not found.")
		}
	}
	return title, nil
}

func jellyfinParseSeason(native string) (string, int, error) {
	if match := jellyfinSeason.FindStringSubmatch(native); match != nil {
		season, _ := strconv.Atoi(match[2])
		return match[1], season, nil
	}
	return "", 0, api.Fail(404, "Item not found.")
}

func (h jellyfinRoutes) series(c *jellyfinCall, s *api.Scope, id string) (media.Row, *catalogue.Title, error) {
	row, err := jellyfinTitleRow(s, id, "series")
	if err != nil {
		return nil, nil, err
	}
	model, err := catalogue.NewModel(s, h.options.Media)
	if err != nil {
		return nil, nil, err
	}
	title, err := model.Title(row)
	return row, title, err
}

func jellyfinSeasonNumbers(title *catalogue.Title) []int {
	var values []int
	for _, ep := range title.Episodes {
		n := int(api.Number(ep.Season))
		if ep.Playable != nil && !slices.Contains(values, n) {
			values = append(values, n)
		}
	}
	slices.Sort(values)
	return values
}

func (c *jellyfinCall) seasonItem(s *api.Scope, series media.Row, title *catalogue.Title, number int) (jellyfinRow, error) {
	seriesID, err := c.aliases.id(s, "series", rowText(series, "id"))
	if err != nil {
		return nil, err
	}
	id, err := c.aliases.id(s, "season", rowText(series, "id")+":"+strconv.Itoa(number))
	if err != nil {
		return nil, err
	}
	var count, played int
	for _, episode := range title.Episodes {
		if int(api.Number(episode.Season)) == number && episode.Playable != nil {
			count++
			if episode.Completed {
				played++
			}
		}
	}
	name := any("Season " + strconv.Itoa(number))
	if number == 0 {
		name = "Specials"
	}
	for _, season := range title.Seasons {
		if int(api.Number(season.Number)) == number && season.Name != nil {
			name = season.Name
			break
		}
	}
	user, err := jellyfinUserData(id, nil, false)
	if err != nil {
		return nil, err
	}
	user["UnplayedItemCount"], user["Played"] = count-played, count > 0 && played == count
	return jellyfinRow{
		"Name": name, "ServerId": c.config.id, "Id": id, "Type": "Season", "IsFolder": true,
		"IndexNumber": number, "SeriesId": seriesID, "SeriesName": series["name"].JS(), "ParentId": seriesID,
		"LocationType": "FileSystem", "ChildCount": count, "ImageTags": jellyfinRow{}, "BackdropImageTags": []any{},
		"UserData": user,
	}, nil
}

func (c *jellyfinCall) episodeItem(s *api.Scope, series media.Row, title *catalogue.Title, episode catalogue.Episode, state media.Row) (jellyfinRow, error) {
	native := api.JSString(episode.ID)
	id, err := c.aliases.id(s, "episode", native)
	if err != nil {
		return nil, err
	}
	seriesID, err := c.aliases.id(s, "series", rowText(series, "id"))
	if err != nil {
		return nil, err
	}
	seasonNumber := api.JSString(episode.Season)
	seasonID, err := c.aliases.id(s, "season", rowText(series, "id")+":"+seasonNumber)
	if err != nil {
		return nil, err
	}
	seasonName := any("Season " + seasonNumber)
	for _, season := range title.Seasons {
		if season.Number == episode.Season && season.Name != nil {
			seasonName = season.Name
			break
		}
	}
	location := "Virtual"
	if episode.Playable != nil {
		location = "FileSystem"
	}
	created, err := jellyfinStoredISO(series["created_at"].JS())
	if err != nil {
		return nil, err
	}
	user, err := jellyfinUserData(id, state, false)
	if err != nil {
		return nil, err
	}
	image := jellyfinRow{}
	item := jellyfinRow{
		"Name": episode.Name, "ServerId": c.config.id, "Id": id, "Type": "Episode",
		"IsFolder": false, "MediaType": "Video", "VideoType": "VideoFile",
		"IndexNumber": episode.Number, "ParentIndexNumber": episode.Season, "SeriesId": seriesID,
		"SeriesName": series["name"].JS(), "SeasonId": seasonID, "SeasonName": seasonName,
		"ParentId": seasonID, "DateCreated": created, "LocationType": location, "PlayAccess": "Full",
		"CanDelete": false, "CanDownload": false, "HasSubtitles": len(episode.Subtitles) > 0,
		"ProviderIds": jellyfinRow{}, "ImageTags": image, "BackdropImageTags": []any{}, "UserData": user,
	}
	if duration := api.Number(episode.Duration); duration > 0 {
		item["RunTimeTicks"] = math.Floor(duration*jellyfinTicks + 0.5)
	}
	fact, err := c.episodeFact(s, rowText(series, "id"), api.Number(episode.Season), native)
	if err != nil {
		return nil, err
	}
	if truthy(fact.name) {
		item["Name"] = fact.name
	}
	if truthy(fact.overview) {
		item["Overview"] = fact.overview
	}
	if fact.sha != "" {
		tag, err := c.imageTag(s, id, "still", fact.sha)
		if err != nil {
			return nil, err
		}
		image["Primary"] = tag
	}
	return item, nil
}

func (h jellyfinRoutes) seriesItems(c *jellyfinCall, s *api.Scope, ref jellyfinRef, includes []string) (jellyfinResponse, error) {
	seriesID := ref.native
	var season *float64
	if ref.kind == "season" {
		id, number, err := jellyfinParseSeason(ref.native)
		if err != nil {
			return jellyfinResponse{}, err
		}
		seriesID = id
		value := float64(number)
		season = &value
	}
	row, title, err := h.series(c, s, seriesID)
	if err != nil {
		return jellyfinResponse{}, err
	}
	var items []any
	q := c.query
	if season != nil || q.bool("recursive") || slices.Contains(includes, "episode") {
		items, err = c.episodeList(s, row, title, season, "", "")
	} else {
		items, err = c.seasonList(s, row, title)
	}
	if err != nil {
		return jellyfinResponse{}, err
	}
	page, err := q.page()
	return jellyfinJSON(page.page(items)), err
}

func (h jellyfinRoutes) seriesList(c *jellyfinCall, s *api.Scope, series, kind string) (jellyfinResponse, error) {
	ref, err := c.requireRef(s, series, "series")
	if err != nil {
		return jellyfinResponse{}, err
	}
	row, title, err := h.series(c, s, ref.native)
	if err != nil {
		return jellyfinResponse{}, err
	}
	if kind == "seasons" {
		items, err := c.seasonList(s, row, title)
		return jellyfinJSON(jellyfinPage(items, int64(len(items)), 0)), err
	}
	q := c.query
	var season *float64
	if id := q.text("seasonId"); id != "" {
		seasonRef, err := c.requireRef(s, id, "season")
		if err != nil {
			return jellyfinResponse{}, err
		}
		titleID, number, err := jellyfinParseSeason(seasonRef.native)
		if err != nil {
			return jellyfinResponse{}, err
		}
		if titleID != ref.native {
			return jellyfinResponse{}, api.Fail(400, "This season belongs to another series.")
		}
		value := float64(number)
		season = &value
	} else if q.text("season") != "" {
		number, err := q.number("season", 0)
		if err != nil {
			return jellyfinResponse{}, err
		}
		season = &number
	}
	items, err := c.episodeList(s, row, title, season, jellyfinID(q.text("startItemId")), jellyfinID(q.text("adjacentTo")))
	if err != nil {
		return jellyfinResponse{}, err
	}
	page, err := q.page()
	return jellyfinJSON(page.page(items)), err
}

func (c *jellyfinCall) seasonList(s *api.Scope, row media.Row, title *catalogue.Title) ([]any, error) {
	items := []any{}
	for _, season := range jellyfinSeasonNumbers(title) {
		item, err := c.seasonItem(s, row, title, season)
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	return items, nil
}

func (c *jellyfinCall) episodeList(s *api.Scope, row media.Row, title *catalogue.Title, season *float64, start, adjacent string) ([]any, error) {
	ids := []string{}
	for _, episode := range title.Episodes {
		if episode.Playable != nil && (season == nil || api.Number(episode.Season) == *season) {
			ids = append(ids, api.JSString(episode.ID))
		}
	}
	states, err := c.progress(s, ids)
	if err != nil {
		return nil, err
	}
	items := []any{}
	nativeIDs := map[string]string{}
	for _, episode := range title.Episodes {
		if episode.Playable == nil || season != nil && api.Number(episode.Season) != *season {
			continue
		}
		item, err := c.episodeItem(s, row, title, episode, states[api.JSString(episode.ID)])
		if err != nil {
			return nil, err
		}
		items = append(items, item)
		nativeIDs[api.JSString(item["Id"])] = api.JSString(episode.ID)
	}
	find := func(id string) int {
		return slices.IndexFunc(items, func(item any) bool { return item.(jellyfinRow)["Id"] == id })
	}
	if start != "" {
		if at := find(start); at >= 0 {
			items = items[at:]
		} else {
			return []any{}, nil
		}
	}
	if adjacent != "" {
		if at := find(adjacent); at >= 0 {
			items = items[max(0, at-1):min(len(items), at+2)]
		} else {
			return []any{}, nil
		}
	}
	if slices.Contains(c.query.lowerList("fields"), "mediasources") {
		for _, item := range items {
			dto := item.(jellyfinRow)
			ref := jellyfinRef{"episode", nativeIDs[api.JSString(dto["Id"])]}
			if err := c.addMediaSources(s, dto, ref); err != nil {
				return nil, err
			}
		}
	}
	return items, nil
}
