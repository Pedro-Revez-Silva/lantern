package vod

import (
	"context"
	"encoding/binary"
)

const (
	DVBTrackBytes      = 48 * 1048576
	dvbPacketBytes     = 1048576
	dvbPacketLimit     = 30000
	dvbTSSize          = 188
	dvbTimestampWrap   = 1 << 33
	dvbPreStartTicks   = 60 * 90000
	dvbElementaryStart = 0x000001bd
)

func dvbRefusal(reason string) error {
	return &Failure{Status: 409, Message: "These DVB captions can't be shown: " + reason}
}

func dvbMemory() error { return dvbRefusal("the caption index exceeds its memory budget.") }

type dvbPacket struct {
	ticks int64
	data  []byte
}

type dvbService struct {
	composition, ancillary uint16
	language               [3]byte
	subtitleType           byte
}

type dvbPES struct {
	parts  [][]byte
	size   int
	target int
}

type dvbTransport struct {
	origin                    int64
	program, pmt, subtitlePID int
	service                   *dvbService
	counters                  map[int]byte
	packets                   []dvbPacket
	pending                   *dvbPES
	budget                    captionBudget
}

func readDVBExtraction(ctx context.Context, data []byte, origin int64, maximum int) (*dvbTransport, error) {
	if origin < -maxSafeInteger || origin > maxSafeInteger {
		return nil, dvbRefusal("the source clock origin is unknown.")
	}
	if maximum < 0 {
		return nil, dvbRefusal("the caption index memory budget is invalid.")
	}
	if len(data) > DVBTrackBytes {
		return nil, dvbRefusal("the caption track is too large.")
	}
	if len(data) == 0 || len(data)%dvbTSSize != 0 {
		return nil, dvbRefusal("the extracted caption transport is truncated.")
	}
	t := &dvbTransport{origin: origin, pmt: -1, subtitlePID: -1, counters: make(map[int]byte),
		budget: captionBudget{bytes: len(data), maximum: min(maximum, BitmapIndexBytes)}}
	if !t.budget.reserve(2048) {
		return nil, dvbMemory()
	}
	for len(data) > 0 {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := t.packet(data[:dvbTSSize]); err != nil {
			return nil, err
		}
		data = data[dvbTSSize:]
	}
	if t.pending != nil {
		if err := t.finishPES(); err != nil {
			return nil, err
		}
	}
	if t.service == nil || len(t.packets) == 0 {
		return nil, dvbRefusal("the caption track is empty.")
	}
	return t, nil
}

func (t *dvbTransport) packet(packet []byte) error {
	pid := captionUint16(packet[1:]) & 0x1fff
	start := packet[1]&0x40 != 0
	control := (packet[3] >> 4) & 3
	if packet[0] != 0x47 || packet[1]&0x80 != 0 || packet[3]&0xc0 != 0 || control == 0 {
		return dvbRefusal("the extracted caption transport is malformed.")
	}
	from := 4
	if control&2 != 0 {
		from = 5 + int(packet[4])
		if from > dvbTSSize || (control&1 == 0 && from != dvbTSSize) {
			return dvbRefusal("the extracted caption transport is malformed.")
		}
		if packet[4] != 0 && packet[5]&0x80 != 0 {
			return dvbRefusal("the extracted caption transport has a discontinuity.")
		}
	}
	if control&1 == 0 || pid == 0x1fff {
		return nil
	}
	if from >= dvbTSSize {
		return dvbRefusal("the extracted caption transport has no payload.")
	}
	counter := packet[3] & 15
	if previous, ok := t.counters[pid]; ok && counter != (previous+1)%16 {
		return dvbRefusal("the extracted caption transport has missing or repeated packets.")
	}
	t.counters[pid] = counter
	if len(t.counters) > 4 {
		return dvbRefusal("the extracted caption transport has unexpected tracks.")
	}
	payload := packet[from:]
	switch {
	case pid == 0:
		if !start {
			return dvbRefusal("the caption programme map is fragmented.")
		}
		return t.readPAT(payload)
	case pid == t.pmt:
		if !start {
			return dvbRefusal("the caption service map is fragmented.")
		}
		return t.readPMT(payload)
	case pid == 17:
		return nil
	case pid == t.subtitlePID && t.service != nil:
		return t.addPES(payload, start)
	default:
		return dvbRefusal("the extracted caption transport has an unexpected track.")
	}
}

func dvbCRC(data []byte) uint32 {
	stamp := uint32(0xffffffff)
	for _, value := range data {
		stamp ^= uint32(value) << 24
		for range 8 {
			if stamp&0x80000000 != 0 {
				stamp = stamp<<1 ^ 0x04c11db7
			} else {
				stamp <<= 1
			}
		}
	}
	return stamp
}

func dvbSection(payload []byte, table byte) ([]byte, error) {
	invalid := func() error { return dvbRefusal("the caption service map is malformed.") }
	if len(payload) < 4 || payload[0] != 0 {
		return nil, invalid()
	}
	s := payload[1:]
	length := captionUint16(s[1:]) & 0xfff
	end := 3 + length
	if s[0] != table || s[1]&0xf0 != 0xb0 || length < 9 || length > 1021 || end > len(s) ||
		s[5]&1 == 0 || s[6] != 0 || s[7] != 0 || dvbCRC(s[:end]) != 0 {
		return nil, invalid()
	}
	for _, value := range s[end:] {
		if value != 0xff {
			return nil, invalid()
		}
	}
	return s[:end-4], nil
}

func (t *dvbTransport) readPAT(payload []byte) error {
	s, err := dvbSection(payload, 0)
	if err != nil {
		return err
	}
	if (len(s)-8)%4 != 0 {
		return dvbRefusal("the caption programme map is malformed.")
	}
	found := false
	for data := s[8:]; len(data) > 0; data = data[4:] {
		program, pid := captionUint16(data), captionUint16(data[2:])&0x1fff
		if program == 0 {
			continue
		}
		if found || pid < 32 || pid == 0x1fff {
			return dvbRefusal("the extracted caption stream has more than one programme.")
		}
		if t.program != 0 && (t.program != program || t.pmt != pid) {
			return dvbRefusal("the caption service map changes during extraction.")
		}
		t.program, t.pmt, found = program, pid, true
	}
	if !found {
		return dvbRefusal("the extracted caption stream has no programme.")
	}
	return nil
}

func (t *dvbTransport) readPMT(payload []byte) error {
	s, err := dvbSection(payload, 2)
	if err != nil {
		return err
	}
	if len(s) < 12 || captionUint16(s[3:]) != t.program {
		return dvbRefusal("the caption service map is malformed.")
	}
	at := 12 + captionUint16(s[10:])&0xfff
	if at > len(s) {
		return dvbRefusal("the caption service map is truncated.")
	}
	data := s[at:]
	var found *dvbService
	if len(data) != 0 {
		if len(data) < 5 || data[0] != 6 {
			return dvbRefusal("the extracted caption stream has an unexpected track.")
		}
		pid, end := captionUint16(data[1:])&0x1fff, 5+captionUint16(data[3:])&0xfff
		if pid < 32 || pid == 0x1fff || end > len(data) {
			return dvbRefusal("the caption service map is malformed.")
		}
		if t.subtitlePID >= 0 && t.subtitlePID != pid {
			return dvbRefusal("the caption service map changes during extraction.")
		}
		t.subtitlePID = pid
		for descriptors := data[5:end]; len(descriptors) > 0; {
			if len(descriptors) < 2 || int(descriptors[1]) > len(descriptors)-2 {
				return dvbRefusal("the caption page descriptor is malformed.")
			}
			length := int(descriptors[1])
			if descriptors[0] == 0x59 {
				if found != nil || length != 8 {
					return dvbRefusal("this caption track does not identify exactly one subtitle service.")
				}
				found, err = readDVBService(descriptors[2 : 2+length])
				if err != nil {
					return err
				}
			}
			descriptors = descriptors[2+length:]
		}
		if end != len(data) {
			return dvbRefusal("the extracted caption stream has an unexpected track.")
		}
	}
	if found == nil || captionUint16(s[8:])&0x1fff != t.subtitlePID {
		return dvbRefusal("the caption service has no unambiguous page descriptor.")
	}
	if t.service != nil && *t.service != *found {
		return dvbRefusal("the caption page descriptor changes during extraction.")
	}
	t.service = found
	return nil
}

func readDVBService(data []byte) (*dvbService, error) {
	service := &dvbService{subtitleType: data[3], composition: binary.BigEndian.Uint16(data[4:]), ancillary: binary.BigEndian.Uint16(data[6:])}
	for i, value := range data[:3] {
		value &= 0x7f
		if value < 'a' || value > 'z' {
			return nil, dvbRefusal("the caption page descriptor is malformed.")
		}
		service.language[i] = value
	}
	return service, nil
}

func (t *dvbTransport) addPES(payload []byte, start bool) error {
	if start {
		if t.pending != nil {
			if err := t.finishPES(); err != nil {
				return err
			}
		}
		if len(payload) < 6 || binary.BigEndian.Uint32(payload) != dvbElementaryStart {
			return dvbRefusal("the extracted caption packet is malformed.")
		}
		length := captionUint16(payload[4:])
		if !t.budget.reserve(64) {
			return dvbMemory()
		}
		t.pending = &dvbPES{target: -1}
		if length > 0 {
			t.pending.target = length + 6
		}
	}
	current := t.pending
	if current == nil {
		return dvbRefusal("a caption packet has no start.")
	}
	if len(payload) > dvbPacketBytes-current.size {
		return dvbRefusal("a caption packet exceeds its size limit.")
	}
	if current.target >= 0 && len(payload) > current.target-current.size {
		return dvbRefusal("a caption packet has trailing bytes.")
	}
	if !t.budget.reserve(128) {
		return dvbMemory()
	}
	current.parts = append(current.parts, payload)
	current.size += len(payload)
	if current.size == current.target {
		return t.finishPES()
	}
	return nil
}

func dvbTimestamp(data []byte, prefix byte) (int64, error) {
	if len(data) < 5 || data[0]>>4 != prefix || data[0]&1 == 0 || data[2]&1 == 0 || data[4]&1 == 0 {
		return 0, dvbRefusal("a caption packet has no valid presentation time.")
	}
	return int64(data[0]>>1&7)<<30 | int64(data[1])<<22 | int64(data[2]>>1)<<15 | int64(data[3])<<7 | int64(data[4]>>1), nil
}

func (t *dvbTransport) finishPES() error {
	current := t.pending
	if current.target >= 0 && current.target != current.size {
		return dvbRefusal("a caption packet is truncated.")
	}
	if !t.budget.reserve(current.size + 512) {
		return dvbMemory()
	}
	pes := make([]byte, 0, current.size)
	for _, part := range current.parts {
		pes = append(pes, part...)
	}
	t.pending = nil
	if len(pes) < 23 || binary.BigEndian.Uint32(pes) != dvbElementaryStart || pes[6]&0xf0 != 0x80 ||
		(pes[7] != 0x80 && pes[7] != 0xc0) || (pes[7] == 0x80 && pes[8] != 5) || (pes[7] == 0xc0 && pes[8] != 10) {
		return dvbRefusal("the extracted caption packet is malformed.")
	}
	prefix := byte(2)
	if pes[7] == 0xc0 {
		prefix = 3
	}
	raw, err := dvbTimestamp(pes[9:], prefix)
	if err != nil {
		return err
	}
	if prefix == 3 {
		decode, err := dvbTimestamp(pes[14:], 1)
		if err != nil {
			return err
		}
		if decode != raw {
			return dvbRefusal("a caption packet has different decode and presentation times.")
		}
	}
	ticks := (raw - t.origin) & (dvbTimestampWrap - 1)
	if ticks >= dvbTimestampWrap-dvbPreStartTicks {
		ticks -= dvbTimestampWrap
	}
	if ticks > captionMaximum*90000 {
		return dvbRefusal("the caption clock is outside the supported duration.")
	}
	body := pes[9+int(pes[8]):]
	if body[0] != 0x20 || body[1] != 0 || body[2] != 0x0f || body[len(body)-1] != 0xff {
		return dvbRefusal("the extracted caption packet is malformed.")
	}
	if n := len(t.packets); n > 0 && ticks < t.packets[n-1].ticks {
		return dvbRefusal("the caption clock goes backwards.")
	}
	if len(t.packets) >= dvbPacketLimit {
		return dvbRefusal("the caption track has too many packets.")
	}
	t.packets = append(t.packets, dvbPacket{ticks: ticks, data: body[2 : len(body)-1]})
	return nil
}
