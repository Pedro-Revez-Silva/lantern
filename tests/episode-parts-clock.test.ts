import { test } from 'node:test'
import assert from 'node:assert/strict'
import { episodePartsClock, type EpisodePartClockInput } from '../src/server/episode-parts-clock.ts'
import { checkEpisodePartFrames } from '../src/server/episode-parts-render.ts'
import { wholeVodClock } from '../src/server/vod-clock.ts'

const part = (
  fileId: string,
  frames: number,
  fpsNum = 12,
  fpsDen = 1,
  phase = 0,
): EpisodePartClockInput => ({
  fileId,
  fpsNum,
  fpsDen,
  clock: wholeVodClock(0, phase / 90000, phase / 90000 + (frames * fpsDen) / fpsNum, 1 / 90000),
})

test('36 and 60 pictures form one eight-second episode in the explicitly reviewed order', () => {
  const p = episodePartsClock([part('first', 36), part('second', 60)])
  assert.equal(p.duration, 8)
  assert.equal(p.samples, 384000)
  assert.equal(p.count, 2)
  assert.equal(p.chunk(0).duration, 3)
  assert.equal(p.chunk(1).duration, 5)
  assert.equal(p.chunk(1).sourceStart, 0)
  assert.equal(p.chunk(1).start, 3)
  assert.equal(p.chunk(0).frameTicks.length + p.chunk(1).frameTicks.length, 96)
  assert.equal(p.at(3 - 1 / 90000).fileId, 'first')
  assert.equal(p.at(3).fileId, 'second')
  const reversed = episodePartsClock([part('second', 60), part('first', 36)])
  assert.equal(reversed.at(3).fileId, 'second')
  assert.equal(reversed.at(5).fileId, 'first')
})

test('fractional durations are added before rounding episode ticks and audio samples', () => {
  // Each 1001/24000 s part rounds to 2002 samples. Three such parts must be
  // 6006 samples, while examples at other cadences reveal the rounding trap.
  const sources = [
    part('a', 181, 24000, 1001, 1920),
    part('b', 273, 30000, 1001, 1),
    part('c', 599, 60000, 1001, 7),
    part('d', 194, 24, 1, 1),
  ]
  const p = episodePartsClock(sources)
  let end = 0,
    sample = 0
  for (let i = 0; i < p.count; i++) {
    const c = p.chunk(i)
    assert.equal(c.startTicks, end)
    assert.equal(c.firstSample, sample)
    assert.equal(c.audioSamples, c.endSample - c.firstSample)
    assert.ok(c.frameTicks.length <= 482)
    assert.ok(c.frameTicks.every((t) => t >= c.startTicks - 1 && t < c.endTicks + 1))
    assert.equal(p.at(c.start).index, i, 'every rounded join belongs to the next chunk')
    end = c.endTicks
    sample = c.endSample
  }
  // Independent rational sum in seconds, no product clock helper.
  let n = 0n,
    d = 1n
  for (const [i, frames] of [181, 273, 599, 194].entries()) {
    const s = sources[i],
      den = BigInt(90000 * s.fpsNum),
      num = BigInt(s.clock.phase * s.fpsNum) + BigInt(frames * 90000 * s.fpsDen)
    n = n * den + num * d
    d *= den
  }
  const rounded = (scale: bigint) => Number((2n * n * scale + d) / (2n * d))
  assert.equal(end, rounded(90000n))
  assert.equal(sample, rounded(48000n))
  assert.equal(end, p.durationTicks)
  assert.equal(sample, p.samples)
})

test('hundreds of mixed-rate plans have no gap, overlap or cumulative sample rounding drift', () => {
  let seed = 904137
  const random = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const rates = [
    [12, 1],
    [24, 1],
    [25, 1],
    [24000, 1001],
    [30000, 1001],
    [60000, 1001],
  ]
  for (let attempt = 0; attempt < 500; attempt++) {
    const sources = Array.from({ length: 2 + random(7) }, (_, i) => {
        const [n, d] = rates[random(rates.length)]
        return part('source-' + i, 1 + random(2400), n, d, random(9000))
      }),
      p = episodePartsClock(sources)
    let end = 0,
      sample = 0,
      pictures = 0
    for (let i = 0; i < p.count; i++) {
      const c = p.chunk(i)
      assert.equal(c.startTicks, end)
      assert.equal(c.firstSample, sample)
      assert.equal(p.at(c.start).index, i)
      assert.ok(c.endTicks > c.startTicks)
      assert.ok(c.audioSamples > 0)
      end = c.endTicks
      sample = c.endSample
      pictures += c.frameTicks.length
    }
    assert.equal(end, p.durationTicks)
    assert.equal(sample, p.samples)
    assert.ok(pictures > 0)
  }
})

test('all source facts are snapshotted; a later caller mutation cannot reorder or retime the episode', () => {
  const a = part('a', 36),
    b = part('b', 60),
    input = [a, b]
  const p = episodePartsClock(input),
    before = JSON.stringify(p.chunk(1))
  a.fileId = 'changed'
  a.clock.end += 90000
  input.reverse()
  assert.equal(JSON.stringify(p.chunk(1)), before)
  assert.throws(() => {
    ;(p.parts as unknown as unknown[]).reverse()
  })
  assert.throws(() => {
    ;(p.parts[0].clock as { end: number }).end = 0
  })
})

test('an exact join near the maximum timeline survives its decimal-seconds round trip', () => {
  const p = episodePartsClock([part('long', 1920000, 24, 1, 2), part('next', 24, 24)])
  const join = p.parts[1].start
  assert.equal(p.parts[1].startTicks, 7200000002)
  assert.equal(p.at(join).fileId, 'next')
  assert.equal(p.at(join - 1 / 90000).fileId, 'long')
  assert.equal(p.at(join + 1 / 90000).fileId, 'next')
})

test('invalid membership, rates, clocks and out-of-bounds positions refuse without allocating a media timeline', () => {
  for (const input of [
    [],
    [part('a', 1)],
    Array.from({ length: 9 }, (_, i) => part(String(i), 1)),
    [part('a', 1), part('a', 1)],
    [part('a', 1), { ...part('b', 1), fpsNum: NaN }],
    [part('a', 1), { ...part('b', 1), fpsDen: 0 }],
    [part('a', 1), { ...part('b', 1), fpsNum: 61 }],
    [part('a', 1), { ...part('b', 1), clock: { phase: 0, end: Infinity, slack: 0 } }],
    [part('a', 1), { ...part('b', 1), clock: { phase: -1, end: 90000, slack: 0 } }],
    [
      part('a', 1),
      { ...part('b', 1), clock: { phase: 0, end: 90000, videoEnd: 100000, slack: 0 } },
    ],
    [part('a', 24 * 100000, 24), part('b', 24 * 100000, 24)],
  ])
    assert.throws(() => episodePartsClock(input))
  const p = episodePartsClock([part('a', 36), part('b', 60)])
  for (const i of [-1, 2, 0.5, Infinity, NaN]) assert.throws(() => p.chunk(i))
  for (const at of [-1, 8, Infinity, NaN]) assert.throws(() => p.at(at))
})

test('publication gate refuses missing, extra, shifted or unverifiable pictures at any part', () => {
  const p = episodePartsClock([part('a', 36), part('b', 60)])
  for (const output of ['null', '{', '[]'])
    assert.throws(() => checkEpisodePartFrames(output, p, 0), { status: 503 })
  for (let i = 0; i < p.count; i++) {
    const frames = p.chunk(i).frameTicks.map((t) => ({ best_effort_timestamp: t + 126000 }))
    checkEpisodePartFrames(JSON.stringify({ frames }), p, i)
    for (const bad of [
      frames.slice(1),
      [...frames, frames[0]],
      frames.map((f) => ({ best_effort_timestamp: f.best_effort_timestamp + 3 })),
      frames.map(() => ({})),
      frames.map(() => null),
      null,
    ])
      assert.throws(() => checkEpisodePartFrames(JSON.stringify({ frames: bad }), p, i))
  }
})
