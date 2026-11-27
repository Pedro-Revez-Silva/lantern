package vod

import (
	"bytes"
	"context"
	"slices"
)

func (s *dvbIndex) displayDefinition(body []byte, composition bool) error {
	current := s.set
	if !composition {
		return dvbRefusal("the caption display is defined on a shared page.")
	}
	if current.display {
		return dvbRefusal("a caption update defines its display twice.")
	}
	current.display = true
	if len(body) < 5 || (body[0]&0x08 == 0 && len(body) != 5) || (body[0]&0x08 != 0 && len(body) != 13) {
		return dvbRefusal("the caption display definition is malformed.")
	}
	width, height := captionUint16(body[1:])+1, captionUint16(body[3:])+1
	if width > dvbCanvas || height > dvbCanvas {
		return dvbRefusal("the caption display size is invalid.")
	}
	window := captionRect{width: uint16(width), height: uint16(height)}
	if len(body) == 13 {
		x0, x1, y0, y1 := captionUint16(body[5:]), captionUint16(body[7:]), captionUint16(body[9:]), captionUint16(body[11:])
		if x1 < x0 || y1 < y0 || x1 >= width || y1 >= height {
			return dvbRefusal("the caption display window is invalid.")
		}
		window = captionRect{uint16(x0), uint16(y0), uint16(x1 - x0 + 1), uint16(y1 - y0 + 1)}
	}
	if current.skip {
		return nil
	}
	if s.legacy {
		return dvbRefusal("the caption display size is ambiguous.")
	}
	if s.track.width != 0 && (s.track.width != width || s.track.height != height) {
		return dvbRefusal("the caption display size changes.")
	}
	s.track.width, s.track.height, s.window = width, height, window
	return nil
}

func (s *dvbIndex) pageDefinition(body []byte, composition bool) error {
	current := s.set
	if !composition {
		return dvbRefusal("a caption page is sent on a shared page.")
	}
	if current.page {
		return dvbRefusal("a caption update has two page compositions.")
	}
	current.page = true
	if len(body) < 2 || (len(body)-2)%6 != 0 {
		return dvbRefusal("a caption page composition is malformed.")
	}
	timeout, version, state := body[0], int(body[1]>>4), body[1]>>2&3
	if state == 3 {
		return dvbRefusal("a caption page uses a reserved state.")
	}
	count := (len(body) - 2) / 6
	if count > dvbRegionsPerPage {
		return dvbRefusal("a caption page shows too many regions.")
	}
	if !s.budget.reserve(64 + count*48) {
		return dvbMemory()
	}
	regions := make([]dvbPageRegion, 0, count)
	var seen [256]bool
	for data := body[2:]; len(data) != 0; data = data[6:] {
		id := data[0]
		if seen[id] {
			return dvbRefusal("a caption page repeats a region.")
		}
		seen[id] = true
		regions = append(regions, dvbPageRegion{id: id, point: bitmapPoint{captionUint16(data[2:]), captionUint16(data[4:])}})
	}
	switch {
	case state == 2 || (state == 1 && !s.acquired):
		s.resetEpoch()
		s.acquired = true
	case !s.acquired:
		current.skip = true
		return nil
	case version == s.page.version:
		if timeout != s.page.timeout || !slices.Equal(regions, s.page.regions) {
			return dvbRefusal("a caption page changes without a new version.")
		}
	}
	if !current.display && !current.skip && s.track.width == 0 {
		s.legacy = true
		s.track.width, s.track.height = 720, 576
		s.window = captionRect{width: 720, height: 576}
	}
	s.page = dvbPage{version: version, timeout: timeout, regions: regions}
	return nil
}

func (s *dvbIndex) regionDefinition(body []byte, composition bool) error {
	if !composition {
		return dvbRefusal("a caption region is sent on a shared page.")
	}
	if len(body) < 10 {
		return dvbRefusal("a caption region is malformed.")
	}
	id, version, fill := body[0], body[1]>>4, body[1]&0x08 != 0
	width, height := captionUint16(body[2:]), captionUint16(body[4:])
	compatibility, depthCode, clut := int(body[6]>>5), body[6]>>2&7, body[7]
	if depthCode < 1 || depthCode > 3 {
		return dvbRefusal("a caption region uses a reserved depth.")
	}
	if compatibility < 1 || compatibility > 3 {
		return dvbRefusal("a caption region uses a reserved colour level.")
	}
	depth := 2 << (depthCode - 1)
	background := uint16(body[8])
	if depth == 4 {
		background = uint16(body[9] >> 4)
	} else if depth == 2 {
		background = uint16(body[9] >> 2 & 3)
	}
	if width == 0 || height == 0 {
		return dvbRefusal("a caption region has no size.")
	}
	if width > dvbCanvas || height > dvbCanvas {
		return dvbRefusal("a caption region is larger than any caption display.")
	}
	objects, err := dvbRegionPictures(body[10:], width, height)
	if err != nil {
		return err
	}
	if s.set.skip {
		return nil
	}
	if s.track.width != 0 && (width > int(s.window.width) || height > int(s.window.height)) {
		return dvbRefusal("a caption region is larger than its display.")
	}
	region := s.regions[id]
	if region != nil {
		if region.width != width || region.height != height || region.depth != depth || region.compatibility != compatibility || region.clut != clut {
			return dvbRefusal("a caption region changes its size or colours within an epoch.")
		}
		if region.version == version {
			if !bytes.Equal(region.body, body) {
				return dvbRefusal("a caption region changes without a new version.")
			}
			return nil
		}
	} else {
		if len(s.regions) >= dvbRegionsPerEpoch {
			return dvbRefusal("an epoch has too many caption regions.")
		}
		pixels := width * height
		bits := pixels * depth
		for _, other := range s.regions {
			bits += other.width * other.height * other.depth
		}
		if bits > dvbPixelBufferBits {
			return dvbRefusal("the caption regions exceed the subtitle decoder’s pixel memory.")
		}
		if !s.budget.reserve(pixels*2 + 512) {
			return dvbMemory()
		}
		region = &dvbRegion{width: width, height: height, depth: depth, compatibility: compatibility, clut: clut,
			pixels: make([]uint16, pixels), changed: true, drawn: make(map[dvbRegionPicture]bool)}
		for i := range region.pixels {
			region.pixels[i] = 256
		}
		s.regionOrder = append(s.regionOrder, id)
	}
	if !s.budget.reserve(128 + len(objects)*48) {
		return dvbMemory()
	}
	region.version, region.body, region.objects = version, body, objects
	if fill {
		if err := s.charge(width * height); err != nil {
			return err
		}
		for i := range region.pixels {
			region.pixels[i] = background
		}
		region.changed = true
		clear(region.drawn)
	}
	s.regions[id] = region
	if !s.set.modified[id] {
		s.set.regionOrder = append(s.set.regionOrder, id)
		s.set.modified[id] = true
	}
	return nil
}

func dvbRegionPictures(data []byte, width, height int) ([]dvbRegionPicture, error) {
	objects := make([]dvbRegionPicture, 0, min(dvbObjectsPerRegion, len(data)/6))
	for len(data) > 0 {
		if len(data) < 6 {
			return nil, dvbRefusal("a caption region is malformed.")
		}
		id := uint16(captionUint16(data))
		kind, provider := data[2]>>6, data[2]>>4&3
		x, y := captionUint16(data[2:])&0xfff, captionUint16(data[4:])&0xfff
		switch {
		case kind == 1 || kind == 2:
			return nil, dvbRefusal("this track uses character-coded captions, which cannot be shown.")
		case kind == 3:
			return nil, dvbRefusal("a caption region uses a reserved image type.")
		case provider == 1:
			return nil, dvbRefusal("this track uses captions stored in the receiver.")
		case provider != 0:
			return nil, dvbRefusal("a caption region uses a reserved image source.")
		case x >= width || y >= height:
			return nil, dvbRefusal("a caption image lies outside its region.")
		}
		if len(objects) >= dvbObjectsPerRegion {
			return nil, dvbRefusal("a caption region lists too many images.")
		}
		objects = append(objects, dvbRegionPicture{object: id, point: bitmapPoint{x, y}})
		data = data[6:]
	}
	return objects, nil
}

func (s *dvbIndex) objectDefinition(ctx context.Context, page uint16, body []byte) error {
	if len(body) < 3 {
		return dvbRefusal("a caption image is malformed.")
	}
	id := uint16(captionUint16(body))
	switch body[2] >> 2 & 3 {
	case 1:
		return dvbRefusal("this track uses character-coded captions, which cannot be shown.")
	case 2:
		return dvbRefusal("this track uses progressive (UHD) image coding, which cannot be shown yet.")
	case 3:
		return dvbRefusal("a caption image uses a reserved coding.")
	}
	if len(body) < 7 {
		return dvbRefusal("a caption image is malformed.")
	}
	top, bottom := captionUint16(body[3:]), captionUint16(body[5:])
	stuffing := len(body) - 7 - top - bottom
	if stuffing < 0 || stuffing > 1 {
		return dvbRefusal("a caption image has malformed field lengths.")
	}
	if top == 0 {
		return dvbRefusal("a caption image has no pixel data.")
	}
	var targets []dvbTarget
	if !s.set.skip {
		var err error
		targets, err = s.objectTargets(id, page)
		if err != nil {
			return err
		}
	}
	nonModifying := body[2]&2 != 0
	topData := body[7 : 7+top]
	inherited, err := s.field(ctx, topData, 0, targets, nonModifying, 0)
	if err != nil {
		return err
	}
	bottomData := body[7+top : 7+top+bottom]
	if bottom == 0 {
		bottomData, inherited = topData, 0
	}
	if _, err := s.field(ctx, bottomData, 1, targets, nonModifying, inherited); err != nil {
		return err
	}
	for _, target := range targets {
		target.region.drawn[dvbRegionPicture{object: id, point: target.point}] = true
	}
	return nil
}

func (s *dvbIndex) objectTargets(id, page uint16) ([]dvbTarget, error) {
	if previous, ok := s.objectPages[id]; ok {
		if previous != page {
			return nil, dvbRefusal("two caption pages define the same image.")
		}
	} else {
		if len(s.objectPages) >= dvbObjectsPerEpoch {
			return nil, dvbRefusal("an epoch has too many caption images.")
		}
		if !s.budget.reserve(64) {
			return nil, dvbMemory()
		}
		s.objectPages[id] = page
	}
	count := 0
	for _, region := range s.regionOrder {
		for _, picture := range s.regions[region].objects {
			if picture.object == id {
				count++
			}
		}
	}
	if !s.budget.reserve(64 + count*32) {
		return nil, dvbMemory()
	}
	targets := make([]dvbTarget, 0, count)
	for _, regionID := range s.regionOrder {
		region := s.regions[regionID]
		for _, picture := range region.objects {
			if picture.object == id {
				targets = append(targets, dvbTarget{region: region, point: picture.point})
			}
		}
	}
	s.set.sent[id] = true
	return targets, nil
}
