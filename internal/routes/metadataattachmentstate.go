package routes

import (
	"database/sql"
	"errors"
	"fmt"
	"slices"

	"lantern/internal/api"
	"lantern/internal/media"
)

type nativeAttachmentEpisode struct {
	ID      string `json:"id"`
	Season  int64  `json:"season"`
	Number  int64  `json:"number"`
	Name    string `json:"name"`
	HasFile bool   `json:"hasFile"`
}

type attachmentTitleState struct {
	id             string
	title          media.Row
	episodes       []nativeAttachmentEpisode
	providerID     int64
	metadataID     int64
	metadataKind   string
	originalChange *string
	seasonSummary  bool
	configuration  bool
}

func (h MetadataService) attachmentState(s *api.Scope, titleID string) (attachmentTitleState, error) {
	out := attachmentTitleState{id: titleID, configuration: h.tmdb.token != "", episodes: []nativeAttachmentEpisode{}}
	if _, err := s.RequireAdministrator(); err != nil {
		return out, err
	}
	if _, err := s.TitleRow(titleID); err != nil {
		return out, err
	}
	titles, err := scanAll(s, "SELECT * FROM titles WHERE id=?", titleID)
	if err != nil {
		return out, err
	}
	if len(titles) != 1 {
		return out, api.Fail(404, api.MessageTitleUnavailable)
	}
	out.title = titles[0]
	if out.title["kind"].JS() != "series" {
		return out, api.Fail(400, "Reviewed episode attachment belongs to a series.")
	}
	out.seasonSummary, err = catalogueHas(s, "SELECT 1 FROM title_seasons WHERE title_id=? LIMIT 1", titleID)
	if err != nil {
		return out, err
	}
	err = s.QueryRow("SELECT provider_id,kind FROM title_metadata WHERE title_id=?", titleID).Scan(&out.metadataID, &out.metadataKind)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	err = s.QueryRow("SELECT provider_id,change_id FROM metadata_attachments WHERE title_id=?", titleID).Scan(&out.providerID, &out.originalChange)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return out, err
	}
	rows, err := s.Query(`SELECT e.id,e.season,e.number,e.name,
		EXISTS(SELECT 1 FROM files f WHERE f.episode_id=e.id AND f.present=1)
		FROM episodes e WHERE e.title_id=? ORDER BY e.season,e.number,e.id LIMIT ?`,
		titleID, attachmentEpisodeLimit+1)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var ep nativeAttachmentEpisode
		if err := rows.Scan(&ep.ID, &ep.Season, &ep.Number, &ep.Name, &ep.HasFile); err != nil {
			return out, err
		}
		out.episodes = append(out.episodes, ep)
	}
	return out, rows.Err()
}

func (state attachmentTitleState) nativeEpisodeRevision() (string, error) {
	items := make([][]any, 0, len(state.episodes))
	for _, ep := range state.episodes {
		items = append(items, []any{ep.ID, ep.Season, ep.Number, ep.Name})
	}
	digest, err := metadataDigest([]any{"native-episodes-v1", state.id, items})
	if err != nil {
		return "", err
	}
	return digest[:32], nil
}

func (state attachmentTitleState) titleBasis(s *api.Scope) (string, error) {
	locked, err := catalogueHas(s, "SELECT 1 FROM title_overrides WHERE title_id=?", state.id)
	if err != nil {
		return "", err
	}
	ordered := []any{}
	for _, key := range []string{"name", "kind", "year", "overview", "genres", "age_rating", "duration", "poster", "backdrop", "external_ids"} {
		ordered = append(ordered, state.title[key].JS())
	}
	return metadataDigest(append(ordered, locked))
}

func attachmentSources(s *api.Scope, titleID string) (string, error) {
	rows, err := numberingRows(s, "id revision", "SELECT id,revision FROM series_sources WHERE title_id=? ORDER BY id", titleID)
	if err != nil {
		return "", err
	}
	return metadataDigest(rows)
}

func (state attachmentTitleState) ineligible() string {
	switch {
	case state.originalChange != nil:
		return "This series already has a reviewed provider attachment. Replacing it is not supported."
	case state.metadataKind != "":
		return "This series already has a provider identity. Refresh it instead; replacing an established identity is not supported here."
	case state.seasonSummary:
		return "This series has stored provider season summaries, so it is not a local series."
	case len(state.episodes) == 0:
		return "This series has no local episodes. Link its metadata with the ordinary match instead."
	case len(state.episodes) > attachmentEpisodeLimit:
		return attachmentTooManyNative()
	case !state.configuration:
		return "Movie and series metadata is not configured on this server."
	}
	return ""
}

func attachmentTooManyNative() string {
	return fmt.Sprintf("This series has more than %d native episodes, more than one review supports.", attachmentEpisodeLimit)
}

func (state attachmentTitleState) requireEligible() error {
	if reason := state.ineligible(); reason != "" {
		status := 409
		if !state.configuration && reason == "Movie and series metadata is not configured on this server." {
			status = 503
		}
		return api.Fail(status, reason)
	}
	return nil
}

func (state attachmentTitleState) verifyProviderOwnership(s *api.Scope, providerID int64) error {
	owned, err := catalogueHas(s, `SELECT 1 FROM title_metadata WHERE kind='series' AND provider_id=? AND title_id<>?
		UNION ALL SELECT 1 FROM metadata_attachments WHERE provider_id=? AND title_id<>?
		UNION ALL SELECT 1 FROM titles WHERE kind='series' AND id<>? AND json_valid(external_ids)
		 AND CAST(json_extract(external_ids,'$.tmdb') AS TEXT)=CAST(? AS TEXT) LIMIT 1`,
		providerID, state.id, providerID, state.id, state.id, providerID)
	if err != nil {
		return err
	}
	if owned {
		return api.Fail(409, metadataLinkConflict)
	}
	ids, _ := api.ParseColumn(state.title["external_ids"].JS())
	if value := metadataField(ids, "tmdb"); value != nil && metadataNumber(value, 0) != float64(providerID) {
		return api.Fail(409, "This series already records a different TMDB identity.")
	}
	return nil
}

type attachmentDecision struct {
	season, episode            int64
	name                       string
	nativeID                   *string
	generation                 int64
	providerID                 *int64
	idSource                   *string
	nativeSeason, nativeNumber *int64
}

type attachmentGeneration struct {
	Generation int64   `json:"generation"`
	ChangeID   string  `json:"changeId"`
	At         int64   `json:"at"`
	ActorName  *string `json:"actorName"`
	Evidence   string  `json:"evidence"`
	Linked     int64   `json:"linked"`
	Unlinked   int64   `json:"unlinked"`
	Renamed    int64   `json:"renamed"`
	Baselined  bool    `json:"baselined"`
}

func attachmentDecisions(s *api.Scope, titleID string) ([]attachmentDecision, error) {
	rows, err := s.Query(`SELECT e.provider_season,e.provider_episode,e.provider_name,e.episode_id,0,
		COALESCE(i.provider_episode_id,b.provider_episode_id),
		CASE WHEN i.provider_episode_id IS NOT NULL THEN 'recorded' WHEN b.provider_episode_id IS NOT NULL THEN 'baseline' END,
		e.native_season,e.native_number
		FROM metadata_attachment_episodes e
		LEFT JOIN metadata_attachment_episode_ids i ON i.title_id=e.title_id AND i.provider_season=e.provider_season AND i.provider_episode=e.provider_episode
		LEFT JOIN metadata_attachment_baselines b ON b.title_id=e.title_id AND b.provider_season=e.provider_season AND b.provider_episode=e.provider_episode
		WHERE e.title_id=?
		UNION ALL SELECT provider_season,provider_episode,provider_name,episode_id,generation,
		  provider_episode_id,'recorded',native_season,native_number
		FROM metadata_attachment_extension_episodes WHERE title_id=?
		ORDER BY 1,2`, titleID, titleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	decisions := []attachmentDecision{}
	for rows.Next() {
		var d attachmentDecision
		if err := rows.Scan(&d.season, &d.episode, &d.name, &d.nativeID, &d.generation, &d.providerID, &d.idSource, &d.nativeSeason, &d.nativeNumber); err != nil {
			return nil, err
		}
		decisions = append(decisions, d)
	}
	return decisions, rows.Err()
}

func attachmentGenerations(s *api.Scope, titleID string) ([]attachmentGeneration, error) {
	rows, err := s.Query(`SELECT g.generation,g.change_id,g.at,p.name,g.evidence,g.linked,g.unlinked,g.renamed,g.baselined
		FROM metadata_attachment_generations g LEFT JOIN profiles p ON p.id=g.actor_id
		WHERE g.title_id=? ORDER BY g.generation`, titleID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []attachmentGeneration{}
	for rows.Next() {
		var g attachmentGeneration
		if err := rows.Scan(&g.Generation, &g.ChangeID, &g.At, &g.ActorName, &g.Evidence, &g.Linked, &g.Unlinked, &g.Renamed, &g.Baselined); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func attachmentEffectiveRevision(titleID string, original *string, chain []attachmentGeneration) (string, error) {
	changes := make([]string, 0, len(chain))
	for _, generation := range chain {
		changes = append(changes, generation.ChangeID)
	}
	digest, err := metadataDigest([]any{"metadata-attachment-effective-v1", titleID, original, changes})
	if err != nil {
		return "", err
	}
	return digest[:32], nil
}

func (state attachmentTitleState) extensionIneligible(decisions []attachmentDecision) string {
	ids, _ := api.ParseColumn(state.title["external_ids"].JS())
	tmdb := metadataField(ids, "tmdb")
	switch {
	case state.originalChange == nil:
		return "This series has no reviewed provider attachment to extend."
	case state.metadataKind != "series" || state.metadataID != state.providerID || tmdb != nil && metadataNumber(tmdb, 0) != float64(state.providerID):
		return "The stored provider identity no longer matches the reviewed attachment, so it cannot be extended."
	case state.seasonSummary:
		return "This series has stored provider season summaries, so its episodes cannot be extended by review."
	case len(state.episodes) == 0:
		return "This series has no local episodes to link."
	case len(state.episodes) > attachmentEpisodeLimit:
		return attachmentTooManyNative()
	case !state.configuration:
		return "Movie and series metadata is not configured on this server."
	}
	used := map[string]bool{}
	for _, decision := range decisions {
		if decision.nativeID != nil {
			used[*decision.nativeID] = true
		}
	}
	if !slices.ContainsFunc(state.episodes, func(ep nativeAttachmentEpisode) bool { return !used[ep.ID] }) {
		return "Every Lantern episode of this series is already linked to a provider episode."
	}
	return ""
}

type storedAttachmentLink struct {
	Season   int64   `json:"providerSeason"`
	Episode  int64   `json:"providerEpisode"`
	Name     string  `json:"providerName"`
	NativeID *string `json:"episodeId"`
}

type attachmentExtensionLink struct {
	storedAttachmentLink
	Generation int64 `json:"generation"`
}

type effectiveAttachment struct {
	Revision         string                    `json:"revision"`
	Generation       int64                     `json:"generation"`
	GenerationCount  int64                     `json:"generationCount"`
	Linked           int                       `json:"linked"`
	Unlinked         int                       `json:"unlinked"`
	UsedEpisodeIDs   []string                  `json:"usedEpisodeIds"`
	ExtensionLinks   []attachmentExtensionLink `json:"extensionLinks"`
	Generations      []attachmentGeneration    `json:"generations"`
	BaselineRequired bool                      `json:"baselineRequired"`
	Extendable       bool                      `json:"extendable"`
	Reason           *string                   `json:"reason"`
}

type attachmentRecord struct {
	ChangeID     string                 `json:"changeId"`
	ProviderID   int64                  `json:"providerId"`
	ProviderName string                 `json:"providerName"`
	At           int64                  `json:"at"`
	ActorName    *string                `json:"actorName"`
	Evidence     string                 `json:"evidence"`
	Linked       int64                  `json:"linked"`
	Unlinked     int64                  `json:"unlinked"`
	Links        []storedAttachmentLink `json:"links"`
	Effective    effectiveAttachment    `json:"effective"`
}

func (state attachmentTitleState) record(s *api.Scope) (*attachmentRecord, error) {
	record := attachmentRecord{Links: []storedAttachmentLink{}}
	err := s.QueryRow(`SELECT c.id,c.provider_id,c.provider_name,c.at,p.name,c.evidence,c.linked,c.unlinked
		FROM metadata_attachments a JOIN metadata_attachment_changes c ON c.id=a.change_id
		LEFT JOIN profiles p ON p.id=c.actor_id WHERE a.title_id=?`, state.id).
		Scan(&record.ChangeID, &record.ProviderID, &record.ProviderName, &record.At, &record.ActorName, &record.Evidence, &record.Linked, &record.Unlinked)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	decisions, err := attachmentDecisions(s, state.id)
	if err != nil {
		return nil, err
	}
	generations, err := attachmentGenerations(s, state.id)
	if err != nil {
		return nil, err
	}
	out := &record.Effective
	out.Revision, err = attachmentEffectiveRevision(state.id, state.originalChange, generations)
	if err != nil {
		return nil, err
	}
	if len(generations) > 0 {
		out.Generation = generations[len(generations)-1].Generation
		out.GenerationCount = out.Generation
	}
	out.Generations = generations[max(0, len(generations)-20):]
	out.UsedEpisodeIDs = []string{}
	out.ExtensionLinks = []attachmentExtensionLink{}
	for _, decision := range decisions {
		if decision.nativeID != nil {
			out.UsedEpisodeIDs = append(out.UsedEpisodeIDs, *decision.nativeID)
		}
		l := storedAttachmentLink{Season: decision.season, Episode: decision.episode, Name: decision.name, NativeID: decision.nativeID}
		if decision.generation > 0 {
			out.ExtensionLinks = append(out.ExtensionLinks, attachmentExtensionLink{storedAttachmentLink: l, Generation: decision.generation})
		} else {
			record.Links = append(record.Links, l)
			out.BaselineRequired = out.BaselineRequired || decision.providerID == nil
		}
	}
	out.Linked, out.Unlinked = len(out.UsedEpisodeIDs), len(decisions)-len(out.UsedEpisodeIDs)
	reason := state.extensionIneligible(decisions)
	out.Extendable = reason == ""
	if reason != "" {
		out.Reason = &reason
	}
	return &record, nil
}

func (h MetadataService) attachmentContext(r *api.Request) (api.Response, error) {
	var out struct {
		TitleID    string                    `json:"titleId"`
		TitleName  any                       `json:"titleName"`
		Configured bool                      `json:"configured"`
		Eligible   bool                      `json:"eligible"`
		Reason     *string                   `json:"reason"`
		Revision   string                    `json:"nativeRevision"`
		Episodes   []nativeAttachmentEpisode `json:"episodes"`
		Attachment *attachmentRecord         `json:"attachment"`
	}
	err := r.Read(func(s *api.Scope) error {
		state, err := h.attachmentState(s, r.Param("title"))
		if err != nil {
			return err
		}
		out.TitleID, out.TitleName, out.Configured = state.id, state.title["name"].JS(), state.configuration
		reason := state.ineligible()
		out.Eligible = reason == ""
		if reason != "" {
			out.Reason = &reason
		}
		out.Episodes = state.episodes[:min(len(state.episodes), attachmentEpisodeLimit)]
		out.Revision, err = state.nativeEpisodeRevision()
		if err != nil {
			return err
		}
		out.Attachment, err = state.record(s)
		return err
	})
	return api.JSON(out), err
}
