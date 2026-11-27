package vod

import (
	"math"
	"strings"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
	"lantern/internal/jsunicode"
)

var languageCodes = map[string]string{"eng": "en", "por": "pt", "spa": "es", "fra": "fr", "fre": "fr", "deu": "de", "ger": "de", "jpn": "ja", "kor": "ko", "zho": "zh", "chi": "zh", "ita": "it", "rus": "ru"}

var textCodecs = map[string]bool{"subrip": true, "ass": true, "ssa": true, "webvtt": true, "mov_text": true, "text": true}

type Track struct {
	ID        string
	Index     any
	HasIndex  bool
	Language  string
	Label     string
	Role      string
	Codec     any
	HasCodec  bool
	Supported bool
}

func (t Track) Value() *jsjson.Object {
	o := jsjson.NewObject()
	o.Set("id", t.ID)
	if t.HasIndex {
		o.Set("index", t.Index)
	}
	o.Set("language", t.Language)
	o.Set("label", t.Label)
	o.Set("role", t.Role)
	if t.HasCodec {
		o.Set("codec", t.Codec)
	}
	o.Set("supported", t.Supported)
	return o
}

func Language(value any) string {
	if !Truthy(value) {
		value = "und"
	}
	text := strings.ReplaceAll(JSString(value), "_", "-")
	if code, ok := languageCodes[jsunicode.ToLower(text)]; ok {
		return code
	}
	return text
}

func sliceUnits(text string, limit int) string {
	units := jsstring.Units(text)
	if len(units) <= limit {
		return text
	}
	return jsstring.FromUnits(units[:limit])
}

func Tracks(streams []any, kind string) []Track {
	var out []Track
	for _, s := range streams {
		codecType, present := field(s, "codec_type")
		if !strictlyEqual(codecType, present, kind, true) {
			continue
		}
		disposition := optional(s, "disposition")
		role := "main"
		if Truthy(optional(disposition, "comment")) {
			role = "commentary"
		} else if Truthy(optional(disposition, "visual_impaired")) {
			role = "description"
		}
		lang := Language(optional(optional(s, "tags"), "language"))
		index, indexPresent := field(s, "index")
		codec, codecPresent := field(s, "codec_name")
		label := optional(optional(s, "tags"), "title")
		if !Truthy(label) {
			text := jsunicode.ToUpper(lang) + " · " + jsString(codec, codecPresent)
			if channels := optional(s, "channels"); Truthy(channels) {
				text += " · " + JSString(channels) + " channels"
			}
			label = text
		}
		codecText, isText := codec.(string)
		out = append(out, Track{ID: "embedded-" + jsString(index, indexPresent), Index: index, HasIndex: indexPresent, Language: lang, Label: sliceUnits(JSString(label), 150), Role: role, Codec: codec, HasCodec: codecPresent, Supported: kind == "audio" || (isText && textCodecs[codecText])})
	}
	return out
}

type Size struct {
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

var ErrNoDimensions = &Failure{409, "This video has no usable dimensions."}

func Dimensions(video any) (Size, error) {
	aspect := optional(video, "sample_aspect_ratio")
	if !Truthy(aspect) {
		aspect = "1:1"
	}
	parts := strings.Split(JSString(aspect), ":")
	sar := make([]float64, len(parts))
	for i, part := range parts {
		sar[i] = api.Number(part)
	}
	ratio := 1.0
	if at(sar, 0) > 0 && at(sar, 1) > 0 {
		ratio = sar[0] / sar[1]
	}
	width := api.Number(optional(video, "width")) * ratio
	height := api.Number(optional(video, "height"))
	var rotation any
	if list, ok := optional(video, "side_data_list").([]any); ok {
		for _, entry := range list {
			if value := optional(entry, "rotation"); value != nil {
				rotation = value
				break
			}
		}
	}
	if !Truthy(rotation) {
		rotation = optional(optional(video, "tags"), "rotate")
	}
	if !Truthy(rotation) {
		rotation = 0.0
	}
	turned := api.Number(rotation)
	if math.Mod(math.Abs(turned), 180) == 90 {
		width, height = height, width
	}
	if !(width > 0 && height > 0) {
		return Size{}, ErrNoDimensions
	}
	return Size{Width: Round(width), Height: Round(height)}, nil
}

func ResolutionHeight(width, height float64) float64 {
	wide, short := math.Max(width, height), math.Min(width, height)
	switch {
	case wide >= 3800 || short >= 2100:
		return 2160
	case wide >= 2500 || short >= 1400:
		return 1440
	case wide >= 1900 || short >= 1050:
		return 1080
	case wide >= 1260 || short >= 700:
		return 720
	case short >= 560:
		return 576
	case short >= 470 || wide >= 840:
		return 480
	}
	return Round(short)
}

type PlaybackLevel struct {
	ID          string  `json:"id"`
	Height      float64 `json:"height"`
	Width       float64 `json:"width"`
	VideoHeight float64 `json:"videoHeight"`
	Bitrate     float64 `json:"bitrate"`
}

func levelBitrate(h float64) float64 {
	switch {
	case h <= 144:
		return 15e4
	case h <= 240:
		return 35e4
	case h <= 360:
		return 8e5
	case h <= 480:
		return 14e5
	case h <= 720:
		return 35e5
	case h <= 1080:
		return 7e6
	case h <= 1440:
		return 12e6
	}
	return 18e6
}

func PlaybackLevels(width, height float64, cap *float64) []PlaybackLevel {
	nominal := ResolutionHeight(width, height)
	var values []float64
	for _, h := range []float64{144, 240, 360, 480, 720, 1080, 1440, 2160} {
		if h < nominal {
			values = append(values, h)
		}
	}
	values = unique(append(values, nominal))
	levels := []PlaybackLevel{}
	for _, h := range values {
		if cap != nil && h > *cap {
			continue
		}
		wide, short := math.Max(width, height), math.Min(width, height)
		factor := math.Min(1, math.Min(h*16/9/wide, h/short))
		w := math.Max(2, math.Floor(width*factor/2)*2)
		v := math.Max(2, math.Floor(height*factor/2)*2)
		levels = append(levels, PlaybackLevel{ID: JSString(h), Height: h, Width: w, VideoHeight: v, Bitrate: levelBitrate(h)})
	}
	return levels
}

func Field(value any, key string) (any, bool) { return field(value, key) }

func Optional(value any, key string) any { return optional(value, key) }

func JSEqual(a, b any) bool { return strictlyEqual(a, true, b, true) }

func Numbers(text string) []float64 { return numbers(text) }

func At(list []float64, i int) float64 { return at(list, i) }

func IsHDR(video any) bool { return hdrTransfer(video) }

func Transport(format any) bool {
	name, present := field(format, "format_name")
	for _, part := range strings.Split(jsString(name, present), ",") {
		if part == "mpegts" {
			return true
		}
	}
	return false
}

func KeyframeTime(packets any) (float64, bool) {
	list, _ := optional(packets, "packets").([]any)
	var first any
	for _, packet := range list {
		if strings.Contains(JSString(optional(packet, "flags")), "K") {
			first = packet
			break
		}
	}
	if first == nil && len(list) > 0 {
		first = list[0]
	}
	if !Truthy(first) {
		return 0, false
	}
	return api.Number(optional(first, "pts_time")), true
}
