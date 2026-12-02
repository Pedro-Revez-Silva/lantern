package routes

import (
	"context"
	"encoding/base64"
	"log/slog"
	"maps"
	"math"
	"net/http"
	"regexp"
	"slices"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/livetv"
	"lantern/internal/media"
	"lantern/internal/nodeenv"
	"lantern/internal/opsmetrics"
	"lantern/internal/store"
)

const BackgroundWorkGroup = backgroundjobs.Group

var (
	jobToken = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	jobID    = regexp.MustCompile(`^[a-f0-9]{32}$`)
)

var backgroundTables = []store.Table{
	{Name: "settings", Columns: []string{"key", "value"}},
	{Name: "background_jobs", Columns: []string{"id", "kind", "target", "title_id", "state", "signature", "data", "attempts", "next_at", "lease_until", "owner", "message", "updated_at"}},
	{Name: "background_events", Columns: []string{"id", "job_id", "actor_id", "kind", "message", "at"}},
	{Name: "job_event_retention", Columns: []string{"id", "enabled", "state", "retention_days", "keep_per_job", "actor_id", "actor_account_id", "revision", "last_pass_outcome"}},
	{Name: "job_event_retention_previews", Columns: []string{"id", "confirmed_at"}},
}

var automationFields = []api.Field{
	{Name: "acquisition", Check: api.Boolean()},
	{Name: "library", Check: api.Boolean()},
	{Name: "iptv", Check: api.Boolean()},
	{Name: "searchMinutes", Check: api.Integer(5, 1440)},
	{Name: "libraryMinutes", Check: api.Integer(5, 1440)},
	{Name: "iptvMinutes", Check: api.Integer(5, 1440)},
}

type backgroundControl struct {
	worker *backgroundjobs.Worker
}

type Services struct {
	acquisition    *acquisitionRoutes
	upgrades       *upgradeRoutes
	arr            *arrRoutes
	scanner        *libraryScanner
	tv             *tvRefresh
	live           *liveRoutes
	capture        DVRCapture
	vod            vodRoutes
	metrics        *opsmetrics.Registry
	jobs           backgroundControl
	cleanup        recordingCleanup
	libraryCleanup libraryCleanup
	sourceLogin    jellyfinSourceLogin
	jellyfinMove   *jellyfinMigration
}

func NewServices(env nodeenv.Options) *Services {
	vod := newVODRoutes(mediaEnv{media: env.Media, playback: env.Playback})
	vod.standalone = env.Standalone
	tv := newTVRefresh(env)
	live := tv.newPlayback(nil)
	live.standalone = env.Standalone
	live.vod = &vod
	acquisition, upgrades := newAcquisitionServices(env)
	arr := newArrRoutes(env)
	arr.acquisition = acquisition
	if env.NativeArr {
		acquisition.arr = arr
	}
	viewers := newViewerRegistry()
	sourceLogin := newJellyfinSourceLogin(env)
	scanner := &libraryScanner{media: env.Media, budget: env.LibraryScanMaxFiles}
	return &Services{
		sourceLogin:    sourceLogin,
		jellyfinMove:   &jellyfinMigration{source: sourceLogin.importOptions, media: env.Media, country: env.MetadataCountry, oidc: env.SingleSignOn.Config, scanner: scanner},
		acquisition:    acquisition,
		upgrades:       upgrades,
		arr:            arr,
		scanner:        scanner,
		tv:             tv,
		live:           live,
		vod:            vod,
		metrics:        operationalRegistry(env, vod, live),
		cleanup:        recordingCleanup{root: env.Media.RecordingsRoot, media: env.Media, purgeHelper: env.MediaFilesystemHelper, viewers: viewers, retentionWake: make(chan struct{}, 1)},
		libraryCleanup: libraryCleanup{viewers: viewers, vod: vod.ownership, media: env.Media, helper: env.MediaFilesystemHelper, editsRoot: env.TV.RecordingEditsRoot, retentionWake: make(chan struct{}, 1)},
	}
}

func (s *Services) SetAcquisitionMetadata(metadata *MetadataService) {
	s.acquisition.metadata = metadata
}

func (s *Services) SetTVTunerOwner(owner *livetv.OwnerLock) {
	s.live.owner = owner
}

func (s *Services) StartDVRCapture(ctx context.Context, k *api.Kernel) error {
	return s.capture.Start(ctx, k, s.jobs.worker == nil)
}

func (s *Services) StartMetrics(k *api.Kernel) {
	if s.metrics.Start() {
		k.Go(s.metrics.Run)
	}
}

func (s *Services) PrepareBackground(k *api.Kernel, logger *slog.Logger) *backgroundjobs.Worker {
	w := backgroundjobs.New(k, logger, map[string]backgroundjobs.Handler{
		"library": {Run: func(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			result, err := s.scanner.runJob(ctx, k, attempt.ID, attempt.Owner, attempt.Config.Revision)
			return backgroundjobs.Outcome{State: result.state, Message: result.message, DelayMS: &result.delayMS}, err
		}},
		"iptv": {Run: func(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			result, err := s.tv.refreshJob(ctx, k, attempt.ID, attempt.Owner)
			return backgroundjobs.Outcome{State: result.State, Message: result.Message, DelayMS: &result.DelayMS}, err
		}},
	})
	if s.acquisition.env.NativeAcquisition {
		w.Handlers["acquire"] = s.acquisition.background(k)
	}
	if s.acquisition.env.NativeUpgrades {
		w.Handlers["upgrade"] = s.upgrades.background(k)
	}
	if s.acquisition.env.NativeArr {
		s.arr.kernel = k
		w.ArrEnabled = true
	}
	w.Timers = map[string]backgroundjobs.Timer{"job-event-retention": backgroundjobs.RetentionTimer(k, logger)}
	w.DVREnabled = s.live.env.recordsConfig && s.live.env.tv.TunerOwner == "lanternd"
	if w.DVREnabled {
		s.capture.prepare(k)
		maps.Copy(w.Timers, s.capture.timers())
	}
	w.Observe = s.metrics.Begin
	s.jobs.worker = w
	return w
}

func (c *backgroundControl) routes(env nodeenv.Options) []api.Route {
	withheld := ""
	if env.BackgroundWorkOwner != "lanternd" {
		withheld = "Node owns background work"
	}
	const notReady = "background work requires every queued kind and scheduled service to have an owner"
	return []api.Route{
		{Group: BackgroundWorkGroup, Method: http.MethodGet, Path: "manage/automation", NotReady: notReady,
			Withheld: withheld, Tables: backgroundTables, StartupOnly: true, Handle: readAutomation},
		{Group: BackgroundWorkGroup, Method: http.MethodPost, Path: "manage/automation", Handle: c.configure},
		{Group: BackgroundWorkGroup, Method: http.MethodPost, Path: "manage/jobs/...job", Handle: c.retry},
		operatorPreflight(BackgroundWorkGroup, jobRetentionPath, true),
		c.retentionRoute(),
	}
}

func copyJobFields(row media.Row, names ...string) *jsjson.Object {
	item := jsjson.NewObject()
	for _, name := range names {
		item.Set(name, row[name].JS())
	}
	return item
}

func readAutomation(r *api.Request) (api.Response, error) {
	var response automationPage
	err := r.Read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		var err error
		response, err = automationStatus(s, r.QueryPairs())
		return err
	})
	return api.JSON(response), err
}

type automationPage struct {
	Settings   *jsjson.Object   `json:"settings"`
	Jobs       []*jsjson.Object `json:"jobs"`
	NextCursor any              `json:"nextCursor"`
}

func objectFromSetting(s *api.Scope) (*jsjson.Object, error) {
	settings := jsjson.NewObject()
	for _, field := range automationFields {
		settings.Set(field.Name, false)
	}
	settings.Set("searchMinutes", 30)
	settings.Set("libraryMinutes", 60)
	settings.Set("iptvMinutes", 360)
	row, err := firstRow(s, "SELECT value FROM settings WHERE key='automation'")
	if err != nil || row == nil {
		return settings, err
	}
	raw, err := jsjson.Parse(scanText(row, "value"))
	if err != nil {
		return nil, api.ErrUnproven
	}
	extra := jsjson.NewObject()
	jsjson.Spread(extra, raw)
	for _, key := range extra.Keys() {
		if key != "actorId" && key != "revision" {
			value, _ := extra.Get(key)
			settings.Set(key, value)
		}
	}
	return settings, nil
}

func automationStatus(s *api.Scope, query []api.QueryPair) (automationPage, error) {
	filters := map[string]string{}
	for _, pair := range query {
		filters[pair.Key] = pair.Value
	}
	kind, state, limit := filters["kind"], filters["state"], 100.0
	if text, ok := filters["limit"]; ok {
		limit = api.Number(text)
	}
	if limit < 1 || limit > 100 || math.Trunc(limit) != limit ||
		kind != "" && !slices.Contains([]string{"acquire", "library", "iptv", "upgrade"}, kind) ||
		state != "" && !slices.Contains([]string{"queued", "running", "waiting", "retry", "review", "completed", "failed", "cancelled"}, state) {
		return automationPage{}, api.Fail(400, "Choose a valid job filter and page size between one and 100.")
	}
	scopeData, err := jsjson.Marshal([]any{s.Profile.ID, s.Profile.AgeLimit, kind, state})
	if err != nil {
		return automationPage{}, err
	}
	scope := digestText(string(scopeData))
	at, id, err := parseAutomationCursor(filters["cursor"], scope)
	if err != nil {
		return automationPage{}, err
	}
	settings, err := objectFromSetting(s)
	if err != nil {
		return automationPage{}, err
	}
	result := automationPage{Settings: settings, Jobs: []*jsjson.Object{}}
	rows, err := scanRows(s, `SELECT j.id,j.kind,j.title_id titleId,
		t.name titleName,
		j.state,j.attempts,j.next_at nextAt,j.message,j.updated_at updatedAt,t.age_rating,t.id visible_title_id
		FROM background_jobs j LEFT JOIN titles t ON t.id=j.title_id
		WHERE (?='' OR j.kind=?) AND (?='' OR j.state=?) AND (? IS NULL OR j.updated_at<? OR (j.updated_at=? AND j.id<?))
		ORDER BY j.updated_at DESC,j.id DESC LIMIT ?`, kind, kind, state, state, at, at, at, id, int(limit)+1)
	if err != nil {
		return automationPage{}, err
	}
	if len(rows) > int(limit) {
		rows = rows[:int(limit)]
		tail := rows[len(rows)-1]
		encoded := jsjson.NewObject()
		encoded.Set("at", tail["updatedAt"].JS())
		encoded.Set("id", tail["id"].JS())
		encoded.Set("scope", scope)
		data, err := jsjson.Marshal(encoded)
		if err != nil {
			return automationPage{}, err
		}
		result.NextCursor = base64.RawURLEncoding.EncodeToString(data)
	}
	for _, row := range rows {
		if row["titleId"].Truthy() {
			if row["visible_title_id"].IsNull() {
				continue
			}
			visible, err := s.Visible(row["titleId"].JS(), row["age_rating"])
			if err != nil {
				return automationPage{}, err
			}
			if !visible {
				continue
			}
		}
		item := copyJobFields(row, "id", "kind", "titleId", "titleName", "state", "attempts", "nextAt", "message", "updatedAt")
		events, err := scanRows(s, "SELECT kind,message,at FROM background_events WHERE job_id=? ORDER BY at DESC,rowid DESC LIMIT 10", row["id"].JS())
		if err != nil {
			return automationPage{}, err
		}
		log := make([]*jsjson.Object, 0, len(events))
		for _, event := range events {
			log = append(log, copyJobFields(event, "kind", "message", "at"))
		}
		item.Set("events", log)
		result.Jobs = append(result.Jobs, item)
	}
	return result, nil
}

func parseAutomationCursor(token, scope string) (any, string, error) {
	if token == "" {
		return nil, "", nil
	}
	invalid := api.Fail(400, "The job cursor is invalid for these filters or profile.")
	if len(token) > 512 || !jobToken.MatchString(token) {
		return nil, "", invalid
	}
	if len(token)%4 == 1 {
		token = token[:len(token)-1]
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return nil, "", invalid
	}
	decoded, err := jsjson.Parse(string(raw))
	cursor, ok := decoded.(*jsjson.Object)
	if err != nil || !ok || cursor.Len() != 3 {
		return nil, "", invalid
	}
	key, _ := cursor.Get("scope")
	at, _ := cursor.Get("at")
	instant, validTime := at.(float64)
	v, _ := cursor.Get("id")
	id, validID := v.(string)
	if key != scope || !validTime || instant < 0 || instant > 9007199254740991 || math.Trunc(instant) != instant || !validID || !jobID.MatchString(id) {
		return nil, "", invalid
	}
	return int64(instant), id, nil
}

func (c *backgroundControl) configure(r *api.Request) (api.Response, error) {
	input, err := shaped(r, false, automationFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		for _, pair := range []struct{ field, kind string }{
			{"acquisition", "acquire"}, {"library", "library"}, {"iptv", "iptv"},
		} {
			if enabled, _ := input.Get(pair.field); enabled == true && !c.worker.CanRun(pair.kind) {
				return api.Fail(503, "settings.automation."+pair.field+" requires a native "+pair.kind+" job owner.")
			}
		}
		if input.flag("acquisition") && !c.worker.CanRun("upgrade") {
			required, err := backgroundjobs.ActiveUpgradePolicies(w)
			if err != nil {
				return err
			}
			if required {
				return api.Fail(503, "active acquisition_upgrade_policies require a native upgrade job owner")
			}
		}
		input.Set("actorId", w.Profile.ID)
		input.Set("revision", randomID())
		data, err := jsjson.Marshal(input.Object)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO settings (key,value) VALUES ('automation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", string(data))
		return err
	}); err != nil {
		return api.Response{}, err
	}
	defer c.worker.Interrupt()
	var result automationPage
	err = r.Read(func(s *api.Scope) error {
		if err := s.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		var err error
		result, err = automationStatus(s, nil)
		return err
	})
	return api.JSON(result), err
}

func (c *backgroundControl) retry(r *api.Request) (api.Response, error) {
	err := r.Write(func(w *api.Writing) error {
		if err := w.RequireAcquisitionAdministrator(); err != nil {
			return err
		}
		id := r.Param("job")
		row, err := firstRow(w, `SELECT j.title_id,j.kind,j.state,j.lease_until,j.data FROM background_jobs j WHERE j.id=?`, id)
		if err != nil {
			return err
		}
		if row == nil {
			return api.Fail(404, "Background job unavailable.")
		}
		if !row["title_id"].IsNull() {
			if _, err := w.TitleRow(scanText(row, "title_id")); err != nil {
				return err
			}
		}
		if kind := scanText(row, "kind"); !c.worker.CanRun(kind) {
			return api.Fail(503, "This "+kind+" job has no native owner.")
		}
		now := w.Now()
		if scanText(row, "state") == "running" && api.Number(row["lease_until"].JS()) > float64(now) {
			return api.Fail(409, "This job is still running.")
		}
		raw, err := jsjson.Parse(scanText(row, "data"))
		if err != nil {
			return api.ErrUnproven
		}
		data := jsjson.NewObject()
		jsjson.Spread(data, raw)
		data.Set("failures", 0)
		encoded, err := jsjson.Marshal(data)
		if err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE background_jobs SET state='queued',next_at=0,data=?,message='Retry requested.',updated_at=? WHERE id=?", string(encoded), now, id); err != nil {
			return err
		}
		setting, err := firstRow(w, "SELECT json_extract(value,'$.actorId') actor FROM settings WHERE key='automation'")
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO background_events VALUES (?,?,?,?,?,?)", randomID(), id, setting["actor"].JS(),
			"retry", "Administrator requested a retry. Existing payload association is retained.", now)
		return err
	})
	if err == nil {
		c.worker.Wake()
	}
	return api.JSON(vodOK), err
}
