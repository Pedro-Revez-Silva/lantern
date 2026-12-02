package routes

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const libraryRetentionMoveExplanation = "Move only these reviewed library files to private recovery storage, exactly like a reviewed library recovery move. Nothing is deleted: catalogue rows, history, progress, version labels and provenance are kept, and recovery to the exact original location is a separate review. Everyone loses playback of these files until then."

var libraryRetentionReasonText = map[string]string{
	"policy-changed":      "The retention policy changed after this proposal.",
	"not-in-scope":        "Its library is not selected in the policy.",
	"not-available":       "The file is not currently available in its library.",
	"sample":              "Sample media is never eligible.",
	"download-owned":      "A download client owns this payload or a link to it.",
	"shared-identity":     "Its bytes are shared with media outside this library or outside the library.",
	"identity-unverified": "Lantern could not verify this file’s physical identity.",
	"unknown-links":       "The file has links Lantern has not catalogued.",
	"group-too-large":     "Its linked catalogue files exceed one reviewed batch.",
	"joined-part":         "It is a reviewed part of a joined episode; single parts never move.",
	"range-unsupported":   "Its reviewed episode ranges could not be verified.",
	"pending-work":        "A download, import, upgrade, binding, range or parts review is pending.",
	"reconcile-required":  "Its recovery storage needs reconciliation first.",
	"kept":                "A permanent keep protects it.",
	"protection-unknown":  "Lantern could not confirm its protection.",
	"in-use":              "A player, scan, import, conversion or unresolved owner is using it.",
	"recent-activity":     "Someone watched it in the last 24 hours.",
	"activity-unreadable": "Viewing activity for it is unreadable or in the future.",
	"wanted":              "A profile has it on a watchlist or favourites.",
	"no-participants":     "No enabled profile can see it, so completion cannot be established.",
	"scope-overflow":      "There are more enabled profiles than retention can evaluate.",
	"not-completed":       "Not every profile who can see it completed it (no valid completed history).",
	"history-ambiguous":   "Some history cannot be attributed to this exact file or was imported.",
	"too-recent":          "A completion is newer than the retention period.",
	"decided":             "It was already decided under this policy revision.",
}

func retentionUnique(values []string) []string {
	result := []string{}
	for _, value := range values {
		if !slices.Contains(result, value) {
			result = append(result, value)
		}
	}
	return result
}

func libraryRetentionMoveRefusal(reasons []string) error {
	lines := []string{}
	for _, reason := range retentionUnique(reasons) {
		lines = append(lines, libraryRetentionReasonText[reason])
	}
	return api.Fail(409, "These files cannot be moved by retention now. "+strings.Join(lines, " ")+" Nothing was changed.")
}

type libraryRetentionBinding struct {
	profile, account, proposal, review, preview string
	revision                                    int64
	snapshots                                   []libraryRetentionSnapshot
}

func (c *libraryCleanup) libraryRetentionGuard(s *api.Scope, binding libraryRetentionBinding) error {
	if err := libraryRetentionAdmin(s); err != nil {
		return err
	}
	if s.Profile.ID != binding.profile || s.Profile.AccountID != binding.account {
		return api.Fail(409, "The active profile changed.")
	}
	policy, err := c.activeRetention(s, binding.revision)
	if err != nil {
		return err
	}
	proposal, err := firstRow(s, "SELECT * FROM library_retention_proposals WHERE id=?", binding.proposal)
	if err != nil {
		return err
	}
	if scanText(proposal, "state") != "pending" || retentionNumber(proposal, "policy_revision") != binding.revision {
		return api.Fail(409, "This proposal changed. Review the current state again. Nothing was changed.")
	}
	for _, snap := range binding.snapshots {
		item, err := firstRow(s, "SELECT state FROM library_retention_proposal_items WHERE proposal_id=? AND group_id=?", binding.proposal, snap.GroupID)
		if err != nil {
			return err
		}
		if scanText(item, "state") != "pending" {
			return api.Fail(409, "A file group in this review was already decided. Nothing was changed.")
		}
	}
	kind, ref := "proposed", binding.proposal
	if binding.review != "" {
		row, err := firstRow(s, "SELECT state FROM library_retention_reviews WHERE id=?", binding.review)
		if err != nil {
			return err
		}
		switch scanText(row, "state") {
		case "attempting":
			kind, ref = "attempted", binding.review
		case "ready":
		default:
			return api.Fail(409, "This retention review is no longer current. Nothing was changed.")
		}
	}
	for _, snap := range binding.snapshots {
		file, err := libraryRetentionFile(s, snap.GroupID)
		if err != nil {
			return err
		}
		if file.data == nil {
			return api.Fail(409, "This file changed. Review again.")
		}
		found, err := c.inspectRetention(s, policy, file, s.Now(), libraryRetentionInspectOptions{attempt: binding.preview})
		if err != nil {
			return err
		}
		if len(found.reasons) > 0 {
			return libraryRetentionMoveRefusal(found.reasons)
		}
		if !equalLibraryRetentionSnapshot(found.snapshot, snap) {
			return api.Fail(409, "These files, their history or their protection changed. Review again. Nothing was changed.")
		}
		if err := checkLibraryRetentionDecisions(s, binding.revision, snap.FileIDs, kind, ref); err != nil {
			return err
		}
	}
	return nil
}

func equalLibraryRetentionSnapshot(a, b libraryRetentionSnapshot) bool {
	return a.GroupID == b.GroupID && a.LibraryID == b.LibraryID && a.Profiles == b.Profiles &&
		a.BasisAt == b.BasisAt && a.Evidence == b.Evidence && slices.Equal(a.FileIDs, b.FileIDs) && slices.Equal(a.Titles, b.Titles)
}

func checkLibraryRetentionDecisions(q recordingQueries, revision int64, files []string, kind, ref string) error {
	for _, file := range files {
		row, err := firstRow(q, "SELECT kind,ref FROM library_retention_decisions WHERE policy_revision=? AND file_id=?", revision, file)
		if err != nil {
			return err
		}
		if scanText(row, "kind") != kind || scanText(row, "ref") != ref {
			return api.Fail(409, "These files were already decided. Review the current state again.")
		}
	}
	return nil
}

type libraryRetentionSelection struct{ group, evidence string }

func libraryRetentionMoveInput(value any) (string, []libraryRetentionSelection, error) {
	bad := api.Fail(400, libraryRetentionFields)
	obj, ok := value.(*jsjson.Object)
	if !ok || obj.Len() != 2 {
		return "", nil, bad
	}
	proposal, valid := cleanupIdentity(cleanupField(obj, "proposalId"))
	items, ok := cleanupField(obj, "items").([]any)
	if !valid || !ok || len(items) == 0 || len(items) > 8 {
		return "", nil, bad
	}
	out := []libraryRetentionSelection{}
	for _, item := range items {
		entry, ok := item.(*jsjson.Object)
		if !ok || entry.Len() != 2 {
			return "", nil, bad
		}
		id, _ := cleanupField(entry, "groupId").(string)
		evidence, _ := cleanupField(entry, "evidence").(string)
		if !quarantineFileID.MatchString(id) || !fileeffects.ValidHash(evidence) {
			return "", nil, bad
		}
		out = append(out, libraryRetentionSelection{id, evidence})
	}
	seen := map[string]bool{}
	for _, item := range out {
		if seen[item.group] {
			return "", nil, api.Fail(400, "Choose each proposed file only once.")
		}
		seen[item.group] = true
	}
	return proposal, out, nil
}

type libraryRetentionQuarantineReview struct {
	Review quarantineReview `json:"review"`
	Days   any              `json:"days"`
}

func libraryRetentionStoredReview(row media.Row) ([]libraryRetentionSnapshot, libraryRetentionQuarantineReview, error) {
	var snapshots []libraryRetentionSnapshot
	var quarantine libraryRetentionQuarantineReview
	if json.Unmarshal([]byte(scanText(row, "snapshot")), &snapshots) != nil || len(snapshots) == 0 ||
		json.Unmarshal([]byte(scanText(row, "quarantine")), &quarantine) != nil {
		return nil, quarantine, api.Fail(503, "This retention review is unreadable.")
	}
	return snapshots, quarantine, nil
}

func libraryRetentionReviewDTO(row media.Row) (*jsjson.Object, error) {
	snapshots, quarantine, err := libraryRetentionStoredReview(row)
	if err != nil {
		return nil, err
	}
	days := api.Number(quarantine.Days)
	profiles := 0
	groups := []*jsjson.Object{}
	for _, s := range snapshots {
		profiles = max(profiles, s.Profiles)
		groups = append(groups, retentionObject("groupId", s.GroupID, "fileIds", s.FileIDs, "titles", s.Titles, "profiles", s.Profiles))
	}
	return retentionObject("id", row["id"].JS(), "proposalId", row["proposal_id"].JS(), "policyRevision", row["policy_revision"].JS(),
		"days", days, "digest", row["digest"].JS(), "expiresAt", row["expires_at"].JS(), "groups", groups, "quarantine", quarantine.Review,
		"basis", []string{
			fmt.Sprintf("Retention basis: every enabled profile that can see each item completed it more than %s days ago (up to %d profiles per file; names and history are not shown).", api.JSString(days), profiles),
			"Profiles with missing, reset, partial, imported or unattributable history would have made a file ineligible; these files were rechecked just now and are rechecked before every move.",
			"Retention does not delete anything. Recovery to the exact original locations is a separate review from library recovery.",
		}, "explanation", libraryRetentionMoveExplanation), nil
}

func (c *libraryCleanup) previewRetentionMove(r *api.Request, input any) (api.Response, error) {
	proposalID, selections, err := libraryRetentionMoveInput(input)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(func(s *api.Scope) error {
		_, err := libraryRetentionProposalRow(s, proposalID)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	if err := c.pauseLibraryRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.refreshPolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	resolved := c.media.Resolve()
	binding := libraryRetentionBinding{proposal: proposalID}
	var inspections []libraryRetentionInspection
	var proposal, policy media.Row
	var scoped *api.Request
	err = r.Read(func(s *api.Scope) error {
		var err error
		proposal, err = libraryRetentionProposalRow(s, proposalID)
		if err != nil {
			return err
		}
		policy, err = libraryRetentionRow(s)
		if err != nil {
			return err
		}
		libraries, err := libraryRetentionList(policy, "libraries")
		if err != nil {
			return err
		}
		reasons, err := c.retentionPrerequisites(s, libraries, &resolved)
		if err != nil {
			return err
		}
		if len(reasons) > 0 {
			return api.Fail(409, "Library retention prerequisites are not met now. Nothing was changed.")
		}
		binding.revision = retentionNumber(proposal, "policy_revision")
		if _, err := c.activeRetention(s, binding.revision); err != nil {
			return err
		}
		if scanText(proposal, "state") != "pending" {
			return api.Fail(409, "This proposal was already decided.")
		}
		binding.profile, binding.account = s.Profile.ID, s.Profile.AccountID
		scoped = r.BindScope(r.HTTP, s, nil, func(s *api.Scope) error { return c.libraryRetentionGuard(s, binding) })
		for _, selection := range selections {
			listed, err := firstRow(s, "SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND group_id=?", proposalID, selection.group)
			if err != nil {
				return err
			}
			if listed == nil {
				return api.Fail(404, "This proposal item is unavailable.")
			}
			if scanText(listed, "state") != "pending" {
				return api.Fail(409, "A file group in this review was already decided.")
			}
			file, err := libraryRetentionFile(s, selection.group)
			if err != nil {
				return err
			}
			if file.data == nil {
				return api.Fail(404, "This proposal item is unavailable.")
			}
			inspection, err := c.inspectRetention(s, policy, file, s.Now(), libraryRetentionInspectOptions{claims: true})
			if err != nil {
				return err
			}
			ids, err := libraryRetentionList(listed, "file_ids")
			if err != nil {
				return err
			}
			if !slices.Equal(ids, inspection.snapshot.FileIDs) {
				return libraryRetentionMoveRefusal([]string{"shared-identity"})
			}
			inspections = append(inspections, inspection)
		}
		return nil
	})
	if err != nil {
		return api.Response{}, err
	}
	files := []string{}
	for i, found := range inspections {
		err := r.Read(func(s *api.Scope) error {
			reasons := append(slices.Clone(found.reasons), retentionPhysicalReasons(s, found.group)...)
			if err := libraryRetentionAdmin(s); err != nil {
				return err
			}
			if len(reasons) > 0 {
				return libraryRetentionMoveRefusal(reasons)
			}
			return nil
		})
		if err != nil {
			return api.Response{}, err
		}
		if found.snapshot.Evidence != selections[i].evidence {
			return api.Response{}, api.Fail(409, "These files, their history or their protection changed. Review the current state again.")
		}
		binding.snapshots = append(binding.snapshots, found.snapshot)
		files = append(files, found.snapshot.FileIDs...)
	}
	if len(files) > 8 {
		return api.Response{}, api.Fail(413, "Choose groups with at most 8 catalogue files in total.")
	}
	if err := scoped.Write(limitLibraryRetentionReviews); err != nil {
		return api.Response{}, err
	}
	response, err := c.previewQuarantine(scoped, files, "Library retention proposal")
	if err != nil {
		return api.Response{}, err
	}
	quarantine, ok := response.Body.(quarantineReview)
	if !ok {
		return api.Response{}, api.Fail(503, "This retention review is unreadable.")
	}
	reviewed := []string{}
	for _, f := range quarantine.Files {
		reviewed = append(reviewed, f.ID)
	}
	slices.Sort(reviewed)
	slices.Sort(files)
	if !slices.Equal(reviewed, files) {
		return api.Response{}, api.Fail(409, "The move review found physical links outside these proposed files. Nothing was changed.")
	}
	var review media.Row
	err = scoped.Write(func(w *api.Writing) error {
		if err := limitLibraryRetentionReviews(w); err != nil {
			return err
		}
		key, at := newID(), w.Now()
		serial, err := jsjson.Marshal(binding.snapshots)
		if err != nil {
			return err
		}
		nested, err := jsjson.Marshal(libraryRetentionQuarantineReview{quarantine, policy["days"].JS()})
		if err != nil {
			return err
		}
		proof := jsjson.NewObject()
		proof.Set("key", key)
		proof.Set("actor", binding.profile)
		proof.Set("account", binding.account)
		proof.Set("proposal", proposalID)
		proof.Set("revision", binding.revision)
		proof.Set("quarantine", quarantine.Digest)
		proof.Set("snapshot", string(serial))
		proof.Set("at", at)
		digest, err := cleanupDigest(proof)
		if err != nil {
			return err
		}
		_, err = w.Exec("INSERT INTO library_retention_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'ready',NULL,NULL,NULL,NULL)", key, proposalID, binding.revision,
			binding.profile, binding.account, proposal["library_id"].JS(), string(serial), quarantine.ID, quarantine.Digest, string(nested), digest, at, min(quarantine.ExpiresAt, at+libraryReviewMS))
		if err != nil {
			return err
		}
		if err := writeLibraryRetentionAudit(w, "reviewed", binding.revision, key, proposalID, nil, nil, w.Profile.ID); err != nil {
			return err
		}
		review, err = libraryRetentionReviewRow(w, w.Profile, key)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	reply, err := libraryRetentionReviewDTO(review)
	return purgeResponse(201, reply, err)
}
