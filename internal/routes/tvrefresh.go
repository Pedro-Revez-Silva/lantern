package routes

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"sync"
	"time"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/livetv"
	"lantern/internal/nodeenv"
	"lantern/internal/store"
	"lantern/internal/tvsource"
)

const (
	TVRefreshGroup   = "tv-dvr"
	tvGuideWarning   = "Channels refreshed, but the programme guide could not be refreshed. Previous guide data is retained."
	tvRefreshWarning = "IPTV could not be refreshed. Check the server’s playlist, guide and allowed stream hosts. Previous channel data is retained."
)

var tvRefreshTables = append(append([]store.Table{}, tvGuideTables...),
	store.Table{Name: "tv_guide_programmes", Columns: []string{"id", "guide_id", "title", "starts_at", "ends_at", "ratings"}},
	store.Table{Name: "tv_guide_declared_ends", Columns: []string{"programme_id", "declared_end"}},
	store.Table{Name: "tv_guide_episode_evidence", Columns: []string{"programme_id", "newness", "evidence"}},
	store.Table{Name: "tv_guide_ratings", Columns: []string{"system", "value", "programmes"}},
	store.Table{Name: "tv_programme_declared_ends", Columns: []string{"programme_id", "declared_end"}},
	store.Table{Name: "tv_guide_events", Columns: []string{"id", "actor_id", "channel_id", "kind", "detail", "at"}},
	store.Table{Name: "dvr_recordings", Columns: []string{"id", "channel_id", "age_rating", "state", "starts_at", "ends_at", "updated_at"}},
	store.Table{Name: "dvr_tracks", Columns: []string{"id", "recording_id"}},
	store.Table{Name: "dvr_fragments", Columns: []string{"track_id", "starts_at", "duration"}},
	store.Table{Name: "dvr_events", Columns: []string{"id", "recording_id", "kind", "message", "at"}},
)

var (
	channelIsMP4    = regexp.MustCompile(`(?i)\.mp4(?:\?|$)`)
	channelIsTS     = regexp.MustCompile(`(?i)\.ts(?:\?|$)`)
	tvSourceSalt    = regexp.MustCompile(`^[a-f0-9]{64}$`)
	errTVSourceSalt = errors.New("TV source revisions need a salt")
)

type tvRefresh struct {
	keys           recordingEnv
	source         tvsource.Source
	selection      tvSelection
	signature      string
	demo           bool
	publishesGuide bool
	tuners         *liveRegistry

	mu                    sync.Mutex
	loadedAt, attemptedAt time.Time
	loading               *tvRefreshAttempt
	recoveryRevision      string
	catalog               tvCatalog
	previousPlayback      tvCatalog
	pendingPlayback       tvCatalog
	rulesWake             func()
}

type tvRefreshAttempt struct {
	done        chan struct{}
	err         error
	cancelled   bool
	replacement *tvRefreshAttempt
}

type tvCatalog struct {
	generation      *string
	warning         *string
	channels        map[string]tvLoadedChannel
	revision        string
	catchupRevision string
	catchups        map[string]livetv.CatchupHint
}

func newTVRefresh(env nodeenv.Options) *tvRefresh {
	opt := env.TV
	var playlist, guide, allowed any
	if opt.PlaylistDefined {
		playlist = opt.Playlist
	}
	if opt.GuideDefined {
		guide = opt.Guide
	}
	if opt.AllowedOrigins != nil {
		allowed = opt.AllowedOrigins
	}
	signature, err := jsjson.Marshal([]any{playlist, guide, allowed})
	if err != nil {
		panic(err)
	}
	addresses := append([]string{opt.Playlist, opt.Guide}, opt.AllowedOrigins...)
	return &tvRefresh{
		keys: newRecordingEnv(env), source: tvsource.NewSource(addresses...), demo: env.Demo,
		selection: parseTVSelection(opt.ProgramSelections), signature: digestText(string(signature)),
		tuners: newLiveRegistry(opt),
	}
}

func (g *tvRefresh) routes() []api.Route {
	withheld := ""
	if g.keys.tv.TunerOwner != "lanternd" {
		withheld = "LANTERN_TV_TUNER_OWNER must be lanternd"
	}
	return []api.Route{
		{Group: TVRefreshGroup, Method: http.MethodPost, Path: "tv/refresh", Tables: tvRefreshTables, NotReady: "native TV and DVR cutover pending", Withheld: withheld, Start: g.start, Handle: g.guide},
		{Group: TVRefreshGroup, Method: http.MethodGet, Path: "tv", Tables: tvRefreshTables, NotReady: "native TV and DVR cutover pending", Withheld: withheld, Handle: g.guide},
		{Group: TVRefreshGroup, Method: http.MethodGet, Path: "tv/channel/:channel/*", Tables: tvRefreshTables, NotReady: "native TV and DVR cutover pending", Withheld: withheld, Handle: g.guide},
		{Group: TVRefreshGroup, Method: http.MethodGet, Path: "tv/manage", Tables: tvRefreshTables, Handle: g.manage},
		{Group: TVRefreshGroup, Method: http.MethodPost, Path: "tv/manage/mapping/*", Tables: tvRefreshTables, Handle: g.mapping},
		{Group: TVRefreshGroup, Method: http.MethodPost, Path: "tv/manage/rating/*", Tables: tvRefreshTables, Handle: g.rating},
		{Group: TVRefreshGroup, Method: http.MethodPatch, Path: "tv/channel/:channel/*", Tables: tvRefreshTables, Handle: g.classifyChannel},
		{Group: TVRefreshGroup, Method: http.MethodPost, Path: "tv/favorite/:channel/*", Tables: tvRefreshTables, Handle: g.favorite},
	}
}

func (g *tvRefresh) start(*api.Kernel) string {
	g.publishesGuide = true
	return ""
}

type tvRefreshWrite func(func(*api.Writing) error) error

func (g *tvRefresh) refresh(ctx context.Context, force bool, write tvRefreshWrite) error {
	if g.keys.tv.Playlist == "" {
		return nil
	}
	var cancelled *tvRefreshAttempt
	for ctx.Err() == nil {
		g.mu.Lock()
		current := g.loading
		if cancelled != nil && cancelled.replacement != nil {
			current = cancelled.replacement
		}
		if current != nil {
			if cancelled != nil {
				cancelled.replacement = current
			}
			g.mu.Unlock()
			select {
			case <-current.done:
				if !current.cancelled {
					return current.err
				}
				cancelled = current
			case <-ctx.Done():
				return ctx.Err()
			}
			continue
		}
		if cancelled == nil && !force && (time.Since(g.loadedAt) < time.Hour || time.Since(g.attemptedAt) < time.Minute) {
			g.mu.Unlock()
			return nil
		}
		g.attemptedAt = time.Now()
		attempt := &tvRefreshAttempt{done: make(chan struct{})}
		if cancelled != nil {
			cancelled.replacement = attempt
		}
		g.loading = attempt
		g.mu.Unlock()
		return g.completeRefresh(ctx, write, attempt)
	}
	return ctx.Err()
}

func (g *tvRefresh) completeRefresh(ctx context.Context, write tvRefreshWrite, attempt *tvRefreshAttempt) error {
	catalog, err := g.fetchAndPublish(ctx, write)
	g.mu.Lock()
	defer g.mu.Unlock()
	defer close(attempt.done)
	g.loading = nil
	g.pendingPlayback = tvCatalog{}
	var refusal *api.Error
	switch {
	case err == nil:
		g.loadedAt = time.Now()
		if g.catalog.revision != catalog.revision {
			g.previousPlayback = g.catalog
		}
		g.catalog = catalog
	case errors.As(err, &refusal) || errors.Is(err, context.Canceled) || ctx.Err() != nil:
		g.attemptedAt = time.Time{}
		attempt.err = err
		attempt.cancelled = ctx.Err() != nil
	default:
		warning := tvRefreshWarning
		g.catalog.warning = &warning
	}
	return attempt.err
}

func (g *tvRefresh) fetchAndPublish(ctx context.Context, write tvRefreshWrite) (tvCatalog, error) {
	channels, catalog, err := g.loadPlaylist(ctx)
	if err != nil {
		return catalog, err
	}
	guide := &tvsource.Guide{}
	if g.keys.tv.Guide != "" {
		text, _, err := g.source.Read(ctx, g.keys.tv.Guide, tvsource.GuideBytes)
		var document tvsource.Guide
		if err == nil {
			document, err = tvsource.ParseGuide(text)
		}
		if err != nil {
			guide = nil
			warning := tvGuideWarning
			catalog.warning = &warning
		} else {
			guide = &document
		}
	}
	generation := newID()
	catalog.generation = &generation
	g.mu.Lock()
	g.pendingPlayback = catalog
	g.mu.Unlock()
	err = write(func(w *api.Writing) error {
		if err := g.publish(w, channels, guide, generation); err != nil {
			return err
		}
		if err := tvSetting(w, tvPlaybackRevisionKey, catalog.revision); err != nil {
			return err
		}
		return tvSetting(w, tvCatchupRevisionKey, catalog.catchupRevision)
	})
	return catalog, err
}

const (
	tvPlaybackRevisionKey = "tv_playback_catalog_revision"
	tvCatchupRevisionKey  = "tv_catchup_catalog_revision"
)

func (g *tvRefresh) loadPlaylist(ctx context.Context) ([]tvLoadedChannel, tvCatalog, error) {
	text, base, err := g.source.Read(ctx, g.keys.tv.Playlist, tvsource.PlaylistBytes)
	if err != nil {
		return nil, tvCatalog{}, err
	}
	playlist, err := tvsource.ParsePlaylist(text, base)
	if err != nil {
		return nil, tvCatalog{}, err
	}
	channels := make([]tvLoadedChannel, 0, len(playlist))
	catalog := tvCatalog{channels: make(map[string]tvLoadedChannel, len(playlist)), catchups: make(map[string]livetv.CatchupHint)}
	for _, channel := range playlist {
		id := "tv-" + digestText(jsstring.WellFormed(channel.GuideID + ":" + channel.Name))[:24]
		item := tvLoadedChannel{channel, id}
		catalog.channels[id] = item
		if hint, ok := livetv.CatchupDeclaration(channel.Attributes); ok {
			catalog.catchups[id] = hint
		}
		channels = append(channels, item)
	}
	pairs := make([][2]string, 0, len(catalog.channels))
	for _, id := range slices.Sorted(maps.Keys(catalog.channels)) {
		pairs = append(pairs, [2]string{id, catalog.channels[id].URL.String()})
	}
	encoded, err := jsjson.Marshal(pairs)
	if err != nil {
		return nil, tvCatalog{}, err
	}
	catalog.revision = digestText(string(encoded))
	hints := make([][4]string, 0, len(catalog.catchups))
	for _, id := range slices.Sorted(maps.Keys(catalog.catchups)) {
		hint := catalog.catchups[id]
		hints = append(hints, [4]string{id, hint.Mode, hint.Source, hint.Days})
	}
	encoded, err = jsjson.Marshal(hints)
	if err != nil {
		return nil, tvCatalog{}, err
	}
	catalog.catchupRevision = digestText(string(encoded))
	return channels, catalog, nil
}

func (g *tvRefresh) playbackChannel(ctx context.Context, channel, revision string) tvLoadedChannel {
	if catalog := g.knownPlaybackCatalog(revision); catalog.channels != nil {
		return catalog.channels[channel]
	}
	return g.recoverCatalog(ctx, revision, "").channels[channel]
}

func (g *tvRefresh) knownPlaybackCatalog(revision string) tvCatalog {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, catalog := range [...]tvCatalog{g.catalog, g.pendingPlayback, g.previousPlayback} {
		if catalog.revision == revision && revision != "" {
			return catalog
		}
	}
	return tvCatalog{}
}

func (g *tvRefresh) recoverCatalog(ctx context.Context, revision, catchup string) tvCatalog {
	if revision == "" {
		return tvCatalog{}
	}
	matches := func(c tvCatalog) bool {
		return c.revision == revision && (catchup == "" || c.catchupRevision == catchup)
	}
	recovery := revision + catchup
	for {
		g.mu.Lock()
		switch {
		case matches(g.catalog):
			catalog := g.catalog
			g.mu.Unlock()
			return catalog
		case g.loading != nil:
			current := g.loading
			g.mu.Unlock()
			select {
			case <-current.done:
				continue
			case <-ctx.Done():
				return tvCatalog{}
			}
		case g.publishesGuide || g.recoveryRevision == recovery && time.Since(g.attemptedAt) < time.Minute:
			g.mu.Unlock()
			return tvCatalog{}
		}
		attempt := &tvRefreshAttempt{done: make(chan struct{})}
		g.loading, g.attemptedAt, g.recoveryRevision = attempt, time.Now(), recovery
		g.mu.Unlock()
		_, catalog, err := g.loadPlaylist(ctx)
		g.mu.Lock()
		valid := err == nil && matches(catalog)
		if valid {
			if g.catalog.revision != catalog.revision {
				g.previousPlayback = g.catalog
			}
			g.catalog = catalog
		} else if ctx.Err() != nil {
			g.recoveryRevision = ""
			attempt.cancelled = true
		}
		g.loading = nil
		close(attempt.done)
		g.mu.Unlock()
		if !valid {
			return tvCatalog{}
		}
		return catalog
	}
}

func (g *tvRefresh) currentCatalog() tvCatalog {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.catalog
}

func (g *tvRefresh) wakeRecordingRules() {
	if g.rulesWake != nil {
		g.rulesWake()
	}
}

func (g *tvRefresh) guide(r *api.Request) (api.Response, error) {
	force := r.HTTP.Method == http.MethodPost
	require := func(s *api.Scope) error {
		if force {
			_, err := s.RequireAdministrator()
			return err
		}
		return nil
	}
	var err error
	if force {
		err = r.Read(require)
	}
	if err != nil {
		return api.Response{}, refreshProfileError(err, force)
	}
	err = g.refresh(r.Context(), force, func(work func(*api.Writing) error) error {
		return r.Write(func(w *api.Writing) error {
			if err := require(&w.Scope); err != nil {
				return err
			}
			return work(w)
		})
	})
	if err != nil {
		return api.Response{}, refreshProfileError(err, force)
	}
	if force {
		g.wakeRecordingRules()
	}
	if g.demo && g.keys.tv.Playlist == "" {
		if err := ensureNativeTVDemo(r); err != nil {
			return api.Response{}, refreshProfileError(err, force)
		}
	}
	var response any
	read := func(s *api.Scope) error {
		if err := require(s); err != nil {
			return err
		}
		admin, err := tvAdministrator(s)
		if err != nil {
			return err
		}
		snapshot, err := g.snapshot(s, admin)
		if err != nil {
			return err
		}
		model, err := (tvGuideRoutes{queries: g.keys}).readModel(s, snapshot)
		if err != nil {
			return err
		}
		if id := r.Param("channel"); id != "" {
			response, err = model.detail(id)
		} else {
			filters := r.SearchEntries()
			if force {
				filters = nil
			}
			response, err = model.list(filters)
		}
		return err
	}
	for range 3 {
		err = r.Read(read)
		switch {
		case errors.Is(err, errTVSourceSalt):
			if err := r.Write(ensureTVSourceSalt); err != nil {
				return api.Response{}, refreshProfileError(err, force)
			}
		case errors.Is(err, errTVCatalogChanged):
			continue
		case err != nil:
			return api.Response{}, refreshProfileError(err, force)
		default:
			return api.JSON(response), nil
		}
	}
	return api.Response{}, api.Busy()
}

var errTVCatalogChanged = errors.New("TV catalog changed while reading the guide")

func refreshProfileError(err error, force bool) error {
	var refusal *api.Error
	if errors.As(err, &refusal) && refusal.Status == http.StatusConflict && refusal.Message == api.MessageProfileSwitched {
		message := "The active profile changed. Reload the channel."
		if force {
			message = api.MessageProfileChanged
		}
		return api.Fail(http.StatusConflict, message)
	}
	return err
}

func tvAdministrator(s *api.Scope) (bool, error) {
	if s.Profile.AccountID == api.DemoHousehold {
		return false, nil
	}
	admin, err := firstRow(s, `SELECT 1 FROM accounts a JOIN profiles p ON p.account_id=a.id
		WHERE p.id=? AND a.disabled=0 AND p.disabled=0 AND p.is_manager=1 AND a.is_admin=1`, s.Profile.ID)
	return admin != nil, err
}

func (g *tvRefresh) snapshot(q recordingQueries, admin bool) (tvGuideSnapshot, error) {
	catalog := g.currentCatalog()
	snapshot := tvGuideSnapshot{
		Version: 1, Configured: g.keys.tv.Playlist != "", Demo: g.demo, PlaylistKey: g.keys.playlistKey,
		GuideKey: g.keys.guideKey, Warning: catalog.warning, Administrator: admin,
		Generation: catalog.generation, InvalidSelection: g.selection.problem != "",
		Bindings: make(map[string]string), Channels: make(map[string]tvGuideFeed), WithoutStream: make(map[string]string),
	}
	generation, err := firstRow(q, "SELECT value FROM settings WHERE key='tv_native_refresh_generation'")
	if err != nil {
		return snapshot, err
	}
	if catalog.generation != nil && !jsEqual(generation["value"], *catalog.generation) {
		return snapshot, errTVCatalogChanged
	}
	if catalog.generation == nil && generation != nil {
		value, ok := generation["value"].Text()
		if !ok {
			return snapshot, api.ErrUnproven
		}
		snapshot.Generation = &value
	}
	for id := range g.selection.entries {
		snapshot.Bindings[id] = g.selection.binding(id)
	}
	for id, c := range catalog.channels {
		address := c.URL.String()
		feed := tvGuideFeed{Available: g.source.Allowed(c.URL), Format: "hls"}
		switch {
		case channelIsMP4.MatchString(address):
			feed.Format = "file"
		case channelIsTS.MatchString(address):
			feed.Format = "transport"
		}
		snapshot.Channels[id] = feed
	}
	if !admin {
		return snapshot, nil
	}
	salt, err := currentTVSourceSalt(q)
	if err != nil {
		return snapshot, err
	}
	rows, err := scanRows(q, "SELECT id FROM tv_channels WHERE present=1")
	if err != nil {
		return snapshot, err
	}
	for _, row := range rows {
		id, ok := row["id"].Text()
		if !ok {
			return snapshot, api.ErrUnproven
		}
		if feed, loaded := snapshot.Channels[id]; loaded {
			if salt == nil {
				return snapshot, errTVSourceSalt
			}
			feed.Revision = g.classificationRevision(id, catalog.channels[id].URL.String(), salt)
			snapshot.Channels[id] = feed
		} else {
			snapshot.WithoutStream[id] = g.classificationRevision(id, "", salt)
		}
	}
	return snapshot, nil
}

func currentTVSourceSalt(q recordingQueries) ([]byte, error) {
	row, err := firstRow(q, "SELECT value FROM settings WHERE key='tv_programme_source_salt'")
	if err != nil {
		return nil, err
	}
	text, _ := row["value"].Text()
	if !tvSourceSalt.MatchString(text) {
		return nil, nil
	}
	return hex.DecodeString(text)
}

func ensureTVSourceSalt(w *api.Writing) error {
	if _, err := w.RequireAdministrator(); err != nil {
		return err
	}
	salt, err := currentTVSourceSalt(w)
	if err != nil || salt != nil {
		return err
	}
	return tvSetting(w, "tv_programme_source_salt", randomHex(32))
}

func tvProgrammeSourceRevision(id, address string, salt []byte) *string {
	if address == "" {
		return nil
	}
	mac := hmac.New(sha256.New, salt)
	mac.Write([]byte("lantern-programme-source-v1\x00" + id + "\x00" + address))
	revision := hex.EncodeToString(mac.Sum(nil))[:32]
	return &revision
}

func (g *tvRefresh) classificationRevision(id, address string, salt []byte) string {
	sourceRevision := tvProgrammeSourceRevision(id, address, salt)
	key := g.keys.playlistKey
	if binding := g.selection.binding(id); binding != "" {
		key = digestText(key + binding)
	}
	encoded, err := jsjson.Marshal([]any{id, key, g.signature, sourceRevision})
	if err != nil {
		panic(err)
	}
	return digestText(string(encoded))[:32]
}

func ensureNativeTVDemo(r *api.Request) error {
	var missing bool
	if err := r.Read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT COUNT(*) AS count FROM tv_channels WHERE id IN ('demo-cinema','demo-family')")
		missing = api.Number(row["count"].JS()) < 2
		return err
	}); err != nil || !missing {
		return err
	}
	return r.Write(func(w *api.Writing) error {
		_, err := w.Exec(`INSERT OR IGNORE INTO tv_channels (id,guide_id,name,number,channel_group,age_rating,sample) VALUES
			('demo-cinema','demo-cinema','Lantern Cinema',1,'Demo channels',12,1),
			('demo-family','demo-family','Lantern Family',2,'Demo channels',6,1)`)
		return err
	})
}
