package routes

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
)

const (
	libraryRetentionBasis           = "all-visible-profiles-completed"
	libraryRetentionDay             = 86400000
	libraryRetentionParticipants    = 64
	libraryRetentionPending         = 256
	libraryRetentionFields          = "Check the library retention fields."
	libraryRetentionRefusal         = "Library retention requires an unrestricted native server administrator."
	libraryRetentionExplanation     = "Library retention is off unless an unrestricted native administrator confirms a policy. It only proposes library files that every enabled profile able to see them has completed, longer ago than the chosen period. Nothing moves until you review a batch, and moving keeps every file in private recovery storage with exact recovery. Retention never deletes or permanently removes media."
	libraryRetentionDisable         = "Turning library retention off stops new proposals. Files already moved stay in recovery storage until a separate recovery review. Existing proposals can no longer be reviewed."
	libraryRetentionSettingsMissing = "This settings review is unavailable."
)

var libraryRetentionID = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$`)

type libraryRetentionParticipant struct {
	id, account string
	age         any
}

type libraryRetentionScope struct {
	participants []libraryRetentionParticipant
	households   int
	overflow     bool
}

type libraryRetentionPause struct {
	revision int64
	reason   string
}

func libraryRetentionAdmin(s *api.Scope) error {
	return cleanupAdministrator(s, libraryRetentionRefusal)
}

func libraryRetentionRow(q recordingQueries) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM library_retention_policy WHERE id='library'")
	if err == nil && row == nil {
		err = api.Fail(503, "Library retention settings are unavailable.")
	}
	return row, err
}

func libraryRetentionWorker(q recordingQueries) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM library_retention_worker WHERE id='library'")
	if err == nil && row == nil {
		err = api.Fail(503, "Library retention worker state is unavailable.")
	}
	return row, err
}

func retentionNumber(row media.Row, field string) int64 {
	return int64(api.Number(row[field].JS()))
}

func libraryRetentionList(row media.Row, field string) ([]string, error) {
	value, err := jsjson.Parse(scanText(row, field))
	list, ok := value.([]any)
	if err != nil || !ok {
		return nil, api.Fail(503, "Library retention settings are unreadable. Nothing was changed.")
	}
	result := make([]string, 0, len(list))
	for _, item := range list {
		text, ok := item.(string)
		if !ok {
			return nil, api.Fail(503, "Library retention settings are unreadable. Nothing was changed.")
		}
		result = append(result, text)
	}
	return result, nil
}

func readLibraryRetentionScope(q recordingQueries) (libraryRetentionScope, error) {
	rows, err := scanRows(q, `SELECT p.id,p.account_id,p.age_limit,a.age_limit account_age_limit
		FROM profiles p JOIN accounts a ON a.id=p.account_id
		WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' ORDER BY p.id LIMIT ?`, libraryRetentionParticipants+1)
	if err != nil {
		return libraryRetentionScope{}, err
	}
	scope := libraryRetentionScope{overflow: len(rows) > libraryRetentionParticipants}
	households := map[string]bool{}
	for _, row := range rows[:min(len(rows), libraryRetentionParticipants)] {
		profile, account := row["age_limit"].JS(), row["account_age_limit"].JS()
		var limit any
		switch {
		case profile != nil && account != nil:
			limit = api.MathMin(profile, account)
		case profile != nil:
			limit = api.Number(profile)
		case account != nil:
			limit = api.Number(account)
		}
		p := libraryRetentionParticipant{scanText(row, "id"), scanText(row, "account_id"), limit}
		scope.participants = append(scope.participants, p)
		households[p.account] = true
	}
	scope.households = len(households)
	return scope, nil
}

func (s libraryRetentionScope) fingerprint() (string, error) {
	if s.overflow {
		return cleanupDigest([]string{"overflow"})
	}
	values := make([][]any, 0, len(s.participants))
	for _, p := range s.participants {
		values = append(values, []any{p.id, p.account, p.age})
	}
	return cleanupDigest(values)
}

func libraryRetentionScopeDTO(profiles, households any, overflow bool) *jsjson.Object {
	return retentionObject("profiles", profiles, "households", households, "overflow", overflow)
}

func (p libraryRetentionParticipant) canSee(rating any) bool {
	return p.age == nil || rating != nil && api.Number(rating) <= api.Number(p.age)
}

func (c *libraryCleanup) retentionDescriptor(id string) media.Descriptor {
	for _, d := range c.media.ConfiguredLibraries() {
		if d.ID == id {
			return d
		}
	}
	return media.Descriptor{}
}

func (c *libraryCleanup) retentionLibraryName(id string) string {
	if descriptor := c.retentionDescriptor(id); descriptor.ID != "" {
		return descriptor.Name
	}
	return "Unavailable library"
}

func (c *libraryCleanup) retentionFingerprint(libraries []string) (string, error) {
	values := make([][]any, 0, len(libraries))
	for _, id := range libraries {
		d := c.retentionDescriptor(id)
		if d.ID == "" {
			values = append(values, []any{id, nil})
			continue
		}
		var quarantine any
		if d.Quarantine != "" {
			quarantine = d.Quarantine
		}
		values = append(values, []any{id, d.Path, quarantine})
	}
	return cleanupDigest(values)
}

func (c *libraryCleanup) retentionLibraryDTOs(libraries []string) []*jsjson.Object {
	result := make([]*jsjson.Object, 0, len(libraries))
	for _, id := range libraries {
		result = append(result, retentionObject("id", id, "name", c.retentionLibraryName(id)))
	}
	return result
}

func (c *libraryCleanup) retentionPrerequisites(q recordingQueries, libraries []string, resolved *media.Configuration) ([]string, error) {
	reasons := []string{}
	add := func(reason string) {
		if !slices.Contains(reasons, reason) {
			reasons = append(reasons, reason)
		}
	}
	lifecycle, err := libraryPolicyRow(q)
	if err != nil {
		return nil, err
	}
	eligible, err := lifecycleEligible(q, scanText(lifecycle, "profile_id"), scanText(lifecycle, "account_id"))
	if err != nil {
		return nil, err
	}
	switch {
	case policyState(lifecycle) != "active" || !eligible:
		add("lifecycle-off")
	case c.cutoverState() != "complete":
		add("cutover-incomplete")
	}
	scope, err := readLibraryRetentionScope(q)
	if err != nil {
		return nil, err
	}
	switch {
	case scope.overflow:
		add("participants-overflow")
	case len(scope.participants) == 0:
		add("no-participants")
	}
	for _, id := range libraries {
		if c.retentionDescriptor(id).Quarantine == "" {
			add("recovery-unconfigured")
		}
		if resolved != nil && (resolved.Error != nil || !slices.ContainsFunc(resolved.Libraries, func(l media.Library) bool {
			return l.ID == id && l.Online && l.Problem == ""
		})) {
			add("library-unavailable")
		}
		found, err := c.quarantineReconcileReasons(q, id, "")
		if err != nil {
			return nil, err
		}
		if len(found) != 0 {
			add("reconcile-required")
		}
	}
	return reasons, nil
}

func (c *libraryCleanup) retentionDependency(q recordingQueries, row media.Row) (string, error) {
	revision := policyRevision(row)
	c.mu.Lock()
	observed := c.retentionObserved
	c.mu.Unlock()
	if observed.reason != "" && observed.revision == revision {
		return observed.reason, nil
	}
	reason, err := c.compareRetentionDependencies(q, row)
	if err == nil && reason != "" {
		c.mu.Lock()
		if c.retentionObserved.revision <= revision {
			c.retentionObserved = libraryRetentionPause{revision, reason}
		}
		c.mu.Unlock()
	}
	return reason, err
}

func (c *libraryCleanup) compareRetentionDependencies(q recordingQueries, row media.Row) (string, error) {
	eligible, err := lifecycleEligible(q, scanText(row, "profile_id"), scanText(row, "account_id"))
	if err != nil {
		return "", err
	}
	if !eligible {
		return "administrator-changed", nil
	}
	scope, err := readLibraryRetentionScope(q)
	if err != nil {
		return "", err
	}
	fingerprint, err := scope.fingerprint()
	if err != nil {
		return "", err
	}
	if scope.overflow || len(scope.participants) == 0 || fingerprint != scanText(row, "participants") {
		return "participants-changed", nil
	}
	libraries, err := libraryRetentionList(row, "libraries")
	if err != nil {
		return "", err
	}
	fingerprint, err = c.retentionFingerprint(libraries)
	if err != nil {
		return "", err
	}
	if len(libraries) == 0 || fingerprint != scanText(row, "library_fingerprint") {
		return "libraries-changed", nil
	}
	lifecycle, err := libraryPolicyRow(q)
	if err != nil {
		return "", err
	}
	if !libraryPolicyEnabled(policyState(lifecycle)) || policyRevision(lifecycle) != retentionNumber(row, "lifecycle_revision") {
		return "lifecycle-changed", nil
	}
	return "", nil
}

func writeLibraryRetentionEvent(w *api.Writing, revision int64, action, state string, profile, account any, row media.Row, reason string) error {
	_, err := w.Exec("INSERT INTO library_retention_policy_events VALUES (?,?,?,?,?,?,?,?,?,?,?)", newID(), revision, action, state, profile, account,
		row["days"].JS(), row["libraries"].JS(), row["participants"].JS(), reason, w.Now())
	return err
}

func (c *libraryCleanup) pauseLibraryRetention(ctx context.Context, k *api.Kernel) error {
	var pause libraryRetentionPause
	err := k.BackgroundRead(ctx, func(b *api.Background) error {
		row, err := libraryRetentionRow(b)
		if err != nil || policyState(row) != "active" {
			return err
		}
		pause.revision = policyRevision(row)
		pause.reason, err = c.retentionDependency(b, row)
		return err
	})
	if err != nil || pause.reason == "" {
		return err
	}
	return k.BackgroundWrite(ctx, func(b *api.Background) error {
		row, err := libraryRetentionRow(b)
		if err != nil || policyState(row) != "active" || policyRevision(row) != pause.revision {
			return err
		}
		w := b.As(api.Profile{})
		if _, err := w.Exec("UPDATE library_retention_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='library'", pause.revision+1, pause.reason, w.Now()); err != nil {
			return err
		}
		return writeLibraryRetentionEvent(w, pause.revision+1, "paused", "paused", nil, nil, row, pause.reason)
	})
}

func (c *libraryCleanup) retentionPolicyDTO(row media.Row) (*jsjson.Object, error) {
	libraries, err := libraryRetentionList(row, "libraries")
	if err != nil {
		return nil, err
	}
	var basis, mode, scope any
	if row["days"].JS() != nil {
		basis, mode = libraryRetentionBasis, "propose"
	}
	if row["participant_count"].JS() != nil {
		scope = libraryRetentionScopeDTO(row["participant_count"].JS(), row["household_count"].JS(), false)
	}
	return retentionObject("state", policyState(row), "revision", policyRevision(row), "basis", basis, "days", row["days"].JS(), "mode", mode,
		"libraries", c.retentionLibraryDTOs(libraries), "scope", scope, "changedAt", row["updated_at"].JS(), "reason", row["reason"].JS()), nil
}

func libraryRetentionPendingCounts(q recordingQueries, revision int64) (media.Row, error) {
	return firstRow(q, `SELECT COUNT(DISTINCT p.id) proposals,COUNT(i.group_id) items FROM library_retention_proposals p
		JOIN library_retention_proposal_items i ON i.proposal_id=p.id
		WHERE p.policy_revision=? AND p.state='pending' AND i.state='pending'`, revision)
}

func (c *libraryCleanup) retentionStatus(r *api.Request) (api.Response, error) {
	if err := c.pauseLibraryRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.settleLibraryRetentionAttempts(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.refreshPolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	resolved := c.media.Resolve()
	var response any
	err := r.Read(func(s *api.Scope) error {
		row, err := libraryRetentionRow(s)
		if err != nil {
			return err
		}
		view, err := c.retentionPolicyDTO(row)
		if err != nil {
			return err
		}
		libraries, err := libraryRetentionList(row, "libraries")
		if err != nil {
			return err
		}
		if policyState(row) == "off" {
			libraries = nil
		}
		reasons, err := c.retentionPrerequisites(s, libraries, &resolved)
		if err != nil {
			return err
		}
		worker, err := libraryRetentionWorker(s)
		if err != nil {
			return err
		}
		counts, err := libraryRetentionPendingCounts(s, policyRevision(row))
		if err != nil {
			return err
		}
		scope, err := readLibraryRetentionScope(s)
		if err != nil {
			return err
		}
		var last, next any
		if at := worker["last_pass_at"].JS(); at != nil {
			last = retentionObject("at", at, "outcome", worker["last_outcome"].JS(), "examined", worker["last_examined"].JS(),
				"proposed", worker["last_proposed"].JS(), "refused", worker["last_refused"].JS())
		}
		if policyState(row) == "active" && worker["next_pass_at"].Truthy() {
			next = worker["next_pass_at"].JS()
		}
		response = retentionObject("policy", view, "prerequisites", reasons,
			"scope", libraryRetentionScopeDTO(len(scope.participants), scope.households, scope.overflow), "lastPass", last, "nextPassAt", next,
			"pending", retentionObject("proposals", counts["proposals"].JS(), "items", counts["items"].JS(), "capped", retentionNumber(counts, "items") >= libraryRetentionPending),
			"explanation", libraryRetentionExplanation)
		return nil
	})
	return api.JSON(response), err
}

func (c *libraryCleanup) retentionLibraries(cursor string) (api.Response, error) {
	if cursor != "" && !libraryRetentionID.MatchString(cursor) {
		return api.Response{}, api.Fail(400, "Check the library page.")
	}
	config := c.media.Resolve()
	slices.SortFunc(config.Libraries, func(a, b media.Library) int { return strings.Compare(a.ID, b.ID) })
	libraries := []*jsjson.Object{}
	var next any
	for _, l := range config.Libraries {
		if l.Legacy || l.ID <= cursor {
			continue
		}
		if len(libraries) == 40 {
			next = cleanupField(libraries[len(libraries)-1], "id")
			break
		}
		libraries = append(libraries, retentionObject("id", l.ID, "name", l.Name, "kind", l.Kind, "recovery", l.Quarantine != "", "online", l.Online && l.Problem == "" && config.Error == nil))
	}
	return api.JSON(retentionObject("libraries", libraries, "nextCursor", next)), nil
}

var libraryRetentionPrerequisiteText = map[string]string{
	"lifecycle-off":         "reviewed library recovery actions are not on",
	"cutover-incomplete":    "this server is still stopping older players",
	"recovery-unconfigured": "a selected library has no private recovery storage",
	"library-unavailable":   "a selected library is offline or misconfigured",
	"reconcile-required":    "a selected library needs reconciliation",
	"no-participants":       "there is no enabled native profile",
	"participants-overflow": "there are more enabled profiles than retention can evaluate",
}

func (c *libraryCleanup) requireRetentionPrerequisites(q recordingQueries, libraries []string, resolved *media.Configuration) error {
	reasons, err := c.retentionPrerequisites(q, libraries, resolved)
	if err != nil || len(reasons) == 0 {
		return err
	}
	for i, reason := range reasons {
		reasons[i] = libraryRetentionPrerequisiteText[reason]
	}
	return api.Fail(409, "Library retention cannot be turned on now: "+strings.Join(reasons, "; ")+". Nothing was changed.")
}

func (c *libraryCleanup) retentionPolicyReviewDTO(row media.Row) (*jsjson.Object, error) {
	libraries, err := libraryRetentionList(row, "libraries")
	if err != nil {
		return nil, err
	}
	action := scanText(row, "action")
	lines := []string{libraryRetentionDisable}
	var basis, mode, scope any
	if action == "configure" {
		basis, mode = libraryRetentionBasis, "propose"
		scope = libraryRetentionScopeDTO(row["participant_count"].JS(), row["household_count"].JS(), false)
		var names []string
		for _, id := range libraries {
			names = append(names, c.retentionLibraryName(id))
		}
		lines = []string{
			fmt.Sprintf("Basis: every enabled profile that can see a file’s title or episode completed it, and every one of those completions is more than %s days old. Missing, reset, partial, imported or unattributable history makes a file NOT eligible, and a file no enabled profile can see is never eligible.", api.JSString(row["days"].JS())),
			fmt.Sprintf("Profiles: currently %d enabled profiles in %d households, across every household on this server. Adding, removing, disabling or changing the content limit of a profile pauses this policy.", retentionNumber(row, "participant_count"), retentionNumber(row, "household_count")),
			"Libraries: " + strings.Join(names, ", ") + ". Other libraries are never considered.",
			"Mode: proposals only. Nothing moves until you review a batch of up to 8 proposed files and confirm the full move review (files, links, captions, size).",
			"Never eligible: kept media (directly or through a title, episode, range or link), download-client payloads and their links, unknown links, single parts of joined episodes, media with pending downloads, upgrades, bindings, ranges or parts reviews, anything in use, anything someone watched in the last 24 hours, anything on a watchlist or in favourites, sample media and anything Lantern cannot verify.",
			"Moving keeps files in private recovery storage with exact recovery as a separate review. Catalogue rows, history, progress, version labels and provenance are kept. Retention never deletes or permanently removes media and never turns on library recovery, permanent removal or any automation.",
			fmt.Sprintf("Reviewed library recovery actions (settings revision %d) must stay on; turning them off or changing them pauses retention.", retentionNumber(row, "lifecycle_revision")),
		}
	}
	return retentionObject("id", row["id"].JS(), "action", action, "revision", row["base_revision"].JS(), "digest", row["digest"].JS(), "expiresAt", row["expires_at"].JS(),
		"basis", basis, "days", row["days"].JS(), "mode", mode, "libraries", c.retentionLibraryDTOs(libraries), "scope", scope, "lines", lines), nil
}

func limitLibraryRetentionReviews(w *api.Writing) error {
	if _, err := w.Exec("DELETE FROM library_retention_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?", w.Now()-libraryRetentionDay); err != nil {
		return err
	}
	row, err := firstRow(w, `SELECT (SELECT COUNT(*) FROM library_retention_policy_previews WHERE profile_id=? AND confirmed_at IS NULL AND expires_at>?) +
		(SELECT COUNT(*) FROM library_retention_reviews WHERE profile_id=? AND state='ready' AND expires_at>?) AS n`, w.Profile.ID, w.Now(), w.Profile.ID, w.Now())
	if err == nil && retentionNumber(row, "n") >= 20 {
		err = api.Fail(429, "Finish or wait for an existing retention review before creating another.")
	}
	return err
}
