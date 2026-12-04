package routes

import (
	"regexp"
	"strconv"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/vod"
)

var reviewedDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

func admitPartsInput(input versionStartInput) error {
	if input.expected.segment != "" {
		return api.Fail(400, "Choose one version.")
	}
	if input.partsContract != float64(vod.PartsContract) {
		return api.Fail(409, joinedVersionRequired)
	}
	if input.mode != "auto" {
		return api.Fail(409, messagePartsMode)
	}
	if !vod.Truthy(input.expected.episode) {
		return api.Fail(404, messageWrongItem)
	}
	return nil
}

func (v vodRoutes) startParts(r *api.Request, input versionStartInput) (*jsjson.Object, error) {
	m := v.manager
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return nil, api.Fail(499, messageServerStopping)
	}
	var parts *vodPartsSource
	err := v.live(r, func(scope *api.Scope) error {
		if err := versionMediaItem(scope, input.expected.title, input.expected.episode); err != nil {
			return err
		}
		if err := admitPartsInput(input); err != nil {
			return err
		}
		var err error
		parts, err = v.resolveParts(scope, input)
		if err != nil {
			return err
		}
		return choosePartCaptions(input.startInput, parts)
	})
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	v.metricsCache.Store(v.cache)
	resources, targets := parts.ownerResources()
	m.sequence++
	reservation := m.sequence
	m.pending[reservation] = targets
	m.starts.Add(1)
	defer m.starts.Done()
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		delete(m.pending, reservation)
		m.mu.Unlock()
	}()
	ctx, cancel := r.Kernel().WithCancellation(r.Context(), v.life)
	defer cancel()
	owner, err := v.ownership.openClaim(resources, func() (*api.Claim, error) {
		return r.AcquireClaim(ctx, "playback", resources, func(scope *api.Scope) error { return v.checkPartSessionRows(scope, parts) })
	})
	if err != nil {
		return nil, err
	}
	published := false
	defer func() {
		if !published {
			v.ownership.end(owner, false)
		}
	}()
	if err := v.checkParts(r, parts, owner.claim); err != nil {
		return nil, err
	}
	for index := range parts.members {
		if err := v.probePart(r, &parts.members[index]); err != nil {
			return nil, err
		}
		parts.plan.Parts[index].Clock.LastFrame = parts.members[index].lastFrame
		if err := v.checkParts(r, parts, owner.claim); err != nil {
			return nil, err
		}
	}
	session, err := v.openPartsSession(r, input.startInput, parts, owner)
	if err != nil {
		return nil, err
	}
	result, err := v.publish(r, session, playbackSource{}, reservation)
	published = err == nil
	return result, err
}

func (v vodRoutes) partsAudio(r *api.Request, input startInput, parts *vodPartsSource) ([]vod.Track, *int, error) {
	audio := make([]vod.Track, 0, len(parts.mapping.Audio))
	for index, track := range parts.mapping.Audio {
		audio = append(audio, vod.Track{ID: "parts-audio-" + strconv.Itoa(index), Index: float64(index), HasIndex: true,
			Role: "main", Language: track.Language, Label: track.Label, Codec: "aac", HasCodec: true, Supported: true})
	}
	var wanted any
	err := v.live(r, func(scope *api.Scope) error {
		row, err := firstRow(scope, "SELECT preferences FROM profiles WHERE id=?", scope.Profile.ID)
		if err != nil {
			return err
		}
		raw, _ := row["preferences"].Text()
		preferences, err := jsjson.Parse(raw)
		if err != nil || preferences == nil {
			return api.Fail(500, api.MessageInternal)
		}
		wanted = vod.Optional(preferences, "audioLanguage")
		if !vod.JSEqual(wanted, "original") {
			return nil
		}
		title, err := firstRow(scope, "SELECT details FROM title_metadata WHERE title_id=?", parts.title)
		if err != nil {
			return err
		}
		wanted = ""
		if title == nil {
			return nil
		}
		raw, _ = title["details"].Text()
		details, err := jsjson.Parse(raw)
		if err != nil || details == nil {
			return api.Fail(500, api.MessageInternal)
		}
		wanted = vod.Optional(details, "originalLanguage")
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if input.audioTrack != nil {
		if *input.audioTrack >= len(audio) {
			return nil, nil, api.Fail(400, "Choose an audio track in this episode.")
		}
		return audio, input.audioTrack, nil
	}
	if len(audio) == 0 {
		return audio, nil, nil
	}
	for index, track := range audio {
		if vod.JSEqual(wanted, track.Language) {
			return audio, &index, nil
		}
	}
	first := 0
	return audio, &first, nil
}

func (v vodRoutes) openPartsSession(r *api.Request, input startInput, parts *vodPartsSource, owner *vodOwner) (*vodSession, error) {
	audio, chosen, err := v.partsAudio(r, input, parts)
	if err != nil {
		return nil, err
	}
	if err := v.checkPartCaptions(r, parts, owner); err != nil {
		return nil, err
	}
	dimensions := parts.timeline.Output.Size
	levels := vod.PlaybackLevels(dimensions.Width, dimensions.Height, input.cap)
	if len(levels) == 0 {
		return nil, api.Fail(400, messageCapExcludes)
	}
	encoder, err := v.encoderFor(false, parts.burnIn != nil, false, true)
	if err != nil {
		return nil, err
	}
	sessionID := newSessionID()
	query := "?profile=" + mustEncode(r.Profile.ID)
	dto := &sessionDTO{id: sessionID, frameRate: parts.timeline.MaxFPS, fileID: input.fileID, mode: "adaptive",
		url: "/api/playback/" + sessionID + "/master.m3u8" + query, duration: parts.plan.Duration(), size: dimensions,
		audio: audio, levels: levels, sourceCodec: "parts", hasSourceCodec: true, expiresAt: float64(r.Now()) + untrackedTTL, ownership: "offered"}
	if chosen != nil {
		dto.selectedAudio = float64(*chosen)
	}
	if parts.burnIn != nil {
		dto.burnInTrack, dto.burnInMode = float64(*parts.burnIn), string(parts.selection)
	}
	for index, caption := range parts.mapping.Captions {
		codec := "webvtt"
		var url, burnIn any
		if caption.Kind == "text" {
			url = "/api/playback/" + sessionID + "/subtitle/" + strconv.Itoa(index) + ".vtt" + query
		} else {
			codec = "bitmap"
			burnIn = (&vod.Capability{Available: true}).Value()
		}
		track := vod.Track{ID: "embedded-" + strconv.Itoa(index), Index: float64(index), HasIndex: true, Language: caption.Language,
			Label: caption.Label, Role: "main", Codec: codec, HasCodec: true, Supported: caption.Kind == "text"}.Value()
		track.Set("url", url)
		track.Set("burnIn", burnIn)
		dto.subtitles = append(dto.subtitles, track)
	}
	fingerprints := make([]string, 0, len(parts.members))
	for _, member := range parts.members {
		fingerprints = append(fingerprints, member.fingerprint)
	}
	binding := []any{vod.CapabilityContract, "episode-parts", vod.PartsContract, r.Profile.ID, parts.id, parts.digest, fingerprints,
		dto.selectedAudio, dto.burnInTrack, dto.burnInMode, encoder.value(), vod.PartsRenderVersion, dto.frameRate}
	dto.capabilities = v.adaptiveCapabilities(binding, chosen != nil, dto.frameRate, levels, encoder.codecPrefix())
	dto.reviewed = partsDTO(parts)
	return &vodSession{id: sessionID, device: r.Device, profile: r.Profile.ID, fileID: input.fileID,
		audio: chosen, mode: "adaptive", target: parts.target(0), encoder: encoder, offered: append([]vod.PlaybackLevel{}, levels...),
		owner: owner, src: parts.members[0].ref, dto: dto, parts: parts}, nil
}

func partsDTO(parts *vodPartsSource) *jsjson.Object {
	details := jsjson.NewObject()
	details.Set("sourceKind", "parts")
	details.Set("partsId", parts.id)
	details.Set("versionKey", "parts:"+parts.id)
	details.Set("timeline", "episode-parts")
	details.Set("allowedModes", []string{"auto"})
	facts := jsjson.NewObject()
	facts.Set("contract", float64(vod.PartsContract))
	facts.Set("count", float64(len(parts.members)))
	facts.Set("digest", parts.digest[:32])
	members := make([]*jsjson.Object, 0, len(parts.members))
	for index, timeline := range parts.plan.Parts {
		row := jsjson.NewObject()
		row.Set("ordinal", float64(index+1))
		row.Set("start", timeline.Start)
		row.Set("duration", timeline.Duration)
		members = append(members, row)
	}
	facts.Set("members", members)
	details.Set("parts", facts)
	return details
}
