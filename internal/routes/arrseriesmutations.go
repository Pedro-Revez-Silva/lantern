package routes

import (
	"fmt"
	"net/http"
	"slices"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (j arrJob) sendSeries(submission media.Row, seasons []int) (backgroundjobs.Outcome, error) {
	switch scanText(submission, "phase") {
	case "add":
		return j.sendSeriesAdd(submission, seasons)
	case "monitor", "search":
		return j.sendSeriesEpisodes(submission)
	default:
		return backgroundjobs.Outcome{}, api.ErrUnproven
	}
}

func (j arrJob) sendSeriesAdd(submission media.Row, seasons []int) (backgroundjobs.Outcome, error) {
	translation, err := arrTranslation(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	err = j.access.read(func(s *api.Scope) error { return j.seriesRefusal(s, j.title, translation) })
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	seen, err := j.observe(submission, translation)
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	tvdb := submission["tvdb_id"].JS()
	found, err := j.seriesRecords(seen.target, tvdb)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if len(found) > 1 || len(found) == 1 && arrValue(found[0], "tvdbId") != tvdb {
		return arrReviewOutcome("Sonarr answered with more than one series for this TVDB identity. Nothing was sent."), nil
	}
	if len(found) == 1 {
		state, message := "mapping", sonarrAdopted
		if mismatch := arrSeriesAdoption(found[0], translation, j.title); mismatch != "" {
			state, message = "mismatch", mismatch
		}
		update := arrSeriesUpdate{phase: "none", id: arrValue(found[0], "id")}
		if err := j.updateSeries(submission, state, message, update, "AND state='planned' AND phase='add'"); err != nil {
			return backgroundjobs.Outcome{}, err
		}
		return j.runSeries()
	}
	present, err := j.hasLibraryFiles()
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if present {
		return j.refuseSeriesAdd(submission, sonarrLocalFilesNow)
	}
	lookup, err := j.service.http.read(j.access.ctx, seen.target, "series/lookup?term=tvdb%3A"+api.JSString(tvdb), arrSeriesLookup)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	series, remoteSeasons, problem := arrLookupSeries(lookup.([]any), tvdb, arrTitleTMDB(j.title), seasons)
	if problem != "" {
		return j.refuseSeriesAdd(submission, problem)
	}
	key, err := seen.target.key()
	if err != nil {
		return j.refuseSeriesAdd(submission, sourceMessage(err, "")+" Nothing was sent.")
	}
	owner, err := j.claimSeries(submission, translation, "add", "Lantern is adding this series to Sonarr.", nil)
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if owner == "" {
		return j.runSeries()
	}
	body := jsjson.NewObject()
	body.Set("tvdbId", tvdb)
	body.Set("title", arrValue(series, "title"))
	body.Set("qualityProfileId", arrValue(translation, "qualityProfileId"))
	body.Set("rootFolderPath", arrValue(translation, "rootFolderPath"))
	body.Set("seasonFolder", arrFlag(translation, "seasonFolder"))
	body.Set("seriesType", "standard")
	body.Set("monitored", true)
	body.Set("monitorNewItems", "none")
	body.Set("tags", arrList(translation, "tags"))
	body.Set("seasons", remoteSeasons)
	body.Set("addOptions", struct {
		Monitor                      string `json:"monitor"`
		SearchForMissingEpisodes     bool   `json:"searchForMissingEpisodes"`
		SearchForCutoffUnmetEpisodes bool   `json:"searchForCutoffUnmetEpisodes"`
	}{Monitor: "skip"})
	out := j.service.http.write(j.access.ctx, seen.target, key, "series", http.MethodPost, body, arrWriteCheck{
		status: 201, schema: arrSeriesRecord, acceptDuplicate: true,
		validate: func(value any) bool { return arrValue(value, "tvdbId") == tvdb },
	})
	return j.settleSeries(submission, owner, "add", out, arrSeriesUpdate{phase: "add", id: arrValue(out.value, "id")})
}

func (j arrJob) refuseSeriesAdd(submission media.Row, message string) (backgroundjobs.Outcome, error) {
	err := j.updateSeries(submission, "failed", message, arrSeriesUpdate{}, "AND state='planned'")
	return arrReviewOutcome(message), err
}

type arrAddSeason struct {
	SeasonNumber float64 `json:"seasonNumber"`
	Monitored    bool    `json:"monitored"`
}

func arrLookupSeries(lookup []any, expectedTVDB any, expectedTMDB float64, requested []int) (any, []arrAddSeason, string) {
	var matches []any
	for _, series := range lookup {
		if arrValue(series, "tvdbId") == expectedTVDB {
			matches = append(matches, series)
		}
	}
	if len(matches) != 1 {
		return nil, nil, "Sonarr could not find exactly one series for this TVDB identity. Nothing was sent."
	}
	series := matches[0]
	if tmdb := arrNumber(series, "tmdbId"); tmdb != 0 && tmdb != expectedTMDB {
		return nil, nil, "Sonarr’s series for this TVDB identity has a different TMDB identity. Nothing was sent."
	}
	if kind := arrText(series, "seriesType"); kind != "" && kind != "standard" {
		return nil, nil, fmt.Sprintf("Sonarr lists this series as %s. Only standard series are sent to Sonarr; nothing was sent.", kind)
	}
	seen := map[float64]bool{}
	numbers := []float64{}
	for _, entry := range arrList(series, "seasons") {
		number := arrNumber(entry, "seasonNumber")
		if !seen[number] {
			numbers = append(numbers, number)
			seen[number] = true
		}
	}
	for _, season := range requested {
		if !seen[float64(season)] {
			return nil, nil, fmt.Sprintf("Sonarr’s series data has no season %d. Nothing was sent.", season)
		}
	}
	slices.Sort(numbers)
	seasons := make([]arrAddSeason, len(numbers))
	for i, number := range numbers {
		seasons[i] = arrAddSeason{SeasonNumber: number}
	}
	return series, seasons, ""
}

func (j arrJob) blockedSeriesSend(s *api.Scope, row media.Row, translation any, phase string) error {
	if _, err := j.admit(s); err != nil {
		return err
	}
	fresh, err := firstRow(s, "SELECT * FROM titles WHERE id=?", j.titleID)
	if err != nil {
		return err
	}
	route, err := j.tables.route(s)
	if err != nil {
		return err
	}
	if scanText(route, "digest") != scanText(row, "translation_digest") {
		return api.Fail(409, "The Sonarr route was turned off or changed before Lantern sent this. Nothing was sent.")
	}
	if err := j.seriesRefusal(s, fresh, translation); err != nil {
		return err
	}
	intent, err := j.currentSeriesIntent(s, row)
	if err != nil {
		return err
	}
	tvdb, _ := arrSeriesTVDB(fresh)
	if intent != scanText(row, "intent") || tvdb != api.Number(row["tvdb_id"].JS()) {
		return api.Fail(409, sonarrIntentChanged)
	}
	if _, ok := j.service.reviewedRoot(row, arrValue(translation, "root"), j.tables); !ok {
		return api.Fail(409, j.drift())
	}
	if phase == "add" {
		found, err := present(s.QueryRow("SELECT 1 FROM files WHERE title_id=? AND present=1", j.titleID))
		if err != nil {
			return err
		}
		if found {
			return api.Fail(409, sonarrLocalFilesNow)
		}
	}
	return nil
}

func (j arrJob) claimSeries(submission media.Row, translation any, phase, message string, snapshot *jsjson.Object) (string, error) {
	id, owner := scanText(submission, "id"), newID()
	data, err := arrSnapshot(snapshot)
	if err != nil {
		return "", err
	}
	var claimed bool
	var blocked error
	err = j.access.write(func(w *api.Writing) error {
		row, err := firstRow(&w.Scope, "SELECT * FROM arr_series_submissions WHERE id=? AND resolved_at IS NULL AND state='planned' AND phase=? AND fenced=0", id, phase)
		if err != nil || row == nil {
			return err
		}
		if row["pending_ids"].JS() != submission["pending_ids"].JS() {
			return nil
		}
		if err := j.blockedSeriesSend(&w.Scope, row, translation, phase); err != nil {
			if !arrIsConflict(err) || sourceMessage(err, "") == "No active approved request remains." {
				return err
			}
			blocked = err
			_, err = setArrSeriesState(w, id, "failed", sourceMessage(blocked, ""), arrSeriesUpdate{}, "AND state='planned' AND phase=?", phase)
			return err
		}
		now := w.Now()
		result, err := w.Exec(`UPDATE arr_series_submissions SET state='sending',claim_owner=?,claim_until=?,sent_at=?,message=?,
			snapshot=COALESCE(?,snapshot),updated_at=? WHERE id=? AND state='planned' AND phase=? AND fenced=0`,
			owner, now+arrClaimMillis, now, message, data, now, id, phase)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil || n != 1 {
			return err
		}
		details := jsjson.NewObject()
		details.Set("phase", phase)
		claimed = true
		return j.tables.addEvent(w, id, "sending", message, details)
	})
	if err != nil {
		return "", err
	}
	if !claimed {
		return "", blocked
	}
	return owner, nil
}

type arrSeriesSettlement struct {
	state, created, lost, refused string
}

var sonarrSettlements = map[string]arrSeriesSettlement{
	"add": {
		"mapping",
		"Sonarr added this series with every season unmonitored and no search. Lantern is waiting for Sonarr to read its episodes.",
		"Lantern lost Sonarr’s answer while adding this series. Lantern will not add it again; it will adopt the series if Sonarr shows it.",
		"Sonarr refused to add this series. Nothing was added. Check the Sonarr route, then retry this job.",
	},
	"monitor": {
		"mapping",
		"Sonarr now monitors exactly the requested episodes. Lantern did not change other seasons or specials.",
		"Lantern lost Sonarr’s answer while monitoring the requested episodes. Lantern will not send it again; it will continue if Sonarr shows them monitored.",
		"Sonarr refused to monitor the requested episodes. Nothing was changed. Check the series in Sonarr, then retry this job.",
	},
	"search": {
		"tracking",
		"Sonarr is searching once for exactly the requested episodes that have aired. Lantern is waiting for their files.",
		"Lantern lost Sonarr’s answer while asking it to search. Lantern will not ask again; it will continue if Sonarr shows the search.",
		"Sonarr refused the search for the requested episodes. Nothing was searched. Retry this job after checking Sonarr.",
	},
}

func (j arrJob) settleSeries(submission media.Row, owner, phase string, outcome arrWriteOutcome, update arrSeriesUpdate) (backgroundjobs.Outcome, error) {
	settlement := sonarrSettlements[phase]
	state, message := "unknown", settlement.lost
	if outcome.kind != "created" {
		update = arrSeriesUpdate{phase: phase}
	}
	switch outcome.kind {
	case "created":
		state, message = settlement.state, settlement.created
	case "rejected":
		state, message = "failed", settlement.refused
	case "not-sent":
		state, message = "failed", "Sonarr could not be reached, so nothing was sent. Retry this job when Sonarr is available."
	case "exists":
		message = "Sonarr already had this series when Lantern tried to add it. Lantern will adopt it after reading it back."
	}
	id := scanText(submission, "id")
	err := j.access.write(func(w *api.Writing) error {
		if _, err := setArrSeriesState(w, id, state, message, update, "AND state='sending' AND claim_owner=?", owner); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE arr_series_submissions SET claim_owner=NULL,claim_until=0 WHERE id=? AND claim_owner=?", id, owner)
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if state == "failed" {
		return arrReviewOutcome(message), nil
	}
	return j.runSeries()
}

func arrReadPending(submission media.Row) ([]any, error) {
	raw, err := jsjson.Parse(scanText(submission, "pending_ids"))
	if err != nil {
		return nil, api.ErrUnproven
	}
	ids, ok := arrArray(arrInt, 5000)(raw)
	if !ok {
		return nil, api.ErrUnproven
	}
	return ids.([]any), nil
}

func (j arrJob) sendSeriesEpisodes(submission media.Row) (backgroundjobs.Outcome, error) {
	phase := scanText(submission, "phase")
	translation, err := arrTranslation(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	seen, err := j.observe(submission, translation)
	if arrIsConflict(err) {
		message := sourceMessage(err, "")
		if message == j.drift() {
			message = "Sonarr’s settings or folders changed after this series was routed to Sonarr, so Lantern sent nothing more. Review the Sonarr route, then release the series so the current request is routed again."
		}
		err := j.updateSeries(submission, "failed", message, arrSeriesUpdate{}, "AND state='planned' AND phase=?", phase)
		return arrReviewOutcome(message), err
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	key, err := seen.target.key()
	if err != nil {
		return arrReviewOutcome(sourceMessage(err, "") + " Nothing was sent."), nil
	}
	pending, err := arrReadPending(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	var snapshot *jsjson.Object
	if phase == "search" {
		snapshot, err = j.searchSnapshot(seen.target, submission, pending)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
	}
	message := "Lantern is monitoring the requested episodes in Sonarr."
	if phase == "search" {
		message = "Lantern is asking Sonarr to search once for the requested episodes."
	}
	owner, err := j.claimSeries(submission, translation, phase, message, snapshot)
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if owner == "" {
		return j.runSeries()
	}
	body := jsjson.NewObject()
	if phase == "monitor" {
		body.Set("episodeIds", pending)
		body.Set("monitored", true)
		out := j.service.http.write(j.access.ctx, seen.target, key, "episode/monitor", http.MethodPut, body,
			arrWriteCheck{status: 202, schema: arrEpisodes, validate: func(value any) bool { return arrAllMonitored(pending, value.([]any)) }})
		return j.settleSeries(submission, owner, phase, out, arrSeriesUpdate{})
	}
	body.Set("name", "EpisodeSearch")
	body.Set("episodeIds", pending)
	out := j.service.http.write(j.access.ctx, seen.target, key, "command", http.MethodPost, body,
		arrWriteCheck{status: 201, schema: arrCommand, validate: func(value any) bool { return arrText(value, "name") == "EpisodeSearch" }})
	return j.settleSeries(submission, owner, phase, out, arrSeriesUpdate{commandID: arrValue(out.value, "id")})
}

func arrAllMonitored(pending, episodes []any) bool {
	for _, id := range pending {
		if !slices.ContainsFunc(episodes, func(episode any) bool { return arrValue(episode, "id") == id && arrFlag(episode, "monitored") }) {
			return false
		}
	}
	return true
}
