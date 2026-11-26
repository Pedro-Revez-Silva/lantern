/**
 * One episode clock for an explicitly ordered set of whole files.
 *
 * This is the timing primitive for reviewed multipart episodes, not a producer
 * or an authorization boundary. Callers must attest and own every source,
 * preserve the reviewed order and map tracks explicitly. No filename inference
 * or duration-only concatenation is performed here.
 *
 * Each file retains the existing whole-file Auto clock (including an audio
 * lead/tail and the final held picture). A cut never crosses a source boundary.
 * Episode PTS and 48 kHz sample boundaries come from the same exact cumulative
 * rational clock, rounded only at the final boundary. Independently rounding
 * each file's length would introduce gaps at fractional-rate joins.
 */
import { wholeVodPlan, type WholeVodClock } from './vod-clock.ts'

export const EPISODE_PARTS_CLOCK_VERSION = 'episode-parts-clock-v1'
const TICKS = 90000
const SAMPLES = 48000
const CHUNK = 8
const MAX_SECONDS = 172800

type Rational = { n: bigint; d: bigint }
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b))
const fraction = (n: bigint, d: bigint): Rational => {
  const g = gcd(n < 0n ? -n : n, d)
  return { n: n / g, d: d / g }
}
const add = (a: Rational, b: Rational) => fraction(a.n * b.d + b.n * a.d, a.d * b.d)
const integer = (value: number): Rational => ({ n: BigInt(value), d: 1n })
const round = (value: Rational) => Number((2n * value.n + value.d) / (2n * value.d))
const seconds = (ticks: Rational) => Number(ticks.n) / Number(ticks.d) / TICKS
const sample = (ticks: Rational) =>
  round(fraction(ticks.n * BigInt(SAMPLES), ticks.d * BigInt(TICKS)))
const safe = (n: number, lo: number, hi: number) => Number.isSafeInteger(n) && n >= lo && n <= hi
const invalid = (): never => {
  throw new Error('These ordered episode files have no usable timeline.')
}

export type EpisodePartClockInput = {
  /** Immutable catalogue file identity; never a path or a client-supplied URL. */
  fileId: string
  clock: WholeVodClock
  fpsNum: number
  fpsDen: number
}

export type EpisodePartCut = {
  index: number
  part: number
  fileId: string
  localIndex: number
  /** Source-relative cut; the renderer must retain its own container origin. */
  sourceStart: number
  sourceDuration: number
  /** Half-open episode-clock boundaries, not independently rounded durations. */
  startTicks: number
  endTicks: number
  start: number
  duration: number
  firstSample: number
  endSample: number
  audioSamples: number
  /** Expected decoded picture timestamps before the MPEG-TS 1.4 s offset. */
  frameTicks: readonly number[]
}

export type EpisodePartClock = Readonly<{
  fileId: string
  clock: Readonly<WholeVodClock>
  fpsNum: number
  fpsDen: number
  startTicks: number
  endTicks: number
  start: number
  duration: number
  firstChunk: number
  chunks: number
}>

export function episodePartsClock(input: readonly EpisodePartClockInput[]) {
  if (!Array.isArray(input) || input.length < 2 || input.length > 8) invalid()
  const ids = new Set<string>()
  let elapsed: Rational = integer(0),
    count = 0
  const internal = input.map((part: EpisodePartClockInput) => {
    if (
      !part ||
      typeof part.fileId !== 'string' ||
      !part.fileId.length ||
      part.fileId.length > 256 ||
      ids.has(part.fileId) ||
      !safe(part.fpsNum, 1, 1000000) ||
      !safe(part.fpsDen, 1, 1000000) ||
      part.fpsNum < part.fpsDen ||
      part.fpsNum > 60 * part.fpsDen
    )
      invalid()
    ids.add(part.fileId)
    const c = part.clock
    if (
      !c ||
      !safe(c.phase, 0, MAX_SECONDS * TICKS) ||
      !safe(c.end, 1, MAX_SECONDS * TICKS) ||
      !safe(c.videoEnd ?? c.end, c.phase + 1, c.end) ||
      !safe(c.slack, 0, 180)
    )
      invalid()
    const clock = Object.freeze({ ...c }),
      fps = part.fpsNum / part.fpsDen,
      local = wholeVodPlan(clock, fps),
      frames = Math.round((local.duration - clock.phase / TICKS) * fps)
    if (!safe(frames, 1, MAX_SECONDS * 60)) invalid()
    // phase is already attested in 90 kHz ticks. The frame period remains a
    // rational until the episode boundary, including across different rates.
    const length = add(
        integer(clock.phase),
        fraction(BigInt(frames) * BigInt(TICKS) * BigInt(part.fpsDen), BigInt(part.fpsNum)),
      ),
      begin = elapsed,
      end = add(begin, length)
    if (end.n > BigInt(MAX_SECONDS * TICKS) * end.d) invalid()
    const firstChunk = count
    count += local.count
    elapsed = end
    return {
      fileId: part.fileId,
      fpsNum: part.fpsNum,
      fpsDen: part.fpsDen,
      clock,
      local,
      length,
      begin,
      end,
      firstChunk,
    }
  })
  const parts: readonly EpisodePartClock[] = Object.freeze(
    internal.map((p) =>
      Object.freeze({
        fileId: p.fileId,
        clock: p.clock,
        fpsNum: p.fpsNum,
        fpsDen: p.fpsDen,
        startTicks: round(p.begin),
        endTicks: round(p.end),
        start: round(p.begin) / TICKS,
        duration: (round(p.end) - round(p.begin)) / TICKS,
        firstChunk: p.firstChunk,
        chunks: p.local.count,
      }),
    ),
  )
  const chunk = (index: number): EpisodePartCut => {
    if (!safe(index, 0, count - 1)) return invalid()
    const part = internal.findIndex(
        (p) => index >= p.firstChunk && index < p.firstChunk + p.local.count,
      ),
      p = internal[part],
      localIndex = index - p.firstChunk,
      begin = integer(localIndex * CHUNK * TICKS),
      end = localIndex === p.local.count - 1 ? p.length : integer((localIndex + 1) * CHUNK * TICKS),
      absoluteBegin = add(p.begin, begin),
      absoluteEnd = add(p.begin, end),
      startTicks = round(absoluteBegin),
      endTicks = round(absoluteEnd),
      firstSample = sample(absoluteBegin),
      endSample = sample(absoluteEnd),
      localBegin = round(begin),
      localEnd = round(end),
      frameTicks: number[] = []
    // At most 8 seconds of pictures plus a fractional final tail. Enumerating
    // the output grid is bounded independently of a source's full frame count.
    let n = Math.max(
      0,
      Math.floor(((localBegin - p.clock.phase) * p.fpsNum) / (TICKS * p.fpsDen)) - 1,
    )
    for (; ; n++) {
      const local = add(
        integer(p.clock.phase),
        fraction(BigInt(n) * BigInt(TICKS) * BigInt(p.fpsDen), BigInt(p.fpsNum)),
      )
      if (round(local) >= localEnd) break
      if (round(local) >= localBegin) frameTicks.push(round(add(p.begin, local)))
      if (frameTicks.length > 482) return invalid()
    }
    return Object.freeze({
      index,
      part,
      fileId: p.fileId,
      localIndex,
      sourceStart: seconds(begin),
      sourceDuration: seconds(fraction(end.n * begin.d - begin.n * end.d, end.d * begin.d)),
      startTicks,
      endTicks,
      start: startTicks / TICKS,
      duration: (endTicks - startTicks) / TICKS,
      firstSample,
      endSample,
      audioSamples: endSample - firstSample,
      frameTicks: Object.freeze(frameTicks),
    })
  }
  const durationTicks = round(elapsed)
  return Object.freeze({
    version: EPISODE_PARTS_CLOCK_VERSION,
    parts,
    count,
    durationTicks,
    duration: durationTicks / TICKS,
    samples: sample(elapsed),
    targetDuration: Math.ceil(
      Math.max(CHUNK, ...internal.map((p) => chunk(p.firstChunk + p.local.count - 1).duration)),
    ),
    chunk,
    /** A join belongs to the next part; positions outside this episode refuse. */
    at(position: number) {
      if (!Number.isFinite(position) || position < 0 || position >= durationTicks / TICKS)
        return invalid()
      // Recover an exact tick after its decimal-seconds round trip. A fixed
      // epsilon is insufficient near the two-day limit (one ulp > 1e-7 tick).
      const raw = position * TICKS,
        nearest = Math.round(raw),
        tick =
          Math.abs(raw - nearest) <= 4 * Number.EPSILON * Math.max(1, Math.abs(raw))
            ? nearest
            : Math.floor(raw),
        ticks = Math.min(durationTicks - 1, tick),
        part = parts.findIndex((p) => ticks >= p.startTicks && ticks < p.endTicks),
        p = internal[part]
      if (!p) return invalid()
      const local = Math.max(0, ticks - parts[part].startTicks)
      return chunk(p.firstChunk + Math.min(p.local.count - 1, Math.floor(local / (CHUNK * TICKS))))
    },
  })
}

export type EpisodePartsClock = ReturnType<typeof episodePartsClock>
