package livetv

import (
	"math"
	"slices"
)

type providerAudioPES struct {
	packets         []int
	streamID, flags byte
	pts             int64
	frames          [][]byte
}

func transportPID(packet []byte) uint16 {
	return uint16(packet[1]&31)<<8 | uint16(packet[2])
}

func readTransportStamp(data []byte) int64 {
	return int64(data[0]>>1&7)<<30 | int64(data[1])<<22 |
		int64(data[2]>>1)<<15 | int64(data[3])<<7 | int64(data[4]>>1)
}

func readProviderAudio(data []byte, pid uint16) []providerAudioPES {
	requireMP4(len(data)%transportPacket == 0, mp4Media)
	var audio []providerAudioPES
	var current providerAudioPES
	var payload []byte
	finish := func() {
		if len(current.packets) == 0 {
			return
		}
		requireMP4(len(payload) >= 14 && payload[0] == 0 && payload[1] == 0 &&
			payload[2] == 1 && int(payload[8])+9 <= len(payload), mp4Media)
		current.streamID, current.flags, current.pts = payload[3], payload[6], readTransportStamp(payload[9:])
		for remaining := payload[9+int(payload[8]):]; len(remaining) > 0; {
			requireMP4(len(remaining) >= 7, mp4Media)
			length := int(remaining[3]&3)<<11 | int(remaining[4])<<3 | int(remaining[5]>>5)
			requireMP4(7 <= length && length <= len(remaining), mp4Media)
			current.frames = append(current.frames, remaining[:length])
			remaining = remaining[length:]
		}
		audio = append(audio, current)
		current, payload = providerAudioPES{}, nil
	}
	for at := 0; at < len(data); at += transportPacket {
		packet := data[at : at+transportPacket]
		if transportPID(packet) != pid || packet[3]&0x10 == 0 {
			continue
		}
		offset := 4
		if packet[3]&0x20 != 0 {
			offset = 5 + int(packet[4])
		}
		requireMP4(offset <= len(packet), mp4Media)
		if packet[1]&0x40 != 0 {
			finish()
		} else {
			requireMP4(len(current.packets) > 0, mp4Media)
		}
		current.packets = append(current.packets, at/transportPacket)
		payload = append(payload, packet[offset:]...)
	}
	finish()
	return audio
}

func transportDelta(a, b int64) int64 {
	difference := (a - b) % transportClock
	if difference > transportClock/2 {
		return difference - transportClock
	}
	if difference <= -transportClock/2 {
		return difference + transportClock
	}
	return difference
}

type providerAudioSelection struct {
	from, to int
	whole    bool
}

func audioSelection(pes []providerAudioPES, from, to int) []providerAudioSelection {
	selection := make([]providerAudioSelection, len(pes))
	var frame int
	for i, packet := range pes {
		first, last := max(0, from-frame), min(len(packet.frames), to-frame)
		selection[i] = providerAudioSelection{from: first, to: last, whole: first == 0 && last == len(packet.frames)}
		frame += len(packet.frames)
	}
	return selection
}

func audioPacketize(writer *transportWriter, pid uint16, pes providerAudioPES, selection providerAudioSelection, step float64) {
	var payload []byte
	for _, frame := range pes.frames[selection.from:selection.to] {
		payload = append(payload, frame...)
	}
	pts := int64(math.Floor(float64(pes.pts)+float64(selection.from)*step+0.5)) % transportClock
	packet := packetizedES(pes.streamID, payload, pts, 0, false)
	packet[6] = pes.flags
	writer.pes(pid, packet, -1, false)
}

type providerAudioRange struct {
	audio  []providerAudioPES
	raw    []byte
	lo, hi int
}

func (r providerAudioRange) write(writer *transportWriter, pid uint16, step float64) {
	for i, selection := range audioSelection(r.audio, r.lo, r.hi) {
		if selection.to <= selection.from {
			continue
		}
		if selection.whole && r.raw != nil {
			for _, packet := range r.audio[i].packets {
				at := packet * transportPacket
				writer.data = append(writer.data, r.raw[at:at+transportPacket]...)
			}
		} else {
			audioPacketize(writer, pid, r.audio[i], selection, step)
		}
	}
}

type providerHeldSegment struct {
	epoch    int64
	data     []byte
	firstPTS int64
	audio    []providerAudioPES
	times    []float64
	lo       int
	head     providerAudioRange
}

type providerAudioAligner struct {
	held    *providerHeldSegment
	counter byte
}

func (a *providerAudioAligner) align(raw []byte, pid uint16, pts, epoch int64, sampleRate int, limit int) (data []byte, err error) {
	defer rejectedMP4(&err)
	step := 1024 * 90000 / float64(sampleRate)
	next := &providerHeldSegment{
		epoch: epoch, data: raw, firstPTS: pts, audio: readProviderAudio(raw, pid),
	}
	for _, pes := range next.audio {
		start := float64(pts + transportDelta(pes.pts, pts))
		for i := range pes.frames {
			next.times = append(next.times, start+float64(i)*step)
		}
	}
	next.lo = audioBoundary(next.times, pts)
	counter := a.counter
	if held := a.held; held != nil {
		hi := len(held.times)
		var tail providerAudioRange
		if held.epoch == next.epoch {
			hi = audioBoundary(held.times, held.firstPTS+transportDelta(pts, held.firstPTS))
			next.head = providerAudioRange{audio: held.audio, lo: hi, hi: len(held.times)}
			tail = providerAudioRange{audio: next.audio, raw: next.data, hi: next.lo}
		}
		data, counter = alignedProviderSegment(held, tail, pid, hi, limit, counter, step)
	}
	a.held, a.counter = next, counter
	return data, nil
}

func audioBoundary(times []float64, boundary int64) int {
	at := slices.IndexFunc(times, func(pts float64) bool { return pts >= float64(boundary) })
	if at < 0 {
		return len(times)
	}
	return at
}

func alignedProviderSegment(held *providerHeldSegment, tail providerAudioRange, pid uint16, hi, limit int, counter byte, step float64) ([]byte, byte) {
	owners := make([]int, len(held.data)/transportPacket)
	for i, pes := range held.audio {
		for _, packet := range pes.packets {
			owners[packet] = i + 1
		}
	}
	chosen := audioSelection(held.audio, held.lo, hi)
	writer := transportWriter{counters: map[uint16]byte{}, limit: limit}
	head := held.head
	for index, owner := range owners {
		at := index * transportPacket
		packet := held.data[at : at+transportPacket]
		if transportPID(packet) == pid && head.hi > head.lo {
			head.write(&writer, pid, step)
			head = providerAudioRange{}
		}
		if owner == 0 {
			writer.data = append(writer.data, packet...)
			continue
		}
		selection, pes := chosen[owner-1], held.audio[owner-1]
		if selection.whole {
			writer.data = append(writer.data, packet...)
		} else if selection.to > selection.from && pes.packets[0] == index {
			audioPacketize(&writer, pid, pes, selection, step)
		}
	}
	head.write(&writer, pid, step)
	tail.write(&writer, pid, step)
	requireMP4(len(writer.data) <= limit, mp4Rate)
	for at := 0; at < len(writer.data); at += transportPacket {
		packet := writer.data[at : at+transportPacket]
		if transportPID(packet) == pid && packet[3]&0x10 != 0 {
			packet[3] = packet[3]&0xf0 | counter
			counter = (counter + 1) & 0xf
		}
	}
	return writer.data, counter
}
