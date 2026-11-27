package vod

import (
	"context"
	"encoding/binary"
	"math"
)

const (
	PGSTrackBytes    = 48 * 1048576
	BitmapIndexBytes = 64 * 1048576
	pgsMaximumSets   = 30000
	pgsMaximumImages = 64
	pgsMaximumColors = 8
)

type captionBudget struct {
	bytes   int
	maximum int
}

func (b *captionBudget) reserve(bytes int) bool {
	if bytes < 0 || bytes > b.maximum-b.bytes {
		return false
	}
	b.bytes += bytes
	return true
}

func pgsRefusal(reason string) error {
	return &Failure{Status: 409, Message: "These burned-in captions can't be shown: " + reason}
}

func pgsMemory() error { return pgsRefusal("the caption index exceeds its memory budget.") }

func pgsMalformed() error { return pgsRefusal("the caption track is malformed.") }

type pgsPalette struct {
	colors *captionPalette
	serial int
}

type pgsImage struct {
	width, height int
	length        int
	received      int
	parts         [][]byte
}

type pgsComposition struct {
	at      float64
	palette byte
	objects []captionPlacement
}

type pgsIndex struct {
	track     BitmapTrack
	budget    captionBudget
	objects   map[int]int
	palettes  map[byte]pgsPalette
	fragments map[int]*pgsImage
	set       *pgsComposition
	previous  float64
}

func IndexPGS(ctx context.Context, data []byte, maximum int) (*BitmapTrack, error) {
	if len(data) > PGSTrackBytes {
		return nil, pgsRefusal("the caption track is too large.")
	}
	s := pgsIndex{
		budget:  captionBudget{maximum: min(maximum, BitmapIndexBytes)},
		objects: make(map[int]int), palettes: make(map[byte]pgsPalette), fragments: make(map[int]*pgsImage),
		previous: math.Inf(-1),
	}
	if !s.budget.reserve(len(data)) {
		return nil, pgsMemory()
	}
	for len(data) > 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(data) < 13 || data[0] != 'P' || data[1] != 'G' {
			return nil, pgsMalformed()
		}
		ticks := int64(binary.BigEndian.Uint32(data[2:]))
		if ticks > captionMaximum*90000 {
			ticks -= 1 << 32
			if ticks < -60*90000 || ticks >= 0 {
				return nil, pgsRefusal("caption times are outside the supported range.")
			}
		}
		kind, size := data[10], pgsUint16(data[11:])
		if size > len(data)-13 {
			return nil, pgsRefusal("the caption track is truncated.")
		}
		if err := s.segment(ctx, kind, float64(ticks)/90000, data[13:13+size]); err != nil {
			return nil, err
		}
		data = data[13+size:]
	}
	if s.set != nil {
		return nil, pgsRefusal("the caption track is truncated.")
	}
	s.track.bytes = s.budget.bytes
	return &s.track, nil
}

func pgsUint16(data []byte) int { return int(binary.BigEndian.Uint16(data)) }

func (s *pgsIndex) segment(ctx context.Context, kind byte, at float64, data []byte) error {
	switch kind {
	case 0x16:
		return s.composition(at, data)
	case 0x14:
		return s.palette(data)
	case 0x15:
		return s.image(ctx, data)
	case 0x17:
		if s.set == nil {
			return pgsMalformed()
		}
		return nil
	case 0x80:
		return s.end(data)
	default:
		return pgsRefusal("the caption track contains an unknown segment.")
	}
}

func (s *pgsIndex) composition(at float64, data []byte) error {
	if s.set != nil || len(data) < 11 {
		return pgsMalformed()
	}
	width, height := pgsUint16(data), pgsUint16(data[2:])
	if width == 0 || height == 0 {
		return pgsRefusal("the caption canvas has no size.")
	}
	if s.track.width != 0 && (s.track.width != width || s.track.height != height) {
		return pgsRefusal("the caption canvas changes size.")
	}
	s.track.width, s.track.height = width, height
	state, palette, count := data[7], data[9], int(data[10])
	if count > 2 {
		return pgsRefusal("a caption has too many images.")
	}
	if at < s.previous {
		return pgsRefusal("caption times go backwards.")
	}
	if at > captionMaximum {
		return pgsRefusal("the caption track is too long.")
	}
	s.previous = at
	if state&0x80 != 0 {
		clear(s.objects)
		clear(s.palettes)
		clear(s.fragments)
	}
	set := &pgsComposition{at: at, palette: palette, objects: make([]captionPlacement, 0, count)}
	data = data[11:]
	for range count {
		if len(data) < 8 {
			return pgsMalformed()
		}
		placement := captionPlacement{object: pgsUint16(data), x: pgsUint16(data[4:]), y: pgsUint16(data[6:]), palette: -1}
		flags := data[3]
		data = data[8:]
		if flags&0x80 != 0 {
			if len(data) < 8 {
				return pgsRefusal("a cropped caption rectangle is truncated.")
			}
			if !s.budget.reserve(64) {
				return pgsMemory()
			}
			placement.crop = captionRect{binary.BigEndian.Uint16(data), binary.BigEndian.Uint16(data[2:]), binary.BigEndian.Uint16(data[4:]), binary.BigEndian.Uint16(data[6:])}
			if placement.crop.width == 0 || placement.crop.height == 0 {
				return pgsRefusal("a cropped caption rectangle is empty.")
			}
			data = data[8:]
		}
		if flags&0x40 != 0 {
			if !s.budget.reserve(16) {
				return pgsMemory()
			}
			placement.forced = true
		}
		set.objects = append(set.objects, placement)
	}
	if len(data) != 0 {
		return pgsMalformed()
	}
	s.set = set
	return nil
}

func (s *pgsIndex) palette(data []byte) error {
	if s.set == nil || len(data) < 2 || (len(data)-2)%5 != 0 {
		return pgsMalformed()
	}
	id := data[0]
	current, ok := s.palettes[id]
	if !ok || current.serial != -1 {
		if !ok && len(s.palettes) >= pgsMaximumColors {
			return pgsRefusal("an epoch has too many palettes.")
		}
		if !s.budget.reserve(1152) {
			return pgsMemory()
		}
		colors := new(captionPalette)
		if current.colors != nil {
			*colors = *current.colors
		}
		current = pgsPalette{colors: colors, serial: -1}
	}
	for data := data[2:]; len(data) > 0; data = data[5:] {
		index := int(data[0]) * 4
		copy(current.colors[index:index+4], data[1:5])
	}
	s.palettes[id] = current
	return nil
}

func (s *pgsIndex) image(ctx context.Context, data []byte) error {
	if s.set == nil || len(data) < 4 {
		return pgsMalformed()
	}
	id, flags := pgsUint16(data), data[3]
	part := data[4:]
	if flags&0x80 != 0 {
		if len(part) < 7 {
			return pgsMalformed()
		}
		length := int(part[0])<<16 | int(part[1])<<8 | int(part[2])
		length -= 4
		width, height := pgsUint16(part[3:]), pgsUint16(part[5:])
		if length <= 0 || width == 0 || height == 0 {
			return pgsRefusal("a caption image is malformed.")
		}
		if width > min(4096, s.track.width) || height > min(4096, s.track.height) {
			return pgsRefusal("a caption image is larger than its canvas.")
		}
		if s.fragments[id] != nil {
			return pgsRefusal("a caption image has overlapping fragments.")
		}
		if _, ok := s.objects[id]; !ok && len(s.objects)+len(s.fragments) >= pgsMaximumImages {
			return pgsRefusal("an epoch has too many images.")
		}
		if !s.budget.reserve(192) {
			return pgsMemory()
		}
		s.fragments[id] = &pgsImage{width: width, height: height, length: length}
		part = part[7:]
	}
	entry := s.fragments[id]
	if entry == nil {
		return pgsRefusal("a caption image is incomplete.")
	}
	if len(part) == 0 || len(part) > entry.length-entry.received {
		return pgsRefusal("a caption image has malformed data length.")
	}
	if !s.budget.reserve(128) {
		return pgsMemory()
	}
	entry.parts = append(entry.parts, part)
	entry.received += len(part)
	if flags&0x40 == 0 {
		return nil
	}
	if entry.received != entry.length {
		return pgsRefusal("a caption image is incomplete.")
	}
	rle := entry.parts[0]
	if len(entry.parts) > 1 {
		if !s.budget.reserve(entry.length) {
			return pgsMemory()
		}
		rle = make([]byte, 0, entry.length)
		for _, part := range entry.parts {
			if err := ctx.Err(); err != nil {
				return err
			}
			rle = append(rle, part...)
		}
	}
	image := captionObject{width: entry.width, height: entry.height, rle: rle}
	if err := image.pixels(ctx, nil); err != nil {
		return err
	}
	s.objects[id] = len(s.track.objects)
	s.track.objects = append(s.track.objects, image)
	delete(s.fragments, id)
	return nil
}

func (s *pgsIndex) end(data []byte) error {
	if len(data) != 0 || len(s.fragments) != 0 || s.set == nil {
		return pgsMalformed()
	}
	set := s.set
	screen := captionScreen{at: set.at, palette: -1, objects: set.objects}
	if len(set.objects) != 0 {
		palette, ok := s.palettes[set.palette]
		if !ok {
			return pgsRefusal("a caption refers to a missing palette.")
		}
		if palette.serial == -1 {
			if !s.budget.reserve(16) {
				return pgsMemory()
			}
			palette.serial = len(s.track.palettes)
			s.track.palettes = append(s.track.palettes, palette.colors)
			s.palettes[set.palette] = palette
		}
		screen.palette = palette.serial
	}
	if !s.budget.reserve(128 + len(set.objects)*64) {
		return pgsMemory()
	}
	for i := range screen.objects {
		placement := &screen.objects[i]
		serial, ok := s.objects[placement.object]
		if !ok {
			return pgsRefusal("a caption refers to a missing image.")
		}
		image := s.track.objects[serial]
		rect := placement.rectangle(image)
		if int(rect.x)+int(rect.width) > image.width || int(rect.y)+int(rect.height) > image.height {
			return pgsRefusal("a cropped caption rectangle lies outside its image.")
		}
		if placement.x+int(rect.width) > s.track.width || placement.y+int(rect.height) > s.track.height {
			return pgsRefusal("a caption image lies outside its canvas.")
		}
		placement.object = serial
		if placement.forced {
			s.track.forced++
		}
	}
	s.track.screens = append(s.track.screens, screen)
	if len(s.track.screens) > pgsMaximumSets {
		return pgsRefusal("the caption track has too many changes.")
	}
	s.set = nil
	return nil
}

func walkPGS(ctx context.Context, o captionObject, pixels []byte) error {
	data := o.rle
	count, lines := 0, 0
	for steps := 0; len(data) > 0 && lines < o.height; steps++ {
		if steps&4095 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		color, run := data[0], 1
		data = data[1:]
		if color == 0 {
			if len(data) == 0 {
				return pgsRefusal("a caption image has truncated RLE data.")
			}
			flags := data[0]
			data = data[1:]
			extra := int((flags>>6)&1) + int(flags>>7)
			if len(data) < extra {
				return pgsRefusal("a caption image has truncated RLE data.")
			}
			run = int(flags & 0x3f)
			if flags&0x40 != 0 {
				run = (run << 8) + int(data[0])
				data = data[1:]
			}
			if flags&0x80 != 0 {
				color = data[0]
				data = data[1:]
			}
			if run == 0 && flags != 0 {
				return pgsRefusal("a caption image has a malformed run.")
			}
		}
		rowEnd := (lines + 1) * o.width
		if run == 0 {
			if count != rowEnd {
				return pgsRefusal("a caption image has an incomplete row.")
			}
			lines++
			continue
		}
		if count+run > rowEnd {
			return pgsRefusal("a caption image has a malformed row.")
		}
		if pixels != nil {
			for i := count; i < count+run; i++ {
				pixels[i] = color
			}
		}
		count += run
	}
	if count != o.width*o.height || len(data) != 0 {
		return pgsRefusal("a caption image has malformed RLE data.")
	}
	return nil
}
