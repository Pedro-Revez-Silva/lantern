package routes

import (
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/vod"
)

const noSourceNumber = "An explicit source season/episode marker is required; dates and absolute numbering need review."

type sourceNumber struct {
	kind, reason   string
	season, number int
	seasons        []int
	coordinate     *sourceCoordinate
}

var (
	sourceEpisodeNumber    = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:S(\d{1,3})[ ._-]*E(\d{1,4})|(\d{1,3})x(\d{1,4}))`)
	sourceAdditional       = regexp.MustCompile(`(?i)^(?:[^\pL\pN]*E[^\pL\pN]*\pN|[^\pL\pN]*[-‐-―−][^\pL\pN]*\pN)`)
	sourceSeasonRange      = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])S(\d{1,3})[\s\p{Zs}]*-[\s\p{Zs}]*S?(\d{1,3})`)
	sourceSeasonNumber     = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:S(\d{1,3})|Season[ ._-]+(\d{1,3}))`)
	sourceExtraSeason      = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:S\d+|Season[ ._-]+\d+)`)
	sourceDateToken        = regexp.MustCompile(`((?:19|20)\d{2})([-.])(\d{2})([-.])(\d{2})`)
	sourceAbsoluteToken    = regexp.MustCompile(` - (\d+)`)
	sourceDateVersion      = regexp.MustCompile(`(?i)^[ ._-]*v\d`)
	sourceResolution       = regexp.MustCompile(`(?i)^[pi](?:$|[^a-z])`)
	sourceCombined         = regexp.MustCompile(`(?i)^(?:[\s\p{Zs}]*(?:[-~&+,]|and[\s\p{Zs}]|to[\s\p{Zs}])[\s\p{Zs}]*\d|v\d|[.,]\d)`)
	sourceCoordinatePack   = regexp.MustCompile(`(?i)(?:^|[^a-z])(?:batch|complete)(?:$|[^a-z])`)
	sourceVideoSuffix      = regexp.MustCompile(`(?i)\.(?:mkv|mp4|m4v|webm|mov)$`)
	sourceTrailingBrackets = regexp.MustCompile(`(?:\[[^\]]*\])+$`)
)

func sourceDigit(char byte) bool {
	return char >= '0' && char <= '9'
}

func sourceAlphanumeric(char byte) bool {
	return sourceDigit(char) || char >= 'a' && char <= 'z' || char >= 'A' && char <= 'Z'
}

func sourceMatches(pattern *regexp.Regexp, name string, following func(byte) bool) [][]int {
	var matches [][]int
	for _, match := range pattern.FindAllStringSubmatchIndex(name, -1) {
		if match[1] == len(name) || !following(name[match[1]]) {
			matches = append(matches, match)
		}
	}
	return matches
}

func sourceNumberPart(text string, match []int, alternate ...int) int {
	for _, part := range alternate {
		if start := match[part*2]; start >= 0 {
			n, _ := strconv.Atoi(text[start:match[part*2+1]])
			return n
		}
	}
	return 0
}

func recognizeAcquisitionCoordinate(name string) (*sourceCoordinate, string) {
	const combined = "Combined, ranged or versioned absolute/date numbers need review."
	var found []sourceCoordinate
	var dates [][2]int
	for _, m := range sourceDateToken.FindAllStringSubmatchIndex(name, -1) {
		if m[0] > 0 && sourceDigit(name[m[0]-1]) || m[1] < len(name) && sourceDigit(name[m[1]]) || name[m[4]] != name[m[8]] {
			continue
		}
		value := name[m[2]:m[3]] + "-" + name[m[6]:m[7]] + "-" + name[m[10]:m[11]]
		coord, err := parseCoordinate("date", value)
		if err != nil {
			return nil, "This date is not a real calendar day."
		}
		if sourceDateVersion.MatchString(name[m[1]:]) {
			return nil, combined
		}
		found = append(found, coord)
		dates = append(dates, [2]int{m[0], m[1]})
	}
	for _, m := range sourceAbsoluteToken.FindAllStringSubmatchIndex(name, -1) {
		if m[0] == 0 {
			continue
		}
		previous, _ := utf8.DecodeLastRuneInString(name[:m[0]])
		if jsstring.Trim(string(previous)) == "" {
			continue
		}
		if slices.ContainsFunc(dates, func(date [2]int) bool { return m[2] >= date[0] && m[2] < date[1] }) {
			continue
		}
		tail := name[m[1]:]
		if sourceResolution.MatchString(tail) {
			continue
		}
		if sourceCombined.MatchString(tail) {
			return nil, combined
		}
		if tail != "" && jsstring.TrimStart(tail) == tail && tail[0] != '[' && tail[0] != '(' {
			continue
		}
		digits := name[m[2]:m[3]]
		n := sourceNumberPart(name, m, 1)
		if len(digits) < 2 || len(digits) > 4 || len(digits) == 4 && n >= 1900 && n <= 2099 {
			continue
		}
		found = append(found, sourceCoordinate{"absolute", strconv.Itoa(n)})
	}
	switch len(found) {
	case 0:
		return nil, ""
	case 1:
		if sourceCoordinatePack.MatchString(name) {
			return nil, "Batch or complete absolute/date releases need review."
		}
		return &found[0], ""
	default:
		if slices.ContainsFunc(found, func(c sourceCoordinate) bool { return c.Kind != found[0].Kind }) {
			return nil, "Absolute or date numbering mixed with other numbering needs review."
		}
		return nil, "Several absolute/date numbers in one name need review."
	}
}

func classifyAcquisitionNumber(name string) sourceNumber {
	coordinate, ambiguity := recognizeAcquisitionCoordinate(name)
	mixed := coordinate != nil || ambiguity != ""
	unknown := func(reason string) sourceNumber { return sourceNumber{kind: "unknown", reason: reason} }
	const mixedReason = "Absolute or date numbering mixed with season/episode markers needs review."
	episodes := sourceMatches(sourceEpisodeNumber, name, sourceDigit)
	if len(episodes) != 0 {
		if mixed {
			return unknown(mixedReason)
		}
		first := episodes[0]
		tail := name[first[1]:]
		if len(episodes) != 1 || sourceAdditional.MatchString(tail) {
			return unknown("Combined or ambiguous episode numbers need an explicit media/segment review.")
		}
		if len(sourceMatches(sourceSeasonNumber, name[:first[0]]+" "+tail, sourceAlphanumeric)) != 0 {
			return unknown("An episode named with additional season markers needs review.")
		}
		return sourceNumber{kind: "episode", season: sourceNumberPart(name, first, 1, 3), number: sourceNumberPart(name, first, 2, 4)}
	}
	ranges := sourceMatches(sourceSeasonRange, name, sourceAlphanumeric)
	if len(ranges) != 0 {
		if mixed {
			return unknown(mixedReason)
		}
		if len(ranges) != 1 {
			return unknown("Multiple season ranges need review.")
		}
		first := ranges[0]
		if sourceExtraSeason.MatchString(name[:first[0]] + name[first[1]:]) {
			return unknown("A season range with additional season markers needs review.")
		}
		from, to := sourceNumberPart(name, first, 1), sourceNumberPart(name, first, 2)
		if to < from || to-from > 50 {
			return unknown("The season range is ambiguous or too broad.")
		}
		seasons := make([]int, to-from+1)
		for i := range seasons {
			seasons[i] = from + i
		}
		return sourceNumber{kind: "seasons", seasons: seasons}
	}
	markers := sourceMatches(sourceSeasonNumber, name, sourceAlphanumeric)
	if len(markers) != 0 {
		if mixed {
			return unknown(mixedReason)
		}
		seasons := make([]int, 0, len(markers))
		for _, marker := range markers {
			seasons = append(seasons, sourceNumberPart(name, marker, 1, 2))
		}
		slices.Sort(seasons)
		return sourceNumber{kind: "seasons", seasons: slices.Compact(seasons)}
	}
	if coordinate != nil {
		return sourceNumber{kind: "coordinate", coordinate: coordinate}
	}
	if ambiguity != "" {
		return unknown(ambiguity)
	}
	return unknown(noSourceNumber)
}

func acquisitionSource(s *api.Scope, titleID string, release any) (media.Row, error) {
	indexer := vod.Optional(release, "indexerId")
	label := api.JSString(vod.Optional(release, "title"))
	label = jsunicode.ToLower(jsstring.Trim(sourceTrailingBrackets.ReplaceAllString(sourceVideoSuffix.ReplaceAllString(label, ""), "")))
	rows, err := scanAll(s, "SELECT * FROM series_sources WHERE title_id=? AND kind='prowlarr' AND indexer_id=? ORDER BY length(release_group) DESC", titleID, indexer)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if group := scanText(row, "release_group"); group == "" || strings.HasSuffix(label, "-"+group) {
			return row, nil
		}
	}
	return nil, nil
}

func acquisitionSourceEpisode(s *api.Scope, source media.Row, season, number int) (media.Row, error) {
	row, err := firstRow(s, "SELECT episode_id FROM episode_aliases WHERE source_id=? AND season=? AND number=?", source["id"].JS(), season, number)
	if err != nil {
		return nil, err
	}
	if row != nil {
		return firstRow(s, "SELECT * FROM episodes WHERE id=? AND title_id=?", row["episode_id"].JS(), source["title_id"].JS())
	}
	if scanText(source, "mode") == "native" {
		return firstRow(s, "SELECT * FROM episodes WHERE title_id=? AND season=? AND number=?", source["title_id"].JS(), season, number)
	}
	return nil, nil
}

func acquisitionSourceCoordinate(s *api.Scope, source media.Row, c *sourceCoordinate) (media.Row, error) {
	return firstRow(s, `SELECT e.* FROM episode_coordinate_aliases a JOIN episodes e ON e.id=a.episode_id
		WHERE a.source_id=? AND a.scheme=? AND a.coordinate=? AND e.title_id=?`,
		source["id"].JS(), c.Kind, c.Value, source["title_id"].JS())
}

type seriesMatch struct {
	SourceID         any                                `json:"sourceId"`
	Revision         any                                `json:"revision"`
	SourceName       string                             `json:"sourceName"`
	Automatic        bool                               `json:"automatic"`
	Message          string                             `json:"message"`
	NativeSeasons    []int                              `json:"nativeSeasons"`
	EpisodeIDs       []string                           `json:"episodeIds"`
	SourceSeasons    []int                              `json:"sourceSeasons"`
	SourceCoordinate jsjson.Optional[*sourceCoordinate] `json:"sourceCoordinate"`
}

func matchSeriesRelease(s *api.Scope, title media.Row, original string, release *jsjson.Object, seasons []int) (seriesMatch, error) {
	titleID := scanText(title, "id")
	source, err := acquisitionSource(s, titleID, release)
	match := seriesMatch{SourceName: "Unreviewed source", Message: "Choose a numbering rule for this source before automatic acquisition.",
		NativeSeasons: []int{}, EpisodeIDs: []string{}, SourceSeasons: []int{}}
	if err != nil || source == nil {
		return match, err
	}
	match.SourceID, match.Revision, match.SourceName = source["id"].JS(), source["revision"].JS(), scanText(source, "name")
	if scanText(source, "mode") == "review" {
		return match, nil
	}
	names := []string{acquisitionName(scanText(title, "name"))}
	if original != "" {
		names = append(names, acquisitionName(original))
	}
	label := api.JSString(vod.Optional(release, "title"))
	if rest := stripReleaseTitle(label, names); rest != "" || slices.Contains(names, acquisitionName(label)) {
		label = rest
	}
	numbers := classifyAcquisitionNumber(label)
	var mapped []media.Row
	switch numbers.kind {
	case "unknown":
		match.Message = numbers.reason
		return match, nil
	case "coordinate":
		match.SourceCoordinate = jsjson.Some(numbers.coordinate)
		row, err := acquisitionSourceCoordinate(s, source, numbers.coordinate)
		if err != nil {
			return match, err
		}
		if row == nil {
			match.Message = numbers.coordinate.label() + " has no reviewed native mapping for this source."
			return match, nil
		}
		mapped = append(mapped, row)
	case "episode":
		match.SourceSeasons = []int{numbers.season}
		row, err := acquisitionSourceEpisode(s, source, numbers.season, numbers.number)
		if err != nil {
			return match, err
		}
		if row == nil {
			match.Message = "The source episode has no reviewed native mapping."
			return match, nil
		}
		mapped = append(mapped, row)
	case "seasons":
		match.SourceSeasons = numbers.seasons
		for _, season := range numbers.seasons {
			row, err := firstRow(s, "SELECT episode_count FROM series_source_seasons WHERE source_id=? AND season=?", source["id"].JS(), season)
			if err != nil {
				return match, err
			}
			if row["episode_count"].IsNull() && scanText(source, "mode") == "native" {
				row, err = firstRow(s, "SELECT episode_count FROM title_seasons WHERE title_id=? AND number=?", titleID, season)
				if err != nil {
					return match, err
				}
			}
			expected := row["episode_count"]
			count := api.Number(expected.JS())
			if !expected.Truthy() || count > 500 {
				match.Message = "Declare complete source-season coverage before acquiring this pack automatically."
				return match, nil
			}
			for episode := 1; float64(episode) <= count; episode++ {
				row, err := acquisitionSourceEpisode(s, source, season, episode)
				if err != nil {
					return match, err
				}
				if row == nil {
					match.Message = "The season pack has unmapped or unloaded episodes. Complete its native metadata and source aliases first."
					return match, nil
				}
				mapped = append(mapped, row)
			}
		}
	}
	unique := map[string]bool{}
	for _, episode := range mapped {
		id := scanText(episode, "id")
		match.EpisodeIDs = append(match.EpisodeIDs, id)
		match.NativeSeasons = append(match.NativeSeasons, int(api.Number(episode["season"].JS())))
		unique[id] = true
	}
	slices.Sort(match.NativeSeasons)
	match.NativeSeasons = slices.Compact(match.NativeSeasons)
	if len(unique) != len(mapped) {
		match.Message = "Multiple source episodes map to one native episode. Combined/split editions need review."
		return match, nil
	}
	if seasons != nil && slices.ContainsFunc(match.NativeSeasons, func(n int) bool { return !slices.Contains(seasons, n) }) {
		match.Message = "This release includes native seasons outside the approved request scope."
		return match, nil
	}
	match.Automatic = true
	label = "season"
	if len(match.NativeSeasons) != 1 {
		label += "s"
	}
	parts := make([]string, len(match.NativeSeasons))
	for i, n := range match.NativeSeasons {
		parts[i] = strconv.Itoa(n)
	}
	match.Message = "Reviewed " + match.SourceName + " numbering maps this release to native " + label + " " + strings.Join(parts, ", ") + "."
	return match, nil
}

func matchAcquisitionFile(s *api.Scope, titleID string, release any, name string) (*jsjson.Object, sourceNumber, error) {
	source, err := acquisitionSource(s, titleID, release)
	filename := filepath.Base(strings.ReplaceAll(name, "\\", "/"))
	numbers := classifyAcquisitionNumber(strings.TrimSuffix(filename, nodepath.Ext(name)))
	out := jsjson.NewObject()
	out.Set("episodeId", nil)
	if err != nil {
		return out, numbers, err
	}
	if source == nil || scanText(source, "mode") == "review" {
		out.Set("message", "This source needs a reviewed numbering rule.")
		return out, numbers, nil
	}
	var row media.Row
	var season, number any
	var message string
	switch numbers.kind {
	case "coordinate":
		row, err = acquisitionSourceCoordinate(s, source, numbers.coordinate)
		label := numbers.coordinate.label()
		message = label + " has no reviewed native mapping for this source."
		if row != nil {
			message = fmt.Sprintf("%s: %s → native S%sE%s.", scanText(source, "name"), label, api.JSString(row["season"].JS()), api.JSString(row["number"].JS()))
		}
	case "episode":
		season, number = numbers.season, numbers.number
		row, err = acquisitionSourceEpisode(s, source, numbers.season, numbers.number)
		message = "This source episode has no reviewed native mapping."
		if row != nil {
			message = fmt.Sprintf("%s: S%dE%d → native S%sE%s.", scanText(source, "name"), numbers.season, numbers.number, api.JSString(row["season"].JS()), api.JSString(row["number"].JS()))
		}
	case "unknown":
		out.Set("message", numbers.reason)
		return out, numbers, nil
	default:
		out.Set("message", "Choose an explicit native episode for this media file.")
		return out, numbers, nil
	}
	if err != nil {
		return out, numbers, err
	}
	out.Set("episodeId", row["id"].JS())
	out.Set("sourceId", source["id"].JS())
	out.Set("sourceRevision", source["revision"].JS())
	out.Set("sourceSeason", season)
	out.Set("sourceEpisode", number)
	out.Set("sourceCoordinate", numbers.coordinate)
	out.Set("nativeSeason", row["season"].JS())
	out.Set("nativeEpisode", row["number"].JS())
	out.Set("message", message)
	return out, numbers, nil
}
