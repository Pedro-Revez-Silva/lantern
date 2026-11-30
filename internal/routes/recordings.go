package routes

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"math"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsunicode"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
)

const (
	messageRecordingGone     = "Recording unavailable."
	messageRecordingPage     = "Choose a recording page size from 1 to 100."
	messageRecordingSearch   = "Keep recording searches within 160 characters."
	messageRecordingExpired  = "This recording page expired. Start again with the current filters."
	messageRecordingNoMedia  = "This recording has no captured media yet."
	messageRecordingMediaBad = "Recording media availability is invalid."
	restrictedRecording      = "Restricted recording"
	recordingMaximumDefault  = 20 * 1024 * 1024 * 1024
)

var (
	terminalRecording = []string{"complete", "partial", "failed", "cancelled", "blocked"}
	recordingCursorID = regexp.MustCompile(`^[a-f0-9]{32}$`)
	builtinAgeValue   = regexp.MustCompile(`^(?:[Mm]/)?(\d{1,2})\+?$`)
	builtinSystems    = []string{"age", "age rating", "age-rating", "igac", "pt", "pt-pt", "portugal"}
	errMediaState     = errors.New(messageRecordingMediaBad)
)

var recordingTables = []store.Table{
	{Name: "dvr_recordings", Columns: []string{"id", "profile_id", "channel_id", "title", "description", "starts_at", "ends_at", "age_rating", "state", "message", "master", "padding_before", "padding_after", "priority"}},
	{Name: "dvr_tracks", Columns: []string{"id", "recording_id"}},
	{Name: "dvr_fragments", Columns: []string{"id", "track_id", "run_id", "asset", "duration", "starts_at", "discontinuity", "init_asset", "key_asset", "iv", "created_at"}},
	{Name: "dvr_events", Columns: []string{"recording_id", "kind", "message", "at"}},
	{Name: "dvr_progress", Columns: []string{"recording_id", "profile_id", "position", "duration", "completed", "updated_at"}},
	{Name: "tv_channels", Columns: []string{"id", "guide_id", "name", "age_rating", "sample", "source_key"}},
	{Name: "tv_channel_mapping", Columns: []string{"channel_id", "source_key", "mode", "guide_id"}},
	{Name: "tv_guide_channels", Columns: []string{"id"}},
	{Name: "tv_programmes", Columns: []string{"id", "channel_id", "starts_at", "ends_at"}},
	{Name: "tv_programme_ratings", Columns: []string{"programme_id", "ratings"}},
	{Name: "tv_rating_rules", Columns: []string{"source_key", "system", "value", "age"}},
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "profiles", Columns: []string{"id", "account_id", "name"}},
	{Name: "accounts", Columns: []string{"id", "is_admin", "disabled"}},
}

type recordingEnv struct {
	media         media.Options
	tv            nodeenv.TV
	playlistKey   string
	guideKey      string
	maximumBytes  any
	recordsConfig bool
	selection     tvSelection
}

func digestText(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func newRecordingEnv(env nodeenv.Options) recordingEnv {
	playlist, guide := "no-playlist", "no-guide"
	if env.TV.PlaylistDefined {
		playlist = env.TV.Playlist
	}
	if env.TV.GuideDefined {
		guide = env.TV.Guide
	}
	maximum := any(float64(recordingMaximumDefault))
	if megabytes := api.Number(env.TV.RecordingsMB); megabytes > 0 {
		maximum = megabytes * 1048576
	}
	return recordingEnv{media: env.Media, tv: env.TV, selection: parseTVSelection(env.TV.ProgramSelections), playlistKey: digestText(playlist), guideKey: digestText(guide), maximumBytes: maximum, recordsConfig: env.Media.RecordingsRoot != ""}
}

func (e recordingEnv) withheld() string {
	if reason := e.media.NodeRelative(); reason != "" {
		return reason
	}
	return ""
}

type recordingQueries interface {
	QueryRow(query string, args ...any) store.Row
	Query(query string, args ...any) (*sql.Rows, error)
}

func scanRows(q recordingQueries, query string, args ...any) ([]media.Row, error) {
	rows, err := q.Query(query, args...)
	if err != nil {
		return nil, err
	}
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
		row := make(media.Row, len(columns))
		for i, column := range columns {
			row[column] = values[i]
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func firstRow(q recordingQueries, query string, args ...any) (media.Row, error) {
	rows, err := scanRows(q, query, args...)
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return rows[0], nil
}

func number(value store.Value) (float64, bool) {
	n, ok := value.JS().(float64)
	return n, ok
}

func jsEqual(value store.Value, text string) bool {
	got, ok := value.JS().(string)
	return ok && got == text
}

func (e recordingEnv) classificationAge(channel media.Row) (any, error) {
	key := e.playlistKey
	if binding := e.selection.binding(tunerRowText(channel, "id")); binding != "" {
		key = digestText(key + binding)
	}
	return tvClassificationAge(channel, key)
}

func tvClassificationAge(channel media.Row, key string) (any, error) {
	if !channel["sample"].Truthy() && !jsEqual(channel["source_key"], key) {
		return nil, nil
	}
	age := channel["age_rating"]
	if age.IsNull() {
		return nil, nil
	}
	if _, ok := number(age); !ok {
		return nil, api.ErrUnproven
	}
	return age.JS(), nil
}

type tvGuideState struct {
	status string
	mode   any
	id     any
	name   any
	review bool
}

func (e recordingEnv) tvGuideState(q recordingQueries, channel media.Row, binding string) (tvGuideState, error) {
	state := tvGuideState{mode: "auto"}
	if channel["sample"].Truthy() {
		state.status = "demo"
		return state, nil
	}
	mappingKey := e.guideKey
	if binding != "" {
		mappingKey = digestText(mappingKey + binding)
	}
	mapping, err := firstRow(q, "SELECT * FROM tv_channel_mapping WHERE channel_id=? AND source_key=?", channel["id"].JS(), mappingKey)
	if err != nil {
		return state, err
	}
	state.review = mapping == nil && binding != ""
	if mapping != nil && !mapping["mode"].IsNull() {
		state.mode = mapping["mode"].JS()
	}
	switch state.mode {
	case "none":
		state.status = "disabled"
		return state, nil
	case "manual":
		state.id = mapping["guide_id"].JS()
	default:
		if mapping != nil || binding == "" {
			state.id = channel["guide_id"].JS()
		}
	}
	if e.tv.Guide == "" {
		state.status = "disabled"
		return state, nil
	}
	source, err := firstRow(q, "SELECT value FROM settings WHERE key='tv_guide_source'")
	if err != nil {
		return state, err
	}
	if source == nil || !jsEqual(source["value"], e.guideKey) {
		state.status = "unavailable"
		return state, nil
	}
	if truthy(state.id) {
		guide, err := firstRow(q, "SELECT * FROM tv_guide_channels WHERE id=?", state.id)
		if err != nil {
			return state, err
		}
		if guide != nil {
			state.name = guide["name"].JS()
			state.status = "matched"
			return state, nil
		}
	}
	state.status = "unmapped"
	return state, nil
}

func builtinAge(system, value string) any {
	if !slices.Contains(builtinSystems, jsunicode.ToLower(system)) {
		return nil
	}
	match := builtinAgeValue.FindStringSubmatch(value)
	if match == nil {
		return nil
	}
	n := api.Number(match[1])
	if n > 21 {
		return nil
	}
	return n
}

func (e recordingEnv) programmeAge(q recordingQueries, floor any, row media.Row) (any, error) {
	if evidence := row["episode_evidence"]; evidence.Truthy() {
		text, ok := evidence.Text()
		if !ok {
			return nil, api.ErrUnproven
		}
		if _, err := jsjson.Parse(text); err != nil {
			return nil, api.ErrUnproven
		}
	}
	ratings, err := tvProgrammeRatings(row)
	if err != nil {
		return nil, err
	}
	return e.tvProgrammeAge(q, floor, ratings)
}

func tvProgrammeRatings(row media.Row) ([]any, error) {
	raw := "[]"
	if !row["ratings"].IsNull() {
		text, ok := row["ratings"].Text()
		if !ok {
			return nil, api.ErrUnproven
		}
		raw = text
	}
	parsed, err := jsjson.Parse(raw)
	ratings, isList := parsed.([]any)
	if err != nil || !isList {
		return nil, api.ErrUnproven
	}
	return ratings, nil
}

func (e recordingEnv) tvProgrammeAge(q recordingQueries, floor any, ratings []any) (any, error) {
	var ages []float64
	unknown := false
	for _, rating := range ratings {
		object, ok := rating.(*jsjson.Object)
		if !ok {
			return nil, api.ErrUnproven
		}
		systemValue, _ := object.Get("system")
		valueValue, _ := object.Get("value")
		system, systemOK := systemValue.(string)
		value, valueOK := valueValue.(string)
		if !systemOK || !valueOK {
			return nil, api.ErrUnproven
		}
		rule, err := firstRow(q, "SELECT age FROM tv_rating_rules WHERE source_key=? AND system=? AND value=?", e.guideKey, system, value)
		if err != nil {
			return nil, err
		}
		var age any
		if rule != nil && !rule["age"].IsNull() {
			n, ok := number(rule["age"])
			if !ok {
				return nil, api.ErrUnproven
			}
			age = n
		} else {
			age = builtinAge(system, value)
		}
		if age == nil {
			unknown = true
			continue
		}
		ages = append(ages, age.(float64))
	}
	if unknown {
		return nil, nil
	}
	if len(ages) == 0 {
		return floor, nil
	}
	highest := slices.Max(ages)
	if floor == nil {
		return math.Max(0, highest), nil
	}
	return math.Max(floor.(float64), highest), nil
}

func (e recordingEnv) classification(q recordingQueries, recording media.Row) (any, error) {
	return e.boundClassification(q, recording, e.selection.binding)
}

func (e recordingEnv) boundClassification(q recordingQueries, recording media.Row, bindingFor func(string) string) (any, error) {
	stored := recording["age_rating"]
	if stored.IsNull() {
		return nil, nil
	}
	base, ok := number(stored)
	if !ok {
		return nil, api.ErrUnproven
	}
	channel, err := firstRow(q, "SELECT * FROM tv_channels WHERE id=?", recording["channel_id"].JS())
	if err != nil {
		return nil, err
	}
	if channel == nil {
		return base, nil
	}
	binding := bindingFor(api.JSString(channel["id"].JS()))
	key := e.playlistKey
	if binding != "" {
		key = digestText(key + binding)
	}
	floor, err := tvClassificationAge(channel, key)
	if err != nil {
		return nil, err
	}
	age := base
	if floor != nil {
		age = math.Max(base, floor.(float64))
	} else {
		age = math.Max(base, 0)
	}
	state, err := e.tvGuideState(q, channel, binding)
	if err != nil || state.status != "matched" {
		return age, err
	}
	bounds, err := firstRow(q, "SELECT MIN(f.starts_at) start,MAX(f.starts_at+f.duration*1000) end FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? AND f.starts_at IS NOT NULL", recording["id"].JS())
	if err != nil {
		return nil, err
	}
	start, end := bounds["start"], bounds["end"]
	if start.IsNull() {
		if state, _ := recording["state"].Text(); state == "scheduled" || state == "recording" {
			start = recording["starts_at"]
		}
	}
	if end.IsNull() {
		end = recording["ends_at"]
	}
	if start.IsNull() {
		return age, nil
	}
	startAt, startOK := number(start)
	endAt, endOK := number(end)
	if !startOK || !endOK {
		return nil, api.ErrUnproven
	}
	endText, err := jsdate.ISOString(endAt)
	if err != nil {
		return nil, err
	}
	startText, err := jsdate.ISOString(startAt)
	if err != nil {
		return nil, err
	}
	programmes, err := scanRows(q, "SELECT p.*,r.ratings FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id WHERE p.channel_id=? AND p.starts_at<? AND (p.ends_at>? OR p.ends_at IS NULL) LIMIT 101", channel["id"].JS(), endText, startText)
	if err != nil {
		return nil, err
	}
	if len(programmes) > 100 {
		return nil, nil
	}
	ages := make([]any, 0, len(programmes))
	for _, programme := range programmes {
		value, err := e.programmeAge(q, floor, programme)
		if err != nil {
			return nil, err
		}
		ages = append(ages, value)
	}
	for _, value := range ages {
		if value == nil {
			return nil, nil
		}
		age = math.Max(age, value.(float64))
	}
	return age, nil
}

func recordingAllowed(p api.Profile, age any) bool {
	if p.AgeLimit == nil {
		return true
	}
	return age != nil && age.(float64) <= api.Number(p.AgeLimit)
}

func recordingRow(q recordingQueries, recording string) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM dvr_recordings WHERE id=?", recording)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.Fail(404, messageRecordingGone)
	}
	return row, nil
}

func canManageRecording(q recordingQueries, p api.Profile, r media.Row) (bool, error) {
	if jsEqual(r["profile_id"], p.ID) {
		return true, nil
	}
	account, err := firstRow(q, "SELECT * FROM accounts WHERE id=? AND disabled=0", p.AccountID)
	if err != nil {
		return false, err
	}
	if !p.IsManager || account == nil || p.AccountID == "demo-household" {
		return false, nil
	}
	if account["is_admin"].Truthy() {
		return true, nil
	}
	owner, err := firstRow(q, "SELECT account_id FROM profiles WHERE id=?", r["profile_id"].JS())
	if err != nil || owner == nil {
		return false, err
	}
	return jsEqual(owner["account_id"], p.AccountID), nil
}

func recordingMediaState(q recordingQueries, recording any) (string, error) {
	schema, err := firstRow(q, "SELECT type FROM sqlite_master WHERE name='dvr_recording_media'")
	if err != nil || schema == nil {
		return "available", err
	}
	if kind, _ := schema["type"].Text(); kind != "table" {
		return "", errMediaState
	}
	rows, err := scanRows(q, "SELECT state FROM dvr_recording_media WHERE recording_id=? LIMIT 2", recording)
	if err != nil {
		return "", err
	}
	if len(rows) == 0 {
		return "available", nil
	}
	state, _ := rows[0]["state"].Text()
	if len(rows) != 1 || (state != "available" && state != "hidden" && state != "purged") {
		return "", errMediaState
	}
	return state, nil
}

type recordingEvent struct {
	Kind    any `json:"kind"`
	Message any `json:"message"`
	At      any `json:"at"`
}

type recordingDTO struct {
	ID                   any              `json:"id"`
	ViewerProtocol       int              `json:"viewerProtocol"`
	Title                any              `json:"title"`
	Description          any              `json:"description"`
	MetadataRevision     string           `json:"metadataRevision"`
	ChannelID            any              `json:"channelId"`
	ChannelName          any              `json:"channelName"`
	OwnerID              any              `json:"ownerId"`
	OwnerName            any              `json:"ownerName"`
	Own                  bool             `json:"own"`
	CanManage            bool             `json:"canManage"`
	Restricted           bool             `json:"restricted"`
	StartsAt             any              `json:"startsAt"`
	EndsAt               any              `json:"endsAt"`
	PaddingBeforeSeconds any              `json:"paddingBeforeSeconds"`
	PaddingAfterSeconds  any              `json:"paddingAfterSeconds"`
	Priority             any              `json:"priority"`
	State                any              `json:"state"`
	Message              any              `json:"message"`
	AgeRating            any              `json:"ageRating"`
	Duration             any              `json:"duration"`
	Position             any              `json:"position"`
	Completed            bool             `json:"completed"`
	Available            bool             `json:"available"`
	Events               []recordingEvent `json:"events"`
}

func recordingDuration(q recordingQueries, recording any) (any, error) {
	row, err := firstRow(q, "SELECT MAX(seconds) seconds FROM (SELECT SUM(f.duration) seconds FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? GROUP BY f.track_id)", recording)
	if err != nil {
		return nil, err
	}
	if row == nil || row["seconds"].IsNull() {
		return float64(0), nil
	}
	if _, ok := number(row["seconds"]); !ok {
		return nil, api.ErrUnproven
	}
	return row["seconds"].JS(), nil
}

func fallbackName(row media.Row, fallback string) any {
	if row == nil || row["name"].IsNull() {
		return fallback
	}
	return row["name"].JS()
}

func (e recordingEnv) dto(q recordingQueries, p api.Profile, r media.Row) (recordingDTO, error) {
	age, err := e.classification(q, r)
	if err != nil {
		return recordingDTO{}, err
	}
	return e.dtoForAge(q, p, r, age)
}

func recordingText(row media.Row) error {
	for _, column := range []string{"title", "description"} {
		if _, ok := row[column].Text(); !ok {
			return api.ErrUnproven
		}
	}
	return nil
}

func (e recordingEnv) dtoForAge(q recordingQueries, p api.Profile, r media.Row, age any) (recordingDTO, error) {
	if err := recordingText(r); err != nil {
		return recordingDTO{}, err
	}
	permitted := recordingAllowed(p, age)
	progress, err := firstRow(q, "SELECT * FROM dvr_progress WHERE recording_id=? AND profile_id=?", r["id"].JS(), p.ID)
	if err != nil {
		return recordingDTO{}, err
	}
	duration, err := recordingDuration(q, r["id"].JS())
	if err != nil {
		return recordingDTO{}, err
	}
	out := recordingDTO{ID: r["id"].JS(), ViewerProtocol: 1, Title: restrictedRecording, Description: "", ChannelID: r["channel_id"].JS(), OwnerID: r["profile_id"].JS(), Restricted: !permitted, StartsAt: r["starts_at"].JS(), EndsAt: r["ends_at"].JS(), PaddingBeforeSeconds: r["padding_before"].JS(), PaddingAfterSeconds: r["padding_after"].JS(), Priority: r["priority"].JS(), State: r["state"].JS(), Message: r["message"].JS(), Duration: duration, Position: float64(0), Events: []recordingEvent{}}
	if permitted {
		out.Title, out.Description = r["title"].JS(), r["description"].JS()
		encoded, err := jsjson.Marshal([]any{r["id"].JS(), r["title"].JS(), r["description"].JS()})
		if err != nil {
			return recordingDTO{}, err
		}
		out.MetadataRevision = digestText(string(encoded))
		out.AgeRating = age
	}
	channel, err := firstRow(q, "SELECT name FROM tv_channels WHERE id=?", r["channel_id"].JS())
	if err != nil {
		return recordingDTO{}, err
	}
	out.ChannelName = fallbackName(channel, "Unavailable channel")
	owner, err := firstRow(q, "SELECT name FROM profiles WHERE id=?", r["profile_id"].JS())
	if err != nil {
		return recordingDTO{}, err
	}
	out.OwnerName = fallbackName(owner, "Unavailable profile")
	out.Own = jsEqual(r["profile_id"], p.ID)
	if out.CanManage, err = canManageRecording(q, p, r); err != nil {
		return recordingDTO{}, err
	}
	if progress != nil {
		if !progress["position"].IsNull() {
			out.Position = progress["position"].JS()
		}
		out.Completed = progress["completed"].Truthy()
	}
	if permitted {
		state, err := recordingMediaState(q, r["id"].JS())
		if err != nil {
			return recordingDTO{}, err
		}
		if state == "available" && api.Number(duration) > 0 && r["master"].Truthy() && e.recordsConfig {
			empty, err := firstRow(q, "SELECT t.id FROM dvr_tracks t WHERE t.recording_id=? AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id) LIMIT 1", r["id"].JS())
			if err != nil {
				return recordingDTO{}, err
			}
			out.Available = empty == nil
		}
	}
	if permitted || out.CanManage {
		rows, err := scanRows(q, "SELECT kind,message,at FROM dvr_events WHERE recording_id=? ORDER BY at DESC,rowid DESC LIMIT 20", r["id"].JS())
		if err != nil {
			return recordingDTO{}, err
		}
		for _, row := range rows {
			out.Events = append(out.Events, recordingEvent{Kind: row["kind"].JS(), Message: row["message"].JS(), At: row["at"].JS()})
		}
	}
	return out, nil
}

func (e recordingEnv) details(q recordingQueries, p api.Profile, recording string) (recordingDTO, error) {
	if p.AccountID == "demo-household" {
		return recordingDTO{}, api.Fail(404, messageRecordingGone)
	}
	r, err := recordingRow(q, recording)
	if err != nil {
		return recordingDTO{}, err
	}
	age, err := e.classification(q, r)
	if err != nil {
		return recordingDTO{}, err
	}
	if !recordingAllowed(p, age) {
		manage, err := canManageRecording(q, p, r)
		if err != nil {
			return recordingDTO{}, err
		}
		if !manage {
			return recordingDTO{}, api.Fail(404, messageRecordingGone)
		}
	}
	return e.dtoForAge(q, p, r, age)
}
