package routes

import (
	"bytes"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/media"
	"lantern/internal/vod"
)

var partsCaptionID = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)

func partsTrackIndex(value any) (*int, bool) {
	v, ok := api.Integer(0, 127)(value)
	if !ok {
		return nil, false
	}
	index := int(v.(float64))
	return &index, true
}

func partsInputMapping[T any](limit int, parse func(any) (T, bool)) api.Check {
	return func(input any) (any, bool) {
		choices, ok := input.([]any)
		if !ok || len(choices) > limit {
			return nil, false
		}
		result := make([][]T, len(choices))
		for i, entry := range choices {
			object, ok := entry.(*jsjson.Object)
			if !ok || object.Len() != 1 {
				return nil, false
			}
			value, _ := object.Get("members")
			members, ok := value.([]any)
			if !ok || len(members) > 8 {
				return nil, false
			}
			result[i] = make([]T, len(members))
			for j, member := range members {
				if member == nil {
					continue
				}
				parsed, ok := parse(member)
				if !ok {
					return nil, false
				}
				result[i][j] = parsed
			}
		}
		return result, true
	}
}

func partsCaptionChoice(value any) (*vod.PartCaptionRef, bool) {
	object, ok := value.(*jsjson.Object)
	if !ok || object.Len() != 2 {
		return nil, false
	}
	kind, _ := object.Get("kind")
	switch kind {
	case "sidecar":
		id, exists := object.Get("id")
		text, ok := id.(string)
		return &vod.PartCaptionRef{Kind: "sidecar", ID: text}, exists && ok && partsCaptionID.MatchString(text)
	case "text", "bitmap":
		index, _ := object.Get("index")
		n, ok := partsTrackIndex(index)
		return &vod.PartCaptionRef{Kind: kind.(string), Index: n}, ok
	default:
		return nil, false
	}
}

func partsAudioMapping(choices [][]*int, facts []vod.PartMemberFact) ([]vod.PartAudioMap, error) {
	result := make([]vod.PartAudioMap, 0, len(choices))
	seen := map[string]bool{}
	for _, choice := range choices {
		if len(choice) != len(facts) || !slices.ContainsFunc(choice, func(index *int) bool { return index != nil }) {
			return nil, api.Fail(400, "Each audio choice needs one track or Silence for every file, and at least one track.")
		}
		var first *vod.PartAudioFact
		for i, index := range choice {
			if index == nil {
				continue
			}
			match := slices.IndexFunc(facts[i].Audio, func(track vod.PartAudioFact) bool { return track.Index == *index })
			if match < 0 {
				return nil, api.Fail(400, fmt.Sprintf("File %d has no such audio track.", i+1))
			}
			if first == nil {
				first = &facts[i].Audio[match]
			}
		}
		encoded, _ := partsAdminJSON(choice)
		if seen[string(encoded)] {
			return nil, api.Fail(400, "The same audio choice is listed twice.")
		}
		seen[string(encoded)] = true
		result = append(result, vod.PartAudioMap{Label: first.Label, Language: first.Language, Members: choice})
	}
	return result, nil
}

func partsCaptionTrack(facts vod.PartMemberFact, ref vod.PartCaptionRef) (label, language string, err error) {
	i := facts.Ordinal
	switch ref.Kind {
	case "sidecar":
		at := slices.IndexFunc(facts.Sidecars, func(sidecar vod.PartSidecarFact) bool { return sidecar.ID == ref.ID })
		if at < 0 {
			return "", "", api.Fail(400, fmt.Sprintf("File %d has no such caption file.", i))
		}
		track := facts.Sidecars[at]
		if track.Label == "" {
			track.Label = track.Language
		}
		return track.Label, track.Language, nil
	case "text":
		at := slices.IndexFunc(facts.Text, func(track vod.PartTrackFact) bool { return track.Index == *ref.Index })
		if at < 0 {
			return "", "", api.Fail(400, fmt.Sprintf("File %d has no such text caption.", i))
		}
		track := facts.Text[at]
		return track.Label, track.Language, nil
	default:
		at := slices.IndexFunc(facts.Bitmap, func(track vod.PartBitmapFact) bool { return track.Index == *ref.Index })
		if at < 0 {
			return "", "", api.Fail(400, fmt.Sprintf("File %d has no such burned-in caption.", i))
		}
		track := facts.Bitmap[at]
		if track.Unavailable != nil && *track.Unavailable != "" {
			return "", "", api.Fail(409, fmt.Sprintf("File %d: %s", i, *track.Unavailable))
		}
		return track.Label, track.Language, nil
	}
}

func partsCaptionMapping(choices [][]*vod.PartCaptionRef, facts []vod.PartMemberFact) ([]vod.PartCaptionMap, error) {
	result := make([]vod.PartCaptionMap, 0, len(choices))
	seen := map[string]bool{}
	for _, choice := range choices {
		if len(choice) != len(facts) || !slices.ContainsFunc(choice, func(ref *vod.PartCaptionRef) bool { return ref != nil }) {
			return nil, api.Fail(400, "Each caption choice needs one caption or Nothing for every file, and at least one caption.")
		}
		isBitmap := func(ref *vod.PartCaptionRef) bool { return ref != nil && ref.Kind == "bitmap" }
		isText := func(ref *vod.PartCaptionRef) bool { return ref != nil && ref.Kind != "bitmap" }
		bitmap := slices.ContainsFunc(choice, isBitmap)
		if bitmap && slices.ContainsFunc(choice, isText) {
			return nil, api.Fail(400, "One caption choice cannot mix burned-in and text captions: its mode would change at a join.")
		}
		logical := vod.PartCaptionMap{Kind: "text", Language: "und", Members: choice}
		if bitmap {
			logical.Kind = "bitmap"
		}
		for i, ref := range choice {
			if ref == nil {
				continue
			}
			label, language, err := partsCaptionTrack(facts[i], *ref)
			if err != nil {
				return nil, err
			}
			if logical.Label == "" {
				logical.Label, logical.Language = label, language
			}
		}
		encoded, _ := partsAdminJSON(choice)
		if seen[string(encoded)] {
			return nil, api.Fail(400, "The same caption choice is listed twice.")
		}
		seen[string(encoded)] = true
		result = append(result, logical)
	}
	return result, nil
}

type partsStoredIdentity struct {
	Device string `json:"device"`
	Inode  string `json:"inode"`
	Size   string `json:"size"`
	Mtime  string `json:"mtime"`
}

type partsReviewMember struct {
	FileID           string              `json:"fileId"`
	FileRowid        int64               `json:"fileRowid"`
	Path             string              `json:"path"`
	LibraryID        string              `json:"libraryId"`
	LibraryDigest    string              `json:"libraryDigest"`
	Identity         partsStoredIdentity `json:"identity"`
	ProvenanceDigest string              `json:"provenanceDigest"`
}

func (m partsReviewMember) scope() api.ClaimResource {
	return api.ClaimResource{Scope: "file", ID: m.FileID, LibraryID: m.LibraryID,
		Device: media.CanonicalPhysical(m.Identity.Device), Inode: media.CanonicalPhysical(m.Identity.Inode)}
}

func (m partsAdminMember) review() partsReviewMember {
	identity := scanIdentityOf(m.stat)
	return partsReviewMember{m.fileID(), int64(scanInt(m.file, "file_rowid")), m.path(), m.library.ID,
		media.PartsLibraryDigest(m.library), partsStoredIdentity{identity.device, identity.inode, identity.size, identity.mtime}, m.digest}
}

type partsReviewData struct {
	Contract       int                     `json:"contract"`
	TitleID        string                  `json:"titleId"`
	EpisodeID      string                  `json:"episodeId"`
	Episode        combinedEpisodeSnapshot `json:"episode"`
	Members        []partsReviewMember     `json:"members"`
	Timeline       vod.PartsTimeline       `json:"timeline"`
	TimelineDigest string                  `json:"timelineDigest"`
	Mapping        vod.PartsMapping        `json:"mapping"`
}

func (d partsReviewData) selection() partsChosen {
	ids := make([]string, len(d.Members))
	for i, member := range d.Members {
		ids[i] = member.FileID
	}
	return partsChosen{d.TitleID, d.EpisodeID, ids}
}

func (d partsReviewData) timelineDigest() (string, error) {
	scope := make([]any, len(d.Members))
	for i, m := range d.Members {
		scope[i] = []any{m.FileID, m.FileRowid, m.Path, m.Identity, m.LibraryDigest}
	}
	payload, err := partsAdminJSON([]any{"episode-parts-timeline-v1", vod.PartsContract, d.Timeline, d.Mapping, scope})
	return digestText(string(payload)), err
}

func (p partsAdmin) preview(r *api.Request) (api.Response, error) {
	if err := partsAdminRate(r); err != nil {
		return api.Response{}, err
	}
	raw, err := r.ReadJSON()
	if err != nil {
		return api.Response{}, err
	}
	spec := append(slices.Clone(partsChoicesFields),
		api.Field{Name: "audio", Check: partsInputMapping(8, partsTrackIndex)},
		api.Field{Name: "captions", Check: partsInputMapping(16, partsCaptionChoice)})
	input, err := api.StrictShape(raw, spec...)
	if err != nil {
		return api.Response{}, api.Fail(400, partsAdminCount+" Choose each audio and caption track explicitly.")
	}
	now, selected := r.Now(), partsSelection(fields{input})
	audio, _ := input.Get("audio")
	captions, _ := input.Get("captions")
	return p.withInspection(r, selected, func(state partsInspectionState, facts []vod.PartMemberFact, claim *api.Claim) (api.Response, error) {
		timeline, _, err := partsTimeline(facts)
		if err != nil {
			return api.Response{}, err
		}
		audioMap, err := partsAudioMapping(audio.([][]*int), facts)
		if err != nil {
			return api.Response{}, err
		}
		captionMap, err := partsCaptionMapping(captions.([][]*vod.PartCaptionRef), facts)
		if err != nil {
			return api.Response{}, err
		}
		data := partsReviewData{Contract: vod.PartsContract, TitleID: selected.titleID, EpisodeID: selected.episodeID,
			Episode: state.episode, Timeline: timeline, Mapping: vod.PartsMapping{Audio: audioMap, Captions: captionMap}, Members: []partsReviewMember{}}
		for _, member := range state.members {
			data.Members = append(data.Members, member.review())
		}
		data.TimelineDigest, err = data.timelineDigest()
		if err != nil {
			return api.Response{}, err
		}
		payload, err := partsAdminJSON(data)
		if err != nil {
			return api.Response{}, err
		}
		id := randomID()
		err = r.Write(func(w *api.Writing) error {
			current, err := p.checked(&w.Scope, selected, claim)
			if err != nil {
				return err
			}
			if current.episode != state.episode || !partsMembersEqual(state.members, current.members) {
				return api.Fail(409, partsAdminProvenance)
			}
			return writePartsReview(w, id, now, data, payload)
		})
		if err != nil {
			return api.Response{}, err
		}
		var body partsAdminReviewDTO
		err = r.Read(func(s *api.Scope) error {
			row, err := partsOwnedReview(s, id)
			if err != nil {
				return err
			}
			body, err = partsReviewDTO(s, row, data)
			return err
		})
		return api.JSON(body), err
	})
}

func writePartsReview(w *api.Writing, id string, now int64, data partsReviewData, payload []byte) error {
	if _, err := w.Exec("DELETE FROM episode_part_reviews WHERE confirmed_at IS NULL AND expires_at<?", now); err != nil {
		return err
	}
	if _, err := w.Exec("DELETE FROM episode_part_reviews WHERE confirmed_at IS NOT NULL AND confirmed_at<?", now-combinedReplayMS); err != nil {
		return err
	}
	var pending int
	if err := w.QueryRow(`SELECT COUNT(*) FROM episode_part_reviews
		WHERE profile_id=? AND confirmed_at IS NULL AND cancelled_at IS NULL`, w.Profile.ID).Scan(&pending); err != nil {
		return err
	}
	if pending >= 8 {
		return api.Fail(409, "Too many joined-episode reviews are pending for this profile. Cancel one or wait.")
	}
	evidence, err := partsAdminJSON([]any{"episode-parts-review-v1", id, w.Profile.ID, w.Profile.AccountID, json.RawMessage(payload)})
	if err != nil {
		return err
	}
	_, err = w.Exec(`INSERT INTO episode_part_reviews (id,profile_id,account_id,title_id,episode_id,data,digest,created_at,expires_at)
		VALUES (?,?,?,?,?,?,?,?,?)`, id, w.Profile.ID, w.Profile.AccountID, data.TitleID, data.EpisodeID,
		string(payload), digestText(string(evidence)), now, now+combinedReviewMS)
	return err
}

func readPartsAdminReview(row media.Row) (partsReviewData, error) {
	raw := []byte(scanText(row, "data"))
	var data partsReviewData
	if err := json.Unmarshal(raw, &data); err != nil {
		return data, api.ErrUnproven
	}
	canonical, err := partsAdminJSON(data)
	if err != nil || !bytes.Equal(canonical, raw) || data.Contract != vod.PartsContract || len(data.Members) < 2 ||
		len(data.Members) > 8 || len(data.Timeline.Members) != len(data.Members) {
		return data, api.ErrUnproven
	}
	timeline, err := partsAdminJSON(data.Timeline)
	if err != nil {
		return data, err
	}
	mapping, err := partsAdminJSON(data.Mapping)
	if err != nil {
		return data, err
	}
	if _, _, _, err := vod.ReadPartsReview(timeline, mapping); err != nil {
		return data, api.ErrUnproven
	}
	return data, nil
}

func partsOwnedReview(s *api.Scope, id string) (media.Row, error) {
	if err := requirePartsAdmin(s); err != nil {
		return nil, err
	}
	if !bindingPreviewID.MatchString(id) {
		return nil, api.Fail(404, partsAdminUnavailable)
	}
	row, err := firstRow(s, "SELECT * FROM episode_part_reviews WHERE id=? AND profile_id=? AND account_id=?", id, s.Profile.ID, s.Profile.AccountID)
	if err != nil {
		return nil, err
	}
	if row == nil {
		return nil, api.Fail(404, partsAdminUnavailable)
	}
	return row, nil
}

type partsReviewTrackDTO struct {
	Ordinal  int      `json:"ordinal"`
	Label    string   `json:"label"`
	Language string   `json:"language"`
	Kind     string   `json:"kind"`
	Members  []string `json:"members"`
}

func partsReviewTracks(data partsReviewData) ([]partsReviewTrackDTO, []partsReviewTrackDTO) {
	audio := make([]partsReviewTrackDTO, 0, len(data.Mapping.Audio))
	for i, track := range data.Mapping.Audio {
		result := partsReviewTrackDTO{i + 1, track.Label, track.Language, "audio", []string{}}
		for j, member := range track.Members {
			label := "Silence"
			if member != nil {
				facts := data.Timeline.Members[j].Audio
				at := slices.IndexFunc(facts, func(fact vod.PartAudioFact) bool { return fact.Index == *member })
				label = "Unavailable"
				if at >= 0 {
					label = "Track " + strconv.Itoa(*member) + " · " + facts[at].Label
				}
			}
			result.Members = append(result.Members, label)
		}
		audio = append(audio, result)
	}
	captions := make([]partsReviewTrackDTO, 0, len(data.Mapping.Captions))
	for i, track := range data.Mapping.Captions {
		result := partsReviewTrackDTO{i + 1, track.Label, track.Language, track.Kind, []string{}}
		for j, member := range track.Members {
			label := "Nothing"
			if member != nil && member.Kind == "sidecar" {
				name := "unnamed"
				for _, sidecar := range data.Timeline.Members[j].Sidecars {
					if sidecar.ID == member.ID && sidecar.Label != "" {
						name = sidecar.Label
						break
					}
				}
				label = "Caption file · " + name
			} else if member != nil {
				name, _, err := partsCaptionTrack(data.Timeline.Members[j], *member)
				label = "Unavailable"
				if err == nil {
					label = "Track " + strconv.Itoa(*member.Index) + " · " + name
				}
			}
			result.Members = append(result.Members, label)
		}
		captions = append(captions, result)
	}
	return audio, captions
}

type partsReviewMemberDTO struct {
	partsMemberFactsDTO
	Ordinal int     `json:"ordinal"`
	Start   float64 `json:"start"`
	End     float64 `json:"end"`
}

type partsReviewEpisode struct {
	ID     string `json:"id"`
	Season int    `json:"season"`
	Number int    `json:"number"`
	Name   string `json:"name"`
}

type partsAdminReviewDTO struct {
	ID            any                    `json:"id"`
	Digest        any                    `json:"digest"`
	CreatedAt     any                    `json:"createdAt"`
	ExpiresAt     any                    `json:"expiresAt"`
	Title         combinedTitleRef       `json:"title"`
	Episode       partsReviewEpisode     `json:"episode"`
	Members       []partsReviewMemberDTO `json:"members"`
	Duration      float64                `json:"duration"`
	Joins         []float64              `json:"joins"`
	Audio         []partsReviewTrackDTO  `json:"audio"`
	Captions      []partsReviewTrackDTO  `json:"captions"`
	Normalization []string               `json:"normalization"`
	Retained      []string               `json:"retained"`
	Consequences  []string               `json:"consequences"`
}

func partsReviewDTO(s *api.Scope, row media.Row, data partsReviewData) (partsAdminReviewDTO, error) {
	var body partsAdminReviewDTO
	title, err := visibleCombinedTitle(s, data.TitleID)
	if err != nil {
		return body, err
	}
	if title == nil {
		return body, api.Fail(404, partsAdminUnavailable)
	}
	_, plan, err := partsTimeline(data.Timeline.Members)
	if err != nil {
		return body, err
	}
	orders, err := partsOrders(s, data.TitleID, data.EpisodeID)
	if err != nil {
		return body, err
	}
	body = partsAdminReviewDTO{
		ID: row["id"].JS(), Digest: row["digest"].JS(), CreatedAt: row["created_at"].JS(), ExpiresAt: row["expires_at"].JS(),
		Title: combinedTitleRef{title["id"].JS(), title["name"].JS()}, Episode: partsReviewEpisode{data.Episode.ID, data.Episode.Season, data.Episode.Number, data.Episode.Name},
		Members: []partsReviewMemberDTO{}, Duration: plan.Duration(), Joins: []float64{}, Normalization: partsNormalization(data.Timeline),
		Retained: []string{
			"Every file keeps its catalogue record, path, bytes, scan record, labels and provenance exactly as they are.",
			"Other versions of this episode stay separate, with their own progress.",
		},
		Consequences: []string{
			"These files then play only together, as this one episode, in Auto. None of them opens alone or as a raw file.",
			"Progress, Continue Watching and history are saved for the whole joined episode.",
			"Lantern cannot undo this. A changed, moved or offline file makes the whole episode unavailable until it is restored exactly.",
		},
	}
	body.Audio, body.Captions = partsReviewTracks(data)
	if len(body.Audio) == 0 {
		body.Consequences = append(body.Consequences, "This episode plays without audio.")
	}
	for i, member := range data.Members {
		file, err := firstRow(s, "SELECT * FROM files WHERE id=?", member.FileID)
		if err != nil {
			return body, err
		}
		if file == nil {
			return body, api.ErrUnproven
		}
		provenance, err := readConversionProvenance(s, member.FileID, member.Path)
		if err != nil {
			return body, err
		}
		facts, err := partsFactsDTO(s, file, provenance, data.Timeline.Members[i], orders[member.FileID])
		if err != nil {
			return body, err
		}
		part := plan.Parts[i]
		body.Members = append(body.Members, partsReviewMemberDTO{facts, i + 1, part.Start, part.Start + part.Duration})
		if i != 0 {
			body.Joins = append(body.Joins, part.Start)
		}
	}
	return body, nil
}
