/** Whole-file Auto uses one source clock, including any initial audio lead. */
export const VOD_CLOCK_RATE = 90000
export const VOD_CLOCK_VERSION = 'segment-clock-v5'
/** Only non-TS whole-file sources with an audio tail use this renderer. */
export const VOD_TAIL_VERSION = 'whole-tail-v2'
export const VOD_VIDEO_CLOCK_ARGS = ['-enc_time_base:v', '1:90000', '-fps_mode', 'passthrough']
const MAXIMUM = 172800
export type WholeVodClock = {
  phase: number
  end: number
  slack: number
  videoEnd?: number
  lastFrame?: number
}

export function wholeVodClock(
  formatStart: number,
  videoStart: number,
  videoEnd: number,
  inputTick = 0,
  mediaEnd = videoEnd,
): WholeVodClock {
  const phase = Math.round((videoStart - formatStart) * VOD_CLOCK_RATE),
    end = Math.round((mediaEnd - formatStart) * VOD_CLOCK_RATE),
    pictureEnd = Math.round((videoEnd - formatStart) * VOD_CLOCK_RATE)
  if (
    ![formatStart, videoStart, videoEnd, mediaEnd].every(Number.isFinite) ||
    !Number.isSafeInteger(phase) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(pictureEnd) ||
    pictureEnd <= phase ||
    end < pictureEnd ||
    end <= Math.max(phase, 0) ||
    end > MAXIMUM * VOD_CLOCK_RATE ||
    Math.abs(phase) > MAXIMUM * VOD_CLOCK_RATE
  )
    throw new Error('This source has no usable video clock.')
  return {
    phase,
    end,
    videoEnd: pictureEnd,
    slack:
      Number.isFinite(inputTick) && inputTick > 0
        ? Math.min(180, Math.ceil(inputTick * VOD_CLOCK_RATE) * 2)
        : 0,
  }
}

/** One cut's hold, never the entire gap from video EOF to a later audio cut. */
function hold(fps: number, length: number) {
  return ['settb=1/90000', `tpad=stop_mode=clone:stop_duration=${length + 1 / fps}`]
}

export function gridTimestamp(phase: number, fps: number, index: number) {
  return phase + Math.round((index * VOD_CLOCK_RATE) / fps)
}

export function firstGridFrame(phase: number, fps: number, begin: number) {
  const index = Math.max(0, Math.floor(((begin - phase) * fps) / VOD_CLOCK_RATE))
  return gridTimestamp(phase, fps, index) < begin ? index + 1 : index
}

/** Eight-second cuts, with a sub-frame final tail kept with its last picture. */
export function wholeVodPlan(clock: WholeVodClock, fps: number) {
  if (!Number.isFinite(fps) || fps < 1 || fps > 60) throw new Error('Invalid video frame rate.')
  const amount = ((clock.end - clock.phase) * fps) / VOD_CLOCK_RATE,
    nearest = Math.round(amount),
    phase = clock.phase / VOD_CLOCK_RATE,
    frames = Math.max(
      1,
      Math.abs(amount - nearest) <= (clock.slack * fps) / VOD_CLOCK_RATE + 1e-7
        ? nearest
        : Math.ceil(amount),
    ),
    last = gridTimestamp(clock.phase, fps, frames - 1),
    duration = phase + frames / fps,
    count = Math.max(1, Math.floor(last / (8 * VOD_CLOCK_RATE)) + 1)
  const chunk = (index: number) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= count)
      throw new Error('Invalid video segment.')
    const start = index * 8,
      end = index === count - 1 ? duration : start + 8
    return { start, end, duration: end - start }
  }
  return {
    duration,
    count,
    targetDuration: Math.ceil(Math.max(8, chunk(count - 1).duration)),
    chunk,
  }
}

/**
 * Resample on one global frame grid, then trim each independently encoded cut.
 * The fine time base preserves phase; the fps filter enforces the 60 fps cap.
 * Input -noaccurate_seek preserves decoder preroll for sampling at a boundary.
 * inputOffset restores that input's zero: the seek time for normal inputs,
 * or minus the container origin when TS inputs preserve absolute timestamps.
 */
function videoFilters(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  inputOffset: number,
  preserveRate: boolean,
) {
  if (preserveRate) {
    const shift = Math.round(start * VOD_CLOCK_RATE) - clock.phase
    return [
      ...wholeVodGrid(clock, fps, inputOffset),
      `trim=start_pts=${shift}:end_pts=${shift + Math.round(length * VOD_CLOCK_RATE)}`,
    ]
  }
  return [
    ...wholeVodGrid(clock, fps, inputOffset),
    `setpts=PTS+(${clock.phase - Math.round(start * VOD_CLOCK_RATE)})`,
    `trim=start_pts=0:end_pts=${Math.round(length * VOD_CLOCK_RATE)}`,
  ]
}

export function wholeVodVideoFilters(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  inputOffset = start,
) {
  return videoFilters(clock, fps, start, length, inputOffset, false)
}

export function wholeVodVideoFiltersPreservingRate(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  inputOffset = start,
) {
  return videoFilters(clock, fps, start, length, inputOffset, true)
}

export function wholeVodGrid(clock: WholeVodClock, fps: number, inputOffset: number) {
  return [
    'settb=1/90000',
    `setpts=PTS+(${Math.round(inputOffset * VOD_CLOCK_RATE) - clock.phase})`,
    `fps=fps=${fps}:round=near:eof_action=pass`,
    'settb=1/90000',
  ]
}

/**
 * Once a cut starts after video, seek only near its final GOP, preserve the
 * source timestamps, select its verified final picture, and place it
 * at this cut's first frame before padding. Audio seeks independently to the
 * requested cut. No filter generates hours of intermediate held pictures.
 */
function tailCut(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
  preserveRate: boolean,
) {
  const videoEnd = clock.videoEnd ?? clock.end
  if (clock.end <= videoEnd) return null
  const last = clock.lastFrame
  if (typeof last !== 'number' || !Number.isSafeInteger(last))
    throw new Error('The final source picture was not verified.')
  if (Math.round(start * VOD_CLOCK_RATE) <= last)
    return {
      seek: start,
      readDuration: undefined,
      separateAudio: false,
      held: false,
      filters: [
        ...hold(fps, length),
        ...videoFilters(clock, fps, start, length, start, preserveRate),
      ],
    }
  const seek = Math.max(0, Math.min(start, last / VOD_CLOCK_RATE) - 2)
  return {
    seek,
    readDuration: last / VOD_CLOCK_RATE - seek + 1,
    separateAudio: true,
    held: true,
    filters: heldVideoFiltersForRate(clock, fps, start, length, origin, last, preserveRate),
  }
}

export function wholeVodTailCut(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin = 0,
) {
  return tailCut(clock, fps, start, length, origin, false)
}

export function wholeVodTailCutPreservingRate(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin = 0,
) {
  return tailCut(clock, fps, start, length, origin, true)
}

export function heldVideoFiltersForRate(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
  last: number,
  preserveRate: boolean,
) {
  const begin = Math.round(start * VOD_CLOCK_RATE),
    first = gridTimestamp(clock.phase, fps, firstGridFrame(clock.phase, fps, begin)) - begin
  return [
    'settb=1/90000',
    `setpts=PTS-(${Math.round(origin * VOD_CLOCK_RATE)})`,
    `trim=start_pts=${last}:end_pts=${last + 1}`,
    'showinfo@lantern_held=checksum=0',
    'setpts=PTS-STARTPTS',
    `fps=fps=${fps}:round=near:eof_action=pass`,
    ...hold(fps, length),
    `setpts=PTS+(${first})`,
    ...videoFilters(clock, fps, start, length, start, preserveRate),
  ]
}

export function heldVideoFilters(
  clock: WholeVodClock,
  fps: number,
  start: number,
  length: number,
  origin: number,
  last: number,
) {
  return heldVideoFiltersForRate(clock, fps, start, length, origin, last, false)
}
