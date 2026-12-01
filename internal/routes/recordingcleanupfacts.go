package routes

import (
	"fmt"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const lifecycleHideExplanation = "Hide only the media of these reviewed recordings. Everyone is refused playback, trims and retries for them until a separately reviewed recovery returns them. This is metadata only: no recording file moves or is deleted, shared media stays in place for other recordings, and recording history, progress, viewing history and native episode links stay exactly as they are. A permanent keep blocks hiding; it never permits removal."
const lifecycleRecoveryExplanation = "Make the media of these hidden recordings available again, exactly as before. Saved positions, history and every recording file are unchanged. Captures and trims are not restarted."

var lifecycleReasonText = map[string]string{
	"policy-off":           "Recording media actions are off.",
	"policy-paused":        "Recording media actions are paused.",
	"policy-draining":      "Recording media actions are still stopping older players.",
	"server-draining":      "This server is still stopping older recording players.",
	"storage-unconfigured": "Recording storage is not configured.",
	"not-finished":         "The recording is scheduled, capturing or still owned by a capture.",
	"window-open":          "The recording window has not ended yet.",
	"no-media":             "The recording has no captured media.",
	"kept":                 "A permanent keep protects this recording.",
	"in-use":               "A player, capture, trim or unresolved media owner is using this recording.",
	"trim-pending":         "A trim of this recording is waiting or running.",
	"already-hidden":       "The media is already hidden.",
	"not-hidden":           "The media is not hidden.",
	"purged":               "The media was permanently removed.",
	"other-operation":      "A later decision changed this recording.",
	"reconcile-required":   "This database was restored; reconcile the recording archive before recovering media.",
}

type lifecycleMedia struct {
	State     string
	Operation any
	Revision  int64
	Changed   any
}

func cleanupHas(q recordingQueries, name string) (bool, error) {
	row, err := firstRow(q, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
	return row != nil, err
}

func cleanupExists(q recordingQueries, query string, args ...any) (bool, error) {
	row, err := firstRow(q, query, args...)
	return row != nil, err
}

func lifecycleAvailability(q recordingQueries, recording string) (lifecycleMedia, error) {
	var media lifecycleMedia
	row, err := firstRow(q, "SELECT state,operation_id,revision,updated_at FROM dvr_recording_media WHERE recording_id=?", recording)
	if err != nil {
		return media, err
	}
	if row == nil {
		return lifecycleMedia{State: "available"}, nil
	}
	state := scanText(row, "state")
	operation := row["operation_id"].JS()
	if _, ok := operation.(string); operation != nil && !ok {
		return media, api.Fail(503, "Recording media availability is unreadable. Nothing was changed.")
	}
	revision, ok := cleanupRevision(row["revision"].JS())
	if !ok || revision < 1 || (state != "available" && state != "hidden" && state != "purged") {
		return media, api.Fail(503, "Recording media availability is unreadable. Nothing was changed.")
	}
	return lifecycleMedia{state, operation, revision, row["updated_at"].JS()}, nil
}

func lifecycleRecordingRow(q recordingQueries, recording string) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM dvr_recordings WHERE id=?", recording)
	if err == nil && row == nil {
		err = api.Fail(404, "Recording unavailable.")
	}
	return row, err
}

type recordingKeep struct {
	Scope    any `json:"scope"`
	ScopeID  any `json:"scope_id"`
	Kept     any `json:"kept"`
	Revision any `json:"revision"`
}

func lifecycleRecordingKeeps(q recordingQueries, recording string) ([]recordingKeep, bool, error) {
	protections := []recordingKeep{}
	present, err := cleanupHas(q, "media_keep_current")
	if err != nil || !present {
		return protections, false, err
	}
	hasAncestry, err := cleanupHas(q, "dvr_edit_links")
	if err != nil {
		return nil, false, err
	}
	ancestry := ""
	if hasAncestry {
		ancestry = " UNION SELECT l.source_id FROM dvr_edit_links l JOIN ancestry a ON l.recording_id=a.id"
	}
	hasNative, err := cleanupHas(q, "dvr_recording_episode_identity")
	if err != nil {
		return nil, false, err
	}
	native := ""
	if hasNative {
		native = `OR EXISTS (SELECT 1 FROM dvr_recording_episode_identity s WHERE s.recording_id=a.id
		 AND ((k.scope='title' AND k.scope_id=s.title_id) OR (k.scope='episode' AND k.scope_id=s.episode_id)))`
	}
	rows, err := scanRows(q, `WITH RECURSIVE ancestry(id) AS (SELECT ?`+ancestry+`)
		SELECT DISTINCT k.scope,k.scope_id,k.kept,k.revision FROM ancestry a JOIN media_keep_current k
		ON (k.scope='recording' AND k.scope_id=a.id) `+native+" ORDER BY k.scope,k.scope_id", recording)
	if err != nil {
		return nil, false, err
	}
	kept := false
	for _, row := range rows {
		protections = append(protections, recordingKeep{row["scope"].JS(), row["scope_id"].JS(), row["kept"].JS(), row["revision"].JS()})
		kept = kept || api.Number(row["kept"].JS()) == 1
	}
	return protections, kept, nil
}

func lifecycleContainsMedia(q recordingQueries, row media.Row) (bool, error) {
	if !row["master"].Truthy() {
		return false, nil
	}
	id := row["id"].JS()
	return cleanupExists(q, `SELECT 1 WHERE EXISTS (
		SELECT 1 FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?
	) AND NOT EXISTS (
		SELECT 1 FROM dvr_tracks t WHERE t.recording_id=? AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id)
	)`, id, id)
}

func lifecycleTrimPending(q recordingQueries, recording string) (bool, error) {
	present, err := cleanupHas(q, "dvr_edit_jobs")
	if err != nil || !present {
		return false, err
	}
	return cleanupExists(q, "SELECT 1 FROM dvr_edit_jobs WHERE (source_id=? OR copy_id=?) AND state IN ('queued','running','retry') LIMIT 1", recording, recording)
}

type lifecycleEvidence struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Revision  int64  `json:"revision"`
	State     string `json:"state"`
	Operation any    `json:"operationId"`
	Source    string `json:"source"`
	Keep      string `json:"keep"`
	Storage   string `json:"storage"`
}

func (c *recordingCleanup) evidence(q recordingQueries, row media.Row, availability lifecycleMedia) (lifecycleEvidence, error) {
	recording := scanText(row, "id")
	fragments, err := firstRow(q, "SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?", recording)
	if err != nil {
		return lifecycleEvidence{}, err
	}
	source, err := cleanupDigest([]any{
		row["profile_id"].JS(), row["channel_id"].JS(), row["state"].JS(), row["ends_at"].JS(),
		row["lease_owner"].JS(), row["master"].JS(), row["age_rating"].JS(), fragments["n"].JS(), fragments["last"].JS(),
	})
	if err != nil {
		return lifecycleEvidence{}, err
	}
	keeps, _, err := lifecycleRecordingKeeps(q, recording)
	if err != nil {
		return lifecycleEvidence{}, err
	}
	keep, err := cleanupDigest(keeps)
	if err != nil {
		return lifecycleEvidence{}, err
	}
	identity, err := firstRow(q, "SELECT value FROM settings WHERE key='recording_storage_id'")
	if err != nil {
		return lifecycleEvidence{}, err
	}
	var root any
	if c.root != "" {
		root = c.root
	}
	storage, err := cleanupDigest([]any{root, identity["value"].JS()})
	if err != nil {
		return lifecycleEvidence{}, err
	}
	title, ok := row["title"].Text()
	if !ok {
		return lifecycleEvidence{}, api.ErrUnproven
	}
	return lifecycleEvidence{recording, title, availability.Revision, availability.State, availability.Operation, source, keep, storage}, nil
}

func lifecycleOwnHide(q recordingQueries, operation any) (bool, error) {
	if operation == nil || operation == "" {
		return false, nil
	}
	return cleanupExists(q, "SELECT 1 FROM recording_lifecycle_operations WHERE id=? AND action='hide'", operation)
}

func (c *recordingCleanup) lifecyclePolicyReasons(s *api.Scope) ([]string, error) {
	row, err := lifecyclePolicyRow(s)
	if err != nil {
		return nil, err
	}
	invalid, err := c.invalidLifecyclePolicy(s, row)
	if err != nil {
		return nil, err
	}
	switch state := policyState(row); {
	case state == "off":
		return []string{"policy-off"}, nil
	case state == "paused" || invalid:
		return []string{"policy-paused"}, nil
	case state == "draining":
		return []string{"policy-draining"}, nil
	case state != "active":
		return nil, api.ErrUnproven
	case c.cutoverState() != "complete":
		return []string{"server-draining"}, nil
	default:
		return []string{}, nil
	}
}

func (c *recordingCleanup) lifecycleReasons(s *api.Scope, action string, row media.Row, availability lifecycleMedia, operation any, checkClaims bool) ([]string, error) {
	reasons := []string{}
	if c.root == "" {
		reasons = append(reasons, "storage-unconfigured")
	}
	recording := scanText(row, "id")
	if action == "hide" {
		if availability.State == "hidden" {
			reasons = append(reasons, "already-hidden")
		}
		if availability.State == "purged" {
			reasons = append(reasons, "purged")
		}
		switch scanText(row, "state") {
		case "complete", "partial", "failed", "cancelled", "blocked":
			if row["lease_owner"].Truthy() {
				reasons = append(reasons, "not-finished")
			}
		default:
			reasons = append(reasons, "not-finished")
		}
		if api.Number(row["ends_at"].JS()) > float64(s.Now()) {
			reasons = append(reasons, "window-open")
		}
		hasMedia, err := lifecycleContainsMedia(s, row)
		if err != nil {
			return nil, err
		}
		if !hasMedia {
			reasons = append(reasons, "no-media")
		}
		_, kept, err := lifecycleRecordingKeeps(s, recording)
		if err != nil {
			return nil, err
		}
		if kept {
			reasons = append(reasons, "kept")
		}
		pending, err := lifecycleTrimPending(s, recording)
		if err != nil {
			return nil, err
		}
		if pending {
			reasons = append(reasons, "trim-pending")
		}
	} else {
		restored, err := cleanupExists(s, "SELECT 1 FROM settings WHERE key='recording_purge_restored'")
		if err != nil {
			return nil, err
		}
		if restored {
			reasons = append(reasons, "reconcile-required")
		}
		switch availability.State {
		case "purged":
			reasons = append(reasons, "purged")
		case "available":
			reasons = append(reasons, "not-hidden")
		case "hidden":
			own, err := lifecycleOwnHide(s, availability.Operation)
			if err != nil {
				return nil, err
			}
			if !own || operation != nil && availability.Operation != operation {
				reasons = append(reasons, "other-operation")
			}
		}
	}
	if checkClaims {
		conflict, err := s.ClaimConflict("lifecycle", api.RecordingScope(recording))
		if err != nil {
			return nil, err
		}
		if conflict {
			reasons = append(reasons, "in-use")
		}
	}
	return reasons, nil
}

func lifecycleRefusal(action string, reasons []string) error {
	lead := "This media cannot be hidden now."
	if action == "recover" {
		lead = "This media cannot be recovered now."
	}
	seen := map[string]bool{}
	text := []string{lead}
	for _, reason := range reasons {
		if !seen[reason] {
			text = append(text, lifecycleReasonText[reason])
			seen[reason] = true
		}
	}
	return api.Fail(409, strings.Join(append(text, "Nothing was changed."), " "))
}

func (c *recordingCleanup) lifecycleRecording(r *api.Request, recording string) (api.Response, error) {
	if err := c.prepareLifecycle(r); err != nil {
		return api.Response{}, err
	}
	var result any
	err := r.Read(func(s *api.Scope) error {
		if err := recordingAdmin(s); err != nil {
			return err
		}
		row, err := lifecycleRecordingRow(s, recording)
		if err != nil {
			return err
		}
		availability, err := lifecycleAvailability(s, recording)
		if err != nil {
			return err
		}
		policy, err := c.lifecyclePolicyReasons(s)
		if err != nil {
			return err
		}
		hide, err := c.lifecycleReasons(s, "hide", row, availability, nil, true)
		if err != nil {
			return err
		}
		hide = append(policy, hide...)
		recover, err := c.lifecycleReasons(s, "recover", row, availability, nil, true)
		if err != nil {
			return err
		}
		_, kept, err := lifecycleRecordingKeeps(s, recording)
		if err != nil {
			return err
		}
		result = struct {
			Recording  string   `json:"recordingId"`
			Title      string   `json:"title"`
			State      string   `json:"state"`
			Revision   int64    `json:"revision"`
			Operation  any      `json:"operationId"`
			Changed    any      `json:"changedAt"`
			Kept       bool     `json:"kept"`
			CanHide    bool     `json:"canHide"`
			Hide       []string `json:"hideReasons"`
			CanRecover bool     `json:"canRecover"`
			Recover    []string `json:"recoverReasons"`
		}{recording, cleanupText(row["title"].JS()), availability.State, availability.Revision, availability.Operation,
			availability.Changed, kept, len(hide) == 0, hide, len(recover) == 0, recover}
		return nil
	})
	return api.JSON(result), err
}

func cleanupText(value any) string {
	switch v := value.(type) {
	case string:
		return jsstring.WellFormed(v)
	case nil:
		return "null"
	default:
		return fmt.Sprint(v)
	}
}
