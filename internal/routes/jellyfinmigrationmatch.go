package routes

import (
	"database/sql"
	"errors"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"golang.org/x/text/language"

	"lantern/internal/api"
	"lantern/internal/media"
)

const (
	migrationInvalidItem       = "Jellyfin’s answer for this item was incomplete."
	migrationOutside           = "Jellyfin keeps this file outside the folders mapped to the chosen Lantern libraries."
	migrationUncatalogued      = "Lantern has not catalogued a file at this exact path. Scan the library, then start again."
	migrationDuplicateRows     = "Several Lantern records use this file. Resolve them before migrating it."
	migrationWrongKind         = "Lantern catalogues this file differently (film or episode). Nothing is guessed."
	migrationCombined          = "Lantern keeps this file as several episodes. Lantern will not guess where each one starts."
	migrationMultiEpisode      = "Jellyfin treats this file as several episodes. Lantern will not guess where each one starts."
	migrationBoundElsewhere    = "This Jellyfin item was linked earlier to a different Lantern record."
	migrationSourceElsewhere   = "This Jellyfin file entry was linked earlier to a different Lantern file."
	migrationMetadataElsewhere = "An earlier metadata import linked this Jellyfin item to another title."
	migrationNoEpisodes        = "None of this series’ episodes match Lantern files."
	migrationSpansTitles       = "This series’ episodes belong to several Lantern series. Consolidate them after reviewing which files each one holds; Lantern never merges titles by name."
	migrationGrouped           = "Several Jellyfin items match this Lantern title. Their links are kept, but none of their details replace each other."
	migrationPending           = "Waiting for its episodes."
)

type migrationFileIdentity struct {
	Path string `json:"path"`
	metadataSourceFileIdentity
}

type migrationMatch struct {
	match                              string
	reason, fileID, titleID, episodeID *string
	identity                           *migrationFileIdentity
}

func migrationNoMatch(state, reason string) migrationMatch {
	return migrationMatch{match: state, reason: &reason}
}

func migrationExternalTarget(q recordingQueries, server, kind, id string) (string, error) {
	var target string
	err := q.QueryRow("SELECT native_id FROM external_identities WHERE source='jellyfin' AND server_id=? AND kind=? AND external_id=?", server, kind, id).Scan(&target)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return target, err
}

func migrationFileMatch(scope *api.Scope, options media.Options, server string, mapping jellyfinMetadataMapping, item *migrationSourceItem) (migrationMatch, error) {
	if !item.Valid {
		return migrationNoMatch("unmatched", migrationInvalidItem), nil
	}
	if item.Path == nil {
		return migrationNoMatch("outside", migrationOutside), nil
	}
	local := mapping.mapPath(*item.Path)
	if local == "" {
		return migrationNoMatch("outside", migrationOutside), nil
	}
	rows, err := scanRows(scope, `SELECT f.id,f.title_id,f.episode_id,t.kind FROM files f JOIN titles t ON t.id=f.title_id
		WHERE f.path=? AND f.present=1 AND f.source='library' AND f.library_id=?`, local, mapping.library.ID)
	if err != nil {
		return migrationMatch{}, err
	}
	switch len(rows) {
	case 0:
		return migrationNoMatch("unmatched", migrationUncatalogued), nil
	case 1:
	default:
		return migrationNoMatch("conflict", migrationDuplicateRows), nil
	}
	row := rows[0]
	file, title, episode, kind := scanText(row, "id"), scanText(row, "title_id"), scanText(row, "episode_id"), scanText(row, "kind")
	itemKind := migrationKind(item.Type)
	if itemKind == "movie" && (kind != "movie" || episode != "") || itemKind == "episode" && kind != "series" {
		return migrationNoMatch("review", migrationWrongKind), nil
	}
	target := title
	if itemKind == "episode" {
		if episode == "" {
			return migrationNoMatch("review", migrationCombined), nil
		}
		if item.Episode != nil && item.EpisodeEnd != nil && *item.EpisodeEnd > *item.Episode {
			return migrationNoMatch("review", migrationMultiEpisode), nil
		}
		target = episode
	}
	bound, err := migrationExternalTarget(scope, server, itemKind, item.ID)
	if err != nil {
		return migrationMatch{}, err
	}
	if bound != "" && bound != target {
		return migrationNoMatch("conflict", migrationBoundElsewhere), nil
	}
	if item.MediaSourceID != nil {
		bound, err := migrationExternalTarget(scope, server, "media-source", *item.MediaSourceID)
		if err != nil {
			return migrationMatch{}, err
		}
		if bound != "" && bound != file {
			return migrationNoMatch("conflict", migrationSourceElsewhere), nil
		}
	}
	if itemKind == "movie" {
		link, err := sourceLink(scope, server, item.ID)
		if err != nil {
			return migrationMatch{}, err
		}
		if link != "" && link != title {
			return migrationNoMatch("conflict", migrationMetadataElsewhere), nil
		}
	}
	service := MetadataService{media: options}
	identity, refusal, reason, err := service.metadataFileIdentity(scope, local, mapping.library.ID)
	if err != nil {
		return migrationMatch{}, err
	}
	if refusal != "" {
		return migrationNoMatch(refusal, reason), nil
	}
	return migrationMatch{match: "exact", fileID: &file, titleID: &title, episodeID: migrationPtr(episode), identity: &migrationFileIdentity{local, identity}}, nil
}

func migrationSeriesMatch(scope *api.Scope, server, item string, valid bool, titles []string) (migrationMatch, error) {
	switch {
	case !valid:
		return migrationNoMatch("unmatched", migrationInvalidItem), nil
	case len(titles) == 0:
		return migrationNoMatch("unmatched", migrationNoEpisodes), nil
	case len(titles) > 1:
		return migrationNoMatch("conflict", migrationSpansTitles), nil
	}
	title := titles[0]
	bound, err := migrationExternalTarget(scope, server, "series", item)
	if err != nil {
		return migrationMatch{}, err
	}
	if bound != "" && bound != title {
		return migrationNoMatch("conflict", migrationBoundElsewhere), nil
	}
	link, err := sourceLink(scope, server, item)
	if err != nil {
		return migrationMatch{}, err
	}
	if link != "" && link != title {
		return migrationNoMatch("conflict", migrationMetadataElsewhere), nil
	}
	return migrationMatch{match: "exact", titleID: &title}, nil
}

type migrationClassification struct {
	Age    *int64  `json:"age"`
	Reason *string `json:"reason"`
}

var migrationCountryRating = regexp.MustCompile(`^([A-Za-z]{2,3})-(.+)$`)
var migrationUSRatings = []string{"G", "PG", "PG-13", "R", "NC-17", "TV-Y", "TV-Y7", "TV-G", "TV-PG", "TV-14", "TV-MA"}

func migrationSourceClassification(rating, country string) migrationClassification {
	country = strings.ToUpper(country)
	rating = strings.TrimSpace(rating)
	if prefixed := migrationCountryRating.FindStringSubmatch(rating); prefixed != nil && strings.ToUpper(prefixed[1]) == country {
		rating = prefixed[2]
	} else if country != "US" || !slices.Contains(migrationUSRatings, strings.ToUpper(rating)) {
		return migrationClassification{Reason: migrationPtr("other-country")}
	}
	m := tmdbRating.FindStringSubmatch(rating)
	if len(m) == 2 {
		if value, _ := strconv.ParseInt(m[1], 10, 64); value <= 21 {
			return migrationClassification{Age: &value}
		}
	}
	return migrationClassification{Reason: migrationPtr("not-an-age")}
}

type migrationSubtitlePlan struct {
	state, reason, path, format, language, label string
}

var migrationPortuguese = regexp.MustCompile(`(?i)(?:^|[._ \-\[(])pt[-_](pt|br)(?:$|[._ \-\])])`)
var migrationPrimaryLanguage = regexp.MustCompile(`^[a-z]{2,3}$`)

func migrationSubtitleLanguage(stream migrationSourceSubtitle) string {
	filename := ""
	if stream.Path != nil {
		filename = path.Base(*stream.Path)
	}
	if variant := migrationPortuguese.FindStringSubmatch(filename + " " + stream.Title); len(variant) > 0 {
		return "pt-" + strings.ToUpper(variant[1])
	}
	primary, _, _ := strings.Cut(strings.ToLower(strings.ReplaceAll(stream.Language, "_", "-")), "-")
	if !migrationPrimaryLanguage.MatchString(primary) {
		return "und"
	}
	if base, err := language.ParseBase(primary); err == nil {
		if name := base.String(); len(name) == 2 {
			return name
		}
	}
	return primary
}

func migrationSubtitleLabel(code string, stream migrationSourceSubtitle) string {
	labels := map[string]string{
		"pt-PT": "Português (Portugal)", "pt-BR": "Português (Brasil)", "pt": "Português", "en": "English", "und": "Unknown language",
	}
	label := labels[code]
	if label == "" {
		label = stream.Title
	}
	if label == "" {
		label = code
	}
	if stream.Forced {
		label += " · forced"
	}
	return label + " · from Jellyfin"
}

func migrationSubtitleFormat(codec string) string {
	switch strings.ToLower(codec) {
	case "srt", "subrip":
		return "srt"
	case "vtt", "webvtt":
		return "vtt"
	default:
		return ""
	}
}

func planMigrationSubtitle(q recordingQueries, mapping jellyfinMetadataMapping, file string, stream migrationSourceSubtitle, server, item string) (migrationSubtitlePlan, error) {
	if !stream.External {
		return migrationSubtitlePlan{state: "embedded"}, nil
	}
	present, err := sourceRowExists(q, "SELECT 1 FROM jellyfin_migration_subtitles WHERE file_id=? AND server_id=? AND item_id=? AND stream_index=?", file, server, item, stream.Index)
	if err != nil {
		return migrationSubtitlePlan{}, err
	}
	if present {
		return migrationSubtitlePlan{state: "native"}, nil
	}
	code := migrationSubtitleLanguage(stream)
	label := migrationSubtitleLabel(code, stream)
	if stream.Path != nil {
		if local := mapping.mapPath(*stream.Path); local != "" {
			present, err := sourceRowExists(q, "SELECT 1 FROM subtitles WHERE file_id=? AND path=?", file, local)
			if err != nil {
				return migrationSubtitlePlan{}, err
			}
			if present {
				return migrationSubtitlePlan{state: "native"}, nil
			}
			format := strings.ToLower(strings.TrimPrefix(path.Ext(local), "."))
			if format == "srt" || format == "vtt" {
				return migrationSubtitlePlan{state: "local", path: local, format: format, language: code, label: label}, nil
			}
			extension := strings.ToUpper(format)
			if extension == "" {
				extension = "of an unknown type"
			}
			return migrationSubtitlePlan{state: "unsupported", reason: "Lantern plays SRT and WebVTT subtitles; this file is " + extension + "."}, nil
		}
	}
	if format := migrationSubtitleFormat(stream.Codec); format != "" {
		return migrationSubtitlePlan{state: "copy", format: format, language: code, label: label}, nil
	}
	codec := strings.ToUpper(stream.Codec)
	if codec == "" {
		codec = "unknown"
	}
	return migrationSubtitlePlan{state: "unsupported", reason: "Jellyfin keeps this " + codec + " subtitle in its own storage; Lantern copies only SRT and WebVTT text subtitles."}, nil
}
