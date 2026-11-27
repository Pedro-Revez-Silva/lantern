package vod

import (
	"bytes"
	"context"
	"encoding/binary"
	"math/bits"
)

const DVDTrackBytes = 48 * 1048576

func dvdRefusal(reason string) error {
	return &Failure{Status: 409, Message: "These DVD captions can't be shown: " + reason}
}

func dvdMemory() error { return dvdRefusal("the caption index exceeds its memory budget.") }

func dvdMalformed() error { return dvdRefusal("the extracted caption stream is malformed.") }

func dvdVint(data []byte, limit int, marker bool) (uint64, int, bool) {
	if len(data) == 0 {
		return 0, 0, false
	}
	length := 1 + bits.LeadingZeros8(data[0])
	if length > limit || length > len(data) {
		return 0, 0, false
	}
	first := data[0]
	if !marker {
		first &= byte(0xff >> length)
	}
	value := uint64(first)
	for _, part := range data[1:length] {
		value = value*256 + uint64(part)
	}
	unknown := !marker && value == (1<<(7*length))-1
	return value, length, unknown
}

func dvdElement(data []byte) (id uint64, size uint64, rest []byte, unknown bool, err error) {
	id, length, _ := dvdVint(data, 4, true)
	if length == 0 {
		return 0, 0, nil, false, dvdMalformed()
	}
	data = data[length:]
	size, length, unknown = dvdVint(data, 8, false)
	if length == 0 {
		return 0, 0, nil, false, dvdMalformed()
	}
	return id, size, data[length:], unknown, nil
}

func dvdChildren(ctx context.Context, data []byte, visit func(id uint64, body []byte) error) error {
	for len(data) > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		id, size, rest, unknown, err := dvdElement(data)
		if err != nil || unknown || size > uint64(len(rest)) {
			return dvdMalformed()
		}
		if err := visit(id, rest[:size]); err != nil {
			return err
		}
		data = rest[size:]
	}
	return nil
}

func dvdUnsigned(data []byte) (int64, error) {
	if len(data) > 6 {
		return 0, dvdMalformed()
	}
	var value int64
	for _, b := range data {
		value = value*256 + int64(b)
	}
	return value, nil
}

type dvdPacket struct {
	ms   int64
	data []byte
}

type dvdExtraction struct {
	track   int64
	scale   int64
	private []byte
	packets []dvdPacket
	budget  *captionBudget
}

func readDVDExtraction(ctx context.Context, data []byte, budget *captionBudget) (dvdExtraction, error) {
	id, size, rest, unknown, err := dvdElement(data)
	if err != nil || id != 0x1a45dfa3 || unknown || size > uint64(len(rest)) {
		return dvdExtraction{}, dvdMalformed()
	}
	id, size, rest, unknown, err = dvdElement(rest[size:])
	if err != nil || id != 0x18538067 {
		return dvdExtraction{}, dvdMalformed()
	}
	if !unknown {
		if size > uint64(len(rest)) {
			return dvdExtraction{}, dvdRefusal("the extracted caption stream is truncated.")
		}
		rest = rest[:size]
	}
	x := dvdExtraction{scale: 1000000, budget: budget}
	err = dvdChildren(ctx, rest, func(id uint64, body []byte) error {
		switch id {
		case 0x1549a966:
			return dvdChildren(ctx, body, func(id uint64, body []byte) error {
				if id != 0x2ad7b1 {
					return nil
				}
				var err error
				x.scale, err = dvdUnsigned(body)
				return err
			})
		case 0x1654ae6b:
			return dvdChildren(ctx, body, func(id uint64, body []byte) error {
				if id == 0xae {
					return x.readTrack(ctx, body)
				}
				return nil
			})
		case 0x1f43b675:
			return x.readCluster(ctx, body)
		}
		return nil
	})
	if err != nil {
		return dvdExtraction{}, err
	}
	if x.track == 0 {
		return dvdExtraction{}, dvdRefusal("the extracted stream is not a DVD caption track.")
	}
	if x.scale != 1000000 {
		return dvdExtraction{}, dvdRefusal("caption times are not in exact milliseconds.")
	}
	return x, nil
}

func (x *dvdExtraction) readTrack(ctx context.Context, data []byte) error {
	if x.track != 0 {
		return dvdRefusal("the extracted caption stream has more than one track.")
	}
	var number, kind int64
	var codec []byte
	err := dvdChildren(ctx, data, func(id uint64, body []byte) error {
		var err error
		switch id {
		case 0xd7:
			number, err = dvdUnsigned(body)
		case 0x83:
			kind, err = dvdUnsigned(body)
		case 0x86:
			codec = body
		case 0x63a2:
			x.private = body
		case 0x6d80:
			return dvdRefusal("the extracted caption stream is encoded.")
		}
		return err
	})
	if err != nil {
		return err
	}
	if kind != 0x11 || !bytes.Equal(bytes.TrimRight(codec, "\x00"), []byte("S_VOBSUB")) || number == 0 {
		return dvdRefusal("the extracted stream is not a DVD caption track.")
	}
	x.track = number
	return nil
}

func (x *dvdExtraction) readCluster(ctx context.Context, data []byte) error {
	if x.track == 0 {
		return dvdMalformed()
	}
	var cluster int64
	hasTime := false
	return dvdChildren(ctx, data, func(id uint64, body []byte) error {
		switch id {
		case 0xe7:
			var err error
			cluster, err = dvdUnsigned(body)
			hasTime = true
			return err
		case 0xa3:
			return x.readBlock(cluster, hasTime, body)
		case 0xa0:
			seen := false
			return dvdChildren(ctx, body, func(id uint64, body []byte) error {
				if id != 0xa1 {
					return nil
				}
				if seen {
					return dvdMalformed()
				}
				seen = true
				return x.readBlock(cluster, hasTime, body)
			})
		}
		return nil
	})
}

func (x *dvdExtraction) readBlock(cluster int64, hasTime bool, data []byte) error {
	number, size, unknown := dvdVint(data, 8, false)
	if int64(number) != x.track || unknown || len(data)-size < 3 || !hasTime || data[size+2]&0x06 != 0 {
		return dvdMalformed()
	}
	body := data[size+3:]
	if len(body) == 0 {
		return dvdRefusal("a caption packet is empty.")
	}
	if len(x.packets) >= 30000 {
		return dvdRefusal("the caption track has too many changes.")
	}
	if !x.budget.reserve(96) {
		return dvdMemory()
	}
	ms := cluster + int64(int16(binary.BigEndian.Uint16(data[size:])))
	x.packets = append(x.packets, dvdPacket{ms: ms, data: body})
	return nil
}
