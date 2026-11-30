package livetv

import (
	"cmp"
	"encoding/binary"
	"math"
	"slices"
)

const archiveExternalAudio providerArchiveError = "its external audio is not one aligned clear AAC-LC transport stream"

type providerAudioMux struct{ counters map[uint16]byte }

func (m *providerAudioMux) combine(video, audio []byte, initial bool) (data []byte, err error) {
	defer audioShapeRefusal(&err)
	v := parseProviderTransport(video, initial, transportVideo)
	a := parseProviderTransport(audio, initial, transportAudio)
	videoUnits := slices.DeleteFunc(v.units, func(unit transportUnit) bool { return !unit.video })
	requireMP4(len(videoUnits) > 0 && len(a.units) > 0, mp4Media)
	return m.write(append(videoUnits, a.units...), true, a.audioDescriptor), nil
}

func audioShapeRefusal(err *error) {
	if caught := recover(); caught != nil {
		switch refusal := caught.(type) {
		case fmp4Error:
			if refusal == mp4Rate {
				*err = refusal
			} else {
				*err = archiveExternalAudio
			}
		case providerArchiveError:
			*err = archiveExternalAudio
		default:
			panic(caught)
		}
	}
}

func (m *providerAudioMux) audio(validated []byte) (data []byte, err error) {
	defer audioShapeRefusal(&err)
	av := parseProviderTransport(validated, true, transportCombined)
	var units []transportUnit
	for _, unit := range av.units {
		if unit.video {
			continue
		}
		body := unit.data[9+int(unit.data[8]):]
		count := 0
		for len(body) > 0 {
			requireMP4(len(body) >= 7 && body[0] == 255 && body[1]&0xf6 == 0xf0 && body[2]>>6 == 1 && body[6]&3 == 0, mp4Media)
			rates := []int{96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000}
			index := int(body[2] >> 2 & 15)
			requireMP4(index < len(rates), mp4Media)
			length := int(body[3]&3)<<11 | int(body[4])<<3 | int(body[5]>>5)
			requireMP4(length >= 9-2*int(body[1]&1) && length <= len(body), mp4Media)
			pts := int64(math.Floor(float64(unit.pts) + float64(count*1024*90000)/float64(rates[index]) + 0.5))
			requireMP4(pts < transportClock && len(units) < 1024, mp4Media)
			units = append(units, transportUnit{data: packetizedES(0xc0, body[:length], pts, 0, false), pts: pts, dts: pts})
			body = body[length:]
			count++
		}
	}
	requireMP4(len(units) > 0, mp4Media)
	return m.write(units, false, av.audioDescriptor), nil
}

func (m *providerAudioMux) write(units []transportUnit, video bool, descriptor []byte) []byte {
	slices.SortStableFunc(units, func(a, b transportUnit) int {
		order := cmp.Compare(a.dts, b.dts)
		if order != 0 || a.video == b.video {
			return order
		}
		if a.video {
			return -1
		}
		return 1
	})
	if m.counters == nil {
		m.counters = make(map[uint16]byte)
	}
	writer := transportWriter{counters: m.counters, limit: mp4MaxSegmentBytes}
	writer.psi(0, mp4PAT())
	writer.psi(mp4PMT, audioProgramMap(video, descriptor))
	firstVideo := true
	for _, unit := range units {
		pid := uint16(mp4AudioPID)
		if unit.video {
			pid = mp4VideoPID
		}
		pcr := int64(-1)
		if video == unit.video {
			pcr = max(0, unit.dts-9000)
		}
		writer.pes(pid, unit.data, pcr, unit.video && firstVideo)
		if unit.video {
			firstVideo = false
		}
	}
	return writer.data
}

func audioProgramMap(video bool, descriptor []byte) []byte {
	body := []byte{0x02, 0xb0, 0, 0, 1, 0xc1, 0, 0, 0xe1, 0x01, 0xf0, 0}
	if video {
		body[9] = 0
		body = append(body, 0x1b, 0xe1, 0x00, 0xf0, 0x00)
	}
	body = append(body, 0x0f, 0xe1, 0x01, 0xf0, byte(len(descriptor)))
	body = append(body, descriptor...)
	body[2] = byte(len(body) + 1)
	return binary.BigEndian.AppendUint32(body, mpegCRC32(body))
}
