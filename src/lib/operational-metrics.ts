/**
 * Browser-safe contract for `GET /api/manage/metrics`: private, process-local,
 * aggregate runtime metrics for a native administrator. See
 * docs/operational-metrics.md for exact semantics.
 *
 * Everything here is an aggregate over the whole server process. No field ever
 * carries a title, channel, profile, account, file, session or device
 * identifier, name, path, URL, message, hash or credential. Memory starts
 * empty when the server starts (or a Store is reopened) and is never persisted
 * or backed up.
 */

/** Background job kinds the shared BackgroundWorker claims. Fixed cardinality. */
export const METRIC_JOB_KINDS = ['acquire', 'library', 'iptv'] as const
export type MetricJobKind = (typeof METRIC_JOB_KINDS)[number]

/**
 * How one observed, claimed attempt ended:
 * - completed: the handler finished the work (state `completed`).
 * - waiting: a normal periodic pass or a wait for an external step (state
 *   `waiting`). Not a failure.
 * - review: the handler or a refusal (400/403/404/409) asked for an
 *   administrator (state `review`).
 * - cancelled: no approved interest remained (state `cancelled`).
 * - interrupted: configuration changed or the worker was interrupted; the job
 *   was re-queued (state `queued`).
 * - retry: the work failed unexpectedly and a backoff retry was scheduled
 *   (state `retry`). This is the only outcome counted as a failure.
 * - lost: the attempt ended after this worker no longer held its lease (lease
 *   expired or taken over, worker stopped or Store closed), so no outcome was
 *   written by this attempt.
 */
export const METRIC_OUTCOMES = [
  'completed',
  'waiting',
  'review',
  'cancelled',
  'interrupted',
  'retry',
  'lost',
] as const
export type MetricOutcome = (typeof METRIC_OUTCOMES)[number]
export type OutcomeCounts = Record<MetricOutcome, number>

/** Live transport states, plus `awaiting` (tuner held, no transport yet) and `stopping`. */
export const METRIC_TRANSPORT_STATES = [
  'awaiting',
  'starting',
  'live',
  'ended',
  'failed',
  'stopping',
] as const
export type MetricTransportState = (typeof METRIC_TRANSPORT_STATES)[number]

/** Fixed limits of the in-memory registry. */
export const OPERATIONAL_METRICS_LIMITS = {
  /** Nominal sampler period, monotonic milliseconds. */
  sampleIntervalMs: 30000,
  /** Timeline ring capacity (60 × 30 s = 30 minutes at the nominal period). */
  timelineSamples: 60,
  /** Rate/latency window, monotonic milliseconds. */
  windowMs: 1800000,
  /** Ring of the most recent finished attempts used for window summaries. */
  attemptCapacity: 512,
  /** Upper bound on the serialized response, bytes. */
  maxResponseBytes: 65536,
} as const

export type DurationSummary = {
  /** Observed finished attempts the percentiles are computed over. */
  count: number
  p50Ms: number
  p95Ms: number
  maxMs: number
}

export type WindowSummary = {
  /** Finished attempts observed in the covered span. Denominator for every share. */
  finished: number
  outcomes: OutcomeCounts
  /** retry / finished; null when nothing finished (never an invented zero). */
  retryShare: number | null
  /** Monotonic elapsed milliseconds; null when nothing finished. */
  duration: DurationSummary | null
}

export type JobKindMetrics = {
  kind: MetricJobKind
  /** Attempts claimed but not yet finished right now. */
  inFlight: number
  /** Monotonic age of the oldest in-flight attempt; null when none. */
  oldestInFlightMs: number | null
  /** Exact counters since observation started. */
  sinceStart: {
    claimed: number
    /** Claims that recovered another worker's expired lease. */
    recoveredLeases: number
    finished: number
    outcomes: OutcomeCounts
  }
  window: WindowSummary
}

export type LiveMetrics = {
  /**
   * `not-started`: no live session has been requested by this process, so no
   * tuner, transport or live cache exists (counts are truly zero; cache is null).
   */
  state: 'not-started' | 'active'
  tunersUsed: number
  tunerLimit: number
  /** Held viewer leases (each lasts up to 45 s after its last heartbeat). */
  viewerLeases: number
  transports: Record<MetricTransportState, number>
  videoModes: { adaptive: number; copy: number }
  /** Admission budget reserved by running transports (not bytes on disk); null before the cache opens. */
  cacheReservedBytes: number | null
  cacheLimitBytes: number | null
}

export type VodMetrics = {
  /** `not-started`: no movie/episode playback work has opened the encoder cache in this process. */
  state: 'not-started' | 'active'
  /** Media processing slots (ffmpeg/ffprobe for renders, remux and probes). */
  slotsActive: number
  slotsQueued: number
  slotLimit: number
  queueLimit: number
  /** Bytes allocated by cached outputs plus recent partials found at start; null before the cache opens. */
  cacheAllocatedBytes: number | null
  /** Bytes reserved by renders in progress; null before the cache opens. */
  cacheReservedBytes: number | null
  cacheLimitBytes: number | null
  cachedOutputs: number | null
  /** Cache reuses and completed renders since the cache opened in this process. */
  hitsSinceCacheOpened: number | null
  rendersSinceCacheOpened: number | null
}

export type MetricsSample = {
  /** Wall-clock time, for display only. */
  at: number
  /** Monotonic ms since observation started. */
  elapsedMs: number
  /** Monotonic ms since the previous sample (0 for the baseline sample). */
  intervalMs: number
  /** Nominal ticks missed before this sample (event-loop delay); nothing is backfilled. */
  missedBefore: number
  liveTunersUsed: number
  liveViewerLeases: number
  liveCacheReservedBytes: number | null
  vodSlotsActive: number
  vodSlotsQueued: number
  vodCacheReservedBytes: number | null
  /** Attempts that finished since the previous sample, all kinds. */
  attemptsFinished: number
  attemptsRetry: number
  attemptsLost: number
  /** Cache hits/renders since the previous sample; null before the cache opens. */
  vodHits: number | null
  vodRenders: number | null
}

export type OperationalMetrics = {
  /** Always the whole server process; never a personal view. */
  scope: 'server-process'
  generatedAt: number
  observation: {
    /** `not-started`: background services were not started in this process (for example the offline CLI). */
    state: 'observing' | 'not-started' | 'stopped'
    startedAt: number | null
    uptimeMs: number | null
    sampleIntervalMs: number
    windowMs: number
    timelineCapacity: number
    attemptCapacity: number
    samplesTaken: number
    missedSamples: number
    lastSampleAt: number | null
    /** Coverage of the window summaries, monotonic ms ending now. */
    window: {
      coveredMs: number
      /** True when the attempt ring dropped finished attempts that were still inside the window. */
      truncated: boolean
    }
    /** Attempts of a kind outside the fixed set (not otherwise reported). */
    unclassifiedAttempts: number
  }
  jobs: { kinds: JobKindMetrics[]; window: WindowSummary }
  live: LiveMetrics
  vod: VodMetrics
  timeline: MetricsSample[]
}

export const emptyOutcomes = (): OutcomeCounts => ({
  completed: 0,
  waiting: 0,
  review: 0,
  cancelled: 0,
  interrupted: 0,
  retry: 0,
  lost: 0,
})
