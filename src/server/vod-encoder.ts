import { spawn } from 'node:child_process'
import { VOD_VIDEO_CLOCK_ARGS, wholeVodVideoFilters } from './vod-clock.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { fail, HttpError, type Store } from './store.ts'
import { avcCodec, extradataBytes } from './tv-remux.ts'
import {
  SOFTWARE_ONLY,
  type SoftwareOnlyReason,
  type VaapiFailure,
  type VaapiStatus,
  type VodEncoderStatus,
} from '../lib/vod-encoder.ts'

/**
 * Operator-selected encoder for whole-file SDR Auto playback (docs/hardware-encoding.md).
 *
 * - `software` (default, also unset/empty): the existing libx264 path, unchanged.
 * - `vaapi`: H.264 through FFmpeg's h264_vaapi on one DRM render node. It is
 *   used only after a real test encode with the production encoder settings
 *   succeeded in this process. A failed device, driver or segment encode is
 *   reported as such; Lantern never substitutes the other backend.
 *
 * HDR tone mapping, burned-in captions and reviewed episode ranges always keep
 * their software filter chain and clock, whatever the setting.
 */
export const VAAPI_CONTRACT = 'vaapi-h264-v1'
const DEFAULT_DEVICE = '/dev/dri/renderD128'
/** Render nodes only: a primary (card) node grants display control the encoder never needs. */
const RENDER_NODE = /^\/dev\/dri\/renderD\d{1,4}$/
/** A failed check is repeated on demand at most this often; administrators can force one. */
const RECHECK_MS = 60000
const PROBE_TIMEOUT_MS = 20000

export const ENCODER_SETTING_MESSAGE =
  'LANTERN_VOD_ENCODER has an unsupported value. Set it to software or vaapi, then restart Lantern.'
export const DEVICE_SETTING_MESSAGE =
  'LANTERN_VAAPI_DEVICE must name a DRM render node such as /dev/dri/renderD128. Correct it, then restart Lantern.'
/** Viewer-facing refusals: no setting values, device paths or driver output. */
const INVALID_SETTING =
  'Auto playback is unavailable because the server video encoder setting is invalid. Ask the administrator to check Server status.'
export const VAAPI_UNAVAILABLE =
  'Hardware video encoding is configured but unavailable on this server, and Lantern does not switch to software automatically. Choose Original, or ask the administrator to check Server status.'
export const VAAPI_RENDER_FAILED =
  'Hardware video encoding failed for this part of the video. Lantern did not switch to software. Choose Original, or ask the administrator to check Server status.'
export const ENCODER_CHANGED = 'The video encoder setting changed. Reopen playback.'

export type VodEncoderConfig =
  | { backend: 'software' }
  | { backend: 'vaapi'; device: string }
  | { backend: 'invalid'; error: string }

export function vodEncoderConfig(store: Store): VodEncoderConfig {
  const value = store.options.vodEncoder?.trim()
  if (!value || value === 'software') return { backend: 'software' }
  if (value !== 'vaapi') return { backend: 'invalid', error: ENCODER_SETTING_MESSAGE }
  const device = store.options.vaapiDevice?.trim() || DEFAULT_DEVICE
  if (!RENDER_NODE.test(device)) return { backend: 'invalid', error: DEVICE_SETTING_MESSAGE }
  return { backend: 'vaapi', device }
}

export type EncoderChoice =
  { backend: 'software'; reason: SoftwareOnlyReason | null } | { backend: 'vaapi'; device: string }

/**
 * Backend for one Auto session from the current setting and the media's
 * filter needs. An invalid setting refuses Auto entirely instead of guessing.
 */
export function encoderFor(
  store: Store,
  media: { hdr: boolean; burnIn: boolean; segment: boolean; parts?: boolean },
): EncoderChoice {
  const config = vodEncoderConfig(store)
  if (config.backend === 'invalid') fail(503, INVALID_SETTING)
  if (config.backend === 'software') return { backend: 'software', reason: null }
  const reason: SoftwareOnlyReason | null = media.parts
    ? 'parts'
    : media.segment
      ? 'range'
      : media.burnIn
        ? 'burn-in'
        : media.hdr
          ? 'hdr'
          : null
  if (reason) return { backend: 'software', reason }
  return { backend: 'vaapi', device: (config as { device: string }).device }
}
/** Same derived-output backend (the software-only reason does not change frames). */
export function sameEncoder(a: EncoderChoice | null, b: EncoderChoice | null) {
  if (!a || !b) return a === b
  if (a.backend !== b.backend) return false
  return a.backend === 'software' || a.device === (b as { device: string }).device
}

/** FFmpeg global options binding one named VAAPI device for hwupload. */
export const vaapiDeviceArgs = (device: string) => [
  '-init_hw_device',
  `vaapi=lantern:${device}`,
  '-filter_hw_device',
  'lantern',
]
/** Appended to the software scale chain: upload 8-bit 4:2:0 frames to the GPU surface. */
export const VAAPI_UPLOAD = ['format=nv12', 'hwupload']
/**
 * Production encoder settings, shared by the availability test encode so a
 * successful check proves these exact options. High profile, explicit level,
 * capped VBR, closed fixed GOPs and no B-frames (unsupported by some drivers).
 */
export function vaapiVideoArgs(options: { level: number; bitrate: number; gop: number }) {
  return [
    '-c:v',
    'h264_vaapi',
    '-profile:v',
    'high',
    '-level:v',
    String(options.level),
    '-rc_mode',
    'VBR',
    '-b:v',
    String(options.bitrate),
    '-maxrate',
    String(Math.ceil(options.bitrate * 1.15)),
    '-bufsize',
    String(options.bitrate * 2),
    '-bf',
    '0',
    '-g',
    String(options.gop),
    '-flags',
    '+cgop',
  ]
}

type State = VaapiStatus & { inflight: Promise<VaapiStatus> | null; codecPrefix: string | null }
const states = new WeakMap<Store, State>()
function state(store: Store, device: string) {
  let s = states.get(store)
  if (!s || s.device !== device) {
    s = {
      device,
      state: 'unchecked',
      checkedAt: null,
      failure: null,
      renders: 0,
      failures: 0,
      lastFailureAt: null,
      inflight: null,
      codecPrefix: null,
    }
    states.set(store, s)
  }
  return s
}
const snapshot = ({
  inflight: _inflight,
  codecPrefix: _codecPrefix,
  ...status
}: State): VaapiStatus => ({ ...status })

export type SlotRunner = <T>(store: Store, work: (signal: AbortSignal) => Promise<T>) => Promise<T>

/**
 * The device's availability, running a real test encode inside a shared
 * processing slot when it has not been established. Concurrent callers share
 * one check. A success holds for this process; a failure is retried on demand
 * after RECHECK_MS, or immediately with `force`.
 */
export function ensureVaapi(
  store: Store,
  device: string,
  run: SlotRunner,
  force = false,
): Promise<VaapiStatus> {
  const s = state(store, device)
  if (s.inflight) return s.inflight
  if (!force && s.state === 'available') return Promise.resolve(snapshot(s))
  if (
    !force &&
    s.state === 'unavailable' &&
    s.checkedAt != null &&
    Date.now() - s.checkedAt < RECHECK_MS
  )
    return Promise.resolve(snapshot(s))
  const previous = snapshot(s)
  s.state = 'checking'
  const check = run(store, (signal) => testEncode(device, signal)).then(
    (result) => {
      if (states.get(store) !== s) return snapshot(s)
      const failure = typeof result === 'string' ? result : null
      s.state = failure ? 'unavailable' : 'available'
      s.failure = failure
      s.codecPrefix = typeof result === 'string' ? null : result.codecPrefix
      s.checkedAt = Date.now()
      return snapshot(s)
    },
    (error) => {
      // No slot (busy queue or shutdown): nothing was learned about the device.
      if (states.get(store) === s) {
        s.state = previous.state
        s.failure = previous.failure
      }
      throw error
    },
  )
  s.inflight = check
  const clear = () => {
    if (s.inflight === check) s.inflight = null
  }
  check.then(clear, clear)
  return check
}

/** Refuses hardware work unless the last finished check of this device succeeded. */
export function requireVaapi(store: Store, device: string) {
  const s = states.get(store)
  if (!s || s.device !== device || s.state !== 'available') fail(503, VAAPI_UNAVAILABLE)
}
/** Profile/constraint bytes read from the actual successful availability encode. */
export function vaapiCodecPrefix(store: Store, device: string) {
  requireVaapi(store, device)
  return states.get(store)!.codecPrefix ?? fail(503, VAAPI_UNAVAILABLE)
}
export function recordVaapiRender(store: Store, device: string, ok: boolean) {
  const s = states.get(store)
  if (!s || s.device !== device) return
  if (ok) s.renders++
  else {
    s.failures++
    s.lastFailureAt = Date.now()
  }
}

export function vodEncoderStatus(store: Store): VodEncoderStatus {
  const config = vodEncoderConfig(store)
  return {
    configured: config.backend,
    error: config.backend === 'invalid' ? config.error : null,
    vaapi: config.backend === 'vaapi' ? snapshot(state(store, config.device)) : null,
    softwareOnly: SOFTWARE_ONLY,
  }
}

/** One short real hardware encode, decoded back and its actual SPS inspected. */
async function testEncode(
  device: string,
  signal: AbortSignal,
): Promise<VaapiFailure | { codecPrefix: string }> {
  try {
    const info = statSync(device)
    if (!info.isCharacterDevice()) return 'device-invalid'
  } catch {
    return 'device-missing'
  }
  try {
    accessSync(device, constants.R_OK | constants.W_OK)
  } catch {
    return 'device-permission'
  }
  const encoded = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      ...vaapiDeviceArgs(device),
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=24:duration=1',
      '-vf',
      [
        ...wholeVodVideoFilters({ phase: 0, end: 90000, slack: 0 }, 24, 0, 1),
        `scale=320:240`,
        'setsar=1',
        ...VAAPI_UPLOAD,
      ].join(','),
      ...VOD_VIDEO_CLOCK_ARGS,
      ...vaapiVideoArgs({ level: 31, bitrate: 350000, gop: 48 }),
      '-an',
      '-f',
      'mpegts',
      'pipe:1',
    ],
    signal,
  )
  if (typeof encoded === 'string') return encoded
  if (encoded.code !== 0)
    return /Unknown encoder|Encoder not found|encoder.*not found/i.test(encoded.stderr)
      ? 'encoder-missing'
      : 'driver-failed'
  if (encoded.stdout.length < 188 || encoded.stdout[0] !== 0x47) return 'output-invalid'
  const decoded = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-f',
      'mpegts',
      '-i',
      'pipe:0',
      '-select_streams',
      'v:0',
      '-count_frames',
      '-show_entries',
      'stream=codec_name,width,height,nb_read_frames,extradata',
      '-show_data',
      '-of',
      'json',
    ],
    signal,
    encoded.stdout,
  )
  if (typeof decoded === 'string') return decoded === 'ffmpeg-missing' ? 'output-invalid' : decoded
  try {
    const stream = JSON.parse(decoded.stdout.toString()).streams?.[0]
    if (
      decoded.code !== 0 ||
      stream?.codec_name !== 'h264' ||
      Number(stream.width) !== 320 ||
      Number(stream.height) !== 240 ||
      !(Number(stream.nb_read_frames) >= 24)
    )
      return 'output-invalid'
    const codec = avcCodec(extradataBytes(stream.extradata))
    if (!codec || !/^avc1\.64[0-9a-f]{2}1f$/.test(codec)) return 'output-invalid'
    return { codecPrefix: codec.slice(5, 9) }
  } catch {
    return 'output-invalid'
  }
}

/** Bounded child process: capped output, timeout and cancellation. */
function run(
  program: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal: AbortSignal,
  input?: Buffer,
): Promise<{ code: number | null; stdout: Buffer; stderr: string } | VaapiFailure> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve('cancelled')
    const child = spawn(program, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    let size = 0,
      stderr = '',
      outcome: VaapiFailure | null = null
    const stop = (reason: VaapiFailure) => {
      outcome ??= reason
      child.kill('SIGKILL')
    }
    const abort = () => stop('cancelled')
    const timer = setTimeout(() => stop('timeout'), PROBE_TIMEOUT_MS)
    signal.addEventListener('abort', abort, { once: true })
    if (input) {
      child.stdin!.on('error', () => {})
      child.stdin!.end(input)
    }
    child.stdout!.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 4 * 1048576) stop('output-invalid')
      else chunks.push(chunk)
    })
    // Kept for classification only; never returned or logged.
    child.stderr!.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString()
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') outcome ??= 'ffmpeg-missing'
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      resolve(outcome ?? { code, stdout: Buffer.concat(chunks), stderr })
    })
  })
}

/** Distinct, retryable refusal when a hardware encode itself failed. */
export function vaapiRenderError(error: unknown) {
  return error instanceof HttpError &&
    error.status === 503 &&
    /could not be converted/.test(error.message)
    ? new HttpError(503, VAAPI_RENDER_FAILED)
    : error
}
