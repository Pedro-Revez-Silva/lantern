package routes

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"regexp"
	"sync"
	"syscall"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
	"lantern/internal/vod"
)

const (
	untrackedTTL             = 18e5
	trackedLease             = 60000
	heartbeatSeconds         = 15
	ownershipProtocol        = 1
	deviceSessionLimit       = 4
	serverSessionLimit       = 256
	messageReopenProfile     = "The active profile changed. Reopen playback."
	messageSourceReopen      = "The source changed. Reopen playback."
	messageWrongItem         = "This version is not available for this title or episode."
	messageThisFileGone      = "This media file is unavailable."
	messageNoVideo           = "This source has no video stream."
	messageNoDuration        = "This source has no usable VOD duration."
	messageChooseAudio       = "Choose an audio track in this file."
	messageRemuxCodec        = "Lossless remux is available for H.264 video. Auto can convert this codec."
	messageDirectAudio       = "Choose Auto or Remux for server-selected audio tracks."
	messageCapExcludes       = "Choose a cap that includes a usable source quality."
	messageSessionLimit      = "The playback session limit is reached. Try again shortly."
	messageServerStopping    = "The server is stopping."
	messageNotOwned          = "This playback has not confirmed its ownership. Reopen playback."
	messageAutoOnly          = "Only Auto playback has qualities to check against this device."
	messageAlreadyChecked    = "This playback was already checked against this device. Reopen playback."
	messageCheckMismatch     = "The device check does not match this playback’s qualities. Reopen playback."
	messageNoDecodableLevels = "This device reported it cannot decode any Auto quality for this title. Nothing was opened."
	messageBurnInAuto        = "Burned-in captions need Auto. Choose Auto or turn captions off."
	messageBurnInModeTrack   = "Choose a burned-in caption track before choosing which of its captions to show."
	segmentContract          = 1
)

type playbackTarget struct {
	fileID, path, titleID string
	episodeID             any
}

type playbackSource struct {
	file        media.Row
	path        string
	fingerprint string
	binding     string
	target      playbackTarget
	identity    syscall.Stat_t
	expected    *playbackExpectation
	reviewed    *vodRangeSource
}

type vodSession struct {
	mu          sync.Mutex
	id          string
	device      string
	profile     string
	fileID      string
	path        string
	fingerprint string
	binding     string
	audio       *int
	video       int
	clock       *vod.Clock
	caption     *vodCaptionChoice
	mode        string
	last        int64
	sequence    uint64
	target      playbackTarget
	encoder     encoderChoice
	offered     []vod.PlaybackLevel
	negotiated  bool
	owner       *vodOwner
	src         sourceRef
	parts       *vodPartsSource
	dto         *sessionDTO
	transport   bool
	formatStart float64
}

type encoderChoice struct {
	backend string
	reason  any
	device  string
}

func (e encoderChoice) value() any {
	o := jsjson.NewObject()
	o.Set("backend", e.backend)
	if e.backend == "vaapi" {
		o.Set("device", e.device)
	} else {
		o.Set("reason", e.reason)
	}
	return o
}

type sessionDTO struct {
	id             string
	startTime      float64
	frameRate      float64
	fileID         string
	mode           string
	url            string
	duration       float64
	size           vod.Size
	audio          []vod.Track
	selectedAudio  any
	subtitles      []any
	burnInTrack    any
	burnInMode     any
	levels         []vod.PlaybackLevel
	sourceCodec    any
	hasSourceCodec bool
	hdr            bool
	expiresAt      float64
	ownership      string
	capabilities   *jsjson.Object
	reviewed       *jsjson.Object
}

func (d *sessionDTO) value() *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("id", d.id)
	o.Set("startTime", d.startTime)
	o.Set("frameRate", d.frameRate)
	o.Set("fileId", d.fileID)
	o.Set("mode", d.mode)
	o.Set("url", d.url)
	o.Set("duration", d.duration)
	o.Set("width", d.size.Width)
	o.Set("height", d.size.Height)
	audio := []any{}
	for _, track := range d.audio {
		audio = append(audio, track.Value())
	}
	o.Set("audio", audio)
	o.Set("selectedAudio", d.selectedAudio)
	o.Set("subtitles", append([]any{}, d.subtitles...))
	o.Set("burnInSubtitleTrack", d.burnInTrack)
	o.Set("burnInSubtitleMode", d.burnInMode)
	levels := []any{}
	for _, level := range d.levels {
		levels = append(levels, levelValue(level))
	}
	o.Set("levels", levels)
	if d.hasSourceCodec {
		o.Set("sourceCodec", d.sourceCodec)
	}
	o.Set("hdr", d.hdr)
	o.Set("expiresAt", d.expiresAt)
	ownership := jsjson.NewObject()
	ownership.Set("protocol", float64(ownershipProtocol))
	ownership.Set("state", d.ownership)
	ownership.Set("heartbeatSeconds", float64(heartbeatSeconds))
	o.Set("mediaOwnership", ownership)
	o.Set("capabilities", d.capabilities)
	if d.reviewed != nil {
		for _, key := range d.reviewed.Keys() {
			value, _ := d.reviewed.Get(key)
			o.Set(key, value)
		}
	}
	return o
}

func levelValue(level vod.PlaybackLevel) *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("id", level.ID)
	o.Set("height", level.Height)
	o.Set("width", level.Width)
	o.Set("videoHeight", level.VideoHeight)
	o.Set("bitrate", level.Bitrate)
	return o
}

func factsValue(facts vod.LevelFacts) *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("id", facts.ID)
	o.Set("height", facts.Height)
	o.Set("width", facts.Width)
	o.Set("videoHeight", facts.VideoHeight)
	o.Set("frameRate", facts.FrameRate)
	o.Set("bitrate", facts.Bitrate)
	o.Set("bandwidth", facts.Bandwidth)
	o.Set("videoCodec", facts.VideoCodec)
	return o
}

type vodManager struct {
	mu       sync.Mutex
	publish  sync.Mutex
	starts   sync.WaitGroup
	key      []byte
	sessions map[[sha256.Size]byte]*vodSession
	pending  map[uint64][]playbackTarget
	draining map[*vodOwner][]playbackTarget
	stopping bool
	sequence uint64
}

func newVodManager() *vodManager {
	key := make([]byte, 32)
	_, _ = rand.Read(key)
	return &vodManager{key: key, sessions: map[[sha256.Size]byte]*vodSession{}, pending: map[uint64][]playbackTarget{}, draining: map[*vodOwner][]playbackTarget{}}
}

func fingerprintOf(path string, info syscall.Stat_t, binding ...string) string {
	mtimeMs := float64(info.Mtim.Sec)*1e3 + float64(info.Mtim.Nsec)/1e6
	text := path + "|" + jsjson.FormatNumber(float64(info.Dev)) + "|" + jsjson.FormatNumber(float64(info.Ino)) + "|" + jsjson.FormatNumber(float64(info.Size)) + "|" + jsjson.FormatNumber(mtimeMs)
	for _, value := range binding {
		text += "|" + value
	}
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func (v vodRoutes) source(s *api.Scope, fileID string, expected *playbackExpectation) (playbackSource, error) {
	file, err := presentFile(s, fileID)
	if err != nil {
		return playbackSource{}, err
	}
	if file == nil {
		return playbackSource{}, api.Fail(404, messageThisFileGone)
	}
	if expected != nil {
		if expected.segment != "" {
			return v.rangeSource(s, file, fileID, *expected)
		}
		if !jsEqual(file["title_id"], expected.title) || !vod.JSEqual(file["episode_id"].JS(), expected.episode) {
			return playbackSource{}, api.Fail(404, messageWrongItem)
		}
		if err := versionMediaItem(s, expected.title, expected.episode); err != nil {
			return playbackSource{}, err
		}
	}
	resolver := media.NewPointResolver(v.media, s)
	if claimed, err := resolver.FileClaimed(api.JSString(file["id"].JS())); err != nil || claimed {
		if err == nil {
			err = api.Fail(404, messageWrongItem)
		}
		return playbackSource{}, err
	}
	if _, err := s.TitleRow(api.JSString(file["title_id"].JS())); err != nil {
		return playbackSource{}, err
	}
	allowed, err := v.fileAllowed(s, file)
	if err != nil {
		return playbackSource{}, err
	}
	if !allowed {
		return playbackSource{}, api.Fail(404, messageFileUnavailable)
	}
	stored, _ := file["path"].Text()
	path, err := resolver.MediaPath(stored)
	if err != nil {
		return playbackSource{}, refusal(err)
	}
	info, err := statPath(path)
	if err != nil {
		return playbackSource{}, api.Fail(500, api.MessageInternal)
	}
	if allowed, err := resolver.WholeFileAllowed(fileID, path); err != nil || !allowed {
		if err == nil {
			err = api.Fail(404, messageWrongItem)
		}
		return playbackSource{}, err
	}
	episode := file["episode_id"].JS()
	binding := api.JSString(file["title_id"].JS()) + "|"
	if episode != nil {
		binding += api.JSString(episode)
	}
	return playbackSource{
		file:        file,
		path:        path,
		fingerprint: fingerprintOf(path, info),
		binding:     binding,
		target:      playbackTarget{fileID: api.JSString(file["id"].JS()), path: path, titleID: api.JSString(file["title_id"].JS()), episodeID: episode},
		identity:    info,
		expected:    expected,
	}, nil
}

func (src playbackSource) ref() sourceRef {
	library, _ := src.file["library_id"].Text()
	stored, _ := src.file["path"].Text()
	return sourceRef{fileID: src.target.fileID, libraryID: library, rowPath: stored, path: src.path, identity: src.identity,
		expected: src.expected, reviewed: src.reviewed}
}

type startInput struct {
	fileID        string
	mode          string
	audioTrack    *int
	startTime     *float64
	cap           *float64
	burnIn        *int
	burnInMode    *string
	expected      *playbackExpectation
	partsContract any
}

func finiteBetween(minimum, maximum float64) api.Check {
	return func(value any) (any, bool) {
		number, ok := value.(float64)
		return number, ok && !math.IsInf(number, 0) && !math.IsNaN(number) && number >= minimum && number <= maximum
	}
}

func never(value any) (any, bool) { return nil, false }

var playbackOptionFields = []api.Field{
	{Name: "mode", Check: api.OneOf("auto", "direct", "remux"), Optional: true},
	{Name: "audioTrack", Check: api.Integer(0, 127), Optional: true},
	{Name: "startTime", Check: finiteBetween(0, 172800), Optional: true},
	{Name: "cap", Check: api.Nullable(api.Integer(1, 2160)), Optional: true},
	{Name: "burnInSubtitleTrack", Check: api.Nullable(api.Integer(0, 127)), Optional: true},
	{Name: "burnInSubtitleMode", Check: api.Nullable(api.OneOf("all", "forced-only")), Optional: true},
}

var startFields = append(append([]api.Field{{Name: "fileId", Check: api.Text(api.Length(0, 100))}}, playbackOptionFields...),
	api.Field{Name: "segmentId", Check: never, Optional: true},
	api.Field{Name: "partsId", Check: never, Optional: true},
	api.Field{Name: "partsContract", Check: never, Optional: true},
)

func readStart(r *api.Request) (startInput, error) {
	input, err := shaped(r, false, startFields)
	if err != nil {
		return startInput{}, err
	}
	return checkedStart(input.Object), nil
}

func checkedStart(input *jsjson.Object) startInput {
	out := startInput{mode: "auto"}
	value, _ := input.Get("fileId")
	out.fileID, _ = value.(string)
	if value, ok := input.Get("mode"); ok {
		out.mode = value.(string)
	}
	integer := func(name string) *int {
		value, ok := input.Get(name)
		if !ok || value == nil {
			return nil
		}
		n := int(value.(float64))
		return &n
	}
	out.audioTrack = integer("audioTrack")
	out.burnIn = integer("burnInSubtitleTrack")
	if value, ok := input.Get("startTime"); ok {
		n := value.(float64)
		out.startTime = &n
	}
	if value, ok := input.Get("cap"); ok && value != nil {
		n := value.(float64)
		out.cap = &n
	}
	if value, ok := input.Get("burnInSubtitleMode"); ok && value != nil {
		text := value.(string)
		out.burnInMode = &text
	}
	return out
}

func (v vodRoutes) inspectStart(r *api.Request) (bool, error) {
	if err := playbackFamily.hit(r, r.Device); err != nil {
		return false, err
	}
	input, err := readStart(r)
	if err != nil {
		return false, err
	}
	if input.mode != "auto" {
		return false, nil
	}
	return input.burnIn == nil && jsstring.Trim(v.playback.Encoder) == "vaapi", nil
}

func (v vodRoutes) start(r *api.Request) (api.Response, error) {
	input, err := readStart(r)
	if err != nil {
		return api.Response{}, err
	}
	dto, err := v.startPlayback(r, input)
	if err != nil {
		return api.Response{}, err
	}
	return api.JSON(dto), nil
}

func (v vodRoutes) live(r *api.Request, work func(*api.Scope) error) error {
	return r.ReadLive(func(s *api.Scope) error {
		if s.Profile.ID != r.Profile.ID {
			return api.Fail(409, messageReopenProfile)
		}
		return work(s)
	})
}

func (v vodRoutes) checkStart(r *api.Request, original playbackSource, claim *api.Claim) error {
	return v.live(r, func(s *api.Scope) error {
		held, err := v.source(s, original.target.fileID, original.expected)
		if err != nil {
			return err
		}
		if held.fingerprint != original.fingerprint || held.binding != original.binding || !sameReviewedRange(held.reviewed, original.reviewed) ||
			!sameReadIdentity(original.identity, held.identity) {
			return api.Fail(409, messageSourceReopen)
		}
		return claim.Check(s)
	})
}

func (v vodRoutes) startPlayback(r *api.Request, input startInput) (*jsjson.Object, error) {
	m := v.manager
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return nil, api.Fail(499, messageServerStopping)
	}
	var original playbackSource
	var ref sourceRef
	err := v.live(r, func(s *api.Scope) error {
		if input.expected != nil {
			if err := versionMediaItem(s, input.expected.title, input.expected.episode); err != nil {
				return err
			}
			if input.partsContract != nil {
				return api.Fail(400, "Choose a joined episode to use its contract.")
			}
			row, err := firstRow(s, "SELECT file_id FROM episode_part_members WHERE file_id=?", input.fileID)
			if err != nil {
				return err
			}
			if row != nil {
				return api.Fail(409, joinedVersionRequired)
			}
		}
		if input.burnIn != nil && input.mode != "auto" {
			return api.Fail(409, messageBurnInAuto)
		}
		if input.burnInMode != nil && input.burnIn == nil {
			return api.Fail(400, messageBurnInModeTrack)
		}
		var err error
		original, err = v.source(s, input.fileID, input.expected)
		if err != nil {
			return err
		}
		ref = original.ref()
		if original.reviewed == nil {
			return nil
		}
		if input.mode != "auto" {
			return api.Fail(409, messageRangeMode)
		}
		ref.sidecars, err = v.rangeSidecars(s, ref)
		return err
	})
	if err != nil {
		m.mu.Unlock()
		return nil, err
	}
	m.sequence++
	reservation := m.sequence
	m.pending[reservation] = []playbackTarget{original.target}
	m.starts.Add(1)
	defer m.starts.Done()
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		delete(m.pending, reservation)
		m.mu.Unlock()
	}()
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(v.life, cancel)
	defer stop()
	resources := ref.ownerScope()
	owner, err := v.ownership.openClaim(resources, func() (*api.Claim, error) {
		return r.AcquireClaim(ctx, "playback", resources, func(scope *api.Scope) error {
			return v.checkSessionRows(scope, ref, original.target)
		})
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
	if err := v.checkStart(r, original, owner.claim); err != nil {
		return nil, err
	}
	dto, err := v.openSession(r, input, original, ref, owner, reservation)
	if err != nil {
		return nil, err
	}
	published = true
	return dto, nil
}

func (v vodRoutes) openSession(r *api.Request, input startInput, original playbackSource, ref sourceRef, owner *vodOwner, reservation uint64) (*jsjson.Object, error) {
	kernel := r.Kernel()
	metadata, err := v.probeContext(r.Context(), kernel, ref, original.fingerprint)
	if err != nil {
		return nil, err
	}
	if err := v.checkStart(r, original, owner.claim); err != nil {
		return nil, err
	}
	rawStreams, _ := vod.Field(metadata, "streams")
	streams, ok := rawStreams.([]any)
	if !ok && vod.Truthy(rawStreams) {
		return nil, api.Fail(500, api.MessageInternal)
	}
	var video any
	for _, s := range streams {
		if s == nil {
			return nil, api.Fail(500, api.MessageInternal)
		}
		if video == nil && vod.JSEqual(vod.Optional(s, "codec_type"), "video") && !vod.Truthy(vod.Optional(vod.Optional(s, "disposition"), "attached_pic")) {
			video = s
		}
	}
	if video == nil {
		return nil, api.Fail(409, messageNoVideo)
	}
	rate := vod.Optional(video, "avg_frame_rate")
	if !vod.Truthy(rate) {
		rate = vod.Optional(video, "r_frame_rate")
	}
	if !vod.Truthy(rate) {
		rate = "24/1"
	}
	ratio := vod.Numbers(vod.JSString(rate))
	denominator := vod.At(ratio, 1)
	if denominator == 0 || math.IsNaN(denominator) {
		denominator = 1
	}
	measured := vod.At(ratio, 0) / denominator
	if measured == 0 || math.IsNaN(measured) {
		measured = 24
	}
	frameRate := math.Min(60, math.Max(1, measured))
	size, err := vod.Dimensions(video)
	if err != nil {
		return nil, mapped(err)
	}
	format := vod.Optional(metadata, "format")
	duration := api.Number(vod.Optional(format, "duration"))
	if duration == 0 || math.IsNaN(duration) {
		duration = api.Number(vod.Optional(video, "duration"))
	}
	if !(duration > 0) || duration > 172800 {
		return nil, api.Fail(409, messageNoDuration)
	}
	sourceDuration := duration
	audio := vod.Tracks(streams, "audio")
	embedded := vod.Tracks(streams, "subtitle")
	reviewed := original.reviewed
	if reviewed != nil {
		audio, err = reviewedTracks(reviewed, video, streams, audio)
		if err != nil {
			return nil, err
		}
		duration, frameRate = reviewed.plan.Duration(), reviewed.plan.Timeline.FPS()
	}
	var preferences, originalLanguage any
	err = v.live(r, func(s *api.Scope) error {
		row, err := firstRow(s, "SELECT preferences FROM profiles WHERE id=?", r.Profile.ID)
		if err != nil {
			return err
		}
		text, _ := row["preferences"].Text()
		if preferences, err = jsjson.Parse(text); err != nil {
			return err
		}
		if preferences == nil {
			return api.Fail(500, api.MessageInternal)
		}
		details, err := firstRow(s, "SELECT details FROM title_metadata WHERE title_id=?", original.file["title_id"].JS())
		if err != nil {
			return err
		}
		if details != nil && vod.JSEqual(vod.Optional(preferences, "audioLanguage"), "original") {
			raw, _ := details["details"].Text()
			parsed, err := jsjson.Parse(raw)
			if err != nil {
				return err
			}
			if parsed == nil {
				return api.Fail(500, api.MessageInternal)
			}
			originalLanguage = vod.Optional(parsed, "originalLanguage")
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	wanted := vod.Optional(preferences, "audioLanguage")
	if vod.JSEqual(wanted, "original") {
		wanted = originalLanguage
		if wanted == nil {
			wanted = ""
		}
	}
	role := vod.Optional(preferences, "audioRole")
	if !vod.Truthy(role) {
		role = "main"
	}
	isDefault := func(track vod.Track) bool {
		for _, s := range streams {
			if vod.JSEqual(vod.Optional(s, "index"), track.Index) {
				return vod.Truthy(vod.Optional(vod.Optional(s, "disposition"), "default"))
			}
		}
		return false
	}
	var chosen *vod.Track
	pickTrack := func(test func(vod.Track) bool) *vod.Track {
		for i := range audio {
			if test(audio[i]) {
				return &audio[i]
			}
		}
		return nil
	}
	first := func() *vod.Track {
		if len(audio) == 0 {
			return nil
		}
		return &audio[0]
	}
	switch {
	case input.mode == "direct":
		if chosen = pickTrack(isDefault); chosen == nil {
			chosen = first()
		}
	case input.audioTrack != nil:
		if chosen = pickTrack(func(t vod.Track) bool { return vod.JSEqual(t.Index, float64(*input.audioTrack)) }); chosen == nil {
			return nil, api.Fail(400, messageChooseAudio)
		}
	default:
		chosen = pickTrack(func(t vod.Track) bool { return vod.JSEqual(wanted, t.Language) && vod.JSEqual(role, t.Role) })
		if chosen == nil {
			chosen = pickTrack(func(t vod.Track) bool { return vod.JSEqual(wanted, t.Language) })
		}
		if chosen == nil {
			chosen = pickTrack(isDefault)
		}
		if chosen == nil {
			chosen = first()
		}
	}
	sessionID := newSessionID()
	mode := "adaptive"
	switch input.mode {
	case "direct":
		mode = "direct"
	case "remux":
		mode = "remux"
	}
	var clock *vod.Clock
	if mode == "adaptive" && reviewed == nil {
		measuredClock, err := v.videoClockContext(r.Context(), kernel, ref, original.fingerprint, metadata, video, true)
		if err != nil {
			return nil, err
		}
		if err := v.checkStart(r, original, owner.claim); err != nil {
			return nil, err
		}
		clock = &measuredClock
		plan, err := vod.WholePlan(measuredClock, frameRate)
		if err != nil {
			return nil, err
		}
		duration = plan.Duration
		sourceDuration = duration
	}
	if mode == "remux" && !vod.JSEqual(vod.Optional(video, "codec_name"), "h264") {
		return nil, api.Fail(409, messageRemuxCodec)
	}
	if mode == "direct" && input.audioTrack != nil {
		return nil, api.Fail(409, messageDirectAudio)
	}
	var levels []vod.PlaybackLevel
	if mode == "adaptive" {
		levels = vod.PlaybackLevels(size.Width, size.Height, input.cap)
		if len(levels) == 0 {
			return nil, api.Fail(400, messageCapExcludes)
		}
	}
	hdr := vod.IsHDR(video)
	var caption *vodCaptionChoice
	if input.burnIn != nil {
		caption, err = chooseVODCaption(input, streams, video, sourceDuration, vod.Optional(format, "start_time"), reviewed)
		if err != nil {
			return nil, err
		}
		lease, err := v.loadCaptions(r.Context(), ref, original.fingerprint, *caption)
		if err != nil {
			return nil, err
		}
		check := checkVODCaption(lease.entry.track, *caption, video)
		if check == nil && reviewed != nil && caption.selection == vod.BitmapForced && !lease.entry.track.RangeHasForced(reviewed.plan) {
			check = api.Fail(409, messageRangeForced)
		}
		lease.release()
		if err := v.checkStart(r, original, owner.claim); err != nil {
			return nil, err
		}
		if check != nil {
			return nil, check
		}
	}
	encoder := encoderChoice{}
	if mode == "adaptive" {
		if encoder, err = v.encoderFor(hdr, caption != nil, reviewed != nil, false); err != nil {
			return nil, err
		}
		if encoder.backend == "vaapi" {
			return nil, api.ErrUnproven
		}
	}
	var startTime float64
	if mode == "remux" && input.startTime != nil && *input.startTime > 0 {
		requested := math.Min(*input.startTime, duration-0.1)
		args, err := vod.RemuxSeekArgs(requested)
		if err != nil {
			return nil, err
		}
		output, err := v.metadataProcessContext(r.Context(), kernel, ref, args, 100000)
		if err != nil {
			return nil, err
		}
		packets, err := vod.ParseJSON(output)
		if err != nil {
			return nil, err
		}
		if pts, ok := vod.KeyframeTime(packets); ok {
			startTime = math.Max(0, pts-numberOrZero(vod.Optional(format, "start_time")))
		}
	}
	formatStart, ok := vod.ClockSeconds(vod.Optional(format, "start_time"))
	if !ok {
		formatStart = 0
	}
	query := "?profile=" + mustEncode(r.Profile.ID)
	resource := "original"
	switch mode {
	case "adaptive":
		resource = "master.m3u8"
	case "remux":
		resource = "remux.mp4"
	}
	dto := &sessionDTO{id: sessionID, startTime: startTime, frameRate: frameRate, fileID: input.fileID, mode: mode, url: "/api/playback/" + sessionID + "/" + resource + query, duration: duration, size: size, audio: audio, burnInTrack: nil, burnInMode: nil, levels: levels, hdr: hdr, expiresAt: float64(r.Now()) + untrackedTTL, ownership: "offered"}
	if caption != nil {
		dto.burnInTrack, dto.burnInMode = float64(caption.stream), string(caption.selection)
	}
	if dto.levels == nil {
		dto.levels = []vod.PlaybackLevel{}
	}
	if chosen != nil {
		dto.selectedAudio = chosen.Index
	}
	dto.sourceCodec, dto.hasSourceCodec = vod.Field(video, "codec_name")
	for _, track := range embedded {
		entry := track.Value()
		if track.Supported {
			entry.Set("url", "/api/playback/"+sessionID+"/subtitle/"+vod.JSString(track.Index)+".vtt"+query)
		} else {
			entry.Set("url", nil)
		}
		var stream any
		for _, s := range streams {
			if vod.JSEqual(vod.Optional(s, "index"), track.Index) {
				stream = s
				break
			}
		}
		entry.Set("burnIn", reviewedBitmapCapability(stream, video, sourceDuration, vod.Optional(format, "start_time"), reviewed).Value())
		dto.subtitles = append(dto.subtitles, entry)
	}
	videoIndex := int(api.Number(vod.Optional(video, "index")))
	var audioIndex *int
	if chosen != nil {
		index := int(api.Number(chosen.Index))
		audioIndex = &index
	}
	dto.capabilities = v.capabilities(mode, r.Profile.ID, input, original, vod.Optional(video, "index"), chosen, caption, encoder, frameRate, levels)
	session := &vodSession{id: sessionID, device: r.Device, profile: r.Profile.ID, fileID: input.fileID, path: original.path, fingerprint: original.fingerprint, binding: original.binding, audio: audioIndex, video: videoIndex, clock: clock, caption: caption, mode: mode, target: original.target, encoder: encoder, offered: append([]vod.PlaybackLevel{}, levels...), owner: owner, src: ref, dto: dto, transport: vod.Transport(format), formatStart: formatStart}
	if reviewed != nil {
		dto.reviewed, err = v.rangeDTO(r, session)
		if err != nil {
			return nil, err
		}
	}
	return v.publish(r, session, original, reservation)
}

func numberOrZero(value any) float64 {
	n := api.Number(value)
	if math.IsNaN(n) {
		return 0
	}
	return n
}

func mustEncode(text string) string {
	encoded, _ := encodeURIComponent(text)
	return encoded
}

var renderNode = regexp.MustCompile(`^/dev/dri/renderD\d{1,4}$`)

const messageInvalidEncoder = "Auto playback is unavailable because the server video encoder setting is invalid. Ask the administrator to check Server status."

func (v vodRoutes) encoderFor(hdr, burnIn, segment, parts bool) (encoderChoice, error) {
	setting := jsstring.Trim(v.playback.Encoder)
	if setting == "" || setting == "software" {
		return encoderChoice{backend: "software"}, nil
	}
	device := jsstring.Trim(v.playback.VAAPIDevice)
	if device == "" {
		device = "/dev/dri/renderD128"
	}
	if setting != "vaapi" || !renderNode.MatchString(device) {
		return encoderChoice{}, api.Fail(503, messageInvalidEncoder)
	}
	switch {
	case parts:
		return encoderChoice{backend: "software", reason: "parts"}, nil
	case segment:
		return encoderChoice{backend: "software", reason: "range"}, nil
	case burnIn:
		return encoderChoice{backend: "software", reason: "burn-in"}, nil
	case hdr:
		return encoderChoice{backend: "software", reason: "hdr"}, nil
	}
	return encoderChoice{backend: "vaapi", device: device}, nil
}

func (v vodRoutes) capabilities(mode, profileID string, input startInput, original playbackSource, videoIndex any, chosen *vod.Track, caption *vodCaptionChoice, encoder encoderChoice, frameRate float64, levels []vod.PlaybackLevel) *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("contract", vod.CapabilityContract)
	if mode != "adaptive" {
		o.Set("output", mode)
		o.Set("state", "not-checked")
		o.Set("reason", "codec-string-unknown")
		return o
	}
	var chosenIndex any
	if chosen != nil {
		chosenIndex = chosen.Index
	}
	var burnIn any
	if caption != nil {
		burnIn = float64(caption.stream)
	}
	var segment any
	if original.reviewed != nil {
		segment = original.reviewed.id
	}
	binding := []any{vod.CapabilityContract, profileID, input.fileID, original.fingerprint, original.binding, videoIndex, chosenIndex, burnIn, segment, encoder.value(), vod.VAAPIContract, vod.PGSRenderer, segmentContract, frameRate}
	if caption != nil {
		if caption.selection == vod.BitmapForced {
			binding = append(binding, caption.format.Renderer(vod.BitmapForced))
		}
		if original.reviewed == nil {
			binding = append(binding, vod.BitmapFrameRenderer)
		} else {
			binding = append(binding, vod.ReviewedRangeRenderer)
		}
		if caption.format != vod.BitmapPGS {
			binding = append(binding, caption.format.Renderer(vod.BitmapAll))
		}
	}
	return v.adaptiveCapabilities(binding, chosen != nil, frameRate, levels)
}

func (v vodRoutes) adaptiveCapabilities(binding []any, audioSelected bool, frameRate float64, levels []vod.PlaybackLevel) *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("contract", vod.CapabilityContract)
	encoded, _ := jsjson.Marshal(binding)
	mac := hmac.New(sha256.New, v.manager.key)
	mac.Write(encoded)
	o.Set("output", "adaptive")
	o.Set("state", "offered")
	o.Set("container", "mpegts")
	o.Set("binding", hex.EncodeToString(mac.Sum(nil))[:32])
	if audioSelected {
		audio := jsjson.NewObject()
		audio.Set("codec", vod.AutoAudio.Codec)
		audio.Set("sampleRate", float64(vod.AutoAudio.SampleRate))
		audio.Set("channels", float64(vod.AutoAudio.Channels))
		audio.Set("bitrate", float64(vod.AutoAudio.Bitrate))
		o.Set("audio", audio)
	} else {
		o.Set("audio", nil)
	}
	facts := []any{}
	for _, level := range levels {
		facts = append(facts, factsValue(vod.AutoLevelFacts(level, frameRate, vod.H264Codec(int(level.Height), frameRate, "6400"), audioSelected)))
	}
	o.Set("levels", facts)
	o.Set("decision", nil)
	return o
}

func offeredFacts(offer *jsjson.Object) []vod.LevelFacts {
	raw, _ := offer.Get("levels")
	list, _ := raw.([]any)
	var facts []vod.LevelFacts
	for _, entry := range list {
		o := entry.(*jsjson.Object)
		get := func(key string) any { value, _ := o.Get(key); return value }
		facts = append(facts, vod.LevelFacts{ID: get("id").(string), Height: get("height").(float64), Width: get("width").(float64), VideoHeight: get("videoHeight").(float64), FrameRate: get("frameRate").(float64), Bitrate: get("bitrate").(float64), Bandwidth: get("bandwidth").(float64), VideoCodec: get("videoCodec").(string)})
	}
	return facts
}

func decisionValue(d vod.Decision) *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("source", d.Source)
	if d.Reason != nil {
		o.Set("reason", *d.Reason)
	} else {
		o.Set("reason", nil)
	}
	o.Set("state", d.State)
	allowed := []any{}
	for _, id := range d.Allowed {
		allowed = append(allowed, id)
	}
	o.Set("allowed", allowed)
	removed := []any{}
	for _, entry := range d.Removed {
		item := jsjson.NewObject()
		item.Set("id", entry.ID)
		item.Set("height", entry.Height)
		item.Set("reason", entry.Reason)
		removed = append(removed, item)
	}
	o.Set("removed", removed)
	if d.Bound != nil {
		o.Set("bound", *d.Bound)
	} else {
		o.Set("bound", nil)
	}
	unchecked := []any{}
	for _, id := range d.Unchecked {
		unchecked = append(unchecked, id)
	}
	o.Set("unchecked", unchecked)
	return o
}

var playbackFamily = rateFamily{Bucket: "playback:", Limit: 30, Group: "vod", Members: []familyMember{
	{Node: "http.ts: if (path === 'playback' && method === 'POST') {", Routes: []string{"POST playback"}},
	{Node: "http.ts: if (path.endsWith('/playback')) / if (method === 'POST') { / if (path.startsWith('media-versions/')) {", Routes: []string{"POST media-versions/*"}, Mode: countedMember},
}}

var capabilitiesFamily = rateFamily{Bucket: "playback-capabilities:", Limit: 30, Group: "vod", Members: []familyMember{
	{Node: "http.ts: if (playback[2] === 'capabilities' && method === 'POST') { / if (playback && isPartsSession(store, playback[1])) {", Routes: []string{"POST playback/:session/capabilities"}},
	{Node: "http.ts: if (playback[2] === 'capabilities' && method === 'POST') { / if (playback) {", Routes: []string{"POST playback/:session/capabilities"}},
}}

var ownershipFamily = rateFamily{Bucket: "playback-ownership:", Limit: 120, Group: "vod", Members: []familyMember{
	{Node: "http.ts: if (playback[2] === 'ownership' || playback[2] === 'heartbeat') { / if (playback && isPartsSession(store, playback[1])) {", Routes: []string{"POST playback/:session/ownership", "POST playback/:session/heartbeat"}},
	{Node: "http.ts: if (playback[2] === 'ownership' || playback[2] === 'heartbeat') { / if (playback) {", Routes: []string{"POST playback/:session/ownership", "POST playback/:session/heartbeat"}},
}}
