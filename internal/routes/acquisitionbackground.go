package routes

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

func (a *acquisitionRoutes) background(k *api.Kernel) backgroundjobs.Handler {
	return backgroundjobs.Handler{
		Targets: a.acquisitionTargets,
		Check: func(b *api.Background, job backgroundjobs.Job, actor api.Profile) error {
			scope, err := approvedAcquisitionScope(&b.As(actor).Scope, job.Target)
			if err == nil && !scope.Approved {
				err = api.Fail(409, "No active approved request remains.")
			}
			return err
		},
		Run: func(ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
			return a.runAcquisitionJob(k, ctx, attempt)
		},
	}
}

func (a *acquisitionRoutes) acquisitionTargets(b *api.Background, config backgroundjobs.Config) ([]backgroundjobs.Target, error) {
	actor, available, err := b.LiveProfile(config.ActorID)
	if err != nil {
		return nil, err
	}
	s := &b.As(actor).Scope
	if available {
		available = s.RequireAcquisitionAdministrator() == nil
	}
	rows, err := scanAll(s, `SELECT id FROM titles WHERE id>? AND (
		EXISTS (SELECT 1 FROM interests i WHERE i.title_id=titles.id AND i.withdrawn=0)
		OR EXISTS (SELECT 1 FROM background_jobs j WHERE j.kind='acquire' AND j.title_id=titles.id)
	) ORDER BY id LIMIT 200`, a.cursor)
	if err != nil {
		return nil, err
	}
	out := make([]backgroundjobs.Target, 0, len(rows))
	for _, row := range rows {
		id := scanText(row, "id")
		scope, err := approvedAcquisitionScope(s, id)
		if err != nil {
			return nil, err
		}
		signature := config.Revision
		if available && scope.Approved {
			signature, err = a.acquisitionSignature(s, id, scope, config.Revision)
			if err != nil {
				signature = config.Revision + ":restricted"
			}
		}
		out = append(out, backgroundjobs.Target{Name: id, TitleID: &id, Signature: signature, Enabled: config.Acquisition && scope.Approved})
	}
	a.cursor = ""
	if len(rows) == 200 {
		a.cursor = out[len(out)-1].Name
	}
	return out, nil
}

func (a *acquisitionRoutes) acquisitionSignature(s *api.Scope, id string, scope acquisitionScope, revision string) (string, error) {
	row, _, err := acquisitionTitle(s, id)
	if err != nil {
		return "", err
	}
	model, err := catalogue.NewModel(s, a.env.Media)
	if err != nil {
		return "", err
	}
	title, err := model.Title(row)
	if err != nil {
		return "", err
	}
	_, policy, err := downloadPolicyFor(s, row)
	if err != nil {
		return "", err
	}
	episodes, seasons := [][]any{}, [][]any{}
	for _, episode := range title.Episodes {
		entry := []any{episode.ID, episode.FileID}
		if episode.Playable != nil && vod.Truthy(episode.Playable.SegmentID) {
			entry = append(entry, episode.Playable.VersionKey)
		}
		episodes = append(episodes, entry)
	}
	for _, season := range title.Seasons {
		seasons = append(seasons, []any{season.Number, season.EpisodeCount})
	}
	approval := jsjson.NewObject()
	approval.Set("approved", scope.Approved)
	approval.Set("seasons", acquisitionSeasons(scope.Seasons))
	parts := []any{revision, approval, policy, title.FileID, episodes, seasons}
	if a.arr != nil {
		signature, err := a.arr.Signature(s, id)
		if err != nil {
			return "", err
		}
		if signature != "" {
			parts = append(parts, signature)
		}
	} else if err := a.nativeScope(s, id); err != nil {
		return "", err
	}
	raw, err := jsjson.Marshal(parts)
	return digestText(string(raw)), err
}

func backgroundAcquisitionAccess(k *api.Kernel, ctx context.Context, attempt *backgroundjobs.Attempt) acquisitionAccess {
	actor := func(b *api.Background) (*api.Writing, error) {
		profile, found, err := b.LiveProfile(attempt.Config.ActorID)
		if err == nil && !found {
			err = api.Fail(403, "The administrator who enabled automation is no longer available.")
		}
		if err != nil {
			return nil, err
		}
		return b.As(profile), nil
	}
	access := acquisitionAccess{ctx: ctx, kernel: k, background: true}
	access.read = func(fn func(*api.Scope) error) error {
		return k.BackgroundRead(ctx, func(b *api.Background) error {
			if err := attempt.CheckIn(b); err != nil {
				return err
			}
			scope, err := actor(b)
			if err != nil {
				return err
			}
			return fn(&scope.Scope)
		})
	}
	access.write = func(fn func(*api.Writing) error) error {
		return attempt.Write(ctx, func(b *api.Background) error {
			w, err := actor(b)
			if err != nil {
				return err
			}
			return fn(w)
		})
	}
	access.claim = func(ctx context.Context, kind string, resources []api.ClaimResource, check func(*api.Scope) error) (*api.Claim, error) {
		return k.AcquireBackgroundClaim(ctx, kind, resources, func(b *api.Background) error {
			if err := attempt.CheckIn(b); err != nil {
				return err
			}
			w, err := actor(b)
			if err != nil {
				return err
			}
			return check(&w.Scope)
		})
	}
	return access
}

func acquisitionOutcome(state, message string) backgroundjobs.Outcome {
	return backgroundjobs.Outcome{State: state, Message: message}
}

func acquisitionWaiting(message string, seconds int) backgroundjobs.Outcome {
	result := acquisitionOutcome("waiting", message)
	wait := time.Duration(seconds) * time.Second
	result.Delay = &wait
	return result
}

func (a *acquisitionRoutes) runAcquisitionJob(k *api.Kernel, ctx context.Context, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
	access := backgroundAcquisitionAccess(k, ctx, attempt)
	id := attempt.Target
	due := backgroundjobs.Outcome{}
	if a.metadata != nil {
		more, err := a.metadata.LoadAcquisitionMetadata(ctx, k, attempt.ID, attempt.Owner, func(b *api.Background, title string) (MetadataJobApproval, error) {
			guard := MetadataJobApproval{ActorID: attempt.Config.ActorID}
			if err := attempt.CheckIn(b); err != nil {
				return guard, err
			}
			scope, err := approvedAcquisitionScope(&b.As(api.Profile{}).Scope, title)
			guard.Approved = scope.Approved
			if scope.Seasons != nil {
				guard.Seasons = make([]int64, 0, len(scope.Seasons))
				for _, season := range scope.Seasons {
					guard.Seasons = append(guard.Seasons, int64(season))
				}
			}
			return guard, err
		})
		if err != nil {
			return due, err
		}
		if more {
			return acquisitionWaiting("Loading native episode metadata for the approved season scope.", 15), nil
		}
	}
	var row media.Row
	var original string
	var scope acquisitionScope
	var title *catalogue.Title
	var arr bool
	err := access.read(func(s *api.Scope) error {
		var err error
		scope, err = approvedAcquisitionScope(s, id)
		if err != nil || !scope.Approved {
			return err
		}
		row, original, err = acquisitionTitle(s, id)
		if err != nil {
			return err
		}
		if a.arr != nil {
			arr, err = a.arr.RouteFor(s, id)
		} else {
			err = a.nativeScope(s, id)
		}
		if err != nil || arr {
			return err
		}
		model, err := catalogue.NewModel(s, a.env.Media)
		if err != nil {
			return err
		}
		title, err = model.Title(row)
		return err
	})
	if err != nil {
		return due, err
	}
	if !scope.Approved {
		return acquisitionOutcome("cancelled", "No active approved interest remains. Existing downloads were left intact."), nil
	}
	if arr {
		return a.arr.Acquire(ctx, attempt)
	}
	if title.ScopeAvailability(seasonJSONValues(scope.Seasons)) == "ready" {
		return acquisitionOutcome("completed", "The approved scope is available. Subtitle verification remains separate."), nil
	}
	if missing := a.missing(); len(missing) != 0 {
		return acquisitionOutcome("review", "Acquisition configuration needs: "+strings.Join(missing, ", ")+"."), nil
	}
	job, missingImport, err := a.trackedAcquisition(access, id, attempt)
	if err != nil {
		return due, err
	}
	if missingImport {
		return acquisitionOutcome("review", "A previously imported payload is missing. Restore or review it before replacement."), nil
	}
	if job != nil {
		return a.trackAcquisitionJob(access, row, original, scope, scanText(job, "id"), attempt)
	}
	return a.searchAcquisitionJob(access, row, original, title, scope, attempt)
}

func (a *acquisitionRoutes) trackedAcquisition(access acquisitionAccess, id string, attempt *backgroundjobs.Attempt) (media.Row, bool, error) {
	var job media.Row
	var missing bool
	err := access.read(func(s *api.Scope) error {
		linked, _ := attempt.Data.Get("downloadId")
		if vod.Truthy(linked) {
			var err error
			job, err = firstRow(s, "SELECT * FROM download_jobs WHERE id=? AND title_id=?", linked, id)
			if err != nil {
				return err
			}
			if job != nil {
				dest, err := a.upgradeDestination(s, scanText(job, "id"))
				if err != nil {
					return err
				}
				if dest != nil {
					job = nil
				}
			}
		}
		if scanText(job, "state") == "imported" {
			files, err := scanAll(s, "SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?", job["id"].JS())
			if err != nil {
				return err
			}
			resolver := media.NewPointResolver(a.env.Media, s)
			missing = len(files) == 0 || slices.ContainsFunc(files, func(f media.Row) bool { return !f["present"].Truthy() || !resolver.Readable(scanText(f, "path")) })
			if missing {
				return nil
			}
			data := jsjson.NewObject()
			for _, name := range attempt.Data.Keys() {
				if name != "downloadId" {
					value, _ := attempt.Data.Get(name)
					data.Set(name, value)
				}
			}
			attempt.Data = data
			job = nil
		}
		if job != nil {
			return nil
		}
		rows, err := scanAll(s, "SELECT * FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported') ORDER BY created_at,rowid LIMIT 20", id)
		if err != nil {
			return err
		}
		for _, row := range rows {
			dest, err := a.upgradeDestination(s, scanText(row, "id"))
			if err != nil {
				return err
			}
			if dest == nil {
				job = row
				break
			}
		}
		return nil
	})
	return job, missing, err
}

func (a *acquisitionRoutes) trackAcquisitionJob(access acquisitionAccess, title media.Row, original string, scope acquisitionScope, id string, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
	var out backgroundjobs.Outcome
	if err := attempt.LinkDownload(access.ctx, id); err != nil {
		return out, err
	}
	if err := a.reconcile(access, id, true); err != nil {
		return out, err
	}
	job, err := a.resultJob(access, id)
	if err != nil {
		return out, err
	}
	message := downloaderValue(job, "message")
	binding, _ := vod.Optional(job, "downloader").(acquisitionBinding)
	state := downloaderValue(job, "state")
	switch {
	case binding.Binding != "" && binding.Binding != "current":
		return acquisitionOutcome("review", message), nil
	case state == "failed":
		return acquisitionOutcome("review", "The tracked payload failed. Review the downloader before retrying."), nil
	case state == "unknown" && strings.HasPrefix(message, acquisitionTruncated):
		return acquisitionOutcome("review", "The downloader reports only a truncated identifier for this payload. Confirm its full BitTorrent v2 hash before import; nothing was resubmitted."), nil
	case state == "unknown" || state == "submitting":
		return acquisitionWaiting("Reconciling an uncertain dispatch by torrent hash; no duplicate will be submitted.", 60), nil
	case state == "imported":
		return acquisitionOutcome("review", "An imported payload is missing or the requested scope is incomplete. Review its files before replacement."), nil
	case state != "validating":
		return acquisitionWaiting("Tracking the downloader. Existing seeding rules remain unchanged.", 15), nil
	}
	details, err := a.downloadDetails(access, id)
	if err != nil {
		return out, err
	}
	files, _ := vod.Optional(details, "files").([]*jsjson.Object)
	files = slices.DeleteFunc(files, func(f *jsjson.Object) bool {
		return vod.Optional(f, "complete") != true || vod.Optional(f, "selected") != true
	})
	if scanText(title, "kind") != "series" {
		if len(files) != 1 {
			return acquisitionOutcome("review", "Choose the main film or edition from the downloaded files before import."), nil
		}
		_, err := a.importAcquisition(access, id, []importFileMapping{{index: int(api.Number(vod.Optional(files[0], "index")))}}, nil)
		return acquisitionOutcome("completed", "Media validated and imported. Subtitle verification remains pending."), err
	}
	var matched seriesMatch
	err = access.read(func(s *api.Scope) error {
		raw := vod.Optional(vod.Optional(details, "policy"), "release")
		release, _ := raw.(*jsjson.Object)
		if release == nil {
			release = jsjson.NewObject()
		}
		var err error
		matched, err = matchSeriesRelease(s, title, original, release, scope.Seasons)
		return err
	})
	if err != nil {
		return out, err
	}
	if !matched.Automatic {
		return acquisitionOutcome("review", matched.Message), nil
	}
	selected := map[string]bool{}
	pending := []importFileMapping{}
	unmapped, duplicated := len(files) == 0, false
	for _, file := range files {
		episode := downloaderValue(file, "suggestedEpisodeId")
		unmapped = unmapped || episode == "" || !slices.Contains(matched.EpisodeIDs, episode)
		duplicated = duplicated || selected[episode]
		selected[episode] = true
		if vod.Optional(file, "imported") != true {
			pending = append(pending, importFileMapping{index: int(api.Number(vod.Optional(file, "index"))), episode: episode})
		}
	}
	switch {
	case unmapped:
		return acquisitionOutcome("review", "Some downloaded video files are unmapped, combined or outside the reviewed release scope."), nil
	case duplicated:
		return acquisitionOutcome("review", "Multiple downloaded files map to the same episode. Choose the intended edition before import."), nil
	case len(pending) == 0:
		return acquisitionOutcome("review", "The remaining selected payload files need review before completion."), nil
	}
	imported, err := a.importAcquisition(access, id, pending[:min(100, len(pending))], nil)
	if err != nil {
		return out, err
	}
	if downloaderValue(imported, "state") == "imported" {
		return acquisitionWaiting("Reviewed episode files imported. Checking the remaining approved scope.", 1), nil
	}
	return acquisitionWaiting("Episode batch imported. Remaining files will be validated next.", 1), nil
}

type acquisitionQuery struct {
	text      string
	indexerID float64
}

func (a *acquisitionRoutes) searchAcquisitionJob(access acquisitionAccess, row media.Row, original string, title *catalogue.Title, scope acquisitionScope, attempt *backgroundjobs.Attempt) (backgroundjobs.Outcome, error) {
	base := backgroundjobs.Outcome{}
	var policy downloadJobPolicy
	var queries []acquisitionQuery
	var missing []catalogue.Episode
	isSeries := title.Kind == "series"
	for _, ep := range title.Episodes {
		if ep.Playable == nil && !vod.Truthy(ep.FileID) && (scope.Seasons == nil || slices.Contains(scope.Seasons, int(api.Number(ep.Season)))) {
			missing = append(missing, ep)
		}
	}
	id := scanText(row, "id")
	err := access.read(func(s *api.Scope) error {
		var err error
		policy, _, err = downloadPolicyFor(s, row)
		if err != nil || policy.Audio == "blocked" {
			return err
		}
		if !isSeries {
			queries = []acquisitionQuery{{}}
			return nil
		}
		queries, err = acquisitionQueries(s, row, original, missing)
		return err
	})
	if err != nil {
		return base, err
	}
	if policy.Audio == "blocked" {
		return acquisitionOutcome("review", strings.Join(policy.Reasons, " ")), nil
	}
	if len(queries) == 0 {
		return acquisitionOutcome("review", "Review source numbering, native episode metadata and season scope before automatic series acquisition."), nil
	}
	var best *releaseCandidate
	review := false
	for _, q := range queries {
		_, results, err := a.searchReleases(access, id, q.text, q.indexerID)
		if err != nil {
			return base, err
		}
		for _, r := range results {
			if len(r.Rejected) != 0 {
				continue
			}
			if len(r.Warnings) != 0 {
				review = true
				continue
			}
			if r.Seeders == nil || *r.Seeders <= 0 || r.Height == nil {
				continue
			}
			match, _ := r.Series.Get()
			if isSeries && (match == nil || !match.Automatic ||
				!slices.ContainsFunc(missing, func(e catalogue.Episode) bool { return slices.Contains(match.EpisodeIDs, api.JSString(e.ID)) })) {
				continue
			}
			if best == nil || compareReleaseCandidates(r, *best, true) < 0 {
				best = &r
			}
		}
		if best != nil {
			if cached, ok := a.cached(best.ID); ok {
				cached.expires = time.Now().Add(15 * time.Minute)
				a.cacheRelease(best.ID, cached)
			}
		}
	}
	if best == nil {
		if review {
			return acquisitionOutcome("review", "Release language or season scope needs recorded review before dispatch."), nil
		}
		return acquisitionOutcome("waiting", "No seeded release currently satisfies identity, source, audio and quality policy."), nil
	}
	seasons := scope.Seasons
	if match, _ := best.Series.Get(); match != nil {
		seasons = match.NativeSeasons
	}
	job, err := a.dispatchRelease(access, id, best.ID, "", seasons, attempt)
	if err != nil {
		return base, err
	}
	if err := attempt.LinkDownload(access.ctx, downloaderValue(job, "id")); err != nil {
		return base, err
	}
	result := acquisitionWaiting(downloaderValue(job, "message"), 15)
	if downloaderValue(job, "state") == "failed" {
		result.State = "review"
	}
	return result, nil
}

func acquisitionQueries(s *api.Scope, title media.Row, original string, missing []catalogue.Episode) ([]acquisitionQuery, error) {
	sources, err := scanAll(s, "SELECT * FROM series_sources WHERE title_id=? AND kind='prowlarr' AND mode<>'review' ORDER BY indexer_id,release_group", title["id"].JS())
	if err != nil {
		return nil, err
	}
	base := releaseString(original, scanText(title, "name")) + " " + releaseString(title["year"].JS(), "")
	var out []acquisitionQuery
	appendQuery := func(query string, source media.Row) {
		entry := acquisitionQuery{query, api.Number(source["indexer_id"].JS())}
		if !slices.Contains(out, entry) {
			out = append(out, entry)
		}
	}
	for _, source := range sources {
		aliases, err := scanAll(s, "SELECT season,number,episode_id FROM episode_aliases WHERE source_id=? ORDER BY season,number", source["id"].JS())
		if err != nil {
			return nil, err
		}
		for _, ep := range missing {
			match := slices.IndexFunc(aliases, func(row media.Row) bool { return row["episode_id"].JS() == ep.ID })
			if scanText(source, "mode") == "native" || match >= 0 {
				season := int(api.Number(ep.Season))
				if match >= 0 {
					season = int(api.Number(aliases[match]["season"].JS()))
				}
				appendQuery(jsstring.Trim(fmt.Sprintf("%s S%02d", base, season)), source)
				break
			}
		}
	}
	for _, source := range sources {
		targets, err := scanAll(s, "SELECT episode_id,scheme,coordinate FROM episode_coordinate_aliases WHERE source_id=? AND episode_id IS NOT NULL", source["id"].JS())
		if err != nil {
			return nil, err
		}
		for _, ep := range missing {
			match := slices.IndexFunc(targets, func(row media.Row) bool { return row["episode_id"].JS() == ep.ID })
			if match >= 0 {
				coord := scanText(targets[match], "coordinate")
				if scanText(targets[match], "scheme") == "absolute" {
					if len(coord) == 1 {
						coord = "0" + coord
					}
				} else {
					coord = strings.ReplaceAll(coord, "-", " ")
				}
				appendQuery(strings.Join(strings.Fields(base+" "+coord), " "), source)
				break
			}
		}
	}
	return out[:min(20, len(out))], nil
}
