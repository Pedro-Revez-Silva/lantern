package routes

import (
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const recordingRetentionPath = "manage/recording-retention"

var recordingRetentionTables = []store.Table{
	{Name: "recording_retention_policy", Columns: []string{"state", "revision", "basis", "owners", "owner_fingerprint", "storage", "hide_revision"}},
	{Name: "recording_retention_policy_events", Columns: []string{"id", "revision", "state"}},
	{Name: "recording_retention_policy_previews", Columns: []string{"id", "base_revision", "digest", "expires_at"}},
	{Name: "recording_retention_worker", Columns: []string{"policy_revision", "lease_owner", "lease_until", "next_pass_at", "last_pass_at"}},
	{Name: "recording_retention_proposals", Columns: []string{"id", "pass_id", "state", "created_at"}},
	{Name: "recording_retention_proposal_items", Columns: []string{"proposal_id", "ordinal", "recording_id", "state"}},
	{Name: "recording_retention_decisions", Columns: []string{"policy_revision", "recording_id", "kind", "ref"}},
	{Name: "recording_retention_reviews", Columns: []string{"id", "kind", "state", "lifecycle_review_id", "operation_id"}},
	{Name: "recording_retention_audit", Columns: []string{"id", "policy_revision", "operation_id"}},
	{Name: "recording_purge_progress", Columns: []string{"state"}},
	{Name: "recording_purge_return_progress", Columns: []string{"state"}},
	{Name: "recording_purge_claims", Columns: []string{"claim_id", "owner"}},
}

func retentionAdmin(s *api.Scope) error {
	return cleanupAdministrator(s, recordingRetentionRefusal)
}

func (c *recordingCleanup) retentionRoute() api.Route {
	return api.Route{Group: RecordingCleanupGroup, Method: "*", Path: recordingRetentionPath + "/*",
		NotReady: "recording cleanup awaits review", StartupOnly: true, Tables: recordingRetentionTables, Handle: c.retention}
}

func (c *recordingCleanup) retention(r *api.Request) (response api.Response, err error) {
	method := r.HTTP.Method
	key, limit := "recording-retention:write:", 20
	if method == http.MethodGet {
		key, limit = "recording-retention:read:", 120
	}
	if err := r.RateLimit(key+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	defer func() {
		_ = c.pauseRetention(r.Context(), r.Kernel())
		if err == nil {
			response.CacheControl = "private, no-store"
			err = r.Read(retentionAdmin)
		}
	}()
	if err := r.Read(retentionAdmin); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(strings.TrimPrefix(path, recordingRetentionPath+"/"), "/")
	switch method {
	case http.MethodGet:
		return c.retentionRead(r, parts)
	case http.MethodPost:
		if strings.Trim(r.HTTP.URL.RawQuery, "&") != "" {
			return api.Response{}, api.Fail(400, "Recording retention writes take no query parameters.")
		}
		return c.retentionPost(r, parts)
	default:
		return api.Response{}, api.Fail(404, "Unknown recording retention endpoint.")
	}
}

func retentionCursor(query string, allowed bool) (string, bool, error) {
	params := slices.DeleteFunc(strings.Split(query, "&"), func(s string) bool { return s == "" })
	if len(params) == 0 {
		return "", false, nil
	}
	fail := api.Fail(400, "Check the recording retention request.")
	if !allowed || len(params) != 1 {
		return "", false, fail
	}
	name, value, found := strings.Cut(params[0], "=")
	decodedName, nameErr := url.QueryUnescape(name)
	value, valueErr := url.QueryUnescape(value)
	if !found || nameErr != nil || valueErr != nil || decodedName != "cursor" || !retentionOwnerID.MatchString(value) {
		return "", false, fail
	}
	return value, true, nil
}

func (c *recordingCleanup) retentionRead(r *api.Request, parts []string) (api.Response, error) {
	browse := len(parts) == 1 && (parts[0] == "owners" || parts[0] == "proposals") ||
		len(parts) == 2 && parts[0] == "proposals" && fileeffects.ValidID(parts[1])
	cursor, hasCursor, err := retentionCursor(r.HTTP.URL.RawQuery, browse)
	if err != nil {
		return api.Response{}, err
	}
	switch {
	case len(parts) == 1 && parts[0] == "status":
		return c.retentionStatus(r)
	case len(parts) == 1 && parts[0] == "owners":
		return listRetentionOwners(r, cursor)
	case len(parts) == 1 && parts[0] == "proposals":
		return listRetentionProposals(r, cursor, hasCursor)
	case len(parts) == 2 && parts[0] == "proposals" && fileeffects.ValidID(parts[1]):
		return c.retentionProposalDetail(r, parts[1], cursor, hasCursor)
	case len(parts) == 2 && parts[0] == "policy-previews" && fileeffects.ValidID(parts[1]):
		return retentionPolicyReviewByID(r, parts[1])
	case len(parts) == 2 && parts[0] == "reviews" && fileeffects.ValidID(parts[1]):
		return c.retentionReviewByID(r, parts[1])
	default:
		return api.Response{}, api.Fail(404, "Unknown recording retention endpoint.")
	}
}

func (c *recordingCleanup) retentionPost(r *api.Request, parts []string) (api.Response, error) {
	var run func(any) (api.Response, error)
	switch {
	case len(parts) == 1 && parts[0] == "policy-previews":
		run = func(value any) (api.Response, error) { return c.previewRetentionPolicy(r, value) }
	case len(parts) == 1 && parts[0] == "review-previews":
		run = func(value any) (api.Response, error) { return c.previewRetentionReview(r, value) }
	case len(parts) == 3 && fileeffects.ValidID(parts[1]):
		switch {
		case parts[0] == "policy-previews" && parts[2] == "confirm":
			run = func(value any) (api.Response, error) { return c.confirmRetentionPolicy(r, parts[1], value) }
		case parts[0] == "review-previews" && parts[2] == "confirm":
			run = func(value any) (api.Response, error) { return c.confirmRetentionReview(r, parts[1], value) }
		case parts[0] == "proposals" && parts[2] == "dismiss":
			run = func(value any) (api.Response, error) { return dismissRetentionProposal(r, parts[1], value) }
		}
	}
	if run == nil {
		return api.Response{}, api.Fail(404, "Unknown recording retention endpoint.")
	}
	value, err := r.ReadStrictJSON(recordingCleanupFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(retentionAdmin); err != nil {
		return api.Response{}, err
	}
	return run(value)
}

func (c *recordingCleanup) retentionStatus(r *api.Request) (api.Response, error) {
	if err := c.pauseRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.settleUnownedAttempts(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	var result any
	err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		policy, err := retentionStoredPolicy(s)
		if err != nil {
			return err
		}
		view, err := retentionPolicyDTO(s, policy)
		if err != nil {
			return err
		}
		reasons, err := c.retentionPrerequisites(s)
		if err != nil {
			return err
		}
		w, err := retentionWorkerRow(s)
		if err != nil {
			return err
		}
		pending, err := retentionPending(s, policy.Revision)
		if err != nil {
			return err
		}
		var last any
		if w["last_pass_at"].JS() != nil {
			last = struct {
				At       any `json:"at"`
				Outcome  any `json:"outcome"`
				Examined any `json:"examined"`
				Proposed any `json:"proposed"`
				Hidden   any `json:"hidden"`
				Refused  any `json:"refused"`
			}{w["last_pass_at"].JS(), w["last_outcome"].JS(), w["last_examined"].JS(),
				w["last_proposed"].JS(), w["last_hidden"].JS(), w["last_refused"].JS()}
		}
		var next any
		if policy.State == "active" && w["next_pass_at"].Truthy() {
			next = w["next_pass_at"].JS()
		}
		result = struct {
			Policy        any                  `json:"policy"`
			Prerequisites []string             `json:"prerequisites"`
			Last          any                  `json:"lastPass"`
			Next          any                  `json:"nextPassAt"`
			Pending       retentionPendingView `json:"pending"`
			Explanation   string               `json:"explanation"`
		}{view, reasons, last, next, pending, retentionExplanation}
		return nil
	})
	return api.JSON(result), err
}

type retentionPendingView struct {
	Proposals int  `json:"proposals"`
	Items     int  `json:"items"`
	Capped    bool `json:"capped"`
}

func retentionPending(q recordingQueries, revision int64) (retentionPendingView, error) {
	out := retentionPendingView{}
	err := q.QueryRow(`SELECT COUNT(DISTINCT p.id),COUNT(i.recording_id) FROM recording_retention_proposals p
		JOIN recording_retention_proposal_items i ON i.proposal_id=p.id
		WHERE p.policy_revision=? AND p.state='pending' AND i.state='pending'`, revision).Scan(&out.Proposals, &out.Items)
	out.Capped = out.Items >= 256
	return out, err
}

func listRetentionOwners(r *api.Request, cursor string) (api.Response, error) {
	var result any
	err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		rows, err := scanRows(s, `SELECT p.id,p.name,a.name account_name FROM profiles p JOIN accounts a ON a.id=p.account_id
			WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' AND p.id>? ORDER BY p.id LIMIT 51`, cursor)
		if err != nil {
			return err
		}
		items := []retentionOwnerView{}
		for _, row := range rows[:min(50, len(rows))] {
			items = append(items, retentionOwnerDTO(scanText(row, "id"), row))
		}
		var next any
		if len(rows) > 50 {
			next = items[49].ID
		}
		result = struct {
			Owners []retentionOwnerView `json:"owners"`
			Next   any                  `json:"nextCursor"`
		}{items, next}
		return nil
	})
	return api.JSON(result), err
}

func retentionPolicyReviewByID(r *api.Request, id string) (api.Response, error) {
	var result any
	err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		row, err := retentionPolicyPreviewRow(s, id)
		if err != nil {
			return err
		}
		view, err := retentionPolicyReviewView(s, row)
		confirmed := row["confirmed_at"].JS() != nil
		result = struct {
			Review    any  `json:"review"`
			Confirmed bool `json:"confirmed"`
			Applied   any  `json:"appliedRevision"`
			Expired   bool `json:"expired"`
		}{view, confirmed, row["applied_revision"].JS(), !confirmed && api.Number(row["expires_at"].JS()) <= float64(s.Now())}
		return err
	})
	return api.JSON(result), err
}

type retentionProposalView struct {
	ID             any  `json:"id"`
	PolicyRevision any  `json:"policyRevision"`
	Basis          any  `json:"basis"`
	Created        any  `json:"createdAt"`
	State          any  `json:"state"`
	Items          any  `json:"items"`
	Undecided      int  `json:"undecided"`
	Superseded     bool `json:"superseded"`
}

var retentionProposalCursor = regexp.MustCompile(`^([0-9]{1,16})-([a-f0-9]{32})$`)
var retentionItemCursor = regexp.MustCompile(`^[0-9]{1,4}$`)

func rawRetentionProposal(q recordingQueries, id string) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM recording_retention_proposals WHERE id=?", id)
	if err == nil && row == nil {
		err = api.Fail(404, "This proposal is unavailable.")
	}
	return row, err
}

func retentionProposalDTO(q recordingQueries, row media.Row, revision int64) (retentionProposalView, error) {
	var undecided int
	err := q.QueryRow("SELECT COUNT(*) FROM recording_retention_proposal_items WHERE proposal_id=? AND state='pending'", row["id"].JS()).Scan(&undecided)
	return retentionProposalView{row["id"].JS(), row["policy_revision"].JS(), row["basis"].JS(), row["created_at"].JS(), row["state"].JS(), row["items"].JS(),
		undecided, int64(api.Number(row["policy_revision"].JS())) != revision}, err
}

func listRetentionProposals(r *api.Request, cursor string, hasCursor bool) (api.Response, error) {
	match := retentionProposalCursor.FindStringSubmatch(cursor)
	if hasCursor && match == nil {
		return api.Response{}, api.Fail(400, "Check the proposal page.")
	}
	sql := "SELECT * FROM recording_retention_proposals "
	var args []any
	if hasCursor {
		stamp, _ := strconv.ParseInt(match[1], 10, 64)
		args = []any{stamp, stamp, match[2]}
		sql += "WHERE created_at<? OR (created_at=? AND id<?) "
	}
	sql += "ORDER BY created_at DESC,id DESC LIMIT 11"
	var result any
	err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		policy, err := retentionStoredPolicy(s)
		if err != nil {
			return err
		}
		rows, err := scanRows(s, sql, args...)
		if err != nil {
			return err
		}
		views := []retentionProposalView{}
		for _, row := range rows[:min(10, len(rows))] {
			view, err := retentionProposalDTO(s, row, policy.Revision)
			if err != nil {
				return err
			}
			views = append(views, view)
		}
		var next any
		if len(rows) > 10 {
			next = fmt.Sprintf("%d-%s", int64(api.Number(rows[9]["created_at"].JS())), scanText(rows[9], "id"))
		}
		result = struct {
			Proposals []retentionProposalView `json:"proposals"`
			Next      any                     `json:"nextCursor"`
		}{views, next}
		return nil
	})
	return api.JSON(result), err
}

type retentionItemView struct {
	ID       any      `json:"recordingId"`
	Title    string   `json:"title"`
	Owner    string   `json:"ownerName"`
	State    any      `json:"state"`
	Media    string   `json:"media"`
	Revision int64    `json:"revision"`
	Eligible bool     `json:"eligible"`
	Reasons  []string `json:"reasons"`
}

func (c *recordingCleanup) retentionProposalDetail(r *api.Request, id, cursor string, hasCursor bool) (api.Response, error) {
	after := int64(-1)
	if hasCursor {
		if !retentionItemCursor.MatchString(cursor) {
			return api.Response{}, api.Fail(400, "Check the proposal page.")
		}
		after, _ = strconv.ParseInt(cursor, 10, 64)
	}
	var answer any
	err := r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		proposal, err := rawRetentionProposal(s, id)
		if err != nil {
			return err
		}
		policy, err := retentionStoredPolicy(s)
		if err != nil {
			return err
		}
		view, err := retentionProposalDTO(s, proposal, policy.Revision)
		if err != nil {
			return err
		}
		rows, err := scanRows(s, "SELECT * FROM recording_retention_proposal_items WHERE proposal_id=? AND ordinal>? ORDER BY ordinal LIMIT 21", id, after)
		if err != nil {
			return err
		}
		items := []retentionItemView{}
		for _, row := range rows[:min(20, len(rows))] {
			item, err := c.retentionProposalItem(s, policy, view.Superseded, row)
			if err != nil {
				return err
			}
			items = append(items, item)
		}
		var next any
		if len(rows) > 20 {
			next = strconv.FormatInt(int64(api.Number(rows[19]["ordinal"].JS())), 10)
		}
		answer = struct {
			Proposal retentionProposalView `json:"proposal"`
			Items    []retentionItemView   `json:"items"`
			Next     any                   `json:"nextCursor"`
		}{view, items, next}
		return nil
	})
	return api.JSON(answer), err
}

func (c *recordingCleanup) retentionProposalItem(s *api.Scope, policy recordingRetentionPolicy, superseded bool, row media.Row) (retentionItemView, error) {
	id := scanText(row, "recording_id")
	result := retentionItemView{ID: id, Title: "Unavailable recording", Owner: "Unavailable profile", State: row["state"].JS(),
		Media: "available", Revision: -1, Reasons: []string{}}
	recording, err := firstRow(s, "SELECT * FROM dvr_recordings WHERE id=?", id)
	if err != nil {
		return result, err
	}
	if media, err := lifecycleAvailability(s, id); err == nil {
		result.Media, result.Revision = media.State, media.Revision
	}
	if superseded || policy.State != "active" {
		result.Reasons = append(result.Reasons, "policy-changed")
	}
	if recording == nil {
		result.Reasons = append(result.Reasons, "not-available")
	} else {
		result.Title = cleanupText(recording["title"].JS())
		if result.State == "pending" {
			_, reasons, err := c.inspectRetention(s, policy, recording, true, false)
			if err != nil {
				return result, err
			}
			for _, reason := range reasons {
				if !slices.Contains(result.Reasons, reason) {
					result.Reasons = append(result.Reasons, reason)
				}
			}
		} else {
			result.Reasons = append(result.Reasons, "decided")
		}
	}
	owner, err := retentionOwner(s, scanText(row, "owner_id"))
	result.Owner = retentionOwnerDTO("", owner).Name
	result.Eligible = result.State == "pending" && len(result.Reasons) == 0
	return result, err
}

func parseRetentionDismissal(value any) ([]string, error) {
	obj, ok := value.(*jsjson.Object)
	refuse := api.Fail(400, recordingRetentionFields)
	if !ok || cleanupField(obj, "acknowledge") != true {
		return nil, refuse
	}
	if obj.Len() == 1 {
		return nil, nil
	}
	input, ok := cleanupField(obj, "items").([]any)
	if !ok || obj.Len() != 2 || len(input) == 0 || len(input) > 64 {
		return nil, refuse
	}
	ids := make([]string, 0, len(input))
	for _, entry := range input {
		id, ok := cleanupIdentity(entry)
		if !ok {
			return nil, refuse
		}
		ids = append(ids, id)
	}
	for i, id := range ids {
		if slices.Contains(ids[:i], id) {
			return nil, api.Fail(400, "Choose each recording only once.")
		}
	}
	return ids, nil
}

func dismissRetentionProposal(r *api.Request, id string, input any) (api.Response, error) {
	chosen, err := parseRetentionDismissal(input)
	if err != nil {
		return api.Response{}, err
	}
	dismissed := 0
	if err := r.Write(func(w *api.Writing) error {
		if err := retentionAdmin(&w.Scope); err != nil {
			return err
		}
		proposal, err := rawRetentionProposal(w, id)
		if err != nil {
			return err
		}
		revision := int64(api.Number(proposal["policy_revision"].JS()))
		if len(chosen) == 0 {
			rows, err := scanRows(w, "SELECT recording_id FROM recording_retention_proposal_items WHERE proposal_id=? AND state='pending' ORDER BY ordinal", id)
			if err != nil {
				return err
			}
			for _, row := range rows {
				chosen = append(chosen, scanText(row, "recording_id"))
			}
		}
		for _, recording := range chosen {
			row, err := firstRow(w, "SELECT state FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=?", id, recording)
			if err != nil {
				return err
			}
			if row == nil {
				return api.Fail(404, "This proposal item is unavailable.")
			}
			if scanText(row, "state") != "pending" {
				continue
			}
			at := w.Now()
			if _, err := w.Exec("UPDATE recording_retention_proposal_items SET state='dismissed',updated_at=? WHERE proposal_id=? AND recording_id=? AND state='pending'", at, id, recording); err != nil {
				return err
			}
			if err := writeRetentionDecision(w, revision, recording, "dismissed", id, at); err != nil {
				return err
			}
			if err := writeRetentionAudit(w, "dismissed", revision, nil, id, recording, nil, w.Profile.ID); err != nil {
				return err
			}
			dismissed++
		}
		return closeRetentionProposal(w, id)
	}); err != nil {
		return api.Response{}, err
	}
	var view retentionProposalView
	err = r.Read(func(s *api.Scope) error {
		if err := retentionAdmin(s); err != nil {
			return err
		}
		policy, err := retentionStoredPolicy(s)
		if err != nil {
			return err
		}
		row, err := rawRetentionProposal(s, id)
		if err != nil {
			return err
		}
		view, err = retentionProposalDTO(s, row, policy.Revision)
		return err
	})
	return api.JSON(struct {
		Proposal  retentionProposalView `json:"proposal"`
		Dismissed int                   `json:"dismissed"`
		Replayed  bool                  `json:"replayed"`
	}{view, dismissed, dismissed == 0}), err
}

func closeRetentionProposal(w *api.Writing, id string) error {
	_, err := w.Exec(`UPDATE recording_retention_proposals SET
		state=CASE WHEN EXISTS (SELECT 1 FROM recording_retention_proposal_items WHERE proposal_id=? AND state='hidden') THEN 'closed' ELSE 'dismissed' END,updated_at=?
		WHERE id=? AND state='pending' AND NOT EXISTS (SELECT 1 FROM recording_retention_proposal_items WHERE proposal_id=? AND state='pending')`, id, w.Now(), id, id)
	return err
}

func writeRetentionDecision(w *api.Writing, revision int64, recording, kind, ref string, at int64) error {
	_, err := w.Exec(`INSERT INTO recording_retention_decisions VALUES (?,?,?,?,?)
		ON CONFLICT(policy_revision,recording_id) DO UPDATE SET kind=excluded.kind,ref=excluded.ref,at=excluded.at`, revision, recording, kind, ref, at)
	return err
}

func writeRetentionAudit(w *api.Writing, kind string, revision int64, review, proposal, recording, operation, profile any) error {
	_, err := w.Exec("INSERT INTO recording_retention_audit VALUES (?,?,?,?,?,?,?,?,?)", newID(), w.Now(), kind, revision, review, proposal, recording, operation, profile)
	return err
}
