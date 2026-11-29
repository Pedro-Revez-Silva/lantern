package routes

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"errors"
	"io"
	"math"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
	"lantern/internal/vod"
)

var (
	jellyfinLiveTV       = regexp.MustCompile(`^(?:livetv|channels|livestreams)(?:/|$)|^videos/[^/]+/live\.m3u8$`)
	jellyfinPlaybackInfo = regexp.MustCompile(`^items/([^/]+)/playbackinfo$`)
	jellyfinDirect       = regexp.MustCompile(`^videos/([^/]+)/stream(?:\.[a-z0-9]+)?$`)
	jellyfinHLS          = regexp.MustCompile(`^videos/([^/]+)/lantern/([a-f0-9]{32})/(master\.m3u8|level/[0-9]+\.m3u8|segment/[0-9]+/[0-9]+\.ts)$`)
	jellyfinSubtitle     = regexp.MustCompile(`^videos/([^/]+)/([^/]+)/subtitles/([0-9]+)(?:/[0-9]+)?/stream\.([a-z0-9]+)$`)
	jellyfinReport       = regexp.MustCompile(`^sessions/playing(?:/(progress|stopped|ping))?$`)
)

const jellyfinPlayGone = "This playback session is no longer available."

type jellyfinPlay struct {
	item, source, version string
	subtitles             map[int]jellyfinCaption
	progress              versionProgressInput
	started               bool
	lastPosition          float64
}

type jellyfinCaption struct {
	resource, sidecar string
}

func (c *jellyfinCall) playbackRoute() bool {
	switch c.method {
	case http.MethodGet:
		return jellyfinPlaybackInfo.MatchString(c.path) || jellyfinDirect.MatchString(c.path) ||
			jellyfinHLS.MatchString(c.path) || jellyfinSubtitle.MatchString(c.path)
	case http.MethodPost:
		return jellyfinPlaybackInfo.MatchString(c.path) || jellyfinReport.MatchString(c.path)
	case http.MethodDelete:
		return c.path == "videos/activeencodings"
	}
	return false
}

func (h jellyfinRoutes) playback(c *jellyfinCall) (jellyfinResponse, error) {
	if match := jellyfinPlaybackInfo.FindStringSubmatch(c.path); match != nil {
		return h.openJellyfinPlay(c, match[1])
	}
	if c.method == http.MethodGet {
		return h.jellyfinPlayResource(c)
	}
	return h.jellyfinPlaybackReport(c)
}

func jellyfinObjectValue(value any, key string) any {
	if object, ok := value.(*jsjson.Object); ok && object != nil {
		v, _ := object.Get(key)
		return v
	}
	return nil
}

func jellyfinString(value any) string {
	text, _ := value.(string)
	return text
}

type jellyfinPlaybackInput struct {
	source               any
	audio, subtitle, cap *float64
	direct, hls          bool
	profile              *jsjson.Object
}

func (c *jellyfinCall) playbackInput(body *jsjson.Object, identity jellyfinIdentity) (jellyfinPlaybackInput, error) {
	field := func(key string) any {
		if value := jellyfinField(body, strings.ToLower(key)); value != nil {
			return value
		}
		return c.query.text(key)
	}
	profile, err := jellyfinDeviceProfile(jellyfinField(body, "deviceprofile"))
	if err != nil {
		return jellyfinPlaybackInput{}, err
	}
	if profile == nil {
		capabilities, _ := jsjson.Parse(identity.device.capabilities)
		profile, _ = jellyfinDeviceProfile(jellyfinObjectValue(capabilities, "DeviceProfile"))
	}
	flag := func(key string) bool {
		value := field(key)
		return value != false && value != "false"
	}
	input := jellyfinPlaybackInput{source: field("MediaSourceId"), profile: profile, direct: flag("EnableDirectPlay"), hls: flag("EnableTranscoding")}
	var bitrate *float64
	for _, entry := range []struct {
		name   string
		target **float64
	}{
		{"AudioStreamIndex", &input.audio}, {"SubtitleStreamIndex", &input.subtitle},
		{"MaxStreamingBitrate", &bitrate}, {"StartTimeTicks", new(*float64)},
	} {
		value := field(entry.name)
		if value == "" {
			continue
		}
		if _, ok := value.([]any); ok {
			value = api.JSString(value)
		}
		number := api.Number(value)
		if math.IsNaN(number) || math.IsInf(number, 0) {
			return input, api.Fail(400, entry.name+" must be a number.")
		}
		*entry.target = &number
	}
	if bitrate != nil && *bitrate > 0 && *bitrate < 10000000 {
		cap := 1080.0
		switch {
		case *bitrate < 1500000:
			cap = 480
		case *bitrate < 4000000:
			cap = 720
		}
		input.cap = &cap
	}
	return input, nil
}

type jellyfinPlaySource struct {
	id, version, container string
	entry                  *jsjson.Object
}

type jellyfinPlayItem struct {
	ref     jellyfinRef
	item    versionItem
	id      string
	sources []jellyfinPlaySource
}

func (c *jellyfinCall) playbackItem(s *api.Scope, requested string) (jellyfinPlayItem, error) {
	ref, err := c.aliases.resolve(s, requested, "movie", "episode")
	if err != nil {
		return jellyfinPlayItem{}, err
	}
	alternate := ref.kind == ""
	if alternate {
		ref, err = c.aliases.resolve(s, requested, "media-source", "media-version")
		if err != nil {
			return jellyfinPlayItem{}, err
		}
		table, id := "", ref.native
		switch ref.kind {
		case "media-source":
			table = "files"
		case "media-version":
			kind, key, _ := strings.Cut(ref.native, ":")
			id = key
			switch kind {
			case "segment":
				table = "episode_file_segments"
			case "parts":
				table = "episode_part_sets"
			}
		}
		if table == "" {
			return jellyfinPlayItem{}, api.Fail(404, "Item not found.")
		}
		var title string
		var episode sql.NullString
		err = s.QueryRow("SELECT title_id,episode_id FROM "+table+" WHERE id=?", id).Scan(&title, &episode)
		if errors.Is(err, sql.ErrNoRows) {
			return jellyfinPlayItem{}, api.Fail(404, "Item not found.")
		}
		if err != nil {
			return jellyfinPlayItem{}, err
		}
		ref = jellyfinRef{"movie", title}
		if episode.Valid && episode.String != "" {
			ref = jellyfinRef{"episode", episode.String}
		}
	}
	item := versionItem{title: ref.native, item: ref.native}
	if ref.kind == "episode" {
		item.title, err = jellyfinEpisodeTitle(s, ref.native)
		if err != nil {
			return jellyfinPlayItem{}, err
		}
		item.episode = ref.native
	}
	if err := versionMediaItem(s, item.title, item.episode); err != nil {
		var problem *api.Error
		if alternate && errors.As(err, &problem) {
			return jellyfinPlayItem{}, api.Fail(404, "Item not found.")
		}
		return jellyfinPlayItem{}, err
	}
	if err := jellyfinVersionsReady(s); err != nil {
		return jellyfinPlayItem{}, err
	}
	list, err := c.vod.versionList(s, item)
	if err != nil {
		return jellyfinPlayItem{}, err
	}
	itemID, err := c.aliases.id(s, ref.kind, ref.native)
	if err != nil {
		return jellyfinPlayItem{}, err
	}
	result := jellyfinPlayItem{ref: ref, item: item, id: itemID}
	versions, _ := jellyfinObjectValue(list, "versions").([]*jsjson.Object)
	for _, entry := range versions {
		file := jellyfinString(jellyfinObjectValue(entry, "fileId"))
		kind, key := "media-source", file
		var container string
		if jellyfinObjectValue(entry, "sourceKind") != "file" {
			kind, key = "media-version", jellyfinString(jellyfinObjectValue(entry, "versionKey"))
		} else {
			var mime sql.NullString
			if err := s.QueryRow("SELECT mime FROM files WHERE id=?", file).Scan(&mime); err != nil {
				return jellyfinPlayItem{}, err
			}
			container = jellyfinContainers[mime.String]
			if container == "" {
				container = "mkv"
			}
		}
		alias, err := c.aliases.id(s, kind, key)
		if err != nil {
			return jellyfinPlayItem{}, err
		}
		source := jellyfinPlaySource{id: alias, version: alias, container: container, entry: entry}
		if jellyfinObjectValue(entry, "selected") == true {
			source.id = itemID
			result.sources = append([]jellyfinPlaySource{source}, result.sources...)
		} else {
			result.sources = append(result.sources, source)
		}
	}
	if guid := jellyfinID(requested); guid != itemID {
		index := slices.IndexFunc(result.sources, func(source jellyfinPlaySource) bool { return source.version == guid })
		if index < 0 {
			return jellyfinPlayItem{}, api.Fail(404, "Item not found.")
		}
		chosen := result.sources[index]
		chosen.id = guid
		result.sources = append([]jellyfinPlaySource{chosen}, slices.Delete(result.sources, index, index+1)...)
		result.id = guid
	}
	return result, nil
}

func (item jellyfinPlayItem) choose(requested any) (jellyfinPlaySource, error) {
	if len(item.sources) == 0 {
		return jellyfinPlaySource{}, api.Fail(409, "This item has no playable version.")
	}
	if requested == nil || requested == "" {
		return item.sources[0], nil
	}
	guid := jellyfinID(jellyfinString(requested))
	for _, source := range item.sources {
		if guid == source.id || guid == source.version {
			return source, nil
		}
	}
	return jellyfinPlaySource{}, api.Fail(400, "This media source does not belong to the item.")
}

func (c *jellyfinCall) vodRequest(identity jellyfinIdentity, method string, params map[string]string) *api.Request {
	req := c.request.HTTP.Clone(c.request.Context())
	req.Method = method
	return c.request.BindScope(req, identity.scope, params, func(s *api.Scope) error {
		if s.Profile.ID != identity.scope.Profile.ID || s.Profile.AccountID != identity.scope.Profile.AccountID {
			return api.Fail(401, jellyfinInvalidSession)
		}
		var found int
		err := s.QueryRow(`SELECT 1 FROM jellyfin_compat_devices
   WHERE device_token=? AND key_id=? AND profile_id=? AND account_id=? AND kind=?`,
			s.Device, identity.device.key, s.Profile.ID, s.Profile.AccountID, identity.device.kind).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return api.Fail(401, jellyfinInvalidSession)
		}
		return err
	})
}

func (h jellyfinRoutes) openJellyfinPlay(c *jellyfinCall, id string) (jellyfinResponse, error) {
	c.aliases = newJellyfinAliases(c.config)
	var identity jellyfinIdentity
	err := c.request.ReadOpen(func(s *api.Session) (err error) {
		identity, err = c.current(s, jellyfinIdentity{})
		if err != nil {
			return err
		}
		ref, err := c.aliases.resolve(identity.scope, id, "movie", "episode")
		if err != nil || ref.kind != "" {
			return err
		}
		ref, err = c.aliases.resolve(identity.scope, id, "media-source", "media-version")
		if err == nil && ref.kind == "" {
			return api.Fail(404, "Item not found.")
		}
		return err
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	body := jsjson.NewObject()
	var raw []byte
	if c.method == http.MethodPost {
		body, raw, err = jellyfinReadBody(c.request)
		if err != nil {
			return jellyfinResponse{}, err
		}
	}
	err = c.request.ReadOpen(func(s *api.Session) (err error) {
		identity, err = c.current(s, identity)
		if err != nil {
			return err
		}
		value := jellyfinField(body, "userid")
		if value != nil {
			id, ok := value.(string)
			if !ok {
				return api.Fail(500, api.MessageInternal)
			}
			return c.requireSelf(identity.scope, id)
		}
		return nil
	})
	if err != nil {
		return jellyfinResponse{}, err
	}
	if err := c.request.RateLimit("jellyfin-playback:"+identity.scope.Device, 30); err != nil {
		return jellyfinResponse{}, err
	}
	input, err := c.playbackInput(body, identity)
	if err != nil {
		return jellyfinResponse{}, err
	}
	var item jellyfinPlayItem
	err = c.request.ReadOpen(func(s *api.Session) (err error) {
		identity, err = c.current(s, identity)
		if err != nil {
			return err
		}
		item, err = c.playbackItem(identity.scope, id)
		return err
	})
	if errors.Is(err, api.ErrUnproven) {
		if raw != nil {
			c.request.HTTP.Body = io.NopCloser(bytes.NewReader(raw))
		}
		c.request.MarkRateLimitCounted()
	}
	if err != nil {
		return jellyfinResponse{}, err
	}
	source, err := item.choose(input.source)
	if err != nil {
		return jellyfinResponse{}, err
	}
	if err := c.aliases.flush(c.request, identity, identity.needsKeyRenewal(c.request.Now()), identity.needsActivityRefresh(c.request.Now())); err != nil {
		return jellyfinResponse{}, err
	}
	return h.startJellyfinPlay(c, identity, item, source, input)
}

func (h jellyfinRoutes) startJellyfinPlay(c *jellyfinCall, identity jellyfinIdentity, item jellyfinPlayItem, source jellyfinPlaySource, input jellyfinPlaybackInput) (jellyfinResponse, error) {
	v := h.vod
	file := jellyfinString(jellyfinObjectValue(source.entry, "fileId"))
	segment := jellyfinString(jellyfinObjectValue(source.entry, "segmentId"))
	parts := jellyfinString(jellyfinObjectValue(source.entry, "partsId"))
	auto := source.container == ""
	hls := input.hls && jellyfinHLSAllowed(input.profile)
	incompatible := jellyfinJSON(jellyfinRow{"MediaSources": []any{}, "PlaySessionId": nil, "ErrorCode": "NoCompatibleStream"})
	if auto && !hls {
		return incompatible, nil
	}
	mode := "direct"
	if auto {
		mode = "auto"
	}
	r := c.vodRequest(identity, c.request.HTTP.Method, nil)
	open := func(mode string, audio, caption *int) (*jsjson.Object, error) {
		start := startInput{fileID: file, mode: mode, audioTrack: audio, burnIn: caption,
			expected: &playbackExpectation{title: item.item.title, episode: item.item.episode, segment: segment}}
		if mode == "auto" {
			start.cap = input.cap
		}
		if parts != "" {
			start.partsContract = float64(vod.PartsContract)
			return v.startParts(r, versionStartInput{startInput: start, partsID: parts})
		}
		return v.startPlayback(r, start)
	}
	var opened string
	defer func() {
		if opened != "" {
			v.retireJellyfinSession(opened, identity.scope.Device)
		}
	}()
	dto, err := open(mode, nil, nil)
	if err != nil {
		return jellyfinResponse{}, jellyfinAfterAdmission(err)
	}
	opened = jellyfinString(jellyfinObjectValue(dto, "id"))
	layout := jellyfinTrackLayout(dto)
	audio, burn, err := layout.selection(input)
	if err != nil {
		return jellyfinResponse{}, err
	}
	selected := jellyfinObjectValue(dto, "selectedAudio")
	selectedNumber, hasSelected := selected.(float64)
	differentAudio := audio != nil && (!hasSelected || float64(*audio) != selectedNumber)
	if !auto && !differentAudio && burn == nil && input.direct {
		video := jellyfinString(jellyfinObjectValue(dto, "sourceCodec"))
		var codec string
		if hasSelected {
			codec = jellyfinString(jellyfinObjectValue(layout.audioTrack(int(selectedNumber)), "codec"))
		}
		input.direct = jellyfinDirectAllowed(input.profile, source.container, video, codec)
	}
	if !auto && (!input.direct || differentAudio || burn != nil) || auto && (differentAudio || burn != nil) {
		v.retireJellyfinSession(opened, identity.scope.Device)
		opened = ""
		if !hls {
			return incompatible, nil
		}
		if !auto && audio == nil && hasSelected {
			index := int(selectedNumber)
			audio = &index
		}
		dto, err = open("auto", audio, burn)
		if err != nil {
			return jellyfinResponse{}, jellyfinAfterAdmission(err)
		}
		opened = jellyfinString(jellyfinObjectValue(dto, "id"))
	}
	play := &jellyfinPlay{item: item.id, source: source.id, version: source.version, subtitles: map[int]jellyfinCaption{},
		progress: versionProgressInput{item: item.item.item, file: file, session: "jellyfin:" + opened, segment: segment, parts: parts,
			grant: jellyfinString(jellyfinObjectValue(dto, "progressGrant")), duration: api.Number(jellyfinObjectValue(dto, "duration"))}}
	response := jellyfinPlaybackDTO(play, source, dto)
	r = c.vodRequest(identity, c.request.HTTP.Method, map[string]string{"session": opened})
	var publishedSequence uint64
	err = v.withSession(r, func(s *vodSession, _ *[]func()) error {
		publishedSequence = s.sequence
		s.compat = play
		return nil
	})
	if err != nil {
		return jellyfinResponse{}, jellyfinAfterAdmission(err)
	}
	id := opened
	opened = ""
	for _, earlier := range v.jellyfinCandidates(identity, item.id, nil) {
		if earlier.id != id && earlier.mode == "direct" && earlier.sequence < publishedSequence {
			v.retireJellyfinSession(earlier.id, identity.scope.Device)
		}
	}
	return response, nil
}

func jellyfinAfterAdmission(err error) error {
	if errors.Is(err, api.ErrUnproven) {
		return api.Busy()
	}
	return err
}

func (v vodRoutes) retireJellyfinSession(id, device string) {
	v.manager.mu.Lock()
	s := v.manager.sessions[sha256.Sum256([]byte(id))]
	v.manager.mu.Unlock()
	if s == nil || s.device != device {
		return
	}
	s.mu.Lock()
	release := v.retire(s, true)
	s.mu.Unlock()
	run([]func(){release})
}

func jellyfinTrackEntries(value any) []*jsjson.Object {
	switch list := value.(type) {
	case []*jsjson.Object:
		return list
	case []any:
		result := make([]*jsjson.Object, 0, len(list))
		for _, entry := range list {
			if track, ok := entry.(*jsjson.Object); ok {
				result = append(result, track)
			}
		}
		return result
	}
	return nil
}

type jellyfinTrack struct {
	index, native int
	data          *jsjson.Object
}

type jellyfinLayout struct {
	video            int
	audio, subtitles []jellyfinTrack
}

func jellyfinTrackLayout(dto *jsjson.Object) jellyfinLayout {
	seen := map[int]bool{}
	overlap := false
	trackList := func(key string) []jellyfinTrack {
		var tracks []jellyfinTrack
		for _, data := range jellyfinTrackEntries(jellyfinObjectValue(dto, key)) {
			index := int(api.Number(jellyfinObjectValue(data, "index")))
			overlap = overlap || seen[index]
			seen[index] = true
			tracks = append(tracks, jellyfinTrack{index: index, native: index, data: data})
		}
		return tracks
	}
	layout := jellyfinLayout{audio: trackList("audio"), subtitles: trackList("subtitles")}
	if overlap {
		for i := range layout.audio {
			layout.audio[i].index = i + 1
		}
		for i := range layout.subtitles {
			layout.subtitles[i].index = i + 1 + len(layout.audio)
		}
	} else {
		for seen[layout.video] {
			layout.video++
		}
	}
	return layout
}

func (layout jellyfinLayout) audioTrack(native int) *jsjson.Object {
	for _, track := range layout.audio {
		if track.native == native {
			return track.data
		}
	}
	return nil
}

func (layout jellyfinLayout) selection(input jellyfinPlaybackInput) (audio, burn *int, err error) {
	if input.audio != nil {
		for _, track := range layout.audio {
			if float64(track.index) == *input.audio {
				index := track.native
				audio = &index
				break
			}
		}
		if audio == nil {
			return nil, nil, api.Fail(400, "Choose an audio stream in this media source.")
		}
	}
	if input.subtitle != nil && *input.subtitle >= 0 {
		for _, track := range layout.subtitles {
			if float64(track.index) != *input.subtitle || jellyfinObjectValue(track.data, "supported") == true {
				continue
			}
			if !jellyfinBurnable(track.data) {
				return nil, nil, api.Fail(400, "This subtitle stream cannot be shown by this server.")
			}
			index := track.native
			burn = &index
		}
	}
	return audio, burn, nil
}

func jellyfinBurnable(track *jsjson.Object) bool {
	return jellyfinObjectValue(jellyfinObjectValue(track, "burnIn"), "available") == true
}

func jellyfinCodecs(codec string) []string {
	switch codec {
	case "h264":
		return []string{"h264", "avc"}
	case "hevc":
		return []string{"hevc", "h265"}
	default:
		return []string{codec}
	}
}

func jellyfinMatches(profile *jsjson.Object, key string, choices ...string) bool {
	raw := jellyfinString(jellyfinObjectValue(profile, key))
	hasEntry := false
	for _, part := range strings.Split(jsunicode.ToLower(raw), ",") {
		entry := jsstring.Trim(part)
		if entry == "" {
			continue
		}
		hasEntry = true
		if slices.Contains(choices, entry) {
			return true
		}
	}
	return !hasEntry
}

func jellyfinDirectAllowed(profile *jsjson.Object, container, video, audio string) bool {
	entries := jellyfinObjectValue(profile, "DirectPlayProfiles")
	if entries == nil {
		return true
	}
	containers := []string{container}
	switch container {
	case "mp4":
		containers = append(containers, "m4v")
	case "mkv":
		containers = append(containers, "matroska")
	case "ts":
		containers = append(containers, "mpegts")
	}
	for _, candidate := range jellyfinTrackEntries(entries) {
		kind := jsunicode.ToLower(jellyfinString(jellyfinObjectValue(candidate, "Type")))
		if (kind == "" || kind == "video") && jellyfinMatches(candidate, "Container", containers...) &&
			jellyfinMatches(candidate, "VideoCodec", jellyfinCodecs(video)...) &&
			(audio == "" || jellyfinMatches(candidate, "AudioCodec", jellyfinCodecs(audio)...)) {
			return true
		}
	}
	return false
}

func jellyfinHLSAllowed(profile *jsjson.Object) bool {
	entries := jellyfinObjectValue(profile, "TranscodingProfiles")
	if entries == nil {
		return true
	}
	for _, candidate := range jellyfinTrackEntries(entries) {
		kind := jsunicode.ToLower(jellyfinString(jellyfinObjectValue(candidate, "Type")))
		protocol := jsunicode.ToLower(jellyfinString(jellyfinObjectValue(candidate, "Protocol")))
		if (kind == "" || kind == "video") && protocol == "hls" && jellyfinMatches(candidate, "Container", "ts") &&
			jellyfinMatches(candidate, "VideoCodec", "h264") && jellyfinMatches(candidate, "AudioCodec", "aac") {
			return true
		}
	}
	return false
}

func jellyfinStreamFields(kind string, index int) jellyfinRow {
	return jellyfinRow{"Type": kind, "Index": index, "IsInterlaced": false, "IsDefault": false, "IsForced": false,
		"IsHearingImpaired": false, "IsExternal": false, "IsTextSubtitleStream": false, "SupportsExternalStream": false}
}

func jellyfinStreamTrack(kind string, index int, data *jsjson.Object) jellyfinRow {
	stream := jellyfinStreamFields(kind, index)
	if codec, ok := data.Get("codec"); ok {
		stream["Codec"] = codec
	}
	if language := jellyfinString(jellyfinObjectValue(data, "language")); language != "" {
		stream["Language"] = language
	}
	stream["Title"] = jellyfinObjectValue(data, "label")
	stream["DisplayTitle"] = stream["Title"]
	return stream
}

func jellyfinPlaybackDTO(play *jellyfinPlay, source jellyfinPlaySource, dto *jsjson.Object) jellyfinResponse {
	id := jellyfinString(jellyfinObjectValue(dto, "id"))
	adaptive := jellyfinObjectValue(dto, "mode") == "adaptive"
	layout := jellyfinTrackLayout(dto)
	video := jellyfinStreamFields("Video", layout.video)
	width, height := jellyfinObjectValue(dto, "width"), jellyfinObjectValue(dto, "height")
	codec := jellyfinObjectValue(dto, "sourceCodec")
	video["Width"], video["Height"], video["Codec"] = width, height, codec
	video["AverageFrameRate"], video["RealFrameRate"] = jellyfinObjectValue(dto, "frameRate"), jellyfinObjectValue(dto, "frameRate")
	video["IsAVC"], video["IsDefault"] = codec == "h264", true
	video["VideoRange"], video["VideoRangeType"] = "SDR", "SDR"
	if jellyfinObjectValue(dto, "hdr") == true {
		video["VideoRange"], video["VideoRangeType"] = "HDR", "HDR10"
	}
	video["DisplayTitle"] = api.JSString(height) + "p " + strings.ToUpper(jellyfinString(codec))
	streams := []any{video}
	next := layout.video + 1
	selected := jellyfinObjectValue(dto, "selectedAudio")
	var defaultAudio any
	for _, track := range layout.audio {
		stream := jellyfinStreamTrack("Audio", track.index, track.data)
		stream["IsDefault"] = selected == float64(track.native)
		if stream["IsDefault"] == true {
			defaultAudio = track.index
		}
		next = max(next, track.index+1)
		streams = append(streams, stream)
	}
	delivery := func(index int) string {
		return "/Videos/" + play.item + "/" + source.id + "/Subtitles/" + strconv.Itoa(index) + "/0/Stream.vtt?PlaySessionId=" + id
	}
	for _, track := range layout.subtitles {
		stream := jellyfinStreamTrack("Subtitle", track.index, track.data)
		supported := jellyfinObjectValue(track.data, "supported") == true
		stream["IsTextSubtitleStream"], stream["SupportsExternalStream"] = supported, supported
		stream["DeliveryMethod"] = "Drop"
		if supported {
			stream["DeliveryMethod"], stream["DeliveryUrl"] = "External", delivery(track.index)
		} else if jellyfinBurnable(track.data) {
			stream["DeliveryMethod"] = "Encode"
		}
		play.subtitles[track.index] = jellyfinCaption{resource: "subtitle/" + strconv.Itoa(track.native) + ".vtt"}
		next = max(next, track.index+1)
		streams = append(streams, stream)
	}
	addSidecar := func(data *jsjson.Object, caption jellyfinCaption) {
		stream := jellyfinStreamTrack("Subtitle", next, data)
		stream["Codec"], stream["IsExternal"], stream["IsTextSubtitleStream"], stream["SupportsExternalStream"] = "webvtt", true, true, true
		stream["DeliveryMethod"], stream["DeliveryUrl"] = "External", delivery(next)
		play.subtitles[next] = caption
		streams = append(streams, stream)
		next++
	}
	for _, data := range jellyfinTrackEntries(jellyfinObjectValue(source.entry, "subtitles")) {
		addSidecar(data, jellyfinCaption{sidecar: jellyfinString(jellyfinObjectValue(data, "id"))})
	}
	for _, data := range jellyfinTrackEntries(jellyfinObjectValue(dto, "sidecars")) {
		path, _, _ := strings.Cut(jellyfinString(jellyfinObjectValue(data, "url")), "?")
		resource := strings.TrimPrefix(path, "/api/playback/"+id+"/")
		addSidecar(data, jellyfinCaption{resource: resource})
	}
	data := jellyfinRow{
		"Protocol": "File", "Id": source.id, "Type": "Default", "Container": source.container, "Name": jellyfinObjectValue(source.entry, "displayName"),
		"IsRemote": false, "ETag": id, "RunTimeTicks": math.Floor(play.progress.duration*jellyfinTicks + 0.5),
		"ReadAtNativeFramerate": false, "IgnoreDts": false, "IgnoreIndex": false, "GenPtsInput": false,
		"SupportsTranscoding": adaptive, "SupportsDirectStream": false, "SupportsDirectPlay": !adaptive, "IsInfiniteStream": false,
		"UseMostCompatibleTranscodingProfile": false, "RequiresOpening": false, "RequiresClosing": false, "RequiresLooping": false,
		"SupportsProbing": true, "VideoType": "VideoFile", "MediaStreams": streams, "MediaAttachments": []any{}, "Formats": []any{},
		"RequiredHttpHeaders": jellyfinRow{}, "DefaultSubtitleStreamIndex": -1, "HasSegments": false,
	}
	if defaultAudio != nil {
		data["DefaultAudioStreamIndex"] = defaultAudio
	}
	if adaptive {
		data["Container"], data["TranscodingContainer"], data["TranscodingSubProtocol"] = "ts", "ts", "hls"
		data["TranscodingUrl"] = "/Videos/" + play.item + "/lantern/" + id + "/master.m3u8?PlaySessionId=" + id
	} else {
		data["TranscodingSubProtocol"] = "http"
		data["DirectStreamUrl"] = "/Videos/" + play.item + "/stream?Static=true&MediaSourceId=" + source.id + "&PlaySessionId=" + id
		if size := jellyfinObjectValue(source.entry, "sizeBytes"); size != nil {
			data["Size"] = size
		}
	}
	return jellyfinJSON(jellyfinRow{"MediaSources": []any{data}, "PlaySessionId": id})
}
