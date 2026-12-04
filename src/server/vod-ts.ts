import { HttpError } from './store.ts'
import {
  VOD_CLOCK_RATE,
  wholeVodGrid,
  wholeVodPlan,
  wholeVodVideoFilters,
  type WholeVodClock,
} from './vod-clock.ts'

/** TS seeking is not keyframe-aware. Never reuse chunks built without preroll. */
export const VOD_TS_VERSION = 'ts-preroll-v2'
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
export function transportVodCut(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
) {
  const videoEnd = (clock.videoEnd ?? clock.end) / VOD_CLOCK_RATE,
    video = wholeVodPlan({ ...clock, end: clock.videoEnd ?? clock.end }, fps),
    pictures = Math.round((video.duration - clock.phase / VOD_CLOCK_RATE) * fps),
    lastOnGrid = ((pictures - 1) * VOD_CLOCK_RATE) / fps,
    last = clock.phase + Math.round(lastOnGrid),
    seek = Math.max(0, Math.min(start, videoEnd) - PREROLL),
    readDuration = Math.min(videoEnd + 1, start + length + 1) - seek
  let filters: string[]
  if (Math.round(start * VOD_CLOCK_RATE) > last) {
    const n = Math.max(0, Math.ceil((start - clock.phase / VOD_CLOCK_RATE) * fps - 1e-7)),
      first =
        clock.phase + Math.round((n * VOD_CLOCK_RATE) / fps) - Math.round(start * VOD_CLOCK_RATE)
    filters = [
      ...wholeVodGrid(clock, fps, -origin),
      `trim=start_pts=${Math.floor(lastOnGrid)}:end_pts=${Math.floor((pictures * VOD_CLOCK_RATE) / fps)}`,
      `tpad=stop_mode=clone:stop_duration=${length + 1 / fps}`,
      `setpts=PTS+(${first - Math.round(lastOnGrid)})`,
      // tpad rounds a frame period to its input time base. Resampling the
      // clones on the global grid prevents accumulated fractional-tick drift.
      ...wholeVodVideoFilters(clock, fps, start, length),
    ]
  } else {
    filters = [
      ...(clock.end > (clock.videoEnd ?? clock.end)
        ? [`tpad=stop_mode=clone:stop_duration=${length + 1 / fps}`]
        : []),
      ...wholeVodVideoFilters(clock, fps, start, length, -origin),
    ]
  }
  return { seek, readDuration, filters, audioStart: origin + start }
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
  let n = Math.max(0, Math.floor(((begin - clock.phase) * fps) / VOD_CLOCK_RATE))
  for (; expected.length <= 482; n++) {
    const at = clock.phase + Math.round((n * VOD_CLOCK_RATE) / fps)
    if (at >= end) break
    if (at >= begin) expected.push(at + 126000)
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
