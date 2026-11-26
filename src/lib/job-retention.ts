/**
 * Shared contract for opt-in background-job EVENT retention. Only the event
 * log of finished jobs is trimmed; jobs, their current state, controls and all
 * other history are always kept. See docs/job-retention.md.
 */
export const JOB_EVENT_RETENTION_LIMITS = {
  retentionDays: { min: 7, max: 3650, default: 90 },
  keepPerJob: { min: 10, max: 100, default: 10 },
  /** Maximum events removed by one background pass. */
  batch: 500,
  /** How long a review stays confirmable. */
  previewMinutes: 10,
  /** Normal pause between passes, and the shorter pause while older events remain. */
  passMinutes: 60,
  backlogMinutes: 1,
} as const

/** Only these job states are ever trimmed. Every other state keeps every event. */
export const JOB_EVENT_RETENTION_TERMINAL_STATES = ['completed', 'failed', 'cancelled'] as const

export type JobEventRetentionState = 'off' | 'on' | 'paused'
export type JobEventRetentionPassOutcome = 'complete' | 'more' | 'paused'

export type JobEventRetentionStatus = {
  policy: {
    state: JobEventRetentionState
    retentionDays: number
    keepPerJob: number
    /** Changes whenever the policy is confirmed, turned off, paused or restored. */
    revision: number
    confirmedAt: number | null
    confirmedBy: string | null
    confirmedByYou: boolean
    /** Operator-facing explanation for paused/restored states. */
    message: string
  }
  lastPass: {
    at: number
    deleted: number
    outcome: JobEventRetentionPassOutcome
    cutoff: number | null
  } | null
  totalDeleted: number
  counts: { events: number; jobs: number }
  limits: typeof JOB_EVENT_RETENTION_LIMITS
}

export type JobEventRetentionPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  baseRevision: number
  /** True when this confirms a change to an already-active policy. */
  change: boolean
  proposal: { retentionDays: number; keepPerJob: number }
  /** UTC instant: only events strictly older than this can be removed. */
  cutoff: number
  counts: {
    events: number
    eligibleEvents: number
    eligibleJobs: number
    /** Events of queued, running, waiting, retry, review or leased jobs. */
    protectedActive: number
    /** Finished-job events newer than the cutoff. */
    protectedRecent: number
    /** Older finished-job events kept because they are among each job's latest. */
    protectedLatest: number
  }
  batch: number
  estimatedPasses: number
  passMinutes: number
  backlogMinutes: number
}

export type JobEventRetentionConfirmation = {
  status: JobEventRetentionStatus
  /** True when this confirmation had already been applied (a repeated request). */
  replayed: boolean
}
