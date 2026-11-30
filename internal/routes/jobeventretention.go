package routes

import (
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const jobRetentionPath = "manage/job-event-retention"
const jobRetentionDay = int64(86400000)

type retentionRange struct {
	Min     int64 `json:"min"`
	Max     int64 `json:"max"`
	Default int64 `json:"default"`
}

var jobRetentionLimits = struct {
	RetentionDays  retentionRange `json:"retentionDays"`
	KeepPerJob     retentionRange `json:"keepPerJob"`
	Batch          int64          `json:"batch"`
	PreviewMinutes int64          `json:"previewMinutes"`
	PassMinutes    int64          `json:"passMinutes"`
	BacklogMinutes int64          `json:"backlogMinutes"`
}{retentionRange{7, 3650, 90}, retentionRange{10, 100, 10}, 500, 10, 60, 1}

type retentionCounts struct {
	Events          int64 `json:"events"`
	EligibleEvents  int64 `json:"eligibleEvents"`
	EligibleJobs    int64 `json:"eligibleJobs"`
	ProtectedActive int64 `json:"protectedActive"`
	ProtectedRecent int64 `json:"protectedRecent"`
	ProtectedLatest int64 `json:"protectedLatest"`
}

type retentionProposal struct {
	Days int64 `json:"retentionDays"`
	Keep int64 `json:"keepPerJob"`
}

type retentionPreview struct {
	ID              string            `json:"id"`
	Digest          string            `json:"digest"`
	CreatedAt       int64             `json:"createdAt"`
	ExpiresAt       int64             `json:"expiresAt"`
	BaseRevision    int64             `json:"baseRevision"`
	Change          bool              `json:"change"`
	Proposal        retentionProposal `json:"proposal"`
	Cutoff          int64             `json:"cutoff"`
	Counts          retentionCounts   `json:"counts"`
	Batch           int64             `json:"batch"`
	EstimatedPasses int64             `json:"estimatedPasses"`
	PassMinutes     int64             `json:"passMinutes"`
	BacklogMinutes  int64             `json:"backlogMinutes"`
}

func (c *backgroundControl) retentionRoute() api.Route {
	return api.Route{
		Group: BackgroundWorkGroup, Method: "*", Path: jobRetentionPath + "/*", MatchPath: operatorAPIMethod, Handle: c.retention,
		Tables: []store.Table{
			{Name: "job_event_retention", Columns: []string{"state", "actor_account_id", "message", "confirmed_at", "updated_at", "last_pass_at", "last_pass_deleted", "last_pass_cutoff", "total_deleted"}},
			{Name: "job_event_retention_previews", Columns: []string{"id", "profile_id", "account_id", "retention_days", "keep_per_job", "base_revision", "change", "digest", "created_at", "expires_at", "confirmed_revision"}},
		},
	}
}

func (c *backgroundControl) retention(r *api.Request) (api.Response, error) {
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := slices.DeleteFunc(strings.Split(strings.TrimPrefix(path, jobRetentionPath), "/"), func(s string) bool { return s == "" })
	if len(parts) == 0 && r.HTTP.Method == http.MethodGet {
		status, err := readRetentionStatus(r)
		return api.JSON(status), err
	}
	if r.HTTP.Method != http.MethodGet {
		if err := jobEventRetentionFamily.hit(r, r.Device); err != nil {
			return api.Response{}, err
		}
	}
	if r.HTTP.Method == http.MethodPost {
		switch {
		case len(parts) == 1 && parts[0] == "previews":
			return createRetentionPreview(r)
		case len(parts) == 3 && parts[0] == "previews" && jobID.MatchString(parts[1]) && parts[2] == "confirm":
			return c.confirmRetention(r, parts[1])
		case len(parts) == 1 && parts[0] == "disable":
			return disableRetention(r)
		}
	}
	return api.Response{}, api.Fail(404, "Unknown job event retention endpoint.")
}

func requireRetentionAdmin(s *api.Scope) error {
	return requireJobEventAdmin(s, "Demo profiles cannot manage job event retention. Use a native administrator.")
}

func loadRetentionPolicy(s *api.Scope) (media.Row, error) {
	return firstRow(s, "SELECT * FROM job_event_retention WHERE id=1")
}

func readRetentionStatus(r *api.Request) (*jsjson.Object, error) {
	var out *jsjson.Object
	err := r.Read(func(s *api.Scope) error {
		if err := requireRetentionAdmin(s); err != nil {
			return err
		}
		row, err := loadRetentionPolicy(s)
		if err != nil {
			return err
		}
		state, message, revision := "off", "", any(0)
		days, keep := any(jobRetentionLimits.RetentionDays.Default), any(jobRetentionLimits.KeepPerJob.Default)
		if row != nil {
			state, message, revision = scanText(row, "state"), scanText(row, "message"), row["revision"].JS()
			days, keep = row["retention_days"].JS(), row["keep_per_job"].JS()
		}
		var confirmedAt, confirmedBy any
		if state != "off" {
			confirmedAt = row["confirmed_at"].JS()
			if row["actor_id"].Truthy() {
				person, err := firstRow(s, "SELECT name FROM profiles WHERE id=?", row["actor_id"].JS())
				if err != nil {
					return err
				}
				confirmedBy = person["name"].JS()
			}
		}
		policy := jsjson.NewObject()
		policy.Set("state", state)
		policy.Set("retentionDays", days)
		policy.Set("keepPerJob", keep)
		policy.Set("revision", revision)
		policy.Set("confirmedAt", confirmedAt)
		policy.Set("confirmedBy", confirmedBy)
		policy.Set("confirmedByYou", state != "off" && row["actor_id"].JS() == s.Profile.ID)
		policy.Set("message", message)
		var lastPass any
		if row["last_pass_at"].Truthy() {
			pass := jsjson.NewObject()
			pass.Set("at", row["last_pass_at"].JS())
			pass.Set("deleted", row["last_pass_deleted"].JS())
			pass.Set("outcome", row["last_pass_outcome"].JS())
			pass.Set("cutoff", row["last_pass_cutoff"].JS())
			lastPass = pass
		}
		var events, jobs int64
		if err := s.QueryRow("SELECT (SELECT COUNT(*) FROM background_events),(SELECT COUNT(*) FROM background_jobs)").Scan(&events, &jobs); err != nil {
			return err
		}
		out = jsjson.NewObject()
		out.Set("policy", policy)
		out.Set("lastPass", lastPass)
		total := row["total_deleted"].JS()
		if total == nil {
			total = 0
		}
		out.Set("totalDeleted", total)
		out.Set("counts", struct {
			Events int64 `json:"events"`
			Jobs   int64 `json:"jobs"`
		}{events, jobs})
		out.Set("limits", jobRetentionLimits)
		return nil
	})
	return out, err
}

func measureRetention(s *api.Scope, now, cutoff, keep int64) (retentionCounts, error) {
	var counts retentionCounts
	err := s.QueryRow(`SELECT COUNT(*),
		COALESCE(SUM(finished AND at<?2 AND rn_id>?3 AND rn_row>?3),0),
		COUNT(DISTINCT CASE WHEN finished AND at<?2 AND rn_id>?3 AND rn_row>?3 THEN job_id END),
		COALESCE(SUM(NOT finished),0),
		COALESCE(SUM(finished AND at>=?2),0),
		COALESCE(SUM(finished AND at<?2 AND (rn_id<=?3 OR rn_row<=?3)),0)
		FROM (
			SELECT e.job_id,e.at,(j.state IN ('completed','failed','cancelled') AND j.lease_until<=?1) finished,
				ROW_NUMBER() OVER (PARTITION BY e.job_id ORDER BY e.at DESC,e.id DESC) rn_id,
				ROW_NUMBER() OVER (PARTITION BY e.job_id ORDER BY e.at DESC,e.rowid DESC) rn_row
			FROM background_events e JOIN background_jobs j ON j.id=e.job_id
		)`, now, cutoff, keep).Scan(&counts.Events, &counts.EligibleEvents, &counts.EligibleJobs,
		&counts.ProtectedActive, &counts.ProtectedRecent, &counts.ProtectedLatest)
	return counts, err
}

func checkRetentionProposal(row media.Row, preview *retentionPreview) error {
	revision := retentionRevision(row)
	if revision != preview.BaseRevision {
		return api.Fail(409, "Job event retention settings changed. Review the current settings again.")
	}
	if scanText(row, "state") == "on" && api.Number(row["retention_days"].JS()) == float64(preview.Proposal.Days) &&
		api.Number(row["keep_per_job"].JS()) == float64(preview.Proposal.Keep) {
		return api.Fail(400, "These retention settings are already on.")
	}
	return nil
}

func retentionRevision(row media.Row) int64 {
	if row == nil {
		return 0
	}
	return int64(api.Number(row["revision"].JS()))
}

func createRetentionPreview(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "retentionDays", Check: api.Integer(7, 3650)},
		{Name: "keepPerJob", Check: api.Integer(10, 100)},
		{Name: "expectedRevision", Check: api.Integer(0, 1<<53-1)},
	})
	if err != nil {
		return api.Response{}, err
	}
	preview := retentionPreview{
		ID:           randomID(),
		BaseRevision: int64(api.Number(input.value("expectedRevision"))),
		Proposal:     retentionProposal{int64(api.Number(input.value("retentionDays"))), int64(api.Number(input.value("keepPerJob")))},
		Batch:        jobRetentionLimits.Batch, PassMinutes: jobRetentionLimits.PassMinutes, BacklogMinutes: jobRetentionLimits.BacklogMinutes,
	}
	if err := r.Read(func(s *api.Scope) error {
		if err := requireRetentionAdmin(s); err != nil {
			return err
		}
		row, err := loadRetentionPolicy(s)
		if err != nil {
			return err
		}
		if err := checkRetentionProposal(row, &preview); err != nil {
			return err
		}
		preview.CreatedAt = s.Now()
		preview.ExpiresAt = preview.CreatedAt + jobRetentionLimits.PreviewMinutes*60000
		preview.Cutoff = preview.CreatedAt - preview.Proposal.Days*jobRetentionDay
		preview.Counts, err = measureRetention(s, preview.CreatedAt, preview.Cutoff, preview.Proposal.Keep)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	err = r.Write(func(w *api.Writing) error {
		if err := requireRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := loadRetentionPolicy(&w.Scope)
		if err != nil {
			return err
		}
		if err := checkRetentionProposal(row, &preview); err != nil {
			return err
		}
		preview.Change = scanText(row, "state") == "on"
		digest, err := jsjson.Marshal([]any{"job-event-retention-v1", preview.ID, w.Profile.ID, w.Profile.AccountID,
			preview.BaseRevision, preview.Proposal.Days, preview.Proposal.Keep, preview.ExpiresAt})
		if err != nil {
			return err
		}
		preview.Digest = digestText(string(digest))
		if _, err := w.Exec("DELETE FROM job_event_retention_previews WHERE expires_at<?", preview.CreatedAt-jobRetentionDay); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM job_event_retention_previews WHERE profile_id=? AND confirmed_at IS NULL", w.Profile.ID); err != nil {
			return err
		}
		if _, err := w.Exec("DELETE FROM job_event_retention_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM job_event_retention_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)"); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO job_event_retention_previews
			(id,profile_id,account_id,retention_days,keep_per_job,base_revision,change,digest,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?,?)`, preview.ID, w.Profile.ID, w.Profile.AccountID, preview.Proposal.Days,
			preview.Proposal.Keep, preview.BaseRevision, flag(preview.Change), preview.Digest, preview.CreatedAt, preview.ExpiresAt)
		return err
	})
	preview.EstimatedPasses = (preview.Counts.EligibleEvents + preview.Batch - 1) / preview.Batch
	return api.Response{Status: http.StatusCreated, Body: preview}, err
}

func (c *backgroundControl) confirmRetention(r *api.Request, id string) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "digest", Check: api.Text(api.Matches(reviewedDigest))},
		{Name: "acknowledge", Check: func(value any) (any, bool) { return value, value == true }},
	})
	if err != nil {
		return api.Response{}, err
	}
	replayed := false
	err = r.Write(func(w *api.Writing) error {
		if err := requireRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		review, err := firstRow(w, "SELECT * FROM job_event_retention_previews WHERE id=? AND profile_id=? AND account_id=?", id, w.Profile.ID, w.Profile.AccountID)
		if err != nil {
			return err
		}
		if review == nil {
			return api.Fail(404, "This review is unavailable. Review the settings again.")
		}
		if scanText(review, "digest") != input.text("digest") {
			return api.Fail(409, "This review does not match. Review the settings again.")
		}
		if !review["confirmed_at"].IsNull() {
			replayed = true
			return nil
		}
		now := w.Now()
		if api.Number(review["expires_at"].JS()) <= float64(now) {
			return api.Fail(409, "This review expired. Review the settings again.")
		}
		policy, err := loadRetentionPolicy(&w.Scope)
		if err != nil {
			return err
		}
		revision := retentionRevision(policy)
		if api.Number(review["base_revision"].JS()) != float64(revision) {
			return api.Fail(409, "Job event retention settings changed since this review. Review them again.")
		}
		_, err = w.Exec(`INSERT INTO job_event_retention
			(id,enabled,state,retention_days,keep_per_job,actor_id,actor_account_id,revision,message,confirmed_at,updated_at)
			VALUES (1,1,'on',?,?,?,?,?,'',?,?)
			ON CONFLICT(id) DO UPDATE SET enabled=1,state='on',retention_days=excluded.retention_days,keep_per_job=excluded.keep_per_job,
			  actor_id=excluded.actor_id,actor_account_id=excluded.actor_account_id,revision=excluded.revision,message='',
			  confirmed_at=excluded.confirmed_at,updated_at=excluded.updated_at`,
			review["retention_days"].JS(), review["keep_per_job"].JS(), w.Profile.ID, w.Profile.AccountID, revision+1, now, now)
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE job_event_retention_previews SET confirmed_at=?,confirmed_revision=? WHERE id=?", now, revision+1, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if !replayed && c.worker != nil {
		if wake := c.worker.Timers["job-event-retention"].Wake; wake != nil {
			defer wake()
		}
	}
	status, err := readRetentionStatus(r)
	return api.JSON(struct {
		Status   *jsjson.Object `json:"status"`
		Replayed bool           `json:"replayed"`
	}{status, replayed}), err
}

func disableRetention(r *api.Request) (api.Response, error) {
	if _, err := shaped(r, true, nil); err != nil {
		return api.Response{}, err
	}
	if err := r.Write(func(w *api.Writing) error {
		if err := requireRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		if _, err := w.Exec(`UPDATE job_event_retention SET enabled=0,state='off',actor_id=NULL,actor_account_id=NULL,
			revision=revision+1,message='',updated_at=? WHERE id=1 AND (state<>'off' OR enabled=1)`, w.Now()); err != nil {
			return err
		}
		_, err := w.Exec("DELETE FROM job_event_retention_previews WHERE confirmed_at IS NULL")
		return err
	}); err != nil {
		return api.Response{}, err
	}
	status, err := readRetentionStatus(r)
	return api.JSON(status), err
}
