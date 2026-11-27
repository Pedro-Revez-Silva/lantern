package routes

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"math"
	"net/url"
	"regexp"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/store"
	"lantern/internal/vod"
)

const (
	wrongVersionItem      = "This version is not available for this title or episode."
	joinedVersionRequired = "This episode is joined from separate files. Update Lantern on this device to play it as one episode."
	wrongVersionHistory   = "This viewing session belongs to another version."
	wrongSegmentGrant     = "This episode range progress needs the playback that opened it. Reopen playback."
	wrongPartsGrant       = "This episode’s progress needs the playback that opened it. Reopen playback."
)

var (
	versionIDGrammar      = regexp.MustCompile(`^[a-f0-9]{32}$`)
	versionGrantGrammar   = regexp.MustCompile(`^[a-f0-9]{48}$`)
	versionHistoryGrammar = regexp.MustCompile(`^[a-zA-Z0-9:_-]{16,100}$`)
)

var versionProgressFields = []api.Field{
	{Name: "itemId", Check: api.Text(api.Length(1, 100))},
	{Name: "fileId", Check: api.Text(api.Length(1, 100))},
	{Name: "position", Check: finiteBetween(0, 1000000)},
	{Name: "duration", Check: func(value any) (any, bool) {
		number, ok := value.(float64)
		return number, ok && number > 0 && number <= 1000000
	}},
	{Name: "completed", Check: api.Boolean()},
	{Name: "sessionKey", Check: api.Text(api.Matches(versionHistoryGrammar)), Optional: true},
	{Name: "segmentId", Check: api.Nullable(api.Text(api.Matches(versionIDGrammar))), Optional: true},
	{Name: "partsId", Check: api.Nullable(api.Text(api.Matches(versionIDGrammar))), Optional: true},
	{Name: "grant", Check: api.Text(api.Matches(versionGrantGrammar)), Optional: true},
}

var versionProgressTables = []store.Table{
	{Name: "media_version_progress", Columns: []string{"profile_id", "file_id", "title_id", "item_id", "position", "duration", "completed", "progress_order", "updated_at"}},
	{Name: "episode_segment_grants", Columns: []string{"token_hash", "profile_id", "device", "segment_id", "file_id", "title_id", "item_id", "timeline_digest", "expires_at"}},
	{Name: "episode_part_grants", Columns: []string{"token_hash", "profile_id", "device", "set_id", "title_id", "item_id", "timeline_digest", "expires_at"}},
	{Name: "episode_segment_progress", Columns: []string{"profile_id", "segment_id", "title_id", "item_id", "position", "duration", "completed", "progress_order", "updated_at"}},
	{Name: "episode_part_progress", Columns: []string{"profile_id", "set_id", "title_id", "item_id", "position", "duration", "completed", "progress_order", "updated_at"}},
	{Name: "episode_segment_viewings", Columns: []string{"profile_id", "session_key", "segment_id", "title_id", "item_id", "at"}},
	{Name: "episode_part_viewings", Columns: []string{"profile_id", "session_key", "set_id", "title_id", "item_id", "at"}},
	{Name: "combined_episode_sets", Columns: []string{"id", "file_id", "timeline", "timeline_digest"}},
	{Name: "episode_file_segments", Columns: []string{"id", "set_id", "title_id", "episode_id", "first_frame", "end_frame"}},
	{Name: "episode_part_sets", Columns: []string{"id", "title_id", "episode_id", "timeline", "timeline_digest"}},
	{Name: "episode_part_members", Columns: []string{"set_id", "file_id", "ordinal"}},
	{Name: "progress", Columns: []string{"profile_id", "item_id", "title_id", "position", "duration", "completed", "activity_order", "updated_at"}},
	{Name: "viewing_sessions", Columns: []string{"id", "profile_id", "session_key", "title_id", "item_id", "source", "position", "duration", "completed", "updated_at"}},
}

func versionProgressReady(ctx context.Context, q store.Querier) (bool, error) {
	database, ok := q.(*store.Store)
	if !ok {
		return false, nil
	}
	missing, err := database.Missing(ctx, versionProgressTables)
	return len(missing) == 0, err
}

func versionTitle(raw string) (string, error) {
	title, err := url.PathUnescape(raw)
	if err != nil || !utf8.ValidString(title) || title == "" || jsstring.Length(title) > 100 {
		return "", api.Fail(404, "Unknown version endpoint.")
	}
	return title, nil
}

type versionProgressInput struct {
	item, file, session, segment, parts, grant string
	position, duration                         float64
	completed                                  bool
}

func readVersionProgress(r *api.Request) (versionProgressInput, error) {
	data, err := shaped(r, true, versionProgressFields)
	if err != nil {
		return versionProgressInput{}, err
	}
	text := func(key string) string {
		raw, _ := data.Get(key)
		value, _ := raw.(string)
		return value
	}
	position, _ := data.Get("position")
	duration, _ := data.Get("duration")
	completed, _ := data.Get("completed")
	return versionProgressInput{item: text("itemId"), file: text("fileId"), session: text("sessionKey"), segment: text("segmentId"),
		parts: text("partsId"), grant: text("grant"), position: position.(float64), duration: duration.(float64), completed: completed.(bool)}, nil
}

func (v vodRoutes) inspectVersionProgress(r *api.Request) (bool, error) {
	title, err := versionTitle(r.Param("title"))
	if err != nil {
		return false, err
	}
	input, err := readVersionProgress(r)
	if err != nil {
		return false, err
	}
	var unproven bool
	err = r.Read(func(scope *api.Scope) error {
		if _, err := scope.TitleRow(title); err != nil {
			return err
		}
		row, err := firstRow(scope, "SELECT kind FROM titles WHERE id=?", title)
		if err != nil {
			return err
		}
		if kind, _ := row["kind"].Text(); kind != "series" && kind != "movie" {
			unproven = true
			return nil
		}
		var id string
		var kind versionProgressKind
		switch {
		case input.segment != "" && input.parts == "":
			id, kind = input.segment, rangeProgress
		case input.parts != "" && input.segment == "":
			id, kind = input.parts, partsProgress
		default:
			return nil
		}
		row, err = reviewedVersionRow(scope, kind, id)
		if err != nil || row == nil || !jsEqual(row["title_id"], title) || !jsEqual(row["episode_id"], input.item) || !jsEqual(row["file_id"], input.file) {
			return err
		}
		if _, err := reviewedProgressDuration(row, kind); errors.Is(err, api.ErrUnproven) {
			unproven = true
		}
		return nil
	})
	return unproven, err
}

func (v vodRoutes) saveVersionProgress(r *api.Request) (api.Response, error) {
	title, err := versionTitle(r.Param("title"))
	if err != nil {
		return api.Response{}, err
	}
	input, err := readVersionProgress(r)
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.TitleRow(title); err != nil {
			return err
		}
		row, err := firstRow(w, "SELECT kind FROM titles WHERE id=?", title)
		if err != nil {
			return err
		}
		kind, _ := row["kind"].Text()
		if kind != "series" && kind != "movie" {
			return api.ErrUnproven
		}
		var episode any
		if kind == "series" {
			episode = input.item
			found, err := firstRow(w, "SELECT id FROM episodes WHERE id=? AND title_id=?", input.item, title)
			if err != nil {
				return err
			}
			if found == nil {
				return api.Fail(404, "This episode is not available for this title.")
			}
		}
		switch {
		case input.parts != "" && input.segment != "":
			return api.Fail(400, "Choose one version.")
		case input.parts != "":
			return v.writeReviewedVersion(w, title, input, partsProgress)
		case input.segment != "":
			return v.writeReviewedVersion(w, title, input, rangeProgress)
		default:
			return v.writeFileVersion(w, title, episode, kind, input)
		}
	})
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(ok{OK: true}), nil
}

func (v vodRoutes) writeFileVersion(w *api.Writing, title string, episode any, kind string, input versionProgressInput) error {
	row, err := firstRow(w, "SELECT title_id,episode_id,library_id FROM files WHERE id=?", input.file)
	if err != nil {
		return err
	}
	if row != nil {
		allowed, err := v.fileAllowed(&w.Scope, row)
		if err != nil {
			return err
		}
		if !allowed {
			return api.Fail(404, "The media file is unavailable.")
		}
	}
	member, err := firstRow(w, "SELECT file_id FROM episode_part_members WHERE file_id=? ORDER BY set_id,ordinal LIMIT 1", input.file)
	if err != nil {
		return err
	}
	if member != nil {
		return api.Fail(409, joinedVersionRequired)
	}
	set, err := firstRow(w, "SELECT id FROM combined_episode_sets WHERE file_id=?", input.file)
	if err != nil {
		return err
	}
	if row == nil || set != nil || !jsEqual(row["title_id"], title) || !vod.JSEqual(row["episode_id"].JS(), episode) {
		return api.Fail(404, wrongVersionItem)
	}
	if input.session != "" {
		_, found, err := versionHistoryBinding(w, input.session, rangeProgress, partsProgress)
		if err != nil {
			return err
		}
		if found {
			return api.Fail(409, wrongVersionHistory)
		}
	}
	if kind == "movie" && input.item != title {
		return api.Fail(400, "Unknown media item.")
	}
	return writeVersionProgress(w, title, input, fileProgress, input.file, false)
}

type versionProgressKind uint8

const (
	fileProgress versionProgressKind = iota
	rangeProgress
	partsProgress
)

type versionProgressSpec struct {
	progress, grant, viewings, key string
}

var versionProgressSpecs = [...]versionProgressSpec{
	fileProgress:  {progress: "media_version_progress", key: "file_id"},
	rangeProgress: {progress: "episode_segment_progress", grant: "episode_segment_grants", viewings: "episode_segment_viewings", key: "segment_id"},
	partsProgress: {progress: "episode_part_progress", grant: "episode_part_grants", viewings: "episode_part_viewings", key: "set_id"},
}

func versionHistoryBinding(w *api.Writing, key string, kinds ...versionProgressKind) (string, bool, error) {
	for _, kind := range kinds {
		spec := versionProgressSpecs[kind]
		row, err := firstRow(w, "SELECT "+spec.key+" FROM "+spec.viewings+" WHERE profile_id=? AND session_key=?", w.Profile.ID, key)
		if err != nil {
			return "", false, err
		}
		if row != nil {
			binding, _ := row[spec.key].Text()
			return binding, true, nil
		}
	}
	return "", false, nil
}

func reviewedVersionRow(scope *api.Scope, kind versionProgressKind, id string) (media.Row, error) {
	if kind == rangeProgress {
		return firstRow(scope, `SELECT c.timeline,c.timeline_digest,c.file_id,s.title_id,s.episode_id,s.first_frame,s.end_frame
			FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id JOIN files f ON f.id=c.file_id WHERE s.id=?`, id)
	}
	return firstRow(scope, `SELECT s.timeline,s.timeline_digest,s.title_id,s.episode_id,
		(SELECT file_id FROM episode_part_members WHERE set_id=s.id ORDER BY ordinal,file_id LIMIT 1) file_id
		FROM episode_part_sets s WHERE s.id=?`, id)
}

func (v vodRoutes) writeReviewedVersion(w *api.Writing, title string, input versionProgressInput, kind versionProgressKind) error {
	id := input.segment
	other := partsProgress
	grantMessage, durationMessage, endMessage, keyMessage := wrongSegmentGrant, "This progress does not describe this episode range.", "An episode range is completed only at its end.", "Choose a viewing session for this episode range."
	if kind == partsProgress {
		id, other = input.parts, rangeProgress
		grantMessage, durationMessage, endMessage, keyMessage = wrongPartsGrant, "This progress does not describe this episode.", "This episode is completed only at its end.", "Choose a viewing session for this episode."
	}
	row, err := reviewedVersionRow(&w.Scope, kind, id)
	if err != nil {
		return err
	}
	if row == nil || !jsEqual(row["title_id"], title) || !jsEqual(row["episode_id"], input.item) || !jsEqual(row["file_id"], input.file) {
		return api.Fail(404, wrongVersionItem)
	}
	if err := versionGrant(w, kind, id, title, input, row["timeline_digest"].JS(), grantMessage); err != nil {
		return err
	}
	duration, err := reviewedProgressDuration(row, kind)
	if err != nil {
		return err
	}
	if math.Abs(input.duration-duration) > 0.5 {
		return api.Fail(400, durationMessage)
	}
	input.duration = duration
	if input.completed && math.Min(input.position, duration) < duration-3 {
		return api.Fail(400, endMessage)
	}
	if input.session == "" {
		return api.Fail(400, keyMessage)
	}
	if _, found, err := versionHistoryBinding(w, input.session, other); err != nil || found {
		if err != nil {
			return err
		}
		return api.Fail(409, wrongVersionHistory)
	}
	binding, found, err := versionHistoryBinding(w, input.session, kind)
	if err != nil {
		return err
	}
	if found && binding != id {
		return api.Fail(409, wrongVersionHistory)
	}
	if !found {
		row, err := firstRow(w, "SELECT 1 FROM viewing_sessions WHERE profile_id=? AND session_key=?", w.Profile.ID, input.session)
		if err != nil {
			return err
		}
		if row != nil {
			return api.Fail(409, wrongVersionHistory)
		}
	}
	return writeVersionProgress(w, title, input, kind, id, !found)
}

func versionGrant(w *api.Writing, kind versionProgressKind, id, title string, input versionProgressInput, digest any, message string) error {
	if input.grant == "" || w.Device == "" {
		return api.Fail(409, message)
	}
	spec := versionProgressSpecs[kind]
	hash := sha256.Sum256([]byte(input.grant))
	filter := "profile_id=? AND device=? AND " + spec.key + "=? AND title_id=? AND item_id=? AND timeline_digest=? AND expires_at>?"
	args := []any{hex.EncodeToString(hash[:]), w.Profile.ID, w.Device, id, title, input.item, digest, w.Now()}
	if kind == rangeProgress {
		filter += " AND file_id=?"
		args = append(args, input.file)
	}
	row, err := firstRow(w, "SELECT 1 FROM "+spec.grant+" WHERE token_hash=? AND "+filter, args...)
	if err != nil {
		return err
	}
	if row == nil {
		return api.Fail(409, message)
	}
	return nil
}

func reviewedProgressDuration(row media.Row, kind versionProgressKind) (float64, error) {
	raw, ok := row["timeline"].Text()
	if !ok || len(raw) > 1048576 {
		return 0, api.ErrUnproven
	}
	if kind == rangeProgress {
		timeline, err := vod.ReadReviewedTimeline([]byte(raw))
		if err != nil {
			return 0, api.ErrUnproven
		}
		a, b := row["first_frame"].JS(), row["end_frame"].JS()
		first, firstOK := a.(float64)
		end, endOK := b.(float64)
		if !firstOK || !endOK || first != math.Trunc(first) || end != math.Trunc(end) ||
			first < 0 || end <= first || end > float64(timeline.Video.Frames) {
			return 0, api.ErrUnproven
		}
		duration, err := timeline.DurationBetween(int(first), int(end))
		if err != nil {
			return 0, api.ErrUnproven
		}
		return duration, nil
	}
	value, err := jsjson.Parse(raw)
	if err != nil {
		return 0, api.ErrUnproven
	}
	duration, ok := vod.Optional(value, "duration").(float64)
	if !ok || math.IsNaN(duration) || duration <= 0 || duration > 172800 {
		return 0, api.ErrUnproven
	}
	return duration, nil
}

func writeVersionProgress(w *api.Writing, title string, input versionProgressInput, kind versionProgressKind, id string, bind bool) error {
	position := math.Max(0, math.Min(input.position, input.duration))
	spec := versionProgressSpecs[kind]
	now := w.Now()
	profile := w.Profile.ID
	if position != 0 || input.completed {
		if err := writeVersionViewing(w, title, input, position); err != nil {
			return err
		}
	}
	if _, err := w.Exec(`INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order)
		VALUES (?,?,?,?,?,?,(SELECT COALESCE(MAX(activity_order),0)+1 FROM progress))
		ON CONFLICT(profile_id,item_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,activity_order=excluded.activity_order,updated_at=CURRENT_TIMESTAMP`,
		profile, input.item, title, position, input.duration, input.completed); err != nil {
		return err
	}
	if bind && (position != 0 || input.completed) {
		if _, err := w.Exec("INSERT INTO "+spec.viewings+" (profile_id,session_key,"+spec.key+",title_id,item_id,at) VALUES (?,?,?,?,?,?)",
			profile, input.session, id, title, input.item, now); err != nil {
			return err
		}
	}
	updates := "position=excluded.position,duration=excluded.duration,completed=excluded.completed,progress_order=excluded.progress_order,updated_at=excluded.updated_at"
	if kind == fileProgress {
		updates = "title_id=excluded.title_id,item_id=excluded.item_id," + updates
	}
	query := "INSERT INTO " + spec.progress + " (profile_id," + spec.key + ",title_id,item_id,position,duration,completed,progress_order,updated_at)" +
		" VALUES (?,?,?,?,?,?,?,(SELECT activity_order FROM progress WHERE profile_id=? AND item_id=?),?) ON CONFLICT(profile_id," + spec.key + ") DO UPDATE SET " + updates
	_, err := w.Exec(query, profile, id, title, input.item, position, input.duration, input.completed, profile, input.item, now)
	return err
}

func writeVersionViewing(w *api.Writing, title string, input versionProgressInput, position float64) error {
	key := input.session
	var existing media.Row
	var err error
	if key != "" {
		existing, err = firstRow(w, "SELECT title_id,item_id,session_key FROM viewing_sessions WHERE profile_id=? AND session_key=?", w.Profile.ID, key)
	} else {
		existing, err = firstRow(w, `SELECT title_id,item_id,session_key FROM viewing_sessions
			WHERE profile_id=? AND item_id=? AND source='playback' AND session_key LIKE 'legacy-%'
			AND updated_at>datetime('now','-30 minutes') ORDER BY updated_at DESC,rowid DESC LIMIT 1`, w.Profile.ID, input.item)
	}
	if err != nil {
		return err
	}
	if existing != nil {
		if !jsEqual(existing["title_id"], title) || !jsEqual(existing["item_id"], input.item) {
			return api.Fail(409, "This viewing session belongs to another media item.")
		}
		key, _ = existing["session_key"].Text()
	}
	if key == "" {
		key = "legacy-" + randomID()
	}
	_, err = w.Exec(`INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES (?,?,?,?,?,'playback',?,?,?)
		ON CONFLICT(profile_id,session_key) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=MAX(viewing_sessions.completed,excluded.completed),updated_at=CURRENT_TIMESTAMP`,
		randomID(), w.Profile.ID, title, input.item, key, position, input.duration, input.completed)
	return err
}
