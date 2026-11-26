package catalogue

import (
	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type titleData struct {
	next  int
	done  map[string]bool
	rows  map[string][]media.Row
	onRow func(media.Row)
}

func newTitleData() *titleData {
	return &titleData{done: map[string]bool{}, rows: map[string][]media.Row{}}
}

type preload struct {
	titles          []string
	prepared        map[string]bool
	full            *titleData
	files           *titleData
	states          *titleData
	episodes        *titleData
	seasons         *titleData
	promotions      *titleData
	subtitles       *titleData
	migrated        *titleData
	subtitlesByFile map[string][]media.Row
	versionProgress *titleData
	segmentProgress *titleData
	migratedByFile  map[string][]media.Row
	split           *titleData
	parted          *titleData
	fileRows        map[string]media.Row
	present         map[string][]media.Row
	extras          *titleData
	splitEps        map[string]bool
	partEps         map[string]bool
	taste           *titleData
}

func indexByID(into map[string]media.Row) func(media.Row) {
	return func(row media.Row) {
		if id, ok := row["id"].Text(); ok {
			if _, seen := into[id]; !seen {
				into[id] = row
			}
		}
	}
}

func newPreload() *preload {
	p := &preload{
		prepared: map[string]bool{}, full: newTitleData(), files: newTitleData(), states: newTitleData(), episodes: newTitleData(), seasons: newTitleData(),
		promotions: newTitleData(), taste: newTitleData(), subtitles: newTitleData(), migrated: newTitleData(), subtitlesByFile: map[string][]media.Row{}, migratedByFile: map[string][]media.Row{}, versionProgress: newTitleData(), segmentProgress: newTitleData(), split: newTitleData(),
		parted: newTitleData(), fileRows: map[string]media.Row{}, present: map[string][]media.Row{}, extras: newTitleData(), splitEps: map[string]bool{}, partEps: map[string]bool{},
	}
	p.files.onRow = indexByID(p.fileRows)
	return p
}

func (m *Model) prepare(ids []string) {
	var fresh []string
	for _, id := range ids {
		if !m.load.prepared[id] {
			m.load.prepared[id] = true
			m.load.titles = append(m.load.titles, id)
			fresh = append(fresh, id)
		}
	}
	if len(fresh) > 0 {
		m.media.Prepare(fresh)
	}
}

func (m *Model) prepareCandidates(list []*candidate) {
	ids := make([]string, 0, len(list))
	for _, c := range list {
		if id, ok := js(c.row, "id").(string); ok {
			ids = append(ids, id)
		}
	}
	m.prepare(ids)
}

func (m *Model) pendingTitles(data *titleData, titleID string) []string {
	if data.done[titleID] {
		return nil
	}
	m.prepare([]string{titleID})
	ids := m.load.titles[data.next:]
	for _, id := range ids {
		data.done[id] = true
	}
	data.next = len(m.load.titles)
	return ids
}

func (m *Model) rowsOf(data *titleData, titleID any, key, query string, args ...any) ([]media.Row, error) {
	id, ok := titleID.(string)
	if !ok {
		return nil, nil
	}
	if ids := m.pendingTitles(data, id); len(ids) > 0 {
		encoded, err := jsjson.Marshal(ids)
		if err != nil {
			return nil, err
		}
		rows, err := m.all(query, bindIDs(args, string(encoded))...)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			owner, _ := row[key].Text()
			data.rows[owner] = append(data.rows[owner], row)
			if data.onRow != nil {
				data.onRow(row)
			}
		}
	}
	return data.rows[id], nil
}

type idList struct{}

func bindIDs(args []any, encoded string) []any {
	bound := make([]any, 0, len(args)+1)
	placed := false
	for _, arg := range args {
		if _, marker := arg.(idList); marker {
			bound, placed = append(bound, encoded), true
			continue
		}
		bound = append(bound, arg)
	}
	if !placed {
		bound = append(bound, encoded)
	}
	return bound
}

func first(rows []media.Row, err error) (media.Row, error) {
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

const titleSet = "(SELECT value FROM json_each(?))"

func (m *Model) presentFiles(titleID any) ([]media.Row, error) {
	key, ok := titleID.(string)
	if !ok {
		return nil, nil
	}
	if present, known := m.load.present[key]; known {
		return present, nil
	}
	files, err := m.catalogueFiles(titleID)
	if err != nil {
		return nil, err
	}
	var present []media.Row
	for _, f := range files {
		if js(f, "present") == any(float64(1)) {
			present = append(present, f)
		}
	}
	m.load.present[key] = present
	return present, nil
}

func (m *Model) progressStates(titleID any) ([]media.Row, error) {
	return m.rowsOf(m.load.states, titleID, "title_id", "SELECT * FROM progress WHERE profile_id=? AND title_id IN "+titleSet+" ORDER BY activity_order DESC,updated_at DESC,rowid DESC", m.profile.ID)
}

func (m *Model) titleEpisodes(titleID any) ([]media.Row, error) {
	return m.rowsOf(m.load.episodes, titleID, "title_id", "SELECT * FROM episodes WHERE title_id IN "+titleSet+" ORDER BY season,number")
}

func (m *Model) storedSeasons(titleID any) ([]media.Row, error) {
	return m.rowsOf(m.load.seasons, titleID, "title_id", "SELECT * FROM title_seasons WHERE title_id IN "+titleSet+" ORDER BY number")
}

func (m *Model) titleExtras(titleID any) (media.Row, error) {
	return first(m.rowsOf(m.load.extras, titleID, "title_id", `SELECT j.value title_id,m.title_id metadata_title,m.provider_id,m.details,i.id interest_id,d.seasons
    FROM json_each(?) j LEFT JOIN title_metadata m ON m.title_id=j.value
    LEFT JOIN interests i ON i.profile_id=? AND i.title_id=j.value AND i.withdrawn=0
    LEFT JOIN request_decisions d ON d.interest_id=i.id`, idList{}, m.profile.ID))
}

func (m *Model) titleMetadata(titleID any) (media.Row, error) {
	extras, err := m.titleExtras(titleID)
	if err != nil || extras == nil || extras["metadata_title"].IsNull() {
		return nil, err
	}
	return media.Row{"provider_id": extras["provider_id"], "details": extras["details"]}, nil
}

func (m *Model) titleInterest(titleID any) (media.Row, error) {
	extras, err := m.titleExtras(titleID)
	if err != nil || extras == nil || extras["interest_id"].IsNull() {
		return nil, err
	}
	return media.Row{"id": extras["interest_id"], "seasons": extras["seasons"]}, nil
}

func (m *Model) catalogueFiles(titleID any) ([]media.Row, error) {
	return m.rowsOf(m.load.files, titleID, "title_id", "SELECT rowid,* FROM files WHERE title_id IN "+titleSet+" ORDER BY rowid")
}

func (m *Model) heldEpisodes(titleID any) ([]media.Row, error) {
	files, err := m.catalogueFiles(titleID)
	if err != nil {
		return nil, err
	}
	seen := map[any]bool{}
	var out []media.Row
	for _, f := range files {
		if m.restricted {
			library, ok := f["library_id"].Text()
			if !ok || !m.allowed[library] {
				continue
			}
		}
		episode := js(f, "episode_id")
		if _, blob := episode.(jsjson.Uint8Array); blob {
			out = append(out, f)
			continue
		}
		if !seen[episode] {
			seen[episode] = true
			out = append(out, f)
		}
	}
	return out, nil
}

func sqlPositive(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case float64:
		return v > 0
	}
	return true
}

func (m *Model) numberedEpisodes(titleID any) ([]media.Row, error) {
	episodes, err := m.titleEpisodes(titleID)
	if err != nil {
		return nil, err
	}
	var out []media.Row
	for _, e := range episodes {
		if sqlPositive(js(e, "season")) {
			out = append(out, e)
		}
	}
	return out, nil
}

func (m *Model) countedSeasons(titleID any) ([]media.Row, error) {
	seasons, err := m.storedSeasons(titleID)
	if err != nil {
		return nil, err
	}
	var out []media.Row
	for _, s := range seasons {
		if sqlPositive(js(s, "number")) && sqlPositive(js(s, "episode_count")) {
			out = append(out, s)
		}
	}
	return out, nil
}

func (m *Model) titlePromotions(titleID any) ([]media.Row, error) {
	return m.rowsOf(m.load.promotions, titleID, "title_id", "SELECT * FROM media_default_promotions WHERE title_id IN "+titleSet+" ORDER BY at DESC,rowid DESC")
}

func (m *Model) byFile(index map[string][]media.Row, data *titleData, titleID, fileID any, query string) ([]media.Row, error) {
	title := api.JSString(titleID)
	if _, built := index[title]; !built {
		rows, err := m.rowsOf(data, titleID, "title_id", query)
		if err != nil {
			return nil, err
		}
		index[title] = nil
		for _, row := range rows {
			key := title + "\x00" + api.JSString(js(row, "file_id"))
			index[key] = append(index[key], row)
		}
	}
	if fileID == nil {
		return nil, nil
	}
	return index[title+"\x00"+api.JSString(fileID)], nil
}

func (m *Model) fileSubtitles(titleID, fileID any) ([]media.Row, error) {
	return m.byFile(m.load.subtitlesByFile, m.load.subtitles, titleID, fileID, "SELECT f.title_id,s.file_id,s.id,s.language,s.label,s.path FROM subtitles s JOIN files f ON f.id=s.file_id WHERE f.title_id IN "+titleSet+" AND f.present=1 ORDER BY s.path")
}

func (m *Model) fileLibrary(titleID, fileID any) (media.Row, error) {
	if _, err := m.catalogueFiles(titleID); err != nil {
		return nil, err
	}
	if id, ok := fileID.(string); ok {
		if row, found := m.load.fileRows[id]; found {
			return row, nil
		}
	}
	return m.one("SELECT library_id FROM files WHERE id=?", fileID)
}

func (m *Model) tasteOf(titleID any) (bool, bool, any, error) {
	rows, err := m.rowsOf(m.load.taste, titleID, "title_id", `SELECT 'watchlist' source,title_id,NULL signal FROM watchlist WHERE profile_id=? AND title_id IN `+titleSet+`
    UNION ALL SELECT 'favorites',title_id,NULL FROM favorites WHERE profile_id=? AND title_id IN `+titleSet+`
    UNION ALL SELECT 'feedback',title_id,signal FROM recommendation_feedback WHERE profile_id=? AND title_id IN `+titleSet, m.profile.ID, idList{}, m.profile.ID, idList{}, m.profile.ID, idList{})
	if err != nil {
		return false, false, nil, err
	}
	listed, favourite := false, false
	var signal any
	signalled := false
	for _, row := range rows {
		switch text(row, "source") {
		case "watchlist":
			listed = true
		case "favorites":
			favourite = true
		default:
			if !signalled {
				signal, signalled = js(row, "signal"), true
			}
		}
	}
	return listed, favourite, signal, nil
}

func (m *Model) fileRow(titleID, fileID any) (media.Row, error) {
	if _, err := m.catalogueFiles(titleID); err != nil {
		return nil, err
	}
	if id, ok := fileID.(string); ok {
		if row, found := m.load.fileRows[id]; found {
			return row, nil
		}
	}
	return m.one("SELECT episode_id FROM files WHERE id=?", fileID)
}

func (m *Model) migrationSubtitles(titleID, fileID any) ([]media.Row, error) {
	return m.byFile(m.load.migratedByFile, m.load.migrated, titleID, fileID, "SELECT f.title_id,j.file_id,j.id,j.origin,j.path,j.language,j.label FROM jellyfin_migration_subtitles j JOIN files f ON f.id=j.file_id WHERE f.title_id IN "+titleSet+" AND f.present=1 ORDER BY j.language,j.label,j.rowid")
}

func (m *Model) episodeListed(data *titleData, titleID, episodeID any, table string) (bool, error) {
	listed := m.load.splitEps
	if data == m.load.parted {
		listed = m.load.partEps
	}
	rows, err := m.rowsOf(data, titleID, "title_id", "SELECT DISTINCT f.title_id,x.episode_id FROM "+table+" x JOIN files f ON f.episode_id=x.episode_id WHERE f.title_id IN "+titleSet+" AND f.present=1")
	if err != nil {
		return false, err
	}
	for _, row := range rows {
		if id, ok := row["episode_id"].Text(); ok {
			listed[id] = true
		}
	}
	if id, ok := episodeID.(string); ok {
		return listed[id], nil
	}
	return m.exists("SELECT 1 one FROM "+table+" WHERE episode_id=? LIMIT 1", episodeID)
}

func (m *Model) fullRow(row media.Row) (media.Row, error) {
	found, err := first(m.rowsOf(m.load.full, js(row, "id"), "id", "SELECT * FROM titles WHERE id IN "+titleSet))
	if err != nil || found == nil {
		return row, err
	}
	return found, nil
}

func (m *Model) Prepare(ids []string) {
	m.prepare(ids)
}

func (m *Model) Rows(query string, args ...any) ([]media.Row, error) {
	return m.all(query, args...)
}

func (m *Model) TitlesOf(rows []media.Row) ([]*Title, error) {
	ids := make([]string, 0, len(rows))
	for _, row := range rows {
		if id, ok := row["id"].Text(); ok {
			ids = append(ids, id)
		}
	}
	m.prepare(ids)
	titles := []*Title{}
	for _, row := range rows {
		title, err := m.Title(row)
		if err != nil {
			return nil, err
		}
		titles = append(titles, title)
	}
	return titles, nil
}

func (m *Model) Restricted() (bool, []string) {
	return m.restricted, m.allowedList()
}
