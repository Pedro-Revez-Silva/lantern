package vod

import (
	"errors"
	"math"
	"math/big"
)

const PartsClockVersion = "episode-parts-clock-v1"

var ErrPartsClock = errors.New("These ordered episode files have no usable timeline.")

type PartClockInput struct {
	FileID         string
	Clock          Clock
	FPSNum, FPSDen int
}

type PartClock struct {
	PartClockInput
	Start, Duration    float64
	FirstChunk, Chunks int
	begin, length      *big.Rat
}

type PartsClock struct {
	Parts          []PartClock
	Count          int
	DurationTicks  int64
	TargetDuration float64
}

type PartCut struct {
	Part, LocalIndex            int
	StartTicks                  int64
	SourceStart, SourceDuration float64
	Duration                    float64
	AudioSamples                int64
	Frames                      []int64
}

func partSourceTime(r *big.Rat) float64 {
	numerator, _ := r.Num().Float64()
	denominator, _ := r.Denom().Float64()
	return numerator / denominator / ClockRate
}

func roundPartClock(value *big.Rat) int64 {
	n := new(big.Int).Lsh(value.Num(), 1)
	n.Add(n, value.Denom())
	d := new(big.Int).Lsh(value.Denom(), 1)
	return n.Quo(n, d).Int64()
}

func partSamples(ticks *big.Rat) int64 {
	return roundPartClock(new(big.Rat).Mul(ticks, big.NewRat(AudioRate, ClockRate)))
}

func (p PartClockInput) rate() float64 { return float64(p.FPSNum) / float64(p.FPSDen) }

func (p PartClockInput) ticks(frames int64) *big.Rat {
	return new(big.Rat).Add(big.NewRat(int64(p.Clock.Phase), 1), big.NewRat(frames*ClockRate*int64(p.FPSDen), int64(p.FPSNum)))
}

func boundedInteger(n, lo, hi float64) bool { return safeInteger(n) && n >= lo && n <= hi }

func NewPartsClock(inputs []PartClockInput) (PartsClock, error) {
	if len(inputs) < 2 || len(inputs) > 8 {
		return PartsClock{}, ErrPartsClock
	}
	clock := PartsClock{Parts: make([]PartClock, 0, len(inputs)), TargetDuration: 8}
	ids := make(map[string]bool, len(inputs))
	elapsed := new(big.Rat)
	maximum := big.NewRat(clockMaximum*ClockRate, 1)
	for _, input := range inputs {
		c := input.Clock
		if input.FileID == "" || len(input.FileID) > 256 || ids[input.FileID] || input.FPSDen < 1 || input.FPSDen > 1e6 ||
			input.FPSNum < input.FPSDen || input.FPSNum > 1e6 || input.FPSNum > 60*input.FPSDen ||
			!boundedInteger(c.Phase, 0, clockMaximum*ClockRate) || !boundedInteger(c.End, 1, clockMaximum*ClockRate) ||
			!boundedInteger(c.videoEnd(), c.Phase+1, c.End) || !boundedInteger(c.Slack, 0, 180) {
			return PartsClock{}, ErrPartsClock
		}
		ids[input.FileID] = true
		fps := input.rate()
		local, err := WholePlan(c, fps)
		if err != nil {
			return PartsClock{}, ErrPartsClock
		}
		frames := Round((local.Duration - c.Phase/ClockRate) * fps)
		if !boundedInteger(frames, 1, clockMaximum*60) {
			return PartsClock{}, ErrPartsClock
		}
		length := input.ticks(int64(frames))
		end := new(big.Rat).Add(elapsed, length)
		if end.Cmp(maximum) > 0 {
			return PartsClock{}, ErrPartsClock
		}
		startTicks, endTicks := roundPartClock(elapsed), roundPartClock(end)
		part := PartClock{PartClockInput: input, FirstChunk: clock.Count, Chunks: local.Count,
			Start: float64(startTicks) / ClockRate, Duration: float64(endTicks-startTicks) / ClockRate, begin: elapsed, length: length}
		clock.Parts = append(clock.Parts, part)
		clock.Count += local.Count
		last, err := clock.cut(clock.Count-1, false)
		if err != nil {
			return PartsClock{}, err
		}
		clock.TargetDuration = math.Max(clock.TargetDuration, math.Ceil(last.Duration))
		elapsed = end
	}
	clock.DurationTicks = roundPartClock(elapsed)
	return clock, nil
}

func (p PartsClock) Duration() float64 { return float64(p.DurationTicks) / ClockRate }

func (p PartsClock) ChunkDuration(index int) (float64, error) {
	cut, err := p.cut(index, false)
	return cut.Duration, err
}

func (p PartsClock) Cut(index int) (PartCut, error) { return p.cut(index, true) }

func (p PartsClock) cut(index int, pictures bool) (PartCut, error) {
	if index < 0 || index >= p.Count {
		return PartCut{}, ErrPartsClock
	}
	for i, part := range p.Parts {
		local := index - part.FirstChunk
		if local < 0 || local >= part.Chunks {
			continue
		}
		if part.begin == nil || part.length == nil {
			return PartCut{}, ErrPartsClock
		}
		begin, end := big.NewRat(int64(local)*8*ClockRate, 1), part.length
		if local+1 < part.Chunks {
			end = big.NewRat(int64(local+1)*8*ClockRate, 1)
		}
		absoluteBegin := new(big.Rat).Add(part.begin, begin)
		absoluteEnd := new(big.Rat).Add(part.begin, end)
		startTick, endTick := roundPartClock(absoluteBegin), roundPartClock(absoluteEnd)
		cut := PartCut{Part: i, LocalIndex: local, StartTicks: startTick, Duration: float64(endTick-startTick) / ClockRate,
			SourceStart: partSourceTime(begin), SourceDuration: partSourceTime(new(big.Rat).Sub(end, begin)),
			AudioSamples: partSamples(absoluteEnd) - partSamples(absoluteBegin)}
		if !pictures {
			return cut, nil
		}
		localBegin, localEnd := roundPartClock(begin), roundPartClock(end)
		start := math.Floor((float64(localBegin)-part.Clock.Phase)*float64(part.FPSNum)/(ClockRate*float64(part.FPSDen))) - 1
		for n := int64(math.Max(0, start)); ; n++ {
			frame := part.ticks(n)
			when := roundPartClock(frame)
			if when >= localEnd {
				return cut, nil
			}
			if when >= localBegin {
				cut.Frames = append(cut.Frames, roundPartClock(new(big.Rat).Add(part.begin, frame)))
			}
			if len(cut.Frames) > 482 {
				return PartCut{}, ErrPartsClock
			}
		}
	}
	return PartCut{}, ErrPartsClock
}
