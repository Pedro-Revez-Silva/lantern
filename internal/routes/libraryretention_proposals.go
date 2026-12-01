package routes

import (
	"fmt"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

var libraryRetentionProposalCursor = regexp.MustCompile(`^(\d{1,16})-([a-f0-9]{32})$`)
var libraryRetentionItemCursor = regexp.MustCompile(`^\d{1,4}$`)

func libraryRetentionStrings(list []string) []any {
	values := make([]any, len(list))
	for i, value := range list {
		values[i] = value
	}
	return values
}

func libraryRetentionProposalRow(q recordingQueries, id string) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM library_retention_proposals WHERE id=?", id)
	if row == nil && err == nil {
		err = api.Fail(404, "This proposal is unavailable.")
	}
	return row, err
}

func (c *libraryCleanup) retentionProposalDTO(q recordingQueries, row media.Row, current int64) (*jsjson.Object, error) {
	count, err := firstRow(q, "SELECT COUNT(*) n FROM library_retention_proposal_items WHERE proposal_id=? AND state='pending'", row["id"].JS())
	if err != nil {
		return nil, err
	}
	return retentionObject("id", row["id"].JS(), "policyRevision", row["policy_revision"].JS(), "libraryId", row["library_id"].JS(),
		"libraryName", c.retentionLibraryName(scanText(row, "library_id")), "createdAt", row["created_at"].JS(), "state", row["state"].JS(),
		"items", row["items"].JS(), "undecided", count["n"].JS(), "superseded", retentionNumber(row, "policy_revision") != current), nil
}

func (c *libraryCleanup) retentionProposals(r *api.Request, cursor string) (api.Response, error) {
	const page = 10
	query := "SELECT * FROM library_retention_proposals ORDER BY created_at DESC,id DESC LIMIT ?"
	args := []any{page + 1}
	if cursor != "" {
		match := libraryRetentionProposalCursor.FindStringSubmatch(cursor)
		if match == nil {
			return api.Response{}, api.Fail(400, "Check the proposal page.")
		}
		at, _ := strconv.ParseFloat(match[1], 64)
		query = "SELECT * FROM library_retention_proposals WHERE (created_at<?) OR (created_at=? AND id<?) ORDER BY created_at DESC,id DESC LIMIT ?"
		args = []any{at, at, match[2], page + 1}
	}
	items := []*jsjson.Object{}
	var next any
	err := r.Read(func(s *api.Scope) error {
		policy, err := libraryRetentionRow(s)
		if err != nil {
			return err
		}
		rows, err := scanRows(s, query, args...)
		if err != nil {
			return err
		}
		for _, row := range rows[:min(page, len(rows))] {
			dto, err := c.retentionProposalDTO(s, row, policyRevision(policy))
			if err != nil {
				return err
			}
			items = append(items, dto)
		}
		if len(rows) > page {
			next = fmt.Sprintf("%d-%s", retentionNumber(rows[page-1], "created_at"), scanText(rows[page-1], "id"))
		}
		return nil
	})
	return api.JSON(retentionObject("proposals", items, "nextCursor", next)), err
}

func (c *libraryCleanup) retentionProposal(r *api.Request, id, cursor string) (api.Response, error) {
	const page = 20
	ordinal := -1
	if cursor != "" {
		if !libraryRetentionItemCursor.MatchString(cursor) {
			return api.Response{}, api.Fail(400, "Check the proposal page.")
		}
		ordinal, _ = strconv.Atoi(cursor)
	}
	var reply any
	err := r.Read(func(s *api.Scope) error {
		proposal, err := libraryRetentionProposalRow(s, id)
		if err != nil {
			return err
		}
		policy, err := libraryRetentionRow(s)
		if err != nil {
			return err
		}
		rows, err := scanRows(s, "SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND ordinal>? ORDER BY ordinal LIMIT ?", id, ordinal, page+1)
		if err != nil {
			return err
		}
		items := []*jsjson.Object{}
		var next any
		for _, row := range rows[:min(page, len(rows))] {
			view, err := c.retentionProposalItem(s, proposal, policy, row)
			if err != nil {
				return err
			}
			items = append(items, view)
		}
		if len(rows) > page {
			next = strconv.FormatInt(retentionNumber(rows[page-1], "ordinal"), 10)
		}
		view, err := c.retentionProposalDTO(s, proposal, policyRevision(policy))
		if err != nil {
			return err
		}
		reply = retentionObject("proposal", view, "items", items, "nextCursor", next)
		return nil
	})
	return api.JSON(reply), err
}

func (c *libraryCleanup) retentionProposalItem(s *api.Scope, proposal, policy, item media.Row) (*jsjson.Object, error) {
	files, err := libraryRetentionList(item, "file_ids")
	if err != nil {
		return nil, err
	}
	id, state := scanText(item, "group_id"), scanText(item, "state")
	titles, reasons := []string{}, []string{}
	profiles := 0
	evidence := scanText(item, "evidence")
	if policyRevision(policy) != retentionNumber(proposal, "policy_revision") || policyState(policy) != "active" {
		reasons = append(reasons, "policy-changed")
	}
	file, err := libraryRetentionFile(s, id)
	if err != nil {
		return nil, err
	}
	if file.data == nil {
		reasons = append(reasons, "not-available")
	} else {
		found, err := c.inspectRetention(s, policy, file, s.Now(), libraryRetentionInspectOptions{claims: true})
		if err != nil {
			return nil, err
		}
		evidence, profiles, titles = found.snapshot.Evidence, found.snapshot.Profiles, found.snapshot.Titles
		if state == "pending" {
			reasons = append(reasons, found.reasons...)
			if !slices.Equal(found.snapshot.FileIDs, files) {
				reasons = append(reasons, "shared-identity")
			}
		} else {
			reasons = append(reasons, "decided")
		}
	}
	var operation any
	if review := item["review_id"].JS(); review != nil {
		row, err := firstRow(s, "SELECT operation_id FROM library_retention_reviews WHERE id=?", review)
		if err != nil {
			return nil, err
		}
		operation = row["operation_id"].JS()
	}
	return retentionObject("groupId", id, "fileIds", files, "titles", titles, "state", state, "evidence", evidence, "profiles", profiles,
		"eligible", state == "pending" && len(reasons) == 0, "reasons", retentionUnique(reasons), "operationId", operation), nil
}

func libraryRetentionDismissal(value any) ([]string, error) {
	bad := api.Fail(400, libraryRetentionFields)
	obj, ok := value.(*jsjson.Object)
	if !ok || (obj.Len() != 1 && obj.Len() != 2) || cleanupField(obj, "acknowledge") != true {
		return nil, bad
	}
	if obj.Len() == 1 {
		return nil, nil
	}
	items, ok := cleanupField(obj, "items").([]any)
	if !ok || len(items) == 0 || len(items) > 64 {
		return nil, bad
	}
	result := []string{}
	for _, item := range items {
		id, ok := item.(string)
		if !ok || !quarantineFileID.MatchString(id) {
			return nil, bad
		}
		if slices.Contains(result, id) {
			return nil, api.Fail(400, "Choose each proposed file only once.")
		}
		result = append(result, id)
	}
	return result, nil
}

func (c *libraryCleanup) dismissRetentionProposal(r *api.Request, id string, value any) (api.Response, error) {
	selected, err := libraryRetentionDismissal(value)
	if err != nil {
		return api.Response{}, err
	}
	dismissed := 0
	err = r.Write(func(w *api.Writing) error {
		if err := libraryRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		proposal, err := libraryRetentionProposalRow(w, id)
		if err != nil {
			return err
		}
		rows, err := retentionDismissItems(w, id, selected)
		if err != nil {
			return err
		}
		revision := retentionNumber(proposal, "policy_revision")
		for _, row := range rows {
			if scanText(row, "state") != "pending" {
				continue
			}
			files, err := libraryRetentionList(row, "file_ids")
			if err != nil {
				return err
			}
			args := libraryRetentionStrings(files)
			busy, err := cleanupExists(w, "SELECT 1 FROM library_retention_decisions WHERE policy_revision=? AND kind='attempted' AND file_id IN ("+consolidationMarks(args)+") LIMIT 1", append([]any{revision}, args...)...)
			if err != nil {
				return err
			}
			if busy {
				return api.Fail(409, "A move of one of these files is being confirmed. Check its review first.")
			}
			group := scanText(row, "group_id")
			if _, err := w.Exec("UPDATE library_retention_proposal_items SET state='dismissed',updated_at=? WHERE proposal_id=? AND group_id=? AND state='pending'", w.Now(), id, group); err != nil {
				return err
			}
			if err := writeLibraryRetentionDecision(w, revision, files, "dismissed", id); err != nil {
				return err
			}
			if err := writeLibraryRetentionAudit(w, "dismissed", revision, nil, id, group, nil, w.Profile.ID); err != nil {
				return err
			}
			dismissed++
		}
		return closeLibraryRetentionProposal(w, id)
	})
	if err != nil {
		return api.Response{}, err
	}
	var reply any
	err = r.Read(func(s *api.Scope) error {
		proposal, err := libraryRetentionProposalRow(s, id)
		if err != nil {
			return err
		}
		policy, err := libraryRetentionRow(s)
		if err != nil {
			return err
		}
		dto, err := c.retentionProposalDTO(s, proposal, policyRevision(policy))
		if err != nil {
			return err
		}
		reply = retentionObject("proposal", dto, "dismissed", dismissed, "replayed", dismissed == 0)
		return nil
	})
	return api.JSON(reply), err
}

func retentionDismissItems(q recordingQueries, proposal string, selected []string) ([]media.Row, error) {
	if len(selected) == 0 {
		return scanRows(q, "SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND state='pending' ORDER BY ordinal", proposal)
	}
	rows := []media.Row{}
	for _, id := range selected {
		row, err := firstRow(q, "SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND group_id=?", proposal, id)
		if err != nil {
			return nil, err
		}
		if row == nil {
			return nil, api.Fail(404, "This proposal item is unavailable.")
		}
		rows = append(rows, row)
	}
	return rows, nil
}

func writeLibraryRetentionDecision(w *api.Writing, revision int64, files []string, kind, ref string) error {
	for _, file := range files {
		if _, err := w.Exec(`INSERT INTO library_retention_decisions VALUES (?,?,?,?,?)
			ON CONFLICT(policy_revision,file_id) DO UPDATE SET kind=excluded.kind,ref=excluded.ref,at=excluded.at`, revision, file, kind, ref, w.Now()); err != nil {
			return err
		}
	}
	return nil
}

func writeLibraryRetentionAudit(w *api.Writing, kind string, revision int64, review, proposal, group, operation, profile any) error {
	_, err := w.Exec("INSERT INTO library_retention_audit VALUES (?,?,?,?,?,?,?,?,?)", newID(), w.Now(), kind, revision, review, proposal, group, operation, profile)
	return err
}

func closeLibraryRetentionProposal(w *api.Writing, proposal string) error {
	_, err := w.Exec(`UPDATE library_retention_proposals SET state=CASE WHEN EXISTS (SELECT 1 FROM library_retention_proposal_items
		WHERE proposal_id=? AND state='quarantined') THEN 'closed' ELSE 'dismissed' END,updated_at=?
		WHERE id=? AND state='pending' AND NOT EXISTS (SELECT 1 FROM library_retention_proposal_items WHERE proposal_id=? AND state='pending')`, proposal, w.Now(), proposal, proposal)
	return err
}
