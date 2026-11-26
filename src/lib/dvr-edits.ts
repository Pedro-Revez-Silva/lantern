// Shared contract for reviewed recording trims ("trimmed copies").
//
// A trim never edits the original recording. The server re-encodes the chosen
// decoded-frame range into a NEW ordinary recording in the same private
// archive, linked to its source by provenance. Framework-free so the web and
// Samsung clients can both import it.

/** Server-enforced limits; clients use them for input hints only. */
export const dvrEditLimits = {
  /** Longest trimmed copy, in seconds. */
  maxSeconds: 4 * 3600,
  /** Shortest trimmed copy, in seconds. */
  minSeconds: 1,
  /** Queued or running trims per requesting profile. */
  activePerProfile: 3,
  /** Queued or running trims on the server. */
  activeTotal: 20,
  /** Automatic attempts for a job interrupted by a restart or encoder crash. */
  attempts: 3,
} as const

export type DvrEditState = 'queued' | 'running' | 'retry' | 'complete' | 'failed' | 'cancelled'
export type DvrEditPhase =
  'waiting' | 'checking' | 'reconstructing' | 'encoding' | 'verifying' | 'publishing' | 'done'

export type DvrEditTrack = {
  kind: 'video' | 'audio' | 'subtitle'
  /** Source NAME attribute, or a generated description when the source has none. */
  name: string
  /** Exact source LANGUAGE attribute (never normalised, e.g. "pt" stays "pt"). */
  language: string | null
  /** Exact source CHARACTERISTICS (accessibility roles), if any. */
  characteristics: string | null
  /** What the copy does with this source track. */
  action: 'encode' | 'retime' | 'omit-duplicate' | 'omit-rung'
  detail: string
}

export type DvrEditBoundary = {
  /** Seconds on the source recording timeline (see docs/dvr-edits.md). */
  time: number
  /** Zero-based decoded-frame index within its continuous capture section. */
  frame: number
  /** Continuous capture section (between HLS discontinuities), zero based. */
  section: number
}

export type DvrEditPreview = {
  recordingId: string
  /** Digest of the source media/state the preview was computed from. */
  sourceRevision: string
  copyTitle: string
  requested: { start: number; end: number }
  /** First kept frame (inclusive). */
  start: DvrEditBoundary
  /** First frame after the copy (exclusive), or the end of the recording. */
  end: DvrEditBoundary & { endOfRecording: boolean }
  duration: number
  /** Nominal frame interval, for one-frame nudges in the clients. */
  frameDuration: number
  /** Estimated from the frame rate; the worker verifies the exact count. */
  approximateFrames: number
  video: { width: number; height: number; frameRate: number; codec: 'H.264'; range: 'SDR' }
  tracks: DvrEditTrack[]
  notes: string[]
  estimatedBytes: number
  /** Remaining archive allowance at preview time, or null when unknown. */
  availableBytes: number | null
  /** Echo this exact value to confirm; it binds source, state, permissions and range. */
  confirmation: string
  /** An existing trimmed copy of exactly this source revision and range. */
  existingCopyId: string | null
}

export type DvrEditJob = {
  id: string
  sourceId: string
  sourceTitle: string
  copyId: string | null
  copyTitle: string
  state: DvrEditState
  phase: DvrEditPhase
  /** 0–1 while encoding; 1 once saved. */
  progress: number
  message: string
  start: number
  end: number
  duration: number
  /** Exact decoded frame count, known after verification. */
  frames: number | null
  attempts: number
  requestedBy: string
  own: boolean
  createdAt: number
  updatedAt: number
  canCancel: boolean
  canRetry: boolean
}

export type DvrEditStatus = {
  recordingId: string
  /** Set when this recording is itself a trimmed copy. */
  derivedFrom: {
    sourceId: string
    /** Null when the source is no longer visible to this profile. */
    sourceTitle: string | null
    start: number
    end: number
    sourceAvailable: boolean
  } | null
  /** Whether this profile may review a trim of this recording now. */
  canTrim: boolean
  /** Why a trim cannot be reviewed now (empty when canTrim). */
  reason: string
  jobs: DvrEditJob[]
}

export type DvrEditPreviewInput = { recordingId: string; start: number; end: number }
export type DvrEditCreateInput = DvrEditPreviewInput & { confirmation: string }

export const activeDvrEditStates: DvrEditState[] = ['queued', 'running', 'retry']

export const dvrEditStateLabel: Record<DvrEditState, string> = {
  queued: 'Waiting to start',
  running: 'Working',
  retry: 'Waiting to retry',
  complete: 'Saved as a new recording',
  failed: 'Not saved',
  cancelled: 'Cancelled',
}
export const dvrEditPhaseLabel: Record<DvrEditPhase, string> = {
  waiting: 'Waiting',
  checking: 'Checking the original',
  reconstructing: 'Reading the archive',
  encoding: 'Re-encoding',
  verifying: 'Verifying frames',
  publishing: 'Saving the copy',
  done: 'Done',
}

/** One-line job summary for lists and TV buttons. */
export function dvrEditJobSummary(job: DvrEditJob) {
  const range = `${formatEditTime(job.start)}–${formatEditTime(job.end)}`
  if (job.state === 'running')
    return `${range} · ${dvrEditPhaseLabel[job.phase]}${job.phase === 'encoding' ? ` ${Math.round(job.progress * 100)}%` : ''}`
  return `${range} · ${dvrEditStateLabel[job.state]}`
}

/** h:mm:ss.mmm (hours omitted when zero). */
export function formatEditTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.000'
  const ms = Math.round(seconds * 1000),
    h = Math.floor(ms / 3600000),
    m = Math.floor((ms % 3600000) / 60000),
    s = Math.floor((ms % 60000) / 1000),
    rest = ms % 1000
  const tail = `${String(s).padStart(2, '0')}.${String(rest).padStart(3, '0')}`
  return h ? `${h}:${String(m).padStart(2, '0')}:${tail}` : `${m}:${tail}`
}

/**
 * Parses "h:mm:ss.mmm", "m:ss.mmm" or plain seconds. Returns null for anything
 * else, including negative values, more than millisecond precision and
 * minute/second fields of 60 or more.
 */
export function parseEditTime(text: string): number | null {
  const value = text.trim()
  const m = /^(?:(?:(\d{1,2}):)?(\d{1,2}):)?(\d{1,5})(?:\.(\d{1,3}))?$/.exec(value)
  if (!m) return null
  const [, h, min, s, frac] = m
  if ((h !== undefined || min !== undefined) && Number(s) >= 60) return null
  if (h !== undefined && Number(min) >= 60) return null
  const total =
    Number(h ?? 0) * 3600 +
    Number(min ?? 0) * 60 +
    Number(s) +
    (frac ? Number(frac.padEnd(3, '0')) / 1000 : 0)
  return Number.isFinite(total) ? Math.round(total * 1000) / 1000 : null
}

/** Client-side validation that mirrors the server's range rules. */
export function editRangeProblem(start: number | null, end: number | null, duration: number) {
  if (start == null || end == null) return 'Enter a start and end such as 1:02.500.'
  if (start >= end) return 'The end must be after the start.'
  // Reviewed frame times can differ by floating-point noise; match the server tolerance.
  if (end - start < dvrEditLimits.minSeconds - 1e-6) return 'Keep at least one second.'
  if (end - start > dvrEditLimits.maxSeconds + 1e-6) return 'Keep at most four hours in one copy.'
  if (start >= duration) return 'The start is after the end of this recording.'
  return ''
}
