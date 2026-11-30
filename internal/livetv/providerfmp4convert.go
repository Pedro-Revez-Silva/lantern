package livetv

import (
	"bytes"
	"crypto/sha256"
	"math/big"
	"slices"
)

type fmp4Normalizer struct {
	init                 *fmp4Init
	presentationOrigin   bool
	originN, originD     big.Int
	videoNext, audioNext uint64
	decodeShift          int64
	counters             map[uint16]byte
}

func (n *fmp4Normalizer) admit(data []byte) (fmp4Init, error) {
	if n.init != nil && n.init.hash == sha256.Sum256(data) {
		return *n.init, nil
	}
	init, err := readFMP4Init(data)
	if err != nil {
		return fmp4Init{}, err
	}
	if n.init != nil && !n.init.sameConfig(init) {
		return fmp4Init{}, mp4Config
	}
	n.init = &init
	return init, nil
}

type fmp4Timestamps struct {
	videoPTS, videoDTS, audioPTS []int64
	sourceVideo, sourceAudio     *big.Int
}

type fmp4Unit struct {
	key  *big.Int
	data []byte
	pcr  int64
	pid  uint16
	sync bool
}

func sourceTime(init fmp4Init, track fmp4Track, decode uint64, shift int64) (*big.Int, *big.Int) {
	scale := big.NewInt(int64(track.timescale))
	movie := big.NewInt(int64(init.movieTimescale))
	source := new(big.Int).SetUint64(decode)
	source.Add(source, big.NewInt(shift))
	source.Sub(source, new(big.Int).SetUint64(track.mediaTime))
	source.Mul(source, movie)
	empty := new(big.Int).SetUint64(track.empty)
	source.Add(source, empty.Mul(empty, scale))
	return source, scale.Mul(scale, movie)
}

func roundFMP4Ratio(n, d *big.Int) *big.Int {
	var result, remainder big.Int
	result.DivMod(n, d, &remainder)
	if remainder.Lsh(&remainder, 1).Cmp(d) >= 0 {
		result.Add(&result, big.NewInt(1))
	}
	return &result
}

func (n *fmp4Normalizer) ticks(init fmp4Init, track fmp4Track, decode uint64, shift int64) *big.Int {
	source, scale := sourceTime(init, track, decode, shift)
	source.Mul(source, &n.originD)
	source.Sub(source, new(big.Int).Mul(&n.originN, scale))
	source.Mul(source, big.NewInt(90000))
	scale.Mul(scale, &n.originD)
	return source.Add(roundFMP4Ratio(source, scale), big.NewInt(900000))
}

func (n *fmp4Normalizer) setOrigin(init fmp4Init, list []fmp4Sample) {
	first := list[0]
	if !n.presentationOrigin {
		n.originN.SetUint64(first.decode)
		n.originD.SetUint64(uint64(init.video.timescale))
		return
	}
	first = firstPresentationSample(list)
	source, scale := sourceTime(init, init.video.fmp4Track, first.decode, first.compositionOffset)
	n.originN.Set(source)
	n.originD.Set(scale)
}

func firstPresentationSample(list []fmp4Sample) fmp4Sample {
	first := list[0]
	base, minimum := first.decode, first.compositionOffset
	for _, sample := range list[1:] {
		offset := int64(sample.decode-base) + sample.compositionOffset
		if offset < minimum {
			first = sample
			minimum = offset
		}
	}
	return first
}

func sourceClock(init fmp4Init, track fmp4Track, sample fmp4Sample) *big.Int {
	source, scale := sourceTime(init, track, sample.decode, sample.compositionOffset)
	source.Mul(source, big.NewInt(90000))
	negative := source.Sign() < 0
	source.Abs(source)
	ticks := roundFMP4Ratio(source, scale)
	if negative {
		return ticks.Neg(ticks)
	}
	return ticks
}

func clockStamp(value *big.Int) int64 {
	return new(big.Int).Mod(value, big.NewInt(transportClock)).Int64()
}

func (n *fmp4Normalizer) convert(raw []byte, init fmp4Init, fragment fmp4Fragment, newEpoch bool, limit int) ([]byte, fmp4Timestamps, error) {
	if n.init == nil {
		return nil, fmp4Timestamps{}, errMP4NoConfiguration
	}
	if !n.init.sameConfig(init) {
		return nil, fmp4Timestamps{}, mp4Config
	}
	work := fmp4Normalizer{
		init: n.init, presentationOrigin: n.presentationOrigin, videoNext: n.videoNext, audioNext: n.audioNext,
		decodeShift: n.decodeShift, counters: make(map[uint16]byte, 4),
	}
	work.originN.Set(&n.originN)
	work.originD.Set(&n.originD)
	for pid, counter := range n.counters {
		work.counters[pid] = counter
	}
	data, summary, err := work.mux(raw, init, fragment, newEpoch, limit)
	if err == nil {
		*n = work
	}
	return data, summary, err
}

func (n *fmp4Normalizer) mux(raw []byte, init fmp4Init, fragment fmp4Fragment, newEpoch bool, limit int) (data []byte, summary fmp4Timestamps, err error) {
	defer rejectedMP4(&err)
	video, audio := fragment.video, fragment.audio
	requireMP4(len(video) != 0 && len(audio) != 0, mp4Media)
	initial := n.videoNext == 0
	if newEpoch || initial {
		n.setOrigin(init, video)
	} else {
		requireMP4(video[0].decode == n.videoNext && audio[0].decode == n.audioNext, mp4Timeline)
	}
	if n.presentationOrigin {
		summary.sourceVideo = sourceClock(init, init.video.fmp4Track, firstPresentationSample(video))
		summary.sourceAudio = sourceClock(init, init.audio.fmp4Track, audio[0])
	}
	frame := video[0].duration
	audioFrame := 1024 * uint64(init.audio.timescale) / uint64(init.audio.rate)
	minimum := video[0].compositionOffset
	requireMP4(video[0].sync, mp4Keyframes)
	offsetLimit := mp4MaxOffsetSeconds * int64(init.video.timescale)
	for _, sample := range video {
		requireMP4(sample.duration == frame && -offsetLimit <= sample.compositionOffset &&
			sample.compositionOffset <= offsetLimit, mp4Timing)
		minimum = min(minimum, sample.compositionOffset)
	}
	if initial {
		n.decodeShift = minimum
	}
	requireMP4(minimum >= n.decodeShift, mp4Timing)
	units := make([]fmp4Unit, 0, len(video)+len(audio))
	for _, sample := range video {
		pts := n.ticks(init, init.video.fmp4Track, sample.decode, sample.compositionOffset)
		dts := n.ticks(init, init.video.fmp4Track, sample.decode, n.decodeShift)
		requireMP4(pts.Sign() >= 0 && dts.Sign() >= 0, mp4Timing)
		ptsStamp, dtsStamp := clockStamp(pts), clockStamp(dts)
		pcr := new(big.Int).Sub(dts, big.NewInt(9000))
		pcrStamp := int64(0)
		if pcr.Sign() >= 0 {
			pcrStamp = clockStamp(pcr)
		}
		payload := annexBVideo(raw, sample, init.video)
		units = append(units, fmp4Unit{
			key: dts, data: packetizedES(0xe0, payload, ptsStamp, dtsStamp, pts.Cmp(dts) != 0),
			pcr: pcrStamp, pid: mp4VideoPID, sync: sample.sync,
		})
		summary.videoPTS = append(summary.videoPTS, ptsStamp)
		summary.videoDTS = append(summary.videoDTS, dtsStamp)
	}
	for _, sample := range audio {
		requireMP4(uint64(sample.duration) == audioFrame && sample.compositionOffset == 0, mp4Media)
		pts := n.ticks(init, init.audio.fmp4Track, sample.decode, 0)
		requireMP4(pts.Sign() >= 0, mp4Timing)
		ptsStamp := clockStamp(pts)
		length := sample.size + 7
		requireMP4(length <= 0x1fff, mp4Media)
		payload := []byte{
			0xff, 0xf1, 0x40 | byte(init.audio.rateIndex<<2) | byte(init.audio.channelConfig>>2),
			byte((init.audio.channelConfig&3)<<6) | byte(length>>11), byte(length >> 3),
			byte((length&7)<<5) | 0x1f, 0xfc,
		}
		payload = append(payload, raw[sample.offset:sample.offset+sample.size]...)
		units = append(units, fmp4Unit{key: pts, data: packetizedES(0xc0, payload, ptsStamp, 0, false), pcr: -1, pid: mp4AudioPID})
		summary.audioPTS = append(summary.audioPTS, ptsStamp)
	}
	slices.SortStableFunc(units, func(a, b fmp4Unit) int {
		if difference := a.key.Cmp(b.key); difference != 0 {
			return difference
		}
		return int(a.pid) - int(b.pid)
	})
	writer := transportWriter{counters: n.counters, limit: limit}
	writer.psi(0, mp4PAT())
	writer.psi(mp4PMT, mp4ProgramMap(init.audio.language))
	for _, unit := range units {
		writer.pes(unit.pid, unit.data, unit.pcr, unit.sync)
	}
	n.videoNext, n.audioNext = nextMP4Decode(video[len(video)-1]), nextMP4Decode(audio[len(audio)-1])
	return writer.data, summary, nil
}

func annexBVideo(raw []byte, sample fmp4Sample, video fmp4Video) []byte {
	data := raw[sample.offset : sample.offset+sample.size]
	var nals [][]byte
	var firstSlice, hasIDR, hasSPS, hasPPS bool
	for len(data) > 0 {
		requireMP4(len(data) >= video.lengthSize && len(nals) < 256, mp4Media)
		length := 0
		for _, b := range data[:video.lengthSize] {
			length = length<<8 | int(b)
		}
		data = data[video.lengthSize:]
		requireMP4(length > 0 && length <= len(data), mp4Media)
		nal := data[:length]
		data = data[length:]
		requireMP4(nal[0]&0x80 == 0 && nal[length-1] != 0, mp4Media)
		for i := 2; i < length; i++ {
			requireMP4(nal[i-2] != 0 || nal[i-1] != 0 || nal[i] > 2, mp4Media)
		}
		switch nal[0] & 31 {
		case 1:
			firstSlice = true
		case 5:
			firstSlice, hasIDR = true, true
		case 7:
			requireMP4(bytes.Equal(nal, video.sps), mp4Config)
			hasSPS = hasSPS || !firstSlice
		case 8:
			requireMP4(bytes.Equal(nal, video.pps), mp4Config)
			hasPPS = hasPPS || !firstSlice
		case 9:
			requireMP4(len(nals) == 0, mp4Media)
		}
		nals = append(nals, nal)
	}
	requireMP4(firstSlice && hasSPS == hasPPS, mp4Media)
	requireMP4(hasIDR == sample.sync, mp4Keyframes)
	var out []byte
	write := func(nal []byte) {
		out = append(out, 0, 0, 0, 1)
		out = append(out, nal...)
	}
	if nals[0][0]&31 == 9 {
		write(nals[0])
		nals = nals[1:]
	} else {
		write([]byte{9, 0xf0})
	}
	if hasIDR && !hasSPS {
		write(video.sps)
		write(video.pps)
	}
	for _, nal := range nals {
		write(nal)
	}
	return out
}
