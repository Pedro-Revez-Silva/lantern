package routes

import (
	"database/sql"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const attachmentReviewMissing = "This review is unavailable. Review the attachment again."

var (
	metadataReviewID     = regexp.MustCompile(`^[a-f0-9]{32}$`)
	metadataReviewDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)
	attachmentLocalArt   = regexp.MustCompile(`^/(?:posters|art)/[a-zA-Z0-9_-]+\.(?:svg|png|jpe?g|webp)$`)
	attachmentTMDBArt    = regexp.MustCompile(`^/t/p/(?:original|w[0-9]{2,4})/[a-zA-Z0-9_.-]+$`)
)

func boundedMetadataJSON(r *api.Request, limit int64) (any, error) {
	if r.HTTP.ContentLength > limit {
		return nil, api.Fail(413, api.MessageTooLarge)
	}
	var raw []byte
	if r.HTTP.Body != nil {
		var err error
		raw, err = io.ReadAll(io.LimitReader(r.HTTP.Body, limit+1))
		if int64(len(raw)) > limit {
			return nil, api.Fail(413, api.MessageTooLarge)
		}
		if err != nil || !utf8.Valid(raw) {
			return nil, api.Fail(400, api.MessageInvalidFields)
		}
	}
	text := jsstring.DecodeStrippingBOM(raw)
	if text == "" {
		text = "{}"
	}
	value, err := jsjson.Parse(text)
	if err != nil {
		return nil, api.Fail(400, api.MessageInvalidFields)
	}
	return value, nil
}

func metadataList(limit int, fields ...api.Field) api.Check {
	return func(value any) (any, bool) {
		items, ok := value.([]any)
		if !ok || len(items) > limit {
			return nil, false
		}
		result := make([]*jsjson.Object, 0, len(items))
		for _, item := range items {
			object, err := api.StrictShape(item, fields...)
			if err != nil {
				return nil, false
			}
			result = append(result, object)
		}
		return result, true
	}
}

var (
	metadataSeasonField         = api.Field{Name: "season", Check: api.Integer(0, 999)}
	metadataEpisodeField        = api.Field{Name: "episode", Check: api.Integer(1, 100000)}
	metadataEpisodeIDField      = api.Field{Name: "episodeId", Check: api.Text(api.Length(1, 100))}
	metadataEvidenceField       = api.Field{Name: "evidence", Check: api.Text(api.Trim, api.Length(5, 2000))}
	metadataProviderIDField     = api.Field{Name: "providerId", Check: api.Integer(1, 2147483647)}
	metadataProviderDigestField = api.Field{Name: "providerDigest", Check: api.Text(api.Matches(metadataReviewDigest))}
	metadataNativeRevisionField = api.Field{Name: "nativeRevision", Check: api.Text(api.Matches(metadataReviewID))}
)

func metadataConfirmed(value any) (any, bool) {
	return value, value == true
}

func attachmentConfirmation(r *api.Request, message string) (string, error) {
	body, err := boundedMetadataJSON(r, 4096)
	if err != nil {
		return "", err
	}
	input, err := api.StrictShape(body,
		api.Field{Name: "digest", Check: api.Text(api.Matches(metadataReviewDigest))},
		api.Field{Name: "acknowledge", Check: metadataConfirmed},
	)
	if err != nil {
		return "", api.Fail(400, message)
	}
	return metadataField(input, "digest").(string), nil
}

func (h MetadataService) attachmentConfiguration() (string, error) {
	return metadataDigest([]any{h.tmdb.token != "", h.tmdb.language, h.tmdb.country, ""})
}

func (h MetadataService) checkAttachment(s *api.Scope, titleID string, providerID int64, revision string) (attachmentTitleState, error) {
	state, err := h.attachmentState(s, titleID)
	if err != nil {
		return state, err
	}
	if err := state.requireEligible(); err != nil {
		return state, err
	}
	if revision != "" {
		current, err := state.nativeEpisodeRevision()
		if err != nil {
			return state, err
		}
		if current != revision {
			return state, api.Fail(409, "The native episode list changed. Reload it and review again.")
		}
	}
	return state, state.verifyProviderOwnership(s, providerID)
}

func (h MetadataService) attachmentFacts(r *api.Request) (api.Response, error) {
	providerID, _ := strconv.ParseInt(r.Param("provider"), 10, 64)
	if providerID < 1 || providerID > 2147483647 {
		return api.Response{}, api.Fail(400, "Enter a TMDB series identifier.")
	}
	titleID := r.Param("title")
	check := func(s *api.Scope) error {
		_, err := h.checkAttachment(s, titleID, providerID, "")
		return err
	}
	if err := r.Read(check); err != nil {
		return api.Response{}, err
	}
	facts, _, err := h.gatherAttachment(r, providerID)
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(facts), r.Read(check)
}

type attachmentArtwork struct {
	Identity   string  `json:"identity"`
	PreviewURL *string `json:"previewUrl"`
}

func attachmentArt(value any) *attachmentArtwork {
	text, ok := value.(string)
	if !ok || text == "" {
		return nil
	}
	out := &attachmentArtwork{Identity: api.Digest(jsstring.WellFormed(text))[:32]}
	if attachmentLocalArt.MatchString(text) {
		out.PreviewURL = &text
	} else if dest, err := url.Parse(text); err == nil && strings.EqualFold(dest.Scheme, "https") &&
		strings.EqualFold(dest.Hostname(), "image.tmdb.org") && (dest.Port() == "" || dest.Port() == "443") &&
		dest.User == nil && dest.RawQuery == "" && dest.Fragment == "" &&
		attachmentTMDBArt.MatchString(dest.EscapedPath()) {
		preview := "https://image.tmdb.org" + dest.EscapedPath()
		out.PreviewURL = &preview
	}
	return out
}

type attachmentTitleFacts struct {
	ProviderID       any                `json:"providerId"`
	Name             any                `json:"name"`
	Year             any                `json:"year"`
	Overview         any                `json:"overview"`
	Genres           []string           `json:"genres"`
	AgeRating        any                `json:"ageRating"`
	Artwork          bool               `json:"artwork"`
	Poster           *attachmentArtwork `json:"poster"`
	Backdrop         *attachmentArtwork `json:"backdrop"`
	IMDb             any                `json:"imdb"`
	OriginalLanguage string             `json:"originalLanguage"`
}

func (state attachmentTitleState) facts(written attachmentWritten, details any) attachmentTitleFacts {
	ids, _ := api.ParseColumn(written.external)
	parsed, _ := api.ParseColumn(written.genres)
	genres := []string{}
	for _, raw := range metadataArray(parsed, lenOfMetadataArray(parsed)) {
		if name, ok := raw.(string); ok {
			genres = append(genres, name)
		}
	}
	out := attachmentTitleFacts{
		Name: state.title["name"].JS(), Year: state.title["year"].JS(),
		Overview: written.overview, Genres: genres, AgeRating: state.title["age_rating"].JS(),
		Artwork: metadataTruthy(written.poster) || metadataTruthy(written.backdrop),
		Poster:  attachmentArt(written.poster), Backdrop: attachmentArt(written.backdrop),
	}
	if imdb, ok := metadataField(ids, "imdb").(string); ok {
		out.IMDb = imdb
	}
	if details != nil {
		out.ProviderID = api.Number(metadataField(details, "providerId"))
		if language := metadataField(details, "originalLanguage"); language != nil {
			out.OriginalLanguage = api.JSString(language)
		}
	}
	return out
}

func lenOfMetadataArray(value any) int {
	values, _ := value.([]any)
	return len(values)
}

type attachmentWritten struct {
	overview, genres, poster, backdrop, external any
}

func (state attachmentTitleState) before() attachmentWritten {
	return attachmentWritten{
		overview: state.title["overview"].JS(), genres: state.title["genres"].JS(),
		poster: state.title["poster"].JS(), backdrop: state.title["backdrop"].JS(), external: state.title["external_ids"].JS(),
	}
}

func (state attachmentTitleState) applyPayload(payload attachmentPayload) (attachmentWritten, error) {
	written := state.before()
	ids := jsjson.NewObject()
	current, _ := api.ParseColumn(written.external)
	jsjson.Spread(ids, current)
	ids.Set("tmdb", metadataField(payload.Details, "providerId"))
	if payload.IMDb != "" {
		ids.Set("imdb", payload.IMDb)
	}
	encoded, err := jsjson.Marshal(ids)
	if err != nil {
		return written, err
	}
	written.external = string(encoded)
	if len(payload.Genres) != 0 {
		encoded, err := jsjson.Marshal(payload.Genres)
		if err != nil {
			return written, err
		}
		written.genres = string(encoded)
	}
	written.overview = metadataFirst(payload.Overview, written.overview)
	written.poster = metadataFirst(payload.Poster, written.poster)
	written.backdrop = metadataFirst(payload.Backdrop, written.backdrop)
	return written, nil
}

type attachmentProposalDecision struct {
	season, episode   int64
	nativeID          string
	providerEpisodeID int64
}

func attachmentProposed(values any) []attachmentProposalDecision {
	rows, _ := values.([]*jsjson.Object)
	out := make([]attachmentProposalDecision, 0, len(rows))
	for _, row := range rows {
		s, _ := metadataInt(metadataField(row, "season"), 0, 999)
		e, _ := metadataInt(metadataField(row, "episode"), 1, 100000)
		id, _ := metadataInt(metadataField(row, "providerEpisodeId"), 1, 2147483647)
		native, _ := metadataField(row, "episodeId").(string)
		out = append(out, attachmentProposalDecision{season: s, episode: e, nativeID: native, providerEpisodeID: id})
	}
	return out
}

func compareAttachmentProposals(a, b attachmentProposalDecision) int {
	if a.season != b.season {
		return int(a.season - b.season)
	}
	return int(a.episode - b.episode)
}

type attachmentPreviewNative struct {
	ID     string `json:"id"`
	Season int64  `json:"season"`
	Number int64  `json:"number"`
	Name   string `json:"name"`
}

type attachmentPreviewRename struct {
	ID         string `json:"id"`
	Season     int64  `json:"season"`
	Number     int64  `json:"number"`
	NameBefore string `json:"nameBefore"`
	NameAfter  string `json:"nameAfter"`
}

type attachmentPreviewLeft struct {
	Season  int64  `json:"providerSeason"`
	Episode int64  `json:"providerEpisode"`
	Name    string `json:"providerName"`
}

type attachmentPreviewLink struct {
	attachmentPreviewLeft
	Native attachmentPreviewRename `json:"episode"`
}

type attachmentPreviewEffects struct {
	SeasonLoadingPaused bool  `json:"seasonLoadingPaused"`
	LibraryRuleNeeded   bool  `json:"libraryRuleNeeded"`
	PendingDownloads    int64 `json:"pendingDownloads"`
	ActiveRequests      int64 `json:"activeRequests"`
	FilesKept           int64 `json:"filesKept"`
}

type attachmentPreviewProvider struct {
	ID            int64            `json:"id"`
	Name          string           `json:"name"`
	OriginalName  string           `json:"originalName"`
	Year          float64          `json:"year"`
	Certification attachmentRating `json:"certification"`
}

type attachmentPreview struct {
	ID         string                    `json:"id"`
	Digest     string                    `json:"digest"`
	CreatedAt  int64                     `json:"createdAt"`
	ExpiresAt  int64                     `json:"expiresAt"`
	TitleID    string                    `json:"titleId"`
	Provider   attachmentPreviewProvider `json:"provider"`
	Before     attachmentTitleFacts      `json:"before"`
	After      attachmentTitleFacts      `json:"after"`
	Links      []attachmentPreviewLink   `json:"links"`
	Unlinked   []attachmentPreviewLeft   `json:"unlinked"`
	NativeOnly []attachmentPreviewNative `json:"nativeOnly"`
	Effects    attachmentPreviewEffects  `json:"effects"`
	Evidence   string                    `json:"evidence"`
}

type storedAttachmentPreview struct {
	Payload  attachmentPayload       `json:"payload"`
	Links    []attachmentPreviewLink `json:"links"`
	Unlinked []attachmentPreviewLeft `json:"unlinked"`
	Before   attachmentTitleFacts    `json:"before"`
	After    attachmentTitleFacts    `json:"after"`
	Name     string                  `json:"providerName"`
}

func attachmentPreviewCounts(s *api.Scope, titleID string) (attachmentPreviewEffects, error) {
	out := attachmentPreviewEffects{SeasonLoadingPaused: true}
	rule, err := catalogueHas(s, "SELECT 1 FROM series_sources WHERE title_id=? AND kind='library' AND mode<>'review'", titleID)
	if err != nil {
		return out, err
	}
	out.LibraryRuleNeeded = !rule
	err = s.QueryRow(`SELECT
		(SELECT COUNT(*) FROM download_jobs WHERE title_id=? AND state IN ('submitting','unknown','downloading','validating')),
		(SELECT COUNT(*) FROM interests WHERE title_id=? AND withdrawn=0),
		(SELECT COUNT(*) FROM files WHERE title_id=? AND present=1)`, titleID, titleID, titleID).
		Scan(&out.PendingDownloads, &out.ActiveRequests, &out.FilesKept)
	return out, err
}

func buildAttachmentPreview(out *attachmentPreview, state attachmentTitleState, links, left []attachmentProposalDecision, payload attachmentPayload) error {
	decided := map[string]bool{}
	used := map[string]bool{}
	native := map[string]nativeAttachmentEpisode{}
	for _, ep := range state.episodes {
		native[ep.ID] = ep
	}
	for _, list := range [][]attachmentProposalDecision{links, left} {
		for _, d := range list {
			key := metadataCoordinate(d.season, d.episode)
			if _, ok := payload.Episodes.Get(key); !ok {
				return api.Fail(400, "Every decision must name a provider episode of this series.")
			}
			if decided[key] {
				return api.Fail(400, "Decide each provider episode once.")
			}
			decided[key] = true
		}
	}
	for _, d := range links {
		if _, ok := native[d.nativeID]; !ok {
			return api.Fail(400, "Choose existing native episodes of this series.")
		}
		if used[d.nativeID] {
			return api.Fail(409, "One native episode can be linked to only one provider episode. Combined or split episodes need segment review.")
		}
		used[d.nativeID] = true
	}
	if len(decided) != payload.Episodes.Len() {
		return api.Fail(400, "Decide every provider episode: link it to a native episode or leave it unlinked.")
	}
	if len(links) == 0 {
		return api.Fail(400, "Link at least one provider episode to a native episode.")
	}
	out.Links, out.Unlinked, out.NativeOnly = []attachmentPreviewLink{}, []attachmentPreviewLeft{}, []attachmentPreviewNative{}
	for _, d := range links {
		ep := native[d.nativeID]
		name := metadataField(payload.Episodes, metadataCoordinate(d.season, d.episode)).(string)
		out.Links = append(out.Links, attachmentPreviewLink{
			attachmentPreviewLeft: attachmentPreviewLeft{Season: d.season, Episode: d.episode, Name: name},
			Native:                attachmentPreviewRename{ID: ep.ID, Season: ep.Season, Number: ep.Number, NameBefore: ep.Name, NameAfter: name},
		})
	}
	for _, d := range left {
		name := metadataField(payload.Episodes, metadataCoordinate(d.season, d.episode)).(string)
		out.Unlinked = append(out.Unlinked, attachmentPreviewLeft{Season: d.season, Episode: d.episode, Name: name})
	}
	for _, episode := range state.episodes {
		if !used[episode.ID] {
			out.NativeOnly = append(out.NativeOnly, attachmentPreviewNative{ID: episode.ID, Season: episode.Season, Number: episode.Number, Name: episode.Name})
		}
	}
	after, err := state.applyPayload(payload)
	if err != nil {
		return err
	}
	out.Before, out.After = state.facts(state.before(), nil), state.facts(after, payload.Details)
	return nil
}

func (h MetadataService) previewAttachment(r *api.Request) (api.Response, error) {
	body, err := boundedMetadataJSON(r, attachmentBodyLimit)
	if err != nil {
		return api.Response{}, err
	}
	input, err := api.StrictShape(body, metadataProviderIDField, metadataProviderDigestField, metadataNativeRevisionField,
		api.Field{Name: "links", Check: metadataList(attachmentEpisodeLimit, metadataSeasonField, metadataEpisodeField, metadataEpisodeIDField)},
		api.Field{Name: "unlinked", Check: metadataList(attachmentEpisodeLimit, metadataSeasonField, metadataEpisodeField)},
		metadataEvidenceField,
	)
	if err != nil {
		return api.Response{}, api.Fail(400, "Check the provider episode decisions and try again.")
	}
	id, _ := metadataInt(metadataField(input, "providerId"), 1, 2147483647)
	titleID := r.Param("title")
	revision := metadataField(input, "nativeRevision").(string)
	if err := r.Read(func(s *api.Scope) error {
		_, err := h.checkAttachment(s, titleID, id, revision)
		return err
	}); err != nil {
		return api.Response{}, err
	}
	facts, payload, err := h.gatherAttachment(r, id)
	if err != nil {
		return api.Response{}, err
	}
	links := attachmentProposed(metadataField(input, "links"))
	left := attachmentProposed(metadataField(input, "unlinked"))
	slices.SortFunc(links, compareAttachmentProposals)
	slices.SortFunc(left, compareAttachmentProposals)
	out := attachmentPreview{
		ID: randomHex(16), TitleID: titleID,
		Provider: attachmentPreviewProvider{ID: id, Name: facts.Name, OriginalName: facts.OriginalName, Year: facts.Year, Certification: facts.Certification},
		Evidence: metadataField(input, "evidence").(string),
	}
	err = r.Write(func(w *api.Writing) error {
		state, err := h.checkAttachment(&w.Scope, titleID, id, revision)
		if err != nil {
			return err
		}
		if facts.ProviderDigest != metadataField(input, "providerDigest") {
			return api.Fail(409, "The provider facts changed. Load them again and review again.")
		}
		if err := buildAttachmentPreview(&out, state, links, left, payload); err != nil {
			return err
		}
		titleBasis, err := state.titleBasis(&w.Scope)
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
		l := make([][]any, 0, len(links))
		u := make([][]any, 0, len(left))
		for _, d := range links {
			l = append(l, []any{d.season, d.episode, d.nativeID})
		}
		for _, d := range left {
			u = append(u, []any{d.season, d.episode})
		}
		out.Digest, err = metadataDigest([]any{
			"metadata-attachment-v1", out.ID, w.Profile.ID, w.Profile.AccountID, titleID, id, facts.ProviderDigest,
			revision, titleBasis, sources, config, l, u, out.Evidence, out.ExpiresAt,
		})
		if err != nil {
			return err
		}
		stored, err := jsjson.Marshal(storedAttachmentPreview{Payload: payload, Links: out.Links, Unlinked: out.Unlinked, Before: out.Before, After: out.After, Name: facts.Name})
		if err != nil {
			return err
		}
		prefix := "metadata_attachment_previews"
		if err := pruneMetadataAttachmentReviews(w, prefix, titleID, out.CreatedAt); err != nil {
			return err
		}
		_, err = w.Exec(`INSERT INTO metadata_attachment_previews (id,digest,profile_id,account_id,title_id,provider_id,provider_digest,native_revision,
			title_state,source_signature,configuration,payload,evidence,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
			out.ID, out.Digest, w.Profile.ID, w.Profile.AccountID, titleID, id, facts.ProviderDigest,
			revision, titleBasis, sources, config, string(stored), out.Evidence, out.CreatedAt, out.ExpiresAt)
		return err
	})
	if err != nil {
		return api.Response{}, err
	}
	err = r.Read(func(s *api.Scope) error {
		var err error
		out.Effects, err = attachmentPreviewCounts(s, titleID)
		return err
	})
	return api.Response{Status: http.StatusCreated, Body: out}, err
}

func pruneMetadataAttachmentReviews(w *api.Writing, table, titleID string, now int64) error {
	if _, err := w.Exec("DELETE FROM "+table+" WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)", now, now-attachmentReplayMS); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM "+table+" WHERE profile_id=? AND title_id=? AND confirmed_at IS NULL", w.Profile.ID, titleID); err != nil {
		return err
	}
	_, err := w.Exec("DELETE FROM " + table + " WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM " + table + " WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 19)")
	return err
}

type attachmentReceiptCurrent struct {
	ProviderID *int64                 `json:"providerId"`
	Attached   bool                   `json:"attached"`
	Superseded bool                   `json:"superseded"`
	Extensions jsjson.Optional[int64] `json:"extensions"`
	Linked     jsjson.Optional[int]   `json:"linked"`
	Unlinked   jsjson.Optional[int]   `json:"unlinked"`
}

type attachmentReceipt struct {
	ChangeID     string                   `json:"changeId"`
	Replayed     bool                     `json:"replayed"`
	At           int64                    `json:"at"`
	TitleID      string                   `json:"titleId"`
	ProviderID   int64                    `json:"providerId"`
	ProviderName string                   `json:"providerName"`
	Linked       int64                    `json:"linked"`
	Unlinked     int64                    `json:"unlinked"`
	Current      attachmentReceiptCurrent `json:"current"`
}

func attachmentChangeReceipt(s *api.Scope, changeID string, replayed bool) (attachmentReceipt, error) {
	out := attachmentReceipt{ChangeID: changeID, Replayed: replayed}
	err := s.QueryRow("SELECT at,title_id,provider_id,provider_name,linked,unlinked FROM metadata_attachment_changes WHERE id=?", changeID).
		Scan(&out.At, &out.TitleID, &out.ProviderID, &out.ProviderName, &out.Linked, &out.Unlinked)
	if errors.Is(err, sql.ErrNoRows) {
		return out, api.Fail(404, attachmentReviewMissing)
	}
	if err != nil {
		return out, err
	}
	var original string
	err = s.QueryRow("SELECT change_id FROM metadata_attachments WHERE title_id=?", out.TitleID).Scan(&original)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	out.Current.Attached = err == nil
	err = s.QueryRow("SELECT provider_id FROM title_metadata WHERE title_id=?", out.TitleID).Scan(&out.Current.ProviderID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	out.Current.Superseded = original != changeID || out.Current.ProviderID == nil || *out.Current.ProviderID != out.ProviderID
	if original == changeID {
		decisions, err := attachmentDecisions(s, out.TitleID)
		if err != nil {
			return out, err
		}
		linked, unlinked, generation := 0, 0, int64(0)
		for _, decision := range decisions {
			generation = max(generation, decision.generation)
			if decision.nativeID == nil {
				unlinked++
			} else {
				linked++
			}
		}
		out.Current.Extensions, out.Current.Linked, out.Current.Unlinked = jsjson.Some(generation), jsjson.Some(linked), jsjson.Some(unlinked)
	}
	return out, nil
}

type attachmentReviewRow struct {
	digest, config, titleState, revision, sources, providerDigest, raw, evidence string
	providerID                                                                   int64
	expires                                                                      int64
	confirmed                                                                    *int64
	changeID                                                                     *string
}

func (h MetadataService) confirmAttachment(r *api.Request) (api.Response, error) {
	previewID, titleID := r.Param("preview"), r.Param("title")
	if !metadataReviewID.MatchString(previewID) {
		return api.Response{}, api.Fail(404, attachmentReviewMissing)
	}
	digest, err := attachmentConfirmation(r, "Confirm that you checked every provider episode decision.")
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
		err := w.QueryRow(`SELECT digest,configuration,title_state,native_revision,source_signature,provider_digest,payload,evidence,provider_id,expires_at,confirmed_at,change_id
			FROM metadata_attachment_previews WHERE id=? AND profile_id=? AND account_id=? AND title_id=?`,
			previewID, w.Profile.ID, w.Profile.AccountID, titleID).
			Scan(&review.digest, &review.config, &review.titleState, &review.revision, &review.sources, &review.providerDigest, &review.raw, &review.evidence, &review.providerID, &review.expires, &review.confirmed, &review.changeID)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(404, attachmentReviewMissing)
		}
		if err != nil {
			return err
		}
		if review.digest != digest {
			return api.Fail(409, "This review does not match. Review the attachment again.")
		}
		state, err := h.attachmentState(&w.Scope, titleID)
		if err != nil {
			return err
		}
		if review.confirmed != nil {
			if review.changeID == nil {
				return api.Fail(404, attachmentReviewMissing)
			}
			changeID, replayed = *review.changeID, true
			return nil
		}
		now := w.Now()
		if review.expires <= now {
			return api.Fail(409, "This review expired. Review the attachment again.")
		}
		config, err := h.attachmentConfiguration()
		if err != nil {
			return err
		}
		if config != review.config {
			return api.Fail(409, "The metadata configuration changed since this review. Review it again.")
		}
		if err := state.requireEligible(); err != nil {
			return err
		}
		titleBasis, err := state.titleBasis(&w.Scope)
		if err != nil {
			return err
		}
		if titleBasis != review.titleState {
			return api.Fail(409, "This series changed since this review. Review it again.")
		}
		revision, err := state.nativeEpisodeRevision()
		if err != nil {
			return err
		}
		if revision != review.revision {
			return api.Fail(409, "The native episode list changed since this review. Review it again.")
		}
		sources, err := attachmentSources(&w.Scope, titleID)
		if err != nil {
			return err
		}
		if sources != review.sources {
			return api.Fail(409, "This series’ source numbering changed since this review. Review it again.")
		}
		if err := state.verifyProviderOwnership(&w.Scope, review.providerID); err != nil {
			return err
		}
		changeID = randomHex(16)
		return applyAttachmentReview(w, state, review, previewID, changeID, now)
	})
	if err != nil {
		return api.Response{}, err
	}
	var response attachmentReceipt
	err = r.Read(func(s *api.Scope) error {
		var err error
		response, err = attachmentChangeReceipt(s, changeID, replayed)
		return err
	})
	return api.JSON(response), err
}

func applyAttachmentReview(w *api.Writing, state attachmentTitleState, review attachmentReviewRow, previewID, changeID string, now int64) error {
	stored, err := jsjson.Parse(review.raw)
	if err != nil {
		return api.ErrUnproven
	}
	data := metadataField(stored, "payload")
	details, detailsOK := metadataField(data, "details").(*jsjson.Object)
	links, linksOK := metadataField(stored, "links").([]any)
	unlinked, unlinkedOK := metadataField(stored, "unlinked").([]any)
	if !detailsOK || !linksOK || !unlinkedOK {
		return api.ErrUnproven
	}
	payload := attachmentPayload{
		Details: details, Overview: metadataText(metadataField(data, "overview"), 4000),
		Poster: metadataText(metadataField(data, "poster"), 2000), Backdrop: metadataText(metadataField(data, "backdrop"), 2000),
		IMDb: metadataText(metadataField(data, "imdb"), 30),
	}
	for _, g := range metadataArray(metadataField(data, "genres"), 20) {
		if genre, ok := g.(string); ok {
			payload.Genres = append(payload.Genres, genre)
		} else {
			return api.ErrUnproven
		}
	}
	after, err := state.applyPayload(payload)
	if err != nil {
		return err
	}
	titleID := state.id
	if _, err := w.Exec("UPDATE titles SET overview=?,genres=?,poster=?,backdrop=?,external_ids=? WHERE id=?",
		after.overview, after.genres, after.poster, after.backdrop, after.external, titleID); err != nil {
		return err
	}
	details.Set("refreshedAt", time.UnixMilli(now).UTC().Format("2006-01-02T15:04:05.000Z"))
	encoded, err := jsjson.Marshal(details)
	if err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,'series',?)",
		titleID, review.providerID, string(encoded)); err != nil {
		return err
	}
	if _, err := w.Exec("INSERT INTO metadata_attachments (title_id,provider_id,change_id,actor_id,at) VALUES (?,?,?,?,?)",
		titleID, review.providerID, changeID, w.Profile.ID, now); err != nil {
		return err
	}
	for _, list := range [][]any{links, unlinked} {
		for _, d := range list {
			season, seasonOK := metadataInt(metadataField(d, "providerSeason"), 0, 999)
			episode, episodeOK := metadataInt(metadataField(d, "providerEpisode"), 1, metadataSafeInt)
			name, nameOK := metadataField(d, "providerName").(string)
			if !seasonOK || !episodeOK || !nameOK {
				return api.ErrUnproven
			}
			native := metadataField(d, "episode")
			if native != nil {
				if err := writeAttachmentEpisode(w, titleID, changeID, season, episode, name, native); err != nil {
					return err
				}
			} else if _, err := w.Exec(`INSERT INTO metadata_attachment_episodes (title_id,provider_season,provider_episode,provider_name,episode_id,change_id)
				VALUES (?,?,?,?,NULL,?)`, titleID, season, episode, name, changeID); err != nil {
				return err
			}
			if id, ok := metadataInt(metadataField(metadataField(data, "ids"), metadataCoordinate(season, episode)), 1, 2147483647); ok {
				if _, err := w.Exec(`INSERT INTO metadata_attachment_episode_ids (title_id,provider_season,provider_episode,provider_episode_id,change_id)
					VALUES (?,?,?,?,?)`, titleID, season, episode, id, changeID); err != nil {
					return err
				}
			}
		}
	}
	beforeJSON, err := jsjson.Marshal(metadataField(stored, "before"))
	if err != nil {
		return err
	}
	afterJSON, err := jsjson.Marshal(metadataField(stored, "after"))
	if err != nil {
		return err
	}
	if _, err := w.Exec(`INSERT INTO metadata_attachment_changes (id,title_id,provider_id,provider_name,actor_id,actor_account_id,preview_id,
		native_revision,provider_digest,before,after,linked,unlinked,evidence,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		changeID, titleID, review.providerID, metadataField(stored, "providerName"), w.Profile.ID, w.Profile.AccountID, previewID,
		review.revision, review.providerDigest, string(beforeJSON), string(afterJSON), len(links), len(unlinked), review.evidence, now); err != nil {
		return err
	}
	_, err = w.Exec("UPDATE metadata_attachment_previews SET confirmed_at=?,change_id=? WHERE id=?", now, changeID, previewID)
	return err
}

func renameAttachmentEpisode(w *api.Writing, titleID string, native any) error {
	res, err := w.Exec("UPDATE episodes SET name=? WHERE id=? AND title_id=? AND season=? AND number=?",
		metadataField(native, "nameAfter"), metadataField(native, "id"), titleID,
		metadataField(native, "season"), metadataField(native, "number"))
	if err != nil {
		return err
	}
	changed, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if changed != 1 {
		return api.Fail(409, "The native episode list changed since this review. Review it again.")
	}
	return nil
}

func writeAttachmentEpisode(w *api.Writing, titleID, changeID string, season, episode int64, name string, native any) error {
	if err := renameAttachmentEpisode(w, titleID, native); err != nil {
		return err
	}
	_, err := w.Exec(`INSERT INTO metadata_attachment_episodes (title_id,provider_season,provider_episode,provider_name,episode_id,
		native_season,native_number,name_before,name_after,change_id) VALUES (?,?,?,?,?,?,?,?,?,?)`, titleID, season, episode, name,
		metadataField(native, "id"), metadataField(native, "season"), metadataField(native, "number"),
		metadataField(native, "nameBefore"), metadataField(native, "nameAfter"), changeID)
	return err
}
