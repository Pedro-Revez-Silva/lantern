import { HttpError } from './store.ts'
import {
  VOD_CLOCK_RATE,
  firstGridFrame,
  gridTimestamp,
  heldVideoFiltersForRate,
  wholeVodVideoFilters,
  wholeVodVideoFiltersPreservingRate,
  type WholeVodClock,
} from './vod-clock.ts'

/** TS seeking is not keyframe-aware. Never reuse chunks built without preroll. */
export const VOD_TS_VERSION = 'ts-preroll-v3'
export const HELD_PICTURE_LOG_ARGS = ['-loglevel', 'level+info', '-nostats'] as const
const PREROLL = 30
const WRAP = 2 ** 33

class TransportVodClockError extends HttpError {
  constructor() {
    super(
      503,
      'The video cut could not be verified within the processing limit. Try Original or reopen playback.',
    )
  }
}

/**
 * Seek up to 30 seconds before the requested picture. Audio uses a separate
 * input seeking to the actual cut, so an audio tail never replays old samples.
 * For cuts beyond video EOF, sample its final GOP once and extend only the last
 * output picture, rather than generating every frame from EOF to the cut.
 * Absolute timestamps prevent FFmpeg rebasing video to the first mapped
 * stream when the earlier audio is read through the other input.
 */
function transportCut(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
  preserveRate: boolean,
) {
  if (!Number.isFinite(fps) || fps < 1 || fps > 60) throw new Error('Invalid video frame rate.')
  const videoEndTicks = clock.videoEnd ?? clock.end,
    videoEnd = videoEndTicks / VOD_CLOCK_RATE,
    seek = Math.max(0, Math.min(start, videoEnd) - PREROLL),
    readDuration = Math.min(videoEnd + 1, start + length + 1) - seek,
    audioStart = origin + start,
    begin = Math.round(start * VOD_CLOCK_RATE),
    last = clock.lastFrame
  const filters: string[] = []
  if (clock.end > videoEndTicks) {
    if (
      typeof last === 'number' &&
      Number.isSafeInteger(last) &&
      last >= clock.phase &&
      last < clock.end
    ) {
      if (begin > last) {
        const seek = Math.max(0, last / VOD_CLOCK_RATE - PREROLL)
        return {
          seek,
          readDuration: last / VOD_CLOCK_RATE - seek + 1,
          held: true,
          filters: heldVideoFiltersForRate(clock, fps, start, length, origin, last, preserveRate),
          audioStart,
        }
      }
    } else if (begin >= videoEndTicks) {
      throw new HttpError(503, 'The final source picture was not verified.')
    }
    filters.push(`tpad=stop_mode=clone:stop_duration=${length + 1 / fps}`)
  }
  filters.push(
    ...(preserveRate
      ? wholeVodVideoFiltersPreservingRate(clock, fps, start, length, -origin)
      : wholeVodVideoFilters(clock, fps, start, length, -origin)),
  )
  return { seek, readDuration, filters, audioStart, held: false }
}

export function transportVodCut(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
) {
  return transportCut(clock, fps, start, length, origin, false)
}

export function transportVodCutPreservingRate(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
) {
  return transportCut(clock, fps, start, length, origin, true)
}

export function heldPictureCheck(pts: number | undefined, video: number) {
  if (pts === undefined) return undefined
  return (diagnostics: string) => {
    const pictures = [
      ...diagnostics.matchAll(
        /^\[showinfo@lantern_held @ 0x[0-9a-f]+\] \[info\] n:\s*\d+ pts:\s*(-?\d+) /gm,
      ),
    ]
    const videoDecodeError =
      /^\[vist#0:[^\]\r\n]+\](?: \[dec:[^\]\r\n]+\])? (?:\[(?:error|fatal|panic)\]|\[[a-z]+\] corrupt decoded frame\b)/m
    const corruptPackets = diagnostics.matchAll(
      /^\[in#0\/[^\]\r\n]+\] \[[a-z]+\] corrupt input packet in stream ([0-9]+)\b/gm,
    )
    if (
      pictures.length !== 1 ||
      Number(pictures[0][1]) !== pts ||
      videoDecodeError.test(diagnostics) ||
      Array.from(corruptPackets).some((packet) => Number(packet[1]) === video)
    )
      throw new TransportVodClockError()
  }
}

/** A successful encoder exit can still contain no video after a TS seek. */
export function checkTransportVodFrames(
  output: string,
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
) {
  const frames = JSON.parse(output).frames as { best_effort_timestamp?: number }[] | undefined
  const begin = Math.round(start * VOD_CLOCK_RATE),
    end = Math.round((start + length) * VOD_CLOCK_RATE),
    expected: number[] = []
  let n = firstGridFrame(clock.phase, fps, begin)
  for (; expected.length <= 482; n++) {
    const at = gridTimestamp(clock.phase, fps, n)
    if (at >= end) break
    expected.push(at + 126000)
  }
  if (
    !expected.length ||
    expected.length > 482 ||
    !Array.isArray(frames) ||
    frames.length !== expected.length
  )
    throw new TransportVodClockError()
  for (let i = 0; i < frames.length; i++) {
    const at = frames[i].best_effort_timestamp
    if (!Number.isSafeInteger(at)) throw new TransportVodClockError()
    const delta = at! - expected[i],
      distance = delta - Math.round(delta / WRAP) * WRAP
    if (Math.abs(distance) > 2) throw new TransportVodClockError()
  }
}
