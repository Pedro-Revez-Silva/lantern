package routes

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

var consolidationIdentifier = regexp.MustCompile(`^[a-z0-9_]+$`)
var consolidationHistoryTable = regexp.MustCompile(`(_changes|_events|_audit|_previews|_corrections|_conversions|_snapshots)$|^(jellyfin_migration_|seerr_migrations?$|seerr_migration_|seerr_request_imports$|history_imports?$)`)
var consolidationSeason = regexp.MustCompile(`^(.+):(0|[1-9][0-9]{0,3})$`)
var consolidationLikeEscape = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")

var consolidationSeriesProgress = []consolidationMoveTable{
	{table: "progress", column: "item_id"},
	{table: "viewing_sessions", column: "item_id"},
	{table: "media_version_progress", column: "item_id"},
}

var consolidationExcludedTables = map[string]bool{
	"title_consolidations": true, "title_redirects": true, "titles": true, "episodes": true, "files": true,
	"title_artwork": true, "title_overrides": true, "title_seasons": true, "title_metadata": true, "jellyfin_compat_aliases": true,
	"history_import_entries": true, "series_matching_audit": true, "identity_events": true, "metadata_source_links": true,
	"metadata_source_identities": true, "source_episode_attachments": true, "seerr_watchlist_items": true,
}

type consolidationSchema struct {
	q       *api.Scope
	tables  map[string]bool
	order   []string
	columns map[string][]store.Column
}

func newConsolidationSchema(q *api.Scope) (*consolidationSchema, error) {
	rows, err := scanRows(q, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
	if err != nil {
		return nil, err
	}
	s := &consolidationSchema{q: q, tables: map[string]bool{}, columns: map[string][]store.Column{}}
	for _, row := range rows {
		table := scanText(row, "name")
		s.tables[table] = true
		s.order = append(s.order, table)
	}
	return s, nil
}

func (s *consolidationSchema) table(table string) ([]store.Column, error) {
	if meta, known := s.columns[table]; known {
		return meta, nil
	}
	meta, err := s.q.TableInfo(table)
	if err == nil {
		s.columns[table] = meta
	}
	return meta, err
}

type consolidationRow struct {
	data   media.Row
	object *jsjson.Object
}

func consolidationRows(q recordingQueries, query string, args ...any) ([]consolidationRow, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	fields, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := make([]consolidationRow, 0)
	for rows.Next() {
		values := make([]store.Value, len(fields))
		targets := make([]any, len(fields))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		row := consolidationRow{media.Row{}, jsjson.NewObject()}
		for i, key := range fields {
			row.object.Set(key, values[i].JS())
			row.data[key] = values[i]
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func consolidationObjects(rows []consolidationRow) []*jsjson.Object {
	objects := make([]*jsjson.Object, 0, len(rows))
	for _, row := range rows {
		objects = append(objects, row.object)
	}
	return objects
}

func (s *consolidationSchema) load(id any) (consolidationRow, error) {
	rows, err := consolidationRows(s.q, "SELECT * FROM titles WHERE id=? AND id NOT LIKE 'demo-%'", id)
	if err != nil || len(rows) == 0 {
		return consolidationRow{}, err
	}
	return rows[0], nil
}

func (s *consolidationSchema) titleFacts(row media.Row) (consolidationTitle, error) {
	id := scanText(row, "id")
	fact := consolidationTitle{ID: id, Name: scanText(row, "name"), Year: api.Number(row["year"].JS()), AgeRating: row["age_rating"].JS()}
	var err error
	fact.Episodes, err = bindingCount(s.q, "SELECT COUNT(*) n FROM episodes WHERE title_id=?", id)
	if err != nil {
		return fact, err
	}
	fact.Files, err = bindingCount(s.q, "SELECT COUNT(*) n FROM files WHERE title_id=?", id)
	return fact, err
}

func compileConsolidation(q *api.Scope, input consolidationInput) (*consolidationPlan, error) {
	s, err := newConsolidationSchema(q)
	if err != nil {
		return nil, err
	}
	survivor, err := s.load(input.survivor)
	if err != nil {
		return nil, err
	}
	if survivor.data == nil {
		return nil, api.Fail(404, "The surviving title is not available.")
	}
	plan := &consolidationPlan{Absorbed: []consolidationTitle{}, Episodes: []consolidationEpisode{}, Moves: []consolidationMove{}, Merged: []consolidationMove{},
		Conflicts: []consolidationWarning{}, Warnings: []consolidationWarning{}}
	plan.Survivor, err = s.titleFacts(survivor.data)
	if err != nil {
		return nil, err
	}
	rows := []media.Row{survivor.data}
	for _, id := range input.absorbed {
		if id == input.survivor {
			continue
		}
		absorbed, err := s.load(id)
		if err != nil {
			return nil, err
		}
		if absorbed.data == nil {
			return nil, api.Fail(404, "A title to consolidate is not available.")
		}
		facts, err := s.titleFacts(absorbed.data)
		if err != nil {
			return nil, err
		}
		plan.Absorbed = append(plan.Absorbed, facts)
		plan.originals = append(plan.originals, absorbed.object)
		rows = append(rows, absorbed.data)
	}
	for _, row := range rows {
		id, name := scanText(row, "id"), scanText(row, "name")
		if scanText(row, "kind") != "series" {
			plan.refuse("not-series", id, name+" is not a series. Only series are consolidated.")
		}
		if row["sample"].Truthy() {
			plan.refuse("unavailable", id, name+" is a sample title and cannot be consolidated.")
		}
		redirect, err := firstRow(q, "SELECT title_id FROM title_redirects WHERE old_id=?", id)
		if err != nil {
			return nil, err
		}
		if redirect != nil && (id == input.survivor || scanText(redirect, "title_id") != input.survivor) {
			plan.refuse("already-consolidated", id, name+" was already consolidated into another title.")
		}
	}
	if slices.Contains(input.absorbed, any(input.survivor)) || len(plan.Absorbed) == 0 {
		plan.refuse("same-title", input.survivor, "The surviving title cannot also be consolidated into itself.")
	}
	if s.tables["jellyfin_migrations"] {
		active, err := firstRow(q, "SELECT 1 FROM jellyfin_migrations WHERE state IN ('inventory','applying')")
		if err != nil {
			return nil, err
		}
		if active != nil {
			plan.refuse("migration-running", nil, "A Jellyfin migration is reading or applying. Wait for it to finish, then review again.")
		}
	}
	if err := s.episodes(plan); err != nil {
		return nil, err
	}
	ids := consolidationIDs(plan.Absorbed)
	group := append([]any{input.survivor}, ids...)
	if err := s.libraries(plan, group); err != nil {
		return nil, err
	}
	for _, row := range rows[1:] {
		if err := s.titleConflicts(plan, survivor.data, row); err != nil {
			return nil, err
		}
	}
	if err := s.groupConflicts(plan, group); err != nil {
		return nil, err
	}
	if err := s.moves(plan, ids); err != nil {
		return nil, err
	}
	evidence, err := s.evidence(group, ids)
	if err != nil {
		return nil, err
	}
	digest, err := jsjson.Marshal(bindingObject("survivor", plan.Survivor, "absorbed", plan.Absorbed, "episodes", plan.Episodes,
		"moves", plan.Moves, "merged", plan.Merged, "evidence", evidence,
		"conflicts", consolidationWarningKeys(plan.Conflicts), "warnings", consolidationWarningKeys(plan.Warnings)))
	if err != nil {
		return nil, err
	}
	plan.Digest, plan.CanConfirm = digestText(string(digest)), len(plan.Conflicts) == 0
	return plan, nil
}

func consolidationWarningKeys(warnings []consolidationWarning) [][]any {
	keys := make([][]any, 0, len(warnings))
	for _, warning := range warnings {
		keys = append(keys, []any{warning.Code, warning.Title})
	}
	return keys
}

func (s *consolidationSchema) episodes(plan *consolidationPlan) error {
	rows, err := scanRows(s.q, "SELECT season,number FROM episodes WHERE title_id=?", plan.Survivor.ID)
	if err != nil {
		return err
	}
	coordinates := map[[2]int]string{}
	for _, row := range rows {
		coordinates[[2]int{scanInt(row, "season"), scanInt(row, "number")}] = plan.Survivor.Name
	}
	for _, title := range plan.Absorbed {
		rows, err := scanRows(s.q, `SELECT e.*,(SELECT COUNT(*) FROM files f WHERE f.episode_id=e.id) files
			FROM episodes e WHERE e.title_id=? ORDER BY season,number`, title.ID)
		if err != nil {
			return err
		}
		for _, row := range rows {
			key := [2]int{scanInt(row, "season"), scanInt(row, "number")}
			if holder := coordinates[key]; holder != "" {
				plan.refuse("coordinate-collision", title.ID, fmt.Sprintf("Season %d episode %d exists in both %s and %s. Move that file to one episode with “Correct a file's catalogue item”, then review again.", key[0], key[1], holder, title.Name))
			} else {
				coordinates[key] = title.Name
			}
			plan.Episodes = append(plan.Episodes, consolidationEpisode{row["id"].JS(), title.ID, row["season"].JS(), row["number"].JS(),
				row["name"].JS(), scanInt(row, "files")})
		}
	}
	return nil
}

func (s *consolidationSchema) libraries(plan *consolidationPlan, group []any) error {
	rows, err := scanRows(s.q, "SELECT DISTINCT COALESCE(library_id,'') library FROM files WHERE title_id IN ("+consolidationMarks(group)+")", group...)
	if err != nil {
		return err
	}
	if len(rows) > 1 || len(rows) == 1 && scanText(rows[0], "library") == "" {
		plan.refuse("mixed-libraries", nil, "These titles keep files in different Lantern libraries, or in none. Consolidating them could show one library’s episodes to people limited to another, so nothing is consolidated.")
	}
	return nil
}

func consolidationIdentity(row media.Row) (*jsjson.Object, error) {
	value := scanText(row, "external_ids")
	if value == "" {
		return jsjson.NewObject(), nil
	}
	raw, err := jsjson.Parse(value)
	object, ok := raw.(*jsjson.Object)
	if err != nil || !ok {
		return nil, api.ErrUnproven
	}
	return object, nil
}

func (s *consolidationSchema) titleConflicts(plan *consolidationPlan, survivor, row media.Row) error {
	id, name := scanText(row, "id"), scanText(row, "name")
	rating, oldRating := row["age_rating"].JS(), survivor["age_rating"].JS()
	survivorName := scanText(survivor, "name")
	consolidationRating(plan, id, name, survivorName, rating, oldRating)
	if err := s.providerConflicts(plan, row, survivor); err != nil {
		return err
	}
	for _, ref := range consolidationRefusals {
		if !s.tables[ref.table] {
			continue
		}
		values := make([]any, strings.Count(ref.where, "?"))
		for i := range values {
			values[i] = id
		}
		count, err := bindingCount(s.q, "SELECT COUNT(*) n FROM "+ref.table+" WHERE "+ref.where, values...)
		if err != nil {
			return err
		}
		if count > 0 {
			plan.refuse("live-binding", id, name+" has "+ref.label+". Finish or remove it before consolidating.")
		}
	}
	if scanText(row, "kind") != "series" {
		return nil
	}
	for _, progress := range consolidationSeriesProgress {
		if s.tables[progress.table] {
			count, err := bindingCount(s.q, "SELECT COUNT(*) n FROM "+progress.table+" WHERE "+progress.column+"=?", id)
			if err != nil {
				return err
			}
			if count > 0 {
				plan.refuse("series-level-progress", id, name+" has progress recorded for the series itself rather than an episode.")
			}
		}
	}
	return s.unknownReferences(plan, id, name)
}

func consolidationRating(plan *consolidationPlan, id, name, survivor string, rating, survivorRating any) {
	newRating := api.JSString(survivorRating)
	switch {
	case rating != nil && survivorRating != nil && api.Number(rating) > api.Number(survivorRating):
		plan.refuse("stricter-classification", id, fmt.Sprintf("%s is classified %s+, stricter than %s (%s+). Raise %s's classification first, so nobody gains access.",
			name, api.JSString(rating), survivor, newRating, survivor))
	case rating == nil && survivorRating != nil:
		plan.warn("classification-applies", id, fmt.Sprintf("%s has no age classification. Its episodes will use %s's %s+ and become visible to profiles allowed %s+.", name, survivor, newRating, newRating))
	case rating != nil && (survivorRating == nil || api.Number(rating) < api.Number(survivorRating)):
		classification := newRating + "+ classification"
		if survivorRating == nil {
			classification = "missing classification and be hidden from age-limited profiles"
		}
		plan.warn("becomes-stricter", id, fmt.Sprintf("%s's episodes will use %s's %s.", name, survivor, classification))
	}
}

func (s *consolidationSchema) providerConflicts(plan *consolidationPlan, row, survivor media.Row) error {
	identity, err := consolidationIdentity(row)
	if err != nil {
		return err
	}
	survivorIdentity, err := consolidationIdentity(survivor)
	if err != nil {
		return err
	}
	differs := slices.ContainsFunc(identity.Keys(), func(key string) bool {
		current, _ := identity.Get(key)
		old, there := survivorIdentity.Get(key)
		return !there || !numberingEqual(current, old)
	})
	id, name := scanText(row, "id"), scanText(row, "name")
	for _, table := range []string{"title_metadata", "metadata_source_identities"} {
		if !differs && s.tables[table] {
			count, err := bindingCount(s.q, "SELECT COUNT(*) n FROM "+table+" WHERE title_id=?", id)
			if err != nil {
				return err
			}
			differs = count > 0
		}
	}
	if differs {
		plan.refuse("provider-identity", id, name+" is linked to a metadata provider. Choose it as the surviving title, or consolidate it separately, so no provider link is lost.")
	}
	if s.tables["metadata_source_links"] {
		count, err := bindingCount(s.q, "SELECT COUNT(*) n FROM metadata_source_links WHERE title_id=?", id)
		if err != nil {
			return err
		}
		if count > 0 {
			plan.refuse("provider-identity", id, name+" holds metadata imported from Jellyfin, which Lantern keeps unchanged. Choose it as the surviving title, or consolidate it separately.")
		}
	}
	if s.tables["seerr_imported_titles"] {
		count, err := bindingCount(s.q, "SELECT COUNT(DISTINCT title_id) n FROM seerr_imported_titles WHERE title_id IN (?,?)", id, survivor["id"].JS())
		if err != nil {
			return err
		}
		if count == 2 {
			plan.refuse("provider-identity", id, name+" and "+scanText(survivor, "name")+" are each linked to a different Seerr title.")
		}
	}
	return nil
}

func consolidationReferenceColumn(table, column string) bool {
	for _, move := range consolidationMoves {
		if move.table == table && move.column == column {
			return false
		}
	}
	for _, merge := range consolidationMerges {
		if merge.table == table && column == "title_id" {
			return false
		}
	}
	for _, move := range consolidationSeriesProgress {
		if move.table == table && move.column == column {
			return false
		}
	}
	return true
}

func (s *consolidationSchema) unknownReferences(plan *consolidationPlan, id, name string) error {
	for _, table := range s.order {
		if consolidationExcludedTables[table] || consolidationHistoryTable.MatchString(table) || !consolidationIdentifier.MatchString(table) ||
			slices.ContainsFunc(consolidationRefusals, func(entry consolidationRefusalTable) bool { return table == entry.table }) {
			continue
		}
		columns, err := s.table(table)
		if err != nil {
			return err
		}
		checks := []string{}
		var args []any
		for _, column := range columns {
			if !consolidationIdentifier.MatchString(column.Name) || column.Type != "" && !strings.EqualFold(column.Type, "TEXT") || !consolidationReferenceColumn(table, column.Name) {
				continue
			}
			checks = append(checks, column.Name+"=? OR "+column.Name+" LIKE ? ESCAPE '\\'")
			args = append(args, id, consolidationLikeEscape.Replace(id)+":%")
		}
		if len(checks) == 0 {
			continue
		}
		link, err := firstRow(s.q, "SELECT 1 FROM "+table+" WHERE "+strings.Join(checks, " OR ")+" LIMIT 1", args...)
		if err != nil {
			return err
		}
		if link != nil {
			plan.refuse("unknown-reference", id, name+" is still used by "+table+". Lantern does not know how to move it, so nothing is consolidated.")
		}
	}
	return nil
}

func (s *consolidationSchema) groupConflicts(plan *consolidationPlan, group []any) error {
	marks := consolidationMarks(group)
	differ, err := bindingCount(s.q, "SELECT COUNT(*) n FROM (SELECT profile_id FROM recommendation_feedback WHERE title_id IN ("+marks+") GROUP BY profile_id HAVING COUNT(DISTINCT signal)>1)", group...)
	if err != nil {
		return err
	}
	if differ > 0 {
		plan.refuse("differing-feedback", nil, "A profile liked or hid these titles differently. Make their likes and hides agree first.")
	}
	requests, err := bindingCount(s.q, "SELECT COUNT(*) n FROM (SELECT profile_id FROM interests WHERE title_id IN ("+marks+") GROUP BY profile_id HAVING COUNT(*)>1)", group...)
	if err != nil {
		return err
	}
	if requests > 0 {
		plan.refuse("duplicate-request", nil, "A profile has requests for more than one of these titles. Withdraw the extra requests first.")
	}
	return nil
}

func (m consolidationMoveTable) filter(marks string) string {
	where := m.column + " IN (" + marks + ")"
	if m.extra != "" {
		where += " AND " + m.extra
	}
	return where
}

func (s *consolidationSchema) moves(plan *consolidationPlan, ids []any) error {
	files := 0
	for _, title := range plan.Absorbed {
		files += title.Files
	}
	plan.Moves = append(plan.Moves, consolidationMove{"episodes", len(plan.Episodes)}, consolidationMove{"media files", files})
	if len(ids) == 0 {
		return nil
	}
	marks := consolidationMarks(ids)
	for _, move := range consolidationMoves {
		if !s.tables[move.table] {
			continue
		}
		count, err := bindingCount(s.q, "SELECT COUNT(*) n FROM "+move.table+" WHERE "+move.filter(marks), ids...)
		if err != nil {
			return err
		}
		if count > 0 {
			plan.Moves = append(plan.Moves, consolidationMove{move.label, count})
		}
	}
	for _, merge := range consolidationMerges {
		if !s.tables[merge.table] {
			continue
		}
		all, err := bindingCount(s.q, "SELECT COUNT(*) n FROM "+merge.table+" WHERE title_id IN ("+marks+")", ids...)
		if err != nil {
			return err
		}
		kept, err := bindingCount(s.q, "SELECT COUNT(DISTINCT "+merge.key+") n FROM "+merge.table+" WHERE title_id IN ("+marks+
			") AND "+merge.key+" NOT IN (SELECT "+merge.key+" FROM "+merge.table+" WHERE title_id=?)", append(slices.Clone(ids), plan.Survivor.ID)...)
		if err != nil {
			return err
		}
		if kept > 0 {
			plan.Moves = append(plan.Moves, consolidationMove{merge.label, kept})
		}
		if all > kept {
			plan.Merged = append(plan.Merged, consolidationMove{merge.label, all - kept})
		}
	}
	seasons, err := s.seasonLinks(ids)
	if len(seasons) > 0 {
		plan.Moves = append(plan.Moves, consolidationMove{"Jellyfin season links", len(seasons)})
	}
	return err
}

func (s *consolidationSchema) seasonLinks(ids []any) ([]consolidationRow, error) {
	result := []consolidationRow{}
	if !s.tables["external_identities"] {
		return result, nil
	}
	for _, id := range ids {
		rows, err := consolidationRows(s.q, `SELECT source,server_id,kind,external_id,native_id original FROM external_identities
			WHERE kind='season' AND native_id LIKE ? ESCAPE '\' ORDER BY source,server_id,external_id`, consolidationLikeEscape.Replace(api.JSString(id))+":%")
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			match := consolidationSeason.FindStringSubmatch(scanText(row.data, "original"))
			if match != nil && match[1] == id {
				result = append(result, row)
			}
		}
	}
	return result, nil
}

func (s *consolidationSchema) journal(move consolidationMoveTable, ids []any) ([]consolidationRow, error) {
	columns, err := s.table(move.table)
	if err != nil {
		return nil, err
	}
	keys := slices.DeleteFunc(slices.Clone(columns), func(c store.Column) bool { return c.PrimaryKey <= 0 })
	slices.SortFunc(keys, func(a, b store.Column) int { return cmp.Compare(a.PrimaryKey, b.PrimaryKey) })
	names := []string{}
	for _, key := range keys {
		if !consolidationIdentifier.MatchString(key.Name) {
			return nil, api.ErrUnproven
		}
		names = append(names, key.Name)
	}
	if len(names) == 0 {
		names = append(names, "rowid")
	}
	selection := strings.Join(names, ",")
	return consolidationRows(s.q, "SELECT "+selection+","+move.column+" original FROM "+move.table+
		" WHERE "+move.filter(consolidationMarks(ids))+" ORDER BY "+selection, ids...)
}

func (s *consolidationSchema) evidence(group, ids []any) (*jsjson.Object, error) {
	marks := consolidationMarks(group)
	files, err := consolidationRows(s.q, `SELECT f.id,f.title_id,f.episode_id,f.path,f.present,f.library_id
		FROM files f WHERE f.title_id IN (`+marks+") ORDER BY f.id", group...)
	if err != nil {
		return nil, err
	}
	identities, err := consolidationRows(s.q, `SELECT c.* FROM catalogued_file_identities c JOIN files f ON f.id=c.file_id
		WHERE f.title_id IN (`+marks+") ORDER BY c.file_id,c.path,c.device,c.inode,c.size,c.mtime", group...)
	if err != nil {
		return nil, err
	}
	journal := jsjson.NewObject()
	for _, move := range consolidationMoves {
		if len(ids) == 0 || !s.tables[move.table] {
			continue
		}
		rows, err := s.journal(move, ids)
		if err != nil {
			return nil, err
		}
		journal.Set(move.table, consolidationObjects(rows))
	}
	for _, merge := range consolidationMerges {
		if !s.tables[merge.table] {
			continue
		}
		rows, err := s.journal(consolidationMoveTable{table: merge.table, column: "title_id"}, group)
		if err != nil {
			return nil, err
		}
		journal.Set(merge.table, consolidationObjects(rows))
	}
	seasons, err := s.seasonLinks(ids)
	if err != nil {
		return nil, err
	}
	return bindingObject("files", consolidationObjects(files), "identities", consolidationObjects(identities), "rows", journal,
		"seasons", consolidationObjects(seasons)), nil
}
