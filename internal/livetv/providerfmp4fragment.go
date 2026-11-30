package livetv

import (
	"cmp"
	"math"
	"math/bits"
	"slices"
)

type fmp4Sample struct {
	decode            uint64
	duration          uint32
	offset, size      int
	compositionOffset int64
	sync              bool
}

type fmp4Fragment struct {
	video, audio []fmp4Sample
}

type mp4Span struct {
	start, end int
}

func readFMP4Fragment(data []byte, init fmp4Init) (out fmp4Fragment, err error) {
	defer rejectedMP4(&err)
	requireMP4(len(data) <= mp4MaxSegmentBytes, mp4Rate)
	r := mp4Reader{data, 8192}
	top := r.children(mp4Box{end: len(data)}, mp4Media, "styp", "sidx", "prft", "free", "skip", "moof", "mdat")
	var sequence uint32
	var fragments int
	for k, box := range top {
		switch box.kind {
		case "styp":
			requireMP4(k == 0, mp4Media)
		case "mdat":
			requireMP4(fragments > 0, mp4Media)
		case "moof":
			fragments++
			requireMP4(fragments <= 2048, mp4Media)
			var payloads []mp4Box
			for _, payload := range top[k+1:] {
				if payload.kind == "moof" {
					break
				}
				if payload.kind == "mdat" {
					payloads = append(payloads, payload)
				}
			}
			requireMP4(len(payloads) > 0, mp4Media)
			next := r.movieFragment(box, payloads, init, &out)
			requireMP4(fragments == 1 || next > sequence, mp4Media)
			sequence = next
		}
	}
	requireMP4(len(out.video) > 0 && len(out.audio) > 0, mp4Media)
	return out, nil
}

func (r *mp4Reader) movieFragment(box mp4Box, payloads []mp4Box, init fmp4Init, out *fmp4Fragment) uint32 {
	children := r.children(box, mp4Media, "mfhd", "traf")
	header := oneMP4Box(children, "mfhd", mp4Media)
	requireMP4(children[0] == header, mp4Media)
	m := r.cursor(header, mp4Media)
	m.full(0)
	sequence := m.u32()
	m.done()
	tracks := matchingMP4Boxes(children, "traf")
	requireMP4(1 <= len(tracks) && len(tracks) <= 2, mp4Media)
	var ranges []mp4Span
	var seenVideo, seenAudio bool
	for _, track := range tracks {
		t := r.children(track, mp4Media, "tfhd", "tfdt", "trun", "sdtp", "sgpd", "sbgp", "subs")
		for _, group := range t {
			if (group.kind == "sgpd" || group.kind == "sbgp") && group.end-group.body >= 8 {
				requireMP4(string(r.data[group.body+4:group.body+8]) != "seig", mp4Encryption)
			}
		}
		header := oneMP4Box(t, "tfhd", mp4Media)
		requireMP4(t[0] == header, mp4Media)
		h := r.cursor(header, mp4Media)
		_, flags := h.full(0)
		requireMP4(flags&1 == 0, mp4Reference)
		requireMP4(flags & ^uint32(0x2003a) == 0, mp4Media)
		requireMP4(len(tracks) == 1 || flags&0x20000 != 0, mp4Reference)
		id := h.u32()
		var list *[]fmp4Sample
		var defaults fmp4Defaults
		var available int
		switch id {
		case init.video.id:
			requireMP4(!seenVideo, mp4Media)
			seenVideo = true
			list, defaults, available = &out.video, init.video.defaults, 1000
		case init.audio.id:
			requireMP4(!seenAudio, mp4Media)
			seenAudio = true
			list, defaults, available = &out.audio, init.audio.defaults, 1024
		default:
			panic(mp4Media)
		}
		if flags&2 != 0 {
			requireMP4(h.u32() == 1, mp4Config)
		}
		if flags&8 != 0 {
			defaults.duration = h.u32()
		}
		if flags&16 != 0 {
			defaults.size = h.u32()
		}
		if flags&32 != 0 {
			defaults.flags = h.u32()
		}
		h.done()
		d := r.cursor(oneMP4Box(t, "tfdt", mp4Media), mp4Media)
		version, _ := d.full(1)
		decode := d.long(version)
		d.done()
		if entries := *list; len(entries) > 0 {
			requireMP4(decode == nextMP4Decode(entries[len(entries)-1]), mp4Timeline)
		}
		runs := matchingMP4Boxes(t, "trun")
		requireMP4(1 <= len(runs) && len(runs) <= 64, mp4Media)
		position := box.at
		before := len(*list)
		for _, run := range runs {
			position, decode = r.trackRun(run, defaults, box.at, position, decode, list, available)
		}
		for _, sample := range (*list)[before:] {
			ranges = append(ranges, mp4Span{sample.offset, sample.offset + sample.size})
		}
	}
	slices.SortFunc(ranges, func(a, b mp4Span) int { return cmp.Compare(a.start, b.start) })
	index := 0
	for _, payload := range payloads {
		at := payload.body
		for index < len(ranges) && ranges[index].start < payload.end {
			span := ranges[index]
			requireMP4(span.start == at && span.end <= payload.end, mp4Media)
			at = span.end
			index++
		}
		requireMP4(at == payload.end, mp4Media)
	}
	requireMP4(index == len(ranges), mp4Media)
	return sequence
}

func nextMP4Decode(sample fmp4Sample) uint64 {
	requireMP4(sample.decode <= math.MaxUint64-uint64(sample.duration), mp4Timing)
	return sample.decode + uint64(sample.duration)
}

func (r *mp4Reader) trackRun(box mp4Box, defaults fmp4Defaults, base, position int, decode uint64, list *[]fmp4Sample, limit int) (int, uint64) {
	c := r.cursor(box, mp4Media)
	version, flags := c.full(1)
	requireMP4(flags & ^uint32(0xf05) == 0 && !(flags&4 != 0 && flags&0x400 != 0), mp4Media)
	count := int(c.u32())
	requireMP4(count > 0 && count <= limit-len(*list), mp4Media)
	fixed := 4 * bits.OnesCount32(flags&5)
	perSample := 4 * bits.OnesCount32(flags&0xf00)
	requireMP4(c.end-c.at == fixed+count*perSample, mp4Media)
	if flags&1 != 0 {
		position = base + int(int32(c.u32()))
	}
	firstFlags := defaults.flags
	if flags&4 != 0 {
		firstFlags = c.u32()
	}
	for index := range count {
		duration, size, sampleFlags := defaults.duration, defaults.size, defaults.flags
		if flags&0x100 != 0 {
			duration = c.u32()
		}
		if flags&0x200 != 0 {
			size = c.u32()
		}
		if flags&0x400 != 0 {
			sampleFlags = c.u32()
		} else if index == 0 {
			sampleFlags = firstFlags
		}
		var offset int64
		if flags&0x800 != 0 {
			offset = int64(c.u32())
			if version != 0 {
				offset = int64(int32(offset))
			}
		}
		requireMP4(duration != 0 && size != 0 && position >= 0 && int(size) <= len(r.data)-position, mp4Media)
		sample := fmp4Sample{
			decode: decode, duration: duration, offset: position, size: int(size),
			compositionOffset: offset, sync: sampleFlags&0x10000 == 0,
		}
		*list = append(*list, sample)
		decode = nextMP4Decode(sample)
		position += sample.size
	}
	c.done()
	return position, decode
}
