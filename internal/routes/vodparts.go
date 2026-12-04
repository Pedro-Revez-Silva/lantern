package routes

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	messagePartsMode        = "This episode is joined from separate files and plays in Auto only: Original and Remux would open just one file."
	messagePartsUnavailable = "This version is no longer available. Choose another version."
	messagePartsForced      = "No file of this episode marks any of this track’s captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off."
	partsServerLimit        = 64
)

type partBinding struct {
	set, digest, title, episode string
	ordinal                     int
}

type vodPartMember struct {
	ref         sourceRef
	fingerprint string
	fact        vod.PartMemberFact
	metadata    any
	lastFrame   *float64
}

type vodPartsSource struct {
	id, digest, title, episode string
	timeline                   vod.PartsTimeline
	mapping                    vod.PartsMapping
	plan                       vod.PartsClock
	members                    []vodPartMember
	selection                  vod.BitmapSelection
	burnIn                     *int
}

func lookupParts(q media.DB, setID string, expected playbackExpectation) (media.Row, error) {
	return firstRow(q, "SELECT * FROM episode_part_sets WHERE id=? AND title_id=? AND episode_id=?", setID, expected.title, expected.episode)
}

func readParts(row media.Row) (vod.PartsTimeline, vod.PartsMapping, vod.PartsClock, error) {
	digest, _ := row["timeline_digest"].Text()
	if !vod.JSEqual(row["contract"].JS(), float64(vod.PartsContract)) || !reviewedDigest.MatchString(digest) {
		return vod.PartsTimeline{}, vod.PartsMapping{}, vod.PartsClock{}, api.ErrUnproven
	}
	timeline, _ := row["timeline"].Text()
	mapping, _ := row["mapping"].Text()
	facts, mapData, plan, err := vod.ReadPartsReview([]byte(timeline), []byte(mapping))
	if err != nil || !vod.JSEqual(row["count"].JS(), float64(len(facts.Members))) {
		return vod.PartsTimeline{}, vod.PartsMapping{}, vod.PartsClock{}, api.ErrUnproven
	}
	return facts, mapData, plan, nil
}

func checkPartRef(q media.DB, ref sourceRef) (media.Row, media.Row, error) {
	binding := ref.part
	set, err := lookupParts(q, binding.set, playbackExpectation{title: binding.title, episode: binding.episode})
	if err != nil {
		return nil, nil, err
	}
	if set == nil || !jsEqual(set["timeline_digest"], binding.digest) {
		return nil, nil, api.Fail(409, messageSourceChanged)
	}
	member, err := firstRow(q, "SELECT * FROM episode_part_members WHERE set_id=? AND file_id=? AND ordinal=?", binding.set, ref.fileID, binding.ordinal)
	if err != nil {
		return nil, nil, err
	}
	if member == nil || !jsEqual(member["path"], ref.path) || !sameLibrary(member["library_id"], ref.libraryID) {
		return nil, nil, api.Fail(409, messageSourceChanged)
	}
	return set, member, nil
}

func partFingerprint(set string, ordinal int, path string, info syscall.Stat_t) string {
	key := strings.Join([]string{"episode-parts-member-v1", set, strconv.Itoa(ordinal), path,
		strconv.FormatUint(uint64(info.Dev), 10), strconv.FormatUint(info.Ino, 10), strconv.FormatInt(info.Size, 10), strconv.FormatInt(info.Mtim.Nano(), 10)}, "|")
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

func (v vodRoutes) resolveParts(scope *api.Scope, input versionStartInput) (*vodPartsSource, error) {
	set, err := lookupParts(scope, input.partsID, *input.expected)
	if err != nil {
		return nil, err
	}
	if set == nil {
		return nil, api.Fail(404, messageWrongItem)
	}
	rows, err := scanRows(scope, "SELECT * FROM episode_part_members WHERE set_id=? ORDER BY ordinal", input.partsID)
	if err != nil {
		return nil, err
	}
	if !vod.JSEqual(set["count"].JS(), float64(len(rows))) || len(rows) < 2 || len(rows) > 8 {
		return nil, api.Fail(404, messagePartsUnavailable)
	}
	timeline, mapping, plan, err := readParts(set)
	if err != nil {
		return nil, err
	}
	episode, _ := set["episode_id"].Text()
	timelineDigest, _ := set["timeline_digest"].Text()
	parts := &vodPartsSource{id: input.partsID, digest: timelineDigest, title: input.expected.title, episode: episode,
		timeline: timeline, mapping: mapping, plan: plan, burnIn: input.burnIn, members: make([]vodPartMember, 0, len(rows))}
	resolver := media.NewPointResolver(v.media, scope)
	allowed := true
	for index, row := range rows {
		ordinal := index + 1
		fileID, _ := row["file_id"].Text()
		path, _ := row["path"].Text()
		library, _ := row["library_id"].Text()
		if !vod.JSEqual(row["ordinal"].JS(), float64(ordinal)) {
			return nil, api.Fail(404, messagePartsUnavailable)
		}
		info, err := statPath(path)
		if err != nil {
			return nil, api.Fail(404, messagePartsUnavailable)
		}
		valid, err := resolver.ReviewedPartAllowed(set, row, info)
		if err != nil {
			return nil, err
		}
		if !valid {
			return nil, api.Fail(404, messagePartsUnavailable)
		}
		memberAllowed, err := v.fileAllowed(scope, row)
		if err != nil {
			return nil, err
		}
		allowed = allowed && memberAllowed
		fact := timeline.Members[index]
		if fact.FileID != fileID {
			return nil, api.ErrUnproven
		}
		ref := sourceRef{fileID: fileID, libraryID: library, rowPath: path, path: path, identity: info,
			part: &partBinding{set: parts.id, digest: parts.digest, title: parts.title, episode: episode, ordinal: ordinal}}
		parts.members = append(parts.members, vodPartMember{ref: ref, fact: fact, fingerprint: partFingerprint(parts.id, ordinal, path, info)})
	}
	if !allowed || parts.members[0].ref.fileID != input.fileID {
		return nil, api.Fail(404, messageWrongItem)
	}
	return parts, nil
}

func (p *vodPartsSource) target(part int) playbackTarget {
	ref := p.members[part].ref
	return playbackTarget{fileID: ref.fileID, path: ref.path, titleID: p.title, episodeID: p.episode}
}

func (p *vodPartsSource) ownerResources() ([]api.ClaimResource, []playbackTarget) {
	resources := make([]api.ClaimResource, 0, len(p.members))
	targets := make([]playbackTarget, 0, len(p.members))
	for index, member := range p.members {
		resources = append(resources, member.ref.scope())
		targets = append(targets, p.target(index))
	}
	return resources, targets
}

func (p *vodPartsSource) bitmap(part int) *vod.PartBitmapFact {
	if p.burnIn == nil {
		return nil
	}
	mapped := p.mapping.Captions[*p.burnIn].Members[part]
	if mapped == nil {
		return nil
	}
	for _, bitmap := range p.members[part].fact.Bitmap {
		if bitmap.Index == *mapped.Index {
			return &bitmap
		}
	}
	return nil
}

func choosePartCaptions(input startInput, parts *vodPartsSource) error {
	if input.burnIn == nil {
		if input.burnInMode != nil {
			return api.Fail(400, messageBurnInModeTrack)
		}
		return nil
	}
	if *input.burnIn >= len(parts.mapping.Captions) {
		return api.Fail(400, "Choose a caption track in this episode.")
	}
	if parts.mapping.Captions[*input.burnIn].Kind != "bitmap" {
		return api.Fail(400, "This caption track is shown as text. Choose it as a caption instead.")
	}
	parts.selection = vod.BitmapAll
	if input.burnInMode == nil || *input.burnInMode != string(vod.BitmapForced) {
		return nil
	}
	parts.selection = vod.BitmapForced
	for index := range parts.members {
		if track := parts.bitmap(index); track != nil && track.Format == vod.BitmapDVB {
			return api.Fail(409, vod.DVBForcedRefusal)
		}
	}
	return nil
}

func (v vodRoutes) probePart(r *api.Request, member *vodPartMember) error {
	metadata, err := v.probeContext(r.Context(), r.Kernel(), member.ref, member.fingerprint)
	if err != nil {
		return err
	}
	streams, _ := vod.Optional(metadata, "streams").([]any)
	var video any
	for _, stream := range streams {
		if vod.JSEqual(vod.Optional(stream, "codec_type"), "video") && !vod.Truthy(vod.Optional(vod.Optional(stream, "disposition"), "attached_pic")) {
			video = stream
			break
		}
	}
	if video == nil {
		return api.Fail(409, "A chosen file has no video stream.")
	}
	measured := member.fact
	if vod.IsHDR(video) || !vod.JSEqual(vod.Optional(video, "index"), float64(measured.Video.Index)) ||
		!vod.JSEqual(vod.Optional(video, "codec_name"), measured.Video.Codec) || api.Number(vod.Optional(video, "width")) != float64(measured.Video.Width) ||
		api.Number(vod.Optional(video, "height")) != float64(measured.Video.Height) {
		return api.Fail(409, messageSourceReopen)
	}
	frameRate := vod.Optional(video, "avg_frame_rate")
	if !vod.Truthy(frameRate) {
		frameRate = vod.Optional(video, "r_frame_rate")
	}
	if !vod.Truthy(frameRate) {
		frameRate = "24/1"
	}
	values := vod.Numbers(vod.JSString(frameRate))
	n, d := vod.Round(vod.At(values, 0)), vod.Round(vod.At(values, 1))
	if d == 0 || math.IsNaN(d) {
		d = 1
	}
	if n > 60*d {
		n, d = 60, 1
	} else if n > 0 && n < d {
		n, d = 1, 1
	}
	if n != float64(measured.FPSNum) || d != float64(measured.FPSDen) {
		return api.Fail(409, messageSourceReopen)
	}
	display, err := vod.Dimensions(video)
	if err != nil {
		return mapped(err)
	}
	format := vod.Optional(metadata, "format")
	origin, _ := vod.ClockSeconds(vod.Optional(format, "start_time"))
	if display != measured.Display || origin != measured.Origin || vod.Transport(format) != measured.Transport || !partStreamsMatch(streams, measured) {
		return api.Fail(409, messageSourceReopen)
	}
	clock, err := v.videoClockContext(r.Context(), r.Kernel(), member.ref, member.fingerprint, metadata, video, false)
	if err != nil {
		return err
	}
	member.lastFrame = clock.LastFrame
	clock.LastFrame = nil
	if !reflect.DeepEqual(clock, measured.Clock) {
		return api.Fail(409, messageSourceReopen)
	}
	member.metadata = metadata
	return nil
}

func partStreamsMatch(streams []any, fact vod.PartMemberFact) bool {
	audio := vod.Tracks(streams, "audio")
	if len(audio) != len(fact.Audio) {
		return false
	}
	for i, track := range audio {
		if !vod.JSEqual(track.Index, float64(fact.Audio[i].Index)) || !vod.JSEqual(track.Codec, fact.Audio[i].Codec) {
			return false
		}
	}
	var text, bitmap int
	for _, track := range vod.Tracks(streams, "subtitle") {
		if track.Supported {
			if text >= len(fact.Text) || !vod.JSEqual(track.Index, float64(fact.Text[text].Index)) || !vod.JSEqual(track.Codec, fact.Text[text].Codec) {
				return false
			}
			text++
		}
		switch track.Codec {
		case vod.PGSCodec, vod.DVDCodec, vod.DVBCodec:
			if bitmap >= len(fact.Bitmap) || !vod.JSEqual(track.Index, float64(fact.Bitmap[bitmap].Index)) || !vod.JSEqual(track.Codec, fact.Bitmap[bitmap].Codec) {
				return false
			}
			if track.Codec == vod.DVDCodec {
				index := slices.IndexFunc(streams, func(s any) bool { return vod.JSEqual(vod.Optional(s, "index"), track.Index) })
				if index < 0 {
					return false
				}
				w, h := api.Number(vod.Optional(streams[index], "width")), api.Number(vod.Optional(streams[index], "height"))
				c := fact.Bitmap[bitmap].Canvas
				if (w > 0 && h > 0) != (c != nil) || c != nil && (w != float64(c.Width) || h != float64(c.Height)) {
					return false
				}
			}
			bitmap++
		}
	}
	return text == len(fact.Text) && bitmap == len(fact.Bitmap)
}

func (v vodRoutes) readPartBitmap(ctx context.Context, part vodPartMember, fact *vod.PartBitmapFact, selection vod.BitmapSelection) (*vodCaptionLease, error) {
	origin := int64(0)
	if fact.Format == vod.BitmapDVB {
		start := vod.Optional(vod.Optional(part.metadata, "format"), "start_time")
		value, ok := vod.DVBOriginTicks(start)
		if !ok {
			return nil, api.Fail(409, fact.Format.RefusalPrefix()+": the source clock origin is unknown.")
		}
		origin = int64(value)
	}
	return v.loadCaptions(ctx, part.ref, part.fingerprint, vodCaptionChoice{stream: fact.Index, format: fact.Format,
		selection: selection, origin: origin, canvas: fact.Canvas})
}

func (v vodRoutes) checkPartCaptions(r *api.Request, parts *vodPartsSource, owner *vodOwner) error {
	var forced int
	for index, member := range parts.members {
		fact := parts.bitmap(index)
		if fact == nil {
			continue
		}
		lease, err := v.readPartBitmap(r.Context(), member, fact, parts.selection)
		if err != nil {
			return err
		}
		track := lease.entry.track
		width, height := track.Size()
		wrongCanvas := (fact.Format != vod.BitmapPGS || track.HasScreens()) && (width != member.fact.Video.Width || height != member.fact.Video.Height)
		forced += track.ForcedObjects()
		lease.release()
		if err := v.checkParts(r, parts, owner.claim); err != nil {
			return err
		}
		if wrongCanvas {
			return api.Fail(409, "These captions can't be shown: a file's caption canvas does not match its picture.")
		}
	}
	if parts.selection == vod.BitmapForced && forced == 0 {
		return api.Fail(409, messagePartsForced)
	}
	return nil
}

func (v vodRoutes) checkParts(r *api.Request, parts *vodPartsSource, claim *api.Claim) error {
	return v.live(r, func(s *api.Scope) error { return v.checkPartsScope(s, parts, claim) })
}

func (v vodRoutes) checkPartsScope(s *api.Scope, parts *vodPartsSource, claim *api.Claim) error {
	if err := claim.Check(s); err != nil {
		return api.Fail(404, messageVodGone)
	}
	if _, err := s.TitleRow(parts.title); err != nil {
		return err
	}
	restricted, libraries, err := s.LibraryAccess()
	if err != nil {
		return err
	}
	if err := checkPartsCount(s, parts); err != nil {
		return err
	}
	for _, member := range parts.members {
		if restricted && !slices.Contains(libraries, member.ref.libraryID) {
			return api.Fail(409, messageSourceChanged)
		}
		if err := v.verifySource(s, member.ref); err != nil {
			return err
		}
	}
	return nil
}

func checkPartsCount(scope *api.Scope, parts *vodPartsSource) error {
	var count int
	if err := scope.QueryRow("SELECT COUNT(*) FROM episode_part_members WHERE set_id=?", parts.id).Scan(&count); err != nil {
		return err
	}
	if count != len(parts.members) {
		return api.Fail(409, messageSourceChanged)
	}
	return nil
}

func (v vodRoutes) checkPartSessionRows(scope *api.Scope, parts *vodPartsSource) error {
	if err := versionMediaItem(scope, parts.title, parts.episode); err != nil {
		return err
	}
	if err := checkPartsCount(scope, parts); err != nil {
		return err
	}
	for index, member := range parts.members {
		if err := v.checkSessionRows(scope, member.ref, parts.target(index)); err != nil {
			return err
		}
	}
	return nil
}
