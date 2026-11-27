package vod

import (
	"math"
	"regexp"

	"lantern/internal/api"
	"lantern/internal/jsjson"
	"lantern/internal/jsstring"
)

const (
	PGSCodec        = "hdmv_pgs_subtitle"
	DVDCodec        = "dvd_subtitle"
	DVBCodec        = "dvb_subtitle"
	captionMaximum  = 13 * 3600
	reasonHDR       = "Burned-in captions are not available for HDR video yet."
	reasonRotated   = "Burned-in captions are not available for rotated video."
	reasonTooLong   = "This video is too long for burned-in captions."
	reasonFormat    = "This caption format cannot be shown yet."
	reasonPGSPixels = "Burned-in captions are not available for non-square pixels yet."
	reasonDVDPixels = "This video’s pixel shape cannot be used for burned-in DVD captions."
	reasonDVBPixels = "This video’s pixel shape cannot be used for burned-in DVB captions."
	reasonDVDTiming = "This DVD caption track’s timing cannot be kept exact yet."
	reasonDVBTiming = "This DVB caption track’s timing cannot be kept exact yet."
	reasonDVDCanvas = "The DVD caption canvas does not match the video picture."
)

var (
	sarPattern    = regexp.MustCompile(`^([1-9]\d{0,4}):([1-9]\d{0,4})$`)
	originPattern = regexp.MustCompile(`^-?\d+(\.\d+)?$`)
)

type Capability struct {
	Available bool
	Reason    string
}

func (c *Capability) Value() any {
	if c == nil {
		return nil
	}
	o := jsjson.NewObject()
	o.Set("available", c.Available)
	if c.Reason == "" {
		o.Set("reason", nil)
	} else {
		o.Set("reason", c.Reason)
	}
	return o
}

func unavailable(reason string) *Capability { return &Capability{Reason: reason} }

func defaulted(value any, present bool, fallback string) string {
	if !present || value == nil {
		return fallback
	}
	return JSString(value)
}

func hdrTransfer(video any) bool {
	transfer, present := field(video, "color_transfer")
	text := defaulted(transfer, present, "")
	return text == "smpte2084" || text == "arib-std-b67"
}

func rotated(video any) bool {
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
	turned := math.Mod(api.Number(rotation), 360)
	return turned != 0 && !math.IsNaN(turned)
}

func squarePixels(value any) bool {
	if !Truthy(value) {
		return true
	}
	text := JSString(value)
	return text == "1:1" || text == "0:1" || text == "N/A"
}

func sarValue(value any) (float64, bool) {
	if !Truthy(value) {
		value = "1:1"
	}
	text := JSString(value)
	if text == "1:1" || text == "0:1" || text == "N/A" {
		return 1, true
	}
	match := sarPattern.FindStringSubmatch(text)
	if match == nil {
		return 0, false
	}
	return api.Number(match[1]) / api.Number(match[2]), true
}

func DVBOriginTicks(formatStart any) (float64, bool) {
	text := "0"
	if formatStart != nil {
		text = JSString(formatStart)
	}
	if !originPattern.MatchString(jsstring.Trim(text)) {
		return 0, false
	}
	ticks := api.Number(text) * 90000
	rounded := Round(ticks)
	return rounded, safeInteger(rounded) && math.Abs(ticks-rounded) <= 0.05
}

func PGSCapability(stream, video any, duration float64) *Capability {
	codec, present := field(stream, "codec_name")
	name := defaulted(codec, present, "")
	if textCodecs[name] {
		return nil
	}
	if name != PGSCodec {
		return unavailable(reasonFormat)
	}
	if hdrTransfer(video) {
		return unavailable(reasonHDR)
	}
	if rotated(video) {
		return unavailable(reasonRotated)
	}
	if !squarePixels(optional(video, "sample_aspect_ratio")) {
		return unavailable(reasonPGSPixels)
	}
	if duration > captionMaximum {
		return unavailable(reasonTooLong)
	}
	return &Capability{Available: true}
}

func DVDCapability(stream, video any, duration float64, formatStart any) *Capability {
	if hdrTransfer(video) {
		return unavailable(reasonHDR)
	}
	if rotated(video) {
		return unavailable(reasonRotated)
	}
	if _, ok := sarValue(optional(video, "sample_aspect_ratio")); !ok {
		return unavailable(reasonDVDPixels)
	}
	start := api.Number(formatStart)
	if math.IsNaN(start) || start == 0 {
		start = 0
	}
	base, present := field(stream, "time_base")
	if !strictlyEqual(base, present, "1/1000", true) || math.Abs(start*1000-Round(start*1000)) > 1e-6 {
		return unavailable(reasonDVDTiming)
	}
	width, height := api.Number(optional(stream, "width")), api.Number(optional(stream, "height"))
	if width > 0 && height > 0 && (width != api.Number(optional(video, "width")) || height != api.Number(optional(video, "height"))) {
		return unavailable(reasonDVDCanvas)
	}
	if duration > captionMaximum {
		return unavailable(reasonTooLong)
	}
	return &Capability{Available: true}
}

func DVBCapability(stream, video any, duration float64, formatStart any) *Capability {
	if hdrTransfer(video) {
		return unavailable(reasonHDR)
	}
	if rotated(video) {
		return unavailable(reasonRotated)
	}
	if _, ok := sarValue(optional(video, "sample_aspect_ratio")); !ok {
		return unavailable(reasonDVBPixels)
	}
	base, present := field(stream, "time_base")
	text := jsString(base, present)
	if _, ok := DVBOriginTicks(formatStart); (text != "1/1000" && text != "1/90000") || !ok {
		return unavailable(reasonDVBTiming)
	}
	if duration > captionMaximum {
		return unavailable(reasonTooLong)
	}
	return &Capability{Available: true}
}

func BitmapCapability(stream, video any, duration float64, formatStart any) *Capability {
	codec, present := field(stream, "codec_name")
	switch {
	case strictlyEqual(codec, present, DVDCodec, true):
		return DVDCapability(stream, video, duration, formatStart)
	case strictlyEqual(codec, present, DVBCodec, true):
		return DVBCapability(stream, video, duration, formatStart)
	}
	return PGSCapability(stream, video, duration)
}
