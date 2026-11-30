package routes

import (
	"database/sql"
	"errors"
	"fmt"
	"math/big"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/sys/unix"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
)

type metadataSourceFileIdentity struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
	Size   string `json:"size"`
	MTime  string `json:"mtime"`
}

type metadataSourceFile struct {
	ID       string                     `json:"fileId"`
	Path     string                     `json:"path"`
	Identity metadataSourceFileIdentity `json:"identity"`
}

var sourceUnsignedString = regexp.MustCompile(`^-?[0-9]{1,20}$`)

func canonicalSourceStat(value string) string {
	if !sourceUnsignedString.MatchString(value) {
		return ""
	}
	n, ok := new(big.Int).SetString(value, 10)
	if !ok {
		return ""
	}
	modulus := new(big.Int).Lsh(big.NewInt(1), 64)
	return n.Mod(n, modulus).String()
}

func (h MetadataService) metadataFileIdentity(s *api.Scope, path, library string) (metadataSourceFileIdentity, string, string, error) {
	changed := "This Lantern file changed since the last library scan. Scan the library, then review again."
	unreadable := "This Lantern file is not readable now."
	var device, inode, size, mtime string
	var stat unix.Stat_t
	if err := unix.Lstat(path, &stat); err != nil {
		return metadataSourceFileIdentity{}, "unavailable", unreadable, nil
	}
	if stat.Mode&unix.S_IFMT != unix.S_IFREG {
		return metadataSourceFileIdentity{}, "changed", changed, nil
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return metadataSourceFileIdentity{}, "unavailable", unreadable, nil
	}
	if real != path {
		return metadataSourceFileIdentity{}, "changed", changed, nil
	}
	if err := unix.Stat(path, &stat); err != nil {
		return metadataSourceFileIdentity{}, "unavailable", unreadable, nil
	}
	if checked, err := media.NewResolver(h.media, s).MediaPath(path); err != nil || checked != path {
		return metadataSourceFileIdentity{}, "unavailable", unreadable, nil
	}
	err = s.QueryRow("SELECT device,inode,size,mtime FROM library_probes WHERE path=? AND library_id=?", path, library).
		Scan(&device, &inode, &size, &mtime)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return metadataSourceFileIdentity{}, "", "", err
	}
	observed := metadataSourceFileIdentity{canonicalSourceStat(device), canonicalSourceStat(inode), size, mtime}
	actual := metadataSourceFileIdentity{
		strconv.FormatUint(stat.Dev, 10), strconv.FormatUint(stat.Ino, 10),
		strconv.FormatInt(stat.Size, 10), strconv.FormatInt(stat.Mtim.Nano(), 10),
	}
	if actual != observed {
		return metadataSourceFileIdentity{}, "changed", changed, nil
	}
	return actual, "", "", nil
}

type metadataSourcePlannedTitle struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Year int64  `json:"year"`
}

type metadataSourceChange struct {
	Field  string `json:"field"`
	Before any    `json:"before"`
	After  any    `json:"after"`
}

type metadataSourceApplied struct {
	Name     jsjson.Optional[string]   `json:"name"`
	Year     jsjson.Optional[int64]    `json:"year"`
	Overview jsjson.Optional[string]   `json:"overview"`
	Genres   jsjson.Optional[[]string] `json:"genres"`
}

type metadataSourceArtPlan struct {
	State   string  `json:"state"`
	Hash    *string `json:"sha256"`
	MIME    *string `json:"mime"`
	Size    int     `json:"size"`
	Current string  `json:"current"`
}

type metadataSourceArtPair struct {
	Poster   metadataSourceArtPlan `json:"poster"`
	Backdrop metadataSourceArtPlan `json:"backdrop"`
}

func (a *metadataSourceArtPair) slot(slot string) *metadataSourceArtPlan {
	if slot == "poster" {
		return &a.Poster
	}
	return &a.Backdrop
}

type metadataSourceIdentityPlan struct {
	Kind     string `json:"kind"`
	Provider string `json:"provider"`
	ID       *int64 `json:"providerId"`
	State    string `json:"state"`
}

type metadataSourcePlan struct {
	Ref           string                                      `json:"ref"`
	JellyfinID    *string                                     `json:"jellyfinId"`
	SourceName    string                                      `json:"sourceName"`
	SourceYear    *int64                                      `json:"sourceYear"`
	State         string                                      `json:"state"`
	Reason        *string                                     `json:"reason"`
	Title         *metadataSourcePlannedTitle                 `json:"title"`
	Changes       []metadataSourceChange                      `json:"changes"`
	Apply         metadataSourceApplied                       `json:"apply"`
	Kept          []string                                    `json:"kept"`
	Files         []metadataSourceFile                        `json:"files"`
	OtherEpisodes int                                         `json:"otherEpisodes"`
	Art           metadataSourceArtPair                       `json:"art"`
	Native        *string                                     `json:"native"`
	Identity      jsjson.Optional[metadataSourceIdentityPlan] `json:"identity"`
	tags          [2]string
}

func (p *metadataSourcePlan) refuse(state, reason string) {
	p.State, p.Reason = state, &reason
	p.Changes = []metadataSourceChange{}
	p.Apply = metadataSourceApplied{}
}

var metadataSourceSlots = []string{"poster", "backdrop"}

type metadataSourceFields struct {
	Artwork  bool                  `json:"artwork"`
	Details  bool                  `json:"details"`
	Identity jsjson.Optional[bool] `json:"identity"`
}

type jellyfinImportBatch struct {
	config  jellyfinMetadataConfig
	mapping jellyfinMetadataMapping
	server  metadataServer
	kind    string
	fields  metadataSourceFields
}

func singleMetadataRow(s *api.Scope, columns, query string, args ...any) (*jsjson.Object, error) {
	rows, err := numberingRows(s, columns, query, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func metadataNativeFacts(s *api.Scope, titleID string, files []metadataSourceFile) (string, error) {
	title, err := singleMetadataRow(s, "id name kind year overview genres age_rating poster backdrop external_ids",
		"SELECT id,name,kind,year,overview,genres,age_rating,poster,backdrop,external_ids FROM titles WHERE id=?", titleID)
	if err != nil {
		return "", err
	}
	if title == nil {
		return "", api.Fail(409, jellyfinMetadataChanged)
	}
	override, err := catalogueHas(s, "SELECT 1 FROM title_overrides WHERE title_id=?", titleID)
	if err != nil {
		return "", err
	}
	provider, err := singleMetadataRow(s, "provider_id kind", "SELECT provider_id,kind FROM title_metadata WHERE title_id=?", titleID)
	if err != nil {
		return "", err
	}
	attached, err := reviewedMetadata(s, titleID)
	if err != nil {
		return "", err
	}
	art, err := numberingRows(s, "slot sha256", "SELECT slot,sha256 FROM title_artwork WHERE title_id=? ORDER BY slot", titleID)
	if err != nil {
		return "", err
	}
	type fact struct {
		Row      *jsjson.Object             `json:"row"`
		Identity metadataSourceFileIdentity `json:"identity"`
	}
	verified := make([]fact, 0, len(files))
	for _, file := range files {
		row, err := singleMetadataRow(s, "id path title_id episode_id present source library_id",
			"SELECT id,path,title_id,episode_id,present,source,library_id FROM files WHERE id=?", file.ID)
		if err != nil {
			return "", err
		}
		verified = append(verified, fact{row, file.Identity})
	}
	return metadataDigest(struct {
		Title    *jsjson.Object   `json:"title"`
		Override bool             `json:"override"`
		Provider *jsjson.Object   `json:"provider"`
		Attached bool             `json:"attached"`
		Art      []*jsjson.Object `json:"art"`
		Files    []fact           `json:"files"`
	}{title, override, provider, attached, art, verified})
}

func sourceExplicitTMDB(s *api.Scope, titleID string) (float64, error) {
	var id float64
	err := s.QueryRow("SELECT provider_id FROM title_metadata WHERE title_id=?", titleID).Scan(&id)
	if err == nil {
		return id, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return 0, err
	}
	var external string
	err = s.QueryRow("SELECT external_ids FROM titles WHERE id=?", titleID).Scan(&external)
	if err != nil {
		return 0, err
	}
	if external == "" {
		return 0, nil
	}
	obj, err := jsjson.Parse(external)
	if err != nil {
		return 0, api.ErrUnproven
	}
	return metadataNumber(metadataField(obj, "tmdb"), 0), nil
}

func sourceLink(s *api.Scope, server, item string) (string, error) {
	var owner string
	err := s.QueryRow("SELECT title_id FROM metadata_source_links WHERE source='jellyfin' AND server_id=? AND item_id=?", server, item).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return owner, err
}

func sourceIdentityConflict(s *api.Scope, server, item, titleID string, tmdb *int64) (string, error) {
	linked, err := sourceLink(s, server, item)
	if err != nil {
		return "", err
	}
	if linked != "" && linked != titleID {
		return "This Jellyfin item was imported for another Lantern title. Nothing is moved between titles.", nil
	}
	owned, err := catalogueHas(s, `SELECT 1 FROM metadata_source_links WHERE source='jellyfin' AND server_id=? AND title_id=? AND item_id<>?`, server, titleID, item)
	if err != nil {
		return "", err
	}
	if owned {
		return "This Lantern title was imported from another Jellyfin item. Nothing is rebound.", nil
	}
	known, err := sourceExplicitTMDB(s, titleID)
	if err != nil {
		return "", err
	}
	if tmdb != nil && known != 0 && float64(*tmdb) != known {
		return "Jellyfin and Lantern identify this as different TMDB titles. Nothing is merged; review the TMDB link separately.", nil
	}
	return "", nil
}

func sourceIdentityProblem(s *api.Scope, server, item, titleID, kind string, id int64) (string, error) {
	for _, c := range []struct {
		query   string
		args    []any
		message string
	}{
		{`SELECT 1 FROM metadata_source_identities WHERE source='jellyfin' AND server_id=? AND item_id=? AND provider='tmdb' AND (provider_id<>? OR title_id<>?)`, []any{server, item, id, titleID}, "This Jellyfin item was recorded with another TMDB title or Lantern title before. Nothing is changed."},
		{`SELECT 1 FROM metadata_source_identities WHERE title_id=? AND provider='tmdb' AND provider_id<>?`, []any{titleID, id}, "This Lantern title is already matched to a different TMDB title. Nothing is changed."},
		{`SELECT 1 FROM titles t WHERE t.id<>? AND t.kind=? AND (
			t.id IN (SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?)
			OR (json_valid(t.external_ids) AND CAST(json_extract(t.external_ids,'$.tmdb') AS TEXT)=?)
			OR t.id IN(SELECT title_id FROM metadata_source_identities WHERE kind=? AND provider='tmdb' AND provider_id=?)) LIMIT 1`,
			[]any{titleID, kind, kind, id, strconv.FormatInt(id, 10), kind, id}, "Another Lantern title is already matched to this TMDB title. Nothing is merged."},
	} {
		found, err := catalogueHas(s, c.query, c.args...)
		if err != nil {
			return "", err
		}
		if found {
			return c.message, nil
		}
	}
	return "", nil
}

func sourceProposeIdentity(s *api.Scope, plan *metadataSourcePlan, server, kind string, item *jellyfinMetadataItem) error {
	base := metadataSourceIdentityPlan{Kind: kind, Provider: "tmdb", ID: item.tmdb, State: "missing"}
	if item.tmdb != nil {
		id := *item.tmdb
		explicit, err := sourceExplicitTMDB(s, plan.Title.ID)
		if err != nil {
			return err
		}
		if explicit == float64(id) {
			base.State = "linked"
		} else {
			conflict, err := sourceIdentityProblem(s, server, item.id, plan.Title.ID, kind, id)
			if err != nil {
				return err
			}
			if conflict != "" {
				plan.refuse("conflict", conflict)
				return nil
			}
			seen, err := catalogueHas(s, `SELECT 1 FROM metadata_source_identities WHERE source='jellyfin' AND server_id=? AND item_id=? AND provider='tmdb'`, server, item.id)
			if err != nil {
				return err
			}
			base.State = "new"
			if seen {
				base.State = "recorded"
			}
		}
	}
	plan.Identity = jsjson.Some(base)
	return nil
}

func sourceSameName(s *api.Scope, titleID, kind, name string, year int64) (bool, error) {
	return catalogueHas(s, "SELECT 1 FROM titles WHERE id<>? AND kind=? AND lower(name)=lower(?) AND year=? LIMIT 1", titleID, kind, name, year)
}

func confirmedJellyfinFields(s *api.Scope, titleID string) (map[string]bool, error) {
	rows, err := scanAll(s, `SELECT DISTINCT f.value AS field FROM metadata_source_changes c, json_each(c.fields) f
		WHERE c.title_id=? AND c.source='jellyfin' AND f.type='text'`, titleID)
	if err != nil {
		return nil, err
	}
	fields := make(map[string]bool, len(rows))
	for _, row := range rows {
		if field, ok := row["field"].Text(); ok {
			fields[field] = true
		}
	}
	return fields, nil
}

func sourceProposeDetails(s *api.Scope, plan *metadataSourcePlan, item *jellyfinMetadataItem, title media.Row, kind string) error {
	locked, err := catalogueHas(s, `SELECT 1 FROM title_metadata WHERE title_id=? UNION ALL SELECT 1 FROM metadata_attachments WHERE title_id=? LIMIT 1`, plan.Title.ID, plan.Title.ID)
	if err != nil {
		return err
	}
	var confirmed map[string]bool
	if locked {
		confirmed, err = confirmedJellyfinFields(s, plan.Title.ID)
		if err != nil {
			return err
		}
		if !confirmed["name"] && !confirmed["year"] && !confirmed["overview"] && !confirmed["genres"] {
			plan.Kept = append(plan.Kept, "Name, year, overview and genres stay with this title’s TMDB identity.")
			return nil
		}
		plan.Kept = append(plan.Kept, "Details not previously confirmed from Jellyfin stay with this title’s TMDB identity.")
	}
	name, year := plan.Title.Name, plan.Title.Year
	if !locked || confirmed["name"] {
		name = item.name
	}
	if item.year != nil && (!locked || confirmed["year"]) {
		year = *item.year
	}
	if name != plan.Title.Name || year != plan.Title.Year {
		if !strings.HasPrefix(plan.Title.ID, "library-") {
			plan.Kept = append(plan.Kept, "Name and year are kept: Lantern matches new library files to this title by them.")
		} else {
			same, err := sourceSameName(s, plan.Title.ID, kind, name, year)
			if err != nil {
				return err
			}
			if same {
				plan.Kept = append(plan.Kept, "Name and year are kept: another Lantern title already has them.")
			} else {
				if name != plan.Title.Name {
					plan.Apply.Name = jsjson.Some(name)
					plan.Changes = append(plan.Changes, metadataSourceChange{"name", plan.Title.Name, name})
				}
				if year != plan.Title.Year {
					before := ""
					if plan.Title.Year != 0 {
						before = strconv.FormatInt(plan.Title.Year, 10)
					}
					plan.Apply.Year = jsjson.Some(year)
					plan.Changes = append(plan.Changes, metadataSourceChange{"year", before, strconv.FormatInt(year, 10)})
				}
			}
		}
	}
	previous := title["overview"].JS()
	if (!locked || confirmed["overview"]) && jsstring.Trim(item.overview) != "" && item.overview != previous {
		plan.Apply.Overview = jsjson.Some(item.overview)
		plan.Changes = append(plan.Changes, metadataSourceChange{"overview", previous, item.overview})
	}
	if (!locked || confirmed["genres"]) && len(item.genres) > 0 {
		genres, err := api.ParseColumn(title["genres"].JS())
		if err != nil {
			return api.ErrUnproven
		}
		stored, ok := genres.([]any)
		if !ok {
			return api.ErrUnproven
		}
		diff := len(item.genres) != len(stored)
		before := make([]string, 0, len(stored))
		for i, genre := range stored {
			if i < len(item.genres) && item.genres[i] != genre {
				diff = true
			}
			if genre == nil {
				before = append(before, "")
			} else {
				before = append(before, api.JSString(genre))
			}
		}
		if diff {
			plan.Apply.Genres = jsjson.Some(item.genres)
			plan.Changes = append(plan.Changes, metadataSourceChange{"genres", strings.Join(before, ", "), strings.Join(item.genres, ", ")})
		}
	}
	return nil
}

func sourceFileRows(s *api.Scope, path string) ([]media.Row, error) {
	return scanAll(s, `SELECT f.id,f.path,f.title_id,f.episode_id,f.library_id,t.kind FROM files f JOIN titles t ON t.id=f.title_id
		WHERE f.path=? AND f.present=1 AND f.source='library'`, path)
}

func sourcePlan(item *jellyfinMetadataItem, start int64, index int, server string) metadataSourcePlan {
	res := metadataSourcePlan{
		Ref: metadataInvalidRef(start, index), SourceName: "Unreadable Jellyfin item", State: "ready",
		Changes: []metadataSourceChange{}, Kept: []string{}, Files: []metadataSourceFile{},
		Art: metadataSourceArtPair{Poster: metadataSourceArtPlan{State: "skipped"}, Backdrop: metadataSourceArtPlan{State: "skipped"}},
	}
	if item != nil {
		res.Ref, res.JellyfinID, res.SourceYear = jellyfinMetadataRef(server, item.id), &item.id, item.year
		if item.name != "" {
			res.SourceName = item.name
		}
		res.tags = [2]string{item.poster, item.backdrop}
	}
	return res
}

func sourceCandidateRows(s *api.Scope, plan *metadataSourcePlan, kind, local string, episodes []*jellyfinMetadataItem, mapping jellyfinMetadataMapping) ([]media.Row, error) {
	if kind == "movie" {
		rows, err := sourceFileRows(s, local)
		if err != nil {
			return nil, err
		}
		switch {
		case len(rows) > 1:
			plan.refuse("conflict", "This file belongs to several Lantern titles.")
		case len(rows) == 0:
			plan.refuse("unmatched", "Lantern has no catalogued file at this path. Scan the library first.")
		}
		return rows, nil
	}
	if episodes == nil {
		plan.refuse("unavailable", "This series has more than 2000 episodes in Jellyfin and cannot be attested in one review.")
		return nil, nil
	}
	var candidates []media.Row
	for _, episode := range episodes {
		var rows []media.Row
		if path := mapping.mapPath(episode.path); path != "" {
			var err error
			rows, err = sourceFileRows(s, path)
			if err != nil {
				return nil, err
			}
		}
		switch len(rows) {
		case 0:
			plan.OtherEpisodes++
		case 1:
			candidates = append(candidates, rows[0])
		default:
			plan.refuse("conflict", "An episode file belongs to several Lantern titles.")
			return nil, nil
		}
	}
	if len(candidates) == 0 {
		plan.refuse("unmatched", "No catalogued Lantern episode file belongs to this series. Scan the library first.")
	}
	return candidates, nil
}

func (h MetadataService) planMetadataSourceItem(s *api.Scope, batch jellyfinImportBatch, p *metadataSourcePlan, item *jellyfinMetadataItem, local string, episodes []*jellyfinMetadataItem) error {
	candidates, err := sourceCandidateRows(s, p, batch.kind, local, episodes, batch.mapping)
	if err != nil || p.State != "ready" {
		return err
	}
	id, _ := candidates[0]["title_id"].Text()
	for _, f := range candidates {
		if f["title_id"].JS() != id {
			p.refuse("conflict", "Its files belong to several Lantern titles. Nothing is merged.")
			return nil
		}
	}
	for _, f := range candidates {
		if f["library_id"].JS() != batch.mapping.library.ID {
			p.refuse("unmatched", "Its files are catalogued in another Lantern library.")
			return nil
		}
	}
	for _, f := range candidates {
		if batch.kind == "movie" && (f["kind"].JS() != "movie" || f["episode_id"].Truthy()) {
			p.refuse("conflict", "Lantern catalogues this file as a series episode.")
			return nil
		}
		if batch.kind == "series" && (f["kind"].JS() != "series" || !f["episode_id"].Truthy()) {
			p.refuse("conflict", "Lantern catalogues these files as a film.")
			return nil
		}
	}
	slices.SortStableFunc(candidates, func(a, b media.Row) int {
		x, _ := a["path"].Text()
		y, _ := b["path"].Text()
		return slices.Compare(jsstring.Units(x), jsstring.Units(y))
	})
	bound := min(len(candidates), 8)
	if batch.kind == "movie" {
		bound = 1
	}
	for _, f := range candidates[:bound] {
		path, _ := f["path"].Text()
		identity, state, reason, err := h.metadataFileIdentity(s, path, batch.mapping.library.ID)
		if err != nil {
			return err
		}
		if state != "" {
			p.refuse(state, reason)
			return nil
		}
		fileID, _ := f["id"].Text()
		p.Files = append(p.Files, metadataSourceFile{fileID, path, identity})
	}
	titles, err := scanAll(s, "SELECT * FROM titles WHERE id=?", id)
	if err != nil {
		return err
	}
	if len(titles) != 1 {
		return api.Fail(409, jellyfinMetadataChanged)
	}
	title := titles[0]
	name, _ := title["name"].Text()
	p.Title = &metadataSourcePlannedTitle{ID: id, Name: name, Year: int64(api.Number(title["year"].JS()))}
	p.Art.Poster.Current, _ = title["poster"].Text()
	p.Art.Backdrop.Current, _ = title["backdrop"].Text()
	conflict, err := sourceIdentityConflict(s, batch.server.id, item.id, id, item.tmdb)
	if err != nil {
		return err
	}
	if conflict != "" {
		p.refuse("conflict", conflict)
		return nil
	}
	if batch.fields.Details {
		if err := sourceProposeDetails(s, p, item, title, batch.kind); err != nil {
			return err
		}
	}
	if yes, _ := batch.fields.Identity.Get(); yes {
		return sourceProposeIdentity(s, p, batch.server.id, batch.kind, item)
	}
	return nil
}

func sourceRemoveBatchConflicts(plans []metadataSourcePlan) {
	byIdentity := map[int64][]int{}
	byTitle := map[string][]int{}
	byName := map[string][]int{}
	for i, p := range plans {
		if identity, ok := p.Identity.Get(); ok && identity.State == "new" && p.State == "ready" {
			byIdentity[*identity.ID] = append(byIdentity[*identity.ID], i)
		}
	}
	for _, group := range byIdentity {
		if len(group) > 1 {
			for _, i := range group {
				plans[i].refuse("conflict", "Several Jellyfin items in this review report the same TMDB title. Nothing is matched.")
			}
		}
	}
	for i, p := range plans {
		if p.Title != nil && p.State == "ready" {
			byTitle[p.Title.ID] = append(byTitle[p.Title.ID], i)
		}
	}
	for _, group := range byTitle {
		if len(group) > 1 {
			for _, i := range group {
				plans[i].refuse("conflict", "Several Jellyfin items match this Lantern title. Nothing is merged.")
			}
		}
	}
	for i, p := range plans {
		name, newName := p.Apply.Name.Get()
		year, newYear := p.Apply.Year.Get()
		if p.State != "ready" || !newName && !newYear {
			continue
		}
		if !newName {
			name = p.Title.Name
		}
		if !newYear {
			year = p.Title.Year
		}
		key := jsunicode.ToLower(name) + "|" + strconv.FormatInt(year, 10)
		byName[key] = append(byName[key], i)
	}
	for _, group := range byName {
		if len(group) > 1 {
			for _, i := range group {
				p := &plans[i]
				p.Apply.Name = jsjson.Optional[string]{}
				p.Apply.Year = jsjson.Optional[int64]{}
				p.Changes = slices.DeleteFunc(p.Changes, func(c metadataSourceChange) bool { return c.Field == "name" || c.Field == "year" })
				p.Kept = append(p.Kept, "Name and year are kept: another item in this review proposes the same ones.")
			}
		}
	}
}

func (h MetadataService) planMetadataSource(r *api.Request, batch jellyfinImportBatch, page metadataSourcePage, start int64) ([]metadataSourcePlan, error) {
	out := make([]metadataSourcePlan, 0, len(page.items))
	guard := func(s *api.Scope) error { return h.sourceGuard(s, batch.config.revision) }
	for index, item := range page.items {
		p := sourcePlan(item, start, index, batch.server.id)
		switch {
		case item == nil || !item.valid:
			p.refuse("unavailable", "Jellyfin returned incomplete details for this item.")
		case item.path == "":
			p.refuse("unavailable", "Jellyfin did not report where this item’s files are.")
		default:
			local := batch.mapping.mapPath(item.path)
			if local == "" {
				p.refuse("unmatched", "Its files are outside the mapped Jellyfin library folder.")
				break
			}
			var episodes []*jellyfinMetadataItem
			if batch.kind == "series" {
				var err error
				episodes, err = batch.config.episodes(r.Context(), batch.server.id, item.id, func() error { return r.Read(guard) })
				if err != nil {
					return nil, err
				}
			}
			if err := r.Read(func(s *api.Scope) error {
				if err := guard(s); err != nil {
					return err
				}
				if err := h.planMetadataSourceItem(s, batch, &p, item, local, episodes); err != nil {
					return err
				}
				if p.Title != nil {
					basis, err := metadataNativeFacts(s, p.Title.ID, p.Files)
					if err != nil {
						return err
					}
					p.Native = &basis
				}
				return nil
			}); err != nil {
				return nil, err
			}
		}
		out = append(out, p)
	}
	sourceRemoveBatchConflicts(out)
	return out, nil
}

type metadataStagedImage struct {
	ref, slot string
	image     *metadataImageFile
}

func (h MetadataService) fetchMetadataArtwork(r *api.Request, batch jellyfinImportBatch, plans []metadataSourcePlan) ([]metadataStagedImage, error) {
	if !batch.fields.Artwork {
		return nil, nil
	}
	type job struct {
		i, k  int
		image *metadataImageFile
		err   error
	}
	var jobs []job
	for i, p := range plans {
		if p.State == "ready" {
			jobs = append(jobs, job{i: i, k: 0}, job{i: i, k: 1})
		}
	}
	var jobLock sync.Mutex
	next := 0
	var wg sync.WaitGroup
	for range min(4, len(jobs)) {
		wg.Go(func() {
			for {
				jobLock.Lock()
				index := next
				next++
				jobLock.Unlock()
				if index >= len(jobs) {
					return
				}
				j := &jobs[index]
				plan := &plans[j.i]
				slot := metadataSourceSlots[j.k]
				state, image, err := batch.config.image(r.Context(), *plan.JellyfinID, slot, plan.tags[j.k])
				if err != nil {
					j.err = err
					return
				}
				art := plan.Art.slot(slot)
				j.err = r.Read(func(s *api.Scope) error {
					if err := h.sourceGuard(s, batch.config.revision); err != nil {
						return err
					}
					if image == nil {
						art.State = state
						return nil
					}
					current, err := catalogueHas(s, "SELECT 1 FROM title_artwork WHERE title_id=? AND slot=? AND sha256=?", plan.Title.ID, slot, image.sha)
					if err != nil {
						return err
					}
					url, err := importedArtURL(plan.Title.ID, slot, image.sha)
					if err != nil {
						return err
					}
					if current && art.Current == url {
						art.State = "same"
						return nil
					}
					art.State, art.Hash, art.MIME, art.Size = "new", &image.sha, &image.mime, len(image.data)
					j.image = image
					return nil
				})
				if j.err != nil {
					return
				}
			}
		})
	}
	wg.Wait()
	out := []metadataStagedImage{}
	for _, j := range jobs {
		if j.err != nil {
			return nil, j.err
		}
		if j.image != nil {
			out = append(out, metadataStagedImage{plans[j.i].Ref, metadataSourceSlots[j.k], j.image})
		}
	}
	return out, nil
}

func sourceReviewRowError(field string) error {
	return fmt.Errorf("%w: invalid metadata review field %s", api.ErrUnproven, field)
}
