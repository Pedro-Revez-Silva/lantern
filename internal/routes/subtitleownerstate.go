package routes

import (
	"context"
	"database/sql"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/store"
)

const subtitleOwnerReviewMS = 600000

var subtitleOwnerTables = []store.Table{
	{Name: "subtitle_owner_requests", Columns: []string{"id", "account_id", "profile_id", "input_digest", "owner_digest", "binding", "review", "digest", "state", "receipt", "held", "claim_id", "claim_owner", "created_at", "expires_at", "updated_at"}},
	{Name: "subtitle_owner_policy", Columns: []string{"id", "state", "revision", "owner_revision", "profile_id", "account_id", "updated_at"}},
	{Name: "subtitle_owner_policy_events", Columns: []string{"id", "revision", "action", "state", "owner_revision", "profile_id", "account_id", "reason", "at"}},
	{Name: "subtitle_owner_events", Columns: []string{"id", "request_id", "at", "kind", "state", "profile_id", "detail"}},
}

type subtitleOwnerPaid struct {
	Allowed bool   `json:"allowed"`
	Ceiling string `json:"ceilingMicrousd"`
}

type subtitleAffected struct {
	CaptionID *string `json:"captionId"`
	Language  string  `json:"language"`
	Effect    string  `json:"effect"`
}

type subtitleReviewedResult struct {
	Affected []subtitleAffected `json:"affected"`
	Effects  []string           `json:"effects"`
	Target   string             `json:"target"`
}

type subtitlePublished struct {
	Language string `json:"language"`
	Evidence string `json:"evidence"`
}

type subtitleOwnerReceipt struct {
	Published        *subtitlePublished `json:"published"`
	PaidMicrousd     string             `json:"paidMicrousd"`
	PreviousRetained *bool              `json:"previousRetained"`
}

type subtitleOwnerRequestDTO struct {
	ID               any                `json:"id"`
	Digest           string             `json:"digest"`
	State            string             `json:"state"`
	Action           any                `json:"action"`
	Language         any                `json:"language"`
	Reason           any                `json:"reason"`
	CaptionID        any                `json:"captionId"`
	Methods          []string           `json:"methods"`
	Paid             subtitleOwnerPaid  `json:"paid"`
	Affected         []subtitleAffected `json:"affected"`
	Effects          []string           `json:"effects"`
	ExpiresAt        any                `json:"expiresAt"`
	CreatedAt        any                `json:"createdAt"`
	UpdatedAt        any                `json:"updatedAt"`
	Outcome          any                `json:"outcome"`
	Published        *subtitlePublished `json:"published"`
	PaidMicrousd     string             `json:"paidMicrousd"`
	PreviousRetained *bool              `json:"previousRetained"`
	Held             bool               `json:"held"`
	CanConfirm       bool               `json:"canConfirm"`
	CanCancel        bool               `json:"canCancel"`
	CanReconcile     bool               `json:"canReconcile"`
}

func readSubtitleStored[T any](row media.Row, column string, output *T) error {
	if row[column].IsNull() || scanText(row, column) == "" {
		return nil
	}
	if err := json.Unmarshal([]byte(scanText(row, column)), output); err != nil {
		return api.ErrUnproven
	}
	return nil
}

func (o *subtitleOwnerRoutes) dto(s *api.Scope, row media.Row) (subtitleOwnerRequestDTO, error) {
	var result subtitleOwnerRequestDTO
	review := subtitleReviewedResult{Affected: []subtitleAffected{}, Effects: []string{}}
	if err := readSubtitleStored(row, "review", &review); err != nil {
		return result, err
	}
	receipt := subtitleOwnerReceipt{PaidMicrousd: "0"}
	if err := readSubtitleStored(row, "receipt", &receipt); err != nil {
		return result, err
	}
	var methods []string
	if err := readSubtitleStored(row, "methods", &methods); err != nil {
		return result, err
	}
	state := scanText(row, "state")
	mine := jsEqual(row["profile_id"], s.Profile.ID)
	live := o.running(scanText(row, "id"))
	previewing, running := state == "previewing", state == "running"
	held := row["held"].Truthy()
	if previewing {
		state = "running"
	}
	return subtitleOwnerRequestDTO{
		ID: row["id"].JS(), Digest: scanText(row, "digest"), State: state, Action: row["action"].JS(), Language: row["language"].JS(),
		Reason: row["reason"].JS(), CaptionID: row["caption_id"].JS(), Methods: methods,
		Paid: subtitleOwnerPaid{row["paid_allowed"].Truthy(), scanText(row, "ceiling_microusd")}, Affected: review.Affected, Effects: review.Effects,
		ExpiresAt: row["expires_at"].JS(), CreatedAt: row["created_at"].JS(), UpdatedAt: row["updated_at"].JS(), Outcome: row["outcome"].JS(),
		Published: receipt.Published, PaidMicrousd: receipt.PaidMicrousd, PreviousRetained: receipt.PreviousRetained,
		Held: held || (!live && (running || previewing)), CanConfirm: mine && state == "reviewed" && api.Number(row["expires_at"].JS()) > float64(s.Now()),
		CanCancel: mine && (state == "reviewed" || running && live), CanReconcile: mine && !live && (running || previewing || state == "unknown" || held),
	}, nil
}

func (o *subtitleOwnerRoutes) running(id string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	_, found := o.runs[id]
	return found
}

func subtitleOwnedRow(s *api.Scope, id string) (media.Row, error) {
	row, err := firstRow(s, "SELECT * FROM subtitle_owner_requests WHERE id=? AND account_id=?", id, s.Profile.AccountID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.Fail(404, subtitleOwnerGone)
	}
	return row, nil
}

func (o *subtitleOwnerRoutes) requestResponse(r *api.Request, id string, status int) (api.Response, error) {
	var result subtitleOwnerRequestDTO
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		row, err := subtitleOwnedRow(s, id)
		if err != nil {
			return err
		}
		result, err = o.dto(s, row)
		return err
	})
	return subtitleOwnerJSON(result, status), err
}

type subtitleOwnerWriter interface {
	recordingQueries
	Now() int64
	Exec(string, ...any) (sql.Result, error)
}

func recordSubtitleOwnerEvent(w subtitleOwnerWriter, id, kind, state string, actor any, detail any) error {
	bytes := []byte("{}")
	if detail != nil {
		var err error
		bytes, err = jsjson.Marshal(detail)
		if err != nil {
			return err
		}
	}
	_, err := w.Exec("INSERT INTO subtitle_owner_events VALUES (?,?,?,?,?,?,?)", randomID(), id, w.Now(), kind, state, actor, string(bytes))
	return err
}

func expireSubtitleReviews(r *api.Request) error {
	have := false
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT 1 FROM subtitle_owner_requests WHERE state='reviewed' AND expires_at<=? LIMIT 1", s.Now())
		have = row != nil
		return err
	})
	if err != nil || !have {
		return err
	}
	return r.Write(func(w *api.Writing) error {
		if err := subtitleOwnerAdmin(&w.Scope); err != nil {
			return err
		}
		expired, err := scanRows(w, "SELECT id FROM subtitle_owner_requests WHERE state='reviewed' AND expires_at<=?", w.Now())
		if err != nil {
			return err
		}
		for _, row := range expired {
			id := scanText(row, "id")
			if _, err := w.Exec("UPDATE subtitle_owner_requests SET state='expired',outcome='review_expired',updated_at=? WHERE id=?", w.Now(), id); err != nil {
				return err
			}
			if err := recordSubtitleOwnerEvent(w, id, "expired", "expired", nil, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

func subtitleOnlyQuery(r *api.Request, keys ...string) (map[string]string, error) {
	result := make(map[string]string, len(keys))
	for _, pair := range r.SearchPairs() {
		_, exists := result[pair[0]]
		if exists || !slices.Contains(keys, pair[0]) {
			return nil, api.Fail(400, api.MessageInvalidFields)
		}
		result[pair[0]] = pair[1]
	}
	return result, nil
}

var subtitlePageCursor = regexp.MustCompile(`^([0-9]{1,16})\.([a-f0-9]{32})$`)

func (o *subtitleOwnerRoutes) list(r *api.Request) (api.Response, error) {
	query, err := subtitleOnlyQuery(r, "file", "cursor")
	if err != nil {
		return api.Response{}, err
	}
	if !subtitleOwnerKey.MatchString(query["file"]) {
		return api.Response{}, api.Fail(400, "Choose a version.")
	}
	if err := expireSubtitleReviews(r); err != nil {
		return api.Response{}, err
	}
	at := float64(ownerMaxInteger)
	id := "g"
	if cursor := query["cursor"]; cursor != "" {
		match := subtitlePageCursor.FindStringSubmatch(cursor)
		if match == nil {
			return api.Response{}, api.Fail(400, api.MessageInvalidFields)
		}
		at, _ = strconv.ParseFloat(match[1], 64)
		id = match[2]
	}
	result := struct {
		Requests []subtitleOwnerRequestDTO `json:"requests"`
		Next     *string                   `json:"next"`
	}{Requests: []subtitleOwnerRequestDTO{}}
	err = r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		const page = 10
		rows, err := scanRows(s, `SELECT * FROM subtitle_owner_requests WHERE file_id=? AND account_id=? AND state<>'previewing'
			AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?`,
			query["file"], s.Profile.AccountID, at, at, id, page+1)
		if err != nil {
			return err
		}
		for _, row := range rows[:min(page, len(rows))] {
			dto, err := o.dto(s, row)
			if err != nil {
				return err
			}
			result.Requests = append(result.Requests, dto)
		}
		if len(rows) > page {
			next := api.JSString(rows[page-1]["created_at"].JS()) + "." + scanText(rows[page-1], "id")
			result.Next = &next
		}
		return nil
	})
	return subtitleOwnerJSON(result, 200), err
}

func subtitleLayoutBlocked(s *api.Scope, fileID string) (string, error) {
	for _, shape := range []struct{ table, outcome string }{
		{"combined_episode_sets", "range_layout_unsupported"}, {"episode_part_members", "parts_layout_unsupported"},
	} {
		has, err := tableExists(s, shape.table)
		if err != nil {
			return "", err
		}
		if has {
			row, err := firstRow(s, "SELECT 1 FROM "+shape.table+" WHERE file_id=?", fileID)
			if err != nil {
				return "", err
			}
			if row != nil {
				return shape.outcome, nil
			}
		}
	}
	return "", nil
}

type subtitleChoice struct {
	CaptionID string `json:"captionId"`
	Label     any    `json:"label"`
}

type subtitleLanguageChoices struct {
	Language string           `json:"language"`
	Captions []subtitleChoice `json:"captions"`
}

func (o *subtitleOwnerRoutes) choices(r *api.Request) (api.Response, error) {
	query, err := subtitleOnlyQuery(r, "title", "episode", "file")
	if err != nil {
		return api.Response{}, err
	}
	episode, haveEpisode := query["episode"]
	if !subtitleOwnerKey.MatchString(query["title"]) || !subtitleOwnerKey.MatchString(query["file"]) ||
		haveEpisode && !subtitleOwnerKey.MatchString(episode) {
		return api.Response{}, api.Fail(400, "Choose a version.")
	}
	item := subtitleItem{TitleID: query["title"], FileID: query["file"]}
	if haveEpisode {
		item.EpisodeID = &episode
	}
	setup, caps, _, err := o.usable(r)
	if err != nil {
		return api.Response{}, err
	}
	result := struct {
		subtitleItem
		Blocked   *string                   `json:"blocked"`
		Languages []subtitleLanguageChoices `json:"languages"`
	}{subtitleItem: item, Languages: []subtitleLanguageChoices{}}
	err = r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		auth, err := authorizeSubtitles(s, o.media, item)
		if err != nil {
			return err
		}
		blocked, err := subtitleLayoutBlocked(s, item.FileID)
		if err != nil {
			return err
		}
		if blocked == "" && setup.mappings.ToOwner(auth.path) == "" {
			blocked = "path_not_mapped"
		}
		if blocked != "" {
			result.Blocked = &blocked
		}
		rows, err := scanRows(s, "SELECT id,label FROM subtitles WHERE file_id=?", item.FileID)
		if err != nil {
			return err
		}
		labels := make(map[string]any, len(rows))
		for _, row := range rows {
			labels[scanText(row, "id")] = row["label"].JS()
		}
		for _, language := range caps.Languages {
			choices := subtitleLanguageChoices{language, []subtitleChoice{}}
			for _, caption := range auth.captions {
				if caption.Language != language {
					continue
				}
				label := labels[caption.ID]
				if label == nil {
					label = language
				}
				choices.Captions = append(choices.Captions, subtitleChoice{caption.ID, label})
			}
			result.Languages = append(result.Languages, choices)
		}
		return nil
	})
	return subtitleOwnerJSON(result, 200), err
}

func (o *subtitleOwnerRoutes) setPolicy(r *api.Request) (api.Response, error) {
	input, err := shaped(r, true, []api.Field{
		{Name: "state", Check: api.OneOf("on", "off")},
		{Name: "expectedRevision", Check: api.Integer(0, ownerMaxInteger)},
	})
	if err != nil {
		return api.Response{}, err
	}
	state := input.text("state")
	expected := int64(api.Number(input.value("expectedRevision")))
	var ownerRevision any
	if state == "on" {
		if _, reason := o.setup(); reason != "" {
			return api.Response{}, api.Fail(409, subtitleOwnerBadConfig)
		}
		caps, reason := o.capabilities(r.Context(), true)
		if reason != "" || caps.DryRun {
			return api.Response{}, api.Fail(409, subtitleOwnerUnavailable)
		}
		ownerRevision = caps.Revision
	}
	result := struct {
		State    string `json:"state"`
		Revision int64  `json:"revision"`
	}{state, expected + 1}
	o.permit.Lock()
	defer o.permit.Unlock()
	err = r.Write(func(w *api.Writing) error {
		if err := subtitleOwnerAdmin(&w.Scope); err != nil {
			return err
		}
		policy, err := subtitlePolicyOf(w)
		if err != nil {
			return err
		}
		if policy.Revision != expected {
			return api.Fail(409, "The subtitle owner policy changed. Reload and review it again.")
		}
		now := w.Now()
		if _, err := w.Exec(`INSERT INTO subtitle_owner_policy(id,state,revision,owner_revision,reason,profile_id,account_id,updated_at)
			VALUES (1,?,?,?,'reviewed',?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,revision=excluded.revision,
			owner_revision=excluded.owner_revision,reason=excluded.reason,profile_id=excluded.profile_id,
			account_id=excluded.account_id,updated_at=excluded.updated_at`,
			state, result.Revision, ownerRevision, w.Profile.ID, w.Profile.AccountID, now); err != nil {
			return err
		}
		action := "disabled"
		if state == "on" {
			action = "enabled"
		}
		_, err = w.Exec("INSERT INTO subtitle_owner_policy_events VALUES (?,?,?,?,?,?,?,?,?)", randomID(), result.Revision,
			action, state, ownerRevision, w.Profile.ID, w.Profile.AccountID, "reviewed", now)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	o.withdrawRuns(r.Kernel(), result.Revision)
	return subtitleOwnerJSON(result, 200), nil
}

func (o *subtitleOwnerRoutes) withdrawRuns(kernel *api.Kernel, revision int64) {
	o.mu.Lock()
	var withdrawn []string
	for id, run := range o.runs {
		if run.binding.PolicyRevision != nil && *run.binding.PolicyRevision < revision && run.context.Err() == nil {
			run.cancel()
			withdrawn = append(withdrawn, id)
		}
	}
	o.mu.Unlock()
	slices.Sort(withdrawn)
	for _, id := range withdrawn {
		_ = kernel.BackgroundWrite(context.WithoutCancel(kernel.Context()), func(w *api.Background) error {
			return recordSubtitleOwnerEvent(w, id, "policy_withdrawn", "running", nil, subtitleFields("revision", revision))
		})
	}
}

func (o *subtitleOwnerRoutes) ownerStatusCall(r *api.Request, id string, digest any, op mediaproc.SubtitleOperation) mediaproc.SubtitleOwnerOutcome {
	request := subtitleOwnerWire(op, "requestId", id, "digest", digest)
	return o.call(r.Context(), mediaproc.SubtitleOwnerCall{Operation: op, Request: request, Timeout: subtitleOwnerShortCall})
}
