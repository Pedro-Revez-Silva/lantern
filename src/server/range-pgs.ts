import {
  PGS_CODEC,
  chunkCaptions,
  chunkHasCaptions,
  type ChunkOverlay,
  type PgsSelection,
  type PgsTrack,
} from './pgs-captions.ts'
import { frameClock, type Timeline } from './episode-segments.ts'

/**
 * Embedded PGS burn-in on reviewed episode ranges (docs/range-pgs-captions.md).
 *
 * The indexed track (pgs-captions.ts) holds display-set times on the source
 * clock: subtitle PTS minus the container start time, the same zero as
 * `frameClock`. A range is a set of exact source frames, so captions are mapped
 * once, from source time to source frame, and every later step (chunk clipping,
 * merging, budgets, enable intervals) works on whole frames:
 *
 *   frame k shows display set i  ⇔  at(i) ≤ clock(k) + slack < at(i + 1)
 *
 * `slack` is the review's own frame-grid tolerance (one tick of the video time
 * base or 1% of a frame, whichever is larger; at most a quarter frame): every
 * reviewed frame's real PTS lies within it of the grid, so a display set
 * stamped on a frame's real (rounded) PTS belongs to that frame, as a player
 * comparing PTS would show it. A display set superseded before any frame is
 * never shown. Frames outside the selected range are never encoded, so a cue
 * held into the range is drawn from its first frame and one ending at or
 * starting at an edge is not drawn at all.
 *
 * Output differs from the Off range rendition only in chunks that draw a
 * selected caption; those keys add this renderer, the mode and the stream.
 */
export const RANGE_PGS_RENDERER = 'range-pgs-frames-v2'

export const RANGE_PGS_FORCED_EMPTY =
  'This caption track marks none of this episode’s captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off.'
export const RANGE_PGS_NOT_REVIEWED =
  'This caption track was not part of this episode’s review, so it cannot be burned in. Choose Off or a text caption.'

/** The bitmap stream is one of the reviewed (immutable) timeline's PGS streams. */
export function reviewedPgsStream(t: Timeline, stream: { index?: number; codec_name?: string }) {
  return t.subtitles.some(
    (s) => s.index === stream.index && s.codec === PGS_CODEC && s.codec === stream.codec_name,
  )
}

/** Seconds a reviewed frame's real PTS may lie from its grid time (probeTimeline). */
function slack(t: Timeline) {
  const tick = t.video.tbNum / t.video.tbDen,
    frame = t.video.fpsDen / t.video.fpsNum
  return Math.min(Math.max(tick, frame * 0.01), frame / 4)
}
/** First frame on which a display set starting at `at` (source clock) can be shown. */
function firstFrame(t: Timeline, at: number) {
  // k ≥ (at − slack − clock(0)) / frame; a millionth of a frame absorbs float noise.
  return Math.ceil(((at - slack(t) - frameClock(t, 0)) * t.video.fpsNum) / t.video.fpsDen - 1e-6)
}
/** Index of the last display set mapped at or before `frame` (−1 when none). */
function lastAtOrBefore(track: PgsTrack, t: Timeline, frame: number) {
  let low = 0,
    high = track.screens.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (firstFrame(t, track.screens[middle].at) <= frame) low = middle + 1
    else high = middle
  }
  return low - 1
}

/**
 * The display sets of frames [f0, f1) re-timed in whole source frames: `at` is
 * the first frame each one is drawn on (held sets start at f0), and a set
 * superseded before any frame is dropped. Only the sets of this interval are
 * materialized; the index itself is never copied.
 */
function framed(track: PgsTrack, t: Timeline, f0: number, f1: number): PgsTrack {
  const screens: PgsTrack['screens'] = []
  if (f1 <= f0) return { ...track, screens }
  for (
    let i = Math.max(0, lastAtOrBefore(track, t, f0));
    i < track.screens.length && firstFrame(t, track.screens[i].at) < f1;
    i++
  ) {
    const screen = track.screens[i],
      at = Math.max(f0, firstFrame(t, screen.at))
    if (screens.at(-1)?.at === at) screens.pop()
    screens.push({ ...screen, at })
  }
  return { ...track, screens }
}

export type RangeChunkCaptions = {
  atlas: Buffer
  width: number
  height: number
  /** `from`/`to`: frame offsets [from, to) from the chunk's first frame. */
  overlays: ChunkOverlay[]
}

/** Metadata only: whether any selected caption is drawn on frames [f0, f1). */
export function rangeChunkHasCaptions(
  track: PgsTrack,
  t: Timeline,
  f0: number,
  f1: number,
  selection: PgsSelection,
) {
  return chunkHasCaptions(framed(track, t, f0, f1), f0, f1 - f0, selection)
}

/**
 * The atlas and frame intervals of frames [f0, f1), with every budget of the
 * whole-file renderer (screens, packed pixels and full decoded objects, even
 * when cropped). Null when no selected caption is drawn.
 */
export function rangeChunkCaptions(
  track: PgsTrack,
  t: Timeline,
  f0: number,
  f1: number,
  selection: PgsSelection,
): RangeChunkCaptions | null {
  return chunkCaptions(framed(track, t, f0, f1), f0, f1 - f0, selection)
}

/**
 * Whether a forced composition object is drawn on any frame of [a, b). A mark
 * outside the range proves nothing about this episode. Metadata only and
 * linear in the track's display sets; no screen or pixel budget applies.
 */
export function rangeHasForced(track: PgsTrack, t: Timeline, a: number, b: number) {
  if (b <= a || !track.forcedObjects) return false
  for (
    let i = Math.max(0, lastAtOrBefore(track, t, a));
    i < track.screens.length && firstFrame(t, track.screens[i].at) < b;
    i++
  ) {
    const screen = track.screens[i]
    if (!screen.objects.some((c) => c.forced)) continue
    const from = Math.max(a, firstFrame(t, screen.at)),
      next = track.screens[i + 1],
      to = Math.min(b, next ? firstFrame(t, next.at) : b)
    if (to > from) return true
  }
  return false
}

/**
 * Video graph of one captioned range chunk. The source picture is trimmed to
 * the chunk's exact frames and placed on the episode clock exactly as the Off
 * rendition is; captions are then composited in source coordinates, each
 * enabled between half-frame thresholds of its first and end-exclusive frame,
 * and only then scaled with the picture. The one-frame atlas (time zero) is
 * held for every picture, as in the whole-file graph. All values are server
 * numbers.
 */
export function rangeBurnInGraph(input: {
  /** `[0:N]trim=…,setpts=…` of the Off graph, without a label. */
  picture: string
  overlays: ChunkOverlay[]
  /** Episode-relative start of the chunk's first frame. */
  start: number
  fpsNum: number
  fpsDen: number
  tail: string[]
}) {
  const n = (value: number) => value.toFixed(9),
    frame = input.fpsDen / input.fpsNum,
    at = (offset: number) => n(input.start + (offset - 0.5) * frame)
  const count = input.overlays.length
  const parts = [
    `${input.picture}[p]`,
    `[1:v]${count > 1 ? `split=${count}` : 'null'}${input.overlays.map((_, i) => `[a${i}]`).join('')}`,
  ]
  let previous = '[p]'
  input.overlays.forEach((o, i) => {
    parts.push(`[a${i}]crop=${o.width}:${o.height}:0:${o.row}[c${i}]`)
    parts.push(
      `${previous}[c${i}]overlay=x=${o.x}:y=${o.y}:eof_action=repeat:enable='gte(t,${at(o.from)})*lt(t,${at(o.to)})'[o${i}]`,
    )
    previous = `[o${i}]`
  })
  parts.push(`${previous}${input.tail.join(',')}[v]`)
  return parts.join(';')
}
