package routes

import (
	"fmt"
	"slices"
	"sync"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func (j arrJob) seriesEpisodes(target arrTarget, seriesID any) ([]any, error) {
	out, err := j.service.http.read(j.access.ctx, target, "episode?seriesId="+api.JSString(seriesID), arrEpisodes)
	if err != nil {
		return nil, err
	}
	return out.([]any), nil
}

func (j arrJob) seriesQueue(target arrTarget, seriesID any) ([]any, error) {
	out, err := j.service.http.read(j.access.ctx, target, "queue?seriesIds="+api.JSString(seriesID)+"&pageSize=1000&includeUnknownSeriesItems=false", arrSeriesQueue)
	return arrList(out, "records"), err
}

func (j arrJob) seriesPair(target arrTarget, seriesID any, path string, schema api.Check) ([]any, []any, error) {
	var episodes []any
	var other any
	failures := make(chan error, 2)
	var group sync.WaitGroup
	group.Go(func() {
		var err error
		episodes, err = j.seriesEpisodes(target, seriesID)
		if err != nil {
			failures <- err
		}
	})
	group.Go(func() {
		var err error
		other, err = j.service.http.read(j.access.ctx, target, path, schema)
		if err != nil {
			failures <- err
		}
	})
	group.Wait()
	select {
	case err := <-failures:
		return nil, nil, err
	default:
		return episodes, other.([]any), nil
	}
}

func (j arrJob) searchSnapshot(target arrTarget, submission media.Row, pending []any) (*jsjson.Object, error) {
	episodes, commands, err := j.seriesPair(target, submission["arr_series_id"].JS(), "command", arrCommands)
	if err != nil {
		return nil, err
	}
	prior := []any{}
	for _, command := range commands {
		if arrText(command, "name") == "EpisodeSearch" {
			prior = append(prior, arrValue(command, "id"))
		}
	}
	last := jsjson.NewObject()
	for _, id := range pending {
		var value any
		for _, episode := range episodes {
			if arrValue(episode, "id") == id {
				value = arrValue(episode, "lastSearchTime")
				break
			}
		}
		last.Set(api.JSString(id), value)
	}
	snapshot := jsjson.NewObject()
	snapshot.Set("commands", prior)
	snapshot.Set("lastSearch", last)
	return snapshot, nil
}

func (j arrJob) recoverSeries(submission media.Row) (backgroundjobs.Outcome, error) {
	target, err := j.target(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	pending, err := arrReadPending(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	found, err := j.seriesRecords(target, submission["tvdb_id"].JS())
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	var series any
	if len(found) == 1 && arrValue(found[0], "tvdbId") == submission["tvdb_id"].JS() {
		series = found[0]
	}
	phase := scanText(submission, "phase")
	if phase == "add" || submission["arr_series_id"].IsNull() {
		if series == nil {
			return j.stickySeries(submission, "Sonarr does not show this series. Lantern’s earlier add may or may not have reached Sonarr, so it will not be sent again. After checking Sonarr, an administrator can release this series from Sonarr routing.")
		}
		translation, err := arrTranslation(submission)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		update := arrSeriesUpdate{id: arrValue(series, "id")}
		if mismatch := arrSeriesAdoption(series, translation, j.title); mismatch != "" {
			return j.advanceSeries(submission, "mismatch", mismatch, update)
		}
		return j.advanceSeries(submission, "mapping", "Sonarr shows this series. Lantern is matching its episodes.", update)
	}
	if series == nil || arrValue(series, "id") != submission["arr_series_id"].JS() {
		return j.reviewSeriesState(submission, "removed", sonarrRemoved)
	}
	if phase == "none" || len(pending) == 0 {
		return j.advanceSeries(submission, "mapping", "Lantern is matching this series’ episodes in Sonarr again.", arrSeriesUpdate{})
	}
	episodes, err := j.seriesEpisodes(target, arrValue(series, "id"))
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if phase == "monitor" {
		if arrAllMonitored(pending, episodes) {
			return j.advanceSeries(submission, "mapping", "Sonarr shows the requested episodes monitored. Lantern continues without sending it again.", arrSeriesUpdate{})
		}
		return j.stickySeries(submission, "Sonarr does not show all requested episodes monitored. Lantern’s earlier change may or may not have reached Sonarr, so it will not be sent again. Monitor them in Sonarr, or release the series from Sonarr routing.")
	}
	raw := scanText(submission, "snapshot")
	if raw == "" {
		raw = "{}"
	}
	snapshot, err := jsjson.Parse(raw)
	if err != nil {
		return backgroundjobs.Outcome{}, api.ErrUnproven
	}
	commands, err := j.service.http.read(j.access.ctx, target, "command", arrCommands)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	var confirmed any
	wanted := arrSortedEpisodeIDs(pending)
	for _, command := range commands.([]any) {
		id := arrValue(command, "id")
		if arrText(command, "name") == "EpisodeSearch" && !slices.Contains(arrList(snapshot, "commands"), id) &&
			slices.Equal(arrSortedEpisodeIDs(arrList(arrValue(command, "body"), "episodeIds")), wanted) {
			confirmed = id
			break
		}
	}
	searched := true
	lastSearch, _ := arrValue(snapshot, "lastSearch").(*jsjson.Object)
	for _, id := range pending {
		if lastSearch == nil {
			searched = false
			break
		}
		previous, found := lastSearch.Get(api.JSString(id))
		if !found || !slices.ContainsFunc(episodes, func(episode any) bool {
			last := arrText(episode, "lastSearchTime")
			return arrValue(episode, "id") == id && last != "" && last != previous
		}) {
			searched = false
			break
		}
	}
	if confirmed != nil || searched {
		return j.advanceSeries(submission, "tracking", "Sonarr shows Lantern’s search for the requested episodes. Lantern is waiting for their files.", arrSeriesUpdate{commandID: confirmed})
	}
	return j.stickySeries(submission, "Sonarr does not show Lantern’s search for the requested episodes. It may or may not have reached Sonarr, so Lantern will not ask again. After checking Sonarr, an administrator can release this series from Sonarr routing.")
}

func arrSortedEpisodeIDs(ids []any) []float64 {
	out := make([]float64, len(ids))
	for i, id := range ids {
		out[i] = api.Number(id)
	}
	slices.Sort(out)
	return out
}

func (j arrJob) advanceSeries(submission media.Row, state, message string, update arrSeriesUpdate) (backgroundjobs.Outcome, error) {
	if err := j.updateSeries(submission, state, message, update, "AND state='unknown'"); err != nil {
		return backgroundjobs.Outcome{}, err
	}
	return j.runSeries()
}

func (j arrJob) reviewSeriesState(submission media.Row, state, message string) (backgroundjobs.Outcome, error) {
	return arrReviewOutcome(message), j.updateSeries(submission, state, message, arrSeriesUpdate{}, "")
}

func (j arrJob) stickySeries(submission media.Row, reason string) (backgroundjobs.Outcome, error) {
	fenced := submission["fenced"].Truthy()
	message := reason
	if fenced {
		message = sonarrRestored + " " + reason
	}
	if scanText(submission, "message") != message {
		if err := j.updateSeries(submission, "unknown", message, arrSeriesUpdate{}, "AND state='unknown'"); err != nil {
			return backgroundjobs.Outcome{}, err
		}
	}
	if !fenced && float64(j.access.kernel.Now())-api.Number(submission["sent_at"].JS()) < arrUnknownPollMillis {
		return acquisitionWaiting(message, 60), nil
	}
	return arrReviewOutcome(message), nil
}

type arrMappedEpisode struct {
	row     media.Row
	episode any
}

func (e arrMappedEpisode) code() string {
	return arrEpisodeCode(int(api.Number(e.row["season"].JS())), int(api.Number(e.row["number"].JS())))
}

func matchArrEpisodes(rows []media.Row, episodes []any, seriesID any, scope []int) ([]arrMappedEpisode, string) {
	byTVDB := map[float64][]any{}
	fileCounts := map[float64]int{}
	for _, episode := range episodes {
		tvdb := arrNumber(episode, "tvdbId")
		byTVDB[tvdb] = append(byTVDB[tvdb], episode)
		fileCounts[arrNumber(episode, "episodeFileId")]++
	}
	mapped := make([]arrMappedEpisode, 0, len(rows))
	used := map[float64]bool{}
	for _, row := range rows {
		matches := byTVDB[api.Number(row["tvdb_episode_id"].JS())]
		label := arrMappedEpisode{row: row}.code()
		if len(matches) == 0 {
			return nil, fmt.Sprintf("Sonarr has no episode with the TVDB identity of Lantern’s %s. Lantern did not change Sonarr’s monitoring.", label)
		}
		if len(matches) > 1 {
			return nil, fmt.Sprintf("Sonarr lists several episodes with the TVDB identity of Lantern’s %s. Lantern did not change Sonarr’s monitoring.", label)
		}
		episode := matches[0]
		if arrValue(episode, "seriesId") != seriesID {
			return nil, fmt.Sprintf("Sonarr placed Lantern’s %s under another series. Nothing was changed.", label)
		}
		season, number := arrNumber(episode, "seasonNumber"), arrNumber(episode, "episodeNumber")
		if season == 0 {
			return nil, fmt.Sprintf("Lantern’s %s is a special in Sonarr. Specials are not routed to Sonarr; nothing was changed.", label)
		}
		if season != row["season"].JS() || number != row["number"].JS() {
			return nil, fmt.Sprintf("Lantern’s %s is Sonarr’s %s by TVDB identity. Series whose episode order differs between Lantern and Sonarr are not routed yet; nothing was changed.", label, arrEpisodeCode(int(season), int(number)))
		}
		used[arrNumber(episode, "id")] = true
		mapped = append(mapped, arrMappedEpisode{row, episode})
	}
	for _, episode := range episodes {
		season, number := int(arrNumber(episode, "seasonNumber")), int(arrNumber(episode, "episodeNumber"))
		if slices.Contains(scope, season) && !used[arrNumber(episode, "id")] {
			return nil, fmt.Sprintf("Sonarr lists %s in a requested season, and Lantern does not have that episode. Episode lists that differ are not routed yet; nothing was changed.", arrEpisodeCode(season, number))
		}
	}
	for _, match := range mapped {
		id := arrNumber(match.episode, "episodeFileId")
		if id > 0 && fileCounts[id] > 1 {
			return nil, fmt.Sprintf("Sonarr’s file for %s also holds other episodes. Combined files are not routed yet; Lantern did not catalogue it.", match.code())
		}
	}
	return mapped, ""
}

func (j arrJob) mappedSeries(submission media.Row, episodes []any, id any, seasons []int) ([]arrMappedEpisode, string, error) {
	var rows []media.Row
	err := j.access.read(func(s *api.Scope) error {
		var err error
		rows, err = arrRecordedEpisodes(s, submission)
		return err
	})
	if err != nil {
		return nil, "", err
	}
	mapped, problem := matchArrEpisodes(rows, episodes, id, seasons)
	return mapped, problem, nil
}

func (j arrJob) mapSeries(submission media.Row, scope []int) (backgroundjobs.Outcome, error) {
	target, series, err := j.readSeries(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if series == nil {
		return j.reviewSeriesState(submission, "removed", sonarrRemoved)
	}
	translation, err := arrTranslation(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if mismatch := arrSeriesAdoption(series, translation, j.title); mismatch != "" {
		return j.reviewSeriesState(submission, "mismatch", mismatch)
	}
	id := arrValue(series, "id")
	episodes, err := j.seriesEpisodes(target, id)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	listed := slices.ContainsFunc(episodes, func(episode any) bool { return slices.Contains(scope, int(arrNumber(episode, "seasonNumber"))) })
	if arrValue(series, "addOptions") != nil || !listed {
		if scanText(submission, "phase") != "add" || float64(j.access.kernel.Now())-api.Number(submission["sent_at"].JS()) > arrUnknownPollMillis {
			return arrReviewOutcome("Sonarr lists no episodes for the requested seasons. Lantern did not change Sonarr’s monitoring; check the series in Sonarr."), nil
		}
		return acquisitionWaiting("Sonarr is still reading this series’ episodes.", 15), nil
	}
	mapped, problem, err := j.mappedSeries(submission, episodes, id, scope)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if problem != "" {
		return j.reviewSeriesState(submission, "conflict", problem)
	}
	err = j.access.write(func(w *api.Writing) error {
		open, err := j.tables.openSubmission(&w.Scope, j.titleID)
		if err != nil {
			return err
		}
		if open["id"].JS() != submission["id"].JS() || scanText(open, "state") != "mapping" {
			return api.Fail(409, "This series was released from Sonarr routing while Lantern was matching its episodes.")
		}
		for _, match := range mapped {
			if !arrFlag(match.episode, "hasFile") {
				found, err := present(w.QueryRow("SELECT 1 FROM files WHERE episode_id=? AND present=1", match.row["episode_id"].JS()))
				if err != nil {
					return err
				}
				if found {
					problem = fmt.Sprintf("Lantern already has %s and Sonarr has no file for it. Sonarr would add a second version, so Lantern did not change Sonarr.", match.code())
					return nil
				}
			}
		}
		for _, match := range mapped {
			if _, err := w.Exec("UPDATE arr_series_episodes SET arr_episode_id=? WHERE submission_id=? AND episode_id=?",
				arrValue(match.episode, "id"), submission["id"].JS(), match.row["episode_id"].JS()); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if problem != "" {
		return j.reviewSeriesState(submission, "conflict", problem)
	}
	return j.advanceMapping(submission, target, id, mapped, translation)
}

func (j arrJob) advanceMapping(submission media.Row, target arrTarget, seriesID any, mapped []arrMappedEpisode, translation any) (backgroundjobs.Outcome, error) {
	unmonitored := []any{}
	for _, match := range mapped {
		if !arrFlag(match.episode, "monitored") {
			unmonitored = append(unmonitored, arrValue(match.episode, "id"))
		}
	}
	phase := scanText(submission, "phase")
	fenced := submission["fenced"].Truthy()
	state, message, update := "tracking", "Sonarr is monitoring exactly the requested episodes. Lantern is waiting for their files.", arrSeriesUpdate{}
	if len(unmonitored) > 0 {
		switch {
		case phase == "monitor":
			return j.reviewSeriesState(submission, "conflict", "Sonarr no longer monitors some requested episodes after Lantern monitored them. Lantern does not change them again; review the series in Sonarr.")
		case fenced:
			return j.stopFencedSeries(submission)
		}
		state = "planned"
		message = fmt.Sprintf("Lantern is about to monitor the %d requested %s in Sonarr.", len(unmonitored), arrEpisodePlural(len(unmonitored)))
		update = arrSeriesUpdate{phase: "monitor", pending: unmonitored}
	} else if arrFlag(translation, "searchMissing") && !fenced && phase != "search" {
		queue, err := j.seriesQueue(target, seriesID)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		searchable := []any{}
		for _, match := range mapped {
			episode := match.episode
			id := arrValue(episode, "id")
			if arrFlag(episode, "hasFile") || slices.ContainsFunc(queue, func(record any) bool { return arrValue(record, "episodeId") == id }) {
				continue
			}
			if when, ok := jsdate.Parse(arrText(episode, "airDateUtc")); ok && when <= float64(j.access.kernel.Now()) {
				searchable = append(searchable, id)
			}
		}
		if len(searchable) != 0 {
			state = "planned"
			message = fmt.Sprintf("Lantern is about to ask Sonarr to search once for %d requested %s.", len(searchable), arrEpisodePlural(len(searchable)))
			update = arrSeriesUpdate{phase: "search", pending: searchable}
		}
	}
	if err := j.updateSeries(submission, state, message, update, "AND state='mapping'"); err != nil {
		return backgroundjobs.Outcome{}, err
	}
	return j.runSeries()
}

func arrEpisodePlural(count int) string {
	if count == 1 {
		return "episode"
	}
	return "episodes"
}

func (j arrJob) trackSeries(submission media.Row, scope []int) (backgroundjobs.Outcome, error) {
	target, series, err := j.readSeries(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if series == nil {
		return j.reviewSeriesState(submission, "removed", sonarrRemoved)
	}
	translation, err := arrTranslation(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	id := arrValue(series, "id")
	episodes, files, err := j.seriesPair(target, id, "episodefile?seriesId="+api.JSString(id), arrEpisodeFiles)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	mapped, problem, err := j.mappedSeries(submission, episodes, id, scope)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if problem != "" {
		return j.reviewSeriesState(submission, "conflict", problem)
	}
	var policy string
	var current bool
	err = j.access.read(func(s *api.Scope) error {
		var err error
		current, err = arrRecordedScopeCurrent(s, submission)
		if err != nil || !current {
			return err
		}
		policy, err = arrPolicySignature(s, j.titleID)
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if !current {
		return j.reviewSeriesState(submission, "conflict", "Lantern’s episodes for the requested seasons changed after this series was routed to Sonarr. Lantern changed nothing in Sonarr and does not count the request as fulfilled; an administrator can release the series so the current request is routed again.")
	}
	proved := 0
	waitingMessage := ""
	for _, match := range mapped {
		result, err := j.trackSeriesEpisode(submission, translation, id, match, files, policy)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		switch result.state {
		case "available":
			proved++
		case "conflict", "nonconforming":
			return j.reviewSeriesState(submission, result.state, result.message)
		case "review":
			return j.reviewSeriesState(submission, "importing", result.message)
		case "waiting":
			if waitingMessage == "" {
				waitingMessage = result.message
			}
		}
	}
	total := len(mapped)
	if proved == total {
		message := fmt.Sprintf("Lantern found all %d requested episodes in its own library, read each file and checked its resolution and audio. The requested seasons are available.", total)
		return acquisitionOutcome("completed", message), j.updateSeries(submission, "available", message, arrSeriesUpdate{}, "")
	}
	if waitingMessage != "" {
		update := arrSeriesUpdate{progress: float64(proved) / float64(total)}
		return acquisitionWaiting(waitingMessage, 30), j.updateSeries(submission, "importing", waitingMessage, update, "")
	}
	return j.trackSeriesQueue(submission, target, id, mapped, proved)
}

func (j arrJob) trackSeriesEpisode(submission media.Row, translation any, seriesID any, match arrMappedEpisode, files []any, policy string) (arrBridge, error) {
	var proved bool
	err := j.access.read(func(s *api.Scope) error {
		var err error
		proved, err = arrEpisodeProofCurrent(s, match.row, policy)
		return err
	})
	if err != nil {
		return arrBridge{}, err
	}
	if proved {
		return arrBridge{state: "available"}, nil
	}
	episode := match.episode
	fileID := arrNumber(episode, "episodeFileId")
	if !arrFlag(episode, "hasFile") || fileID <= 0 {
		return arrBridge{}, nil
	}
	var own []any
	for _, file := range files {
		if arrNumber(file, "id") == fileID && arrValue(file, "seriesId") == seriesID {
			own = append(own, file)
		}
	}
	if len(own) != 1 {
		return arrBridge{"conflict", fmt.Sprintf("Sonarr reports an unexpected file for %s. Lantern did not catalogue it.", match.code())}, nil
	}
	source := arrFileSource{submission, scanText(match.row, "episode_id"), "Sonarr’s file for " + match.code(), arrValue(own[0], "id")}
	return j.service.bridgeFile(j.access, j.title, translation, j.tables, own[0], source)
}

func (j arrJob) trackSeriesQueue(submission media.Row, target arrTarget, id any, mapped []arrMappedEpisode, proved int) (backgroundjobs.Outcome, error) {
	queue, err := j.seriesQueue(target, id)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	ids := map[float64]bool{}
	for _, match := range mapped {
		ids[arrNumber(match.episode, "id")] = true
	}
	importing, troubled, queued := true, false, false
	var size, left float64
	for _, record := range queue {
		if arrValue(record, "seriesId") != id || arrValue(record, "episodeId") == nil || !ids[arrNumber(record, "episodeId")] {
			continue
		}
		queued = true
		recordImporting, recordTroubled, _ := arrQueueState(record)
		importing, troubled = importing && recordImporting, troubled || recordTroubled
		size += arrNumber(record, "size")
		left += arrNumber(record, "sizeleft")
	}
	total := len(mapped)
	if queued {
		state, message := "downloading", fmt.Sprintf("Sonarr is downloading requested episodes. %d of %d are available.", proved, total)
		if importing {
			state, message = "importing", "Sonarr finished downloading and is importing requested episodes."
		} else if troubled {
			message = "Sonarr reports a problem with a requested episode’s download. Check Sonarr’s queue."
		}
		var progress any
		if size > 0 {
			progress = min(1, max(0, (size-left)/size))
		}
		return acquisitionWaiting(message, 15), j.updateSeries(submission, state, message, arrSeriesUpdate{progress: progress}, "")
	}
	message := fmt.Sprintf("Sonarr is monitoring the requested episodes. %d of %d are available.", proved, total)
	if scanText(submission, "state") != "tracking" || scanText(submission, "message") != message {
		err = j.updateSeries(submission, "tracking", message, arrSeriesUpdate{progress: float64(proved) / float64(total)}, "")
	}
	return acquisitionWaiting(message, 60), err
}
