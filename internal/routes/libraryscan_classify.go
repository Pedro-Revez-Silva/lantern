package routes

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/media"
	"lantern/internal/nodepath"
)

type scanBasis struct {
	id                       string
	title, episode, revision any
}

func scanBinding(row media.Row) *scanBasis {
	if row == nil {
		return nil
	}
	return &scanBasis{scanText(row, "id"), row["title_id"].JS(), row["episode_id"].JS(), row["reviewed"].JS()}
}

type scanNumbering struct {
	source, revision, season, episode any
	evidence                          string
	coordinate                        *scanCoordinateName
}

type scanItem struct {
	scanLocated
	id, title, name, mime string
	year                  int
	episodeID             any
	number                *scanNumber
	numbering             *scanNumbering
	numberingFilename     string
	coordinateMatch       bool
	basis, destination    *scanBasis
	reviewed              bool
	renamedFrom           string
	subs                  []scanSidecar
	probe                 scanProbe
}

type scanIndex struct {
	counts map[scanIdentity]int
	paths  map[string]bool
}

type scanCatalogue struct {
	titles    map[string][]media.Row
	redirects map[string]string
}

const scanBindingJoin = " FROM files f LEFT JOIN file_binding_current b ON b.file_id=f.id "

func scanText(row media.Row, key string) string {
	value, _ := row[key].Text()
	return value
}

func scanInt(row media.Row, key string) int {
	value, _ := number(row[key])
	return int(value)
}

func scanSeriesSource(q recordingQueries, title, filename string) (media.Row, error) {
	label := scanGroupLabel(filename)
	rows, err := scanRows(q, "SELECT * FROM series_sources WHERE title_id=? AND kind='library' AND indexer_id=0 ORDER BY length(release_group) DESC", title)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		group := scanText(row, "release_group")
		if group == "" || strings.HasSuffix(label, "-"+group) {
			return row, nil
		}
	}
	return nil, nil
}

type scanCoordinateMatch struct {
	title, source, episode media.Row
	evidence               string
}

func (catalog scanCatalogue) coordinate(q recordingQueries, name string, coordinate *scanCoordinateName) (*scanCoordinateMatch, error) {
	nameKey, year := scanCoordinateSeries(name, coordinate)
	if nameKey == "" {
		return nil, nil
	}
	var title media.Row
	for _, row := range catalog.titles[nameKey] {
		if scanText(row, "kind") == "series" && (year == 0 || scanInt(row, "year") == year) {
			if title != nil {
				return nil, nil
			}
			title = row
		}
	}
	if title == nil {
		return nil, nil
	}
	source, err := scanSeriesSource(q, scanText(title, "id"), name)
	if err != nil || source == nil || scanText(source, "mode") == "review" {
		return nil, err
	}
	alias, err := firstRow(q, "SELECT episode_id,evidence FROM episode_coordinate_aliases WHERE source_id=? AND scheme=? AND coordinate=?", source["id"].JS(), coordinate.Kind, coordinate.Value)
	if err != nil || alias == nil || alias["episode_id"].IsNull() {
		return nil, err
	}
	episode, err := firstRow(q, "SELECT * FROM episodes WHERE id=? AND title_id=?", alias["episode_id"].JS(), title["id"].JS())
	if err != nil || episode == nil {
		return nil, err
	}
	return &scanCoordinateMatch{title, source, episode, scanText(alias, "evidence")}, nil
}

func (catalog scanCatalogue) match(name, prefix, kind string, year int) (string, error) {
	matches := func(spelling string) []media.Row {
		key := catalogue.LibraryNameKey(spelling)
		var result []media.Row
		for _, row := range catalog.titles[key] {
			if _, redirected := catalog.redirects[scanText(row, "id")]; !redirected && scanText(row, "kind") == kind &&
				(year == 0 || scanInt(row, "year") == year) {
				result = append(result, row)
			}
		}
		return result
	}
	spelling := name
	var rows []media.Row
	if prefix != "" && prefix != name {
		rows = matches(prefix)
		if len(rows) > 0 {
			spelling = prefix
		}
	}
	if len(rows) == 0 {
		rows = matches(name)
	}
	if len(rows) > 1 {
		return "", scanFail(409, "failed", fmt.Sprintf("Ambiguous library match for %s. Resolve the duplicate catalogue identities before scanning.", spelling))
	}
	if len(rows) == 1 {
		return scanText(rows[0], "id"), nil
	}
	return "library-" + digestText(fmt.Sprintf("%s|%d|%s", catalogue.LibraryNameKey(name), year, kind))[:24], nil
}

func scanLoadCatalogue(q recordingQueries) (scanCatalogue, error) {
	titles, err := scanRows(q, "SELECT id,name,year,kind FROM titles")
	if err != nil {
		return scanCatalogue{}, err
	}
	catalog := scanCatalogue{titles: map[string][]media.Row{}}
	for _, row := range titles {
		key := catalogue.LibraryNameKey(scanText(row, "name"))
		catalog.titles[key] = append(catalog.titles[key], row)
	}
	catalog.redirects, err = scanLoadRedirects(q)
	return catalog, err
}

func scanLoadRedirects(q recordingQueries) (map[string]string, error) {
	table, err := firstRow(q, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='title_redirects'")
	if err != nil || table == nil {
		return nil, err
	}
	rows, err := scanRows(q, "SELECT old_id,title_id FROM title_redirects")
	redirects := make(map[string]string, len(rows))
	for _, row := range rows {
		redirects[scanText(row, "old_id")] = scanText(row, "title_id")
	}
	return redirects, err
}

func scanMissingPath(index scanIndex, path string) bool {
	if index.paths[path] {
		return false
	}
	_, err := os.Stat(path)
	return err != nil
}

func scanKnownFile(q recordingQueries, located scanLocated, index scanIndex) (known, destination, reusable media.Row, rename string, err error) {
	path, identity := located.verified, located.identity
	rows, err := scanRows(q, "SELECT f.id,f.title_id,f.episode_id,f.present,b.revision reviewed"+scanBindingJoin+"WHERE f.path=?", path)
	if err != nil {
		return nil, nil, nil, "", err
	}
	if len(rows) > 1 {
		return nil, nil, nil, "", scanFail(409, "failed", "This library path is mapped to multiple catalogue identities. Resolve the mapping before scanning.")
	}
	if len(rows) == 1 {
		known = rows[0]
	}
	cached, err := firstRow(q, "SELECT * FROM library_probes WHERE path=?", path)
	if err != nil {
		return nil, nil, nil, "", err
	}
	var previous []media.Row
	unique := index.counts[identity] == 1
	if unique {
		rows, err := scanRows(q, "SELECT * FROM library_probes WHERE device=? AND inode=? AND size=? AND mtime=? AND path<>?", append(identity.args(), path)...)
		if err != nil {
			return nil, nil, nil, "", err
		}
		for _, row := range rows {
			if scanMissingPath(index, scanText(row, "path")) {
				previous = append(previous, row)
			}
		}
	}
	continuous := scanInt(known, "present") == 1 && identity.matches(cached)
	var renamed media.Row
	if !continuous && unique {
		reviews, err := scanRows(q, `SELECT f.id,f.path,f.title_id,f.episode_id,b.revision reviewed
			FROM file_binding_current b JOIN files f ON f.id=b.file_id
			JOIN file_binding_corrections c ON c.id=b.correction_id
			WHERE f.source='library' AND c.device=? AND c.inode=? AND c.size=? AND c.mtime=?
			ORDER BY c.rowid DESC`, identity.args()...)
		if err != nil {
			return nil, nil, nil, "", err
		}
		for _, reviewed := range reviews {
			old := scanText(reviewed, "path")
			if filepath.Base(old) != filepath.Base(path) || (old != path && !scanMissingPath(index, old)) {
				continue
			}
			if old != path {
				destination, known, rename = known, reviewed, old
				for _, row := range previous {
					if scanText(row, "path") == old {
						renamed = row
						break
					}
				}
			}
			break
		}
	}
	if known == nil && len(previous) == 1 {
		renamed = previous[0]
		old := scanText(renamed, "path")
		if filepath.Base(old) == filepath.Base(path) {
			carried, err := scanRows(q, "SELECT f.id,f.title_id,f.episode_id,b.revision reviewed"+scanBindingJoin+"WHERE f.path=? AND f.source='library'", old)
			if err != nil {
				return nil, nil, nil, "", err
			}
			if len(carried) == 1 {
				known, rename = carried[0], old
			}
		}
	}
	for _, row := range []media.Row{cached, renamed} {
		if identity.matches(row) && scanInt(row, "ok") == 1 {
			reusable = row
			break
		}
	}
	return known, destination, reusable, rename, nil
}

func (item *scanItem) mapNumbers(q recordingQueries, filename string, known media.Row, parsed *scanNumber) error {
	if item.number == nil || item.reviewed || item.coordinateMatch {
		return nil
	}
	item.episodeID = known["episode_id"].JS()
	item.numbering = &scanNumbering{season: parsed.season, episode: parsed.episode}
	if item.episodeID != nil {
		item.numbering.evidence = "Existing file binding retained; source numbering was not reinterpreted."
		if item.renamedFrom != "" {
			item.numbering.evidence = "Existing file binding carried across a rename of the same physical file; source numbering was not reinterpreted."
		}
		return nil
	}
	item.numberingFilename = filename
	item.numbering.evidence = "Local catalogue numbering from filename; provider linking remains a separate explicit review."
	episode, err := firstRow(q, "SELECT id FROM episodes WHERE title_id=? AND season=? AND number=?", item.title, parsed.season, parsed.episode)
	if err != nil {
		return err
	}
	item.episodeID = episode["id"].JS()
	if item.episodeID == nil {
		item.episodeID = fmt.Sprintf("%s-s%de%d", item.title, parsed.season, parsed.episode)
	}
	source, err := scanSeriesSource(q, item.title, filename)
	if err != nil {
		return err
	}
	if source == nil {
		provider, err := firstRow(q, "SELECT title_id FROM title_metadata WHERE title_id=?", item.title)
		if err != nil || provider == nil {
			return err
		}
	}
	var mapped, alias media.Row
	if source != nil && scanText(source, "mode") != "review" {
		alias, err = firstRow(q, "SELECT episode_id,evidence FROM episode_aliases WHERE source_id=? AND season=? AND number=?", source["id"].JS(), parsed.season, parsed.episode)
		if err != nil {
			return err
		}
		if alias != nil && !alias["episode_id"].IsNull() {
			mapped, err = firstRow(q, "SELECT * FROM episodes WHERE id=? AND title_id=?", alias["episode_id"].JS(), source["title_id"].JS())
		} else if alias == nil && scanText(source, "mode") == "native" {
			mapped, err = firstRow(q, "SELECT * FROM episodes WHERE title_id=? AND season=? AND number=?", source["title_id"].JS(), parsed.season, parsed.episode)
		}
		if err != nil {
			return err
		}
	}
	if mapped == nil {
		return scanFail(409, "failed", fmt.Sprintf("Review library source numbering and native metadata for %s before scanning. Existing file presence was retained.", item.name))
	}
	item.episodeID = mapped["id"].JS()
	item.number = &scanNumber{season: scanInt(mapped, "season"), episode: scanInt(mapped, "number")}
	item.numbering.source, item.numbering.revision = source["id"].JS(), source["revision"].JS()
	item.numbering.evidence = scanText(source, "evidence")
	if alias != nil && !alias["evidence"].IsNull() {
		item.numbering.evidence = scanText(alias, "evidence")
	}
	return nil
}

func scanClassify(q recordingQueries, catalog scanCatalogue, root scanRoot, located scanLocated, index scanIndex) (*scanItem, bool, error) {
	known, destination, reusable, rename, err := scanKnownFile(q, located, index)
	if err != nil {
		return nil, false, err
	}
	reviewed := known != nil && !known["reviewed"].IsNull()
	base := filepath.Base(located.path)
	filename := strings.TrimSuffix(base, nodepath.Ext(base))
	marker := scanMarker.FindStringIndex(filename)
	coordinate, coordinateEvidence := scanNameCoordinate(filename)
	parsed := scanNameNumber(filename, coordinateEvidence)
	var mapped *scanCoordinateMatch
	if known == nil && marker == nil && root.Kind != "movies" && coordinateEvidence {
		if coordinate == nil {
			return nil, false, nil
		}
		mapped, err = catalog.coordinate(q, filename, coordinate)
		if err != nil || mapped == nil {
			return nil, false, err
		}
	}
	if known == nil && (root.Kind == "movies" && marker != nil || root.Kind == "series" && marker == nil && mapped == nil) {
		return nil, false, nil
	}
	if !reviewed && marker != nil && parsed == nil {
		if known != nil {
			return nil, false, api.Fail(409, "Combined or ambiguous episode files need explicit segment review before scanning.")
		}
		return nil, true, nil
	}
	item := &scanItem{
		scanLocated: located, id: "file-" + digestText(located.verified)[:24],
		mime: scanMIME[scanExtension(located.verified)], reviewed: reviewed, renamedFrom: rename,
		basis: scanBinding(known), destination: scanBinding(destination), episodeID: known["episode_id"].JS(),
	}
	cut := len(filename)
	if year := scanYear.FindStringSubmatchIndex(filename); year != nil {
		cut = year[0]
		item.year, _ = strconv.Atoi(filename[year[2]:year[3]])
	}
	if !reviewed && marker != nil {
		item.number, cut = parsed, marker[0]
	}
	if reviewed && item.episodeID != nil {
		row, err := firstRow(q, "SELECT season,number FROM episodes WHERE id=?", item.episodeID)
		if err != nil {
			return nil, false, err
		}
		if row != nil {
			item.number = &scanNumber{season: scanInt(row, "season"), episode: scanInt(row, "number")}
		}
	}
	if mapped != nil {
		item.coordinateMatch = true
		item.number = &scanNumber{season: scanInt(mapped.episode, "season"), episode: scanInt(mapped.episode, "number")}
		item.numbering = &scanNumbering{source: mapped.source["id"].JS(), revision: mapped.source["revision"].JS(), evidence: mapped.evidence, coordinate: coordinate}
		item.numberingFilename = filename
		item.episodeID = mapped.episode["id"].JS()
		item.title, item.name, item.year = scanText(mapped.title, "id"), scanText(mapped.title, "name"), scanInt(mapped.title, "year")
	} else {
		prefix := scanNamePrefix(filename[:cut])
		item.name = prefix
		if item.number != nil && !reviewed {
			item.name = strings.TrimSuffix(prefix, " -")
		}
		if item.name == "" {
			item.name = filename
		}
		if known != nil {
			item.title = scanText(known, "title_id")
		} else {
			literal := ""
			if item.number != nil {
				literal = prefix
			}
			item.title, err = catalog.match(item.name, literal, item.kind(), item.year)
			if err != nil {
				return nil, false, err
			}
		}
	}
	if current, ok := catalog.redirects[item.title]; ok {
		item.title = current
	}
	if err := item.mapNumbers(q, filename, known, parsed); err != nil {
		return nil, false, err
	}
	if reusable != nil {
		item.probe = scanProbe{true, reusable["duration"].JS(), reusable["resolution"].JS(), int64(scanInt(reusable, "probed_at"))}
	}
	return item, false, nil
}

func (item *scanItem) kind() string {
	if item.number != nil {
		return "series"
	}
	return "movie"
}
