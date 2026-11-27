package vod

import (
	"context"
	"slices"
)

const (
	dvbCanvas           = 4096
	dvbSegmentsPerSet   = 512
	dvbRegionsPerPage   = 16
	dvbRegionsPerEpoch  = 64
	dvbObjectsPerRegion = 256
	dvbObjectsPerEpoch  = 4096
	dvbCLUTsPerEpoch    = 64
	dvbPixelBufferBits  = 320 * 1024 * 8
	dvbWorkPixels       = 1024 * 1048576
	dvbScreens          = 60000
	DVBForcedRefusal    = "DVB captions do not mark any captions as forced, so Forced captions only is not available for this track. Choose All captions, another track, or turn captions off."
)

type dvbRegionPicture struct {
	object uint16
	point  bitmapPoint
}

type dvbRegion struct {
	width, height        int
	depth, compatibility int
	clut, version        byte
	body                 []byte
	objects              []dvbRegionPicture
	pixels               []uint16
	changed              bool
	shot                 *dvbSnapshot
	drawn                map[dvbRegionPicture]bool
}

type dvbPageRegion struct {
	id    byte
	point bitmapPoint
}

type dvbPage struct {
	version int
	timeout byte
	regions []dvbPageRegion
}

type dvbPageInstance struct {
	ticks   int64
	timeout byte
	visible bool
}

type dvbScreenBox struct{ left, top, right, bottom int }

type dvbPaletteFamily struct {
	tables [3][]byte
	serial int
}

type dvbFamilyKey struct {
	page uint16
	id   byte
}

type dvbPaletteKey struct {
	serial, depth, undefined int
}

type dvbDisplaySet struct {
	ticks               int64
	rank, segments      int
	skip, display, page bool
	modified            map[byte]bool
	regionOrder         []byte
	sent                map[uint16]bool
}

type dvbIndex struct {
	service           dvbService
	budget            captionBudget
	kept, work        int
	track             BitmapTrack
	legacy            bool
	window            captionRect
	acquired          bool
	regions           map[byte]*dvbRegion
	regionOrder       []byte
	families          map[dvbFamilyKey]*dvbPaletteFamily
	objectPages       map[uint16]uint16
	page              dvbPage
	familySerial      int
	paletteSerials    map[dvbPaletteKey]int
	palettesByContent map[captionPalette]int
	scratch           []byte
	instance          dvbPageInstance
	set               *dvbDisplaySet
}

func IndexDVB(ctx context.Context, data []byte, origin int64, maximum int) (*BitmapTrack, error) {
	stream, err := readDVBExtraction(ctx, data, origin, maximum)
	if err != nil {
		return nil, err
	}
	index := dvbIndex{
		service: *stream.service, budget: stream.budget,
		paletteSerials: make(map[dvbPaletteKey]int), palettesByContent: make(map[captionPalette]int),
		regions: make(map[byte]*dvbRegion), families: make(map[dvbFamilyKey]*dvbPaletteFamily),
		objectPages: make(map[uint16]uint16), page: dvbPage{version: -1},
	}
	if err := index.keep(4096); err != nil {
		return nil, err
	}
	if err := index.checkSubtitleType(); err != nil {
		return nil, err
	}
	for _, packet := range stream.packets {
		if err := index.packet(ctx, packet); err != nil {
			return nil, err
		}
	}
	if err := index.finish(ctx); err != nil {
		return nil, err
	}
	if err := index.expire(maxSafeInteger); err != nil {
		return nil, err
	}
	if index.track.width == 0 {
		return nil, dvbRefusal("the caption track has no displayable page.")
	}
	index.track.bytes = index.kept
	return &index.track, nil
}

func (s *dvbIndex) checkSubtitleType() error {
	t := s.service.subtitleType
	switch {
	case t == 0x15 || t == 0x25:
		return dvbRefusal("this track is for stereoscopic (3D) video, which cannot be shown yet.")
	case t == 0x16 || t == 0x26:
		return dvbRefusal("this track uses UHD subtitle coding, which cannot be shown yet.")
	case t >= 0x10 && t <= 0x14, t >= 0x20 && t <= 0x24:
		return nil
	default:
		return dvbRefusal("this caption service type is not a supported DVB subtitle type.")
	}
}

func (s *dvbIndex) keep(bytes int) error {
	if !s.budget.reserve(bytes) {
		return dvbMemory()
	}
	s.kept += bytes
	return nil
}

func (s *dvbIndex) charge(pixels int) error {
	if pixels > dvbWorkPixels-s.work {
		return dvbRefusal("the caption track is too complex to index.")
	}
	s.work += pixels
	return nil
}

func (s *dvbIndex) resetEpoch() {
	clear(s.regions)
	clear(s.families)
	clear(s.objectPages)
	s.regionOrder = s.regionOrder[:0]
	s.page = dvbPage{version: -1}
}

func (s *dvbIndex) push(ticks int64, placements []captionPlacement) error {
	if ticks > captionMaximum*90000 {
		return dvbRefusal("the caption track is too long.")
	}
	at := float64(ticks) / 90000
	screens := s.track.screens
	if n := len(screens); n > 0 && screens[n-1].at == at {
		screens = screens[:n-1]
		s.track.screens = screens
	}
	if n := len(screens); n == 0 {
		if len(placements) == 0 {
			return nil
		}
	} else if slices.Equal(screens[n-1].objects, placements) {
		return nil
	}
	if err := s.keep(128 + len(placements)*96); err != nil {
		return err
	}
	s.track.screens = append(s.track.screens, captionScreen{at: at, palette: -1, objects: placements})
	if len(s.track.screens) > dvbScreens {
		return dvbRefusal("the caption track has too many changes.")
	}
	return nil
}

func (s *dvbIndex) expire(before int64) error {
	if !s.instance.visible {
		return nil
	}
	end := s.instance.ticks + int64(s.instance.timeout)*90000
	if end >= before {
		return nil
	}
	s.instance.visible = false
	return s.push(end, nil)
}

func (s *dvbIndex) finish(ctx context.Context) error {
	current := s.set
	s.set = nil
	if current == nil || current.skip || !s.acquired {
		return nil
	}
	for _, id := range current.regionOrder {
		r := s.regions[id]
		for _, picture := range r.objects {
			if !current.sent[picture.object] && !r.drawn[picture] {
				return dvbRefusal("a caption region update refers to an image it does not send.")
			}
		}
	}
	if err := s.expire(current.ticks); err != nil {
		return err
	}
	placements := make([]captionPlacement, 0, len(s.page.regions))
	var used []dvbScreenBox
	for _, shown := range s.page.regions {
		region := s.regions[shown.id]
		if region == nil {
			return dvbRefusal("a caption page shows a region that is not defined.")
		}
		x, y := shown.point.x, shown.point.y
		if x+region.width > int(s.window.width) || y+region.height > int(s.window.height) {
			return dvbRefusal("a caption region lies outside its display.")
		}
		left, top := int(s.window.x)+x, int(s.window.y)+y
		box := dvbScreenBox{left, top, left + region.width, top + region.height}
		for _, other := range used {
			if other.left < box.right && box.left < other.right && other.top < box.bottom && box.top < other.bottom {
				return dvbRefusal("caption regions overlap.")
			}
		}
		used = append(used, box)
		placement, err := s.place(ctx, region, left, top)
		if err != nil {
			return err
		}
		if placement != nil {
			placements = append(placements, *placement)
		}
	}
	visible := len(placements) > 0
	if visible && s.page.timeout == 0 {
		return dvbRefusal("a caption page has no display time.")
	}
	s.instance = dvbPageInstance{ticks: current.ticks, timeout: s.page.timeout, visible: visible}
	return s.push(current.ticks, placements)
}

func (s *dvbIndex) packet(ctx context.Context, packet dvbPacket) error {
	if s.set != nil && s.set.ticks != packet.ticks {
		if err := s.finish(ctx); err != nil {
			return err
		}
	}
	for data := packet.data; len(data) > 0; {
		if err := ctx.Err(); err != nil {
			return err
		}
		if len(data) < 6 || data[0] != 0x0f {
			return dvbRefusal("a caption packet is malformed.")
		}
		kind, page, length := data[1], uint16(captionUint16(data[2:])), captionUint16(data[4:])
		if length > len(data)-6 {
			return dvbRefusal("a caption segment is truncated.")
		}
		body := data[6 : 6+length]
		data = data[6+length:]
		if page != s.service.composition && page != s.service.ancillary {
			continue
		}
		if s.set == nil {
			if !s.budget.reserve(256) {
				return dvbMemory()
			}
			s.set = &dvbDisplaySet{ticks: packet.ticks, modified: make(map[byte]bool), sent: make(map[uint16]bool)}
		}
		s.set.segments++
		if s.set.segments > dvbSegmentsPerSet {
			return dvbRefusal("a caption update has too many segments.")
		}
		if kind == 0x80 {
			if length != 0 {
				return dvbRefusal("a caption packet is malformed.")
			}
			if err := s.finish(ctx); err != nil {
				return err
			}
			continue
		}
		if err := s.segment(ctx, kind, page, body); err != nil {
			return err
		}
	}
	return nil
}

func (s *dvbIndex) segment(ctx context.Context, kind byte, page uint16, body []byte) error {
	current := s.set
	rank := current.rank
	switch kind {
	case 0x14:
		rank = 0
	case 0x10:
		rank = 2
	case 0x12:
		rank = max(rank, 3)
	case 0x11:
		rank = 4
	case 0x13:
		rank = 6
	}
	if rank < current.rank {
		return dvbRefusal("caption segments are out of order.")
	}
	current.rank = rank
	composition := page == s.service.composition
	switch kind {
	case 0x14:
		return s.displayDefinition(body, composition)
	case 0x10:
		return s.pageDefinition(body, composition)
	}
	if !s.acquired {
		current.skip = true
	}
	switch kind {
	case 0x11:
		return s.regionDefinition(body, composition)
	case 0x12:
		return s.paletteDefinition(page, body)
	case 0x13:
		return s.objectDefinition(ctx, page, body)
	}
	return nil
}
