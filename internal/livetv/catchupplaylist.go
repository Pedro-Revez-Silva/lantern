package livetv

import (
	"math"
	"regexp"
	"strconv"
	"strings"

	"lantern/internal/jsdate"
	"lantern/internal/media"
)

const (
	MaxCatchupSegments    = 20000
	MaxCatchupProgrammeMS = 8 * 3600000
	CatchupSlackMS        = 10 * 60000
)

type CatchupProblem string

func (e CatchupProblem) Error() string { return string(e) }

const (
	catchupEncrypted  CatchupProblem = "This archive uses encryption, which catch-up does not support yet."
	catchupDRM        CatchupProblem = "This archive declares DRM or protected output, which Lantern does not support."
	catchupFMP4       CatchupProblem = "This archive uses fragmented-MP4 media, which catch-up does not support yet."
	catchupByteRange  CatchupProblem = "This archive uses byte-range segments, which catch-up does not support yet."
	catchupLLHLS      CatchupProblem = "This archive uses low-latency HLS features, which catch-up does not support."
	catchupGap        CatchupProblem = "This archive declares missing media, so Lantern will not play it."
	catchupLive       CatchupProblem = "This archive is not a finished programme playlist, so Lantern cannot play it as catch-up."
	catchupRenditions CatchupProblem = "This archive offers alternate audio, subtitle or caption renditions, which catch-up does not support yet."
	catchupTags       CatchupProblem = "This archive playlist uses features Lantern does not support yet."
	CatchupMalformed  CatchupProblem = "The provider returned an invalid archive playlist."
	CatchupSize       CatchupProblem = "The archive playlist is too large for catch-up."
	CatchupLength     CatchupProblem = "The archive is much longer than this programme, so Lantern will not play it."
	CatchupAlignment  CatchupProblem = "This archive could not be shown to stay within this programme’s times, so it cannot play on profiles with content limits."
	CatchupMediaType  CatchupProblem = "The archive returned media Lantern cannot play. Catch-up supports MPEG-TS segments only."
	CatchupCap        CatchupProblem = "This archive offers no version within the selected quality cap."
)

type CatchupArchiveSegment struct {
	URI           string
	Duration      float64
	Discontinuity bool
	At            *float64
}

type CatchupMedia struct {
	Segments      []CatchupArchiveSegment
	Total, Target float64
}

type CatchupVariant struct {
	Attributes, URI string
	Height          *int
}

var (
	catchupTag             = regexp.MustCompile(`^#(EXT[A-Z0-9-]*)`)
	catchupBandwidth       = regexp.MustCompile(`^[0-9]+$`)
	catchupResolutionTag   = regexp.MustCompile(`^([0-9]{1,5})x([0-9]{1,5})$`)
	catchupSegmentDuration = regexp.MustCompile(`^[0-9]+(?:\.[0-9]+)?$`)
	catchupSegmentDate     = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})$`)
)

func ParseCatchupRoot(text string) ([]CatchupVariant, CatchupMedia, error) {
	lines, err := archiveLines(text)
	if err != nil {
		if len(text) > MaxManifest {
			err = CatchupSize
		} else {
			err = CatchupMalformed
		}
		return nil, CatchupMedia{}, err
	}
	for _, line := range lines {
		if catchupTag.FindString(line) == "#EXT-X-STREAM-INF" {
			variants, err := parseCatchupMaster(lines)
			return variants, CatchupMedia{}, err
		}
	}
	m, err := parseCatchupMedia(lines)
	return nil, m, err
}

func parseCatchupMaster(lines []string) ([]CatchupVariant, error) {
	var variants []CatchupVariant
	var pending *CatchupVariant
	for _, line := range lines {
		switch {
		case line == "":
			continue
		case !strings.HasPrefix(line, "#"):
			if pending == nil {
				return nil, CatchupMalformed
			}
			pending.URI = line
			variants = append(variants, *pending)
			pending = nil
			if len(variants) > 6 {
				return nil, catchupTags
			}
			continue
		}
		tag := catchupTag.FindString(line)
		if tag == "" {
			continue
		}
		if pending != nil {
			return nil, CatchupMalformed
		}
		switch tag {
		case "#EXT-X-VERSION", "#EXT-X-INDEPENDENT-SEGMENTS", "#EXT-X-I-FRAME-STREAM-INF", "#EXT-X-SESSION-DATA":
		case "#EXT-X-SESSION-KEY":
			return nil, catchupDRM
		case "#EXT-X-MEDIA":
			return nil, catchupRenditions
		case "#EXT-X-STREAM-INF":
			raw := strings.TrimPrefix(line, "#EXT-X-STREAM-INF:")
			variant, err := parseCatchupVariant(raw)
			if err != nil {
				return nil, err
			}
			pending = &variant
		default:
			if tag == "#EXTINF" || strings.HasPrefix(tag, "#EXT-X-") {
				return nil, catchupTags
			}
		}
	}
	if pending != nil || len(variants) == 0 {
		return nil, CatchupMalformed
	}
	return variants, nil
}

func parseCatchupVariant(raw string) (CatchupVariant, error) {
	attributes := media.AttributeList(raw)
	bw, _ := attributes.Get("BANDWIDTH")
	if attributes == nil || !catchupBandwidth.MatchString(bw) {
		return CatchupVariant{}, CatchupMalformed
	}
	for _, key := range attributes.Keys() {
		value, _ := attributes.Get(key)
		switch key {
		case "AUDIO", "SUBTITLES", "VIDEO":
			return CatchupVariant{}, catchupRenditions
		case "CLOSED-CAPTIONS":
			if value != "NONE" {
				return CatchupVariant{}, catchupRenditions
			}
		case "HDCP-LEVEL":
			if value != "NONE" {
				return CatchupVariant{}, catchupDRM
			}
		case "VIDEO-RANGE":
			if value != "SDR" {
				return CatchupVariant{}, catchupTags
			}
		case "STABLE-VARIANT-ID", "PATHWAY-ID":
			return CatchupVariant{}, catchupTags
		}
	}
	result := CatchupVariant{Attributes: raw}
	if raw, _ := attributes.Get("RESOLUTION"); raw != "" {
		match := catchupResolutionTag.FindStringSubmatch(raw)
		if match == nil {
			return CatchupVariant{}, CatchupMalformed
		}
		height, _ := strconv.Atoi(match[2])
		result.Height = &height
	}
	return result, nil
}

func ParseCatchupMedia(text string) (CatchupMedia, error) {
	lines, err := archiveLines(text)
	if err != nil {
		if len(text) > MaxManifest {
			return CatchupMedia{}, CatchupSize
		}
		return CatchupMedia{}, CatchupMalformed
	}
	return parseCatchupMedia(lines)
}

func parseCatchupMedia(lines []string) (CatchupMedia, error) {
	var result CatchupMedia
	var next CatchupArchiveSegment
	var ended bool
	for _, line := range lines {
		if line == "" {
			continue
		}
		if ended {
			return CatchupMedia{}, CatchupMalformed
		}
		if !strings.HasPrefix(line, "#") {
			if next.Duration == 0 {
				return CatchupMedia{}, CatchupMalformed
			}
			next.URI = line
			result.Segments = append(result.Segments, next)
			if len(result.Segments) > MaxCatchupSegments {
				return CatchupMedia{}, CatchupSize
			}
			result.Total += next.Duration
			result.Target = max(result.Target, next.Duration)
			next = CatchupArchiveSegment{}
			continue
		}
		tag := catchupTag.FindString(line)
		if tag == "" {
			continue
		}
		value := ""
		if len(line) > len(tag) {
			value = line[len(tag)+1:]
		}
		switch tag {
		case "#EXT-X-VERSION":
			if len(value) != 1 || value[0] < '1' || value[0] > '7' {
				return CatchupMedia{}, CatchupMalformed
			}
		case "#EXT-X-TARGETDURATION":
			if n, ok := hlsInteger(value); !ok || len(value) > 2 || n == 0 {
				return CatchupMedia{}, CatchupMalformed
			}
		case "#EXT-X-MEDIA-SEQUENCE", "#EXT-X-DISCONTINUITY-SEQUENCE":
			if _, ok := hlsInteger(value); !ok || len(value) > 10 {
				return CatchupMedia{}, CatchupMalformed
			}
		case "#EXT-X-PLAYLIST-TYPE":
			if value != "EVENT" && value != "VOD" {
				return CatchupMedia{}, CatchupMalformed
			}
		case "#EXT-X-INDEPENDENT-SEGMENTS", "#EXT-X-ALLOW-CACHE":
		case "#EXTINF":
			token, title, _ := strings.Cut(value, ",")
			duration, err := strconv.ParseFloat(token, 64)
			if next.Duration != 0 || err != nil || duration <= 0 || duration > 60 ||
				!catchupSegmentDuration.MatchString(token) || strings.ContainsAny(title, "\r\n\u2028\u2029") {
				return CatchupMedia{}, CatchupMalformed
			}
			next.Duration = duration
		case "#EXT-X-DISCONTINUITY":
			next.Discontinuity = true
		case "#EXT-X-PROGRAM-DATE-TIME":
			now, known := jsdate.Parse(value)
			if !catchupSegmentDate.MatchString(value) || !known || math.IsNaN(now) || !validCatchupDay(value) {
				return CatchupMedia{}, CatchupMalformed
			}
			next.At = &now
		case "#EXT-X-ENDLIST":
			ended = true
		case "#EXT-X-KEY":
			if value != "METHOD=NONE" {
				return CatchupMedia{}, catchupEncrypted
			}
		case "#EXT-X-SESSION-KEY":
			return CatchupMedia{}, catchupDRM
		case "#EXT-X-MAP":
			return CatchupMedia{}, catchupFMP4
		case "#EXT-X-BYTERANGE":
			return CatchupMedia{}, catchupByteRange
		case "#EXT-X-PART", "#EXT-X-PART-INF", "#EXT-X-SERVER-CONTROL", "#EXT-X-PRELOAD-HINT", "#EXT-X-SKIP", "#EXT-X-RENDITION-REPORT":
			return CatchupMedia{}, catchupLLHLS
		case "#EXT-X-GAP":
			return CatchupMedia{}, catchupGap
		case "#EXT-X-STREAM-INF", "#EXT-X-MEDIA", "#EXT-X-I-FRAME-STREAM-INF":
			return CatchupMedia{}, CatchupMalformed
		default:
			return CatchupMedia{}, catchupTags
		}
	}
	if next.Duration != 0 {
		return CatchupMedia{}, CatchupMalformed
	}
	if !ended {
		return CatchupMedia{}, catchupLive
	}
	if len(result.Segments) == 0 {
		return CatchupMedia{}, CatchupMalformed
	}
	if result.Total*1000 > MaxCatchupProgrammeMS+CatchupSlackMS {
		return CatchupMedia{}, CatchupLength
	}
	return result, nil
}

func validCatchupDay(value string) bool {
	y, _ := strconv.Atoi(value[:4])
	month, _ := strconv.Atoi(value[5:7])
	day, _ := strconv.Atoi(value[8:10])
	if month < 1 || month > 12 || day < 1 {
		return false
	}
	lengths := [...]int{31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
	if y%4 == 0 && (y%100 != 0 || y%400 == 0) {
		lengths[1] = 29
	}
	return day <= lengths[month-1]
}

func (m CatchupMedia) Within(start, end int64) bool {
	var clock float64
	for i, s := range m.Segments {
		if s.At != nil {
			clock = *s.At
		} else if i == 0 || s.Discontinuity {
			return false
		}
		last := clock + s.Duration*1000
		if clock < float64(start)-1 || last > float64(end)+1 {
			return false
		}
		clock = last
	}
	return true
}
