/**
 * Operator-selected video encoder for whole-file SDR Auto movie/episode
 * playback. Software (libx264) is the default; VAAPI is explicit opt-in and
 * never substitutes for, or silently falls back to, the other backend.
 * Server contract: src/server/vod-encoder.ts. Operator guide: docs/hardware-encoding.md.
 */
export type VodEncoderBackend = 'software' | 'vaapi'

/** Media that always stays on the software path, whatever the setting. */
export const SOFTWARE_ONLY = [
  {
    id: 'hdr',
    label: 'HDR sources',
    reason: 'HDR tone mapping runs in the software filter chain.',
  },
  {
    id: 'burn-in',
    label: 'Burned-in captions',
    reason: 'Bitmap captions are composited in software before encoding.',
  },
  {
    id: 'range',
    label: 'Reviewed episode ranges',
    reason: 'Frame-exact range trimming keeps its verified software clock.',
  },
  {
    id: 'parts',
    label: 'Episodes joined from several files',
    reason: 'Each file’s exact join on the episode clock is verified on the software path.',
  },
] as const
export type SoftwareOnlyReason = (typeof SOFTWARE_ONLY)[number]['id']

/** Fixed, non-diagnostic causes. Raw driver or FFmpeg output is never returned. */
export const VAAPI_FAILURES = {
  'device-missing': 'The configured render device does not exist in this server environment.',
  'device-invalid': 'The configured render device is not a character device.',
  'device-permission':
    'The server account cannot open the render device. Grant it the device group.',
  'ffmpeg-missing': 'FFmpeg is not installed on this server.',
  'encoder-missing': 'This FFmpeg build has no H.264 VAAPI encoder.',
  'driver-failed':
    'The VAAPI driver could not initialise this device or its H.264 encoder settings.',
  'output-invalid': 'The test encode did not produce decodable H.264 video.',
  timeout: 'The test encode did not finish in time.',
  cancelled: 'The test encode was stopped because the server is shutting down.',
} as const
export type VaapiFailure = keyof typeof VAAPI_FAILURES

export type VaapiStatus = {
  /** Configured render node. Shown to the native administrator only. */
  device: string
  state: 'unchecked' | 'checking' | 'available' | 'unavailable'
  /** When the last test encode finished; null before any finished check. */
  checkedAt: number | null
  failure: VaapiFailure | null
  /** Hardware segment encodes completed and failed in this server process. */
  renders: number
  failures: number
  lastFailureAt: number | null
}

export type VodEncoderStatus = {
  /** The operator setting, or `invalid` when it cannot be used. */
  configured: VodEncoderBackend | 'invalid'
  /** Fixed configuration error; Auto playback is refused while present. */
  error: string | null
  /** Present only when VAAPI is configured with a valid render node. */
  vaapi: VaapiStatus | null
  softwareOnly: typeof SOFTWARE_ONLY
}
