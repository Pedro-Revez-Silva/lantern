package vod

import "context"

const (
	dvbMap24 = iota
	dvbMap28
	dvbMap48
)

var dvbDefaultMaps = [3][16]uint16{
	{0, 7, 8, 15},
	{0x00, 0x77, 0x88, 0xff},
	{0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff},
}

type dvbBits struct {
	data []byte
	at   int
	err  error
}

func (b *dvbBits) read(count int) int {
	if b.err != nil {
		return 0
	}
	if b.at+count > len(b.data)*8 {
		b.err = dvbRefusal("a caption image has truncated pixel data.")
		return 0
	}
	value := 0
	for range count {
		value = value<<1 | int(b.data[b.at/8]>>(7-b.at%8)&1)
		b.at++
	}
	return value
}

func (b *dvbBits) run(depth int) (count, code int) {
	if code := b.read(depth); code != 0 {
		return 1, code
	}
	switch depth {
	case 2:
		if b.read(1) != 0 {
			return b.read(3) + 3, b.read(2)
		}
		if b.read(1) != 0 {
			return 1, 0
		}
		switch b.read(2) {
		case 0:
			return 0, 0
		case 1:
			return 2, 0
		case 2:
			return b.read(4) + 12, b.read(2)
		default:
			return b.read(8) + 29, b.read(2)
		}
	case 4:
		if b.read(1) == 0 {
			run := b.read(3)
			if run == 0 {
				return 0, 0
			}
			return run + 2, 0
		}
		if b.read(1) == 0 {
			return b.read(2) + 4, b.read(4)
		}
		switch b.read(2) {
		case 0:
			return 1, 0
		case 1:
			return 2, 0
		case 2:
			return b.read(4) + 9, b.read(4)
		default:
			return b.read(8) + 25, b.read(4)
		}
	default:
		if b.read(1) == 0 {
			return b.read(7), 0
		}
		run := b.read(7)
		if run < 3 && b.err == nil {
			b.err = dvbRefusal("a caption image has a malformed run.")
		}
		return run, b.read(8)
	}
}

type dvbTarget struct {
	region *dvbRegion
	point  bitmapPoint
}

type dvbField struct {
	index        *dvbIndex
	targets      []dvbTarget
	maps         [3][16]uint16
	inherited    uint8
	redefined    uint8
	nonModifying bool
	x, line      int
	parity       int
}

func (f *dvbField) put(count, code, depth int) error {
	if count < 1 {
		return dvbRefusal("a caption image has a malformed run.")
	}
	if f.x+count > dvbCanvas || f.line*2+f.parity >= dvbCanvas {
		return dvbRefusal("a caption image is larger than any caption display.")
	}
	for _, target := range f.targets {
		region := target.region
		if depth > region.depth {
			return dvbRefusal("a caption image uses more colours than its region.")
		}
		mapped := uint16(code)
		if depth != region.depth {
			table := dvbMap48
			if depth == 2 {
				table = dvbMap28
				if region.depth == 4 {
					table = dvbMap24
				}
			}
			mask := uint8(1 << table)
			if f.inherited&mask != 0 && f.redefined&mask == 0 {
				return dvbRefusal("a caption image’s colour map is ambiguous between its fields.")
			}
			mapped = f.maps[table][code]
		}
		if f.nonModifying && (code == 1) != (mapped == 1) {
			return dvbRefusal("a caption image’s see-through colour is ambiguous.")
		}
		x, y := target.point.x+f.x, target.point.y+f.line*2+f.parity
		if y >= region.height || x+count > region.width {
			return dvbRefusal("a caption image lies outside its region.")
		}
		if f.nonModifying && code == 1 {
			continue
		}
		if err := f.index.charge(count); err != nil {
			return err
		}
		from := y*region.width + x
		pixels := region.pixels[from : from+count]
		for i := range pixels {
			pixels[i] = mapped
		}
		region.changed = true
	}
	f.x += count
	return nil
}

func (f *dvbField) pixelString(ctx context.Context, data []byte, depth int) (int, error) {
	bits := dvbBits{data: data}
	for {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		count, code := bits.run(depth)
		if bits.err != nil {
			return 0, bits.err
		}
		if count == 0 {
			break
		}
		if err := f.put(count, code, depth); err != nil {
			return 0, err
		}
	}
	if padding := (8 - bits.at%8) % 8; padding > 0 && bits.read(padding) != 0 {
		return 0, dvbRefusal("a caption image has malformed stuffing.")
	}
	return bits.at / 8, bits.err
}

func (f *dvbField) readMap(data []byte, table int) (int, error) {
	length := [3]int{2, 4, 16}[table]
	if len(data) < length {
		return 0, dvbRefusal("a caption colour map is truncated.")
	}
	if table == dvbMap24 {
		f.maps[table] = [16]uint16{uint16(data[0] >> 4), uint16(data[0] & 15), uint16(data[1] >> 4), uint16(data[1] & 15)}
	} else {
		for i, b := range data[:length] {
			f.maps[table][i] = uint16(b)
		}
	}
	f.redefined |= 1 << table
	return length, nil
}

func (s *dvbIndex) field(ctx context.Context, data []byte, parity int, targets []dvbTarget, nonModifying bool, inherited uint8) (uint8, error) {
	field := dvbField{index: s, maps: dvbDefaultMaps, targets: targets, parity: parity, nonModifying: nonModifying, inherited: inherited}
	for len(data) > 0 {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		kind := data[0]
		data = data[1:]
		var consumed int
		var err error
		switch kind {
		case 0x10, 0x11, 0x12:
			consumed, err = field.pixelString(ctx, data, 2<<int(kind-0x10))
		case 0x20, 0x21, 0x22:
			consumed, err = field.readMap(data, int(kind-0x20))
		case 0xf0:
			field.x = 0
			field.line++
		default:
			return 0, dvbRefusal("a caption image contains an unknown data type.")
		}
		if err != nil {
			return 0, err
		}
		data = data[consumed:]
	}
	return field.redefined, nil
}
