package routes

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const (
	sonarrRestored      = "Lantern was restored from a backup taken before this series’ Sonarr changes were settled, so it sends Sonarr nothing more."
	sonarrRemoved       = "Sonarr no longer has this series. Lantern did not add it again."
	sonarrAdopted       = "Sonarr already has this series. Lantern adopted it without changing it and is matching its episodes."
	sonarrLocalFilesNow = "Lantern now has present files for this series and Sonarr does not have it. Adding it would put those files under Sonarr’s file management, so nothing was sent."
	sonarrIntentChanged = "The request, its episodes or this series’ acquisition policy changed while Lantern was checking Sonarr. Nothing was sent."
)

var arrStoredProviderID = regexp.MustCompile(`^[1-9][0-9]{0,15}$`)

func arrSeriesTVDB(title media.Row) (float64, string) {
	ids, err := jsjson.Parse(scanText(title, "external_ids"))
	if err != nil {
		return 0, "This series has no readable provider identity."
	}
	if arrValue(ids, "tvdb_conflict") != nil {
		return 0, "This series has two different TVDB identities from its provider metadata. Resolve them before routing it to Sonarr."
	}
	switch id := arrValue(ids, "tvdb").(type) {
	case nil:
		return 0, "This series has no TVDB identity in its provider metadata, so Sonarr cannot be asked for it exactly. Nothing was sent."
	case string:
		if arrStoredProviderID.MatchString(id) {
			if tvdb := arrProviderNumber(id); tvdb != 0 {
				return tvdb, ""
			}
		}
	case float64:
		if tvdb := arrProviderNumber(id); tvdb != 0 {
			return tvdb, ""
		}
	}
	return 0, "This series’ stored TVDB identity is not a positive whole number, so Sonarr cannot be asked for it exactly. Nothing was sent."
}

func (j arrJob) seriesRefusal(s *api.Scope, title media.Row, translation any) error {
	if scanText(title, "kind") != "series" {
		return api.Fail(409, "Only series are routed to Sonarr.")
	}
	profile := arrValue(translation, "profile")
	if arrFlag(profile, "upgradeAllowed") {
		return api.Fail(409, fmt.Sprintf("Quality profile “%s” allows upgrades, which routed series cannot use. Nothing was sent.", arrText(profile, "name")))
	}
	if exists, err := tableExists(s, "metadata_attachments"); err != nil {
		return err
	} else if exists {
		attached, err := present(s.QueryRow("SELECT 1 FROM metadata_attachments WHERE title_id=?", j.titleID))
		if err != nil {
			return err
		}
		if attached {
			return api.Fail(409, "This series uses a reviewed provider attachment for its episodes. Sonarr cannot be asked for those episodes exactly, so nothing was sent.")
		}
	}
	fourK, err := arr4KIntent(s, j.titleID)
	if err != nil {
		return err
	}
	if fourK {
		return api.Fail(409, "This series was asked for in 4K and no Sonarr 4K route is configured. Nothing was sent.")
	}
	if arrTitleTMDB(title) == 0 {
		return api.Fail(409, "This series has no TMDB identity, so its episodes cannot be matched exactly. Nothing was sent to Sonarr.")
	}
	if _, problem := arrSeriesTVDB(title); problem != "" {
		return api.Fail(409, problem)
	}
	policy, _, err := downloadPolicyFor(s, title)
	if err != nil {
		return err
	}
	switch policy.Audio {
	case "blocked":
		return api.Fail(409, strings.Join(policy.Reasons, " ")+" Nothing was sent to Sonarr.")
	case "pt-PT":
		return api.Fail(409, "This series needs Portugal Portuguese audio and the Sonarr route cannot guarantee it. Nothing was sent.")
	case "original":
		if arrValue(arrValue(translation, "audio"), "original") == nil {
			return api.Fail(409, "This series needs its original-language audio and the Sonarr route cannot guarantee it. Nothing was sent.")
		}
		language, err := arrMetadataLanguage(s, j.titleID)
		if err != nil {
			return err
		}
		if language != policy.OriginalLanguage {
			return api.Fail(409, "This series’ required original language is not the one in its provider metadata, which is what Sonarr’s “Original” language uses, so Sonarr cannot guarantee it. Nothing was sent.")
		}
	}
	if err := j.resolutionRefusal(policy, translation); err != nil {
		return err
	}
	return j.tables.activeNativeWork(s, j.titleID)
}

func (j arrJob) requestedSeasons(s *api.Scope) ([]int, string, error) {
	scope, err := approvedAcquisitionScope(s, j.titleID)
	if err != nil {
		return nil, "", err
	}
	switch {
	case !scope.Approved:
		return nil, "No active approved request remains.", nil
	case scope.Seasons == nil:
		return nil, "This request is for the whole series. Lantern sends Sonarr only requests for specific seasons, so nothing was sent.", nil
	case len(scope.Seasons) == 0:
		return nil, "This request names no season. Nothing was sent to Sonarr.", nil
	case slices.ContainsFunc(scope.Seasons, func(n int) bool { return n <= 0 }):
		return nil, "This request includes specials (season 0). Sonarr numbers specials differently, so they are not sent to Sonarr; nothing was sent.", nil
	}
	return scope.Seasons, "", nil
}

type arrNativeEpisode struct {
	id             string
	season, number int
	tvdb           float64
}

func arrEpisodeCode(season, number int) string { return fmt.Sprintf("S%02dE%02d", season, number) }

func (e arrNativeEpisode) code() string { return arrEpisodeCode(e.season, e.number) }

func (j arrJob) nativeEpisodes(s *api.Scope, seasons []int) ([]arrNativeEpisode, backgroundjobs.Outcome, error) {
	var outcome backgroundjobs.Outcome
	encoded, err := jsjson.Marshal(seasons)
	if err != nil {
		return nil, outcome, err
	}
	summaries, err := scanAll(s, `SELECT number,episode_count,loaded FROM title_seasons WHERE title_id=?
		AND number IN (SELECT value FROM json_each(?))`, j.titleID, string(encoded))
	if err != nil {
		return nil, outcome, err
	}
	counts := make(map[int]float64, len(summaries))
	for _, season := range seasons {
		found := slices.IndexFunc(summaries, func(r media.Row) bool { return api.Number(r["number"].JS()) == float64(season) })
		if found < 0 {
			return nil, arrReviewOutcome(fmt.Sprintf("Lantern has no season %d for this series. Nothing was sent to Sonarr.", season)), nil
		}
		if !summaries[found]["loaded"].Truthy() {
			return nil, acquisitionWaiting(fmt.Sprintf("Lantern is still loading season %d’s episodes.", season), 15), nil
		}
		counts[season] = api.Number(summaries[found]["episode_count"].JS())
	}
	rows, err := scanAll(s, `SELECT id,season,number FROM episodes WHERE title_id=?
		AND season IN (SELECT value FROM json_each(?)) ORDER BY season,number`, j.titleID, string(encoded))
	if err != nil {
		return nil, outcome, err
	}
	episodes := make([]arrNativeEpisode, 0, len(rows))
	present := map[int]int{}
	for _, row := range rows {
		season := int(api.Number(row["season"].JS()))
		present[season]++
		episodes = append(episodes, arrNativeEpisode{scanText(row, "id"), season, int(api.Number(row["number"].JS())), 0})
	}
	for _, season := range seasons {
		if count := present[season]; count == 0 || float64(count) != counts[season] {
			return nil, arrReviewOutcome(fmt.Sprintf("Lantern lists %d of %s episodes for season %d. Lantern sends Sonarr only seasons whose episodes it knows exactly; nothing was sent.", count, api.JSString(counts[season]), season)), nil
		}
	}
	if len(episodes) > 300 {
		return nil, arrReviewOutcome("The requested seasons have more than 300 episodes. Request fewer seasons at a time; nothing was sent to Sonarr."), nil
	}
	if slices.ContainsFunc(episodes, func(e arrNativeEpisode) bool { return e.number <= 0 }) {
		return nil, arrReviewOutcome("A requested season has an episode numbered 0. Nothing was sent to Sonarr."), nil
	}
	return episodes, outcome, nil
}

func (j arrJob) episodeIdentities(episodes []arrNativeEpisode) (backgroundjobs.Outcome, error) {
	var providerID string
	err := j.access.read(func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT provider_id FROM title_metadata WHERE title_id=? AND kind='series'", j.titleID)
		if err == nil && row != nil {
			providerID = api.JSString(row["provider_id"].JS())
		}
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if providerID == "" {
		return arrReviewOutcome("This series has no provider metadata. Nothing was sent to Sonarr."), nil
	}
	for i, episode := range episodes {
		var reply any
		var err error
		if j.service.acquisition.metadata == nil {
			err = api.Fail(503, tmdbNotConfigured)
		} else {
			client := j.service.acquisition.metadata.tmdb
			reply, err = client.get(j.access.ctx, j.access.kernel, fmt.Sprintf("tv/%s/season/%d/episode/%d/external_ids", providerID, episode.season, episode.number))
		}
		if err != nil {
			var failure *api.Error
			if !errors.As(err, &failure) {
				return backgroundjobs.Outcome{}, err
			}
			if failure.Status == 404 {
				return arrReviewOutcome(fmt.Sprintf("The metadata provider no longer lists %s. Nothing was sent to Sonarr.", episode.code())), nil
			}
			return acquisitionWaiting(fmt.Sprintf("Lantern could not read the TVDB identity of %s from the metadata provider (%s) Nothing was sent to Sonarr.", episode.code(), sourceMessage(err, "")), 60), nil
		}
		id := arrProviderNumber(arrNumber(reply, "tvdb_id"))
		if id == 0 {
			return arrReviewOutcome(fmt.Sprintf("The metadata provider has no valid TVDB identity for %s, so Sonarr cannot be asked for it exactly. Nothing was sent.", episode.code())), nil
		}
		episodes[i].tvdb = id
	}
	seen := map[float64]arrNativeEpisode{}
	for _, e := range episodes {
		if other, ok := seen[e.tvdb]; ok {
			return arrReviewOutcome(fmt.Sprintf("The metadata provider gives %s and %s the same TVDB identity, so they cannot be told apart in Sonarr. Nothing was sent.", other.code(), e.code())), nil
		}
		seen[e.tvdb] = e
	}
	return backgroundjobs.Outcome{}, nil
}

func (j arrJob) seriesIntent(s *api.Scope, seasons []int, episodes []arrNativeEpisode, digest string) (string, error) {
	signature, err := arrPolicySignature(s, j.titleID)
	if err != nil {
		return "", err
	}
	identities := make([][]any, len(episodes))
	for i, e := range episodes {
		identities[i] = []any{e.id, e.season, e.number, e.tvdb}
	}
	return arrHash([]any{"lantern-arr-series-intent-v1", seasons, identities, signature, digest}), nil
}

func arrRecordedEpisodes(s *api.Scope, submission media.Row) ([]media.Row, error) {
	return scanAll(s, "SELECT * FROM arr_series_episodes WHERE submission_id=? ORDER BY season,number", submission["id"].JS())
}

func (j arrJob) currentSeriesIntent(s *api.Scope, submission media.Row) (string, error) {
	seasons, problem, err := j.requestedSeasons(s)
	if err != nil || problem != "" {
		return "", err
	}
	scope, err := jsjson.Marshal(seasons)
	if err != nil || string(scope) != scanText(submission, "scope") {
		return "", err
	}
	episodes, outcome, err := j.nativeEpisodes(s, seasons)
	if err != nil || outcome.State != "" {
		return "", err
	}
	recorded, err := arrRecordedEpisodes(s, submission)
	if err != nil || len(episodes) != len(recorded) {
		return "", err
	}
	for i, episode := range episodes {
		row := recorded[i]
		if scanText(row, "episode_id") != episode.id || row["season"].JS() != float64(episode.season) || row["number"].JS() != float64(episode.number) {
			return "", nil
		}
		episodes[i].tvdb = api.Number(row["tvdb_episode_id"].JS())
	}
	return j.seriesIntent(s, seasons, episodes, scanText(submission, "translation_digest"))
}

func arrSeriesAdoption(series, translation any, title media.Row) string {
	differences := []string{}
	if id := arrNumber(series, "tmdbId"); id != 0 && id != arrTitleTMDB(title) {
		differences = append(differences, "it has a different TMDB identity")
	}
	if kind := arrText(series, "seriesType"); kind != "standard" {
		differences = append(differences, "it is a "+kind+" series")
	}
	if !arrFlag(series, "monitored") {
		differences = append(differences, "Sonarr is not monitoring it")
	}
	if arrNumber(series, "qualityProfileId") != arrNumber(translation, "qualityProfileId") {
		differences = append(differences, "it uses a different quality profile")
	}
	if !strings.HasPrefix(arrText(series, "path"), arrNormalizedRoot(arrText(translation, "rootFolderPath"))) {
		differences = append(differences, "it is in a different root folder")
	}
	if len(differences) == 0 {
		return ""
	}
	return "Sonarr already has this series, but " + strings.Join(differences, ", ") + ". Lantern did not change it; review it in Sonarr."
}

func (j arrJob) seriesRecords(target arrTarget, id any) ([]any, error) {
	value, err := j.service.http.read(j.access.ctx, target, "series?tvdbId="+api.JSString(id), arrArray(arrSeriesRecord, 20))
	if err != nil {
		return nil, err
	}
	return value.([]any), nil
}

func (j arrJob) readSeries(submission media.Row) (arrTarget, any, error) {
	target, err := j.target(submission)
	if err != nil {
		return target, nil, err
	}
	found, err := j.seriesRecords(target, submission["tvdb_id"].JS())
	if err != nil {
		return target, nil, err
	}
	for _, value := range found {
		if arrValue(value, "id") == submission["arr_series_id"].JS() && arrValue(value, "tvdbId") == submission["tvdb_id"].JS() {
			return target, value, nil
		}
	}
	return target, nil, nil
}

type arrSeriesUpdate struct {
	phase                   string
	id, progress, commandID any
	pending                 []any
	snapshot                *jsjson.Object
}

func arrPending(pending []any) (any, error) {
	if pending == nil {
		return nil, nil
	}
	raw, err := jsjson.Marshal(pending)
	return string(raw), err
}

func arrSnapshot(snapshot *jsjson.Object) (any, error) {
	if snapshot == nil {
		return nil, nil
	}
	raw, err := jsjson.Marshal(snapshot)
	return string(raw), err
}

func setArrSeriesState(w *api.Writing, id, state, message string, update arrSeriesUpdate, guard string, args ...any) (bool, error) {
	before, err := firstRow(&w.Scope, "SELECT state,message,phase FROM arr_series_submissions WHERE id=?", id)
	if err != nil {
		return false, err
	}
	pending, err := arrPending(update.pending)
	if err != nil {
		return false, err
	}
	snapshot, err := arrSnapshot(update.snapshot)
	if err != nil {
		return false, err
	}
	values := append([]any{state, message, downloadNullable(update.phase), update.id, update.progress, pending, update.commandID, snapshot, w.Now(), id}, args...)
	result, err := w.Exec(`UPDATE arr_series_submissions SET state=?,message=?,phase=COALESCE(?,phase),
		arr_series_id=COALESCE(?,arr_series_id),progress=?,pending_ids=COALESCE(?,pending_ids),
		command_id=COALESCE(?,command_id),snapshot=COALESCE(?,snapshot),updated_at=?
		WHERE id=? AND resolved_at IS NULL `+guard, values...)
	if err != nil {
		return false, err
	}
	n, err := result.RowsAffected()
	if err != nil || n != 1 {
		return false, err
	}
	if scanText(before, "state") != state || scanText(before, "message") != message || update.phase != "" && scanText(before, "phase") != update.phase {
		details := jsjson.NewObject()
		if update.phase != "" {
			details.Set("phase", update.phase)
		}
		if update.id != nil && api.Number(update.id) != 0 {
			details.Set("arrId", update.id)
		}
		if update.pending != nil {
			details.Set("episodeIds", update.pending)
		}
		if update.commandID != nil && api.Number(update.commandID) != 0 {
			details.Set("commandId", update.commandID)
		}
		err = sonarrTables.addEvent(w, id, state, message, details)
	}
	return true, err
}

func (j arrJob) updateSeries(submission media.Row, state, message string, update arrSeriesUpdate, guard string, args ...any) error {
	return j.access.write(func(w *api.Writing) error {
		_, err := setArrSeriesState(w, scanText(submission, "id"), state, message, update, guard, args...)
		return err
	})
}

func (j arrJob) stopFencedSeries(submission media.Row) (backgroundjobs.Outcome, error) {
	message := sonarrRestored + " Monitor the requested episodes in Sonarr, or release the series from Sonarr routing."
	var err error
	if scanText(submission, "message") != message || scanText(submission, "state") != "unknown" {
		err = j.updateSeries(submission, "unknown", message, arrSeriesUpdate{}, "")
	}
	return arrReviewOutcome(message), err
}

func (j arrJob) runSeries() (backgroundjobs.Outcome, error) {
	route, submission, err := j.status()
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if submission == nil {
		return j.planSeries(route)
	}
	if !j.configured(submission) {
		return arrReviewOutcome("This series is bound to a Sonarr target whose configuration changed or was removed. Nothing was sent; restore the target or release the series."), nil
	}
	var seasons []int
	var problem string
	err = j.access.read(func(s *api.Scope) error {
		var err error
		seasons, problem, err = j.requestedSeasons(s)
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	scope, err := jsjson.Marshal(seasons)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if problem != "" || string(scope) != scanText(submission, "scope") {
		if problem != "" {
			problem = " (" + problem + ")"
		}
		return arrReviewOutcome("The requested seasons changed since Lantern routed this series to Sonarr" + problem + ". Lantern changed nothing in Sonarr for the change; an administrator can release the series so the current request is routed again."), nil
	}
	switch scanText(submission, "state") {
	case "planned":
		if submission["fenced"].Truthy() {
			return j.stopFencedSeries(submission)
		}
		return j.sendSeries(submission, seasons)
	case "sending":
		now := j.access.kernel.Now()
		if api.Number(submission["claim_until"].JS()) > float64(now) {
			return acquisitionWaiting("Another worker is sending this series’ change to Sonarr.", 15), nil
		}
		err := j.updateSeries(submission, "unknown", "Lantern stopped while sending this series’ change to Sonarr. It will not be sent again; Lantern will continue if Sonarr shows it.",
			arrSeriesUpdate{}, "AND state='sending' AND claim_until<=?", now)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		return j.runSeries()
	case "unknown":
		return j.recoverSeries(submission)
	case "failed":
		return j.retryFailedSeries(submission)
	case "mapping":
		return j.mapSeries(submission, seasons)
	case "mismatch", "conflict", "removed":
		return arrReviewOutcome(scanText(submission, "message")), nil
	default:
		return j.trackSeries(submission, seasons)
	}
}

func (j arrJob) retryFailedSeries(submission media.Row) (backgroundjobs.Outcome, error) {
	if submission["fenced"].Truthy() {
		return j.stopFencedSeries(submission)
	}
	var intent string
	err := j.access.write(func(w *api.Writing) error {
		var err error
		intent, err = j.currentSeriesIntent(&w.Scope, submission)
		if err != nil || intent == "" {
			return err
		}
		id := scanText(submission, "id")
		changed, err := setArrSeriesState(w, id, "planned", "Retrying after a definite earlier failure; nothing had been changed in Sonarr.", arrSeriesUpdate{}, "AND state='failed'")
		if err != nil || !changed {
			return err
		}
		_, err = w.Exec("UPDATE arr_series_submissions SET intent=? WHERE id=?", intent, id)
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if intent == "" {
		return arrReviewOutcome(scanText(submission, "message")), nil
	}
	return j.runSeries()
}

func (j arrJob) planSeries(route media.Row) (backgroundjobs.Outcome, error) {
	if route == nil {
		return arrReviewOutcome("Series are no longer routed to Sonarr. Nothing was sent."), nil
	}
	translation, err := arrTranslation(route)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	var seasons []int
	var episodes []arrNativeEpisode
	var outcome backgroundjobs.Outcome
	err = j.access.read(func(s *api.Scope) error {
		if err := j.seriesRefusal(s, j.title, translation); err != nil {
			return err
		}
		var problem string
		var err error
		seasons, problem, err = j.requestedSeasons(s)
		if err != nil {
			return err
		}
		if problem != "" {
			outcome = arrReviewOutcome(problem)
			return nil
		}
		episodes, outcome, err = j.nativeEpisodes(s, seasons)
		return err
	})
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil || outcome.State != "" {
		return outcome, err
	}
	outcome, err = j.episodeIdentities(episodes)
	if err != nil || outcome.State != "" {
		return outcome, err
	}
	if !j.configured(route) {
		return arrReviewOutcome(j.drift()), nil
	}
	seen, err := j.observe(route, translation)
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return outcome, err
	}
	tvdb, _ := arrSeriesTVDB(j.title)
	found, err := j.seriesRecords(seen.target, tvdb)
	if err != nil {
		return outcome, err
	}
	if len(found) > 1 || len(found) == 1 && arrNumber(found[0], "tvdbId") != tvdb {
		return arrReviewOutcome("Sonarr answered with more than one series for this TVDB identity. Nothing was sent."), nil
	}
	if len(found) == 0 {
		hasFiles, err := j.hasLibraryFiles()
		if err != nil {
			return outcome, err
		}
		if hasFiles {
			return arrReviewOutcome("Lantern has present files for this series and Sonarr does not have it. Adding it would put those files under Sonarr’s file management, so nothing was sent."), nil
		}
	}
	err = j.recordSeriesPlan(route, translation, tvdb, found, seasons, episodes)
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return outcome, err
	}
	return j.runSeries()
}

func (j arrJob) hasLibraryFiles() (bool, error) {
	var result bool
	err := j.access.read(func(s *api.Scope) error {
		var err error
		result, err = present(s.QueryRow("SELECT 1 FROM files WHERE title_id=? AND present=1", j.titleID))
		return err
	})
	return result, err
}

func (j arrJob) recordSeriesPlan(route media.Row, translation any, tvdb float64, found []any, seasons []int, episodes []arrNativeEpisode) error {
	scope, err := jsjson.Marshal(seasons)
	if err != nil {
		return err
	}
	return j.access.write(func(w *api.Writing) error {
		if _, err := j.admit(&w.Scope); err != nil {
			return err
		}
		if err := j.tables.activeNativeWork(&w.Scope, j.titleID); err != nil {
			return err
		}
		current, err := j.tables.route(&w.Scope)
		if err != nil {
			return err
		}
		if scanText(current, "digest") != scanText(route, "digest") {
			return api.Fail(409, "The Sonarr route changed. Nothing was sent.")
		}
		open, err := j.tables.openSubmission(&w.Scope, j.titleID)
		if err != nil || open != nil {
			return err
		}
		intent, err := j.seriesIntent(&w.Scope, seasons, episodes, scanText(route, "digest"))
		if err != nil {
			return err
		}
		state, message, event, phase := "planned", "Lantern recorded the requested seasons for Sonarr and is about to add the series.", "planned", "add"
		var externalID any
		if len(found) > 0 {
			state, message, event, phase = "mapping", sonarrAdopted, "adopted-existing", "none"
			externalID = arrValue(found[0], "id")
			if mismatch := arrSeriesAdoption(found[0], translation, j.title); mismatch != "" {
				state, message = "mismatch", mismatch
			}
		}
		id, now := newID(), w.Now()
		_, err = w.Exec(`INSERT INTO arr_series_submissions (id,title_id,tier,target_id,config_revision,fingerprint,translation_digest,translation,
			tvdb_id,arr_series_id,scope,intent,phase,state,message,created_by,created_at,updated_at)
			VALUES (?,?,'standard',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			id, j.titleID, route["target_id"].JS(), route["config_revision"].JS(), route["fingerprint"].JS(), route["digest"].JS(),
			route["translation"].JS(), tvdb, externalID, string(scope), intent, phase, state, message, w.Profile.ID, now, now)
		if err != nil {
			return err
		}
		for _, episode := range episodes {
			if _, err := w.Exec("INSERT INTO arr_series_episodes (submission_id,episode_id,season,number,tvdb_episode_id) VALUES (?,?,?,?,?)",
				id, episode.id, episode.season, episode.number, episode.tvdb); err != nil {
				return err
			}
		}
		details := jsjson.NewObject()
		details.Set("arrId", externalID)
		details.Set("seasons", seasons)
		details.Set("episodes", len(episodes))
		return j.tables.addEvent(w, id, event, message, details)
	})
}
