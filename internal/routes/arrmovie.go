package routes

import (
	"fmt"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/backgroundjobs"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	arrClaimMillis       = 60000
	arrUnknownPollMillis = 600000
	movieSending         = "Lantern is adding this film to Radarr."
)

func (j arrJob) movieRefusal(s *api.Scope, title media.Row, translation any) error {
	if scanText(title, "kind") != "movie" {
		return api.Fail(409, "Only films are routed to Radarr.")
	}
	profile := arrValue(translation, "profile")
	if arrFlag(profile, "upgradeAllowed") {
		return api.Fail(409, fmt.Sprintf("Quality profile “%s” allows upgrades, which routed films cannot use. Nothing was sent.", arrText(profile, "name")))
	}
	fourK, err := arr4KIntent(s, j.titleID)
	if err != nil {
		return err
	}
	if fourK {
		return api.Fail(409, "This film was asked for in 4K and no Radarr 4K route is configured. Nothing was sent.")
	}
	if arrTitleTMDB(title) == 0 {
		return api.Fail(409, "This film has no TMDB identity, so Radarr cannot be asked for it exactly. Nothing was sent.")
	}
	policy, _, err := downloadPolicyFor(s, title)
	if err != nil {
		return err
	}
	switch policy.Audio {
	case "blocked":
		return api.Fail(409, strings.Join(policy.Reasons, " ")+" Nothing was sent to Radarr.")
	case "pt-PT":
		return api.Fail(409, "This film needs Portugal Portuguese audio and the Radarr route cannot guarantee it. Nothing was sent.")
	case "original":
		if arrValue(arrValue(translation, "audio"), "original") == nil {
			return api.Fail(409, "This film needs its original-language audio and the Radarr route cannot guarantee it. Nothing was sent.")
		}
		language, err := arrMetadataLanguage(s, j.titleID)
		if err != nil {
			return err
		}
		if language != policy.OriginalLanguage {
			return api.Fail(409, "This film’s required original language is not the one in its provider metadata, which is what Radarr’s “Original” language uses, so Radarr cannot guarantee it. Nothing was sent.")
		}
	}
	if err := j.resolutionRefusal(policy, translation); err != nil {
		return err
	}
	found, err := present(s.QueryRow("SELECT 1 FROM files WHERE title_id=? AND present=1", j.titleID))
	if err != nil {
		return err
	}
	if found {
		return api.Fail(409, "Lantern already catalogues media for this film. Routing it to Radarr would put an existing version under Radarr’s file management, so nothing was sent.")
	}
	return j.tables.activeNativeWork(s, j.titleID)
}

func (j arrJob) movieIntent(s *api.Scope, title media.Row, routeDigest string) (string, error) {
	scope, err := approvedAcquisitionScope(s, j.titleID)
	if err != nil {
		return "", err
	}
	_, signature, err := downloadPolicyFor(s, title)
	if err != nil {
		return "", err
	}
	approved := jsjson.NewObject()
	approved.Set("approved", scope.Approved)
	approved.Set("seasons", acquisitionSeasons(scope.Seasons))
	return arrHash([]any{approved, signature, routeDigest}), nil
}

func arrMovieAdoption(movie, translation any) (string, string) {
	differences := []string{}
	if !arrFlag(movie, "monitored") {
		differences = append(differences, "Radarr is not monitoring it")
	}
	if arrNumber(movie, "qualityProfileId") != arrNumber(translation, "qualityProfileId") {
		differences = append(differences, "it uses a different quality profile")
	}
	if !strings.HasPrefix(arrText(movie, "path"), arrNormalizedRoot(arrText(translation, "rootFolderPath"))) {
		differences = append(differences, "it is in a different root folder")
	}
	if len(differences) != 0 {
		return "mismatch", "Radarr already has this film, but " + strings.Join(differences, ", ") + ". Lantern did not change it; review it in Radarr."
	}
	return "adopted", "Radarr already has this film. Lantern adopted it without changing it or asking Radarr to search."
}

func (j arrJob) movieRecords(target arrTarget, id any) ([]any, error) {
	rows, err := j.service.http.read(j.access.ctx, target, "movie?tmdbId="+api.JSString(id), arrArray(arrMovie, 20))
	if err != nil {
		return nil, err
	}
	return rows.([]any), nil
}

func setArrMovieState(w *api.Writing, id, state, message string, externalID, progress any, guard string, args ...any) (bool, error) {
	before, err := firstRow(&w.Scope, "SELECT state,message FROM arr_submissions WHERE id=?", id)
	if err != nil {
		return false, err
	}
	values := append([]any{state, message, externalID, progress, w.Now(), id}, args...)
	update, err := w.Exec("UPDATE arr_submissions SET state=?,message=?,arr_id=COALESCE(?,arr_id),progress=?,updated_at=? WHERE id=? AND resolved_at IS NULL "+guard, values...)
	if err != nil {
		return false, err
	}
	n, err := update.RowsAffected()
	if err != nil || n != 1 {
		return false, err
	}
	if scanText(before, "state") != state || scanText(before, "message") != message {
		var details *jsjson.Object
		if vod.Truthy(externalID) {
			details = jsjson.NewObject()
			details.Set("arrId", externalID)
		}
		err = radarrTables.addEvent(w, id, state, message, details)
	}
	return true, err
}

func (j arrJob) updateMovie(row media.Row, state, message string, externalID, progress any, guard string, args ...any) error {
	return j.access.write(func(w *api.Writing) error {
		_, err := setArrMovieState(w, scanText(row, "id"), state, message, externalID, progress, guard, args...)
		return err
	})
}

func (j arrJob) runMovie() (backgroundjobs.Outcome, error) {
	var available, proved bool
	var submission media.Row
	err := j.access.read(func(s *api.Scope) error {
		scope, err := j.admit(s)
		if err != nil {
			return err
		}
		submission, err = j.tables.openSubmission(s, j.titleID)
		if err != nil {
			return err
		}
		available, err = j.availability(s, scope)
		if err == nil && available && submission != nil {
			proved, err = j.tables.proofCurrent(s, submission)
		}
		return err
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if available && (submission == nil || proved) {
		return acquisitionOutcome("completed", arrScopeReady), nil
	}
	state := scanText(submission, "state")
	prove := state == "planned" || state == "failed" ||
		submission["arr_id"].IsNull() && (state == "available" || state == "nonconforming")
	if available && prove {
		result, err := j.service.proveCataloguedMovie(j.access, j.title, submission)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		switch result.state {
		case "available":
			return acquisitionOutcome("completed", result.message), nil
		case "nonconforming":
			err = j.updateMovie(submission, "nonconforming", result.message, nil, nil, "")
		case "waiting":
			return acquisitionWaiting(result.message, 30), nil
		}
		return arrReviewOutcome(result.message), err
	}
	return j.continueMovie()
}

func (j arrJob) continueMovie() (backgroundjobs.Outcome, error) {
	route, submission, err := j.status()
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if submission == nil {
		return j.planMovie(route)
	}
	if !j.configured(submission) {
		return arrReviewOutcome("This film is bound to a Radarr target whose configuration changed or was removed. Nothing was sent; restore the target or release the film."), nil
	}
	switch scanText(submission, "state") {
	case "planned":
		return j.sendMovie(submission)
	case "submitting":
		now := j.access.kernel.Now()
		if api.Number(submission["claim_until"].JS()) > float64(now) {
			return acquisitionWaiting("Another worker is adding this film to Radarr.", 15), nil
		}
		err := j.updateMovie(submission, "unknown", "Lantern stopped while adding this film to Radarr. It will not be added again; Lantern will adopt it if Radarr shows it.",
			nil, nil, "AND state='submitting' AND claim_until<=?", now)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		return j.continueMovie()
	case "unknown":
		return j.recoverMovie(submission)
	case "failed":
		err := j.access.write(func(w *api.Writing) error {
			changed, err := setArrMovieState(w, scanText(submission, "id"), "planned", "Retrying after a definite earlier failure; nothing had been added.", nil, nil, "AND state='failed'")
			if err != nil || !changed {
				return err
			}
			current, err := firstRow(&w.Scope, "SELECT * FROM titles WHERE id=?", j.titleID)
			if err != nil {
				return err
			}
			intent, err := j.movieIntent(&w.Scope, current, scanText(submission, "translation_digest"))
			if err != nil {
				return err
			}
			_, err = w.Exec("UPDATE arr_submissions SET intent=? WHERE id=?", intent, submission["id"].JS())
			return err
		})
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		return j.sendMovie(submission)
	case "mismatch", "conflict", "removed":
		return arrReviewOutcome(scanText(submission, "message")), nil
	default:
		return j.reconcileMovie(submission)
	}
}

func (j arrJob) planMovie(route media.Row) (backgroundjobs.Outcome, error) {
	if route == nil {
		return arrReviewOutcome("Films are no longer routed to Radarr. Nothing was sent."), nil
	}
	translation, err := arrTranslation(route)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	err = j.access.read(func(s *api.Scope) error { return j.movieRefusal(s, j.title, translation) })
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if !j.configured(route) {
		return arrReviewOutcome(j.drift()), nil
	}
	seen, err := j.observe(route, translation)
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	tmdb := arrTitleTMDB(j.title)
	found, err := j.movieRecords(seen.target, tmdb)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if len(found) > 1 || len(found) == 1 && arrNumber(found[0], "tmdbId") != tmdb {
		return arrReviewOutcome("Radarr answered with more than one film for this TMDB identity. Nothing was sent."), nil
	}
	err = j.access.write(func(w *api.Writing) error {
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
			return api.Fail(409, "The Radarr route changed. Nothing was sent.")
		}
		exists, err := j.tables.openSubmission(&w.Scope, j.titleID)
		if err != nil || exists != nil {
			return err
		}
		fresh, err := firstRow(&w.Scope, "SELECT * FROM titles WHERE id=?", j.titleID)
		if err != nil {
			return err
		}
		intent, err := j.movieIntent(&w.Scope, fresh, scanText(route, "digest"))
		if err != nil {
			return err
		}
		state, message, event := "planned", "Lantern recorded this film for Radarr and is about to add it.", "planned"
		var externalID any
		if len(found) != 0 {
			state, message = arrMovieAdoption(found[0], translation)
			event, externalID = "adopted-existing", arrValue(found[0], "id")
		}
		id, now := newID(), w.Now()
		_, err = w.Exec(`INSERT INTO arr_submissions (id,title_id,kind,tier,target_id,config_revision,fingerprint,translation_digest,translation,
			tmdb_id,arr_id,intent,state,message,search_on_add,created_by,created_at,updated_at)
			VALUES (?,?,'movie','standard',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, j.titleID, route["target_id"].JS(),
			route["config_revision"].JS(), route["fingerprint"].JS(), route["digest"].JS(), route["translation"].JS(),
			tmdb, externalID, intent, state, message, flag(arrFlag(translation, "searchOnAdd")), w.Profile.ID, now, now)
		if err != nil {
			return err
		}
		details := jsjson.NewObject()
		details.Set("arrId", externalID)
		return j.tables.addEvent(w, id, event, message, details)
	})
	if arrIsConflict(err) {
		return arrReviewOutcome(sourceMessage(err, "")), nil
	}
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	return j.continueMovie()
}

func (j arrJob) sendMovie(submission media.Row) (backgroundjobs.Outcome, error) {
	translation, err := arrTranslation(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	err = j.access.read(func(s *api.Scope) error { return j.movieRefusal(s, j.title, translation) })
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
	found, err := j.movieRecords(seen.target, submission["tmdb_id"].JS())
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if len(found) != 0 {
		state, message := arrMovieAdoption(found[0], translation)
		if err := j.updateMovie(submission, state, message, arrValue(found[0], "id"), nil, "AND state='planned'"); err != nil {
			return backgroundjobs.Outcome{}, err
		}
		return j.continueMovie()
	}
	key, err := seen.target.key()
	if err != nil {
		message := sourceMessage(err, "") + " Nothing was sent."
		err := j.updateMovie(submission, "failed", message, nil, nil, "AND state='planned'")
		return arrReviewOutcome(message), err
	}
	owner, blocked, err := j.claimMovie(submission, translation)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if owner == "" {
		if blocked != "" {
			return arrReviewOutcome(blocked), nil
		}
		return j.continueMovie()
	}
	search := arrFlag(translation, "searchOnAdd")
	year := api.Number(j.title["year"].JS())
	if !vod.Truthy(year) {
		year = 0
	}
	body := jsjson.NewObject()
	body.Set("tmdbId", submission["tmdb_id"].JS())
	body.Set("title", j.title["name"].JS())
	body.Set("year", year)
	body.Set("qualityProfileId", arrValue(translation, "qualityProfileId"))
	body.Set("rootFolderPath", arrValue(translation, "rootFolderPath"))
	body.Set("minimumAvailability", arrValue(translation, "minimumAvailability"))
	body.Set("monitored", true)
	body.Set("tags", arrList(translation, "tags"))
	body.Set("addOptions", struct {
		Monitor        string `json:"monitor"`
		SearchForMovie bool   `json:"searchForMovie"`
	}{"movieOnly", search})
	outcome := j.service.http.write(j.access.ctx, seen.target, key, "movie", http.MethodPost, body, arrWriteCheck{
		status: 201, schema: arrMovie, acceptDuplicate: true, duplicateProperty: "TmdbId",
		validate: func(value any) bool { return arrValue(value, "tmdbId") == submission["tmdb_id"].JS() },
	})
	message, err := j.settleMovie(submission, owner, search, outcome)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if outcome.kind == "rejected" || outcome.kind == "not-sent" {
		return arrReviewOutcome(message), nil
	}
	return j.continueMovie()
}

func (j arrJob) claimMovie(submission media.Row, translation any) (string, string, error) {
	owner := newID()
	id := scanText(submission, "id")
	claimed, blocked := false, ""
	err := j.access.write(func(w *api.Writing) error {
		row, err := firstRow(&w.Scope, "SELECT * FROM arr_submissions WHERE id=? AND resolved_at IS NULL AND state='planned'", id)
		if err != nil || row == nil {
			return err
		}
		if _, err := j.admit(&w.Scope); err != nil {
			return err
		}
		fresh, err := firstRow(&w.Scope, "SELECT * FROM titles WHERE id=?", j.titleID)
		if err != nil {
			return err
		}
		route, err := j.tables.route(&w.Scope)
		if err != nil {
			return err
		}
		if scanText(route, "digest") != scanText(row, "translation_digest") {
			blocked = "The Radarr route was turned off or changed before Lantern sent this film. Nothing was sent."
		} else if err := j.movieRefusal(&w.Scope, fresh, translation); arrIsConflict(err) {
			blocked = sourceMessage(err, "")
		} else if err != nil {
			return err
		}
		if blocked == "" {
			intent, err := j.movieIntent(&w.Scope, fresh, scanText(row, "translation_digest"))
			if err != nil {
				return err
			}
			if intent != scanText(row, "intent") || arrTitleTMDB(fresh) != api.Number(row["tmdb_id"].JS()) {
				blocked = "The request or this film’s acquisition policy changed while Lantern was checking Radarr. Nothing was sent."
			} else if _, ok := j.service.reviewedRoot(row, arrValue(translation, "root"), j.tables); !ok {
				blocked = j.drift()
			}
		}
		if blocked != "" {
			_, err := setArrMovieState(w, id, "failed", blocked, nil, nil, "AND state='planned'")
			return err
		}
		now := w.Now()
		_, err = w.Exec(`UPDATE arr_submissions SET state='submitting',claim_owner=?,claim_until=?,sent_at=?,message=?,updated_at=?
			WHERE id=? AND state='planned'`, owner, now+arrClaimMillis, now, movieSending, now, id)
		if err != nil {
			return err
		}
		claimed = true
		return j.tables.addEvent(w, id, "submitting", movieSending, nil)
	})
	if !claimed || err != nil {
		owner = ""
	}
	return owner, blocked, err
}

func (j arrJob) settleMovie(submission media.Row, owner string, search bool, outcome arrWriteOutcome) (string, error) {
	state, message := "unknown", "Lantern lost Radarr’s answer while adding this film. Lantern will not add it again; it will adopt the film if Radarr shows it."
	var externalID any
	switch outcome.kind {
	case "created":
		state, externalID = "added", arrValue(outcome.value, "id")
		message = "Radarr added this film and is monitoring it. Lantern did not ask it to search."
		if search {
			message = "Radarr added this film and is searching for it once."
		}
	case "exists":
		message = "Radarr already had this film when Lantern tried to add it. Lantern will adopt it after reading it back."
	case "rejected":
		state, message = "failed", "Radarr refused to add this film. Nothing was added. Check the Radarr route, then retry this job."
	case "not-sent":
		state, message = "failed", "Radarr could not be reached, so nothing was sent. Retry this job when Radarr is available."
	}
	id := scanText(submission, "id")
	err := j.access.write(func(w *api.Writing) error {
		if _, err := setArrMovieState(w, id, state, message, externalID, nil, "AND state='submitting' AND claim_owner=?", owner); err != nil {
			return err
		}
		_, err := w.Exec("UPDATE arr_submissions SET claim_owner=NULL,claim_until=0 WHERE id=? AND claim_owner=?", id, owner)
		return err
	})
	return message, err
}

func (j arrJob) recoverMovie(submission media.Row) (backgroundjobs.Outcome, error) {
	target, err := j.target(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	found, err := j.movieRecords(target, submission["tmdb_id"].JS())
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	if len(found) == 1 && arrValue(found[0], "tmdbId") == submission["tmdb_id"].JS() {
		translation, err := arrTranslation(submission)
		if err != nil {
			return backgroundjobs.Outcome{}, err
		}
		state, message := arrMovieAdoption(found[0], translation)
		if err := j.updateMovie(submission, state, message, arrValue(found[0], "id"), nil, "AND state='unknown'"); err != nil {
			return backgroundjobs.Outcome{}, err
		}
		return j.continueMovie()
	}
	message := "Radarr does not show this film. Lantern’s earlier add may or may not have reached Radarr, so it will not be sent again. After checking Radarr, an administrator can release this film from Radarr routing."
	if scanText(submission, "message") != message {
		if err := j.updateMovie(submission, "unknown", message, nil, nil, "AND state='unknown'"); err != nil {
			return backgroundjobs.Outcome{}, err
		}
	}
	if float64(j.access.kernel.Now())-api.Number(submission["sent_at"].JS()) < arrUnknownPollMillis {
		return acquisitionWaiting(message, 60), nil
	}
	return arrReviewOutcome(message), nil
}

func (j arrJob) reconcileMovie(submission media.Row) (backgroundjobs.Outcome, error) {
	target, err := j.target(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	found, err := j.movieRecords(target, submission["tmdb_id"].JS())
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	index := slices.IndexFunc(found, func(movie any) bool {
		return arrValue(movie, "id") == submission["arr_id"].JS() && arrValue(movie, "tmdbId") == submission["tmdb_id"].JS()
	})
	if index < 0 {
		message := "Radarr no longer has this film. Lantern did not add it again."
		return arrReviewOutcome(message), j.updateMovie(submission, "removed", message, nil, nil, "")
	}
	movie := found[index]
	if arrFlag(movie, "hasFile") {
		return j.reconcileMovieFile(submission, target, movie)
	}
	queue, err := j.service.http.read(j.access.ctx, target, "queue?movieIds="+api.JSString(arrValue(movie, "id"))+"&pageSize=50&includeUnknownMovieItems=false", arrMovieQueue)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	for _, record := range arrList(queue, "records") {
		if arrValue(record, "movieId") != arrValue(movie, "id") {
			continue
		}
		importing, troubled, progress := arrQueueState(record)
		state, message := "downloading", "Radarr is downloading this film."
		if importing {
			state, message = "importing", "Radarr finished downloading and is importing the file."
		} else if troubled {
			message = "Radarr reports a problem with this download. Check Radarr’s queue."
		}
		return acquisitionWaiting(message, 15), j.updateMovie(submission, state, message, nil, progress, "")
	}
	message := "Radarr is monitoring this film. Lantern did not ask it to search."
	if submission["search_on_add"].Truthy() {
		message = "Radarr is monitoring this film and looking for a release."
	}
	if scanText(submission, "state") != "searching" || scanText(submission, "message") != message {
		err = j.updateMovie(submission, "searching", message, nil, nil, "")
	}
	return acquisitionWaiting(message, 60), err
}

func (j arrJob) reconcileMovieFile(submission media.Row, target arrTarget, movie any) (backgroundjobs.Outcome, error) {
	value, err := j.service.http.read(j.access.ctx, target, "moviefile?movieId="+api.JSString(arrValue(movie, "id")), arrMovieFiles)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	var files []any
	for _, file := range value.([]any) {
		if arrValue(file, "movieId") == arrValue(movie, "id") {
			files = append(files, file)
		}
	}
	if len(files) != 1 {
		message := "Radarr reports an unexpected set of files for this film. Lantern did not catalogue them."
		return arrReviewOutcome(message), j.updateMovie(submission, "conflict", message, nil, nil, "")
	}
	if scanText(submission, "state") != "arr-imported" {
		if err := j.updateMovie(submission, "arr-imported", "Radarr imported a file. Lantern is checking it in its own library.", nil, nil, ""); err != nil {
			return backgroundjobs.Outcome{}, err
		}
	}
	translation, err := arrTranslation(submission)
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	result, err := j.service.bridgeFile(j.access, j.title, translation, j.tables, files[0], arrFileSource{
		submission: submission, label: "Radarr’s file", remoteFileID: arrValue(files[0], "id"),
	})
	if err != nil {
		return backgroundjobs.Outcome{}, err
	}
	switch result.state {
	case "available":
		return acquisitionOutcome("completed", result.message), nil
	case "review":
		return arrReviewOutcome(result.message), j.updateMovie(submission, "arr-imported", result.message, nil, nil, "")
	case "nonconforming":
		return arrReviewOutcome(result.message), j.updateMovie(submission, "nonconforming", result.message, nil, nil, "")
	default:
		return acquisitionWaiting(result.message, 30), j.updateMovie(submission, "arr-imported", result.message, nil, nil, "")
	}
}
