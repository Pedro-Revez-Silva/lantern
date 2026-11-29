package routes

import (
	"context"
	"errors"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/mediaproc"
	"lantern/internal/subtitleevidence"
)

type subtitleReviewInput struct {
	RequestID string `json:"requestId"`
	subtitleItem
	Action    string            `json:"action"`
	Language  string            `json:"language"`
	CaptionID *string           `json:"captionId"`
	Reason    string            `json:"reason"`
	Methods   []string          `json:"methods"`
	Paid      subtitleOwnerPaid `json:"paid"`
}

type subtitleIdentity struct {
	Device string `json:"dev"`
	Inode  string `json:"ino"`
	Size   string `json:"size"`
	Mtime  string `json:"mtimeNs"`
}

func subtitleFileIdentity(identity subtitleevidence.Identity) subtitleIdentity {
	return subtitleIdentity{identity[0], identity[1], identity[2], identity[3]}
}

func (i subtitleIdentity) fingerprint() string {
	return strings.Join([]string{i.Device, i.Inode, i.Size, i.Mtime}, ":")
}

type subtitleCaptionBinding struct {
	ID        string           `json:"id"`
	Path      string           `json:"path"`
	OwnerPath string           `json:"ownerPath"`
	SHA       string           `json:"sha256"`
	Identity  subtitleIdentity `json:"identity"`
}

type subtitleOwnerBinding struct {
	Media          string                      `json:"media"`
	OwnerMedia     string                      `json:"ownerMedia"`
	Identity       subtitleIdentity            `json:"identity"`
	LibraryID      *string                     `json:"libraryId"`
	Caption        *subtitleCaptionBinding     `json:"caption"`
	OwnerRevision  string                      `json:"ownerRevision"`
	PolicyRevision *int64                      `json:"policyRevision,omitempty"`
	Lock           string                      `json:"lock"`
	LockIdentity   *mediaproc.LifetimeIdentity `json:"lockIdentity,omitempty"`
}

func (b subtitleOwnerBinding) resource(file string) api.ClaimResource {
	var library string
	if b.LibraryID != nil {
		library = *b.LibraryID
	}
	return api.ClaimResource{Scope: "file", ID: file, LibraryID: library, Device: b.Identity.Device, Inode: b.Identity.Inode}
}

func optionalSubtitleText(value any) *string {
	if text, ok := value.(string); ok {
		return &text
	}
	return nil
}

func subtitleReviewBody(r *api.Request) (subtitleReviewInput, error) {
	id := api.Text(func(text string) (string, bool) {
		n := jsstring.Length(text)
		return text, n >= 1 && n <= 100
	})
	fields := []api.Field{
		{Name: "requestId", Check: api.Text(api.Matches(bindingPreviewID))},
		{Name: "titleId", Check: id},
		{Name: "episodeId", Check: api.Nullable(id)},
		{Name: "fileId", Check: id},
		{Name: "action", Check: api.OneOf("generate", "repair", "report")},
		{Name: "language", Check: api.Text(api.Matches(subtitleOwnerLanguage))},
		{Name: "captionId", Check: api.Nullable(id)},
		{Name: "reason", Check: api.OneOf("out_of_sync", "wrong_text", "wrong_language", "missing")},
		{Name: "methods", Check: func(value any) (any, bool) {
			methods, ok := subtitleStringList(value, nil, subtitleOwnerMethods)
			return methods, ok && len(methods) <= 5
		}},
		{Name: "paid", Check: func(value any) (any, bool) {
			paid, err := api.StrictShape(value,
				api.Field{Name: "allowed", Check: api.Boolean()},
				api.Field{Name: "ceilingMicrousd", Check: api.Text(api.Matches(subtitleOwnerCost))})
			return paid, err == nil
		}},
	}
	input, err := shaped(r, true, fields)
	if err != nil {
		return subtitleReviewInput{}, err
	}
	paid := input.value("paid")
	allowed, _ := subtitleValue(paid, "allowed").(bool)
	return subtitleReviewInput{input.text("requestId"),
		subtitleItem{input.text("titleId"), optionalSubtitleText(input.value("episodeId")), input.text("fileId")},
		input.text("action"), input.text("language"), optionalSubtitleText(input.value("captionId")), input.text("reason"),
		input.value("methods").([]string), subtitleOwnerPaid{allowed, subtitleText(paid, "ceilingMicrousd")}}, nil
}

func subtitleCanonical(value any) string {
	raw, err := jsjson.Marshal(value)
	if err != nil {
		return ""
	}
	tree, err := jsjson.Parse(string(raw))
	if err != nil {
		return ""
	}
	return subtitleCanonicalValue(tree)
}

func subtitleCanonicalValue(value any) string {
	switch shape := value.(type) {
	case []any:
		parts := make([]string, 0, len(shape))
		for _, item := range shape {
			parts = append(parts, subtitleCanonicalValue(item))
		}
		return "[" + strings.Join(parts, ",") + "]"
	case *jsjson.Object:
		keys := shape.Keys()
		slices.SortFunc(keys, func(a, b string) int { return slices.Compare(jsstring.Units(a), jsstring.Units(b)) })
		parts := make([]string, 0, len(keys))
		for _, key := range keys {
			raw, _ := jsjson.Marshal(key)
			parts = append(parts, string(raw)+":"+subtitleCanonicalValue(subtitleValue(shape, key)))
		}
		return "{" + strings.Join(parts, ",") + "}"
	default:
		raw, _ := jsjson.Marshal(value)
		return string(raw)
	}
}

func subtitlePolicyHolds(s *api.Scope, binding subtitleOwnerBinding) (bool, error) {
	policy, err := subtitlePolicyOf(s)
	return binding.PolicyRevision != nil && policy.State == "on" && policy.Revision == *binding.PolicyRevision &&
		policy.owner == binding.OwnerRevision, err
}

func subtitleItemFromRow(row media.Row) subtitleItem {
	return subtitleItem{scanText(row, "title_id"), optionalSubtitleText(row["episode_id"].JS()), scanText(row, "file_id")}
}

func (o *subtitleOwnerRoutes) bindingHolds(s *api.Scope, item subtitleItem, language string, b subtitleOwnerBinding) (bool, error) {
	auth, err := authorizeSubtitles(s, o.media, item)
	if err != nil {
		return false, err
	}
	now, present := subtitleevidence.FileIdentity(auth.path)
	if auth.path != b.Media || !present || subtitleFileIdentity(now) != b.Identity {
		return false, nil
	}
	blocked, err := subtitleLayoutBlocked(s, item.FileID)
	if err != nil || blocked != "" {
		return false, err
	}
	if b.Caption == nil {
		return true, nil
	}
	for _, caption := range auth.captions {
		if caption.ID == b.Caption.ID && caption.Language == language && caption.Path == b.Caption.Path {
			now, present := subtitleevidence.FileIdentity(caption.Path)
			return present && subtitleFileIdentity(now) == b.Caption.Identity, nil
		}
	}
	return false, nil
}

func subtitleOpenLifetime(path string, expected *mediaproc.LifetimeIdentity) (*mediaproc.SubtitleLifetime, error) {
	lock, err := mediaproc.OpenSubtitleLifetime(path, expected)
	if err == nil {
		return lock, nil
	}
	status := 503
	if errors.Is(err, mediaproc.ErrLifetimeBusy) {
		status = 409
	}
	return nil, api.Fail(status, "The subtitle owner request could not be protected. Try again.")
}

func (o *subtitleOwnerRoutes) prepareReview(r *api.Request, input subtitleReviewInput, setup subtitleOwnerSetup, caps subtitleCapabilities, policy subtitlePolicy) (subtitleOwnerBinding, authorizedSubtitles, error) {
	var binding subtitleOwnerBinding
	var auth authorizedSubtitles
	var caption subtitleevidence.Caption
	var file *os.File
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		var err error
		auth, err = authorizeSubtitles(s, o.media, input.subtitleItem)
		if err != nil {
			return err
		}
		blocked, err := subtitleLayoutBlocked(s, input.FileID)
		if err != nil {
			return err
		}
		if blocked != "" {
			return api.Fail(409, "This file uses reviewed episode ranges or parts. Owner subtitles are not supported for it.")
		}
		row, err := firstRow(s, "SELECT library_id FROM files WHERE id=?", input.FileID)
		if err != nil {
			return err
		}
		physical, present := subtitleevidence.FileIdentity(auth.path)
		if !present {
			return api.Fail(404, "The media file is no longer available. Rescan the library.")
		}
		ownerPath := setup.mappings.ToOwner(auth.path)
		if ownerPath == "" {
			return api.Fail(409, "This file is outside the owner’s mapped folders.")
		}
		binding = subtitleOwnerBinding{Media: auth.path, OwnerMedia: ownerPath, Identity: subtitleFileIdentity(physical),
			LibraryID: optionalSubtitleText(row["library_id"].JS()), OwnerRevision: caps.Revision, PolicyRevision: &policy.Revision,
			Lock: o.lockPath(setup, input.RequestID)}
		if input.CaptionID != nil {
			found := slices.IndexFunc(auth.captions, func(candidate subtitleevidence.Caption) bool {
				return candidate.ID == *input.CaptionID && candidate.Language == input.Language
			})
			if found < 0 {
				return api.Fail(404, "This subtitle is not available for this version.")
			}
			caption = auth.captions[found]
			file, err = media.OpenForServing(o.media, s, media.LibraryFile(caption.Path))
			if err != nil {
				return api.Fail(409, "The subtitle could not be read unchanged. Try again.")
			}
		}
		return nil
	})
	if file != nil {
		defer file.Close()
	}
	if err != nil || file == nil {
		return binding, auth, err
	}
	read := subtitleevidence.ReadCaption(file, caption.Path)
	if read.Reason != "" {
		return binding, auth, api.Fail(409, "The subtitle could not be read unchanged. Try again.")
	}
	ownerPath := setup.mappings.ToOwner(caption.Path)
	if ownerPath == "" {
		return binding, auth, api.Fail(409, "This subtitle is outside the owner’s mapped folders.")
	}
	binding.Caption = &subtitleCaptionBinding{caption.ID, caption.Path, ownerPath, read.SHA, subtitleFileIdentity(read.Identity)}
	return binding, auth, nil
}

func (o *subtitleOwnerRoutes) captionStillMatches(r *api.Request, binding subtitleOwnerBinding) (bool, error) {
	if binding.Caption == nil {
		return true, nil
	}
	var file *os.File
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		file, _ = media.OpenForServing(o.media, s, media.LibraryFile(binding.Caption.Path))
		return nil
	})
	if file != nil {
		defer file.Close()
	}
	if err != nil {
		return false, err
	}
	read := subtitleevidence.ReadCaption(file, binding.Caption.Path)
	return read.Reason == "" && read.SHA == binding.Caption.SHA, nil
}

type subtitleWireSource struct {
	Path        string `json:"path"`
	Fingerprint string `json:"fingerprint"`
}

type subtitleWireCaption struct {
	subtitleWireSource
	SHA string `json:"sha256"`
}

func subtitlePreviewWire(input subtitleReviewInput, binding subtitleOwnerBinding) *jsjson.Object {
	var caption *subtitleWireCaption
	if value := binding.Caption; value != nil {
		caption = &subtitleWireCaption{subtitleWireSource{value.OwnerPath, value.Identity.fingerprint()}, value.SHA}
	}
	return subtitleOwnerWire(mediaproc.SubtitlePreview, "requestId", input.RequestID, "action", input.Action, "ownerRevision", binding.OwnerRevision,
		"source", subtitleWireSource{binding.OwnerMedia, binding.Identity.fingerprint()}, "language", input.Language,
		"caption", caption, "reason", input.Reason, "methods", input.Methods, "paid", input.Paid)
}

func subtitleReviewReplay(o *subtitleOwnerRoutes, r *api.Request, input subtitleReviewInput, inputDigest string) (*subtitleOwnerRequestDTO, error) {
	var replay *subtitleOwnerRequestDTO
	err := r.Read(func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		row, err := firstRow(s, "SELECT * FROM subtitle_owner_requests WHERE id=?", input.RequestID)
		if err != nil || row == nil {
			return err
		}
		if !jsEqual(row["profile_id"], s.Profile.ID) || !jsEqual(row["input_digest"], inputDigest) {
			return api.Fail(409, "This review id was already used for a different request.")
		}
		switch scanText(row, "state") {
		case "previewing":
			return api.Fail(409, "This review is still being prepared. Try again shortly.")
		case "refused":
			if row["digest"].IsNull() {
				return api.Fail(409, subtitleRefusalMessage(scanText(row, "outcome")))
			}
		}
		result, err := o.dto(s, row)
		replay = &result
		return err
	})
	return replay, err
}

func (o *subtitleOwnerRoutes) review(r *api.Request) (api.Response, error) {
	input, err := subtitleReviewBody(r)
	if err != nil {
		return api.Response{}, err
	}
	inputDigest := digestText(subtitleCanonical(input))
	existing, err := subtitleReviewReplay(o, r, input, inputDigest)
	if err != nil {
		return api.Response{}, err
	}
	if existing != nil {
		return subtitleOwnerJSON(existing, 200), nil
	}
	setup, caps, policy, err := o.usable(r)
	if err != nil {
		return api.Response{}, err
	}
	if err := validateSubtitleIntent(input, caps); err != nil {
		return api.Response{}, err
	}
	if err := expireSubtitleReviews(r); err != nil {
		return api.Response{}, err
	}
	binding, auth, err := o.prepareReview(r, input, setup, caps, policy)
	if err != nil {
		return api.Response{}, err
	}
	lock, err := subtitleOpenLifetime(binding.Lock, nil)
	if err != nil {
		return api.Response{}, err
	}
	identity := lock.Identity()
	binding.LockIdentity = &identity
	request := subtitlePreviewWire(input, binding)
	claim, err := o.reserveSubtitleReview(r, input, binding, request, inputDigest)
	if err != nil {
		lock.Close()
		return api.Response{}, err
	}
	ctx, stop := r.Kernel().WithCancellation(r.Context(), claim.Context())
	outcome := o.call(ctx, mediaproc.SubtitleOwnerCall{Operation: mediaproc.SubtitlePreview, Request: request, Lifetime: lock, Timeout: subtitleOwnerShortCall})
	stop()
	lock.Close()
	result, problem := readSubtitlePreview(outcome, input, setup, binding, auth.captions, r.Kernel().Now())
	if problem == "" {
		if matches, err := o.captionStillMatches(r, binding); err != nil {
			problem = "review_stale"
		} else if !matches {
			problem = "caption_changed"
		}
	}
	problem, err = o.finishSubtitleReview(r, input, inputDigest, binding, result, problem, claim)
	if err != nil {
		claim.Abandon()
		return api.Response{}, err
	}
	if problem != "" {
		return api.Response{}, api.Fail(409, subtitleRefusalMessage(problem))
	}
	return o.requestResponse(r, input.RequestID, 201)
}

func validateSubtitleIntent(input subtitleReviewInput, caps subtitleCapabilities) error {
	if !slices.Contains(caps.Languages, input.Language) {
		return api.Fail(400, "The owner does not manage this language.")
	}
	for _, method := range input.Methods {
		if !slices.Contains(caps.Methods, method) {
			return api.Fail(400, "A chosen method is not available in the owner.")
		}
	}
	ceiling, _ := strconv.ParseInt(input.Paid.Ceiling, 10, 64)
	maximum, _ := strconv.ParseInt(caps.Paid.Maximum, 10, 64)
	if input.Paid.Allowed && ceiling > maximum {
		return api.Fail(400, "The paid ceiling is above the operator’s limit.")
	}
	if (input.Action == "generate") != (input.CaptionID == nil) && input.Action != "report" {
		return api.Fail(400, "Choose a subtitle to repair, or none to generate one.")
	}
	return nil
}

func (o *subtitleOwnerRoutes) reserveSubtitleReview(r *api.Request, input subtitleReviewInput, binding subtitleOwnerBinding,
	request *jsjson.Object, digest string) (*api.Claim, error) {
	check := func(s *api.Scope) error {
		if err := subtitleOwnerAdmin(s); err != nil {
			return err
		}
		valid, err := o.bindingHolds(s, input.subtitleItem, input.Language, binding)
		if err != nil {
			return err
		}
		if !valid {
			return api.Fail(409, "The file or subtitle changed. Review it again.")
		}
		row, err := firstRow(s, "SELECT 1 FROM subtitle_owner_requests WHERE id=?", input.RequestID)
		if err != nil {
			return err
		}
		if row != nil {
			return api.Fail(409, "This review id was already used.")
		}
		totals, err := firstRow(s, `SELECT COUNT(*) total, COALESCE(SUM(profile_id=?),0) mine FROM subtitle_owner_requests WHERE state IN ('previewing','reviewed')`, s.Profile.ID)
		if err != nil {
			return err
		}
		if scanInt(totals, "total") >= 50 || scanInt(totals, "mine") >= 3 {
			return api.Fail(429, "Too many subtitle reviews are waiting. Confirm or cancel one first.")
		}
		return nil
	}
	return r.AcquireRecordedClaim(r.Context(), "conversion", []api.ClaimResource{binding.resource(input.FileID)}, check,
		func(w *api.Writing, claim api.ClaimReference) error {
			encodedRequest, err := jsjson.Marshal(request)
			if err != nil {
				return err
			}
			encodedBinding, err := jsjson.Marshal(binding)
			if err != nil {
				return err
			}
			methods, err := jsjson.Marshal(input.Methods)
			if err != nil {
				return err
			}
			now := w.Now()
			paid, ceiling := 0, "0"
			if input.Paid.Allowed {
				paid, ceiling = 1, input.Paid.Ceiling
			}
			_, err = w.Exec(`INSERT INTO subtitle_owner_requests
				(id,profile_id,account_id,title_id,episode_id,file_id,caption_id,action,language,reason,methods,paid_allowed,ceiling_microusd,
				input_digest,owner_request,binding,state,claim_id,claim_owner,created_at,expires_at,updated_at)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'previewing',?,?,?,?,?)`, input.RequestID, w.Profile.ID, w.Profile.AccountID,
				input.TitleID, input.EpisodeID, input.FileID, input.CaptionID, input.Action, input.Language, input.Reason, string(methods),
				paid, ceiling, digest, string(encodedRequest), string(encodedBinding), claim.ID, claim.Owner, now, now+subtitleOwnerReviewMS, now)
			if err != nil {
				return err
			}
			return recordSubtitleOwnerEvent(w, input.RequestID, "previewing", "previewing", w.Profile.ID, nil)
		})
}

type subtitlePreviewReply struct {
	review  subtitleReviewedResult
	digest  string
	expires int64
}

var subtitleExpiryNumber = regexp.MustCompile(`^[0-9]{1,16}$`)

func readSubtitlePreview(outcome mediaproc.SubtitleOwnerOutcome, input subtitleReviewInput, setup subtitleOwnerSetup,
	binding subtitleOwnerBinding, captions []subtitleevidence.Caption, now int64) (subtitlePreviewReply, string) {
	var result subtitlePreviewReply
	reply := outcome.Reply
	if reply == nil {
		if outcome.Sent {
			return result, "owner_reply_lost"
		}
		return result, "owner_unavailable"
	}
	if subtitleValue(reply, "ok") != true {
		if code := subtitleText(reply, "refusal"); subtitleOwnerCode.MatchString(code) {
			return result, code
		}
		return result, "owner_refused"
	}
	review := subtitleObject(subtitleValue(reply, "review"))
	source := subtitleValue(review, "source")
	target := subtitleObject(subtitleValue(review, "target"))
	targetPath, targetNamed := subtitleValue(target, "path").(string)
	expires := subtitleText(reply, "expiresAt")
	digest := subtitleText(reply, "digest")
	effects, effectOK := subtitleStringList(subtitleValue(review, "effects"), subtitleOwnerCode, nil)
	dependents, dependentOK := subtitleValue(review, "dependents").([]any)
	if subtitleValue(reply, "requestId") != input.RequestID || !bindingDigest.MatchString(digest) ||
		subtitleValue(reply, "state") != "previewed" || !subtitleExpiryNumber.MatchString(expires) ||
		subtitleValue(review, "ownerRevision") != binding.OwnerRevision || subtitleValue(source, "path") != binding.OwnerMedia ||
		subtitleValue(source, "fingerprint") != binding.Identity.fingerprint() || subtitleValue(review, "language") != input.Language ||
		!targetNamed || subtitleCanonical(subtitleValue(review, "methods")) != subtitleCanonical(input.Methods) ||
		subtitleCanonical(subtitleValue(review, "paid")) != subtitleCanonical(input.Paid) || !effectOK || !dependentOK {
		return result, "unsupported_interface"
	}
	local := setup.mappings.ToLocal(targetPath)
	if local == "" {
		return result, "path_not_mapped"
	}
	var captionID *string
	if caption := binding.Caption; caption != nil {
		if local != caption.Path || subtitleValue(target, "sha256") != caption.SHA || subtitleValue(target, "fingerprint") != caption.Identity.fingerprint() {
			return result, "caption_changed"
		}
		captionID = &caption.ID
	} else {
		sha, present := target.Get("sha256")
		if !present || sha != nil || slices.ContainsFunc(captions, func(caption subtitleevidence.Caption) bool { return caption.Path == local }) {
			return result, "target_exists_unreviewed"
		}
		if _, err := os.Lstat(local); err == nil {
			return result, "target_exists_unreviewed"
		}
	}
	effect := "unchanged"
	switch {
	case input.Action == "generate":
		effect = "publish_new"
	case input.Action == "repair":
		effect = "replace"
	case captionID != nil:
		effect = "withdraw"
	}
	affected := []subtitleAffected{{captionID, input.Language, effect}}
	for _, entry := range dependents {
		language := subtitleText(entry, "language")
		path, named := subtitleValue(entry, "path").(string)
		internal, internalOK := subtitleValue(entry, "internal").(bool)
		if !subtitleOwnerLanguage.MatchString(language) || !named || !bindingDigest.MatchString(subtitleText(entry, "sha256")) ||
			!internalOK || subtitleValue(entry, "effect") != "unchanged" {
			return result, "unsupported_interface"
		}
		var related *string
		if !internal {
			local := setup.mappings.ToLocal(path)
			for _, caption := range captions {
				if caption.Path == local {
					related = &caption.ID
					break
				}
			}
		}
		affected = append(affected, subtitleAffected{related, language, "unchanged"})
	}
	at, err := strconv.ParseInt(expires, 10, 64)
	if err != nil || at > ownerMaxInteger {
		return result, "unsupported_interface"
	}
	return subtitlePreviewReply{subtitleReviewedResult{affected, effects, local}, digest, min(at, now+subtitleOwnerReviewMS)}, ""
}

func subtitleRefusalMessage(code string) string {
	messages := map[string]string{
		"source_changed":                    "The file changed, or the owner sees a different file. Rescan and review again.",
		"source_not_owned":                  "The subtitle owner does not manage this file yet.",
		"owner_record_stale":                "The subtitle owner has not caught up with this file yet. Try again later.",
		"caption_changed":                   "The subtitle changed. Review it again.",
		"caption_not_owned":                 "This subtitle is not one the owner published. It cannot be repaired here.",
		"caption_not_owner_output":          "This subtitle is not one the owner published. It cannot be repaired here.",
		"target_exists_unreviewed":          "A subtitle file already occupies the owner’s destination for this language.",
		"caption_record_present":            "The owner already has a subtitle for this language.",
		"language_not_configured":           "The owner does not manage this language.",
		"method_unavailable":                "A chosen method is not available in the owner.",
		"owner_revision_changed":            "The subtitle owner changed. Review and turn requests on again.",
		"paid_ceiling_above_operator_limit": "The paid ceiling is above the operator’s limit.",
		"report_already_pending":            "A problem report for this language is already pending in the owner.",
		"owner_reply_lost":                  "The subtitle owner did not answer. Nothing was requested; review again.",
		"owner_unavailable":                 "The subtitle owner did not answer. Nothing was requested; review again.",
	}
	if message := messages[code]; message != "" {
		return message
	}
	return "The subtitle owner refused this review. Nothing was changed."
}

func (o *subtitleOwnerRoutes) finishSubtitleReview(r *api.Request, input subtitleReviewInput, inputDigest string, binding subtitleOwnerBinding,
	result subtitlePreviewReply, reason string, claim *api.Claim) (string, error) {
	protection, _ := mediaproc.OpenSubtitleLifetime(binding.Lock, binding.LockIdentity)
	if protection != nil {
		defer protection.Close()
	}
	finish := func(w subtitleOwnerWriter, row media.Row, problem string) error {
		if problem != "" {
			if _, err := w.Exec("UPDATE subtitle_owner_requests SET state='refused',outcome=?,updated_at=? WHERE id=? AND state='previewing'",
				problem, w.Now(), input.RequestID); err != nil {
				return err
			}
			if err := recordSubtitleOwnerEvent(w, input.RequestID, "refused", "refused", r.Profile.ID, map[string]string{"outcome": problem}); err != nil {
				return err
			}
		} else {
			digest := digestText(subtitleCanonical(map[string]any{"id": input.RequestID, "input": inputDigest, "owner": result.digest,
				"binding": binding, "review": result.review}))
			review, err := jsjson.Marshal(result.review)
			if err != nil {
				return err
			}
			if _, err := w.Exec("UPDATE subtitle_owner_requests SET state='reviewed',owner_digest=?,review=?,digest=?,expires_at=?,updated_at=? WHERE id=? AND state='previewing'",
				result.digest, string(review), digest, result.expires, w.Now(), input.RequestID); err != nil {
				return err
			}
			if err := recordSubtitleOwnerEvent(w, input.RequestID, "reviewed", "reviewed", r.Profile.ID, nil); err != nil {
				return err
			}
		}
		return settleSubtitleProtection(w, row, protection)
	}
	err := r.Write(func(w *api.Writing) error {
		row, err := subtitleOwnedRow(&w.Scope, input.RequestID)
		if err != nil {
			return err
		}
		if reason == "" {
			valid, verifyErr := o.bindingHolds(&w.Scope, input.subtitleItem, input.Language, binding)
			policy, policyErr := subtitlePolicyHolds(&w.Scope, binding)
			if subtitleOwnerAdmin(&w.Scope) != nil || verifyErr != nil || !valid || policyErr != nil || !policy ||
				result.expires <= w.Now() || !jsEqual(row["state"], "previewing") || claim.Check(&w.Scope) != nil {
				reason = "review_stale"
			}
		}
		return finish(w, row, reason)
	})
	var responseError *api.Error
	if errors.As(err, &responseError) && (responseError.Status == 401 || responseError.Status == 403 || responseError.Status == 409) || errors.Is(err, context.Canceled) {
		reason = "review_stale"
		err = r.Kernel().BackgroundWrite(r.Kernel().Context(), func(w *api.Background) error {
			row, err := firstRow(w, "SELECT * FROM subtitle_owner_requests WHERE id=? AND state='previewing' AND profile_id=?", input.RequestID, r.Profile.ID)
			if err != nil || row == nil {
				return err
			}
			return finish(w, row, reason)
		})
	}
	claim.Abandon()
	return reason, err
}

func settleSubtitleProtection(w subtitleOwnerWriter, row media.Row, protection *mediaproc.SubtitleLifetime) error {
	id := row["id"].JS()
	if protection == nil || protection.Verify() != nil {
		_, err := w.Exec("UPDATE subtitle_owner_requests SET held=1,updated_at=? WHERE id=?", w.Now(), id)
		return err
	}
	if !row["claim_id"].IsNull() && !row["claim_owner"].IsNull() {
		if _, err := w.Exec("DELETE FROM media_claims WHERE id=? AND owner=?", row["claim_id"].JS(), row["claim_owner"].JS()); err != nil {
			return err
		}
	}
	_, err := w.Exec("UPDATE subtitle_owner_requests SET claim_id=NULL,claim_owner=NULL,held=0,updated_at=? WHERE id=?", w.Now(), id)
	return err
}
