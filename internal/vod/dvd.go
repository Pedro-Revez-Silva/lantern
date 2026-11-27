package vod

import (
	"context"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"lantern/internal/jsstring"
)

const (
	dvdCanvasMaximum    = 4096
	dvdMaxPacketObjects = 16
	dvdMaxScreens       = 60000
	dvdMaxWalkedBytes   = 96 * 1048576
	dvdDateSeconds      = 1024.0 / 90000.0
	dvdHeaderBytes      = 65536
)

type BitmapSize struct{ Width, Height int }

var (
	dvdSizeText   = regexp.MustCompile(`(?i)^([0-9]{1,5})[\x09-\x0d \x{a0}]*x[\x09-\x0d \x{a0}]*([0-9]{1,5})$`)
	dvdColorText  = regexp.MustCompile(`(?i)^[0-9a-f]{6}$`)
	dvdOrgText    = regexp.MustCompile(`^0[\x09-\x0d \x{a0}]*,[\x09-\x0d \x{a0}]*0$`)
	dvdScaleText  = regexp.MustCompile(`^100%[\x09-\x0d \x{a0}]*,[\x09-\x0d \x{a0}]*100%$`)
	dvdOffsetText = regexp.MustCompile(`^[+-]?0+(:0+)*$`)
	dvdCustomText = regexp.MustCompile(`(?i)^off\b`)
)

func readDVDPrivate(data []byte) (BitmapSize, [16][3]byte, error) {
	if len(data) > dvdHeaderBytes {
		return BitmapSize{}, [16][3]byte{}, dvdRefusal("the caption header is too large.")
	}
	var size BitmapSize
	var palette [16][3]byte
	hasPalette := false
	var latin strings.Builder
	latin.Grow(len(data))
	for _, b := range data {
		latin.WriteRune(rune(b))
	}
	lines := strings.FieldsFunc(latin.String(), func(r rune) bool { return r == '\r' || r == '\n' })
	for _, raw := range lines {
		line := jsstring.Trim(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, _ := strings.Cut(line, ":")
		key, value = strings.ToLower(jsstring.Trim(key)), jsstring.Trim(value)
		var reason string
		switch key {
		case "size":
			if size.Width != 0 {
				reason = "the caption header repeats its canvas size."
			} else {
				match := dvdSizeText.FindStringSubmatch(value)
				if match != nil {
					size.Width, _ = strconv.Atoi(match[1])
					size.Height, _ = strconv.Atoi(match[2])
				}
				if !validDVDSize(size) {
					reason = "the caption canvas size is invalid."
				}
			}
		case "palette":
			if hasPalette {
				reason = "the caption header repeats its palette."
				break
			}
			var ok bool
			palette, ok = parseDVDPalette(value)
			if !ok {
				reason = "the caption palette is invalid."
			}
			hasPalette = true
		case "org":
			if !dvdOrgText.MatchString(value) {
				reason = "the caption header moves the captions."
			}
		case "scale":
			if !dvdScaleText.MatchString(value) {
				reason = "the caption header rescales the captions."
			}
		case "alpha":
			if value != "100%" {
				reason = "the caption header changes caption contrast."
			}
		case "time offset", "delay":
			if !dvdOffsetText.MatchString(value) {
				reason = "the caption header shifts caption times."
			}
		case "custom colors":
			if !dvdCustomText.MatchString(value) {
				reason = "the caption header replaces the caption colours."
			}
		}
		if reason != "" {
			return BitmapSize{}, [16][3]byte{}, dvdRefusal(reason)
		}
	}
	if !hasPalette {
		return BitmapSize{}, [16][3]byte{}, dvdRefusal("the caption palette is unknown.")
	}
	return size, palette, nil
}

func validDVDSize(size BitmapSize) bool {
	return size.Width >= 2 && size.Width <= dvdCanvasMaximum && size.Height >= 2 && size.Height <= dvdCanvasMaximum
}

func parseDVDPalette(value string) ([16][3]byte, bool) {
	var palette [16][3]byte
	entries := strings.Split(value, ",")
	if len(entries) != len(palette) {
		return palette, false
	}
	for i, entry := range entries {
		text := jsstring.Trim(entry)
		if !dvdColorText.MatchString(text) {
			return palette, false
		}
		rgb, _ := strconv.ParseUint(text, 16, 24)
		palette[i] = dvdYCrCb(uint32(rgb))
	}
	return palette, true
}

func dvdYCrCb(rgb uint32) [3]byte {
	r, g, b := float64(rgb>>16), float64(rgb>>8&255), float64(rgb&255)
	clamp := func(v float64) byte { return byte(min(255, max(0, Round(v)))) }
	return [3]byte{
		clamp(16 + (65.481*r+128.553*g+24.966*b)/255),
		clamp(128 + (112*r-93.786*g-18.214*b)/255),
		clamp(128 + (-37.797*r-74.203*g+112*b)/255),
	}
}

type dvdUnitEvents struct {
	start  float64
	events []captionScreen
}

type dvdIndex struct {
	track   BitmapTrack
	budget  captionBudget
	colors  [16][3]byte
	serials map[uint32]int
	walked  int
}

func IndexDVD(ctx context.Context, data []byte, maximum int, declared *BitmapSize) (*BitmapTrack, error) {
	if len(data) > DVDTrackBytes {
		return nil, dvdRefusal("the caption track is too large.")
	}
	state := dvdIndex{budget: captionBudget{maximum: min(maximum, BitmapIndexBytes)}, serials: make(map[uint32]int)}
	if !state.budget.reserve(len(data)) {
		return nil, dvdMemory()
	}
	extracted, err := readDVDExtraction(ctx, data, &state.budget)
	if err != nil {
		return nil, err
	}
	canvas, colors, err := readDVDPrivate(extracted.private)
	if err != nil {
		return nil, err
	}
	if canvas.Width != 0 && declared != nil && canvas != *declared {
		return nil, dvdRefusal("the caption canvas size is ambiguous.")
	}
	if canvas.Width == 0 {
		if declared == nil {
			return nil, dvdRefusal("the caption canvas size is unknown.")
		}
		canvas = *declared
	}
	if !validDVDSize(canvas) {
		return nil, dvdRefusal("the caption canvas size is invalid.")
	}
	state.track.width, state.track.height = canvas.Width, canvas.Height
	state.colors = colors
	if !state.budget.reserve(1024) {
		return nil, dvdMemory()
	}
	var units []dvdUnitEvents
	previous := int64(math.MinInt64)
	for _, packet := range extracted.packets {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if packet.ms < previous {
			return nil, dvdRefusal("caption times go backwards.")
		}
		previous = packet.ms
		if packet.ms < -60000 || packet.ms > captionMaximum*1000 {
			return nil, dvdRefusal("caption times are outside the supported range.")
		}
		if !state.budget.reserve(128) {
			return nil, dvdMemory()
		}
		unit, err := readDVDUnit(ctx, packet.data, &state.budget)
		if err != nil {
			return nil, err
		}
		events, err := state.events(ctx, unit, float64(packet.ms)/1000)
		if err != nil {
			return nil, err
		}
		units = append(units, dvdUnitEvents{start: events[0].at, events: events})
	}
	if err := state.complete(ctx, units); err != nil {
		return nil, err
	}
	state.track.bytes = state.budget.bytes
	return &state.track, nil
}

func (s *dvdIndex) palette(colors, alpha [4]byte) (int, error) {
	var key uint32
	for i, color := range colors {
		key |= uint32(color)<<(4*i) | uint32(alpha[i])<<(16+4*i)
	}
	if serial, ok := s.serials[key]; ok {
		return serial, nil
	}
	if !s.budget.reserve(1152 + 32) {
		return 0, dvdMemory()
	}
	table := new(captionPalette)
	for i, color := range colors {
		entry := s.colors[color]
		copy(table[4*i:4*i+3], entry[:])
		table[4*i+3] = alpha[i] * 17
	}
	serial := len(s.track.palettes)
	s.track.palettes = append(s.track.palettes, table)
	s.serials[key] = serial
	return serial, nil
}

type dvdPicture struct {
	area    dvdArea
	offsets dvdOffsets
}

func (s *dvdIndex) object(ctx context.Context, unit dvdUnit, picture dvdPicture, local map[dvdPicture]int) (int, error) {
	if serial, ok := local[picture]; ok {
		return serial, nil
	}
	if len(local) >= dvdMaxPacketObjects {
		return 0, dvdRefusal("a caption packet defines too many images.")
	}
	offsets := picture.offsets
	if offsets.top < 4 || offsets.top >= unit.table || offsets.bottom < 4 || offsets.bottom >= unit.table {
		return 0, dvdRefusal("a caption image lies outside its pixel data.")
	}
	width := picture.area.last.x - picture.area.first.x + 1
	height := picture.area.last.y - picture.area.first.y + 1
	data := unit.data[:unit.table]
	walked, err := walkDVDFields(ctx, data, offsets, width, height, nil)
	if err != nil {
		return 0, err
	}
	s.walked += walked
	if s.walked > dvdMaxWalkedBytes {
		return 0, dvdRefusal("the caption track is too complex to index.")
	}
	if !s.budget.reserve(256) {
		return 0, dvdMemory()
	}
	decode := func(ctx context.Context, pixels []byte) error {
		_, err := walkDVDFields(ctx, data, offsets, width, height, pixels)
		return err
	}
	serial := len(s.track.objects)
	s.track.objects = append(s.track.objects, captionObject{width: width, height: height, decode: decode})
	local[picture] = serial
	return serial, nil
}

func (s *dvdIndex) events(ctx context.Context, unit dvdUnit, at float64) ([]captionScreen, error) {
	local := make(map[dvdPicture]int)
	var picture dvdPicture
	var colors, alpha [4]byte
	display, forced, hasColors, hasAlpha, hasArea, hasOffsets := false, false, false, false, false, false
	events := make([]captionScreen, 0, len(unit.sequences))
	for _, sequence := range unit.sequences {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		for _, command := range sequence.commands {
			switch command.kind {
			case 0:
				display, forced = true, true
			case 1:
				display = true
			case 2:
				display, forced = false, false
			case 3:
				colors, hasColors = command.colors, true
			case 4:
				alpha, hasAlpha = command.colors, true
			case 5:
				area := command.area
				if area.last.x < area.first.x || area.last.y < area.first.y {
					return nil, dvdRefusal("a caption area is malformed.")
				}
				if area.last.x >= s.track.width || area.last.y >= s.track.height {
					return nil, dvdRefusal("a caption image lies outside its canvas.")
				}
				picture.area, hasArea = area, true
			case 6:
				picture.offsets, hasOffsets = command.offsets, true
			}
		}
		object := -1
		if hasArea && hasOffsets {
			var err error
			object, err = s.object(ctx, unit, picture, local)
			if err != nil {
				return nil, err
			}
		}
		if display && (object == -1 || !hasColors || !hasAlpha) {
			return nil, dvdRefusal("a caption is shown without its colours, contrast or area.")
		}
		time := at + float64(sequence.date)*dvdDateSeconds
		if time > captionMaximum {
			return nil, dvdRefusal("the caption track is too long.")
		}
		if !s.budget.reserve(160) {
			return nil, dvdMemory()
		}
		screen := captionScreen{at: time, palette: -1}
		if display && alpha != ([4]byte{}) {
			var err error
			screen.palette, err = s.palette(colors, alpha)
			if err != nil {
				return nil, err
			}
			screen.objects = []captionPlacement{{object: object, x: picture.area.first.x, y: picture.area.first.y, palette: -1, forced: forced}}
		}
		events = append(events, screen)
	}
	return events, nil
}

func (s *dvdIndex) complete(ctx context.Context, units []dvdUnitEvents) error {
	until := math.Inf(1)
	for i := len(units) - 1; i >= 0; i-- {
		unit := &units[i]
		if unit.start >= until {
			unit.events = nil
			continue
		}
		n := 0
		for _, event := range unit.events {
			if event.at < until {
				n++
			}
		}
		unit.events = unit.events[:n]
		until = unit.start
	}
	var screens []captionScreen
	for _, unit := range units {
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, event := range unit.events {
			if n := len(screens); n != 0 && screens[n-1].at == event.at {
				screens = screens[:n-1]
			}
			if n := len(screens); n == 0 {
				if len(event.objects) == 0 {
					continue
				}
			} else if last := screens[n-1]; last.palette == event.palette && slices.Equal(last.objects, event.objects) {
				continue
			}
			screens = append(screens, event)
			if len(screens) > dvdMaxScreens {
				return dvdRefusal("the caption track has too many changes.")
			}
		}
	}
	for _, screen := range screens {
		if len(screen.objects) > 0 && screen.objects[0].forced {
			s.track.forced++
		}
	}
	s.track.screens = screens
	return nil
}
