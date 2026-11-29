package routes

import (
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
)

const extensionReviewMissing = "This review is unavailable. Review the new provider episodes again."

type extensionListed struct {
	Season     int64   `json:"season"`
	Episode    int64   `json:"episode"`
	ProviderID int64   `json:"providerEpisodeId"`
	Name       string  `json:"name"`
	AirDate    *string `json:"airDate"`
}

func (v extensionListed) label() string {
	if v.Season == 0 {
		return fmt.Sprintf("Special %d", v.Episode)
	}
	return fmt.Sprintf("S%d E%d", v.Season, v.Episode)
}

type extensionCurrent struct {
	ProviderID int64   `json:"providerEpisodeId"`
	Name       string  `json:"name"`
	AirDate    *string `json:"airDate"`
}

type extensionPrior struct {
	Season        int64            `json:"season"`
	Episode       int64            `json:"episode"`
	Generation    int64            `json:"generation"`
	SavedName     string           `json:"savedName"`
	NativeID      *string          `json:"episodeId"`
	RecordedID    *int64           `json:"recordedId"`
	Current       extensionCurrent `json:"current"`
	NeedsBaseline bool             `json:"needsBaseline"`
}

type extensionClassification struct {
	prior      []extensionPrior
	candidates []extensionListed
	baseline   bool
}

func classifyMetadataExtension(decisions []attachmentDecision, facts attachmentProviderFacts, payload attachmentPayload) (extensionClassification, error) {
	out := extensionClassification{prior: []extensionPrior{}, candidates: []extensionListed{}}
	if payload.IDs == nil {
		return out, api.Fail(502, "The provider did not list a unique stable identifier for every episode, so new episodes cannot be reviewed safely.")
	}
	at, byID, byName := map[string]extensionListed{}, map[int64]extensionListed{}, map[string][]extensionListed{}
	var listing []extensionListed
	for _, season := range facts.Seasons {
		for _, episode := range season.Episodes {
			key := metadataCoordinate(season.Number, episode.Number)
			value, _ := payload.IDs.Get(key)
			id, _ := value.(int64)
			item := extensionListed{Season: season.Number, Episode: episode.Number, ProviderID: id, Name: episode.Name, AirDate: episode.AirDate}
			at[key], byID[id] = item, item
			byName[item.Name] = append(byName[item.Name], item)
			listing = append(listing, item)
		}
	}
	decided, recorded := map[string]bool{}, map[int64]bool{}
	var conflicts []string
	for _, d := range decisions {
		key := metadataCoordinate(d.season, d.episode)
		decided[key] = true
		now, listed := at[key]
		label := (extensionListed{Season: d.season, Episode: d.episode}).label()
		if d.providerID != nil {
			recorded[*d.providerID] = true
			if !listed || now.ProviderID != *d.providerID {
				moved, moves := byID[*d.providerID]
				message := label + " is no longer listed"
				if listed {
					message = label + " now lists a different provider episode"
					if moves {
						message += "; the recorded one is now " + moved.label()
					}
				} else if moves {
					message += " (its recorded provider episode is now " + moved.label() + ")"
				}
				conflicts = append(conflicts, message)
				continue
			}
		} else {
			if !listed {
				conflicts = append(conflicts, fmt.Sprintf("%s “%s” is no longer listed", label, d.name))
				continue
			}
			if now.Name != d.name {
				conflicts = append(conflicts, fmt.Sprintf("%s now reads “%s”; the attachment recorded “%s”", label, now.Name, d.name))
				continue
			}
			same := byName[d.name]
			if len(same) > 1 {
				labels := []string{}
				for _, item := range same[:min(3, len(same))] {
					labels = append(labels, item.label())
				}
				conflicts = append(conflicts, fmt.Sprintf("“%s” is listed %d times (%s), so %s is ambiguous", d.name, len(same), strings.Join(labels, ", "), label))
				continue
			}
		}
		out.prior = append(out.prior, extensionPrior{
			Season: d.season, Episode: d.episode, Generation: d.generation, SavedName: d.name,
			NativeID: d.nativeID, RecordedID: d.providerID, NeedsBaseline: d.providerID == nil,
			Current: extensionCurrent{ProviderID: now.ProviderID, Name: now.Name, AirDate: now.AirDate},
		})
		out.baseline = out.baseline || d.providerID == nil
	}
	for _, item := range listing {
		if !decided[metadataCoordinate(item.Season, item.Episode)] {
			if recorded[item.ProviderID] {
				conflicts = append(conflicts, item.label()+" lists a provider episode an earlier decision already recorded")
			}
			out.candidates = append(out.candidates, item)
		}
	}
	if len(conflicts) != 0 {
		count := "an earlier decision"
		if len(conflicts) > 1 {
			count = fmt.Sprintf("%d earlier decisions", len(conflicts))
		}
		description := strings.Join(conflicts[:min(3, len(conflicts))], "; ")
		if len(conflicts) > 3 {
			description += "; …"
		}
		return out, api.Fail(409, fmt.Sprintf("The provider’s current listing disagrees with %s: %s. Earlier decisions cannot be changed, so new provider episodes cannot be reviewed while the listing disagrees.", count, description))
	}
	return out, nil
}

type metadataExtensionState struct {
	title       attachmentTitleState
	decisions   []attachmentDecision
	generations []attachmentGeneration
	revision    string
}

func (s metadataExtensionState) generation() int64 {
	if len(s.generations) == 0 {
		return 0
	}
	return s.generations[len(s.generations)-1].Generation
}

func (h MetadataService) extensionState(s *api.Scope, titleID string, check bool) (metadataExtensionState, error) {
	var out metadataExtensionState
	var err error
	out.title, err = h.attachmentState(s, titleID)
	if err != nil {
		return out, err
	}
	out.decisions, err = attachmentDecisions(s, titleID)
	if err != nil {
		return out, err
	}
	if check {
		if reason := out.title.extensionIneligible(out.decisions); reason != "" {
			status := 409
			if reason == "Movie and series metadata is not configured on this server." {
				status = 503
			}
			return out, api.Fail(status, reason)
		}
		if err := out.title.verifyProviderOwnership(s, out.title.providerID); err != nil {
			return out, err
		}
	}
	out.generations, err = attachmentGenerations(s, titleID)
	if err != nil {
		return out, err
	}
	out.revision, err = attachmentEffectiveRevision(titleID, out.title.originalChange, out.generations)
	return out, err
}

func (h MetadataService) extensionFacts(r *api.Request) (api.Response, error) {
	titleID := r.Param("title")
	var first metadataExtensionState
	err := r.Read(func(s *api.Scope) error {
		var err error
		first, err = h.extensionState(s, titleID, true)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	facts, payload, err := h.gatherAttachment(r, first.title.providerID)
	if err != nil {
		return api.Response{}, err
	}
	var classified extensionClassification
	err = r.Read(func(s *api.Scope) error {
		current, err := h.extensionState(s, titleID, true)
		if err != nil {
			return err
		}
		if current.revision != first.revision {
			return api.Fail(409, "This attachment changed while the provider episodes were loading. Load them again.")
		}
		classified, err = classifyMetadataExtension(current.decisions, facts, payload)
		return err
	})
	return api.JSON(struct {
		ProviderID int64             `json:"providerId"`
		Digest     string            `json:"providerDigest"`
		Revision   string            `json:"revision"`
		Name       string            `json:"name"`
		Count      int               `json:"episodeCount"`
		Baseline   bool              `json:"baselineRequired"`
		Prior      []extensionPrior  `json:"prior"`
		Candidates []extensionListed `json:"candidates"`
	}{first.title.providerID, facts.ProviderDigest, first.revision, facts.Name, facts.EpisodeCount, classified.baseline, classified.prior, classified.candidates}), err
}

type extensionPreviewLeft struct {
	Season     int64  `json:"providerSeason"`
	Episode    int64  `json:"providerEpisode"`
	ProviderID int64  `json:"providerEpisodeId"`
	Name       string `json:"providerName"`
}

type extensionPreviewLink struct {
	extensionPreviewLeft
	Native attachmentPreviewRename `json:"episode"`
}

type extensionStoredLeft struct {
	extensionPreviewLeft
	AirDate *string `json:"airDate"`
}

type extensionStoredLink struct {
	extensionStoredLeft
	Native attachmentPreviewRename `json:"episode"`
}

type storedExtensionPreview struct {
	AttachmentChangeID string                `json:"attachmentChangeId"`
	Generation         int64                 `json:"generation"`
	ProviderName       string                `json:"providerName"`
	Baseline           []extensionListed     `json:"baseline"`
	Links              []extensionStoredLink `json:"links"`
	Unlinked           []extensionStoredLeft `json:"unlinked"`
}

type extensionCounts struct {
	Linked   int `json:"linked"`
	Unlinked int `json:"unlinked"`
}

type extensionBaseline struct {
	Required bool `json:"required"`
	Count    int  `json:"count"`
	extensionCounts
}

type extensionProvider struct {
	ID   int64  `json:"id"`
	Name string `json:"name"`
}

type extensionEffects struct {
	FilesKept      int64 `json:"filesKept"`
	ActiveRequests int64 `json:"activeRequests"`
}

type extensionPreview struct {
	ID         string                 `json:"id"`
	Digest     string                 `json:"digest"`
	CreatedAt  int64                  `json:"createdAt"`
	ExpiresAt  int64                  `json:"expiresAt"`
	TitleID    string                 `json:"titleId"`
	Generation int64                  `json:"generation"`
	Revision   string                 `json:"revision"`
	Provider   extensionProvider      `json:"provider"`
	Baseline   extensionBaseline      `json:"baseline"`
	Links      []extensionPreviewLink `json:"links"`
	Unlinked   []extensionPreviewLeft `json:"unlinked"`
	Deferred   int                    `json:"deferred"`
	Kept       extensionCounts        `json:"kept"`
	Cumulative extensionCounts        `json:"cumulative"`
	Effects    extensionEffects       `json:"effects"`
	Evidence   string                 `json:"evidence"`
}

func buildExtensionPreview(out *extensionPreview, current metadataExtensionState, c extensionClassification,
	links, left []attachmentProposalDecision, baselineChecked bool) (storedExtensionPreview, error) {
	stored := storedExtensionPreview{
		AttachmentChangeID: *current.title.originalChange, Generation: out.Generation, ProviderName: out.Provider.Name,
		Baseline: []extensionListed{}, Links: []extensionStoredLink{}, Unlinked: []extensionStoredLeft{},
	}
	if c.baseline && !baselineChecked {
		return stored, api.Fail(400, "Recheck every earlier decision against the current provider listing first.")
	}
	earlier := map[string]bool{}
	used := map[string]bool{}
	for _, d := range current.decisions {
		earlier[metadataCoordinate(d.season, d.episode)] = true
		if d.nativeID == nil {
			out.Kept.Unlinked++
		} else {
			used[*d.nativeID] = true
			out.Kept.Linked++
		}
	}
	native := map[string]nativeAttachmentEpisode{}
	for _, e := range current.title.episodes {
		native[e.ID] = e
	}
	candidates := map[string]extensionListed{}
	for _, candidate := range c.candidates {
		candidates[metadataCoordinate(candidate.Season, candidate.Episode)] = candidate
	}
	seen, targets := map[string]bool{}, map[string]bool{}
	for _, list := range [][]attachmentProposalDecision{links, left} {
		for _, d := range list {
			key := metadataCoordinate(d.season, d.episode)
			if seen[key] {
				return stored, api.Fail(400, "Decide each provider episode once.")
			}
			seen[key] = true
			if earlier[key] {
				return stored, api.Fail(409, "Earlier decisions cannot be changed, including provider episodes left unlinked.")
			}
			candidate, ok := candidates[key]
			if !ok {
				return stored, api.Fail(400, "Every decision must name a new provider episode of this series.")
			}
			if candidate.ProviderID != d.providerEpisodeID {
				return stored, api.Fail(409, "The provider facts changed. Load them again and review again.")
			}
		}
	}
	for _, d := range links {
		if _, ok := native[d.nativeID]; !ok {
			return stored, api.Fail(400, "Choose existing native episodes of this series.")
		}
		if used[d.nativeID] {
			return stored, api.Fail(409, "This Lantern episode is already linked by an earlier decision, which cannot be changed.")
		}
		if targets[d.nativeID] {
			return stored, api.Fail(409, "One native episode can be linked to only one provider episode. Combined or split episodes need segment review.")
		}
		targets[d.nativeID] = true
	}
	if len(links) == 0 {
		return stored, api.Fail(400, "Link at least one new provider episode to an existing Lantern episode.")
	}
	slices.SortFunc(links, compareAttachmentProposals)
	slices.SortFunc(left, compareAttachmentProposals)
	for _, p := range c.prior {
		if p.NeedsBaseline {
			stored.Baseline = append(stored.Baseline, extensionListed{Season: p.Season, Episode: p.Episode, ProviderID: p.Current.ProviderID, Name: p.Current.Name, AirDate: p.Current.AirDate})
			if p.NativeID == nil {
				out.Baseline.Unlinked++
			} else {
				out.Baseline.Linked++
			}
		}
	}
	out.Baseline.Required, out.Baseline.Count = c.baseline, len(stored.Baseline)
	out.Links, out.Unlinked = []extensionPreviewLink{}, []extensionPreviewLeft{}
	for _, d := range links {
		show := candidates[metadataCoordinate(d.season, d.episode)]
		e := native[d.nativeID]
		row := extensionPreviewLeft{Season: d.season, Episode: d.episode, ProviderID: d.providerEpisodeID, Name: show.Name}
		rename := attachmentPreviewRename{ID: e.ID, Season: e.Season, Number: e.Number, NameBefore: e.Name, NameAfter: show.Name}
		stored.Links = append(stored.Links, extensionStoredLink{extensionStoredLeft: extensionStoredLeft{extensionPreviewLeft: row, AirDate: show.AirDate}, Native: rename})
		out.Links = append(out.Links, extensionPreviewLink{extensionPreviewLeft: row, Native: rename})
	}
	for _, d := range left {
		show := candidates[metadataCoordinate(d.season, d.episode)]
		row := extensionPreviewLeft{Season: d.season, Episode: d.episode, ProviderID: d.providerEpisodeID, Name: show.Name}
		stored.Unlinked = append(stored.Unlinked, extensionStoredLeft{extensionPreviewLeft: row, AirDate: show.AirDate})
		out.Unlinked = append(out.Unlinked, row)
	}
	out.Deferred = len(c.candidates) - len(links) - len(left)
	out.Cumulative = extensionCounts{Linked: out.Kept.Linked + len(links), Unlinked: out.Kept.Unlinked + len(left)}
	return stored, nil
}

func (h MetadataService) previewExtension(r *api.Request) (api.Response, error) {
	titleID := r.Param("title")
	if err := r.Read(func(s *api.Scope) error {
		_, err := h.extensionState(s, titleID, true)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	body, err := boundedMetadataJSON(r, attachmentBodyLimit)
	if err != nil {
		return api.Response{}, err
	}
	providerEpisodeID := api.Field{Name: "providerEpisodeId", Check: api.Integer(1, 2147483647)}
	input, err := api.StrictShape(body, metadataProviderDigestField, metadataNativeRevisionField,
		api.Field{Name: "revision", Check: api.Text(api.Matches(metadataReviewID))},
		api.Field{Name: "baselineChecked", Check: api.Boolean()},
		api.Field{Name: "links", Check: metadataList(attachmentEpisodeLimit, metadataSeasonField, metadataEpisodeField, providerEpisodeID, metadataEpisodeIDField)},
		api.Field{Name: "unlinked", Check: metadataList(attachmentEpisodeLimit, metadataSeasonField, metadataEpisodeField, providerEpisodeID)},
		metadataEvidenceField,
	)
	if err != nil {
		return api.Response{}, api.Fail(400, "Check the new provider episode decisions and try again.")
	}
	rev, nativeRev := metadataField(input, "revision").(string), metadataField(input, "nativeRevision").(string)
	check := func(s *api.Scope) (metadataExtensionState, error) {
		state, err := h.extensionState(s, titleID, true)
		if err != nil {
			return state, err
		}
		current, err := state.title.nativeEpisodeRevision()
		if err != nil {
			return state, err
		}
		if current != nativeRev {
			return state, api.Fail(409, "The native episode list changed. Reload it and review again.")
		}
		if state.revision != rev {
			return state, api.Fail(409, "This attachment changed since the provider episodes were loaded. Load them again and review again.")
		}
		return state, nil
	}
	var first metadataExtensionState
	if err := r.Read(func(s *api.Scope) error {
		var err error
		first, err = check(s)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	facts, payload, err := h.gatherAttachment(r, first.title.providerID)
	if err != nil {
		return api.Response{}, err
	}
	links, left := attachmentProposed(metadataField(input, "links")), attachmentProposed(metadataField(input, "unlinked"))
	out := extensionPreview{
		ID: randomHex(16), TitleID: titleID, Revision: rev, Provider: extensionProvider{ID: first.title.providerID, Name: facts.Name},
		Evidence: metadataField(input, "evidence").(string),
	}
	err = r.Write(func(w *api.Writing) error {
		current, err := check(&w.Scope)
		if err != nil {
			return err
		}
		if *current.title.originalChange != *first.title.originalChange {
			return api.Fail(409, "This attachment changed. Load the provider episodes again.")
		}
		if facts.ProviderDigest != metadataField(input, "providerDigest") {
			return api.Fail(409, "The provider facts changed. Load them again and review again.")
		}
		classified, err := classifyMetadataExtension(current.decisions, facts, payload)
		if err != nil {
			return err
		}
		out.Generation = current.generation() + 1
		stored, err := buildExtensionPreview(&out, current, classified, links, left, metadataField(input, "baselineChecked") == true)
		if err != nil {
			return err
		}
		basis, err := current.title.titleBasis(&w.Scope)
		if err != nil {
			return err
		}
		sources, err := attachmentSources(&w.Scope, titleID)
		if err != nil {
			return err
		}
		config, err := h.attachmentConfiguration()
		if err != nil {
			return err
		}
		out.CreatedAt, out.ExpiresAt = w.Now(), w.Now()+attachmentPreviewMS
		l, u := make([][]any, 0, len(links)), make([][]any, 0, len(left))
		b := make([][]any, 0, len(stored.Baseline))
		for _, d := range stored.Baseline {
			b = append(b, []any{d.Season, d.Episode, d.ProviderID})
		}
		for _, d := range links {
			l = append(l, []any{d.season, d.episode, d.providerEpisodeID, d.nativeID})
		}
		for _, d := range left {
			u = append(u, []any{d.season, d.episode, d.providerEpisodeID})
		}
		out.Digest, err = metadataDigest([]any{"metadata-attachment-extension-v1", out.ID, w.Profile.ID, w.Profile.AccountID, titleID,
			current.title.providerID, *current.title.originalChange, facts.ProviderDigest, nativeRev, rev, out.Generation, basis, sources, config,
			b, l, u, out.Evidence, out.ExpiresAt})
		if err != nil {
			return err
		}
		encoded, err := jsjson.Marshal(stored)
		if err != nil {
			return err
		}
		if err := pruneMetadataAttachmentReviews(w, "metadata_attachment_extension_previews", titleID, out.CreatedAt); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO metadata_attachment_extension_previews (id,digest,profile_id,account_id,title_id,provider_id,provider_digest,
			native_revision,revision,title_state,source_signature,configuration,payload,evidence,created_at,expires_at)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, out.ID, out.Digest, w.Profile.ID, w.Profile.AccountID, titleID, current.title.providerID, facts.ProviderDigest,
			nativeRev, rev, basis, sources, config, string(encoded), out.Evidence, out.CreatedAt, out.ExpiresAt)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		return s.QueryRow(`SELECT (SELECT COUNT(*) FROM files WHERE title_id=? AND present=1),
			(SELECT COUNT(*) FROM interests WHERE title_id=? AND withdrawn=0)`, titleID, titleID).Scan(&out.Effects.FilesKept, &out.Effects.ActiveRequests)
	})
	return api.Response{Status: http.StatusCreated, Body: out}, err
}

type extensionReceiptCurrent struct {
	Revision   string `json:"revision"`
	Generation int64  `json:"generation"`
	extensionCounts
	Attached   bool `json:"attached"`
	Superseded bool `json:"superseded"`
}

type extensionReceipt struct {
	ChangeID   string                  `json:"changeId"`
	Replayed   bool                    `json:"replayed"`
	At         int64                   `json:"at"`
	TitleID    string                  `json:"titleId"`
	ProviderID int64                   `json:"providerId"`
	Generation int64                   `json:"generation"`
	Linked     int                     `json:"linked"`
	Unlinked   int                     `json:"unlinked"`
	Renamed    int                     `json:"renamed"`
	Baselined  bool                    `json:"baselined"`
	Current    extensionReceiptCurrent `json:"current"`
}

func (h MetadataService) extensionReceipt(s *api.Scope, changeID string, replayed bool) (extensionReceipt, error) {
	out := extensionReceipt{ChangeID: changeID, Replayed: replayed}
	var original string
	err := s.QueryRow(`SELECT at,title_id,provider_id,generation,linked,unlinked,renamed,baselined,attachment_change_id
		FROM metadata_attachment_generations WHERE change_id=?`, changeID).
		Scan(&out.At, &out.TitleID, &out.ProviderID, &out.Generation, &out.Linked, &out.Unlinked, &out.Renamed, &out.Baselined, &original)
	if errors.Is(err, sql.ErrNoRows) {
		return out, api.Fail(404, extensionReviewMissing)
	}
	if err != nil {
		return out, err
	}
	current, err := h.extensionState(s, out.TitleID, false)
	if err != nil {
		return out, err
	}
	out.Current.Revision = current.revision
	out.Current.Generation = current.generation()
	out.Current.Attached = current.title.originalChange != nil
	out.Current.Superseded = current.generation() != out.Generation || current.title.originalChange == nil ||
		*current.title.originalChange != original || current.title.metadataID != out.ProviderID
	for _, decision := range current.decisions {
		if decision.nativeID == nil {
			out.Current.Unlinked++
		} else {
			out.Current.Linked++
		}
	}
	return out, nil
}

func (h MetadataService) confirmExtension(r *api.Request) (api.Response, error) {
	previewID, titleID := r.Param("preview"), r.Param("title")
	if !metadataReviewID.MatchString(previewID) {
		return api.Response{}, api.Fail(404, extensionReviewMissing)
	}
	digest, err := attachmentConfirmation(r, "Confirm that you checked every new provider episode decision.")
	if err != nil {
		return api.Response{}, err
	}
	changeID := ""
	replayed := false
	err = r.Write(func(w *api.Writing) error {
		if _, err := w.RequireAdministrator(); err != nil {
			return err
		}
		var review attachmentReviewRow
		var effectiveRev string
		err := w.QueryRow(`SELECT digest,configuration,title_state,native_revision,source_signature,provider_digest,payload,evidence,provider_id,expires_at,confirmed_at,change_id,revision
			FROM metadata_attachment_extension_previews WHERE id=? AND profile_id=? AND account_id=? AND title_id=?`,
			previewID, w.Profile.ID, w.Profile.AccountID, titleID).
			Scan(&review.digest, &review.config, &review.titleState, &review.revision, &review.sources, &review.providerDigest, &review.raw, &review.evidence, &review.providerID, &review.expires, &review.confirmed, &review.changeID, &effectiveRev)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, extensionReviewMissing)
		}
		if err != nil {
			return err
		}
		if review.digest != digest {
			return api.Fail(409, "This review does not match. Review the new provider episodes again.")
		}
		current, err := h.extensionState(&w.Scope, titleID, false)
		if err != nil {
			return err
		}
		if review.confirmed != nil {
			if review.changeID == nil {
				return api.Fail(404, extensionReviewMissing)
			}
			changeID, replayed = *review.changeID, true
			return nil
		}
		now := w.Now()
		if review.expires <= now {
			return api.Fail(409, "This review expired. Review the new provider episodes again.")
		}
		config, err := h.attachmentConfiguration()
		if err != nil {
			return err
		}
		if config != review.config {
			return api.Fail(409, "The metadata configuration changed since this review. Review it again.")
		}
		if reason := current.title.extensionIneligible(current.decisions); reason != "" {
			return api.Fail(409, reason)
		}
		basis, err := current.title.titleBasis(&w.Scope)
		if err != nil {
			return err
		}
		if basis != review.titleState {
			return api.Fail(409, "This series changed since this review. Review it again.")
		}
		currentRev, err := current.title.nativeEpisodeRevision()
		if err != nil {
			return err
		}
		if currentRev != review.revision {
			return api.Fail(409, "The native episode list changed since this review. Review it again.")
		}
		sources, err := attachmentSources(&w.Scope, titleID)
		if err != nil {
			return err
		}
		if sources != review.sources {
			return api.Fail(409, "This series’ source numbering changed since this review. Review it again.")
		}
		if current.revision != effectiveRev {
			return api.Fail(409, "Another reviewed change was saved for this attachment since this review. Review the new provider episodes again.")
		}
		stored, err := jsjson.Parse(review.raw)
		if err != nil {
			return api.ErrUnproven
		}
		generation := current.generation() + 1
		if *current.title.originalChange != metadataField(stored, "attachmentChangeId") ||
			current.title.providerID != review.providerID || metadataField(stored, "generation") != float64(generation) {
			return api.Fail(409, "This attachment changed since this review. Review it again.")
		}
		if err := current.title.verifyProviderOwnership(&w.Scope, review.providerID); err != nil {
			return err
		}
		changeID = randomHex(16)
		return applyMetadataExtension(w, current, review, stored, previewID, changeID, generation, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	var response extensionReceipt
	err = r.Read(func(s *api.Scope) error {
		var err error
		response, err = h.extensionReceipt(s, changeID, replayed)
		return err
	})
	return api.JSON(response), err
}

func applyMetadataExtension(w *api.Writing, current metadataExtensionState, review attachmentReviewRow, stored any, previewID, changeID string, generation, now int64) error {
	links, lok := metadataField(stored, "links").([]any)
	left, uok := metadataField(stored, "unlinked").([]any)
	baseline, bok := metadataField(stored, "baseline").([]any)
	if !lok || !uok || !bok {
		return api.ErrUnproven
	}
	titleID := current.title.id
	nextRevision, err := attachmentEffectiveRevision(titleID, current.title.originalChange, append(current.generations, attachmentGeneration{ChangeID: changeID}))
	if err != nil {
		return err
	}
	renamed := 0
	for _, link := range links {
		native := metadataField(link, "episode")
		before, beforeOK := metadataField(native, "nameBefore").(string)
		after, afterOK := metadataField(native, "nameAfter").(string)
		if !beforeOK || !afterOK {
			return api.ErrUnproven
		}
		if before != after {
			renamed++
		}
	}
	if _, err := w.Exec(`INSERT INTO metadata_attachment_generations (title_id,generation,change_id,attachment_change_id,provider_id,
		previous_revision,revision,actor_id,actor_account_id,preview_id,native_revision,provider_digest,
		baselined,linked,unlinked,renamed,evidence,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		titleID, generation, changeID, *current.title.originalChange, review.providerID, current.revision, nextRevision,
		w.Profile.ID, w.Profile.AccountID, previewID, review.revision, review.providerDigest, len(baseline) > 0, len(links), len(left), renamed, review.evidence, now); err != nil {
		return err
	}
	for _, b := range baseline {
		if _, err := w.Exec(`INSERT INTO metadata_attachment_baselines (title_id,provider_season,provider_episode,provider_episode_id,
			current_name,air_date,generation,change_id) VALUES (?,?,?,?,?,?,?,?)`, titleID,
			metadataField(b, "season"), metadataField(b, "episode"), metadataField(b, "providerEpisodeId"), metadataField(b, "name"), metadataField(b, "airDate"), generation, changeID); err != nil {
			return err
		}
	}
	for _, items := range [][]any{links, left} {
		for _, row := range items {
			args := []any{titleID, metadataField(row, "providerSeason"), metadataField(row, "providerEpisode"),
				metadataField(row, "providerEpisodeId"), metadataField(row, "providerName"), metadataField(row, "airDate")}
			native := metadataField(row, "episode")
			if native != nil {
				if err := renameAttachmentEpisode(w, titleID, native); err != nil {
					return err
				}
			}
			args = append(args, metadataField(native, "id"), metadataField(native, "season"), metadataField(native, "number"),
				metadataField(native, "nameBefore"), metadataField(native, "nameAfter"), generation, changeID)
			if _, err := w.Exec(`INSERT INTO metadata_attachment_extension_episodes (title_id,provider_season,provider_episode,provider_episode_id,
				provider_name,air_date,episode_id,native_season,native_number,name_before,name_after,generation,change_id)
				VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, args...); err != nil {
				return err
			}
		}
	}
	_, err = w.Exec("UPDATE metadata_attachment_extension_previews SET confirmed_at=?,change_id=? WHERE id=?", now, changeID, previewID)
	return err
}
