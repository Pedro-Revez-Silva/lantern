package livetv

import (
	"math"
)

type providerClock struct {
	initial                  bool
	sourceEpoch, localEpoch  int64
	firstVideo, firstAudio   int64
	videoFrames, audioFrames int
	extinf, offset, end      float64
	step, audioStep, delay   float64
}

func (c *providerClock) admit(segment providerSegment, facts providerDecoded, lead, precision float64, size int) (ShiftEntry, error) {
	changing := !c.initial || c.sourceEpoch != segment.epoch
	if c.initial && (segment.epoch < c.sourceEpoch || facts.frameTicks != c.step ||
		facts.audioTicks != c.audioStep || facts.delay != c.delay) {
		return ShiftEntry{}, archiveTimeline
	}
	step := facts.frameTicks
	seconds := float64(len(facts.videoPTS)) * step / 90000
	if seconds < 1-1e-9 || seconds > 6+1e-9 {
		return ShiftEntry{}, archiveDuration
	}
	tolerance := max(0.05, step/90000)
	if math.Abs(segment.duration-seconds) > tolerance {
		return ShiftEntry{}, archiveUntruthful
	}
	if float64(8*size)/seconds > 8_000_000 || size > mp4MaxSegmentBytes {
		return ShiftEntry{}, archiveRate
	}
	firstVideo, firstAudio := facts.videoPTS[0], facts.audioPTS[0]
	offset := float64(transportDelta(firstAudio, firstVideo))
	end := offset + float64(len(facts.audioPTS))*facts.audioTicks - float64(len(facts.videoPTS))*step
	trailing := facts.audioTicks + 2 + precision
	allowance := trailing + lead
	if offset < -allowance || offset > trailing || end < -allowance || end > trailing {
		return ShiftEntry{}, archiveTimeline
	}
	if !changing {
		expectedVideo := float64(c.firstVideo) + float64(c.videoFrames)*step
		expectedAudio := float64(c.firstAudio) + float64(c.audioFrames)*facts.audioTicks
		if math.Abs(float64(firstVideo)-expectedVideo) > 2 || math.Abs(float64(firstAudio)-expectedAudio) > 2 {
			return ShiftEntry{}, archiveTimeline
		}
		total := c.extinf + segment.duration
		decoded := float64(c.videoFrames+len(facts.videoPTS)) * step / 90000
		if math.Abs(total-decoded) > tolerance {
			return ShiftEntry{}, archiveUntruthful
		}
	} else {
		if c.initial {
			c.localEpoch++
		}
		c.initial, c.sourceEpoch = true, segment.epoch
		c.firstVideo, c.firstAudio = firstVideo, firstAudio
		c.step, c.audioStep, c.delay = facts.frameTicks, facts.audioTicks, facts.delay
		c.offset = c.end
		c.videoFrames, c.audioFrames, c.extinf = 0, 0, 0
	}
	start := c.offset + float64(c.videoFrames)*step/90000
	c.end = start + seconds
	c.videoFrames += len(facts.videoPTS)
	c.audioFrames += len(facts.audioPTS)
	c.extinf += segment.duration
	return ShiftEntry{Epoch: c.localEpoch, Start: start, Duration: seconds}, nil
}

func providerFMP4Slack(init fmp4Init) float64 {
	var movie float64
	if init.video.empty != 0 || init.audio.empty != 0 {
		movie = math.Ceil(90000 / float64(init.movieTimescale))
	}
	return min(180, math.Ceil(90000/float64(init.video.timescale))+movie)
}
