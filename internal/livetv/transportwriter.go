package livetv

import (
	"encoding/binary"
)

const (
	transportPacket = 188
	transportClock  = int64(1) << 33
	mp4PMT          = 0x1000
	mp4VideoPID     = 0x100
	mp4AudioPID     = 0x101
)

var mpegCRC = func() [256]uint32 {
	var table [256]uint32
	for i := range table {
		crc := uint32(i) << 24
		for range 8 {
			carry := crc & 0x80000000
			crc <<= 1
			if carry != 0 {
				crc ^= 0x04c11db7
			}
		}
		table[i] = crc
	}
	return table
}()

func mpegCRC32(data []byte) uint32 {
	crc := uint32(0xffffffff)
	for _, v := range data {
		crc = crc<<8 ^ mpegCRC[byte(crc>>24)^v]
	}
	return crc
}

func mp4PAT() []byte {
	body := []byte{0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00}
	return binary.BigEndian.AppendUint32(body, mpegCRC32(body))
}

func mp4ProgramMap(language string) []byte {
	body := []byte{
		0x02, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0x00,
		0x1b, 0xe1, 0x00, 0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00,
	}
	if language != "und" {
		body[2] += 6
		body[21] = 6
		body = append(body, 0x0a, 4)
		body = append(body, language...)
		body = append(body, 0)
	}
	return binary.BigEndian.AppendUint32(body, mpegCRC32(body))
}

func writeTransportStamp(data []byte, prefix byte, value int64) {
	data[0] = prefix<<4 | byte(value>>30)<<1 | 1
	data[1] = byte(value >> 22)
	data[2] = byte(value>>15)<<1 | 1
	data[3] = byte(value >> 7)
	data[4] = byte(value)<<1 | 1
}

func packetizedES(streamID byte, data []byte, pts, dts int64, writeDTS bool) []byte {
	header, flag, length, prefix := 14, byte(0x80), byte(5), byte(2)
	if writeDTS {
		header, flag, length, prefix = 19, 0xc0, 10, 3
	}
	packet := make([]byte, header, header+len(data))
	packet[2], packet[3], packet[6], packet[7], packet[8] = 1, streamID, 0x84, flag, length
	declared := header - 6 + len(data)
	requireMP4(declared <= 0xffff || streamID >= 0xe0, mp4Media)
	if declared <= 0xffff {
		binary.BigEndian.PutUint16(packet[4:], uint16(declared))
	}
	writeTransportStamp(packet[9:], prefix, pts%transportClock)
	if writeDTS {
		writeTransportStamp(packet[14:], 1, dts%transportClock)
	}
	return append(packet, data...)
}

type transportWriter struct {
	data     []byte
	counters map[uint16]byte
	limit    int
}

func (w *transportWriter) packet(pid uint16, start bool) []byte {
	at := len(w.data)
	requireMP4(at+transportPacket <= w.limit, mp4Rate)
	w.data = append(w.data, make([]byte, transportPacket)...)
	packet := w.data[at:]
	for i := range packet {
		packet[i] = 0xff
	}
	packet[0], packet[1], packet[2] = 0x47, byte(pid>>8), byte(pid)
	if start {
		packet[1] |= 0x40
	}
	packet[3] = 0x10 | w.counters[pid]
	w.counters[pid] = (w.counters[pid] + 1) & 0xf
	return packet
}

func (w *transportWriter) psi(pid uint16, section []byte) {
	packet := w.packet(pid, true)
	packet[4] = 0
	copy(packet[5:], section)
}

func (w *transportWriter) pes(pid uint16, data []byte, pcr int64, randomAccess bool) {
	for first := true; len(data) > 0; first = false {
		packet := w.packet(pid, first)
		length, flags := 0, byte(0)
		if first {
			if randomAccess {
				flags |= 0x40
			}
			if pcr >= 0 {
				flags |= 0x10
				length = 8
			} else if randomAccess {
				length = 2
			}
		}
		length = max(length, 184-len(data))
		if length > 0 {
			packet[3] |= 0x20
			packet[4] = byte(length - 1)
			if length > 1 {
				packet[5] = flags
				if flags&0x10 != 0 {
					base := uint64(pcr % transportClock)
					binary.BigEndian.PutUint32(packet[6:], uint32(base>>1))
					packet[10], packet[11] = byte(base&1)<<7|0x7e, 0
				}
			}
		}
		data = data[copy(packet[4+length:], data):]
	}
}
