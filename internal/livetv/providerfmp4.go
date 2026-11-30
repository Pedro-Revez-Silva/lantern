package livetv

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
)

const (
	mp4MaxInitBytes     = 65536
	mp4MaxSegmentBytes  = 8 << 20
	mp4MaxParameterSet  = 4096
	mp4MaxOffsetSeconds = 10
)

type fmp4Error string

func (e fmp4Error) Error() string { return "provider fragmented MP4: " + string(e) }

const (
	mp4Init       fmp4Error = "invalid initialization"
	mp4Media      fmp4Error = "invalid media fragment"
	mp4Format     fmp4Error = "unsupported stream format"
	mp4Reference  fmp4Error = "external data reference"
	mp4Encryption fmp4Error = "encrypted stream"
	mp4Edits      fmp4Error = "unsupported edit list"
	mp4Config     fmp4Error = "stream configuration changed"
	mp4Timeline   fmp4Error = "timeline changed or has a gap"
	mp4Timing     fmp4Error = "invalid decode or presentation order"
	mp4Keyframes  fmp4Error = "segment is not independent"
	mp4Rate       fmp4Error = "segment exceeds its output limit"
	mp4Untruthful fmp4Error = "stream declaration does not match its configuration"
)

func requireMP4(condition bool, err fmp4Error) {
	if !condition {
		panic(err)
	}
}

func rejectedMP4(err *error) {
	if caught := recover(); caught != nil {
		if refusal, ok := caught.(fmp4Error); ok {
			*err = refusal
			return
		}
		panic(caught)
	}
}

type mp4Box struct {
	kind          string
	at, body, end int
}

type mp4Reader struct {
	data      []byte
	remaining int
}

func (r *mp4Reader) boxes(start, end int, fault fmp4Error) []mp4Box {
	requireMP4(0 <= start && start <= end && end <= len(r.data), fault)
	var boxes []mp4Box
	for at := start; at < end; {
		r.remaining--
		requireMP4(r.remaining >= 0 && end-at >= 8, fault)
		size, header := uint64(binary.BigEndian.Uint32(r.data[at:])), 8
		if size == 1 {
			requireMP4(end-at >= 16, fault)
			size, header = binary.BigEndian.Uint64(r.data[at+8:]), 16
		}
		kind := string(r.data[at+4 : at+8])
		requireMP4(size >= uint64(header) && size <= uint64(end-at) && kind != "uuid", fault)
		next := at + int(size)
		boxes = append(boxes, mp4Box{kind: kind, at: at, body: at + header, end: next})
		at = next
	}
	return boxes
}

func (r *mp4Reader) children(box mp4Box, fault fmp4Error, allowed ...string) []mp4Box {
	children := r.boxes(box.body, box.end, fault)
	checkMP4Boxes(children, fault, allowed...)
	return children
}

func (r *mp4Reader) cursor(box mp4Box, fault fmp4Error) mp4Cursor {
	return mp4Cursor{r.data, box.body, box.end, fault}
}

func checkMP4Boxes(boxes []mp4Box, fault fmp4Error, allowed ...string) {
	for _, box := range boxes {
		requireMP4(!slices.Contains([]string{"pssh", "sinf", "senc", "tenc"}, box.kind), mp4Encryption)
		requireMP4(slices.Contains(allowed, box.kind), fault)
	}
}

func matchingMP4Boxes(boxes []mp4Box, kind string) []mp4Box {
	var found []mp4Box
	for _, box := range boxes {
		if box.kind == kind {
			found = append(found, box)
		}
	}
	return found
}

func optionalMP4Box(boxes []mp4Box, kind string, fault fmp4Error) mp4Box {
	var found mp4Box
	for _, box := range boxes {
		if box.kind == kind {
			requireMP4(found.kind == "", fault)
			found = box
		}
	}
	return found
}

func oneMP4Box(boxes []mp4Box, kind string, fault fmp4Error) mp4Box {
	box := optionalMP4Box(boxes, kind, fault)
	requireMP4(box.kind != "", fault)
	return box
}

type mp4Cursor struct {
	data    []byte
	at, end int
	fault   fmp4Error
}

func (c *mp4Cursor) bytes(n int) []byte {
	requireMP4(n >= 0 && n <= c.end-c.at, c.fault)
	data := c.data[c.at : c.at+n]
	c.at += n
	return data
}

func (c *mp4Cursor) skip(n int)  { c.bytes(n) }
func (c *mp4Cursor) u8() byte    { return c.bytes(1)[0] }
func (c *mp4Cursor) u16() uint16 { return binary.BigEndian.Uint16(c.bytes(2)) }
func (c *mp4Cursor) u32() uint32 { return binary.BigEndian.Uint32(c.bytes(4)) }
func (c *mp4Cursor) u64() uint64 { return binary.BigEndian.Uint64(c.bytes(8)) }
func (c *mp4Cursor) done()       { requireMP4(c.at == c.end, c.fault) }

func (c *mp4Cursor) full(maxVersion byte) (byte, uint32) {
	header := c.u32()
	version := byte(header >> 24)
	requireMP4(version <= maxVersion, c.fault)
	return version, header & 0xffffff
}

func (c *mp4Cursor) long(version byte) uint64 {
	if version == 0 {
		return uint64(c.u32())
	}
	return c.u64()
}

func (c *mp4Cursor) signedLong(version byte) int64 {
	if version == 0 {
		return int64(int32(c.u32()))
	}
	return int64(c.u64())
}

func (c *mp4Cursor) timeHeader() byte {
	version, _ := c.full(1)
	c.skip(8 + 8*int(version))
	return version
}

func (c *mp4Cursor) identity() {
	for _, value := range []uint32{0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000} {
		requireMP4(c.u32() == value, mp4Format)
	}
}

type fmp4Defaults struct {
	duration, size, flags uint32
}

type fmp4Track struct {
	id, timescale    uint32
	mediaTime, empty uint64
	defaults         fmp4Defaults
}

type fmp4Video struct {
	fmp4Track
	width, height uint16
	lengthSize    int
	sps, pps      []byte
	codec         string
}

type fmp4Audio struct {
	fmp4Track
	rate, channels, rateIndex, channelConfig int
	language                                 string
}

type fmp4Init struct {
	movieTimescale uint32
	video          fmp4Video
	audio          fmp4Audio
	hash           [sha256.Size]byte
}

func (a fmp4Init) sameConfig(b fmp4Init) bool {
	return a.movieTimescale == b.movieTimescale && a.audio == b.audio &&
		a.video.fmp4Track == b.video.fmp4Track && a.video.width == b.video.width &&
		a.video.height == b.video.height && a.video.lengthSize == b.video.lengthSize &&
		bytes.Equal(a.video.sps, b.video.sps) && bytes.Equal(a.video.pps, b.video.pps)
}

func readFMP4Init(data []byte) (result fmp4Init, err error) {
	defer rejectedMP4(&err)
	requireMP4(len(data) > 0 && len(data) <= mp4MaxInitBytes, mp4Init)
	r := mp4Reader{data, 16}
	top := r.children(mp4Box{end: len(data)}, mp4Init, "ftyp", "moov", "free", "skip", "pdin", "sidx")
	requireMP4(top[0].kind == "ftyp", mp4Init)
	oneMP4Box(top, "ftyp", mp4Init)
	r.remaining = 256
	movie := r.children(oneMP4Box(top, "moov", mp4Init), mp4Init, "mvhd", "trak", "mvex", "udta", "meta", "iods", "free", "skip")
	mvhd := r.cursor(oneMP4Box(movie, "mvhd", mp4Init), mp4Init)
	version := mvhd.timeHeader()
	result.movieTimescale = mvhd.u32()
	mvhd.long(version)
	mvhd.skip(16)
	mvhd.identity()
	mvhd.skip(28)
	mvhd.done()
	requireMP4(result.movieTimescale != 0, mp4Init)
	tracks := matchingMP4Boxes(movie, "trak")
	mvex := oneMP4Box(movie, "mvex", mp4Init)
	requireMP4(len(tracks) == 2 && mvex.at > tracks[1].at, mp4Media)
	defaults := r.movieDefaults(mvex)
	for _, track := range tracks {
		video, audio := r.track(track, result.movieTimescale, defaults)
		switch {
		case video.id != 0 && result.video.id == 0:
			result.video = video
		case audio.id != 0 && result.audio.id == 0:
			result.audio = audio
		default:
			requireMP4(false, mp4Media)
		}
	}
	requireMP4(result.video.id != result.audio.id, mp4Media)
	requireMP4((1024*uint64(result.audio.timescale))%uint64(result.audio.rate) == 0, mp4Format)
	result.hash = sha256.Sum256(data)
	return result, nil
}

func (r *mp4Reader) movieDefaults(mvex mp4Box) map[uint32]fmp4Defaults {
	children := r.children(mvex, mp4Init, "mehd", "trex")
	runs := matchingMP4Boxes(children, "trex")
	requireMP4(len(runs) == 2, mp4Init)
	defaults := make(map[uint32]fmp4Defaults, len(runs))
	for _, run := range runs {
		c := r.cursor(run, mp4Init)
		c.full(0)
		id := c.u32()
		requireMP4(c.u32() == 1, mp4Init)
		defaults[id] = fmp4Defaults{c.u32(), c.u32(), c.u32()}
		c.done()
	}
	return defaults
}

func (r *mp4Reader) track(box mp4Box, movieScale uint32, defaults map[uint32]fmp4Defaults) (fmp4Video, fmp4Audio) {
	t := r.children(box, mp4Media, "tkhd", "edts", "mdia", "udta", "meta", "free", "skip")
	h := r.cursor(oneMP4Box(t, "tkhd", mp4Init), mp4Init)
	version, flags := h.full(1)
	h.skip(8 + 8*int(version))
	id := h.u32()
	h.skip(4)
	h.long(version)
	h.skip(16)
	h.identity()
	width, height := h.u32(), h.u32()
	h.done()
	requireMP4(id != 0 && flags&1 != 0, mp4Init)
	mediaTime, empty := r.trackEdit(optionalMP4Box(t, "edts", mp4Init))
	mdia := r.children(oneMP4Box(t, "mdia", mp4Init), mp4Init, "mdhd", "hdlr", "minf", "udta")
	m := r.cursor(oneMP4Box(mdia, "mdhd", mp4Init), mp4Init)
	version = m.timeHeader()
	timescale := m.u32()
	m.long(version)
	packed := m.u16()
	m.skip(2)
	m.done()
	requireMP4(timescale != 0 && packed&0x8000 == 0, mp4Init)
	language := "und"
	if packed != 0 {
		var codes [3]byte
		for i, shift := range []uint{10, 5, 0} {
			codes[i] = byte((packed>>shift)&31) + '`'
			requireMP4(codes[i] >= 'a' && codes[i] <= 'z', mp4Init)
		}
		language = string(codes[:])
	}
	requireMP4(mediaTime <= mp4MaxOffsetSeconds*uint64(timescale) && empty <= mp4MaxOffsetSeconds*uint64(movieScale), mp4Edits)
	h = r.cursor(oneMP4Box(mdia, "hdlr", mp4Init), mp4Init)
	h.full(0)
	h.skip(4)
	kind := string(h.bytes(4))
	requireMP4(kind == "vide" || kind == "soun", mp4Media)
	header, entryType := "vmhd", "avc1"
	if kind == "soun" {
		header, entryType = "smhd", "mp4a"
	}
	minf := r.children(oneMP4Box(mdia, "minf", mp4Init), mp4Init, header, "dinf", "stbl")
	r.dataReference(oneMP4Box(minf, "dinf", mp4Init))
	entry := r.sampleEntry(oneMP4Box(minf, "stbl", mp4Init))
	requireMP4(entry.kind != "encv" && entry.kind != "enca", mp4Encryption)
	requireMP4(entry.kind == entryType, mp4Format)
	fallback, ok := defaults[id]
	requireMP4(ok, mp4Init)
	track := fmp4Track{id: id, timescale: timescale, mediaTime: mediaTime, empty: empty, defaults: fallback}
	if kind == "vide" {
		video := r.videoEntry(entry)
		requireMP4(width == uint32(video.width)<<16 && height == uint32(video.height)<<16, mp4Untruthful)
		video.fmp4Track = track
		return video, fmp4Audio{}
	}
	audio := r.audioEntry(entry)
	audio.fmp4Track, audio.language = track, language
	return fmp4Video{}, audio
}

func (r *mp4Reader) trackEdit(box mp4Box) (mediaTime, empty uint64) {
	if box.kind == "" {
		return 0, 0
	}
	reader := mp4Reader{r.data, 4}
	edits := reader.children(box, mp4Init, "elst")
	c := r.cursor(oneMP4Box(edits, "elst", mp4Init), mp4Edits)
	version, _ := c.full(1)
	count := c.u32()
	requireMP4(count == 1 || count == 2, mp4Edits)
	if count == 2 {
		empty = c.long(version)
		requireMP4(c.signedLong(version) == -1, mp4Edits)
		c.skip(4)
	}
	c.long(version)
	time := c.signedLong(version)
	requireMP4(time >= 0 && c.u32() == 0x10000, mp4Edits)
	c.done()
	return uint64(time), empty
}

func (r *mp4Reader) dataReference(box mp4Box) {
	reader := mp4Reader{r.data, 4}
	children := reader.children(box, mp4Init, "dref")
	dref := oneMP4Box(children, "dref", mp4Init)
	c := r.cursor(dref, mp4Reference)
	c.full(0)
	requireMP4(c.u32() == 1, mp4Reference)
	reader.remaining = 2
	refs := reader.boxes(c.at, dref.end, mp4Reference)
	requireMP4(len(refs) == 1 && refs[0].kind == "url ", mp4Reference)
	c = r.cursor(refs[0], mp4Reference)
	_, flags := c.full(0)
	requireMP4(flags == 1, mp4Reference)
	c.done()
}

func (r *mp4Reader) sampleEntry(stbl mp4Box) mp4Box {
	children := r.children(stbl, mp4Init, "stsd", "stts", "stsc", "stsz", "stz2", "stco", "co64", "ctts", "stss", "sdtp", "sgpd", "sbgp")
	stsd := oneMP4Box(children, "stsd", mp4Init)
	oneMP4Box(children, "stts", mp4Init)
	oneMP4Box(children, "stsc", mp4Init)
	for _, pair := range [][2]string{{"stsz", "stz2"}, {"stco", "co64"}} {
		a, b := optionalMP4Box(children, pair[0], mp4Init), optionalMP4Box(children, pair[1], mp4Init)
		requireMP4((a.kind == "") != (b.kind == ""), mp4Init)
	}
	for _, box := range children {
		if box.kind == "stsd" {
			continue
		}
		c := r.cursor(box, mp4Init)
		c.full(2)
		switch box.kind {
		case "sgpd", "sbgp":
			requireMP4(string(c.bytes(4)) != "seig", mp4Encryption)
			continue
		case "sdtp":
			c.done()
			continue
		case "stz2":
			c.skip(4)
		case "stsz":
			requireMP4(c.u32() == 0, mp4Init)
		}
		requireMP4(c.u32() == 0, mp4Init)
		c.done()
	}
	c := r.cursor(stsd, mp4Init)
	c.full(0)
	requireMP4(c.u32() == 1, mp4Init)
	reader := mp4Reader{r.data, 2}
	entries := reader.boxes(c.at, stsd.end, mp4Init)
	requireMP4(len(entries) == 1, mp4Init)
	return entries[0]
}

func (c *mp4Cursor) sampleHeader() {
	requireMP4(bytes.Equal(c.bytes(6), []byte{0, 0, 0, 0, 0, 0}) && c.u16() == 1, mp4Init)
}

func (r *mp4Reader) videoEntry(entry mp4Box) fmp4Video {
	c := r.cursor(entry, mp4Init)
	c.sampleHeader()
	c.skip(16)
	width, height := c.u16(), c.u16()
	c.skip(12)
	requireMP4(c.u16() == 1 && width != 0 && height != 0, mp4Init)
	c.skip(36)
	reader := mp4Reader{r.data, 16}
	children := reader.children(mp4Box{body: c.at, end: entry.end}, mp4Format, "avcC", "pasp", "btrt", "colr")
	pasp := optionalMP4Box(children, "pasp", mp4Init)
	if pasp.kind != "" {
		p := r.cursor(pasp, mp4Init)
		h, v := p.u32(), p.u32()
		requireMP4(h != 0 && h == v, mp4Format)
		p.done()
	}
	colr := optionalMP4Box(children, "colr", mp4Init)
	if colr.kind != "" {
		k := r.cursor(colr, mp4Format)
		requireMP4(string(k.bytes(4)) == "nclx", mp4Format)
		prim, transfer, matrix, fullRange := k.u16(), k.u16(), k.u16(), k.u8()
		colors := []uint16{1, 2, 5, 6}
		requireMP4(slices.Contains(colors, prim) && slices.Contains([]uint16{1, 2, 6}, transfer) &&
			slices.Contains(colors, matrix) && fullRange&0x80 == 0, mp4Format)
		k.done()
	}
	c = r.cursor(oneMP4Box(children, "avcC", mp4Init), mp4Init)
	requireMP4(c.u8() == 1, mp4Init)
	profile, compatibility, level := c.u8(), c.u8(), c.u8()
	length := c.u8()
	requireMP4(length&0xfc == 0xfc && length&3 != 2, mp4Init)
	requireMP4(c.u8() == 0xe1, mp4Format)
	sps := readParameterSet(&c, 4, 7)
	requireMP4(c.u8() == 1, mp4Format)
	pps := readParameterSet(&c, 1, 8)
	if c.at != c.end {
		requireMP4(slices.Contains([]byte{100, 110, 122, 144}, profile) && c.end-c.at == 4, mp4Format)
		requireMP4(c.u32() == 0xfdf8f800, mp4Format)
	}
	requireMP4(sps[1] == profile && sps[2] == compatibility && sps[3] == level, mp4Init)
	return fmp4Video{width: width, height: height, lengthSize: int(length&3) + 1, sps: sps, pps: pps,
		codec: fmt.Sprintf("avc1.%02x%02x%02x", profile, compatibility, level)}
}

func readParameterSet(c *mp4Cursor, minimum int, kind byte) []byte {
	length := int(c.u16())
	requireMP4(length >= minimum && length <= mp4MaxParameterSet, mp4Format)
	data := c.bytes(length)
	requireMP4(data[0]&0x9f == kind, mp4Format)
	return bytes.Clone(data)
}

func (c *mp4Cursor) descriptor(tag byte) int {
	requireMP4(c.u8() == tag, mp4Format)
	size := 0
	for range 4 {
		b := c.u8()
		size = size<<7 | int(b&0x7f)
		if b&0x80 == 0 {
			return size
		}
	}
	panic(mp4Init)
}

func (r *mp4Reader) audioEntry(entry mp4Box) fmp4Audio {
	c := r.cursor(entry, mp4Init)
	c.sampleHeader()
	requireMP4(c.u16() == 0, mp4Format)
	c.skip(6)
	channels := int(c.u16())
	c.skip(6)
	rate := c.u32()
	requireMP4(rate&0xffff == 0, mp4Init)
	reader := mp4Reader{r.data, 8}
	children := reader.children(mp4Box{body: c.at, end: entry.end}, mp4Format, "esds", "btrt")
	e := r.cursor(oneMP4Box(children, "esds", mp4Init), mp4Init)
	e.full(0)
	e.descriptor(3)
	e.skip(2)
	flags := e.u8()
	requireMP4(flags&0x40 == 0, mp4Reference)
	if flags&0x80 != 0 {
		e.skip(2)
	}
	if flags&0x20 != 0 {
		e.skip(2)
	}
	e.descriptor(4)
	requireMP4(e.u8() == 0x40 && e.u8()>>2 == 5, mp4Format)
	e.skip(11)
	length := e.descriptor(5)
	requireMP4(length >= 2 && length <= 8, mp4Format)
	audio := aacSpecificConfig(e.bytes(length))
	if e.at != e.end {
		e.skip(e.descriptor(6))
	}
	e.done()
	requireMP4(int(rate>>16) == audio.rate && (channels == audio.channels || channels == 2), mp4Untruthful)
	return audio
}

func aacSpecificConfig(data []byte) fmp4Audio {
	bits := 0
	read := func(n int) int {
		requireMP4(bits+n <= len(data)*8, mp4Format)
		value := 0
		for range n {
			value = value<<1 | int((data[bits/8]>>uint(7-bits%8))&1)
			bits++
		}
		return value
	}
	kind, rateIndex, config := read(5), read(4), read(4)
	rates := []int{96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000}
	requireMP4(kind == 2 && rateIndex < len(rates) && config >= 1 && config <= 7 && read(3) == 0, mp4Format)
	if len(data)*8-bits >= 16 {
		if read(11) == 0x2b7 {
			requireMP4(read(5) == 5 && read(1) == 0, mp4Format)
		} else {
			bits -= 11
		}
	}
	for bits < len(data)*8 {
		requireMP4(read(1) == 0, mp4Format)
	}
	channels := config
	if config == 7 {
		channels = 8
	}
	return fmp4Audio{rate: rates[rateIndex], rateIndex: rateIndex, channels: channels, channelConfig: config}
}

var errMP4NoConfiguration = errors.New("provider fragmented MP4: no admitted initialization")
