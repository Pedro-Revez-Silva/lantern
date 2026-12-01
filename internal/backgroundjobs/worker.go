package backgroundjobs

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const (
	OwnerVariable = "LANTERN_BACKGROUND_WORK_OWNER"
	Group         = "background-work"
	pollInterval  = 5 * time.Second
	heartbeat     = 15 * time.Second
	leaseDuration = 120 * time.Second
)

var kinds = [...]string{"acquire", "upgrade", "library", "iptv"}

type Config struct {
	ActorID, Revision                    string
	Acquisition, Library, IPTV           bool
	SearchEvery, LibraryEvery, IPTVEvery time.Duration
}

func (c Config) Enabled(kind string) bool {
	switch kind {
	case "acquire", "upgrade":
		return c.Acquisition
	case "library":
		return c.Library
	case "iptv":
		return c.IPTV
	default:
		return false
	}
}

type Job struct {
	ID, Kind, Target, Owner, Signature string
	TitleID                            *string
	PreviousState, PreviousMessage     string
	Config                             Config
	Data                               *jsjson.Object
	legacyArray                        []any
}

type Outcome struct {
	State, Message string
	Delay          *time.Duration
}

type Target struct {
	Name, Signature string
	TitleID         *string
	Enabled         bool
}

type Handler struct {
	Run              func(context.Context, *Attempt) (Outcome, error)
	Targets          func(*api.Background, Config) ([]Target, error)
	Check            func(*api.Background, Job, api.Profile) error
	CheckBeforeActor func(*api.Background, Job) error
}

type Timer struct {
	Run  func(context.Context)
	Wake func()
}

type Worker struct {
	Kernel     *api.Kernel
	Logger     *slog.Logger
	Handlers   map[string]Handler
	Timers     map[string]Timer
	DVREnabled bool
	Parked     map[string]bool
	Observe    func(kind string, recovered bool) func(outcome string)

	serial    sync.Mutex
	active    sync.Mutex
	interrupt context.CancelFunc
	wake      chan struct{}
}

func New(kernel *api.Kernel, logger *slog.Logger, handlers map[string]Handler) *Worker {
	return &Worker{Kernel: kernel, Logger: logger, Handlers: handlers, wake: make(chan struct{}, 1)}
}

func (w *Worker) Validate(ctx context.Context) error {
	var missing []string
	for _, kind := range kinds {
		h := w.Handlers[kind]
		if (kind == "acquire" || kind == "upgrade") && h.Run == nil {
			continue
		}
		if h.Run == nil || ((kind == "acquire" || kind == "upgrade") && (h.Targets == nil || kind == "acquire" && h.Check == nil || kind == "upgrade" && h.CheckBeforeActor == nil)) {
			missing = append(missing, kind)
		}
	}
	requiredTimers := []string{"job-event-retention"}
	if w.DVREnabled {
		requiredTimers = append(requiredTimers, "dvr-capture", "dvr-edits", "dvr-rules", "dvr-episode-rules")
	}
	for _, timer := range requiredTimers {
		h := w.Timers[timer]
		if h.Run == nil || ((timer == "dvr-rules" || timer == "dvr-episode-rules") && h.Wake == nil) {
			missing = append(missing, timer)
		}
	}
	if len(missing) != 0 {
		return fmt.Errorf("native background work is incomplete: missing %s", strings.Join(missing, ", "))
	}
	return w.Kernel.BackgroundRead(ctx, w.checkQueue)
}

func (w *Worker) CanRun(kind string) bool {
	return w != nil && w.Handlers[kind].Run != nil && !w.Parked[kind]
}

func (w *Worker) checkQueue(b *api.Background) error {
	config, err := ReadConfig(b)
	if err != nil {
		return fmt.Errorf("cannot read settings.automation: %w", err)
	}
	for _, kind := range kinds {
		if config.Enabled(kind) && !w.CanRun(kind) {
			field := kind
			if kind == "acquire" || kind == "upgrade" {
				field = "acquisition"
			}
			return fmt.Errorf("settings.automation.%s is enabled but %s has no native owner", field, kind)
		}
	}
	rows, err := b.Query(`SELECT kind,state,COUNT(*) FROM background_jobs
		WHERE state NOT IN ('completed','failed','cancelled') GROUP BY kind,state ORDER BY kind,state`)
	if err != nil {
		return err
	}
	defer rows.Close()
	var blocked []string
	for rows.Next() {
		var kind, state string
		var count int
		if err := rows.Scan(&kind, &state, &count); err != nil {
			return err
		}
		if !w.CanRun(kind) {
			blocked = append(blocked, fmt.Sprintf("%d %q (%q)", count, kind, state))
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(blocked) > 0 {
		return fmt.Errorf("outstanding background_jobs rows have no native owner: %s", strings.Join(blocked, ", "))
	}
	return nil
}

func CheckAcquisitionState(b *api.Background) error {
	for _, source := range []struct{ table, filter string }{
		{"arr_routes", "kind='movie' AND tier='standard'"},
		{"arr_series_routes", "kind='series' AND tier='standard'"},
		{"arr_submissions", "tier='standard' AND resolved_at IS NULL"},
		{"arr_series_submissions", "tier='standard' AND resolved_at IS NULL"},
	} {
		var exists bool
		err := b.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)", source.table).Scan(&exists)
		if err != nil {
			return err
		}
		if exists {
			if err := b.QueryRow("SELECT EXISTS(SELECT 1 FROM " + source.table + " WHERE " + source.filter + ")").Scan(&exists); err != nil {
				return err
			}
			if exists {
				return fmt.Errorf("downloading is configured in %s", source.table)
			}
		}
	}
	return nil
}

func (w *Worker) Start(ctx context.Context) error {
	if err := w.Validate(ctx); err != nil {
		return err
	}
	work, stop := context.WithCancel(ctx)
	w.Kernel.OnClose(stop)
	for _, timer := range w.Timers {
		w.Kernel.Go(func(context.Context) { timer.Run(work) })
	}
	w.Kernel.Go(func(context.Context) { w.run(work) })
	return nil
}

func (w *Worker) Wake() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

func (w *Worker) Interrupt() {
	w.active.Lock()
	defer w.active.Unlock()
	if w.interrupt != nil {
		w.interrupt()
	}
	w.Wake()
}

func (w *Worker) run(ctx context.Context) {
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()
	w.Wake()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-w.wake:
		}
		if ctx.Err() != nil {
			return
		}
		worked, err := w.RunOnce(ctx)
		if err != nil && ctx.Err() == nil {
			w.Logger.Error("Lantern background worker failed", "error_type", fmt.Sprintf("%T", err))
		}
		if worked && err == nil {
			w.Wake()
		}
	}
}

func ReadConfig(b *api.Background) (Config, error) {
	config := Config{SearchEvery: 30 * time.Minute, LibraryEvery: time.Hour, IPTVEvery: 6 * time.Hour}
	var text string
	err := b.QueryRow("SELECT value FROM settings WHERE key='automation'").Scan(&text)
	if errors.Is(err, sql.ErrNoRows) {
		return config, nil
	}
	if err != nil {
		return Config{}, err
	}
	raw, err := jsjson.Parse(text)
	if err != nil {
		return Config{}, api.ErrUnproven
	}
	obj, ok := raw.(*jsjson.Object)
	if !ok {
		return Config{}, api.ErrUnproven
	}
	for _, field := range []struct {
		key string
		dst *string
	}{{"actorId", &config.ActorID}, {"revision", &config.Revision}} {
		if value, found := obj.Get(field.key); found && value != nil {
			str, ok := value.(string)
			if !ok {
				return Config{}, api.ErrUnproven
			}
			*field.dst = str
		}
	}
	for _, field := range []struct {
		key string
		dst *bool
	}{{"acquisition", &config.Acquisition}, {"library", &config.Library}, {"iptv", &config.IPTV}} {
		if value, found := obj.Get(field.key); found {
			enabled, ok := value.(bool)
			if !ok {
				return Config{}, api.ErrUnproven
			}
			*field.dst = enabled
		}
	}
	for _, field := range []struct {
		key string
		dst *time.Duration
	}{{"searchMinutes", &config.SearchEvery}, {"libraryMinutes", &config.LibraryEvery}, {"iptvMinutes", &config.IPTVEvery}} {
		if value, found := obj.Get(field.key); found {
			minutes := api.Number(value)
			if math.IsNaN(minutes) || math.Abs(minutes) > float64(math.MaxInt64/int64(time.Minute)) {
				return Config{}, api.ErrUnproven
			}
			*field.dst = time.Duration(minutes * float64(time.Minute))
		}
	}
	return config, nil
}

func id() string {
	var raw [16]byte
	rand.Read(raw[:])
	return hex.EncodeToString(raw[:])
}

func messageText(message string) string {
	chars := utf16.Encode([]rune(message))
	if len(chars) > 1000 {
		return string(utf16.Decode(chars[:1000]))
	}
	return message
}

func addEvent(b *api.Background, jobID, kind, message string, at int64, config Config) error {
	var actor any
	if config.ActorID != "" {
		actor = config.ActorID
	}
	_, err := b.Exec("INSERT INTO background_events VALUES (?,?,?,?,?,?)", id(), jobID, actor, kind, messageText(message), at)
	return err
}

func (w *Worker) synchronize(ctx context.Context, config Config) error {
	for _, kind := range kinds {
		h := w.Handlers[kind]
		if h.Targets == nil || !w.CanRun(kind) {
			continue
		}
		var targets []Target
		if err := w.Kernel.BackgroundRead(ctx, func(b *api.Background) error {
			var err error
			targets, err = h.Targets(b, config)
			return err
		}); err != nil {
			return err
		}
		for _, target := range targets {
			if err := w.Kernel.BackgroundWrite(ctx, func(b *api.Background) error {
				current, err := ReadConfig(b)
				if err != nil || current != config {
					return err
				}
				return syncTarget(b, kind, target, current)
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

func syncTarget(b *api.Background, kind string, target Target, config Config) error {
	now := b.Now()
	var jobID, signature, state string
	var due int64
	err := b.QueryRow("SELECT id,signature,state,lease_until FROM background_jobs WHERE kind=? AND target=?", kind, target.Name).Scan(&jobID, &signature, &state, &due)
	if errors.Is(err, sql.ErrNoRows) {
		if !target.Enabled {
			return nil
		}
		_, err = b.Exec(`INSERT INTO background_jobs (id,kind,target,title_id,signature,updated_at)
			VALUES (?,?,?,?,?,?) ON CONFLICT(kind,target) DO NOTHING`, id(), kind, target.Name, target.TitleID, target.Signature, now)
		return err
	}
	if err != nil || state == "running" && due > now {
		return err
	}
	if !target.Enabled && state != "cancelled" {
		_, err = b.Exec(`UPDATE background_jobs SET state='cancelled',owner=NULL,lease_until=0,
			message='Automation is disabled or no approved interest remains.',updated_at=? WHERE id=?`, now, jobID)
		if err != nil {
			return err
		}
		return addEvent(b, jobID, "cancelled", "Existing media and downloader payloads were left intact.", now, config)
	}
	if target.Enabled && (signature != target.Signature || state == "cancelled") {
		_, err = b.Exec(`UPDATE background_jobs SET state='queued',signature=?,next_at=0,owner=NULL,lease_until=0,
			message='Request or configuration changed.',updated_at=? WHERE id=?`, target.Signature, now, jobID)
	}
	return err
}

func (w *Worker) claim(ctx context.Context) (*Job, bool, error) {
	var config Config
	if err := w.Kernel.BackgroundRead(ctx, func(b *api.Background) error {
		var err error
		config, err = ReadConfig(b)
		return err
	}); err != nil {
		return nil, false, err
	}
	if err := w.synchronize(ctx, config); err != nil {
		return nil, false, err
	}
	var job *Job
	var setAside bool
	err := w.Kernel.BackgroundWrite(ctx, func(b *api.Background) error {
		current, err := ReadConfig(b)
		if err != nil {
			return err
		}
		for _, kind := range []string{"library", "iptv"} {
			if w.CanRun(kind) {
				target := Target{Name: "default", Signature: current.Revision, Enabled: current.Enabled(kind)}
				if err := syncTarget(b, kind, target, current); err != nil {
					return err
				}
			}
		}
		now := b.Now()
		candidate := Job{Config: current}
		var data string
		err = b.QueryRow(`SELECT id,kind,target,title_id,state,message,signature,data FROM background_jobs
			WHERE (state IN ('queued','waiting','retry') AND next_at<=?) OR (state='running' AND lease_until<=?)
			ORDER BY next_at,updated_at,rowid LIMIT 1`, now, now).Scan(&candidate.ID, &candidate.Kind, &candidate.Target,
			&candidate.TitleID, &candidate.PreviousState, &candidate.PreviousMessage, &candidate.Signature, &data)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if !w.CanRun(candidate.Kind) {
			return fmt.Errorf("due %q job has no native owner", candidate.Kind)
		}
		raw, err := jsjson.Parse(data)
		candidate.Data, _ = raw.(*jsjson.Object)
		if array, ok := raw.([]any); ok && (candidate.Kind == "library" || candidate.Kind == "iptv") {
			candidate.Data = jsjson.NewObject()
			candidate.legacyArray = array
		}
		if err != nil || candidate.Data == nil {
			setAside = true
			return reviewUnreadablePayload(b, candidate.ID, now)
		}
		candidate.Owner = id()
		if _, err := b.Exec(`UPDATE background_jobs SET state='running',owner=?,lease_until=?,
			attempts=attempts+1,updated_at=? WHERE id=?`, candidate.Owner, now+leaseDuration.Milliseconds(), now, candidate.ID); err != nil {
			return err
		}
		switch candidate.PreviousState {
		case "waiting":
		case "running":
			err = addEvent(b, candidate.ID, "recovered", "Recovered an expired worker lease.", now, current)
		default:
			err = addEvent(b, candidate.ID, "started", "Background job started.", now, current)
		}
		job = &candidate
		return err
	})
	return job, setAside, err
}

func reviewUnreadablePayload(b *api.Background, id string, now int64) error {
	const message = "Stored background job payload is unreadable. Review or repair it before retrying."
	if _, err := b.Exec(`UPDATE background_jobs SET state='review',message=?,next_at=?,owner=NULL,lease_until=0,updated_at=?
		WHERE id=?`, message, now+initialRetryDelay.Milliseconds(), now, id); err != nil {
		return err
	}
	return addEvent(b, id, "review", message, now, Config{})
}
