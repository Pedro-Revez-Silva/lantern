package catalogue

import (
	"database/sql"
	"errors"
	"math"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/store"
)

type DB interface {
	QueryRow(query string, args ...any) store.Row
	Query(query string, args ...any) (*sql.Rows, error)
}

type Counter struct {
	DB      DB
	Queries int
}

func (c *Counter) QueryRow(query string, args ...any) store.Row {
	c.Queries++
	return c.DB.QueryRow(query, args...)
}

func (c *Counter) Query(query string, args ...any) (*sql.Rows, error) {
	c.Queries++
	return c.DB.Query(query, args...)
}

type Model struct {
	db           *Counter
	media        *media.Resolver
	profile      api.Profile
	restricted   bool
	allowed      map[string]bool
	hidden       map[string]bool
	consolidated map[string]bool
	tables       map[string]bool
}

func NewModel(s *api.Scope, options media.Options) (*Model, error) {
	counter := &Counter{DB: s}
	restricted, allowed, err := s.LibraryAccess()
	if err != nil {
		return nil, err
	}
	m := &Model{db: counter, media: media.NewResolver(options, counter), profile: s.Profile, restricted: restricted, allowed: map[string]bool{}, tables: map[string]bool{}}
	for _, library := range allowed {
		m.allowed[library] = true
	}
	return m, nil
}

func (m *Model) Queries() int         { return m.db.Queries }
func (m *Model) FilesystemCalls() int { return m.media.FilesystemCalls() }
func (m *Model) Media() *media.Resolver {
	return m.media
}

func (m *Model) all(query string, args ...any) ([]media.Row, error) {
	rows, err := m.db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	return scan(rows)
}

func scan(rows *sql.Rows) ([]media.Row, error) {
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []media.Row
	for rows.Next() {
		values := make([]store.Value, len(columns))
		targets := make([]any, len(columns))
		for i := range values {
			targets[i] = &values[i]
		}
		if err := rows.Scan(targets...); err != nil {
			return nil, err
		}
		row := media.Row{}
		for i, column := range columns {
			row[column] = values[i]
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func (m *Model) one(query string, args ...any) (media.Row, error) {
	rows, err := m.all(query, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func (m *Model) exists(query string, args ...any) (bool, error) {
	row, err := m.one(query, args...)
	return row != nil, err
}

func (m *Model) table(name string) (bool, error) {
	return m.media.Table(name)
}

func js(row media.Row, key string) any {
	if row == nil {
		return nil
	}
	return row[key].JS()
}

func text(row media.Row, key string) string {
	if row == nil {
		return ""
	}
	value, _ := row[key].Text()
	return value
}

func truthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case float64:
		return v != 0 && !math.IsNaN(v)
	case string:
		return v != ""
	}
	return true
}

func same(a, b any) bool {
	if _, blob := a.(jsjson.Uint8Array); blob {
		return false
	}
	if _, blob := b.(jsjson.Uint8Array); blob {
		return false
	}
	return a == b
}

func (m *Model) fileAllowed(row media.Row) bool {
	if !m.restricted {
		return true
	}
	library, ok := row["library_id"].Text()
	return ok && m.allowed[library]
}

func (m *Model) fileIDAllowed(fileID any) (bool, error) {
	if !m.restricted {
		return true, nil
	}
	if !truthy(fileID) {
		return false, nil
	}
	row, err := m.one("SELECT library_id FROM files WHERE id=?", fileID)
	if err != nil || row == nil {
		return false, err
	}
	return m.fileAllowed(row), nil
}

func (m *Model) playableAllowed(p media.Playable) (bool, error) {
	if !m.restricted {
		return true, nil
	}
	if ok, err := m.fileIDAllowed(p.FileID); err != nil || !ok {
		return false, err
	}
	if p.PartsID == "" {
		return true, nil
	}
	present, err := m.table("episode_part_members")
	if err != nil {
		return false, err
	}
	var members []media.Row
	if present {
		if members, err = m.all("SELECT file_id FROM episode_part_members WHERE set_id=?", p.PartsID); err != nil {
			return false, err
		}
	}
	if len(members) == 0 {
		return false, nil
	}
	for _, member := range members {
		if ok, err := m.fileIDAllowed(js(member, "file_id")); err != nil || !ok {
			return false, err
		}
	}
	return true, nil
}

type PlayableDTO struct {
	Kind       string                  `json:"kind"`
	FileID     any                     `json:"fileId"`
	SegmentID  any                     `json:"segmentId"`
	PartsID    jsjson.Optional[string] `json:"partsId"`
	VersionKey string                  `json:"versionKey"`
	Duration   float64                 `json:"duration"`
}

func playableOf(list []media.Playable) *PlayableDTO {
	if len(list) == 0 {
		return nil
	}
	p := list[0]
	dto := &PlayableDTO{Kind: p.Kind, FileID: p.FileID, SegmentID: p.SegmentID, VersionKey: p.VersionKey, Duration: p.Duration}
	if p.PartsID != "" {
		dto.PartsID = jsjson.Some(p.PartsID)
	}
	return dto
}

type Subtitle struct {
	ID       any `json:"id"`
	Language any `json:"language"`
	Label    any `json:"label"`
}

type Episode struct {
	ID        any          `json:"id"`
	Name      any          `json:"name"`
	Season    any          `json:"season"`
	Number    any          `json:"number"`
	FileID    any          `json:"fileId"`
	Playable  *PlayableDTO `json:"playable"`
	Duration  any          `json:"duration"`
	Position  any          `json:"position"`
	Completed bool         `json:"completed"`
	Subtitles []Subtitle   `json:"subtitles"`
}

type Season struct {
	Number       float64 `json:"number"`
	Name         any     `json:"name"`
	EpisodeCount float64 `json:"episodeCount"`
	Loaded       bool    `json:"loaded"`
}

type Title struct {
	ID                   any          `json:"id"`
	Name                 any          `json:"name"`
	Kind                 any          `json:"kind"`
	Year                 any          `json:"year"`
	Overview             any          `json:"overview"`
	Genres               any          `json:"genres"`
	AgeRating            any          `json:"ageRating"`
	Duration             any          `json:"duration"`
	Poster               any          `json:"poster"`
	Backdrop             any          `json:"backdrop"`
	Available            bool         `json:"available"`
	FileID               any          `json:"fileId"`
	Playable             *PlayableDTO `json:"playable"`
	Resolution           any          `json:"resolution"`
	Requested            bool         `json:"requested"`
	PlayEpisodeID        any          `json:"playEpisodeId"`
	PlaySeason           any          `json:"playSeason"`
	PlaybackAction       string       `json:"playbackAction"`
	RequestEpisodeID     any          `json:"requestEpisodeId"`
	RequestCompleted     any          `json:"requestCompleted"`
	RequestAvailability  any          `json:"requestAvailability"`
	InList               bool         `json:"inList"`
	Favorite             bool         `json:"favorite"`
	Liked                bool         `json:"liked"`
	RecommendationSignal any          `json:"recommendationSignal"`
	Progress             float64      `json:"progress"`
	Position             any          `json:"position"`
	Completed            bool         `json:"completed"`
	Subtitles            []Subtitle   `json:"subtitles"`
	Sample               bool         `json:"sample"`
	Episodes             []Episode    `json:"episodes"`
	Seasons              []Season     `json:"seasons"`
	Metadata             any          `json:"metadata"`
	Library              string       `json:"library"`
}

func (m *Model) captions(fileID any) ([]Subtitle, error) {
	out := []Subtitle{}
	if !truthy(fileID) {
		return out, nil
	}
	rows, err := m.all("SELECT id,language,label,path FROM subtitles WHERE file_id=?", fileID)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		if m.media.Readable(text(row, "path")) {
			out = append(out, Subtitle{ID: js(row, "id"), Language: js(row, "language"), Label: js(row, "label")})
		}
	}
	migrated, err := m.migrationCaptions(fileID)
	if err != nil {
		return nil, err
	}
	return append(out, migrated...), nil
}

func (m *Model) migrationCaptions(fileID any) ([]Subtitle, error) {
	present, err := m.table("jellyfin_migrations")
	if err != nil || !present {
		return nil, err
	}
	file, err := m.one("SELECT episode_id FROM files WHERE id=?", fileID)
	if err != nil || file == nil {
		return nil, err
	}
	if episode := js(file, "episode_id"); truthy(episode) {
		split, err := m.splitEpisode(episode)
		if err != nil || split {
			return nil, err
		}
	}
	rows, err := m.all("SELECT id,origin,path,language,label FROM jellyfin_migration_subtitles WHERE file_id=? ORDER BY language,label", fileID)
	if err != nil {
		return nil, err
	}
	var out []Subtitle
	for _, row := range rows {
		if text(row, "origin") == "local" {
			actual, err := m.media.MediaPath(text(row, "path"))
			if err != nil || actual != text(row, "path") {
				continue
			}
		}
		out = append(out, Subtitle{ID: js(row, "id"), Language: js(row, "language"), Label: js(row, "label")})
	}
	return out, nil
}

func (m *Model) splitEpisode(episodeID any) (bool, error) {
	if present, err := m.table("episode_file_segments"); err != nil {
		return false, err
	} else if present {
		if found, err := m.exists("SELECT 1 one FROM episode_file_segments WHERE episode_id=? LIMIT 1", episodeID); err != nil || found {
			return found, err
		}
	}
	present, err := m.table("episode_part_sets")
	if err != nil || !present {
		return false, err
	}
	return m.exists("SELECT 1 one FROM episode_part_sets WHERE episode_id=? LIMIT 1", episodeID)
}

func episodeOf(rows []media.Row, id any) media.Row {
	for _, row := range rows {
		if same(js(row, "episode_id"), id) {
			return row
		}
	}
	return nil
}

func itemState(states []media.Row, id any) media.Row {
	for _, row := range states {
		if same(js(row, "item_id"), id) {
			return row
		}
	}
	return nil
}

func positionOf(state media.Row) any {
	if state == nil || state["position"].IsNull() {
		return float64(0)
	}
	return js(state, "position")
}

func (m *Model) Title(row media.Row) (*Title, error) {
	titleID := js(row, "id")
	series := text(row, "kind") == "series"
	files, err := m.all("SELECT rowid,* FROM files WHERE title_id=? AND present=1 ORDER BY rowid", titleID)
	if err != nil {
		return nil, err
	}
	var readable []media.Row
	for _, f := range files {
		if m.media.Readable(text(f, "path")) && m.fileAllowed(f) {
			readable = append(readable, f)
		}
	}
	var playables map[string][]media.Playable
	if series {
		if playables, err = m.media.EpisodePlayables(api.JSString(titleID), readable); err != nil {
			return nil, err
		}
		for episode, list := range playables {
			var kept []media.Playable
			for _, p := range list {
				ok, err := m.playableAllowed(p)
				if err != nil {
					return nil, err
				}
				if ok {
					kept = append(kept, p)
				}
			}
			playables[episode] = kept
		}
	}
	var whole []media.Row
	for _, f := range readable {
		allowed, err := m.media.WholeFileAllowed(text(f, "id"), text(f, "path"))
		if err != nil {
			return nil, err
		}
		if allowed {
			whole = append(whole, f)
		}
	}
	if whole, err = m.promote(titleID, whole, playables); err != nil {
		return nil, err
	}
	states, err := m.all("SELECT * FROM progress WHERE profile_id=? AND title_id=? ORDER BY activity_order DESC,updated_at DESC,rowid DESC", m.profile.ID, titleID)
	if err != nil {
		return nil, err
	}
	episodeRows, err := m.all("SELECT * FROM episodes WHERE title_id=? ORDER BY season,number", titleID)
	if err != nil {
		return nil, err
	}
	episodes := []Episode{}
	for _, ep := range episodeRows {
		id := js(ep, "id")
		file := episodeOf(whole, id)
		state := itemState(states, id)
		key, _ := ep["id"].Text()
		playable := playableOf(playables[key])
		var duration any = float64(0)
		switch {
		case playable != nil:
			duration = playable.Duration
		case file != nil && !file["duration"].IsNull():
			duration = js(file, "duration")
		}
		var fileID any
		if file != nil {
			fileID = js(file, "id")
		}
		subtitles, err := m.captions(fileID)
		if err != nil {
			return nil, err
		}
		episodes = append(episodes, Episode{
			ID: id, Name: js(ep, "name"), Season: js(ep, "season"), Number: js(ep, "number"), FileID: fileID, Playable: playable,
			Duration: duration, Position: positionOf(state), Completed: state != nil && truthy(js(state, "completed")), Subtitles: subtitles,
		})
	}
	seasons, err := m.seasons(titleID, episodes)
	if err != nil {
		return nil, err
	}
	metadata, err := m.one("SELECT provider_id,details FROM title_metadata WHERE title_id=?", titleID)
	if err != nil {
		return nil, err
	}
	interest, err := m.one("SELECT i.id,d.seasons FROM interests i LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=? AND i.withdrawn=0", m.profile.ID, titleID)
	if err != nil {
		return nil, err
	}
	var scope []any
	scoped := false
	if interest != nil && !interest["seasons"].IsNull() {
		parsed, err := api.ParseColumn(js(interest, "seasons"))
		if err != nil {
			return nil, err
		}
		if list, ok := parsed.([]any); ok {
			scope, scoped = list, true
		} else if parsed != nil {
			return nil, errors.New("catalogue: a request's season scope is not a list")
		}
	}
	activity := make([]any, len(states))
	for i, s := range states {
		activity[i] = js(s, "item_id")
	}
	var selection selected
	if interest != nil {
		selection = selectEpisode(episodes, seasons, activity, scope, scoped)
	} else {
		selection = selectEpisode(episodes, seasons, activity, nil, false)
	}
	playback := selection
	if len(states) > 0 {
		playback = selectEpisode(episodes, seasons, activity, nil, false)
	}
	var next *Episode
	if playback.episode >= 0 {
		next = &episodes[playback.episode]
	}
	var file, state media.Row
	if series {
		if next != nil {
			file, state = episodeOf(whole, next.ID), itemState(states, next.ID)
		}
	} else {
		for _, f := range whole {
			if !truthy(js(f, "episode_id")) {
				file = f
				break
			}
		}
		state = itemState(states, titleID)
	}
	var playable *PlayableDTO
	if series {
		if next != nil {
			playable = next.Playable
		}
	} else if file != nil {
		duration := api.Number(js(file, "duration"))
		if math.IsNaN(duration) {
			duration = 0
		}
		playable = &PlayableDTO{Kind: "file", FileID: js(file, "id"), VersionKey: "file:" + text(file, "id"), Duration: duration}
	}
	var duration any = float64(0)
	if series && playable != nil {
		duration = playable.Duration
	}
	if !truthy(duration) {
		duration = js(file, "duration")
		if !truthy(duration) {
			duration = js(row, "duration")
		}
	}
	available := file != nil
	if series {
		available = slices.ContainsFunc(episodes, isPlayable)
	}
	title := &Title{
		ID: titleID, Name: js(row, "name"), Kind: js(row, "kind"), Year: js(row, "year"), Overview: js(row, "overview"),
		AgeRating: js(row, "age_rating"), Duration: duration, Poster: js(row, "poster"), Backdrop: js(row, "backdrop"),
		Available: available, Playable: playable, Requested: interest != nil, Subtitles: []Subtitle{}, Episodes: episodes, Seasons: seasons,
	}
	if title.Genres, err = api.ParseColumn(js(row, "genres")); err != nil {
		return nil, err
	}
	if file != nil {
		title.FileID = js(file, "id")
		title.Resolution = js(file, "resolution")
	}
	if series {
		if next != nil {
			title.PlayEpisodeID = next.ID
		}
		title.PlaySeason = playback.season
		title.PlaybackAction = playback.action
		if interest != nil && selection.episode >= 0 {
			title.RequestEpisodeID = episodes[selection.episode].ID
		}
	} else {
		switch {
		case file == nil:
			title.PlaybackAction = "choose"
		case state != nil && truthy(js(state, "completed")):
			title.PlaybackAction = "replay"
		case state != nil && api.Number(js(state, "position")) > 0:
			title.PlaybackAction = "resume"
		default:
			title.PlaybackAction = "start"
		}
	}
	if interest != nil {
		if series {
			title.RequestCompleted = completeScope(episodes, seasons, scope, scoped)
		} else {
			title.RequestCompleted = state != nil && truthy(js(state, "completed"))
		}
		title.RequestAvailability = scopeAvailability(text(row, "kind"), episodes, available, scope, scoped, seasons)
	}
	if title.InList, err = m.exists("SELECT title_id FROM watchlist WHERE profile_id=? AND title_id=?", m.profile.ID, titleID); err != nil {
		return nil, err
	}
	if title.Favorite, err = m.exists("SELECT title_id FROM favorites WHERE profile_id=? AND title_id=?", m.profile.ID, titleID); err != nil {
		return nil, err
	}
	if title.Liked, title.RecommendationSignal, err = m.taste(titleID); err != nil {
		return nil, err
	}
	if state != nil {
		position, total := api.Number(js(state, "position")), api.Number(js(state, "duration"))
		if total > 0 {
			title.Progress = math.Min(1, position/total)
		}
	}
	title.Position = positionOf(state)
	if series {
		title.Completed = completeScope(episodes, seasons, nil, false)
	} else {
		title.Completed = state != nil && truthy(js(state, "completed"))
	}
	if title.Subtitles, err = m.captions(title.FileID); err != nil {
		return nil, err
	}
	title.Sample = truthy(js(row, "sample"))
	title.Metadata = metadataRecord(metadata)
	if title.Library, err = m.libraryState(row); err != nil {
		return nil, err
	}
	return title, nil
}

func (m *Model) taste(titleID any) (bool, any, error) {
	favourite, err := m.exists("SELECT 1 one FROM favorites WHERE profile_id=? AND title_id=?", m.profile.ID, titleID)
	if err != nil {
		return false, nil, err
	}
	row, err := m.one("SELECT signal FROM recommendation_feedback WHERE profile_id=? AND title_id=?", m.profile.ID, titleID)
	if err != nil {
		return false, nil, err
	}
	signal := js(row, "signal")
	return favourite || signal == "like", signal, nil
}

func (m *Model) seasons(titleID any, episodes []Episode) ([]Season, error) {
	stored, err := m.all("SELECT * FROM title_seasons WHERE title_id=? ORDER BY number", titleID)
	if err != nil {
		return nil, err
	}
	var numbers []float64
	seen := func(n float64) bool {
		for _, x := range numbers {
			if x == n || (math.IsNaN(x) && math.IsNaN(n)) {
				return true
			}
		}
		return false
	}
	for _, s := range stored {
		if n := api.Number(js(s, "number")); !seen(n) {
			numbers = append(numbers, n)
		}
	}
	for _, e := range episodes {
		if n := api.Number(e.Season); !seen(n) {
			numbers = append(numbers, n)
		}
	}
	slices.SortStableFunc(numbers, func(a, b float64) int {
		d := a - b
		switch {
		case d < 0:
			return -1
		case d > 0:
			return 1
		}
		return 0
	})
	out := []Season{}
	for _, number := range numbers {
		var row media.Row
		for _, s := range stored {
			if api.Number(js(s, "number")) == number {
				row = s
				break
			}
		}
		known := 0.0
		for _, e := range episodes {
			if api.Number(e.Season) == number {
				known++
			}
		}
		var name any = js(row, "name")
		if !truthy(name) {
			if number == 0 {
				name = "Specials"
			} else {
				name = "Season " + jsjson.FormatNumber(number)
			}
		}
		count := 0.0
		if row != nil && !row["episode_count"].IsNull() {
			count = api.Number(js(row, "episode_count"))
		}
		loaded := true
		if row != nil {
			loaded = truthy(js(row, "loaded")) && known >= api.Number(js(row, "episode_count"))
		}
		out = append(out, Season{Number: number, Name: name, EpisodeCount: math.Max(count, known), Loaded: loaded})
	}
	return out, nil
}

func (m *Model) libraryState(row media.Row) (string, error) {
	query := "SELECT DISTINCT episode_id FROM files WHERE title_id=? AND 1"
	args := []any{js(row, "id")}
	if m.restricted {
		encoded, err := jsjson.Marshal(m.allowedList())
		if err != nil {
			return "", err
		}
		query = "SELECT DISTINCT episode_id FROM files WHERE title_id=? AND files.library_id IN (SELECT value FROM json_each(?))"
		args = append(args, string(encoded))
	}
	files, err := m.all(query, args...)
	if err != nil {
		return "", err
	}
	if len(files) == 0 {
		return "none", nil
	}
	if text(row, "kind") != "series" {
		return "complete", nil
	}
	withFiles := map[any]bool{}
	for _, f := range files {
		if value := js(f, "episode_id"); truthy(value) {
			withFiles[value] = true
		}
	}
	catalogued, err := m.all("SELECT id,season FROM episodes WHERE title_id=? AND season>0", js(row, "id"))
	if err != nil {
		return "", err
	}
	var present []media.Row
	for _, e := range catalogued {
		if withFiles[js(e, "id")] {
			present = append(present, e)
		}
	}
	short, err := m.all("SELECT number,episode_count FROM title_seasons WHERE title_id=? AND number>0 AND episode_count>0", js(row, "id"))
	if err != nil {
		return "", err
	}
	for _, s := range short {
		count := 0.0
		for _, e := range present {
			if same(js(e, "season"), js(s, "number")) {
				count++
			}
		}
		if count < api.Number(js(s, "episode_count")) {
			return "partial", nil
		}
	}
	if len(present) > 0 && len(present) == len(catalogued) {
		return "complete", nil
	}
	return "partial", nil
}

func (m *Model) allowedList() []string {
	var list []string
	for library := range m.allowed {
		list = append(list, library)
	}
	slices.Sort(list)
	return list
}
