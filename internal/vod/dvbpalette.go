package vod

import (
	"bytes"
)

var dvbDefaultCLUTs = makeDVBDefaultCLUTs()

func dvbEntry(r, g, b, alpha int) [4]byte {
	if alpha == 0 {
		return [4]byte{16, 128, 128, 0}
	}
	yuv := dvdYCrCb(uint32(r<<16 | g<<8 | b))
	return [4]byte{yuv[0], yuv[1], yuv[2], byte(alpha)}
}

func makeDVBDefaultCLUTs() [3][]byte {
	tables := [3][]byte{make([]byte, 16), make([]byte, 64), make([]byte, 1024)}
	for i, item := range [4][4]byte{
		dvbEntry(0, 0, 0, 0), dvbEntry(255, 255, 255, 255), dvbEntry(0, 0, 0, 255), dvbEntry(127, 127, 127, 255),
	} {
		copy(tables[0][i*4:], item[:])
	}
	for i := range 16 {
		var value [4]byte
		r, g, b := i&1, i>>1&1, i>>2&1
		if i == 0 {
			value = dvbEntry(0, 0, 0, 0)
		} else {
			intensity := 255
			if i >= 8 {
				intensity = 127
			}
			value = dvbEntry(r*intensity, g*intensity, b*intensity, 255)
		}
		copy(tables[1][i*4:], value[:])
	}
	for i := range 256 {
		value := dvbEightBitColor(i)
		copy(tables[2][i*4:], value[:])
	}
	return tables
}

func dvbEightBitColor(i int) [4]byte {
	r, g, b := i&1, i>>1&1, i>>2&1
	rHigh, gHigh, bHigh := i>>4&1, i>>5&1, i>>6&1
	sixth := func(n int) int { return 255 * n / 6 }
	switch {
	case i&0x88 == 0 && i&0x70 == 0:
		if i&7 == 0 {
			return dvbEntry(0, 0, 0, 0)
		}
		return dvbEntry(r*255, g*255, b*255, 63)
	case i&0x80 == 0:
		alpha := 255
		if i&8 != 0 {
			alpha = 127
		}
		return dvbEntry(sixth(2*r+4*rHigh), sixth(2*g+4*gHigh), sixth(2*b+4*bHigh), alpha)
	default:
		light := 0
		if i&8 == 0 {
			light = 3
		}
		return dvbEntry(sixth(r+2*rHigh+light), sixth(g+2*gHigh+light), sixth(b+2*bHigh+light), 255)
	}
}

func dvbDepthIndex(depth int) int {
	switch depth {
	case 2:
		return 0
	case 4:
		return 1
	default:
		return 2
	}
}

func (s *dvbIndex) paletteDefinition(page uint16, body []byte) error {
	if len(body) < 2 {
		return dvbRefusal("a caption palette is malformed.")
	}
	id := body[0]
	var family *dvbPaletteFamily
	if !s.set.skip {
		other := s.service.composition
		if page == s.service.composition {
			other = s.service.ancillary
		}
		if other != page && s.families[dvbFamilyKey{page: other, id: id}] != nil {
			return dvbRefusal("two caption pages define the same palette.")
		}
		key := dvbFamilyKey{page: page, id: id}
		family = s.families[key]
		if family == nil {
			if len(s.families) >= dvbCLUTsPerEpoch {
				return dvbRefusal("an epoch has too many palettes.")
			}
			if !s.budget.reserve(256) {
				return dvbMemory()
			}
			family = new(dvbPaletteFamily)
			s.families[key] = family
		}
	}
	changed := family != nil && family.serial == 0
	for data := body[2:]; len(data) > 0; {
		if len(data) < 2 {
			return dvbRefusal("a caption palette is malformed.")
		}
		index, flags := int(data[0]), data[1]
		var depth int
		switch flags & 0xe0 {
		case 0x80:
			depth = 2
		case 0x40:
			depth = 4
		case 0x20:
			depth = 8
		default:
			return dvbRefusal("a caption palette entry is malformed.")
		}
		color, used, err := dvbPaletteColor(data, flags)
		if err != nil {
			return err
		}
		data = data[used:]
		if index >= 1<<depth {
			return dvbRefusal("a caption palette entry is outside its table.")
		}
		if family == nil {
			continue
		}
		d := dvbDepthIndex(depth)
		table := family.tables[d]
		if table == nil {
			if !s.budget.reserve(1 << (depth + 2)) {
				return dvbMemory()
			}
			table = bytes.Clone(dvbDefaultCLUTs[d])
			family.tables[d] = table
		}
		at := index * 4
		if !bytes.Equal(table[at:at+4], color[:]) {
			copy(table[at:at+4], color[:])
			changed = true
		}
	}
	if family != nil && changed {
		s.familySerial++
		family.serial = s.familySerial
	}
	return nil
}

func dvbPaletteColor(data []byte, flags byte) ([4]byte, int, error) {
	var y, cr, cb, transparency byte
	length := 4
	if flags&1 != 0 {
		if len(data) < 6 {
			return [4]byte{}, 0, dvbRefusal("a caption palette is truncated.")
		}
		y, cr, cb, transparency = data[2], data[3], data[4], data[5]
		length = 6
	} else {
		if len(data) < 4 {
			return [4]byte{}, 0, dvbRefusal("a caption palette is truncated.")
		}
		value := captionUint16(data[2:])
		y, cr, cb, transparency = byte((value>>10)<<2), byte((value>>6&15)<<4), byte((value>>2&15)<<4), byte((value&3)<<6)
	}
	if y == 0 {
		return [4]byte{16, 128, 128, 0}, length, nil
	}
	return [4]byte{y, cr, cb, 255 - transparency}, length, nil
}

func (s *dvbIndex) palette(region *dvbRegion, undefinedCode int) (int, error) {
	own := s.families[dvbFamilyKey{page: s.service.composition, id: region.clut}]
	family := own
	if s.service.ancillary != s.service.composition {
		shared := s.families[dvbFamilyKey{page: s.service.ancillary, id: region.clut}]
		if shared != nil {
			if own != nil {
				return 0, dvbRefusal("two caption pages define the same palette.")
			}
			family = shared
		}
	}
	depth := dvbDepthIndex(region.depth)
	key := dvbPaletteKey{depth: depth, undefined: undefinedCode}
	colors := dvbDefaultCLUTs[depth]
	if family != nil {
		key.serial = family.serial
		if family.tables[depth] != nil {
			colors = family.tables[depth]
		}
	}
	if serial, ok := s.paletteSerials[key]; ok {
		return serial, nil
	}
	if !s.budget.reserve(64) {
		return 0, dvbMemory()
	}
	var palette captionPalette
	copy(palette[:], colors)
	if undefinedCode < 256 {
		copy(palette[undefinedCode*4:], []byte{16, 128, 128, 0})
	}
	serial, ok := s.palettesByContent[palette]
	if !ok {
		if err := s.keep(1024 + 1024 + 160); err != nil {
			return 0, err
		}
		serial = len(s.track.palettes)
		s.track.palettes = append(s.track.palettes, &palette)
		s.palettesByContent[palette] = serial
	}
	s.paletteSerials[key] = serial
	return serial, nil
}
