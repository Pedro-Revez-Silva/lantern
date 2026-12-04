/** Bounded Auto cuts for the multipart clock; ownership remains the caller's. */
import { HttpError } from './store.ts'
import { type EpisodePartsClock } from './episode-parts-clock.ts'
import { transportVodCut } from './vod-ts.ts'
import { wholeVodVideoFilters, VOD_VIDEO_CLOCK_ARGS } from './vod-clock.ts'
import { burnInFilter, type ChunkOverlay } from './pgs-captions.ts'

/**
 * Output-identity revision of mapped cuts (explicit silence, no-crop fitting,
 * source-grid bitmap captions). The original arguments are unchanged when
 * none of those options is used.
 */
export const EPISODE_PARTS_RENDER_VERSION = 'episode-parts-render-v3'

/**
 * Held final picture over an audio tail. The exact clock keeps a fractional
 * final frame (`wholeVodPlan` rounds up), but tpad truncates `stop_duration`
 * to whole input frames, so the exact whole-file hold can end one picture
 * short. As on the MPEG-TS path (vod-ts.ts), clone one frame period more and
 * let the global-grid resample and the cut trim bound the actual pictures.
 */
export function partsHoldFilters(clock: { end: number; videoEnd?: number }, fps: number) {
  const length = (clock.end - (clock.videoEnd ?? clock.end)) / 90000
  return length > 0 ? [`tpad=stop_mode=clone:stop_duration=${length + 1 / fps}`] : []
}

/**
 * The largest even picture of this member's display aspect inside the output
 * frame, centred. Never crops and never distorts: the remainder is black.
 */
export function partsFit(
  display: { width: number; height: number },
  frame: { width: number; height: number },
) {
  const factor = Math.min(frame.width / display.width, frame.height / display.height)
  const width = Math.min(frame.width, Math.max(2, Math.floor((display.width * factor) / 2) * 2)),
    height = Math.min(frame.height, Math.max(2, Math.floor((display.height * factor) / 2) * 2))
  return {
    width,
    height,
    x: Math.floor((frame.width - width) / 4) * 2,
    y: Math.floor((frame.height - height) / 4) * 2,
  }
}

export function episodePartRender(
  plan: EpisodePartsClock,
  index: number,
  input: {
    /** Server-resolved, attested source. A path never comes from an API body. */
    path: string
    origin: number
    transport: boolean
    video: number
    audio: number | null
    width: number
    height: number
    bitrate: number
    level: string
    /**
     * Explicit reviewed silence for a member without the mapped logical audio
     * (`audio` must be null): exactly this cut's cumulative sample count.
     */
    silence?: boolean
    /** This member's picture fitted inside width×height without cropping. */
    fit?: { width: number; height: number; x: number; y: number } | null
    /**
     * Bitmap captions of THIS member, composed on its own whole-file frame grid
     * (cut-relative times from chunkCaptions(track, sourceStart, sourceDuration))
     * before the cut is placed on the episode clock. The atlas is stdin.
     */
    captions?: { overlays: ChunkOverlay[]; width: number; height: number } | null
  },
) {
  const cut = plan.chunk(index),
    part = plan.parts[cut.part],
    fps = part.fpsNum / part.fpsDen,
    transport = input.transport
      ? transportVodCut(part.clock, fps, cut.sourceStart, cut.sourceDuration, input.origin)
      : null,
    filters = transport?.filters ?? [
      ...partsHoldFilters(part.clock, fps),
      ...wholeVodVideoFilters(part.clock, fps, cut.sourceStart, cut.sourceDuration),
    ],
    audioStart = transport?.audioStart ?? 0
  const heldPicture = transport?.held ? part.clock.lastFrame : undefined
  if (input.silence && input.audio !== null)
    throw new Error('Silence replaces a missing track only.')
  const fitted = input.fit
    ? [
        `scale=${input.fit.width}:${input.fit.height}`,
        'setsar=1',
        `pad=${input.width}:${input.height}:${input.fit.x}:${input.fit.y}:black`,
      ]
    : [`scale=${input.width}:${input.height}`]
  const tail = [...fitted, 'setsar=1', 'format=yuv420p']
  const silence = input.silence
    ? `anullsrc=r=48000:cl=stereo,atrim=end_sample=${cut.audioSamples},asetpts=N/SR/TB[silence]`
    : null
  const mapped = !!(input.fit || input.silence || input.captions)
  if (mapped) {
    const atlasInput = transport && input.audio !== null ? 2 : 1
    const graph = input.captions
      ? burnInFilter(
          input.video,
          input.captions.overlays,
          tail,
          { phase: part.clock.phase, fps, start: cut.sourceStart },
          filters,
          atlasInput,
        )
      : null
    return {
      cut,
      heldPicture,
      args: [
        ...(heldPicture === undefined ? [] : ['-err_detect:v', 'explode']),
        ...(transport ? ['-copyts'] : []),
        ...(transport && cut.sourceStart === 0
          ? []
          : ['-ss', String(transport?.seek ?? cut.sourceStart)]),
        '-noaccurate_seek',
        ...(transport ? ['-t', String(transport.readDuration)] : []),
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        input.path,
        ...(transport && input.audio !== null
          ? [
              ...(cut.sourceStart > 0 ? ['-ss', String(cut.sourceStart)] : []),
              '-protocol_whitelist',
              'file,pipe',
              '-i',
              input.path,
            ]
          : []),
        // The chunk's caption atlas (one raw frame on stdin), never a file or URL.
        ...(input.captions
          ? [
              '-format_whitelist',
              'rawvideo',
              '-protocol_whitelist',
              'pipe',
              '-f',
              'rawvideo',
              '-pixel_format',
              'yuva444p',
              '-video_size',
              `${input.captions.width}x${input.captions.height}`,
              '-framerate',
              '1',
              '-i',
              'pipe:0',
            ]
          : []),
        '-t',
        String(Math.max(cut.sourceDuration, cut.audioSamples / 48000)),
        ...(graph || silence
          ? ['-filter_complex', [graph, silence].filter(Boolean).join(';')]
          : []),
        ...(graph ? ['-map', '[v]'] : ['-map', `0:${input.video}`]),
        ...(input.audio !== null
          ? ['-map', `${transport ? 1 : 0}:${input.audio}`]
          : silence
            ? ['-map', '[silence]']
            : ['-an']),
        '-sn',
        '-dn',
        ...(graph ? [] : ['-vf', [...filters, ...tail].join(',')]),
        ...encoder(input, fps),
        ...(input.audio !== null
          ? [
              '-af',
              `atrim=start=${audioStart}:end=${audioStart + cut.sourceDuration},asetpts=PTS-${audioStart}/TB,aresample=48000:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_len=${cut.audioSamples},atrim=end_sample=${cut.audioSamples}`,
            ]
          : []),
        ...muxer(cut.startTicks),
      ],
    }
  }
  return {
    cut,
    heldPicture,
    args: [
      ...(heldPicture === undefined ? [] : ['-err_detect:v', 'explode']),
      ...(transport ? ['-copyts'] : []),
      // -ss 0 can skip audio preceding the first TS video packet.
      ...(transport && cut.sourceStart === 0
        ? []
        : ['-ss', String(transport?.seek ?? cut.sourceStart)]),
      '-noaccurate_seek',
      ...(transport ? ['-t', String(transport.readDuration)] : []),
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      input.path,
      ...(transport && input.audio !== null
        ? [
            ...(cut.sourceStart > 0 ? ['-ss', String(cut.sourceStart)] : []),
            '-protocol_whitelist',
            'file,pipe',
            '-i',
            input.path,
          ]
        : []),
      '-t',
      // The cumulative episode boundary can need one more sample than an
      // independently rounded file duration. Filters own the exact ends.
      String(Math.max(cut.sourceDuration, cut.audioSamples / 48000)),
      '-map',
      `0:${input.video}`,
      ...(input.audio !== null ? ['-map', `${transport ? 1 : 0}:${input.audio}`] : ['-an']),
      '-sn',
      '-dn',
      '-vf',
      [...filters, `scale=${input.width}:${input.height}`, 'setsar=1', 'format=yuv420p'].join(','),
      ...VOD_VIDEO_CLOCK_ARGS,
      '-c:v',
      'libx264',
      '-x264-params',
      `fps=${fps}`,
      '-preset',
      'veryfast',
      '-profile:v',
      'high',
      '-level:v',
      input.level,
      '-bf',
      '0',
      '-threads',
      '2',
      '-b:v',
      String(input.bitrate),
      '-maxrate',
      String(Math.ceil(input.bitrate * 1.15)),
      '-bufsize',
      String(input.bitrate * 2),
      '-g',
      String(Math.max(1, Math.round(fps * 2))),
      '-keyint_min',
      String(Math.max(1, Math.round(fps * 2))),
      '-sc_threshold',
      '0',
      '-flags',
      '+cgop',
      ...(input.audio !== null
        ? [
            '-af',
            `atrim=start=${audioStart}:end=${audioStart + cut.sourceDuration},asetpts=PTS-${audioStart}/TB,aresample=48000:first_pts=0,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_len=${cut.audioSamples},atrim=end_sample=${cut.audioSamples}`,
          ]
        : []),
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-avoid_negative_ts',
      'disabled',
      '-output_ts_offset',
      String((cut.startTicks + 126000) / 90000),
      '-muxdelay',
      '0',
      '-muxpreload',
      '0',
      '-mpegts_copyts',
      '1',
      '-f',
      'mpegts',
    ],
  }
}

/** The original cut encoder settings, shared by mapped cuts. */
function encoder(input: { bitrate: number; level: string }, fps: number) {
  return [
    ...VOD_VIDEO_CLOCK_ARGS,
    '-c:v',
    'libx264',
    '-x264-params',
    `fps=${fps}`,
    '-preset',
    'veryfast',
    '-profile:v',
    'high',
    '-level:v',
    input.level,
    '-bf',
    '0',
    '-threads',
    '2',
    '-b:v',
    String(input.bitrate),
    '-maxrate',
    String(Math.ceil(input.bitrate * 1.15)),
    '-bufsize',
    String(input.bitrate * 2),
    '-g',
    String(Math.max(1, Math.round(fps * 2))),
    '-keyint_min',
    String(Math.max(1, Math.round(fps * 2))),
    '-sc_threshold',
    '0',
    '-flags',
    '+cgop',
  ]
}
/** The original cut muxer settings: one episode clock, MPEG-TS 1.4 s offset. */
function muxer(startTicks: number) {
  return [
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-avoid_negative_ts',
    'disabled',
    '-output_ts_offset',
    String((startTicks + 126000) / 90000),
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-mpegts_copyts',
    '1',
    '-f',
    'mpegts',
  ]
}

/** Check before publishing; successful encoding alone proves no frame count. */
export function checkEpisodePartFrames(output: string, plan: EpisodePartsClock, index: number) {
  const refuse = (): never => {
    throw new HttpError(
      503,
      'This episode cut could not be verified. Reopen playback and try again.',
    )
  }
  const expected = plan.chunk(index).frameTicks
  let frames: { best_effort_timestamp?: number }[] | undefined
  try {
    frames = JSON.parse(output)?.frames
  } catch {
    return refuse()
  }
  if (!expected.length || !Array.isArray(frames) || frames.length !== expected.length) refuse()
  for (let i = 0; i < expected.length; i++) {
    if (!frames![i] || typeof frames![i] !== 'object') refuse()
    const actual = frames![i].best_effort_timestamp
    if (!Number.isSafeInteger(actual)) refuse()
    const d = actual! - expected[i] - 126000,
      wrap = 2 ** 33
    if (Math.abs(d - Math.round(d / wrap) * wrap) > 2) refuse()
  }
}
