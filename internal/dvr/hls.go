package dvr

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"

	"lantern/internal/api"
	"lantern/internal/jsdate"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const MaxPlaylist = 4_000_000
const maxSafeInteger = 1<<53 - 1

var (
	attributePattern = regexp.MustCompile(`([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))`)
	rangePattern     = regexp.MustCompile(`^(\d+)(?:@(\d+))?$`)
	vectorPattern    = regexp.MustCompile(`^0x[\da-fA-F]{1,32}$`)
	literalPattern   = regexp.MustCompile(`^\d+(?:\.\d+)?$|^\d+x\d+$|^(?:YES|NO|NONE|AUDIO|SUBTITLES|VIDEO)$`)
	masterAttributes = nameSet("TYPE GROUP-ID NAME LANGUAGE CHANNELS CHARACTERISTICS DEFAULT AUTOSELECT FORCED BANDWIDTH AVERAGE-BANDWIDTH CODECS RESOLUTION FRAME-RATE AUDIO SUBTITLES CLOSED-CAPTIONS VIDEO-RANGE")
	quotedAttributes = nameSet("GROUP-ID NAME LANGUAGE CHANNELS CHARACTERISTICS CODECS AUDIO SUBTITLES CLOSED-CAPTIONS")
)

type Track struct {
	URI        string
	Kind       string
	Attributes *jsjson.Object
}

type Range struct {
	Length int64 `json:"length"`
	Offset int64 `json:"offset"`
}

type Resource struct {
	URI   string
	Range *Range
}

type Key struct {
	URI string
	IV  string
}

type Part struct {
	Resource
	Sequence      int64
	Duration      float64
	At            *float64
	Discontinuity bool
	Map           *Resource
	Key           *Key
}

func nameSet(names string) map[string]bool {
	set := map[string]bool{}
	for _, name := range strings.Fields(names) {
		set[name] = true
	}
	return set
}

func attributes(line string) *jsjson.Object {
	out := jsjson.NewObject()
	for _, match := range attributePattern.FindAllStringSubmatch(line, -1) {
		out.Set(match[1], match[2]+match[3])
	}
	return out
}

func attr(a *jsjson.Object, name string) string {
	value, _ := a.Get(name)
	text, _ := value.(string)
	return text
}

func playlistLines(text string) ([]string, bool) {
	if !strings.HasPrefix(jsstring.Trim(text), "#EXTM3U") || len(utf16.Encode([]rune(text))) > MaxPlaylist {
		return nil, false
	}
	return strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n"), true
}

func Tracks(text, root string) ([]Track, error) {
	lines, valid := playlistLines(text)
	if !valid {
		return nil, api.Fail(502, "The recording source returned an invalid playlist.")
	}
	var tracks []Track
	for i, line := range lines {
		var track Track
		var attrs *jsjson.Object
		switch {
		case strings.HasPrefix(line, "#EXT-X-STREAM-INF:"):
			attrs = attributes(line)
			if i+1 == len(lines) {
				return nil, api.Fail(502, "Invalid recording variant.")
			}
			uri := jsstring.Trim(lines[i+1])
			if uri == "" || strings.HasPrefix(uri, "#") {
				return nil, api.Fail(502, "Invalid recording variant.")
			}
			track = Track{URI: uri, Kind: "video"}
		case strings.HasPrefix(line, "#EXT-X-MEDIA:"):
			attrs = attributes(line)
			uri, kind := attr(attrs, "URI"), attr(attrs, "TYPE")
			if uri == "" || kind != "AUDIO" && kind != "SUBTITLES" {
				continue
			}
			track = Track{URI: uri, Kind: "audio"}
			if kind == "SUBTITLES" {
				track.Kind = "subtitle"
			}
		default:
			continue
		}
		track.Attributes = jsjson.NewObject()
		for _, key := range attrs.Keys() {
			if masterAttributes[key] {
				track.Attributes.Set(key, attr(attrs, key))
			}
		}
		tracks = append(tracks, track)
	}
	if len(tracks) > 24 {
		return nil, api.Fail(502, "This recording has too many HLS tracks.")
	}
	if len(tracks) == 0 {
		a := jsjson.NewObject()
		a.Set("BANDWIDTH", "10000000")
		tracks = append(tracks, Track{URI: root, Kind: "video", Attributes: a})
	}
	return tracks, nil
}

func TrackID(recording string, index int) string {
	return recording + "-" + strconv.Itoa(index)
}

func Master(recording string, tracks []Track) string {
	var master strings.Builder
	master.WriteString("#EXTM3U\n#EXT-X-VERSION:7\n")
	for index, track := range tracks {
		var attrs []string
		for _, key := range track.Attributes.Keys() {
			value := attr(track.Attributes, key)
			quoted := quotedAttributes[key] && !(key == "CLOSED-CAPTIONS" && value == "NONE")
			if quoted || !literalPattern.MatchString(value) {
				encoded, _ := jsjson.Marshal(value)
				value = string(encoded)
			}
			attrs = append(attrs, key+"="+value)
		}
		uri := "track/" + TrackID(recording, index)
		text := strings.Join(attrs, ",")
		if track.Kind == "video" {
			master.WriteString("#EXT-X-STREAM-INF:" + text + "\n" + uri + "\n")
		} else {
			master.WriteString("#EXT-X-MEDIA:" + text + `,URI="` + uri + "\"\n")
		}
	}
	return master.String()
}

func byteRange(value string, prior int64) (*Range, error) {
	if value == "" {
		return nil, nil
	}
	match := rangePattern.FindStringSubmatch(value)
	if match == nil {
		return nil, api.Fail(502, "Invalid HLS byte range.")
	}
	length, err := strconv.ParseInt(match[1], 10, 64)
	if err != nil || length < 1 || length > 24*1048576 {
		return nil, api.Fail(502, "Invalid HLS byte range.")
	}
	offset := prior
	if match[2] != "" {
		offset, err = strconv.ParseInt(match[2], 10, 64)
	}
	if err != nil || offset < 0 || offset > maxSafeInteger {
		return nil, api.Fail(502, "Invalid HLS byte range.")
	}
	return &Range{Length: length, Offset: offset}, nil
}

func parseKey(line string) (*Key, error) {
	a := attributes(line)
	method, format, uri, iv := attr(a, "METHOD"), attr(a, "KEYFORMAT"), attr(a, "URI"), attr(a, "IV")
	if method == "NONE" {
		return nil, nil
	}
	if method != "AES-128" || format != "" && format != "identity" || uri == "" {
		return nil, api.Fail(502, "This recording uses an unsupported encryption method.")
	}
	if iv != "" && !vectorPattern.MatchString(iv) {
		return nil, api.Fail(502, "Invalid HLS initialization vector.")
	}
	return &Key{URI: uri, IV: iv}, nil
}

func parseMap(line string) (*Resource, error) {
	a := attributes(line)
	uri := attr(a, "URI")
	if uri == "" {
		return nil, api.Fail(502, "Invalid HLS initialization fragment.")
	}
	r, err := byteRange(attr(a, "BYTERANGE"), 0)
	return &Resource{URI: uri, Range: r}, err
}

type mediaPlaylist struct {
	parts       []Part
	part        Part
	sequence    float64
	durationSet bool
	span        string
	previousURI string
	previousEnd int64
}

var compactProgrammeZone = regexp.MustCompile(`[+-][0-9]{4}$`)

func programmeTime(value string) (float64, bool) {
	if zone := compactProgrammeZone.FindStringIndex(value); zone != nil {
		separator := zone[0] + 3
		value = value[:separator] + ":" + value[separator:]
	}
	return jsdate.Parse(value)
}

func Parts(text string) ([]Part, bool, error) {
	lines, valid := playlistLines(text)
	if !valid {
		return nil, false, api.Fail(502, "Invalid recording media playlist.")
	}
	var playlist mediaPlaylist
	for _, raw := range lines {
		if err := playlist.line(jsstring.Trim(raw)); err != nil {
			return nil, false, err
		}
	}
	return playlist.parts, strings.Contains(text, "#EXT-X-ENDLIST"), nil
}

func (p *mediaPlaylist) line(line string) error {
	tag, value, tagged := strings.Cut(line, ":")
	if !tagged && tag != "#EXT-X-DISCONTINUITY" {
		tag = ""
	}
	switch tag {
	case "#EXT-X-MEDIA-SEQUENCE":
		sequence, _, _ := strings.Cut(value, ":")
		p.sequence = api.Number(sequence)
	case "#EXTINF":
		duration, _, _ := strings.Cut(value, ",")
		p.part.Duration = api.Number(duration)
		if !(p.part.Duration > 0 && p.part.Duration <= 3600) {
			return api.Fail(502, "Invalid HLS fragment duration.")
		}
		p.durationSet = true
	case "#EXT-X-PROGRAM-DATE-TIME":
		at, ok := programmeTime(value)
		if !ok {
			return api.Fail(502, "Invalid HLS programme time.")
		}
		p.part.At = &at
	case "#EXT-X-DISCONTINUITY":
		p.part.Discontinuity = p.part.Discontinuity || line == tag
	case "#EXT-X-BYTERANGE":
		p.span = value
	case "#EXT-X-MAP":
		var err error
		p.part.Map, err = parseMap(line)
		return err
	case "#EXT-X-KEY":
		var err error
		p.part.Key, err = parseKey(line)
		return err
	default:
		if line != "" && !strings.HasPrefix(line, "#") {
			return p.fragment(line)
		}
	}
	return nil
}

func (p *mediaPlaylist) fragment(uri string) error {
	if !p.durationSet {
		return api.Fail(502, "A recording fragment has no duration.")
	}
	if math.Trunc(p.sequence) != p.sequence || p.sequence < 0 || p.sequence > maxSafeInteger {
		return api.Fail(502, "Invalid HLS media sequence.")
	}
	var previous int64
	if p.previousURI == uri {
		previous = p.previousEnd
	}
	position, err := byteRange(p.span, previous)
	if err != nil {
		return err
	}
	if p.span != "" && !strings.Contains(p.span, "@") && p.previousURI != uri {
		return api.Fail(502, "An implicit HLS byte range has no previous resource.")
	}
	part := p.part
	part.Resource = Resource{URI: uri, Range: position}
	part.Sequence = int64(p.sequence)
	if part.Key != nil && part.Key.IV == "" {
		hex := strconv.FormatInt(part.Sequence, 16)
		part.Key = &Key{URI: part.Key.URI, IV: "0x" + strings.Repeat("0", 32-len(hex)) + hex}
	}
	p.parts = append(p.parts, part)
	if len(p.parts) > 10000 {
		return api.Fail(502, "This recording playlist exceeds its fragment limit.")
	}
	if part.At != nil {
		next := *part.At + part.Duration*1000
		p.part.At = &next
	}
	p.sequence++
	p.durationSet, p.part.Discontinuity, p.span = false, false, ""
	p.previousURI, p.previousEnd = uri, 0
	if position != nil {
		p.previousEnd = position.Offset + position.Length
	}
	return nil
}
