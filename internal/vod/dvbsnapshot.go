package vod

import (
	"bytes"
	"context"
	"encoding/binary"
)

type dvbColorBox struct {
	code uint16
	box  dvbScreenBox
}

type dvbSnapshot struct {
	width, height int
	rle           []byte
	undefined     bool
	boxes         []dvbColorBox
	serial        int
	crops         map[int]captionRect
}

func (s *dvbIndex) snapshot(ctx context.Context, region *dvbRegion) (*dvbSnapshot, error) {
	if !region.changed && region.shot != nil {
		return region.shot, nil
	}
	width, height := region.width, region.height
	pixels := width * height
	if err := s.charge(pixels); err != nil {
		return nil, err
	}
	worst := pixels * 4
	if len(s.scratch) < worst {
		if !s.budget.reserve(worst - len(s.scratch)) {
			return nil, dvbMemory()
		}
		s.scratch = make([]byte, worst)
	}
	rle := s.scratch[:0]
	var colors [256]dvbScreenBox
	seen, undefined := 0, false
	for y := range height {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		row := region.pixels[y*width : (y+1)*width]
		for x := 0; x < width; {
			color := row[x]
			end := x + 1
			for end < width && row[end] == color {
				end++
			}
			value := uint64(end-x) << 1
			if color == 256 {
				rle = binary.AppendUvarint(rle, value|1)
				undefined = true
			} else {
				rle = append(binary.AppendUvarint(rle, value), byte(color))
				box := &colors[color]
				if box.right == 0 {
					*box = dvbScreenBox{left: x, top: y, right: end, bottom: y + 1}
					seen++
				} else {
					box.left, box.right, box.bottom = min(box.left, x), max(box.right, end), y+1
				}
			}
			x = end
		}
	}
	region.changed = false
	if previous := region.shot; previous != nil && bytes.Equal(previous.rle, rle) {
		return previous, nil
	}
	if err := s.keep(len(rle) + 512 + seen*20); err != nil {
		return nil, err
	}
	boxes := make([]dvbColorBox, 0, seen)
	for code, box := range colors {
		if box.right != 0 {
			boxes = append(boxes, dvbColorBox{code: uint16(code), box: box})
		}
	}
	region.shot = &dvbSnapshot{width: width, height: height, rle: bytes.Clone(rle), undefined: undefined,
		boxes: boxes, serial: -1, crops: make(map[int]captionRect)}
	return region.shot, nil
}

func (p *dvbSnapshot) undefinedCode() (int, error) {
	if !p.undefined {
		return 256, nil
	}
	var used [256]bool
	for _, color := range p.boxes {
		used[color.code] = true
	}
	for code := 255; code >= 0; code-- {
		if !used[code] {
			return code, nil
		}
	}
	return 0, dvbRefusal("a caption region has undrawn pixels and no free colour.")
}

func dvbCrop(boxes []dvbColorBox, palette *captionPalette) captionRect {
	left, top, right, bottom := dvbCanvas, dvbCanvas, 0, 0
	for _, color := range boxes {
		if palette[int(color.code)*4+3] == 0 {
			continue
		}
		left, top = min(left, color.box.left), min(top, color.box.top)
		right, bottom = max(right, color.box.right), max(bottom, color.box.bottom)
	}
	if right <= left {
		return captionRect{}
	}
	return captionRect{uint16(left), uint16(top), uint16(right - left), uint16(bottom - top)}
}

func (s *dvbIndex) place(ctx context.Context, region *dvbRegion, x, y int) (*captionPlacement, error) {
	shot, err := s.snapshot(ctx, region)
	if err != nil {
		return nil, err
	}
	undefined, err := shot.undefinedCode()
	if err != nil {
		return nil, err
	}
	serial, err := s.palette(region, undefined)
	if err != nil {
		return nil, err
	}
	crop, ok := shot.crops[serial]
	if !ok {
		if err := s.keep(64); err != nil {
			return nil, err
		}
		crop = dvbCrop(shot.boxes, s.track.palettes[serial])
		shot.crops[serial] = crop
	}
	if crop.width == 0 {
		return nil, nil
	}
	if shot.serial < 0 {
		if err := s.keep(256); err != nil {
			return nil, err
		}
		shot.serial = len(s.track.objects)
		s.track.objects = append(s.track.objects, dvbSnapshotObject(shot.rle, shot.width, shot.height, byte(undefined)))
	}
	placement := &captionPlacement{object: shot.serial, palette: serial, x: x + int(crop.x), y: y + int(crop.y)}
	if int(crop.width) != shot.width || int(crop.height) != shot.height {
		placement.crop = crop
	}
	return placement, nil
}

func dvbSnapshotObject(rle []byte, width, height int, undefined byte) captionObject {
	return captionObject{width: width, height: height, decode: func(ctx context.Context, out []byte) error {
		read, written := 0, 0
		for steps := 0; written < len(out); steps++ {
			if steps&4095 == 0 {
				if err := ctx.Err(); err != nil {
					return err
				}
			}
			value, size := binary.Uvarint(rle[read:])
			if size <= 0 || value>>1 == 0 || value>>1 > uint64(len(out)-written) {
				return dvbRefusal("a caption image has malformed snapshot data.")
			}
			read += size
			color := undefined
			if value&1 == 0 {
				if read >= len(rle) {
					return dvbRefusal("a caption image has malformed snapshot data.")
				}
				color = rle[read]
				read++
			}
			run := int(value >> 1)
			pixels := out[written : written+run]
			for i := range pixels {
				pixels[i] = color
			}
			written += run
		}
		return nil
	}}
}
