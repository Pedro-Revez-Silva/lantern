package routes

import (
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/fileeffects"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/nodepath"
	"lantern/internal/store"
)

const libraryRetentionPath = "manage/library-retention"

var libraryRetentionCursor = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

func (c *libraryCleanup) retentionRoute() api.Route {
	return api.Route{Group: LibraryCleanupGroup, Method: "*", Path: libraryRetentionPath + "/*",
		NotReady: "library cleanup awaits review", StartupOnly: true, Handle: c.retentionHTTP,
		Tables: []store.Table{
			{Name: "library_retention_policy", Columns: []string{"state", "revision", "days", "libraries", "participants"}},
			{Name: "library_retention_policy_events", Columns: []string{"id", "revision", "at"}},
			{Name: "library_retention_policy_previews", Columns: []string{"id", "digest", "confirmed_at"}},
			{Name: "library_retention_worker", Columns: []string{"lease_owner", "policy_revision", "cursor_after", "next_pass_at"}},
			{Name: "library_retention_proposals", Columns: []string{"id", "policy_revision", "state"}},
			{Name: "library_retention_proposal_items", Columns: []string{"group_id", "evidence", "state"}},
			{Name: "library_retention_decisions", Columns: []string{"file_id", "policy_revision", "kind", "ref"}},
			{Name: "library_retention_reviews", Columns: []string{"id", "quarantine_preview_id", "state", "operation_id"}},
			{Name: "library_retention_audit", Columns: []string{"id", "policy_revision", "kind"}},
		},
	}
}

func (c *libraryCleanup) retentionHTTP(r *api.Request) (response api.Response, err error) {
	key, limit := "library-retention:write:", 20
	if r.HTTP.Method == http.MethodGet {
		key, limit = "library-retention:read:", 120
	}
	if err := r.RateLimit(key+r.Device, limit); err != nil {
		return api.Response{}, err
	}
	defer func() {
		_ = c.pauseLibraryRetention(r.Context(), r.Kernel())
		if err == nil {
			response.CacheControl = "private, no-store"
			err = r.Read(libraryRetentionAdmin)
		}
	}()
	if err := r.Read(libraryRetentionAdmin); err != nil {
		return api.Response{}, err
	}
	path, _ := nodepath.APIPath(nodepath.Pathname(r.HTTP))
	parts := strings.Split(strings.TrimPrefix(path, libraryRetentionPath+"/"), "/")
	switch r.HTTP.Method {
	case http.MethodGet:
		return c.retentionRead(r, parts)
	case http.MethodPost:
		if r.SearchSize() != 0 {
			return api.Response{}, api.Fail(400, "Library retention writes take no query parameters.")
		}
		return c.retentionPost(r, parts)
	default:
		return api.Response{}, api.Fail(404, "Unknown library retention endpoint.")
	}
}

func libraryRetentionPage(query string, allowed bool) (string, error) {
	params := slices.DeleteFunc(strings.Split(query, "&"), func(s string) bool { return s == "" })
	if len(params) == 0 {
		return "", nil
	}
	failure := api.Fail(400, "Check the library retention request.")
	if !allowed || len(params) != 1 {
		return "", failure
	}
	name, value, found := strings.Cut(params[0], "=")
	name, nameErr := url.QueryUnescape(name)
	value, valueErr := url.QueryUnescape(value)
	if !found || nameErr != nil || valueErr != nil || name != "cursor" || !libraryRetentionCursor.MatchString(value) {
		return "", failure
	}
	return value, nil
}

func (c *libraryCleanup) retentionRead(r *api.Request, parts []string) (api.Response, error) {
	proposal := len(parts) == 2 && parts[0] == "proposals" && fileeffects.ValidID(parts[1])
	browse := proposal || len(parts) == 1 && (parts[0] == "libraries" || parts[0] == "proposals")
	cursor, err := libraryRetentionPage(r.HTTP.URL.RawQuery, browse)
	if err != nil {
		return api.Response{}, err
	}
	switch {
	case len(parts) == 1 && parts[0] == "status":
		return c.retentionStatus(r)
	case len(parts) == 1 && parts[0] == "libraries":
		return c.retentionLibraries(cursor)
	case len(parts) == 1 && parts[0] == "proposals":
		return c.retentionProposals(r, cursor)
	case proposal:
		return c.retentionProposal(r, parts[1], cursor)
	case len(parts) == 2 && parts[0] == "policy-previews" && fileeffects.ValidID(parts[1]):
		return c.retentionPolicyReview(r, parts[1])
	case len(parts) == 2 && parts[0] == "reviews" && fileeffects.ValidID(parts[1]):
		return c.retentionReview(r, parts[1])
	default:
		return api.Response{}, api.Fail(404, "Unknown library retention endpoint.")
	}
}

func (c *libraryCleanup) retentionPost(r *api.Request, parts []string) (api.Response, error) {
	var run func(any) (api.Response, error)
	switch {
	case len(parts) == 1 && parts[0] == "policy-previews":
		run = func(value any) (api.Response, error) { return c.previewRetentionPolicy(r, value) }
	case len(parts) == 1 && parts[0] == "review-previews":
		run = func(value any) (api.Response, error) { return c.previewRetentionMove(r, value) }
	case len(parts) == 3 && fileeffects.ValidID(parts[1]):
		switch {
		case parts[0] == "policy-previews" && parts[2] == "confirm":
			run = func(value any) (api.Response, error) { return c.confirmRetentionPolicy(r, parts[1], value) }
		case parts[0] == "review-previews" && parts[2] == "confirm":
			run = func(value any) (api.Response, error) { return c.confirmRetentionMove(r, parts[1], value) }
		case parts[0] == "proposals" && parts[2] == "dismiss":
			run = func(value any) (api.Response, error) { return c.dismissRetentionProposal(r, parts[1], value) }
		}
	}
	if run == nil {
		return api.Response{}, api.Fail(404, "Unknown library retention endpoint.")
	}
	value, err := r.ReadStrictJSON(recordingCleanupFields)
	if err != nil {
		return api.Response{}, err
	}
	if err := r.Read(libraryRetentionAdmin); err != nil {
		return api.Response{}, err
	}
	return run(value)
}

func libraryRetentionConfirmation(value any) (string, error) {
	obj, ok := value.(*jsjson.Object)
	if !ok || obj.Len() != 2 || cleanupField(obj, "acknowledge") != true {
		return "", api.Fail(400, libraryRetentionFields)
	}
	digest, ok := cleanupField(obj, "digest").(string)
	if !ok || !fileeffects.ValidHash(digest) {
		return "", api.Fail(400, libraryRetentionFields)
	}
	return digest, nil
}

type libraryRetentionConfiguration struct {
	action    string
	revision  int64
	days      int64
	libraries []string
}

func (c *libraryCleanup) retentionConfiguration(input any) (libraryRetentionConfiguration, error) {
	refusal := api.Fail(400, libraryRetentionFields)
	obj, ok := input.(*jsjson.Object)
	if !ok {
		return libraryRetentionConfiguration{}, refusal
	}
	action, _ := cleanupField(obj, "action").(string)
	revision, ok := cleanupRevision(cleanupField(obj, "expectedRevision"))
	if !ok {
		return libraryRetentionConfiguration{}, refusal
	}
	value := libraryRetentionConfiguration{action: action, revision: revision, libraries: []string{}}
	if action == "disable" && obj.Len() == 2 {
		return value, nil
	}
	if action != "configure" || obj.Len() != 6 || cleanupField(obj, "basis") != libraryRetentionBasis || cleanupField(obj, "mode") != "propose" {
		return libraryRetentionConfiguration{}, refusal
	}
	days, valid := cleanupRevision(cleanupField(obj, "days"))
	libraries, ok := cleanupField(obj, "libraries").([]any)
	if !valid || days < 7 || days > 3650 || !ok || len(libraries) == 0 || len(libraries) > 32 {
		return libraryRetentionConfiguration{}, refusal
	}
	for _, entry := range libraries {
		id, ok := entry.(string)
		if !ok || !libraryRetentionID.MatchString(id) {
			return libraryRetentionConfiguration{}, refusal
		}
		value.libraries = append(value.libraries, id)
	}
	slices.Sort(value.libraries)
	if len(slices.Compact(slices.Clone(value.libraries))) != len(value.libraries) {
		return libraryRetentionConfiguration{}, api.Fail(400, "Choose each library only once.")
	}
	for _, id := range value.libraries {
		if c.retentionDescriptor(id).ID == "" {
			return libraryRetentionConfiguration{}, api.Fail(409, "A chosen library is unavailable. Choose libraries again.")
		}
	}
	value.days = days
	return value, nil
}

func (c *libraryCleanup) previewRetentionPolicy(r *api.Request, input any) (api.Response, error) {
	value, err := c.retentionConfiguration(input)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.pauseLibraryRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	configure := value.action == "configure"
	if configure {
		if err := c.refreshPolicy(r.Context(), r.Kernel()); err != nil {
			return api.Response{}, err
		}
		resolved := c.media.Resolve()
		if err := r.Read(func(s *api.Scope) error {
			return c.requireRetentionPrerequisites(s, value.libraries, &resolved)
		}); err != nil {
			return api.Response{}, err
		}
	}
	var review media.Row
	err = r.Write(func(w *api.Writing) error {
		if err := libraryRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		row, err := libraryRetentionRow(w)
		if err != nil {
			return err
		}
		if policyRevision(row) != value.revision {
			return api.Fail(409, "Library retention changed. Review the current state again.")
		}
		if !configure && policyState(row) == "off" {
			return api.Fail(409, "Library retention is already off.")
		}
		var days, fingerprint, participants, profiles, households, lifecycleRevision any
		if configure {
			if err := c.requireRetentionPrerequisites(w, value.libraries, nil); err != nil {
				return err
			}
			fingerprint, err = c.retentionFingerprint(value.libraries)
			if err != nil {
				return err
			}
			scope, err := readLibraryRetentionScope(w)
			if err != nil {
				return err
			}
			participants, err = scope.fingerprint()
			if err != nil {
				return err
			}
			lifecycle, err := libraryPolicyRow(w)
			if err != nil {
				return err
			}
			days, profiles, households, lifecycleRevision = value.days, len(scope.participants), scope.households, policyRevision(lifecycle)
		}
		if err := limitLibraryRetentionReviews(w); err != nil {
			return err
		}
		key, at := newID(), w.Now()
		libraries, err := jsjson.Marshal(value.libraries)
		if err != nil {
			return err
		}
		proof := jsjson.NewObject()
		proof.Set("key", key)
		proof.Set("actor", w.Profile.ID)
		proof.Set("account", w.Profile.AccountID)
		proof.Set("action", value.action)
		proof.Set("base", value.revision)
		proof.Set("days", days)
		proof.Set("libraries", string(libraries))
		proof.Set("libraryFingerprint", fingerprint)
		proof.Set("participants", participants)
		proof.Set("participantCount", profiles)
		proof.Set("householdCount", households)
		proof.Set("lifecycleRevision", lifecycleRevision)
		proof.Set("at", at)
		digest, err := cleanupDigest(proof)
		if err != nil {
			return err
		}
		if _, err := w.Exec("INSERT INTO library_retention_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", key, w.Profile.ID, w.Profile.AccountID, value.action,
			value.revision, days, string(libraries), fingerprint, participants, profiles, households, lifecycleRevision, digest, at, at+libraryReviewMS, nil, nil); err != nil {
			return err
		}
		review, err = readLibraryRetentionPolicyPreview(w, w.Profile, key)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	reply, err := c.retentionPolicyReviewDTO(review)
	return purgeResponse(http.StatusCreated, reply, err)
}

func readLibraryRetentionPolicyPreview(q recordingQueries, profile api.Profile, id string) (media.Row, error) {
	row, err := firstRow(q, "SELECT * FROM library_retention_policy_previews WHERE id=? AND profile_id=? AND account_id=?", id, profile.ID, profile.AccountID)
	if err == nil && row == nil {
		err = api.Fail(404, libraryRetentionSettingsMissing)
	}
	return row, err
}

func (c *libraryCleanup) retentionPolicyReview(r *api.Request, id string) (api.Response, error) {
	var response any
	err := r.Read(func(s *api.Scope) error {
		row, err := readLibraryRetentionPolicyPreview(s, s.Profile, id)
		if err != nil {
			return err
		}
		view, err := c.retentionPolicyReviewDTO(row)
		if err != nil {
			return err
		}
		confirmed := row["confirmed_at"].JS() != nil
		response = retentionObject("review", view, "confirmed", confirmed, "appliedRevision", row["applied_revision"].JS(),
			"expired", !confirmed && api.Number(row["expires_at"].JS()) <= float64(s.Now()))
		return nil
	})
	return api.JSON(response), err
}

func (c *libraryCleanup) confirmRetentionPolicy(r *api.Request, id string, value any) (api.Response, error) {
	digest, err := libraryRetentionConfirmation(value)
	if err != nil {
		return api.Response{}, err
	}
	if err := c.pauseLibraryRetention(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	if err := c.refreshPolicy(r.Context(), r.Kernel()); err != nil {
		return api.Response{}, err
	}
	var action string
	var revision int64
	var replayed bool
	err = r.Write(func(w *api.Writing) error {
		if err := libraryRetentionAdmin(&w.Scope); err != nil {
			return err
		}
		preview, err := readLibraryRetentionPolicyPreview(w, w.Profile, id)
		if err != nil {
			return err
		}
		action = scanText(preview, "action")
		if scanText(preview, "digest") != digest {
			return api.Fail(409, "This settings review changed. Review the current state again.")
		}
		if preview["confirmed_at"].JS() != nil {
			revision, replayed = retentionNumber(preview, "applied_revision"), true
			return nil
		}
		if api.Number(preview["expires_at"].JS()) <= float64(w.Now()) {
			return api.Fail(409, "This settings review expired. Review again.")
		}
		row, err := libraryRetentionRow(w)
		if err != nil {
			return err
		}
		if policyRevision(row) != retentionNumber(preview, "base_revision") || action == "disable" && policyState(row) == "off" {
			return api.Fail(409, "Library retention changed after this review. Review again.")
		}
		revision = policyRevision(row) + 1
		if action == "configure" {
			err = c.activateRetention(w, preview, revision)
		} else {
			_, err = w.Exec("UPDATE library_retention_policy SET state='off',revision=?,reason='disabled',updated_at=? WHERE id='library'", revision, w.Now())
			if err == nil {
				err = writeLibraryRetentionEvent(w, revision, "disabled", "off", w.Profile.ID, w.Profile.AccountID, row, "disabled")
			}
		}
		if err != nil {
			return err
		}
		_, err = w.Exec("UPDATE library_retention_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?", w.Now(), revision, id)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	if action == "configure" && !replayed {
		select {
		case c.retentionWake <- struct{}{}:
		default:
		}
	}
	var result any
	err = r.Read(func(s *api.Scope) error {
		row, err := libraryRetentionRow(s)
		if err != nil {
			return err
		}
		view, err := c.retentionPolicyDTO(row)
		if err != nil {
			return err
		}
		result = retentionObject("reviewId", id, "reviewDigest", digest, "action", action, "appliedRevision", revision, "replayed", replayed,
			"superseded", policyRevision(row) != revision, "policy", view)
		return nil
	})
	return api.JSON(result), err
}

func (c *libraryCleanup) activateRetention(w *api.Writing, preview media.Row, revision int64) error {
	libraries, err := libraryRetentionList(preview, "libraries")
	if err != nil {
		return err
	}
	if err := c.requireRetentionPrerequisites(w, libraries, nil); err != nil {
		return err
	}
	scope, err := readLibraryRetentionScope(w)
	if err != nil {
		return err
	}
	participants, err := scope.fingerprint()
	if err != nil {
		return err
	}
	fingerprint, err := c.retentionFingerprint(libraries)
	if err != nil {
		return err
	}
	lifecycle, err := libraryPolicyRow(w)
	if err != nil {
		return err
	}
	if participants != scanText(preview, "participants") || fingerprint != scanText(preview, "library_fingerprint") ||
		policyRevision(lifecycle) != retentionNumber(preview, "lifecycle_revision") {
		return api.Fail(409, "Profiles, libraries or reviewed library recovery actions changed. Review again.")
	}
	if _, err := w.Exec(`UPDATE library_retention_policy SET state='active',revision=?,days=?,libraries=?,library_fingerprint=?,
		participants=?,participant_count=?,household_count=?,profile_id=?,account_id=?,lifecycle_revision=?,reason='configured',updated_at=? WHERE id='library'`,
		revision, preview["days"].JS(), preview["libraries"].JS(), fingerprint, participants, preview["participant_count"].JS(),
		preview["household_count"].JS(), w.Profile.ID, w.Profile.AccountID, policyRevision(lifecycle), w.Now()); err != nil {
		return err
	}
	if err := writeLibraryRetentionEvent(w, revision, "configured", "active", w.Profile.ID, w.Profile.AccountID, preview, "configured"); err != nil {
		return err
	}
	_, err = w.Exec("UPDATE library_retention_worker SET policy_revision=?,cursor_library=0,cursor_after='',next_pass_at=0 WHERE id='library'", revision)
	return err
}

func retentionObject(pairs ...any) *jsjson.Object {
	result := jsjson.NewObject()
	for i := 0; i < len(pairs); i += 2 {
		result.Set(pairs[i].(string), pairs[i+1])
	}
	return result
}
