package routes

import (
	"fmt"
	"slices"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

func (h *seerrRoutes) watchApplyPeople(r *api.Request, move media.Row, cursor watchCursor) (watchPreparedStep, error) {
	var people []media.Row
	err := r.Read(func(s *api.Scope) error {
		var err error
		people, err = watchPeople(s, move)
		return err
	})
	if err != nil {
		return watchPreparedStep{}, err
	}
	if cursor.Index >= len(people) {
		return staticWatchStep("Finished.", "done", "completed"), nil
	}
	if cursor.Index < 0 {
		return watchPreparedStep{}, api.ErrUnproven
	}
	batch := people[cursor.Index:min(cursor.Index+5, len(people))]
	message := fmt.Sprintf("Updated Watch later for %d %s.", len(batch), seerrPlural(len(batch), "person", "people"))
	return watchPreparedStep{message, func(w *api.Writing, current media.Row) (watchCursor, string, error) {
		return watchCursorAt("apply", cursor.Index+len(batch)), "", h.commitWatchPeople(w, current, batch)
	}}, nil
}

type watchReviewedKey struct {
	withdrawal bool
	kind       string
	id         int
}

func (h *seerrRoutes) commitWatchPeople(w *api.Writing, move media.Row, batch []media.Row) error {
	now := w.Now()
	for _, person := range batch {
		facts, err := watchPersonFacts(&w.Scope, move, person)
		if err != nil {
			return err
		}
		factsHold := seerrJSON(facts) == scanText(person, "reviewed_facts")
		cat, err := h.watchCatalogue(&w.Scope, move)
		if err != nil {
			return err
		}
		plan, err := watchPlanPerson(&w.Scope, move, person, cat)
		if err != nil {
			return err
		}
		current := make(map[watchReviewedKey]watchPlannedItem, len(plan))
		for _, item := range plan {
			current[watchReviewedKey{item.withdrawal, item.kind, item.id}] = item
		}
		rows, err := scanAll(&w.Scope, "SELECT * FROM seerr_watchlist_items WHERE move_id=? AND source_user_id=? AND applied_at IS NULL",
			move["id"].JS(), person["source_user_id"].JS())
		if err != nil {
			return err
		}
		for _, row := range rows {
			outcome, err := h.applyWatchItem(w, move, person, row, current, factsHold, now)
			if err != nil {
				return err
			}
			if _, err := w.Exec(`UPDATE seerr_watchlist_items SET outcome=?,applied_at=?
				WHERE move_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND withdrawal=?`,
				outcome, now, move["id"].JS(), person["source_user_id"].JS(), row["kind"].JS(), row["tmdb_id"].JS(), row["withdrawal"].JS()); err != nil {
				return err
			}
		}
	}
	return nil
}

func (h *seerrRoutes) applyWatchItem(w *api.Writing, move, person, row media.Row, plan map[watchReviewedKey]watchPlannedItem, factsHold bool, now int64) (any, error) {
	outcome := scanText(row, "reviewed_outcome")
	kind, id := scanText(row, "kind"), scanInt(row, "tmdb_id")
	switch outcome {
	case "create":
		if !factsHold {
			return "changed-in-lantern", nil
		}
		title, err := h.watchCreationTarget(w, move, person, kind, id, now)
		if err != nil {
			return nil, err
		}
		if title == "" {
			return "changed-in-lantern", nil
		}
		return "created", claimWatchItem(w, move, person, row, scanText(person, "profile_id"), title, now)
	case "add", "withdraw":
		item, matched := plan[watchReviewedKey{row["withdrawal"].Truthy(), kind, id}]
		if !factsHold || !matched || item.outcome != outcome || item.title != row["reviewed_title_id"].JS() {
			return "changed-in-lantern", nil
		}
		title := api.JSString(item.title)
		if outcome == "add" {
			return "added", claimWatchItem(w, move, person, row, item.profile, title, now)
		}
		return "withdrawn", withdrawWatchItem(w, move, person, row, item.profile, title, now)
	default:
		return row["reviewed_outcome"].JS(), nil
	}
}

func (h *seerrRoutes) watchCreationTarget(w *api.Writing, move, person media.Row, kind string, id int, now int64) (string, error) {
	s := &w.Scope
	profile, live, err := watchPersonProfile(s, move, person)
	if err != nil || !live {
		return "", err
	}
	cat, err := h.watchCatalogue(s, move)
	if err != nil {
		return "", err
	}
	item, err := watchItemOutcome(s, move, profile, watchPlannedItem{user: scanText(person, "source_user_id"), kind: kind, id: id}, cat)
	if err != nil {
		return "", err
	}
	if item.outcome == "create" {
		descriptor, err := watchDescriptor(s, move, kind, id)
		if err != nil {
			return "", err
		}
		provider, err := jsjson.Parse(scanText(descriptor, "provider"))
		if err != nil {
			return "", err
		}
		return createWatchNativeTitle(w, move, descriptor, provider, now)
	}
	if item.outcome != "add" {
		return "", nil
	}
	created, err := firstRow(s, "SELECT title_id FROM seerr_watchlist_creation_events WHERE move_id=? AND kind=? AND tmdb_id=?", move["id"].JS(), kind, id)
	if err != nil || created == nil {
		return "", err
	}
	title, err := watchCurrentTitle(s, scanText(created, "title_id"))
	if item.title == title {
		return title, err
	}
	return "", err
}

func claimWatchItem(w *api.Writing, move, person, item media.Row, profile, title string, now int64) error {
	if _, err := w.Exec("INSERT OR IGNORE INTO watchlist (profile_id,title_id) VALUES (?,?)", profile, title); err != nil {
		return err
	}
	seq, err := latestWatchLaterSeq(w)
	if err != nil {
		return err
	}
	aliases, err := watchLaterAliases(w, title)
	if err != nil {
		return err
	}
	basis := make([]string, len(aliases))
	for i, alias := range aliases {
		basis[i] = api.JSString(alias)
	}
	slices.SortFunc(basis, func(a, b string) int { return slices.Compare(jsstring.Units(a), jsstring.Units(b)) })
	_, err = w.Exec(`INSERT INTO seerr_watch_later_ownership
		(instance_id,source_user_id,kind,tmdb_id,profile_id,title_id,state,claim_seq,claim_basis,move_id,created_at,updated_at)
		VALUES (?,?,?,?,?,?,'owned',?,?,?,?,?)
		ON CONFLICT(instance_id,source_user_id,kind,tmdb_id,profile_id) DO UPDATE SET title_id=excluded.title_id,state='owned',
		claim_seq=excluded.claim_seq,claim_basis=excluded.claim_basis,move_id=excluded.move_id,updated_at=excluded.updated_at`,
		move["instance_id"].JS(), person["source_user_id"].JS(), item["kind"].JS(), item["tmdb_id"].JS(), profile, title, seq, seerrJSON(basis), move["id"].JS(), now, now)
	return err
}

func withdrawWatchItem(w *api.Writing, move, person, item media.Row, profile, title string, now int64) error {
	if _, err := w.Exec("DELETE FROM watchlist WHERE profile_id=? AND title_id=?", profile, title); err != nil {
		return err
	}
	_, err := w.Exec(`UPDATE seerr_watch_later_ownership SET state='withdrawn',updated_at=?,move_id=?
		WHERE instance_id=? AND source_user_id=? AND kind=? AND tmdb_id=? AND profile_id=? AND state='owned'`,
		now, move["id"].JS(), move["instance_id"].JS(), person["source_user_id"].JS(), item["kind"].JS(), item["tmdb_id"].JS(), profile)
	return err
}
