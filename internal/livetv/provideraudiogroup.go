package livetv

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"

	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/media"
)

const archiveExternalGroup providerArchiveError = "its external audio needs one video version and two aligned clear AAC-LC transport-stream renditions"

var externalLanguageTag = regexp.MustCompile(`^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$`)

type orderedHLSAttribute struct{ key, value string }

type providerAudioTrack struct {
	uri        string
	attributes []orderedHLSAttribute
}

type providerAudioMaster struct {
	video   providerMaster
	tracks  []providerAudioTrack
	variant string
}

func hlsAttributeValue(key, value string) string {
	quoted := []string{"GROUP-ID", "NAME", "LANGUAGE", "ASSOC-LANGUAGE", "CHANNELS", "CHARACTERISTICS", "URI", "CODECS", "STABLE-VARIANT-ID"}
	if slices.Contains(quoted, key) {
		return key + "=\"" + value + "\""
	}
	return key + "=" + value
}

func (m providerAudioMaster) equal(other providerAudioMaster) bool {
	if m.video != other.video || m.variant != other.variant || len(m.tracks) != len(other.tracks) {
		return false
	}
	for i, track := range m.tracks {
		if track.uri != other.tracks[i].uri || !slices.Equal(track.attributes, other.tracks[i].attributes) {
			return false
		}
	}
	return true
}

func (m providerAudioMaster) playlist() string {
	var text strings.Builder
	text.WriteString("#EXTM3U\n#EXT-X-VERSION:6\n")
	for i, track := range m.tracks {
		var formatted []string
		for _, a := range track.attributes {
			if a.key == "URI" {
				a.value = fmt.Sprintf("stream%d.m3u8", i+1)
			}
			formatted = append(formatted, hlsAttributeValue(a.key, a.value))
		}
		text.WriteString("#EXT-X-MEDIA:" + strings.Join(formatted, ",") + "\n")
	}
	text.WriteString("#EXT-X-STREAM-INF:" + m.variant + "\nstream0.m3u8\n")
	return text.String()
}

func (t providerAudioTrack) attr(key string) string {
	for _, a := range t.attributes {
		if a.key == key {
			return a.value
		}
	}
	return ""
}

func parseProviderAudioMaster(text string, base *url.URL) (providerAudioMaster, error) {
	if len(text) > MaxManifest {
		return providerAudioMaster{}, archiveExternalGroup
	}
	var master providerAudioMaster
	var stripped []string
	var group, variantGroup string
	var defaults, metadata int
	for _, raw := range splitLines(text) {
		line := jsstring.Trim(raw)
		if strings.HasPrefix(line, "#EXT") {
			metadata += jsstring.Length(line)
			if metadata > archiveMetadataLimit {
				return providerAudioMaster{}, archiveExternalGroup
			}
		}
		switch {
		case strings.HasPrefix(line, "#EXT-X-MEDIA:"):
			if len(master.tracks) >= 2 {
				return providerAudioMaster{}, archiveExternalGroup
			}
			info := strings.TrimPrefix(line, "#EXT-X-MEDIA:")
			t, err := parseProviderAudioTrack(info, base)
			if err != nil {
				return providerAudioMaster{}, err
			}
			if group != "" && t.attr("GROUP-ID") != group {
				return providerAudioMaster{}, archiveExternalGroup
			}
			group = t.attr("GROUP-ID")
			if t.attr("DEFAULT") == "YES" {
				defaults++
			}
			for _, other := range master.tracks {
				if other.uri == t.uri || other.attr("NAME") == t.attr("NAME") {
					return providerAudioMaster{}, archiveExternalGroup
				}
			}
			master.tracks = append(master.tracks, t)
		case strings.HasPrefix(line, "#EXT-X-STREAM-INF:"):
			if master.variant != "" {
				return providerAudioMaster{}, archiveExternalGroup
			}
			master.variant = strings.TrimPrefix(line, "#EXT-X-STREAM-INF:")
			attrs := media.AttributeList(master.variant)
			if attrs == nil {
				return providerAudioMaster{}, archiveExternalGroup
			}
			variantGroup, _ = attrs.Get("AUDIO")
			var formatted []string
			for _, key := range attrs.Keys() {
				if key != "AUDIO" {
					value, _ := attrs.Get(key)
					formatted = append(formatted, hlsAttributeValue(key, value))
				}
			}
			stripped = append(stripped, "#EXT-X-STREAM-INF:"+strings.Join(formatted, ","))
		default:
			stripped = append(stripped, raw)
		}
	}
	if len(master.tracks) != 2 || master.variant == "" || defaults > 1 || group != variantGroup {
		return providerAudioMaster{}, archiveExternalGroup
	}
	video, err := parseProviderMaster(strings.Join(stripped, "\n"), base)
	if err != nil {
		return providerAudioMaster{}, err
	}
	for _, track := range master.tracks {
		if track.uri == video.uri {
			return providerAudioMaster{}, archiveExternalGroup
		}
	}
	master.video = video
	return master, nil
}

func parseProviderAudioTrack(text string, base *url.URL) (providerAudioTrack, error) {
	attrs := media.AttributeList(text)
	if attrs == nil {
		return providerAudioTrack{}, archiveExternalGroup
	}
	keys := []string{"TYPE", "GROUP-ID", "NAME", "LANGUAGE", "ASSOC-LANGUAGE", "CHANNELS", "CHARACTERISTICS", "URI", "DEFAULT", "AUTOSELECT"}
	var t providerAudioTrack
	for _, key := range attrs.Keys() {
		value, _ := attrs.Get(key)
		limit := 128
		if key == "URI" {
			limit = 12000
		}
		if !slices.Contains(keys, key) || hlsControls.MatchString(value) || strings.ContainsAny(value, "\"\\") || jsstring.Length(value) > limit {
			return providerAudioTrack{}, archiveExternalGroup
		}
		switch key {
		case "DEFAULT", "AUTOSELECT":
			if value != "YES" && value != "NO" {
				return providerAudioTrack{}, archiveExternalGroup
			}
		case "LANGUAGE", "ASSOC-LANGUAGE":
			if !externalLanguageTag.MatchString(value) {
				return providerAudioTrack{}, archiveExternalGroup
			}
		case "CHANNELS":
			if len(value) != 1 || value[0] < '1' || value[0] > '6' {
				return providerAudioTrack{}, archiveExternalGroup
			}
		}
		t.attributes = append(t.attributes, orderedHLSAttribute{key: key, value: value})
	}
	if t.attr("TYPE") != "AUDIO" || t.attr("GROUP-ID") == "" || t.attr("NAME") == "" || t.attr("URI") == "" ||
		t.attr("DEFAULT") == "YES" && t.attr("AUTOSELECT") == "NO" {
		return providerAudioTrack{}, archiveExternalGroup
	}
	target, err := archiveURL(t.attr("URI"), base)
	if err != nil {
		return providerAudioTrack{}, archiveExternalGroup
	}
	t.uri = target
	return t, nil
}

type sourceVideoHashes struct {
	mu   sync.Mutex
	keys []int64
	data map[int64][sha256.Size]byte
}

func (h *sourceVideoHashes) compare(seq int64, data []byte) bool {
	hash := sha256.Sum256(data)
	h.mu.Lock()
	defer h.mu.Unlock()
	if prior, ok := h.data[seq]; ok {
		return prior == hash
	}
	h.data[seq] = hash
	h.keys = append(h.keys, seq)
	for len(h.keys) > 64 {
		delete(h.data, h.keys[0])
		h.keys = h.keys[1:]
	}
	return true
}

type externalPair struct{ video, audio providerSegment }

type externalAudioRead struct {
	root               ProviderArchiveOptions
	master             providerAudioMaster
	track              providerAudioTrack
	member             providerMaster
	synthetic          string
	hashes             *sourceVideoHashes
	read               *ProviderArchive
	oldVideo, oldAudio *providerPlaylist
	videoURL, audioURL string
	pairs              map[string]externalPair
	mux                providerAudioMux
	admitted           bool
	epoch              int64
}

func externalResult(data []byte, target *url.URL, kind string) Result {
	return Result{
		Address: target, Status: 200, Length: int64(len(data)),
		Headers: http.Header{"Content-Type": {kind}}, Body: io.NopCloser(bytes.NewReader(data)),
	}
}

func (a *externalAudioRead) open(ctx context.Context, raw string, kind ArchiveReadKind) (Result, error) {
	if kind == ArchiveRoot && raw == a.root.Address {
		playlist, address, err := a.read.read(ctx, raw, kind, MaxManifest, false, false)
		if err != nil {
			return Result{}, err
		}
		parsed, err := parseProviderAudioMaster(jsstring.Decode(playlist), address)
		if err != nil || !a.master.equal(parsed) {
			return Result{}, archiveChanged
		}
		return externalResult([]byte(a.synthetic), address, "application/vnd.apple.mpegurl"), nil
	}
	if raw == a.member.uri {
		return a.playlist(ctx)
	}
	pair, ok := a.pairs[raw]
	if !ok {
		return Result{}, archiveChanged
	}
	video, final, err := a.read.read(ctx, pair.video.uri, ArchiveResource, mp4MaxSegmentBytes, true, false)
	if err != nil {
		return Result{}, err
	}
	audio, _, err := a.read.read(ctx, pair.audio.uri, ArchiveResource, mp4MaxSegmentBytes, true, false)
	if err != nil {
		return Result{}, err
	}
	if !a.hashes.compare(pair.video.seq, video) {
		return Result{}, archiveChanged
	}
	data, err := a.mux.combine(video, audio, !a.admitted || a.epoch != pair.video.epoch)
	if err != nil {
		return Result{}, err
	}
	facts, err := inspectProviderTransport(data, true)
	if err != nil {
		return Result{}, transportFailure(err)
	}
	channel := a.track.attr("CHANNELS")
	language := a.track.attr("LANGUAGE")
	if channel != "" && strconv.Itoa(facts.channels) != channel || language != "" && facts.language != "und" &&
		primaryProviderLanguage(language) != primaryProviderLanguage(facts.language) {
		return Result{}, archiveExternalGroup
	}
	a.admitted, a.epoch = true, pair.video.epoch
	return externalResult(data, final, "video/mp2t"), nil
}

func primaryProviderLanguage(value string) string {
	primary, _, _ := strings.Cut(strings.ToLower(value), "-")
	return liveLanguage(primary)
}

func (a *externalAudioRead) playlist(ctx context.Context) (Result, error) {
	video, err := a.refresh(ctx, a.master.video.uri, &a.videoURL, a.oldVideo)
	if err != nil {
		return Result{}, err
	}
	audio, err := a.refresh(ctx, a.track.uri, &a.audioURL, a.oldAudio)
	if err != nil {
		return Result{}, err
	}
	a.oldVideo, a.oldAudio = &video, &audio
	var selected []providerSegment
	a.pairs = make(map[string]externalPair)
	for _, s := range video.segments {
		index := s.seq - audio.sequence
		if index < 0 || index >= int64(len(audio.segments)) {
			continue
		}
		companion := audio.segments[index]
		if companion.epoch != s.epoch || math.Abs(companion.duration-s.duration) > 0.05 {
			return Result{}, archiveExternalGroup
		}
		selected = append(selected, s)
		a.pairs[s.uri] = externalPair{s, companion}
	}
	if len(selected) == 0 {
		return Result{}, archiveExternalGroup
	}
	var text strings.Builder
	fmt.Fprintf(&text, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%d\n#EXT-X-MEDIA-SEQUENCE:%d\n#EXT-X-DISCONTINUITY-SEQUENCE:%d\n",
		video.target, selected[0].seq, selected[0].epoch)
	for i, s := range selected {
		if i > 0 && s.epoch != selected[i-1].epoch {
			text.WriteString("#EXT-X-DISCONTINUITY\n")
		}
		text.WriteString("#EXTINF:" + jsjson.FormatFixed(s.duration, 6) + ",\n" + s.uri + "\n")
	}
	address, err := url.Parse(a.member.uri)
	if err != nil {
		return Result{}, archiveExternalGroup
	}
	return externalResult([]byte(text.String()), address, "application/vnd.apple.mpegurl"), nil
}

func (a *externalAudioRead) refresh(ctx context.Context, raw string, expected *string, old *providerPlaylist) (providerPlaylist, error) {
	data, final, err := a.read.read(ctx, raw, ArchiveResource, MaxManifest, false, false)
	if err != nil {
		return providerPlaylist{}, err
	}
	if *expected != "" && *expected != final.String() {
		return providerPlaylist{}, archiveChanged
	}
	*expected = final.String()
	playlist, err := parseProviderMedia(jsstring.Decode(data), final)
	if err != nil {
		return providerPlaylist{}, err
	}
	urls := make(map[string]bool, len(playlist.segments))
	for _, segment := range playlist.segments {
		if segment.init.uri != "" || segment.key.uri != "" || urls[segment.uri] {
			return providerPlaylist{}, archiveExternalGroup
		}
		urls[segment.uri] = true
	}
	if old != nil {
		if err := checkProviderUpdate(*old, playlist, playlist.sequence); err != nil {
			return providerPlaylist{}, archiveChanged
		}
	}
	return playlist, nil
}

func (a *externalAudioRead) options(opt ProviderArchiveOptions) ProviderArchiveOptions {
	a.read = &ProviderArchive{opt: a.root, acceptAudio: true}
	opt.Manifest = a.synthetic
	opt.Read = a.open
	return opt
}

func syntheticAudioMaster(m providerAudioMaster) ([]providerMaster, string) {
	uris := []string{m.video.uri, m.tracks[0].uri, m.tracks[1].uri}
	masters := make([]providerMaster, 3)
	var text strings.Builder
	text.WriteString("#EXTM3U\n#EXT-X-VERSION:6\n")
	for i, uri := range uris {
		masters[i] = providerMaster{uri: uri, attributes: m.video.attributes, version: 6}
		text.WriteString("#EXT-X-STREAM-INF:" + m.video.attributes + "\n" + uri + "\n")
	}
	return masters, text.String()
}
