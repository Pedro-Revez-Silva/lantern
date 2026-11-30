package livetv

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/jsstring"
	"lantern/internal/media"
)

type providerArchiveError string

func (e providerArchiveError) Error() string { return string(e) }

const (
	archiveMalformed   providerArchiveError = "its playlist is malformed or too large"
	archiveTopology    providerArchiveError = "it offers several versions or alternate renditions"
	archiveUnknownTags providerArchiveError = "its playlist uses features Lantern does not buffer"
	archivePrivate     providerArchiveError = "the provider marks its segments private, uncacheable, cookie-bearing or encoded"
	archiveRanges      providerArchiveError = "it uses byte-range segments"
	archiveLowLatency  providerArchiveError = "it uses low-latency HLS parts"
	archiveEnded       providerArchiveError = "it is not a rolling live stream"
	archiveGaps        providerArchiveError = "it signals missing media segments"
	archiveDuration    providerArchiveError = "its segments are outside 1 to 6 seconds"
	archiveFMP4        providerArchiveError = "its fragmented MP4 initialization declaration is invalid or unsupported"
	archiveMapIV       providerArchiveError = "its encrypted MP4 initialization section needs an explicit encryption IV"
	archiveEncrypted   providerArchiveError = "it is encrypted or uses session keys"
	archiveKeyTag      providerArchiveError = "the provider encryption declaration is malformed"
	archiveKeyMethod   providerArchiveError = "the provider encryption method or key format is not supported"
	archiveKeyURI      providerArchiveError = "the provider key address is not a supported HTTP resource"
	archiveKeyIV       providerArchiveError = "the provider encryption IV is not a 128-bit hexadecimal value"
	archiveKeySize     providerArchiveError = "the provider encryption key is not exactly 16 bytes"
	archiveCipher      providerArchiveError = "the provider segment could not be decrypted with valid padding"
	archiveCipherLimit providerArchiveError = "the encrypted segment exceeds the bounded input allowance"
	archiveMedia       providerArchiveError = "it is not a clear single-programme H.264 and AAC-LC MPEG-TS stream"
	archiveRead        providerArchiveError = "the channel could not be read in time"
	archiveRate        providerArchiveError = "its segments exceed 8 MiB or 8 Mbit/s"
	archiveMapSize     providerArchiveError = "its fragmented MP4 initialization section is malformed or unsupported"
	archiveTimeline    providerArchiveError = "the channel timeline changed or has a gap"
	archiveConfig      providerArchiveError = "the channel changed its streams or encoding"
	archiveChanged     providerArchiveError = "the channel’s playlist changed its renditions or segment addresses"
	archiveMissed      providerArchiveError = "part of the stream was missed"
	archiveStalled     providerArchiveError = "the channel stopped advancing"
	archiveUntruthful  providerArchiveError = "its playlist does not describe its stream accurately"
	archiveFormat      providerArchiveError = "its video or audio format is outside clear 8-bit 4:2:0 progressive SDR H.264 with one AAC-LC track"
	archiveDecode      providerArchiveError = "a segment could not be decoded cleanly"
	archiveLimit       providerArchiveError = "the live cache allowance was reached"
	archiveStorage     providerArchiveError = "buffered segments could not be stored"
)

const archiveMetadataLimit = 256 << 10

var (
	hlsSmallInteger = regexp.MustCompile(`^[0-9]{1,15}$`)
	hlsDuration     = regexp.MustCompile(`^[0-9]{1,3}(?:\.[0-9]{1,9})?$`)
	hlsKeyIV        = regexp.MustCompile(`^0[xX]([0-9a-fA-F]{1,32})$`)
	hlsMapAttribute = regexp.MustCompile(`^URI="[^"]+"$`)
	hlsControls     = regexp.MustCompile(`[\x00-\x1f\x7f]`)
)

type providerKey struct {
	uri      string
	iv       [aes.BlockSize]byte
	explicit bool
	version  int64
}

type providerMap struct {
	uri string
	key providerKey
}

type providerSegment struct {
	seq, epoch int64
	uri        string
	duration   float64
	key        providerKey
	init       providerMap
}

type providerPlaylist struct {
	target, sequence, discontinuity, version int64
	independent, event                       bool
	segments                                 []providerSegment
}

func sameProviderHeader(a, b providerPlaylist) bool {
	return a.target == b.target && a.version == b.version && a.independent == b.independent && a.event == b.event
}

func (p providerPlaylist) last() providerSegment { return p.segments[len(p.segments)-1] }

func checkProviderUpdate(previous, current providerPlaylist, next int64) error {
	if !sameProviderHeader(previous, current) {
		return archiveChanged
	}
	if current.sequence < previous.sequence || current.discontinuity < previous.discontinuity ||
		current.last().seq < previous.last().seq {
		return archiveTimeline
	}
	for _, s := range current.segments {
		index := s.seq - previous.sequence
		if index >= 0 && index < int64(len(previous.segments)) && previous.segments[index] != s {
			return archiveChanged
		}
	}
	if current.sequence > next {
		return archiveMissed
	}
	return nil
}

func hlsInteger(value string) (int64, bool) {
	if !hlsSmallInteger.MatchString(value) {
		return 0, false
	}
	n, err := strconv.ParseInt(value, 10, 64)
	return n, err == nil
}

func archiveURL(raw string, base *url.URL) (string, error) {
	if jsstring.Length(raw) > 12000 {
		return "", archiveMalformed
	}
	target, err := address(raw, base)
	if err != nil {
		return "", archiveUnknownTags
	}
	return target.String(), nil
}

func providerKeyDeclaration(value string, base *url.URL) (providerKey, error) {
	if value == "" || len(value) > 16384 || hlsControls.MatchString(value) || strings.HasSuffix(value, ",") {
		return providerKey{}, archiveKeyTag
	}
	attrs := media.AttributeList(value)
	if attrs == nil {
		return providerKey{}, archiveKeyTag
	}
	for _, key := range attrs.Keys() {
		if !slices.Contains([]string{"METHOD", "URI", "IV", "KEYFORMAT", "KEYFORMATVERSIONS"}, key) {
			return providerKey{}, archiveKeyMethod
		}
	}
	method, _ := attrs.Get("METHOD")
	if method != "AES-128" && method != "NONE" {
		return providerKey{}, archiveKeyMethod
	}
	if attrs.Quoted("METHOD") {
		return providerKey{}, archiveKeyTag
	}
	if method == "NONE" {
		if len(attrs.Keys()) != 1 {
			return providerKey{}, archiveKeyTag
		}
		return providerKey{}, nil
	}
	raw, _ := attrs.Get("URI")
	if raw == "" || !attrs.Quoted("URI") || jsstring.Length(raw) > 12000 {
		return providerKey{}, archiveKeyURI
	}
	target, err := address(raw, base)
	if err != nil || target.Fragment != "" {
		return providerKey{}, archiveKeyURI
	}
	uri := target.String()
	if jsstring.Length(uri) > 12000 {
		return providerKey{}, archiveKeyURI
	}
	key := providerKey{uri: uri, version: 1}
	if iv, ok := attrs.Get("IV"); ok {
		match := hlsKeyIV.FindStringSubmatch(iv)
		if match == nil || attrs.Quoted("IV") {
			return providerKey{}, archiveKeyIV
		}
		_, _ = hex.Decode(key.iv[:], []byte(strings.Repeat("0", 32-len(match[1]))+match[1]))
		key.version, key.explicit = 2, true
	}
	for name, expected := range map[string]string{"KEYFORMAT": "identity", "KEYFORMATVERSIONS": "1"} {
		if value, ok := attrs.Get(name); ok {
			if value != expected || !attrs.Quoted(name) {
				return providerKey{}, archiveKeyMethod
			}
			key.version = 5
		}
	}
	return key, nil
}

func decryptProviderSegment(data, secret []byte, key providerKey, sequence int64) ([]byte, error) {
	if len(secret) != aes.BlockSize {
		return nil, archiveKeySize
	}
	if len(data) > mp4MaxSegmentBytes {
		return nil, archiveCipherLimit
	}
	if len(data) == 0 || len(data)%aes.BlockSize != 0 {
		return nil, archiveCipher
	}
	iv := key.iv
	if !key.explicit {
		binary.BigEndian.PutUint64(iv[8:], uint64(sequence))
	}
	block, err := aes.NewCipher(secret)
	if err != nil {
		return nil, archiveKeySize
	}
	out := make([]byte, len(data))
	cipher.NewCBCDecrypter(block, iv[:]).CryptBlocks(out, data)
	padding := int(out[len(out)-1])
	valid := subtle.ConstantTimeLessOrEq(1, padding) & subtle.ConstantTimeLessOrEq(padding, aes.BlockSize)
	for i := range aes.BlockSize {
		last := out[len(out)-1-i]
		inPadding := subtle.ConstantTimeLessOrEq(i+1, padding)
		valid &= subtle.ConstantTimeSelect(inPadding, subtle.ConstantTimeByteEq(last, byte(padding)), 1)
	}
	if valid == 0 {
		clear(out)
		return nil, archiveCipher
	}
	return out[:len(out)-padding], nil
}

func archiveLines(text string) ([]string, error) {
	if len(text) > MaxManifest {
		return nil, archiveMalformed
	}
	lines := splitLines(text)
	if jsstring.Trim(strings.TrimPrefix(lines[0], "\ufeff")) != "#EXTM3U" {
		return nil, archiveMalformed
	}
	for i := range lines {
		lines[i] = jsstring.Trim(lines[i])
	}
	return lines[1:], nil
}

func providerMasterTag(tag string) bool {
	return slices.Contains([]string{"#EXT-X-STREAM-INF", "#EXT-X-MEDIA", "#EXT-X-I-FRAME-STREAM-INF"}, tag)
}

func providerIsMaster(text string) bool {
	for _, line := range splitLines(text) {
		tag, _, _ := strings.Cut(jsstring.Trim(line), ":")
		if providerMasterTag(tag) {
			return true
		}
	}
	return false
}

func parseProviderMedia(text string, base *url.URL) (providerPlaylist, error) {
	lines, err := archiveLines(text)
	if err != nil {
		return providerPlaylist{}, err
	}
	var playlist providerPlaylist
	var epochs, minimumVersion int64
	var key providerKey
	var init providerMap
	var pending float64
	var pendingEpoch bool
	once := map[string]bool{}
	metadata := 0
	for _, line := range lines {
		switch {
		case line == "":
			continue
		case !strings.HasPrefix(line, "#"):
			if pending == 0 || len(playlist.segments) >= 64 {
				return providerPlaylist{}, archiveMalformed
			}
			uri, err := archiveURL(line, base)
			if err != nil {
				return providerPlaylist{}, err
			}
			playlist.segments = append(playlist.segments, providerSegment{
				seq: playlist.sequence + int64(len(playlist.segments)), epoch: playlist.discontinuity + epochs,
				uri: uri, duration: pending, key: key, init: init,
			})
			pending, pendingEpoch = 0, false
			continue
		case !strings.HasPrefix(line, "#EXT"):
			continue
		}
		metadata += jsstring.Length(line)
		if metadata > archiveMetadataLimit {
			return providerPlaylist{}, archiveMalformed
		}
		tag, value, _ := strings.Cut(line, ":")
		switch tag {
		case "#EXT-X-VERSION", "#EXT-X-TARGETDURATION", "#EXT-X-MEDIA-SEQUENCE", "#EXT-X-DISCONTINUITY-SEQUENCE":
			if once[tag] {
				return providerPlaylist{}, archiveMalformed
			}
			once[tag] = true
			n, ok := hlsInteger(value)
			switch tag {
			case "#EXT-X-VERSION":
				if !ok || n < 1 || n > 7 {
					return providerPlaylist{}, archiveUnknownTags
				}
				playlist.version = n
			case "#EXT-X-TARGETDURATION":
				if !ok {
					return providerPlaylist{}, archiveMalformed
				}
				if n < 1 || n > 6 {
					return providerPlaylist{}, archiveDuration
				}
				playlist.target = n
			case "#EXT-X-MEDIA-SEQUENCE":
				if !ok || len(playlist.segments) > 0 || pending != 0 {
					return providerPlaylist{}, archiveMalformed
				}
				playlist.sequence = n
			case "#EXT-X-DISCONTINUITY-SEQUENCE":
				if !ok || len(playlist.segments) > 0 || pending != 0 || epochs != 0 {
					return providerPlaylist{}, archiveMalformed
				}
				playlist.discontinuity = n
			}
		case "#EXT-X-DISCONTINUITY":
			epochs++
			if line != tag || epochs > 64 {
				return providerPlaylist{}, archiveMalformed
			}
			pendingEpoch = true
		case "#EXTINF":
			duration, title, _ := strings.Cut(value, ",")
			if pending != 0 || !hlsDuration.MatchString(duration) || jsstring.Length(title) > 1024 || strings.ContainsAny(title, "\r\n\u2028\u2029") {
				return providerPlaylist{}, archiveMalformed
			}
			pending, err = strconv.ParseFloat(duration, 64)
			if err != nil || pending <= 0 {
				return providerPlaylist{}, archiveMalformed
			}
		case "#EXT-X-PLAYLIST-TYPE":
			if value != "EVENT" {
				return providerPlaylist{}, archiveEnded
			}
			playlist.event = true
		case "#EXT-X-ENDLIST":
			return providerPlaylist{}, archiveEnded
		case "#EXT-X-INDEPENDENT-SEGMENTS":
			playlist.independent = true
		case "#EXT-X-PROGRAM-DATE-TIME":
			if jsstring.Length(value) > 64 {
				return providerPlaylist{}, archiveMalformed
			}
		case "#EXT-X-ALLOW-CACHE":
		case "#EXT-X-BITRATE":
			if _, ok := hlsInteger(value); !ok {
				return providerPlaylist{}, archiveMalformed
			}
		case "#EXT-X-KEY":
			key, err = providerKeyDeclaration(value, base)
			if err != nil {
				return providerPlaylist{}, err
			}
			minimumVersion = max(minimumVersion, key.version)
		case "#EXT-X-SESSION-KEY":
			return providerPlaylist{}, archiveEncrypted
		case "#EXT-X-MAP":
			attributes := media.AttributeList(value)
			if attributes == nil {
				return providerPlaylist{}, archiveFMP4
			}
			if _, ok := attributes.Get("BYTERANGE"); ok {
				return providerPlaylist{}, archiveRanges
			}
			raw, _ := attributes.Get("URI")
			if !hlsMapAttribute.MatchString(value) || hlsControls.MatchString(raw) {
				return providerPlaylist{}, archiveFMP4
			}
			if key.uri != "" && !key.explicit {
				return providerPlaylist{}, archiveMapIV
			}
			uri, err := archiveURL(raw, base)
			if err != nil {
				return providerPlaylist{}, err
			}
			init = providerMap{uri: uri, key: key}
		case "#EXT-X-BYTERANGE":
			return providerPlaylist{}, archiveRanges
		case "#EXT-X-PART", "#EXT-X-PART-INF", "#EXT-X-SERVER-CONTROL", "#EXT-X-SKIP", "#EXT-X-PRELOAD-HINT", "#EXT-X-RENDITION-REPORT":
			return providerPlaylist{}, archiveLowLatency
		case "#EXT-X-GAP":
			return providerPlaylist{}, archiveGaps
		case "#EXT-X-STREAM-INF", "#EXT-X-MEDIA", "#EXT-X-I-FRAME-STREAM-INF", "#EXT-X-I-FRAMES-ONLY":
			return providerPlaylist{}, archiveTopology
		default:
			return providerPlaylist{}, archiveUnknownTags
		}
	}
	if pending != 0 || pendingEpoch || playlist.target == 0 || len(playlist.segments) == 0 || max(1, playlist.version) < minimumVersion {
		return providerPlaylist{}, archiveMalformed
	}
	mapped := playlist.segments[0].init.uri != ""
	for _, segment := range playlist.segments {
		if (segment.init.uri != "") != mapped || mapped && playlist.version < 6 {
			return providerPlaylist{}, archiveFMP4
		}
		if math.Floor(segment.duration+0.5) > float64(playlist.target) {
			return providerPlaylist{}, archiveMalformed
		}
	}
	return playlist, nil
}

type providerMaster struct {
	uri, attributes string
	version         int64
	independent     bool
}

func (m providerMaster) playlist() string {
	if m.uri == "" {
		return ""
	}
	var text strings.Builder
	text.WriteString("#EXTM3U\n")
	if m.version != 0 {
		fmt.Fprintf(&text, "#EXT-X-VERSION:%d\n", m.version)
	}
	if m.independent {
		text.WriteString("#EXT-X-INDEPENDENT-SEGMENTS\n")
	}
	text.WriteString("#EXT-X-STREAM-INF:" + m.attributes + "\nstream0.m3u8\n")
	return text.String()
}

func parseProviderMaster(text string, base *url.URL) (providerMaster, error) {
	masters, err := parseProviderMasters(text, base, 1)
	if err != nil {
		return providerMaster{}, err
	}
	return masters[0], nil
}

func parseProviderMasters(text string, base *url.URL, limit int) ([]providerMaster, error) {
	lines, err := archiveLines(text)
	if err != nil {
		return nil, err
	}
	var version int64
	var independent bool
	var masters []providerMaster
	var pending string
	havePending := false
	metadata := 0
	for _, line := range lines {
		switch {
		case line == "":
			continue
		case !strings.HasPrefix(line, "#"):
			if !havePending {
				return nil, archiveMalformed
			}
			uri, err := archiveURL(line, base)
			if err != nil {
				return nil, err
			}
			for _, master := range masters {
				if master.uri == uri {
					return nil, archiveTopology
				}
			}
			masters = append(masters, providerMaster{uri: uri, attributes: pending})
			havePending = false
			continue
		case !strings.HasPrefix(line, "#EXT"):
			continue
		}
		metadata += jsstring.Length(line)
		if metadata > archiveMetadataLimit {
			return nil, archiveMalformed
		}
		tag, value, _ := strings.Cut(line, ":")
		switch tag {
		case "#EXT-X-VERSION":
			if version != 0 {
				return nil, archiveMalformed
			}
			n, ok := hlsInteger(value)
			if !ok || n < 1 || n > 7 {
				return nil, archiveUnknownTags
			}
			version = n
		case "#EXT-X-INDEPENDENT-SEGMENTS":
			independent = true
		case "#EXT-X-STREAM-INF":
			if havePending || len(masters) >= limit {
				return nil, archiveTopology
			}
			pending, havePending = value, true
		case "#EXT-X-MEDIA", "#EXT-X-I-FRAME-STREAM-INF":
			return nil, archiveTopology
		case "#EXT-X-SESSION-KEY":
			return nil, archiveEncrypted
		default:
			return nil, archiveUnknownTags
		}
	}
	if havePending || len(masters) == 0 {
		return nil, archiveMalformed
	}
	for i := range masters {
		masters[i].version, masters[i].independent = version, independent
		if err := masters[i].checkAttributes(); err != nil {
			return nil, err
		}
	}
	return masters, nil
}

func (master providerMaster) checkAttributes() error {
	attributes := media.AttributeList(master.attributes)
	if attributes == nil {
		return archiveMalformed
	}
	keys := []string{"BANDWIDTH", "AVERAGE-BANDWIDTH", "CODECS", "RESOLUTION", "FRAME-RATE", "PROGRAM-ID",
		"CLOSED-CAPTIONS", "VIDEO-RANGE", "HDCP-LEVEL", "SCORE", "STABLE-VARIANT-ID"}
	for _, k := range attributes.Keys() {
		if !slices.Contains(keys, k) {
			return archiveTopology
		}
	}
	bandwidth, _ := attributes.Get("BANDWIDTH")
	if _, ok := hlsInteger(bandwidth); !ok {
		return archiveMalformed
	}
	if value, ok := attributes.Get("CLOSED-CAPTIONS"); ok && value != "NONE" {
		return archiveTopology
	}
	if value, ok := attributes.Get("VIDEO-RANGE"); ok && value != "SDR" {
		return archiveFormat
	}
	if value, ok := attributes.Get("HDCP-LEVEL"); ok && value != "NONE" {
		return archiveEncrypted
	}
	return nil
}

func (m providerMaster) verify(width, height int, codec string, fps float64) error {
	if m.uri == "" {
		return nil
	}
	attrs := media.AttributeList(m.attributes)
	if value, ok := attrs.Get("RESOLUTION"); ok && value != fmt.Sprintf("%dx%d", width, height) {
		return archiveUntruthful
	}
	if value, ok := attrs.Get("CODECS"); ok {
		codecs := strings.Split(strings.ToLower(value), ",")
		for i := range codecs {
			codecs[i] = jsstring.Trim(codecs[i])
		}
		if len(codecs) != 2 || !slices.Contains(codecs, codec) || !slices.Contains(codecs, "mp4a.40.2") {
			return archiveUntruthful
		}
	}
	if value, ok := attrs.Get("FRAME-RATE"); ok {
		rate, err := strconv.ParseFloat(value, 64)
		if err != nil || math.IsInf(rate, 0) || math.IsNaN(rate) || math.Abs(rate-fps)/fps > 0.01 {
			return archiveUntruthful
		}
	}
	return nil
}
