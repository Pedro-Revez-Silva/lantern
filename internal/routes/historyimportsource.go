package routes

import (
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

const historySnapshotFormat = "lantern.history-snapshot.v1"
const historyMaxItems = 5000
const historyTicksPerSecond = 10_000_000
const historyMaxTicks = 10 * 86400 * historyTicksPerSecond
const historyClockSkew = 300_000
const historyEarliestPlayed = 631152000000

var historyCredentialKey = regexp.MustCompile(`(?i)token$|password|passwd|secret|api_?key|^authorization$|^x-(?:emby|mediabrowser)-|^cookie$`)
var historySourceDate = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,7}))?(Z|[+-]\d{2}:\d{2})$`)
var historyNumberID = regexp.MustCompile(`^\d{1,10}$`)
var historyIMDbID = regexp.MustCompile(`(?i)^tt\d{5,10}$`)

type historySourceSeries struct {
	Name  any            `json:"name"`
	IDs   *jsjson.Object `json:"ids"`
	Order any            `json:"order"`
}

type historySourceItem struct {
	Key           string               `json:"key"`
	Type          string               `json:"type"`
	Name          string               `json:"name"`
	IDs           *jsjson.Object       `json:"ids"`
	Series        *historySourceSeries `json:"series"`
	SeriesMissing bool                 `json:"seriesMissing"`
	Season        *int                 `json:"season"`
	Episode       *int                 `json:"episode"`
	EpisodeEnd    *int                 `json:"episodeEnd"`
	Runtime       *float64             `json:"runtime"`
	Played        bool                 `json:"played"`
	PlayCount     int                  `json:"playCount"`
	Position      float64              `json:"position"`
	Favorite      bool                 `json:"favorite"`
	LastPlayedAt  any                  `json:"lastPlayedAt"`
	Problem       any                  `json:"problem"`
}

type historySnapshot struct {
	Format     string              `json:"format"`
	ExportedAt any                 `json:"exportedAt"`
	Partial    bool                `json:"partial"`
	Total      int                 `json:"total"`
	Ignored    int                 `json:"ignored"`
	Items      []historySourceItem `json:"items"`
}

func confirmHistoryNoCredentials(value any) error {
	stack := []any{value}
	for visited := 0; len(stack) > 0; visited++ {
		if visited >= 2_000_000 {
			return api.Fail(413, "This export is too large to review.")
		}
		index := len(stack) - 1
		value = stack[index]
		stack = stack[:index]
		switch node := value.(type) {
		case []any:
			stack = append(stack, node...)
		case *jsjson.Object:
			for _, key := range node.Keys() {
				if historyCredentialKey.MatchString(key) {
					return api.Fail(400, "This file contains authentication data. Export only library items with their user data.")
				}
				child, _ := node.Get(key)
				switch child.(type) {
				case *jsjson.Object, []any:
					stack = append(stack, child)
				}
			}
		}
	}
	return nil
}

func parseHistorySourceTime(value string) (int, int64, bool) {
	match := historySourceDate.FindStringSubmatch(value)
	if match == nil {
		return 0, 0, false
	}
	n := func(group int) int {
		value, _ := strconv.Atoi(match[group])
		return value
	}
	y := n(1)
	if y < 1000 {
		return y, -8_640_000_000_000_000, true
	}
	month, day, hour, minute, second := time.Month(n(2)), n(3), n(4), n(5), n(6)
	fraction, _ := strconv.Atoi((match[7] + "000")[:3])
	t := time.Date(y, month, day, hour, minute, second, fraction*int(time.Millisecond), time.UTC)
	if t.Year() != y || t.Month() != month || t.Day() != day || t.Hour() != hour || t.Minute() != minute || t.Second() != second {
		return 0, 0, false
	}
	offset := 0
	if z := match[8]; z != "Z" {
		h, _ := strconv.Atoi(z[1:3])
		m, _ := strconv.Atoi(z[4:6])
		if h > 14 || m > 59 {
			return 0, 0, false
		}
		offset = h*60 + m
		if z[0] == '-' {
			offset = -offset
		}
	}
	return y, t.UnixMilli() - int64(offset*60_000), true
}

func historySourceKeys(server, user string) (string, string) {
	return digestText(jsstring.WellFormed("jellyfin\x00" + server)), digestText(jsstring.WellFormed("jellyfin\x00" + server + "\x00" + jsunicode.ToLower(jsstring.Trim(user))))
}

func historyProviderID(raw any) string {
	switch v := raw.(type) {
	case string:
		value := jsstring.Trim(v)
		if historyNumberID.MatchString(value) {
			id, _ := strconv.ParseUint(value, 10, 64)
			if id != 0 {
				return strconv.FormatUint(id, 10)
			}
		}
	case float64:
		if id, ok := metadataInt(v, 1, metadataSafeInt); ok {
			return strconv.FormatInt(id, 10)
		}
	}
	return ""
}

func historyNormalizeIDs(raw any) *jsjson.Object {
	ids := jsjson.NewObject()
	obj, ok := raw.(*jsjson.Object)
	if !ok {
		return ids
	}
	order := []string{}
	found := map[string]string{}
	for _, key := range obj.Keys() {
		v, _ := obj.Get(key)
		key = jsunicode.ToLower(key)
		var value string
		switch key {
		case "tmdb", "tvdb":
			value = historyProviderID(v)
		case "imdb":
			text, isString := v.(string)
			if !isString || !historyIMDbID.MatchString(jsstring.Trim(text)) {
				continue
			}
			value = strings.ToLower(jsstring.Trim(text))
		default:
			continue
		}
		if _, ok := found[key]; !ok {
			order = append(order, key)
		}
		found[key] = value
	}
	for _, key := range order {
		if id := found[key]; id != "" {
			ids.Set(key, id)
		}
	}
	return ids
}

func historySourceText(value any, maxLen int) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	units := jsstring.Units(text)
	for i, unit := range units {
		if unit <= 0x1f {
			units[i] = ' '
		}
	}
	return metadataText(jsstring.Trim(jsstring.FromUnits(units)), maxLen)
}

func historyNormalizedItem(raw *jsjson.Object, key string, ceiling int64) *historySourceItem {
	problem := ""
	setProblem := func(message string) {
		if problem == "" {
			problem = message
		}
	}
	boolean := func(key, label string) bool {
		value := arrValue(raw, key)
		if value == nil {
			return false
		}
		flag, ok := value.(bool)
		if !ok {
			setProblem(label + " must be true or false.")
		}
		return flag
	}
	integer := func(key string, max int64, message string) *int {
		value := arrValue(raw, key)
		if value == nil {
			return nil
		}
		number, ok := metadataInt(value, 0, max)
		if !ok {
			setProblem(message)
			return nil
		}
		n := int(number)
		return &n
	}
	item := historySourceItem{
		Key: digestText(jsstring.WellFormed(key + "\x00" + arrText(raw, "key"))), Type: arrText(raw, "type"),
		Name: historySourceText(arrValue(raw, "name"), 200), IDs: historyNormalizeIDs(arrValue(raw, "ids")),
		SeriesMissing: arrFlag(raw, "seriesMissing"),
	}
	item.Played = boolean("played", "Played")
	item.Favorite = boolean("favorite", "Favourite")
	if ticks := integer("positionTicks", historyMaxTicks, "The resume position is invalid."); ticks != nil {
		item.Position = float64(*ticks) / historyTicksPerSecond
	}
	if ticks := integer("runtimeTicks", historyMaxTicks, "The runtime is invalid."); ticks != nil && *ticks != 0 {
		runtime := float64(*ticks) / historyTicksPerSecond
		item.Runtime = &runtime
	}
	if plays := integer("playCount", 1_000_000, "The play count is invalid."); plays != nil {
		item.PlayCount = *plays
	}
	item.Season = integer("season", 10_000, "Season or episode numbers are invalid.")
	item.Episode = integer("episode", 10_000, "Season or episode numbers are invalid.")
	item.EpisodeEnd = integer("episodeEnd", 10_000, "Season or episode numbers are invalid.")
	if item.Runtime != nil && item.Position > *item.Runtime+1 {
		setProblem("The resume position is beyond the runtime.")
	}
	if last := arrValue(raw, "lastPlayed"); last != nil {
		text, _ := last.(string)
		y, at, valid := parseHistorySourceTime(text)
		switch {
		case !valid:
			setProblem("The last-played time is not a valid ISO-8601 time with a zone.")
		case y == 1:
		case at < historyEarliestPlayed:
			setProblem("The last-played time is earlier than 1990.")
		case at > ceiling+historyClockSkew:
			setProblem("The last-played time is later than the export.")
		default:
			item.LastPlayedAt = scanISO(at)
		}
	}
	if item.Type == "series" {
		if !item.Favorite {
			return nil
		}
	} else if !item.Played && item.Position <= 0 && !item.Favorite && problem == "" {
		return nil
	}
	if series := arrValue(raw, "series"); series != nil {
		item.Series = &historySourceSeries{
			Name:  downloadNullable(historySourceText(arrValue(series, "name"), 200)),
			IDs:   historyNormalizeIDs(arrValue(series, "ids")),
			Order: downloadNullable(historySourceText(arrValue(series, "order"), 30)),
		}
	}
	item.Problem = downloadNullable(problem)
	return &item
}

type historyNormalization struct {
	key      string
	at       int64
	seen     map[string]string
	retained map[string]int
	snapshot historySnapshot
}

func newHistoryNormalization(format, sourceKey string, at int64, total int) historyNormalization {
	return historyNormalization{key: sourceKey, at: at, seen: map[string]string{}, retained: map[string]int{},
		snapshot: historySnapshot{Format: format, Total: total, Items: []historySourceItem{}}}
}

func (n *historyNormalization) add(raw *jsjson.Object) {
	key := arrText(raw, "key")
	fingerprint := seerrJSON(raw)
	if prior, found := n.seen[key]; found {
		if index, kept := n.retained[key]; kept && prior != fingerprint {
			n.snapshot.Items[index].Problem = "This source item appears more than once with different values."
		}
		return
	}
	n.seen[key] = fingerprint
	item := historyNormalizedItem(raw, n.key, n.at)
	if item == nil {
		n.snapshot.Ignored++
		return
	}
	n.retained[key] = len(n.snapshot.Items)
	n.snapshot.Items = append(n.snapshot.Items, *item)
}

func historyStrictCheck(fields ...api.Field) api.Check {
	return func(value any) (any, bool) {
		parsed, err := api.StrictShape(value, fields...)
		return parsed, err == nil
	}
}

func historyOptionalNumberText(value any) (any, bool) {
	if text, ok := value.(string); ok {
		return api.Text(historyTextLength(0, 40))(text)
	}
	return seerrFinite(value)
}

var historyIDsCheck = historyStrictCheck(
	arrOptional("tmdb", historyOptionalNumberText),
	arrOptional("imdb", api.Text(historyTextLength(0, 40))),
	arrOptional("tvdb", historyOptionalNumberText),
)

var historySnapshotItemCheck = historyStrictCheck(
	arrField("key", api.Text(historyTextLength(1, 100))),
	arrField("type", api.OneOf("movie", "series", "episode")),
	arrOptional("name", api.Text(historyTextLength(0, 500))),
	arrOptional("providerIds", historyIDsCheck),
	arrOptional("series", historyStrictCheck(
		arrOptional("name", api.Text(historyTextLength(0, 500))),
		arrField("providerIds", historyIDsCheck),
		arrOptionalNull("displayOrder", api.Text(historyTextLength(0, 40))),
	)),
	arrOptionalNull("season", seerrFinite),
	arrOptionalNull("episode", seerrFinite),
	arrOptionalNull("episodeEnd", seerrFinite),
	arrOptionalNull("runtimeTicks", seerrFinite),
	arrField("userData", historyStrictCheck(
		arrField("played", api.Boolean()),
		arrField("playCount", seerrFinite),
		arrField("positionTicks", seerrFinite),
		arrField("favorite", api.Boolean()),
		arrField("lastPlayedAt", api.Nullable(api.Text(historyTextLength(0, 40)))),
	)),
)
var historyUploadSnapshotCheck = historyStrictCheck(
	arrField("format", api.OneOf(historySnapshotFormat)),
	arrField("source", historyStrictCheck(
		arrField("kind", api.OneOf("jellyfin")),
		arrField("server", api.Text(api.Trim, historyTextLength(1, 100))),
		arrField("user", api.Text(api.Trim, historyTextLength(1, 100))),
		arrField("exportedAt", api.Text(historyTextLength(0, 40))),
	)),
	arrField("items", arrArray(historySnapshotItemCheck, historyMaxItems)),
)

func historyCopyRaw(target *jsjson.Object, source any, fields [][2]string) {
	o, ok := source.(*jsjson.Object)
	if !ok {
		return
	}
	for _, field := range fields {
		if value, exists := o.Get(field[0]); exists {
			target.Set(field[1], value)
		}
	}
}

func historyRawItem(item, user, series any, key, kind string, normalized bool) *jsjson.Object {
	raw := seerrObject("key", key, "type", kind)
	properties := [][2]string{{"Name", "name"}, {"ProviderIds", "ids"}}
	seriesProperties := [][2]string{{"Name", "name"}, {"ProviderIds", "ids"}, {"DisplayOrder", "order"}}
	numbers := [][2]string{{"ParentIndexNumber", "season"}, {"IndexNumber", "episode"}, {"IndexNumberEnd", "episodeEnd"}, {"RunTimeTicks", "runtimeTicks"}}
	state := [][2]string{{"Played", "played"}, {"PlayCount", "playCount"}, {"PlaybackPositionTicks", "positionTicks"}, {"IsFavorite", "favorite"}, {"LastPlayedDate", "lastPlayed"}}
	if normalized {
		properties = [][2]string{{"name", "name"}, {"providerIds", "ids"}}
		seriesProperties = [][2]string{{"name", "name"}, {"providerIds", "ids"}, {"displayOrder", "order"}}
		numbers = [][2]string{{"season", "season"}, {"episode", "episode"}, {"episodeEnd", "episodeEnd"}, {"runtimeTicks", "runtimeTicks"}}
		state = [][2]string{{"played", "played"}, {"playCount", "playCount"}, {"positionTicks", "positionTicks"}, {"favorite", "favorite"}, {"lastPlayedAt", "lastPlayed"}}
	}
	historyCopyRaw(raw, item, properties)
	if series != nil {
		parent := jsjson.NewObject()
		historyCopyRaw(parent, series, seriesProperties)
		raw.Set("series", parent)
	} else {
		raw.Set("series", nil)
	}
	raw.Set("seriesMissing", !normalized && kind == "episode" && series == nil)
	historyCopyRaw(raw, item, numbers)
	historyCopyRaw(raw, user, state)
	return raw
}

func parseHistoryUpload(value any, user string, now int64) (historySnapshot, string, error) {
	if _, ok := value.(*jsjson.Object); !ok {
		return historySnapshot{}, "", api.Fail(400, "Upload a Jellyfin items export or a Lantern history snapshot.")
	}
	if err := confirmHistoryNoCredentials(value); err != nil {
		return historySnapshot{}, "", err
	}
	if arrText(value, "format") == historySnapshotFormat {
		return parseHistoryLanternSnapshot(value, user, now)
	}
	return parseHistoryJellyfinPage(value, user, now)
}

func parseHistoryLanternSnapshot(raw any, user string, now int64) (historySnapshot, string, error) {
	if len(arrList(raw, "items")) > historyMaxItems {
		return historySnapshot{}, "", api.Fail(413, fmt.Sprintf("Split the snapshot into parts of at most %d items.", historyMaxItems))
	}
	value, valid := historyUploadSnapshotCheck(raw)
	if !valid {
		return historySnapshot{}, "", api.Fail(400, "The snapshot does not follow the lantern.history-snapshot.v1 format.")
	}
	source := arrValue(value, "source")
	if jsunicode.ToLower(arrText(source, "user")) != jsunicode.ToLower(jsstring.Trim(user)) {
		return historySnapshot{}, "", api.Fail(400, "The source user does not match the snapshot.")
	}
	_, exported, ok := parseHistorySourceTime(arrText(source, "exportedAt"))
	if !ok || exported < historyEarliestPlayed || exported > now+historyClockSkew {
		return historySnapshot{}, "", api.Fail(400, "The snapshot export time is invalid.")
	}
	server := arrText(source, "server")
	_, key := historySourceKeys(server, user)
	items := arrList(value, "items")
	normal := newHistoryNormalization("lantern", key, exported, len(items))
	normal.snapshot.ExportedAt = scanISO(exported)
	for _, item := range items {
		normal.add(historyRawItem(item, arrValue(item, "userData"), arrValue(item, "series"), arrText(item, "key"), arrText(item, "type"), true))
	}
	return normal.snapshot, server, nil
}

func parseHistoryJellyfinPage(raw any, user string, now int64) (historySnapshot, string, error) {
	list, ok := arrValue(raw, "Items").([]any)
	if !ok {
		return historySnapshot{}, "", api.Fail(400, "Upload a Jellyfin items export or a Lantern history snapshot.")
	}
	if len(list) > historyMaxItems {
		return historySnapshot{}, "", api.Fail(413, fmt.Sprintf("Export at most %d items per upload (use StartIndex/Limit).", historyMaxItems))
	}
	server := ""
	series := map[string]any{}
	for _, item := range list {
		if _, ok := item.(*jsjson.Object); !ok {
			return historySnapshot{}, "", api.Fail(400, "The Jellyfin export contains an item that is not an object.")
		}
		key, ok := arrValue(item, "Id").(string)
		kind, valid := arrValue(item, "Type").(string)
		if !ok || key == "" || len(jsstring.Units(key)) > 100 || !valid {
			return historySnapshot{}, "", api.Fail(400, "Every Jellyfin item needs its Id and Type.")
		}
		if id := metadataText(arrValue(item, "ServerId"), 100); id != "" {
			if server != "" && id != server {
				return historySnapshot{}, "", api.Fail(400, "The export mixes items from several Jellyfin servers.")
			}
			server = id
		}
		if kind == "Series" {
			series[key] = item
		}
	}
	if server == "" {
		server = "unspecified"
	}
	_, key := historySourceKeys(server, user)
	n := newHistoryNormalization("jellyfin", key, now, len(list))
	for _, item := range list {
		kind := ""
		var parent any
		switch arrText(item, "Type") {
		case "Movie":
			kind = "movie"
		case "Series":
			kind = "series"
		case "Episode":
			kind = "episode"
			parent = series[arrText(item, "SeriesId")]
		}
		data := arrValue(item, "UserData")
		switch data.(type) {
		case *jsjson.Object, []any:
		default:
			data = nil
		}
		if kind == "" || data == nil {
			n.snapshot.Ignored++
			continue
		}
		n.add(historyRawItem(item, data, parent, arrText(item, "Id"), kind, false))
	}
	total, _ := metadataInt(arrValue(raw, "TotalRecordCount"), -metadataSafeInt, metadataSafeInt)
	n.snapshot.Partial = total > int64(len(list))
	return n.snapshot, server, nil
}

func loadHistorySnapshot(raw string) (historySnapshot, error) {
	value, err := jsjson.Parse(raw)
	if err != nil {
		return historySnapshot{}, err
	}
	result := historySnapshot{Format: arrText(value, "format"), ExportedAt: arrValue(value, "exportedAt"), Partial: arrFlag(value, "partial"),
		Total: int(arrNumber(value, "total")), Ignored: int(arrNumber(value, "ignored")), Items: []historySourceItem{}}
	for _, item := range arrList(value, "items") {
		ids, _ := arrValue(item, "ids").(*jsjson.Object)
		s := historySourceItem{Key: arrText(item, "key"), Type: arrText(item, "type"), Name: arrText(item, "name"), IDs: ids,
			SeriesMissing: arrFlag(item, "seriesMissing"), Played: arrFlag(item, "played"), PlayCount: int(arrNumber(item, "playCount")),
			Position: arrNumber(item, "position"), Favorite: arrFlag(item, "favorite"),
			LastPlayedAt: arrValue(item, "lastPlayedAt"), Problem: arrValue(item, "problem")}
		if parent := arrValue(item, "series"); parent != nil {
			ids, _ := arrValue(parent, "ids").(*jsjson.Object)
			s.Series = &historySourceSeries{arrValue(parent, "name"), ids, arrValue(parent, "order")}
		}
		s.Season = historyStoredOrdinal(item, "season")
		s.Episode = historyStoredOrdinal(item, "episode")
		s.EpisodeEnd = historyStoredOrdinal(item, "episodeEnd")
		if runtime, ok := arrValue(item, "runtime").(float64); ok {
			s.Runtime = &runtime
		}
		if len(s.Key) != 64 || !bindingDigest.MatchString(s.Key) || math.IsNaN(s.Position) {
			return historySnapshot{}, api.ErrUnproven
		}
		result.Items = append(result.Items, s)
	}
	return result, nil
}

func historyStoredOrdinal(item any, key string) *int {
	if number, ok := arrValue(item, key).(float64); ok {
		n := int(number)
		return &n
	}
	return nil
}
