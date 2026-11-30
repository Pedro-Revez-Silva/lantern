package livetv

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math"
	"regexp"
	"slices"
	"strings"
)

const (
	archiveWrap       providerArchiveError = "the channel’s 26.5-hour MPEG timestamp clock wrapped"
	archiveOpenGOP    providerArchiveError = "its segments start with pictures that present before their first keyframe (open GOP)"
	archiveAudioClock providerArchiveError = "its programme clock is carried on the audio track of reordered video"
)

type transportFacts struct {
	programme, programMap, clockPID, videoPID, audioPID uint16
	pat, pmt                                            []byte
	sps, pps                                            []byte
	videoPTS, videoDTS                                  []int64
	firstAudio                                          int64
	audioFrames, channels, rate                         int
	language                                            string
	audioType                                           byte
	audioStep, audioJitter                              float64
}

type transportShape int

const (
	transportElementary transportShape = iota
	transportVideo
	transportAudio
	transportCombined
)

type transportUnit struct {
	video    bool
	data     []byte
	pts, dts int64
}

type transportInspect struct {
	shape           transportShape
	units           []transportUnit
	audioDescriptor []byte
	facts           transportFacts
	sections        map[uint16][]byte
	media           map[uint16][]byte
	reference       int64
}

func inspectProviderTransport(data []byte, initial bool) (facts transportFacts, err error) {
	defer providerTransportRefusal(&err)
	inspect := parseProviderTransport(data, initial, transportElementary)
	facts = inspect.facts
	requireMP4(len(facts.videoPTS) > 0 && facts.audioFrames > 0 && len(facts.sps) > 0 && len(facts.pps) > 0, mp4Media)
	sorted := slices.Clone(facts.videoPTS)
	slices.Sort(sorted)
	if sorted[0] != facts.videoPTS[0] {
		panic(archiveOpenGOP)
	}
	for i, pts := range sorted[1:] {
		requireMP4(pts > sorted[i], mp4Timing)
	}
	return facts, nil
}

func providerTransportRefusal(err *error) {
	if caught := recover(); caught != nil {
		switch refusal := caught.(type) {
		case fmp4Error:
			*err = refusal
		case providerArchiveError:
			*err = refusal
		default:
			panic(caught)
		}
	}
}

func parseProviderTransport(data []byte, initial bool, shape transportShape) transportInspect {
	requireMP4(len(data) > 0 && len(data)%transportPacket == 0, mp4Media)
	requireMP4(len(data)/transportPacket <= 100000, mp4Rate)
	inspect := transportInspect{
		shape: shape, sections: map[uint16][]byte{}, media: map[uint16][]byte{}, reference: -1,
		facts: transportFacts{firstAudio: -1, language: "und"},
	}
	var seen [8192]bool
	var counters [8192]byte
	var hasCounter [8192]bool
	for i := 0; i < len(data); i += transportPacket {
		packet := data[i : i+transportPacket]
		requireMP4(packet[0] == 0x47 && packet[1]&0x80 == 0, mp4Media)
		pid := transportPID(packet)
		first := !seen[pid]
		seen[pid] = true
		control := packet[3] >> 4 & 3
		requireMP4(packet[3]>>6 == 0, mp4Encryption)
		requireMP4(control != 0, mp4Media)
		offset := 4
		if control&2 != 0 {
			size := int(packet[4])
			requireMP4(control == 2 && size == 183 || control == 3 && size <= 182, mp4Media)
			if size > 0 && packet[5]&0x80 != 0 && !(initial && first) {
				panic(mp4Timeline)
			}
			offset = 5 + size
		}
		if pid == 0x1fff {
			continue
		}
		requireMP4(pid != 1, mp4Encryption)
		if control&1 == 0 {
			continue
		}
		counter := packet[3] & 15
		requireMP4(!hasCounter[pid] || counter == (counters[pid]+1)&15, mp4Timeline)
		counters[pid], hasCounter[pid] = counter, true
		inspect.packet(pid, packet[offset:], packet[1]&0x40 != 0)
	}
	inspect.flush(inspect.facts.videoPID)
	inspect.flush(inspect.facts.audioPID)
	requireMP4(inspect.facts.pat != nil && inspect.facts.pmt != nil && len(inspect.sections) == 0, mp4Media)
	return inspect
}

func (p *transportInspect) packet(pid uint16, payload []byte, start bool) {
	f := &p.facts
	switch {
	case pid == 0 || f.pat != nil && pid == f.programMap:
		p.psi(pid, payload, start)
	case f.pmt != nil && (pid == f.videoPID || pid == f.audioPID):
		if start {
			p.flush(pid)
			p.media[pid] = nil
		}
		open, ok := p.media[pid]
		requireMP4(ok, mp4Keyframes)
		p.media[pid] = append(open, payload...)
	case pid <= 0x1f || p.shape == transportElementary && f.pmt != nil && pid == f.clockPID:
	case f.pmt == nil:
		panic(mp4Keyframes)
	default:
		panic(mp4Media)
	}
}

func (p *transportInspect) psi(pid uint16, data []byte, start bool) {
	open, has := p.sections[pid]
	take := func(bytes []byte) int {
		open = append(open, bytes...)
		requireMP4(len(open) <= 1024, mp4Media)
		if len(open) >= 3 {
			size := 3 + (int(open[1]&15)<<8 | int(open[2]))
			if len(open) >= size {
				delete(p.sections, pid)
				p.psiSection(pid, open[:size])
				open = nil
				return size
			}
		}
		p.sections[pid] = open
		return -1
	}
	if !start {
		requireMP4(has || p.shape == transportElementary, mp4Media)
		if has {
			take(data)
		}
		return
	}
	requireMP4(len(data) > 0 && int(data[0])+1 <= len(data), mp4Media)
	pointer := int(data[0]) + 1
	if has {
		take(data[1:pointer])
		requireMP4(open == nil || p.shape == transportElementary, mp4Media)
	}
	delete(p.sections, pid)
	open = nil
	for offset := pointer; offset < len(data) && data[offset] != 0xff; {
		used := take(data[offset:])
		if used < 0 {
			return
		}
		offset += used
	}
}

func (p *transportInspect) psiSection(pid uint16, data []byte) {
	requireMP4(len(data) >= 12 && data[1]&0x80 != 0 && mpegCRC32(data) == 0, mp4Media)
	if data[5]&1 == 0 {
		requireMP4(p.shape == transportElementary, mp4Media)
		return
	}
	requireMP4(data[6] == 0 && data[7] == 0, mp4Media)
	f := &p.facts
	if pid == 0 {
		requireMP4(data[0] == 0, mp4Media)
		if f.pat != nil {
			requireMP4(bytes.Equal(f.pat, data), mp4Config)
			return
		}
		var count int
		for i := 8; i+4 <= len(data)-4; i += 4 {
			number := binary.BigEndian.Uint16(data[i:])
			if number != 0 {
				f.programme, f.programMap = number, binary.BigEndian.Uint16(data[i+2:])&0x1fff
				count++
			}
		}
		requireMP4(count == 1, mp4Media)
		if p.shape != transportElementary {
			requireMP4((len(data)-12)%4 == 0 && f.programMap > 0x1f && f.programMap < 0x1fff, mp4Media)
		}
		f.pat = data
		return
	}
	requireMP4(data[0] == 2 && binary.BigEndian.Uint16(data[3:]) == f.programme, mp4Media)
	if f.pmt != nil {
		requireMP4(bytes.Equal(f.pmt, data), mp4Config)
		return
	}
	f.clockPID = binary.BigEndian.Uint16(data[8:]) & 0x1fff
	info := int(binary.BigEndian.Uint16(data[10:]) & 0xfff)
	end := len(data) - 4
	requireMP4(12+info <= end, mp4Media)
	inspectDescriptors(data[12:12+info], nil)
	var haveVideo, haveAudio bool
	for i := 12 + info; i < end; {
		requireMP4(i+5 <= end, mp4Media)
		stream := data[i]
		pid := binary.BigEndian.Uint16(data[i+1:]) & 0x1fff
		next := i + 5 + int(binary.BigEndian.Uint16(data[i+3:])&0xfff)
		requireMP4(next <= end, mp4Media)
		if p.shape != transportElementary {
			requireMP4(pid > 0x1f && pid < 0x1fff && pid != f.programMap, mp4Media)
		}
		var descriptor func(byte, []byte)
		switch {
		case stream == 0x1b && !haveVideo:
			haveVideo, f.videoPID = true, pid
		case stream == 0xf && !haveAudio:
			haveAudio, f.audioPID = true, pid
			var seen bool
			descriptor = func(tag byte, value []byte) {
				if tag != 0xa {
					return
				}
				requireMP4(!seen && len(value) == 4, mp4Media)
				seen, f.language, f.audioType = true, liveLanguage(string(value[:3])), value[3]
				if p.shape != transportElementary {
					for _, letter := range value[:3] {
						requireMP4(letter >= 'a' && letter <= 'z', mp4Media)
					}
					p.audioDescriptor = append([]byte{0x0a, 4}, value...)
				}
			}
		default:
			panic(mp4Media)
		}
		inspectDescriptors(data[i+5:next], descriptor)
		i = next
	}
	switch p.shape {
	case transportElementary:
		requireMP4(haveVideo && haveAudio && f.videoPID != f.audioPID, mp4Media)
	case transportCombined:
		requireMP4(haveVideo && haveAudio && f.videoPID != f.audioPID && f.clockPID == f.videoPID, mp4Media)
	case transportAudio:
		requireMP4(!haveVideo && haveAudio && f.clockPID == f.audioPID, mp4Media)
	case transportVideo:
		requireMP4(haveVideo && (!haveAudio || f.videoPID != f.audioPID) && f.clockPID == f.videoPID, mp4Media)
	}
	f.pmt = data
}

func inspectDescriptors(data []byte, inspect func(byte, []byte)) {
	for len(data) > 0 {
		requireMP4(len(data) >= 2 && len(data) >= int(data[1])+2, mp4Media)
		tag, end := data[0], int(data[1])+2
		requireMP4(tag != 9, mp4Encryption)
		if inspect != nil {
			inspect(tag, data[2:end])
		}
		data = data[end:]
	}
}

func (p *transportInspect) unwrap(data []byte) int64 {
	requireMP4(len(data) >= 5 && data[0]&1 != 0 && data[2]&1 != 0 && data[4]&1 != 0, mp4Media)
	raw := readTransportStamp(data)
	if p.reference < 0 {
		p.reference = raw
	}
	value := p.reference + transportDelta(raw, p.reference)
	if value < 0 || value >= transportClock {
		panic(archiveWrap)
	}
	return value
}

func (p *transportInspect) flush(pid uint16) {
	data, ok := p.media[pid]
	if !ok {
		return
	}
	delete(p.media, pid)
	requireMP4(len(data) >= 14 && data[0] == 0 && data[1] == 0 && data[2] == 1, mp4Media)
	video := pid == p.facts.videoPID
	id := data[3]
	requireMP4(video && id >= 0xe0 && id <= 0xef || !video && id >= 0xc0 && id <= 0xdf, mp4Media)
	length := int(binary.BigEndian.Uint16(data[4:]))
	requireMP4(length == 0 || len(data) == 6+length, mp4Media)
	requireMP4(data[6]&0xc0 == 0x80, mp4Media)
	requireMP4(data[6]&0x30 == 0, mp4Encryption)
	flags, header := data[7]>>6, int(data[8])
	requireMP4(9+header <= len(data) && (flags == 2 || flags == 3), mp4Media)
	pts := p.unwrap(data[9:])
	dts := pts
	if flags == 3 {
		dts = p.unwrap(data[14:])
	}
	if p.shape != transportElementary {
		requireMP4((length != 0 || video) && (flags == 2 && header >= 5 || flags == 3 && header >= 10) &&
			9+header < len(data) && (video || dts == pts) && data[9]>>4 == flags, mp4Media)
		if flags == 3 {
			requireMP4(data[14]>>4 == 1, mp4Media)
		}
		p.units = append(p.units, transportUnit{video: video, data: data, pts: pts, dts: dts})
		requireMP4(len(p.units) <= 2024, mp4Media)
		return
	}
	if video {
		p.video(pts, dts, data[9+header:])
	} else {
		requireMP4(dts == pts, mp4Timing)
		p.audio(pts, data[9+header:])
	}
}

func (p *transportInspect) video(pts, dts int64, data []byte) {
	f := &p.facts
	requireMP4(len(f.videoPTS) < 1000, mp4Rate)
	requireMP4(pts >= dts && (len(f.videoDTS) == 0 || dts > f.videoDTS[len(f.videoDTS)-1]), mp4Timing)
	f.videoPTS = append(f.videoPTS, pts)
	f.videoDTS = append(f.videoDTS, dts)
	start := []byte{0, 0, 1}
	at := bytes.Index(data, start)
	requireMP4(at >= 0 && at <= 1, mp4Media)
	data = data[at+3:]
	var haveSPS, havePPS bool
	var pictures, idr int
	for {
		next := bytes.Index(data, start)
		end := len(data)
		if next >= 0 {
			end = next
		}
		nal := bytes.TrimRight(data[:end], "\x00")
		requireMP4(len(nal) > 0 && nal[0]&0x80 == 0, mp4Media)
		switch nal[0] & 31 {
		case 7:
			if pictures == 0 {
				haveSPS = true
			}
			if f.sps == nil {
				if err := checkProviderSPS(nal); err != nil {
					panic(mp4Format)
				}
				f.sps = bytes.Clone(nal)
			} else {
				requireMP4(bytes.Equal(f.sps, nal), mp4Config)
			}
		case 8:
			if pictures == 0 {
				havePPS = true
			}
			if f.pps == nil {
				f.pps = bytes.Clone(nal)
			} else {
				requireMP4(bytes.Equal(f.pps, nal), mp4Config)
			}
		case 5:
			pictures++
			idr++
		case 1:
			pictures++
		case 6, 9, 10, 12:
		default:
			panic(mp4Format)
		}
		if next < 0 {
			break
		}
		data = data[next+3:]
	}
	requireMP4(pictures > 0 && (idr == 0 || idr == pictures), mp4Media)
	requireMP4(len(f.videoPTS) != 1 || idr > 0 && haveSPS && havePPS, mp4Keyframes)
}

func (p *transportInspect) audio(pts int64, data []byte) {
	f := &p.facts
	if f.firstAudio < 0 {
		f.firstAudio = pts
	} else {
		want := float64(f.firstAudio) + float64(f.audioFrames)*f.audioStep
		f.audioJitter = max(f.audioJitter, math.Abs(float64(pts)-want))
	}
	requireMP4(len(data) > 0, mp4Media)
	for len(data) > 0 {
		requireMP4(len(data) >= 7 && data[0] == 0xff && data[1]&0xf6 == 0xf0, mp4Media)
		header := 9 - 2*int(data[1]&1)
		rateIndex := int(data[2] >> 2 & 15)
		channels := int(data[2]&1)<<2 | int(data[3]>>6)
		rates := []int{96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000}
		requireMP4(data[2]>>6 == 1 && rateIndex < len(rates) && channels >= 1 && channels <= 7 && data[6]&3 == 0, mp4Format)
		rate := rates[rateIndex]
		length := int(data[3]&3)<<11 | int(data[4])<<3 | int(data[5]>>5)
		requireMP4(length >= header && length <= len(data), mp4Media)
		requireMP4(f.rate == 0 || f.rate == rate && f.channels == channels, mp4Config)
		f.rate, f.channels, f.audioStep = rate, channels, 1024*90000/float64(rate)
		f.audioFrames++
		requireMP4(f.audioFrames <= 1024, mp4Rate)
		data = data[length:]
	}
}

func equalTransportVideo(left, right transportFacts) bool {
	return left.programme == right.programme && left.programMap == right.programMap && left.clockPID == right.clockPID &&
		left.videoPID == right.videoPID && bytes.Equal(left.pat, right.pat) && bytes.Equal(left.pmt, right.pmt) &&
		bytes.Equal(left.sps, right.sps) && bytes.Equal(left.pps, right.pps) &&
		slices.Equal(left.videoPTS, right.videoPTS) && slices.Equal(left.videoDTS, right.videoDTS)
}

var providerLanguageTag = regexp.MustCompile(`^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$`)

var providerLanguageAliases = map[string]string{"eng": "en", "por": "pt", "fra": "fr", "fre": "fr", "spa": "es", "deu": "de", "ger": "de"}

func liveLanguage(value string) string {
	tag := strings.ToLower(strings.Replace(value, "_", "-", 1))
	if alias := providerLanguageAliases[tag]; alias != "" {
		return alias
	}
	if providerLanguageTag.MatchString(tag) {
		return tag
	}
	return "und"
}

func sameTransportConfig(a, b transportFacts) bool {
	return a.programme == b.programme && a.programMap == b.programMap && a.clockPID == b.clockPID &&
		a.videoPID == b.videoPID && a.audioPID == b.audioPID && bytes.Equal(a.pat, b.pat) && bytes.Equal(a.pmt, b.pmt) &&
		bytes.Equal(a.sps, b.sps) && bytes.Equal(a.pps, b.pps) && a.rate == b.rate && a.channels == b.channels &&
		a.language == b.language && a.audioType == b.audioType
}

func transportFailure(err error) error {
	if errors.Is(err, mp4Media) {
		return archiveMedia
	}
	return err
}
