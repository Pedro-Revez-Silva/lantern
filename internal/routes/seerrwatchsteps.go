package routes

import (
	"fmt"
	"slices"
	"sync"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

type watchStepCommit func(*api.Writing, media.Row) (watchCursor, string, error)

type watchPreparedStep struct {
	message string
	commit  watchStepCommit
}

func (h *seerrRoutes) watchStep(r *api.Request, id string) (api.Response, error) {
	step, err := readWatchStep(r)
	if err != nil {
		return api.Response{}, err
	}
	move, duplicate, message, err := readWatchStepState(r, id, step)
	if err != nil {
		return api.Response{}, err
	}
	if duplicate {
		view, err := h.readWatchView(r, id)
		return seerrResponse(200, watchStepResponse(step, true, message, view)), err
	}
	release, err := h.lockWatch(id)
	if err != nil {
		return api.Response{}, err
	}
	defer release()
	config, err := h.readyWatchMove(r, move)
	if err != nil {
		return api.Response{}, err
	}
	state := scanText(move, "state")
	if state == "reading" {
		if _, err := h.pinWatch(r, move, config); err != nil {
			return api.Response{}, err
		}
	}
	cursor, err := watchCursorOf(move)
	if err != nil {
		return api.Response{}, err
	}
	prepared, err := h.prepareWatchStep(r, move, cursor, config)
	if err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		current, err := watchMove(&w.Scope, id)
		if err != nil {
			return err
		}
		if scanInt(current, "step") != step-1 || scanText(current, "state") != state || !current["active"].Truthy() {
			return api.Fail(409, watchMoved)
		}
		next, nextState, err := prepared.commit(w, current)
		if err != nil {
			return err
		}
		if next.Phase == "" {
			next = cursor
		}
		if nextState == "" {
			nextState = state
		}
		var active, completed any = 1, nil
		now := w.Now()
		if nextState == "completed" {
			active, completed = nil, now
		}
		if _, err := w.Exec(`UPDATE seerr_watchlist_moves SET step=?,cursor=?,state=?,active=?,updated_at=?,completed_at=? WHERE id=?`,
			step, next.json(), nextState, active, now, completed, id); err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO seerr_watchlist_steps (move_id,step,message,created_at) VALUES (?,?,?,?)", id, step, prepared.message, now)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	view, err := h.readWatchView(r, id)
	return seerrResponse(200, watchStepResponse(step, false, prepared.message, view)), err
}

func readWatchStep(r *api.Request) (int, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return 0, err
	}
	if err := r.Read(metadataAdministrator); err != nil {
		return 0, err
	}
	body, err := api.StrictShape(raw, arrField("step", api.Integer(1, 1_000_000)))
	if err != nil {
		return 0, api.Fail(400, "This request is not valid.")
	}
	return int(arrNumber(body, "step")), nil
}

func readWatchStepState(r *api.Request, id string, step int) (move media.Row, duplicate bool, message string, err error) {
	err = r.Read(func(s *api.Scope) error {
		if err := metadataAdministrator(s); err != nil {
			return err
		}
		var err error
		move, err = watchMove(s, id)
		if err != nil {
			return err
		}
		previous := scanInt(move, "step")
		if step == previous {
			duplicate = true
			row, err := firstRow(s, "SELECT message FROM seerr_watchlist_steps WHERE move_id=? AND step=?", id, step)
			message = scanText(row, "message")
			return err
		}
		if step != previous+1 {
			return api.Fail(409, watchMoved)
		}
		if state := scanText(move, "state"); state != "reading" && state != "applying" {
			return api.Fail(409, watchNoWork)
		}
		return nil
	})
	return
}

func (h *seerrRoutes) lockWatch(id string) (func(), error) {
	return lockSeerrMove(&h.watchRunning, id)
}

func lockSeerrMove(running *sync.Map, id string) (func(), error) {
	if _, held := running.LoadOrStore(id, struct{}{}); held {
		return nil, api.Fail(409, watchRunning)
	}
	return func() { running.Delete(id) }, nil
}

func (h *seerrRoutes) readyWatchMove(r *api.Request, move media.Row) (arrSeerrConfig, error) {
	config, err := h.readyWatch()
	if err == nil {
		if problem := h.watchConfigProblem(move, config); problem != "" {
			err = staleWatch(r, move, problem)
		}
	}
	return config, err
}

func watchStepResponse(step int, duplicate bool, message string, view any) *jsjson.Object {
	return seerrObject("step", step, "duplicate", duplicate, "message", message, "move", view)
}

func staticWatchStep(message, phase, state string) watchPreparedStep {
	return watchPreparedStep{message, func(*api.Writing, media.Row) (watchCursor, string, error) {
		return watchCursorAt(phase, 0), state, nil
	}}
}

func (h *seerrRoutes) prepareWatchStep(r *api.Request, move media.Row, cursor watchCursor, config arrSeerrConfig) (watchPreparedStep, error) {
	switch cursor.Phase {
	case "read":
		return h.watchReadPerson(r, move, cursor, config)
	case "describe":
		return h.describeWatchTitles(r, move, config)
	case "apply":
		return h.watchApplyPeople(r, move, cursor)
	default:
		return watchPreparedStep{}, api.Fail(409, watchNoWork)
	}
}

func (h *seerrRoutes) watchReadPerson(r *api.Request, move media.Row, cursor watchCursor, config arrSeerrConfig) (watchPreparedStep, error) {
	var person media.Row
	var live bool
	err := r.Read(func(s *api.Scope) error {
		people, err := watchPeople(s, move)
		if err != nil || cursor.Index >= len(people) {
			return err
		}
		if cursor.Index < 0 {
			return api.ErrUnproven
		}
		person = people[cursor.Index]
		_, live, err = watchPersonProfile(s, move, person)
		return err
	})
	if err != nil {
		return watchPreparedStep{}, err
	}
	if person == nil {
		if creatingWatchTitle(move) {
			return watchPreparedStep{"Read every watchlist.", func(w *api.Writing, m media.Row) (watchCursor, string, error) {
				return watchCursorAt("describe", 0), "", h.seedWatchTitles(w, m)
			}}, nil
		}
		return staticWatchStep("Ready to review.", "review", "review"), nil
	}
	next := watchCursor{Phase: "read", Index: cursor.Index + 1, Page: 1, Pass: 1}
	if !live {
		return watchSkipPerson(person, next, "profile-unavailable", "Skipped a person whose Lantern profile is not available."), nil
	}
	user := scanText(person, "source_user_id")
	pages := make([]*seerrWatchPage, 0, 5)
	for page := cursor.Page; len(pages) < 5; page++ {
		read, err := h.source.sourceSeerrWatchlist(r.Context(), config, user, page)
		if err != nil {
			return watchPreparedStep{}, err
		}
		if read == nil {
			return watchSkipPerson(person, next, "missing-in-seerr", "Seerr no longer has a person; nothing changes for them."), nil
		}
		if read.page != page {
			return watchPreparedStep{}, api.Fail(502, "Seerr answered a different page than Lantern asked for.")
		}
		pages = append(pages, read)
		if page >= read.pages || read.pages > 50 {
			break
		}
	}
	last := pages[len(pages)-1]
	if last.pages > 50 || last.total > 1000 {
		return watchSkipPerson(person, next, "too-large", "A watchlist was too large to bring across in one move."), nil
	}
	if cursor.Pass == 0 {
		cursor.Pass = 1
	}
	message := fmt.Sprintf("Read %d watchlist %s", len(pages), seerrPlural(len(pages), "page", "pages"))
	if cursor.Pass == 2 {
		message += " again to verify it"
	}
	return watchPreparedStep{message + ".", func(w *api.Writing, m media.Row) (watchCursor, string, error) {
		next, err := commitWatchPages(w, m, user, cursor, next, pages)
		return next, "", err
	}}, nil
}

func seerrPlural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

func watchSkipPerson(person media.Row, next watchCursor, state, message string) watchPreparedStep {
	return watchPreparedStep{message, func(w *api.Writing, move media.Row) (watchCursor, string, error) {
		id, user := move["id"].JS(), person["source_user_id"].JS()
		if err := clearWatchSnapshot(w, id, user); err != nil {
			return next, "", err
		}
		_, err := w.Exec("UPDATE seerr_watchlist_people SET state=? WHERE move_id=? AND source_user_id=?", state, id, user)
		return next, "", err
	}}
}

func clearWatchSnapshot(w *api.Writing, id, user any) error {
	for _, table := range []string{"seerr_watchlist_items", "seerr_watchlist_verify"} {
		if _, err := w.Exec("DELETE FROM "+table+" WHERE move_id=? AND source_user_id=?", id, user); err != nil {
			return err
		}
	}
	_, err := w.Exec(`UPDATE seerr_watchlist_people SET total=0,pages_read=0,unreadable_items=0,duplicate_items=0,from_plex=0,
		pass2_total=0,pass2_unreadable=0,pass2_duplicates=0,pass2_from_plex=0,verified=0 WHERE move_id=? AND source_user_id=?`, id, user)
	return err
}

type watchSnapshotColumns struct {
	table, total, unreadable, duplicates, plex string
}

var watchFirstSnapshot = watchSnapshotColumns{"seerr_watchlist_items", "total", "unreadable_items", "duplicate_items", "from_plex"}
var watchSecondSnapshot = watchSnapshotColumns{"seerr_watchlist_verify", "pass2_total", "pass2_unreadable", "pass2_duplicates", "pass2_from_plex"}

func commitWatchPages(w *api.Writing, move media.Row, user string, cursor, next watchCursor, pages []*seerrWatchPage) (watchCursor, error) {
	id := move["id"].JS()
	person, err := firstRow(w, "SELECT * FROM seerr_watchlist_people WHERE move_id=? AND source_user_id=?", id, user)
	if err != nil {
		return next, err
	}
	restart := func() (watchCursor, error) {
		return restartWatchPerson(w, id, user, person, cursor, next)
	}
	cols := watchFirstSnapshot
	if cursor.Pass == 2 {
		cols = watchSecondSnapshot
	}
	expected, unreadable, duplicates := scanInt(person, cols.total), scanInt(person, cols.unreadable), scanInt(person, cols.duplicates)
	plex := person[cols.plex].Truthy()
	if cursor.Page == 1 {
		expected = pages[0].total
		if cursor.Pass == 2 {
			expected = scanInt(person, "total")
		}
		unreadable, duplicates, plex = 0, 0, false
	}
	position, err := bindingCount(w, "SELECT COUNT(*) n FROM "+cols.table+" WHERE move_id=? AND source_user_id=?", id, user)
	if err != nil {
		return next, err
	}
	for _, page := range pages {
		if page.total != expected {
			return restart()
		}
		unreadable += page.unreadable
		plex = plex || page.plex
		for _, item := range page.items {
			insert, err := w.Exec("INSERT OR IGNORE INTO "+cols.table+" (move_id,source_user_id,kind,tmdb_id,position) VALUES (?,?,?,?,?)",
				id, user, item.kind, item.id, position)
			if err != nil {
				return next, err
			}
			changes, err := insert.RowsAffected()
			if err != nil {
				return next, err
			}
			if changes == 0 {
				duplicates++
			} else {
				position++
			}
		}
	}
	last := pages[len(pages)-1]
	update := "UPDATE seerr_watchlist_people SET " + cols.total + "=?," + cols.unreadable + "=?," + cols.duplicates + "=?," + cols.plex + "=?"
	args := []any{expected, unreadable, duplicates, flag(plex)}
	if cursor.Pass == 1 {
		update += ",pages_read=?"
		args = append(args, last.page)
	}
	if _, err := w.Exec(update+" WHERE move_id=? AND source_user_id=?", append(args, id, user)...); err != nil {
		return next, err
	}
	if last.page < last.pages {
		cursor.Page = last.page + 1
		return cursor, nil
	}
	if position+unreadable+duplicates != expected || (last.pages == 0 && expected != 0) {
		return restart()
	}
	if cursor.Pass == 1 {
		owned, err := watchOwned(&w.Scope, move, person)
		if err != nil {
			return next, err
		}
		if len(owned) > 0 {
			cursor.Page, cursor.Pass = 1, 2
			return cursor, nil
		}
	} else {
		agree, err := watchSnapshotsAgree(w, id, user, person, expected, unreadable, duplicates, plex, position)
		if err != nil {
			return next, err
		}
		if !agree {
			return restart()
		}
	}
	_, err = w.Exec("UPDATE seerr_watchlist_people SET state='read',verified=? WHERE move_id=? AND source_user_id=?", flag(cursor.Pass == 2), id, user)
	return next, err
}

func restartWatchPerson(w *api.Writing, id, user any, person media.Row, cursor, next watchCursor) (watchCursor, error) {
	if err := clearWatchSnapshot(w, id, user); err != nil {
		return next, err
	}
	if scanInt(person, "restarts") >= 3 {
		_, err := w.Exec("UPDATE seerr_watchlist_people SET state='unreadable',restarts=restarts+1 WHERE move_id=? AND source_user_id=?", id, user)
		return next, err
	}
	cursor.Page, cursor.Pass = 1, 1
	_, err := w.Exec("UPDATE seerr_watchlist_people SET restarts=restarts+1 WHERE move_id=? AND source_user_id=?", id, user)
	return cursor, err
}

func watchSnapshotsAgree(w *api.Writing, id, user any, person media.Row, total, unreadable, duplicate int, plex bool, second int) (bool, error) {
	if total != scanInt(person, "total") || unreadable != scanInt(person, "unreadable_items") ||
		duplicate != scanInt(person, "duplicate_items") || plex != person["from_plex"].Truthy() {
		return false, nil
	}
	first, err := bindingCount(w, "SELECT COUNT(*) n FROM seerr_watchlist_items WHERE move_id=? AND source_user_id=?", id, user)
	if err != nil || first != second {
		return false, err
	}
	count, err := bindingCount(w, `SELECT COUNT(*) n FROM seerr_watchlist_items i JOIN seerr_watchlist_verify v
		ON v.move_id=i.move_id AND v.source_user_id=i.source_user_id AND v.kind=i.kind AND v.tmdb_id=i.tmdb_id
		WHERE i.move_id=? AND i.source_user_id=?`, id, user)
	return count == first, err
}

func watchAcknowledge(value any) (any, bool) { return value, value == true }

func watchReviewInput(r *api.Request, key string) (string, error) {
	raw, err := r.ReadJSON()
	if err != nil {
		return "", err
	}
	if err := r.Read(metadataAdministrator); err != nil {
		return "", err
	}
	body, err := api.StrictShape(raw, arrField(key, api.Text(api.Matches(bindingDigest))), arrField("acknowledge", watchAcknowledge))
	if err != nil {
		return "", api.Fail(400, "This request is not valid.")
	}
	return arrText(body, key), nil
}

func (h *seerrRoutes) confirmWatch(r *api.Request, id string) (api.Response, error) {
	digest, err := watchReviewInput(r, "digest")
	if err != nil {
		return api.Response{}, err
	}
	var move media.Row
	err = r.Read(func(s *api.Scope) error {
		var err error
		move, err = watchMove(s, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if scanText(move, "reviewed_digest") == digest {
		return h.watchDuplicateResponse(r, id, true)
	}
	if scanText(move, "state") != "review" {
		return api.Response{}, api.Fail(409, "This move is not waiting for confirmation.")
	}
	config, err := h.readyWatchMove(r, move)
	if err != nil {
		return api.Response{}, err
	}
	if _, err := h.pinWatch(r, move, config); err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error { return h.commitWatchReview(w, id, config, digest) })
	if err != nil {
		return api.Response{}, err
	}
	return h.watchDuplicateResponse(r, id, false)
}

func (h *seerrRoutes) commitWatchReview(w *api.Writing, id string, config arrSeerrConfig, digest string) error {
	if err := metadataAdministrator(&w.Scope); err != nil {
		return err
	}
	move, err := watchMove(&w.Scope, id)
	if err != nil {
		return err
	}
	if scanText(move, "state") != "review" {
		return api.Fail(409, watchMoved)
	}
	if problem := h.watchConfigProblem(move, config); problem != "" {
		return api.Fail(409, problem)
	}
	people, err := watchPeople(&w.Scope, move)
	if err != nil {
		return err
	}
	plan, err := h.watchPlan(&w.Scope, move, people)
	if err != nil {
		return err
	}
	actual, err := watchReviewDigest(&w.Scope, move, config, people, plan)
	if err != nil {
		return err
	}
	if actual != digest {
		return api.Fail(409, "Something changed in Lantern or Seerr since this review. Review it again before confirming.")
	}
	for _, person := range people {
		facts, err := watchPersonFacts(&w.Scope, move, person)
		if err != nil {
			return err
		}
		if _, err := w.Exec("UPDATE seerr_watchlist_people SET reviewed_facts=? WHERE move_id=? AND source_user_id=?",
			seerrJSON(facts), id, person["source_user_id"].JS()); err != nil {
			return err
		}
	}
	for _, item := range plan {
		if _, err := w.Exec(`INSERT INTO seerr_watchlist_items
			(move_id,source_user_id,kind,tmdb_id,position,withdrawal,reviewed_outcome,reviewed_title_id)
			VALUES (?,?,?,?,-1,?,?,?)
			ON CONFLICT(move_id,source_user_id,kind,tmdb_id) DO UPDATE SET reviewed_outcome=excluded.reviewed_outcome,
			reviewed_title_id=excluded.reviewed_title_id,withdrawal=excluded.withdrawal`,
			id, item.user, item.kind, item.id, flag(item.withdrawal), item.outcome, item.title); err != nil {
			return err
		}
	}
	_, err = w.Exec("UPDATE seerr_watchlist_moves SET state='applying',reviewed_digest=?,confirmed_by=?,cursor=?,updated_at=? WHERE id=?",
		digest, w.Profile.ID, watchCursorAt("apply", 0).json(), w.Now(), id)
	return err
}

func (h *seerrRoutes) watchDuplicateResponse(r *api.Request, id string, duplicate bool) (api.Response, error) {
	view, err := h.readWatchView(r, id)
	return seerrResponse(200, seerrObject("duplicate", duplicate, "move", view)), err
}

func (h *seerrRoutes) cancelWatch(r *api.Request, id string) (api.Response, error) {
	if _, err := seerrBody(r); err != nil {
		return api.Response{}, err
	}
	err := r.Write(func(w *api.Writing) error {
		if err := metadataAdministrator(&w.Scope); err != nil {
			return err
		}
		move, err := watchMove(&w.Scope, id)
		if err != nil {
			return err
		}
		if !slices.Contains([]string{"reading", "review", "applying"}, scanText(move, "state")) {
			return api.Fail(409, "This move has already finished.")
		}
		if _, running := h.watchRunning.Load(id); running {
			return api.Fail(409, "A step of this move is running. Wait for it to finish.")
		}
		now := w.Now()
		if _, err := w.Exec("UPDATE seerr_watchlist_moves SET state='cancelled',active=NULL,updated_at=? WHERE id=?", now, id); err != nil {
			return err
		}
		_, err = w.Exec(`UPDATE seerr_watchlist_items SET outcome='not-applied',applied_at=?
			WHERE move_id=? AND applied_at IS NULL AND reviewed_outcome IN ('add','withdraw','create')`, now, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	return h.watchViewResponse(r, id, 200)
}
