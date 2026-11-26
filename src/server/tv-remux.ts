import { digest, fail, HttpError, type Row, type Store, type StoreOptions } from './store.ts'
import type { TvTuners } from '../lib/types.ts'

// Operator-selected live video mode for raw MPEG-TS channels.
//
// - `adaptive` (default): the existing software H.264/AAC transcode ladder.
// - `copy`: a source-quality remux. Video and AAC audio are copied bit for bit
//   into one HLS rung; nothing is decoded, scaled, deinterlaced or re-encoded.
//
// The parent StoreOptions does not declare this field yet, so it is read
// through a typed structural extension. See docs/tv-remux.md for the exact
// integration contract.

export type LiveVideoMode = 'adaptive' | 'copy'
export const liveVideoModes: readonly LiveVideoMode[] = ['adaptive', 'copy']
/** Structural extension of StoreOptions until the parent declares the field. */
export type LiveRemuxOptions = {
  /** `LANTERN_IPTV_VIDEO_MODE`. Unset/empty means adaptive. Anything else must be exact. */
  iptvVideoMode?: string
}
const raw = (store: Store) => (store.options as StoreOptions & LiveRemuxOptions).iptvVideoMode
function parsed(store: Store): LiveVideoMode | null {
  const value = raw(store)
  if (value == null || value.trim() === '') return 'adaptive'
  const mode = value.trim()
  return (liveVideoModes as readonly string[]).includes(mode) ? (mode as LiveVideoMode) : null
}
export const invalidModeMessage =
  'LANTERN_IPTV_VIDEO_MODE has an unsupported value. Set it to adaptive or copy, then restart Lantern.'
/** The configured mode. An invalid configuration fails visibly; it never reverts to adaptive. */
export function liveVideoMode(store: Store): LiveVideoMode {
  return parsed(store) ?? fail(503, invalidModeMessage)
}
/**
 * Mode component of live/DVR source fingerprints. Adaptive (and unset) keeps
 * the historical fingerprint unchanged so existing DVR rule bindings remain
 * valid; copy and every distinct invalid value produce a different binding.
 */
export function liveModeFingerprint(store: Store) {
  const mode = parsed(store)
  if (mode === 'adaptive') return ''
  return mode === 'copy' ? ':video-mode=copy' : `:video-mode=invalid-${digest(String(raw(store)))}`
}

/** Additional tuner status fields. See docs/tv-remux.md for the parent DTO change. */
export type LiveModeStatus = {
  /** The configured mode, or `invalid` when the operator value is unsupported. */
  videoMode: LiveVideoMode | 'invalid'
  videoModeError: string | null
}
export type RemuxTunerChannel = TvTuners['channels'][number] & {
  /** Mode the running native pipeline was built with; null for provider/starting channels. */
  videoMode: LiveVideoMode | null
}
export type RemuxTuners = Omit<TvTuners, 'channels'> &
  LiveModeStatus & { channels: RemuxTunerChannel[] }
export function liveModeStatus(store: Store): LiveModeStatus {
  const mode = parsed(store)
  return { videoMode: mode ?? 'invalid', videoModeError: mode ? null : invalidModeMessage }
}

// ---------------------------------------------------------------------------
// Copy-mode source validation. The supported set is deliberately strict.

export const copyLimits = {
  maxWidth: 4096,
  maxHeight: 2304,
  maxLevel: 51,
  maxAudioTracks: 8,
  maxFps: 60,
  /** Longest acceptable segment, bounded by the source keyframe interval. */
  maxSegmentSeconds: 10,
}
const videoProfiles = new Map([
  ['Constrained Baseline', 66],
  ['Main', 77],
  ['High', 100],
  ['Progressive High', 100],
  ['Constrained High', 100],
])
const sdrTransfer = new Set(['unknown', 'bt709', 'smpte170m', 'bt470bg', 'bt470m'])
const sdrPrimaries = new Set(['unknown', 'bt709', 'smpte170m', 'bt470bg', 'bt470m'])
const sdrMatrix = new Set(['unknown', 'bt709', 'smpte170m', 'bt470bg', 'fcc'])
const aacRates = new Set([16000, 22050, 24000, 32000, 44100, 48000])

export type CopyAudio = {
  index: number
  language: string
  channels: number
  role: 'main' | 'description' | 'hearing' | 'commentary' | 'clean-effects'
  codec: 'mp4a.40.2'
}
export type CopyPlan = {
  width: number
  height: number
  fps: number
  frameRate: string
  videoCodec: string
  audios: CopyAudio[]
}
function rate(value: unknown) {
  const m = /^(\d+)\/(\d+)$/.exec(String(value ?? ''))
  return m && Number(m[2]) > 0 ? Number(m[1]) / Number(m[2]) : NaN
}
const reject = (reason: string): never =>
  fail(
    502,
    `This channel cannot be played in source-quality copy mode: ${reason} Ask the server operator to use adaptive mode for this source.`,
  )

/** Decode ffprobe's `-show_data` hex dump of codec extradata. */
export function extradataBytes(dump: unknown): Buffer | null {
  if (typeof dump !== 'string' || dump.length > 65536) return null
  let hex = ''
  for (const line of dump.split('\n')) {
    const m = /^[0-9a-f]{8}: (.*)$/i.exec(line)
    if (!m) continue
    const area = m[1].split('  ')[0]
    if (!/^[0-9a-f ]*$/i.test(area)) return null
    hex += area.replaceAll(' ', '')
  }
  return hex.length && hex.length % 2 === 0 ? Buffer.from(hex, 'hex') : null
}
/** RFC 6381 `avc1.PPCCLL` from the first Annex B or avcC sequence parameter set. */
export function avcCodec(extradata: Buffer | null): string | null {
  if (!extradata || extradata.length < 4) return null
  const hex = (b: number[]) => b.map((x) => x.toString(16).padStart(2, '0')).join('')
  if (extradata[0] === 1 && extradata.length >= 4)
    return `avc1.${hex([...extradata.subarray(1, 4)])}`
  for (let i = 0; i + 6 < extradata.length; i++)
    if (
      extradata[i] === 0 &&
      extradata[i + 1] === 0 &&
      extradata[i + 2] === 1 &&
      (extradata[i + 3] & 0x1f) === 7
    )
      return `avc1.${hex([extradata[i + 4], extradata[i + 5], extradata[i + 6]])}`
  return null
}

/**
 * Validate one selected programme for copy mode. Every accepted audio track is
 * kept; one unsupported track rejects the source instead of being discarded.
 */
export function copyPlan(streams: Row[], normaliseLanguage: (value: unknown) => string): CopyPlan {
  const videos = streams.filter((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (videos.length !== 1)
    reject(
      videos.length ? 'it carries more than one video stream.' : 'it has no usable video stream.',
    )
  const video = videos[0]
  if (video.codec_name !== 'h264')
    reject(
      `its video codec is ${String(video.codec_name || 'unknown').slice(0, 20)}, and only H.264 is copied.`,
    )
  const profileIdc = videoProfiles.get(String(video.profile))
  if (!profileIdc)
    reject(
      `its H.264 profile (${String(video.profile || 'unknown').slice(0, 40)}) is outside Constrained Baseline, Main and 8-bit High.`,
    )
  if (
    video.pix_fmt !== 'yuv420p' ||
    (video.bits_per_raw_sample && video.bits_per_raw_sample !== '8')
  )
    reject('only 8-bit 4:2:0 limited-range video is copied.')
  if (video.field_order !== 'progressive')
    reject(
      video.field_order && video.field_order !== 'unknown'
        ? 'its video is interlaced.'
        : 'its scan type (progressive or interlaced) could not be confirmed.',
    )
  for (const [value, allowed] of [
    [video.color_transfer, sdrTransfer],
    [video.color_primaries, sdrPrimaries],
    [video.color_space, sdrMatrix],
  ] as const)
    if (value != null && !allowed.has(String(value)))
      reject('it signals HDR or wide-gamut colour, which copy mode does not pass through.')
  const width = Number(video.width),
    height = Number(video.height)
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 32 ||
    height < 32 ||
    width > copyLimits.maxWidth ||
    height > copyLimits.maxHeight
  )
    reject(`its dimensions are outside 32×32 to ${copyLimits.maxWidth}×${copyLimits.maxHeight}.`)
  const level = Number(video.level)
  if (!Number.isInteger(level) || level <= 0 || level > copyLimits.maxLevel)
    reject('its H.264 level is unknown or above 5.1.')
  const sar = String(video.sample_aspect_ratio ?? '1:1')
  if (!['1:1', '0:1', 'N/A'].includes(sar)) reject('it uses non-square (anamorphic) pixels.')
  const average = rate(video.avg_frame_rate),
    nominal = rate(video.r_frame_rate)
  if (
    !Number.isFinite(average) ||
    !Number.isFinite(nominal) ||
    average < 1 ||
    average > copyLimits.maxFps ||
    Math.abs(average - nominal) / nominal > 0.01
  )
    reject('its frame rate is unknown, variable or above 60 fps.')
  const codec = avcCodec(extradataBytes(video.extradata))
  if (!codec || Number.parseInt(codec.slice(5, 7), 16) !== profileIdc)
    reject('its H.264 parameter sets could not be read.')
  const audios = streams.filter((s) => s.codec_type === 'audio')
  if (audios.length > copyLimits.maxAudioTracks)
    reject(`it has more than ${copyLimits.maxAudioTracks} audio tracks.`)
  const accepted = audios.map((a, i): CopyAudio => {
    const sampleRate = Number(a.sample_rate),
      channels = Number(a.channels)
    if (a.codec_name !== 'aac' || a.profile !== 'LC')
      reject(
        `audio track ${i + 1} is ${String(a.codec_name || 'unknown').slice(0, 20)}${a.profile ? ` ${String(a.profile).slice(0, 20)}` : ''}; only AAC-LC audio is copied.`,
      )
    if (!aacRates.has(sampleRate) || !Number.isInteger(channels) || channels < 1 || channels > 8)
      reject(`audio track ${i + 1} has an unsupported sample rate or channel layout.`)
    const d = a.disposition ?? {}
    const roles = [
      d.visual_impaired ? 'description' : null,
      d.hearing_impaired ? 'hearing' : null,
      d.comment ? 'commentary' : null,
      d.clean_effects ? 'clean-effects' : null,
    ].filter(Boolean) as CopyAudio['role'][]
    if (roles.length > 1) reject(`audio track ${i + 1} declares conflicting roles.`)
    return {
      index: Number(a.index),
      language: normaliseLanguage(a.tags?.language),
      channels,
      role: roles[0] ?? 'main',
      codec: 'mp4a.40.2',
    }
  })
  return {
    width,
    height,
    fps: average,
    frameRate: average.toFixed(3),
    videoCodec: codec!,
    audios: accepted,
  }
}

/** Upper bound for the cache reservation; copy cannot know the source bitrate in advance. */
export function copyAssumedBitrate(height: number) {
  return height > 1080
    ? 60_000_000
    : height > 720
      ? 25_000_000
      : height > 576
        ? 12_000_000
        : 8_000_000
}

const bandwidthSteps = [
  250_000, 500_000, 750_000, 1_000_000, 1_500_000, 2_000_000, 3_000_000, 4_000_000, 5_000_000,
  6_000_000, 8_000_000, 10_000_000, 12_000_000, 15_000_000, 20_000_000, 25_000_000, 30_000_000,
  40_000_000, 50_000_000, 60_000_000, 80_000_000, 100_000_000,
]
/** Round a measured peak up, so a small fluctuation does not change the declared ladder. */
export function declaredBandwidth(peak: number) {
  return bandwidthSteps.find((s) => s >= peak) ?? Math.ceil(peak / 10_000_000) * 10_000_000
}

const roleNames: Record<Exclude<CopyAudio['role'], 'main'>, string> = {
  description: 'audio description',
  hearing: 'hearing impaired',
  commentary: 'commentary',
  'clean-effects': 'clean effects',
}
const languageNames =
  typeof Intl.DisplayNames === 'function'
    ? new Intl.DisplayNames(['en'], { type: 'language' })
    : null
function languageName(tag: string) {
  if (tag === 'und') return 'Unknown language'
  try {
    return languageNames?.of(tag) || tag
  } catch {
    return tag
  }
}
const quoted = (value: string) => value.replace(/["\r\n]/g, '')

/**
 * The single source-quality rung. Video is `stream0.m3u8`; audio track `i`
 * (source order) is `stream{i+1}.m3u8`, matching the FFmpeg var_stream_map.
 */
export function copyMaster(plan: CopyPlan, videoPeak: number, audioPeaks: number[]) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3']
  const used = new Set<string>(),
    main = plan.audios.findIndex((a) => a.role === 'main'),
    preferred = main < 0 ? 0 : main
  plan.audios.forEach((a, i) => {
    // Main tracks keep FFmpeg's generic `audio_N` name so players label them
    // by language; role tracks carry their role in the name.
    let name =
      a.role === 'main' ? `audio_${i + 1}` : `${languageName(a.language)} · ${roleNames[a.role]}`
    if (used.has(name)) name = `${name} · track ${i + 1}`
    used.add(name)
    const attrs = [
      'TYPE=AUDIO',
      'GROUP-ID="group_audio"',
      `NAME="${quoted(name)}"`,
      `DEFAULT=${i === preferred ? 'YES' : 'NO'}`,
      `AUTOSELECT=${a.role === 'main' ? 'YES' : 'NO'}`,
      `LANGUAGE="${a.language}"`,
      `CHANNELS="${a.channels}"`,
    ]
    if (a.role === 'description')
      attrs.push('CHARACTERISTICS="public.accessibility.describes-video"')
    if (a.role === 'hearing')
      attrs.push('CHARACTERISTICS="public.accessibility.enhances-speech-intelligibility"')
    attrs.push(`URI="stream${i + 1}.m3u8"`)
    lines.push(`#EXT-X-MEDIA:${attrs.join(',')}`)
  })
  const bandwidth = declaredBandwidth(videoPeak + Math.max(0, ...audioPeaks))
  const codecs = [plan.videoCodec, ...new Set(plan.audios.map((a) => a.codec))].join(',')
  lines.push(
    `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${plan.width}x${plan.height},FRAME-RATE=${plan.frameRate},CODECS="${codecs}"${plan.audios.length ? ',AUDIO="group_audio"' : ''}`,
    'stream0.m3u8',
    '',
  )
  return lines.join('\n')
}

/** Parse a variant playlist written by FFmpeg into completed segment durations. */
export function mediaSegments(text: string) {
  const result: { name: string; duration: number }[] = []
  let duration: number | null = null,
    target = 0
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('#EXT-X-TARGETDURATION:')) target = Number(line.slice(22))
    else if (line.startsWith('#EXTINF:')) duration = Number.parseFloat(line.slice(8))
    else if (line && !line.startsWith('#') && duration != null) {
      result.push({ name: line, duration })
      duration = null
    }
  }
  return { segments: result, target }
}
export class ModeChanged extends HttpError {
  constructor() {
    super(409, 'The live video mode changed. Reload the channel.')
  }
}
