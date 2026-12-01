package routes

import (
	"errors"
	"math"
	"slices"

	"lantern/internal/api"
	"lantern/internal/catalogue"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

func requestScope(value any) ([]any, error) {
	if value == nil {
		return nil, nil
	}
	parsed, err := api.ParseColumn(value)
	if err != nil {
		return nil, api.ErrUnproven
	}
	if parsed == nil {
		return nil, nil
	}
	scope, ok := parsed.([]any)
	if !ok {
		return nil, api.ErrUnproven
	}
	for _, season := range scope {
		switch season.(type) {
		case float64, string, bool, nil:
		default:
			return nil, api.ErrUnproven
		}
	}
	return scope, nil
}

func requestItemView(s *api.Scope, resolver *media.Resolver, interest media.Row, title *catalogue.Title) (requestItem, error) {
	seasons, err := requestScope(interest["seasons"].JS())
	if err != nil {
		return requestItem{}, err
	}
	out := requestItem{
		ID: interest["id"].JS(), Title: title, RequestedAt: interest["requested_at"].JS(),
		Availability: title.ScopeAvailability(seasons),
		Review:       requestReview{State: "approved", Note: ""},
	}
	if seasons != nil {
		out.Seasons = seasons
	}
	if state := interest["review_state"].JS(); state != nil {
		out.Review.State = state
	}
	if note := interest["review_note"].JS(); note != nil {
		out.Review.Note = note
	}
	job, err := requestDownloadStage(s, title.ID, title.Kind, seasons)
	if err != nil {
		return requestItem{}, err
	}
	state := job["state"].JS()
	var stage any
	var preview media.Row
	if job == nil {
		preview, err = firstRow(s, "SELECT status,progress FROM acquisition_previews WHERE title_id=?", title.ID)
		if err != nil {
			return requestItem{}, err
		}
		stage = preview["status"].JS()
	} else {
		stage = state
		message := job["message"].JS()
		switch state {
		case "unknown", "failed":
			stage = "failed"
		case "submitting":
			stage = "searching"
		case "imported":
			stage = nil
			files, err := scanAll(s, "SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?", job["id"].JS())
			if err != nil {
				return requestItem{}, err
			}
			for _, file := range files {
				if path, _ := file["path"].Text(); !file["present"].Truthy() || !resolver.Readable(path) {
					stage = "failed"
					message = "Previously imported media is no longer available. Your request and history are retained for another acquisition."
					break
				}
			}
		}
		out.Acquisition = &requestAcquisition{Message: message, Connected: true}
	}

	withdrawn := interest["withdrawn"].Truthy()
	switch {
	case withdrawn:
		out.Status = "withdrawn"
	case out.Availability == "ready":
		out.Status = "ready"
	case out.Review.State == "pending":
		out.Status = "pending-approval"
	case out.Review.State == "declined":
		out.Status = "declined"
	case stage != nil:
		out.Status = stage
	case out.Availability == "partial":
		out.Status = "partial"
	default:
		out.Status = "requested"
	}
	approved := out.Review.State == "approved"
	if !withdrawn && out.Availability != "ready" && approved && stage == "downloading" {
		if job != nil {
			out.Progress = math.Floor(api.Number(job["progress"].JS())*100 + 0.5)
		} else {
			out.Progress = preview["progress"].JS()
		}
	}
	out.Simulated = out.Availability != "ready" && approved && preview != nil
	out.CanSimulate = job == nil && s.DemoFlag() == 1 && s.Profile.AccountID == api.DemoHousehold && s.Profile.IsManager && approved && title.Sample
	if !withdrawn && approved {
		row, err := firstRow(s, "SELECT state,message,next_at FROM background_jobs WHERE kind='acquire' AND title_id=?", title.ID)
		if err != nil {
			return requestItem{}, err
		}
		if row != nil {
			out.Automation = jsjson.Some(&requestAutomation{row["state"].JS(), row["message"].JS(), row["next_at"].JS()})
		}
	}
	hold, err := requestImportHold(s, out.ID)
	if err != nil {
		return requestItem{}, err
	}
	if hold != nil {
		out.ImportHold = jsjson.Some(hold)
	}
	out.Events, err = requestEvents(s, interest)
	if err != nil {
		return requestItem{}, err
	}
	out.AlsoWanted, err = otherInterests(s, title.ID)
	return out, err
}

func requestDownloadStage(s *api.Scope, id, kind any, seasons []any) (media.Row, error) {
	job, err := currentRequestDownload(s, id, kind, seasons)
	if err != nil {
		return nil, err
	}
	state := job["state"].JS()
	if job == nil || state == "failed" || state == "imported" {
		if err := checkRequestArr(s, id); err != nil {
			return nil, err
		}
	}
	return job, nil
}

func currentRequestDownload(s *api.Scope, id, kind any, seasons []any) (media.Row, error) {
	jobs, err := scanAll(s, "SELECT * FROM download_jobs WHERE title_id=? ORDER BY updated_at DESC,rowid DESC", id)
	if err != nil {
		return nil, err
	}
	var current media.Row
	for _, job := range jobs {
		scope, err := requestScope(job["scope"].JS())
		if err != nil {
			return nil, err
		}
		if kind != "movie" && seasons != nil && scope != nil && !slices.ContainsFunc(scope, func(value any) bool {
			return slices.ContainsFunc(seasons, func(season any) bool { return season == value })
		}) {
			continue
		}
		if current == nil {
			current = job
		}
		if current["state"].JS() == "imported" && job["state"].JS() != "imported" {
			current = job
		}
	}
	return current, nil
}

func checkRequestArr(s *api.Scope, id any) error {
	for _, table := range []string{"arr_series_submissions", "arr_submissions"} {
		presentTable, err := tableExists(s, table)
		if err != nil {
			return err
		}
		if !presentTable {
			continue
		}
		found, err := present(s.QueryRow("SELECT 1 FROM "+table+" WHERE title_id=? AND tier='standard' AND resolved_at IS NULL", id))
		if err != nil {
			return err
		}
		if found {
			return api.ErrUnproven
		}
	}
	return nil
}

const liveImportHold = "i.withdrawn=0 AND i.requested_at=h.requested_at AND d.interest_id IS NOT NULL"

const importHoldJoins = ` FROM request_import_holds h LEFT JOIN interests i ON i.id=h.interest_id
	LEFT JOIN request_decisions d ON d.interest_id=h.interest_id WHERE h.interest_id=?`

func requestImportHold(s *api.Scope, id any) (*requestHold, error) {
	exists, err := tableExists(s, importHoldsPending)
	if err != nil || !exists {
		return nil, err
	}
	row, err := firstRow(s, `SELECT h.quality,h.source_statuses,h.allowed_at,
		CASE WHEN h.allowed_at IS NOT NULL THEN 'allowed'
		WHEN `+liveImportHold+` THEN 'held'
		ELSE 'superseded' END hold_state`+importHoldJoins, id)
	if err != nil || row == nil || row["hold_state"].JS() == "superseded" {
		return nil, err
	}
	statuses, err := api.ParseColumn(row["source_statuses"].JS())
	if err != nil {
		return nil, api.ErrUnproven
	}
	state, _ := row["hold_state"].Text()
	return &requestHold{"seerr", state, row["quality"].JS(), statuses, row["allowed_at"].JS()}, nil
}

func requestEvents(s *api.Scope, interest media.Row) ([]requestEvent, error) {
	first := interest["first_at"].JS()
	if first == nil {
		first = interest["requested_at"].JS()
	}
	rows, err := scanAll(s, `SELECT id,kind,occurred_at,simulated FROM request_events WHERE title_id=? AND
		(profile_id=? OR (profile_id IS NULL AND occurred_at>=?)) ORDER BY occurred_at,rowid`,
		interest["title_id"].JS(), interest["profile_id"].JS(), first)
	if err != nil {
		return nil, err
	}
	events := make([]requestEvent, 0, len(rows))
	for _, e := range rows {
		events = append(events, requestEvent{e["id"].JS(), e["kind"].JS(), e["occurred_at"].JS(), e["simulated"].Truthy()})
	}
	return events, nil
}

func requestHandback(err error) (bool, error) {
	if errors.Is(err, api.ErrUnproven) {
		return true, nil
	}
	return false, err
}
