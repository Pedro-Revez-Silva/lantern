package vod

import "context"

const dvdMaxControls = 64

type dvdPoint struct{ x, y int }

type dvdArea struct{ first, last dvdPoint }

type dvdOffsets struct{ top, bottom int }

type dvdCommand struct {
	kind    byte
	colors  [4]byte
	area    dvdArea
	offsets dvdOffsets
}

type dvdSequence struct {
	date     int
	commands []dvdCommand
}

type dvdUnit struct {
	data      []byte
	table     int
	sequences []dvdSequence
}

func readDVDUnit(ctx context.Context, data []byte, budget *captionBudget) (dvdUnit, error) {
	if len(data) < 4 {
		return dvdUnit{}, dvdRefusal("a caption packet is truncated.")
	}
	size, table := pgsUint16(data), pgsUint16(data[2:])
	if size == 0 {
		return dvdUnit{}, dvdRefusal("this track uses HD subpictures, which cannot be shown yet.")
	}
	if size > len(data) {
		return dvdUnit{}, dvdRefusal("a caption packet is truncated.")
	}
	if table < 4 || table+5 > size {
		return dvdUnit{}, dvdRefusal("a caption packet has a malformed control table.")
	}
	unit := dvdUnit{data: data[:size], table: table}
	last := 0
	for at := table; ; {
		if err := ctx.Err(); err != nil {
			return dvdUnit{}, err
		}
		if len(unit.sequences) >= dvdMaxControls {
			return dvdUnit{}, dvdRefusal("a caption packet has too many control sequences.")
		}
		if at+5 > size {
			return dvdUnit{}, dvdRefusal("a caption control sequence is truncated.")
		}
		if !budget.reserve(64) {
			return dvdUnit{}, dvdMemory()
		}
		date, next := pgsUint16(data[at:]), pgsUint16(data[at+2:])
		if date < last {
			return dvdUnit{}, dvdRefusal("caption control times go backwards.")
		}
		last = date
		sequence := dvdSequence{date: date}
		rest := unit.data[at+4:]
		for {
			if len(rest) == 0 {
				return dvdUnit{}, dvdRefusal("a caption control sequence is truncated.")
			}
			if rest[0] == 0xff {
				rest = rest[1:]
				break
			}
			if !budget.reserve(128) {
				return dvdUnit{}, dvdMemory()
			}
			command, length, err := readDVDCommand(rest[0], rest[1:])
			if err != nil {
				return dvdUnit{}, err
			}
			sequence.commands = append(sequence.commands, command)
			rest = rest[1+length:]
		}
		unit.sequences = append(unit.sequences, sequence)
		if next == at {
			return unit, nil
		}
		if next < size-len(rest) || next+5 > size {
			return dvdUnit{}, dvdRefusal("a caption control chain is malformed.")
		}
		at = next
	}
}

func readDVDCommand(kind byte, data []byte) (dvdCommand, int, error) {
	command := dvdCommand{kind: kind}
	switch kind {
	case 0, 1, 2:
		return command, 0, nil
	case 3, 4:
		if len(data) >= 2 {
			command.colors = [4]byte{data[1] & 15, data[1] >> 4, data[0] & 15, data[0] >> 4}
			return command, 2, nil
		}
	case 5:
		if len(data) >= 6 {
			command.area = dvdArea{dvdPoint{dvdCoord(data[0], data[1]>>4), dvdCoord(data[3], data[4]>>4)},
				dvdPoint{int(data[1]&15)<<8 | int(data[2]), int(data[4]&15)<<8 | int(data[5])}}
			return command, 6, nil
		}
	case 6:
		if len(data) >= 4 {
			command.offsets = dvdOffsets{pgsUint16(data), pgsUint16(data[2:])}
			return command, 4, nil
		}
	case 7:
		return command, 0, dvdRefusal("this track uses colour-change regions, which cannot be shown yet.")
	default:
		return command, 0, dvdRefusal("a caption packet contains an unknown command.")
	}
	return command, 0, dvdRefusal("a caption control sequence is truncated.")
}

func dvdCoord(high, low byte) int { return int(high)<<4 | int(low) }

func walkDVDFields(ctx context.Context, data []byte, offsets dvdOffsets, width, height int, pixels []byte) (int, error) {
	consumed := 0
	for parity, offset := range [2]int{offsets.top, offsets.bottom} {
		nibble := offset * 2
		for y := parity; y < height; y += 2 {
			if err := ctx.Err(); err != nil {
				return 0, err
			}
			for x := 0; x < width; {
				value := 0
				for threshold := 1; value < threshold && threshold <= 0x40; threshold <<= 2 {
					if nibble >= 2*len(data) {
						return 0, dvdRefusal("a caption image has truncated pixel data.")
					}
					part := data[nibble/2]
					if nibble&1 != 0 {
						part &= 15
					} else {
						part >>= 4
					}
					value = value<<4 | int(part)
					nibble++
				}
				run := value >> 2
				if run == 0 {
					run = width - x
				}
				if run > width-x {
					return 0, dvdRefusal("a caption image has a malformed row.")
				}
				if pixels != nil {
					row := pixels[y*width+x : y*width+x+run]
					for i := range row {
						row[i] = byte(value & 3)
					}
				}
				x += run
			}
			nibble += nibble & 1
		}
		consumed += nibble/2 - offset
	}
	return consumed, nil
}
