import {
  VOD_CLOCK_RATE,
  VOD_VIDEO_CLOCK_ARGS,
  wholeVodPlan,
  wholeVodTailCut,
  wholeVodTailCutPreservingRate,
  wholeVodVideoFilters,
  wholeVodVideoFiltersPreservingRate,
  type WholeVodClock,
} from './vod-clock.ts'
import { transportVodCut, transportVodCutPreservingRate } from './vod-ts.ts'
import { VOD_AUDIO_RATE, exactVodAudioChunk } from './vod-audio-seam.ts'
import { VAAPI_UPLOAD, vaapiDeviceArgs, vaapiVideoArgs } from './vod-encoder.ts'

export type WholeVodLevel = {
  width: number
  videoHeight: number
  height: number
  bitrate: number
}

export type WholeVodSegmentInput = {
  clock?: WholeVodClock | null
  transport?: boolean
  formatStart?: number
  frameRate: number
  duration: number
  index: number
  video: number
  audio: number | null
  level: WholeVodLevel
  hdr?: boolean
  vaapi?: string | null
  path: string
}

function h264Level(height: number, fps: number) {
  return height <= 720
    ? fps > 30
      ? 40
      : 31
    : height <= 1080
      ? fps > 30
        ? 42
        : 40
      : fps > 30
        ? 52
        : 51
}

export function wholeVodSegmentArgs(s: WholeVodSegmentInput) {
  const clock = s.clock ?? null,
    whole = clock ? wholeVodPlan(clock, s.frameRate) : null,
    start = s.index * 8,
    length = whole ? whole.chunk(s.index).duration : Math.min(8, s.duration - start),
    hardware = s.vaapi ?? null,
    vaapiClock = Boolean(hardware && clock),
    gop = String(Math.max(1, Math.round(s.frameRate * 2))),
    formatStart = s.formatStart ?? 0,
    transport =
      clock && s.transport
        ? (vaapiClock ? transportVodCutPreservingRate : transportVodCut)(
            clock,
            s.frameRate,
            start,
            length,
            formatStart,
          )
        : null,
    tail =
      !transport && clock
        ? (vaapiClock ? wholeVodTailCutPreservingRate : wholeVodTailCut)(
            clock,
            s.frameRate,
            start,
            length,
            formatStart,
          )
        : null,
    held = Boolean(transport?.held || tail?.held),
    heldPicture = held ? clock!.lastFrame : undefined,
    separateAudio = Boolean((transport || tail?.separateAudio) && s.audio !== null),
    absoluteAudioStart = transport?.audioStart ?? (tail?.held ? formatStart + start : null),
    seek = transport?.seek ?? tail?.seek ?? start,
    readDuration = transport?.readDuration ?? tail?.readDuration,
    headFilters =
      transport?.filters ??
      tail?.filters ??
      (clock
        ? vaapiClock
          ? wholeVodVideoFiltersPreservingRate(clock, s.frameRate, start, length)
          : wholeVodVideoFilters(clock, s.frameRate, start, length)
        : []),
    filters = [
      ...(s.hdr
        ? [
            'zscale=t=linear:npl=100',
            'format=gbrpf32le',
            'tonemap=tonemap=hable:desat=0',
            'zscale=p=bt709:t=bt709:m=bt709:r=tv',
          ]
        : []),
      `scale=${s.level.width}:${s.level.videoHeight}`,
      'setsar=1',
      ...(hardware ? VAAPI_UPLOAD : ['format=yuv420p']),
    ],
    source = [
      ...(transport || tail?.held ? ['-copyts'] : []),
      ...(tail && seek === 0 ? [] : ['-ss', String(seek)]),
      ...(clock && !tail?.held ? ['-noaccurate_seek'] : []),
      ...(readDuration !== undefined ? ['-t', String(readDuration)] : []),
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      s.path,
      ...(separateAudio
        ? [
            ...(start > 0 ? ['-ss', String(start)] : []),
            '-protocol_whitelist',
            'file,pipe',
            '-i',
            s.path,
          ]
        : []),
    ],
    audio = [
      ...(s.audio !== null ? ['-map', `${separateAudio ? 1 : 0}:${s.audio}`] : ['-an']),
      '-sn',
      '-dn',
    ],
    video = hardware
      ? vaapiVideoArgs({
          level: h264Level(s.level.height, s.frameRate),
          bitrate: s.level.bitrate,
          gop: Number(gop),
        })
      : [
          '-c:v',
          'libx264',
          ...(clock ? ['-x264-params', `fps=${s.frameRate}`] : []),
          '-preset',
          'veryfast',
          '-profile:v',
          'high',
          '-level:v',
          (h264Level(s.level.height, s.frameRate) / 10).toFixed(1),
          '-threads',
          '2',
          '-b:v',
          String(s.level.bitrate),
          '-maxrate',
          String(Math.ceil(s.level.bitrate * 1.15)),
          '-bufsize',
          String(s.level.bitrate * 2),
          '-g',
          gop,
          '-keyint_min',
          gop,
          '-sc_threshold',
          '0',
          '-flags',
          '+cgop',
        ],
    shift = clock ? Math.round(start * VOD_CLOCK_RATE) - clock.phase : 0,
    sampleOffset = Math.round((shift * VOD_AUDIO_RATE) / VOD_CLOCK_RATE),
    encode = [
      ...(clock ? VOD_VIDEO_CLOCK_ARGS : ['-r', String(s.frameRate)]),
      ...video,
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '48000',
      '-ac',
      '2',
      ...(clock && s.audio !== null
        ? [
            '-af',
            [
              absoluteAudioStart !== null
                ? `atrim=start=${absoluteAudioStart}:end=${absoluteAudioStart + length},asetpts=PTS-${absoluteAudioStart}/TB`
                : `atrim=start=0:end=${length}`,
              ...exactVodAudioChunk(length),
              ...(vaapiClock
                ? [sampleOffset !== 0 ? `asetpts=N+(${sampleOffset})` : 'asetpts=N']
                : []),
            ].join(','),
          ]
        : []),
      '-avoid_negative_ts',
      'disabled',
      '-output_ts_offset',
      String(vaapiClock ? 1.4 + clock!.phase / VOD_CLOCK_RATE : start + 1.4),
      '-muxdelay',
      '0',
      '-muxpreload',
      '0',
      '-mpegts_copyts',
      '1',
      '-f',
      'mpegts',
    ],
    args = [
      ...(hardware ? vaapiDeviceArgs(hardware) : []),
      ...source,
      ...(vaapiClock ? [] : ['-t', String(length)]),
      '-map',
      `0:${s.video}`,
      ...audio,
      '-vf',
      [...headFilters, ...filters].join(','),
      ...encode,
    ]

  return {
    args,
    start,
    length,
    tail,
    transport,
    held,
    heldPicture,
    separateAudio,
    seek,
    readDuration,
    headFilters,
    filters,
    source,
    audio,
    encode,
  }
}
