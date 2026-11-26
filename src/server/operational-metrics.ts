/**
 * Private, process-local aggregate runtime metrics (see
 * docs/operational-metrics.md).
 *
 * One registry per Store, created only by `startOperationalMetrics` (called
 * from `startBackgroundJobs`). It keeps fixed-cardinality counters, a bounded
 * ring of finished background attempts and a bounded timeline of gauge
 * samples. Nothing is written to SQL or disk, and nothing survives a restart,
 * Store reopen or restore. Durations and windows use a monotonic clock; wall
 * time is only recorded for display.
 *
 * Reading never changes counters or history, never creates live/VOD managers
 * or caches, never sweeps leases and never touches the filesystem.
 */
import type { Profile } from '../lib/types.ts'
import {
  METRIC_JOB_KINDS,
  METRIC_OUTCOMES,
  OPERATIONAL_METRICS_LIMITS,
  emptyOutcomes,
  type DurationSummary,
  type JobKindMetrics,
  type LiveMetrics,
  type MetricJobKind,
  type MetricOutcome,
  type MetricsSample,
  type OperationalMetrics,
  type OutcomeCounts,
  type VodMetrics,
  type WindowSummary,
} from '../lib/operational-metrics.ts'
import { Store, fail, HttpError } from './store.ts'
import { requireManager } from './domain.ts'
import { liveTunerLimit, peekLiveAggregate } from './tv-sessions.ts'
import { peekPlaybackAggregate } from './playback.ts'
import { PLAYBACK_QUEUE_LIMIT, playbackSlotLimit } from './playback-cache.ts'

export const OPERATIONAL_METRICS_PATH = 'manage/metrics'

export type MetricsClock = {
  /** Monotonic milliseconds (default `performance.now()`). */
  monotonic: () => number
  /** Wall-clock milliseconds for display (default `Date.now()`). */
  wall: () => number
}
const systemClock: MetricsClock = {
  monotonic: () => performance.now(),
  wall: () => Date.now(),
}
export type MetricsOptions = {
  clock?: MetricsClock
  /** Set false in tests to drive `sample()` manually. */
  timer?: boolean
}

type Attempt = { kind: number; outcome: number; end: number; duration: number }
type Counters = {
  claimed: number
  recovered: number
  outcomes: OutcomeCounts
  inFlight: Map<number, number>
}
/** Handle for one claimed attempt; `end` counts at most once. */
export type AttemptObservation = { end: (outcome: MetricOutcome) => void }
const NOOP: AttemptObservation = { end: () => {} }

class OperationalMetricsRegistry {
  private readonly store: Store
  private readonly clock: MetricsClock
  readonly startedMono: number
  readonly startedWall: number
  private stopped = false
  private timer?: ReturnType<typeof setInterval>
  private counters = new Map<MetricJobKind, Counters>()
  private attempts: Attempt[] = []
  /** Monotonic end time of the newest attempt evicted from the ring. */
  private evictedThrough = -Infinity
  private unclassified = 0
  private sequence = 0
  private timeline: MetricsSample[] = []
  private samplesTaken = 0
  private missedSamples = 0
  private lastSampleMono: number | null = null
  private lastSampleWall: number | null = null
  private previous = {
    finished: 0,
    retry: 0,
    lost: 0,
    hits: null as number | null,
    renders: null as number | null,
  }

  constructor(store: Store, options: MetricsOptions) {
    this.store = store
    this.clock = options.clock ?? systemClock
    this.startedMono = this.clock.monotonic()
    this.startedWall = this.clock.wall()
    for (const kind of METRIC_JOB_KINDS)
      this.counters.set(kind, {
        claimed: 0,
        recovered: 0,
        outcomes: emptyOutcomes(),
        inFlight: new Map(),
      })
    this.sample()
    if (options.timer !== false) {
      this.timer = setInterval(() => this.sample(), OPERATIONAL_METRICS_LIMITS.sampleIntervalMs)
      this.timer.unref()
    }
  }
  get state() {
    return this.stopped ? ('stopped' as const) : ('observing' as const)
  }
  /** Test seam: whether the sampler timer exists and keeps the process alive. */
  get timerState() {
    return !this.timer ? 'none' : this.timer.hasRef() ? 'ref' : 'unref'
  }
  stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** Records one actually claimed worker attempt. Never throws into the worker. */
  begin(kind: string, recoveredLease: boolean): AttemptObservation {
    if (this.stopped) return NOOP
    const index = (METRIC_JOB_KINDS as readonly string[]).indexOf(kind)
    if (index < 0) {
      this.unclassified++
      return NOOP
    }
    const counters = this.counters.get(kind as MetricJobKind)!,
      token = ++this.sequence,
      start = this.clock.monotonic()
    counters.claimed++
    if (recoveredLease) counters.recovered++
    counters.inFlight.set(token, start)
    let done = false
    return {
      end: (outcome) => {
        if (done) return
        done = true
        try {
          counters.inFlight.delete(token)
          if (this.stopped) return
          const outcomeIndex = METRIC_OUTCOMES.indexOf(outcome)
          if (outcomeIndex < 0) return
          const end = this.clock.monotonic()
          counters.outcomes[outcome]++
          this.attempts.push({
            kind: index,
            outcome: outcomeIndex,
            end,
            duration: Math.max(0, end - start),
          })
          if (this.attempts.length > OPERATIONAL_METRICS_LIMITS.attemptCapacity)
            this.evictedThrough = this.attempts.shift()!.end
        } catch {
          // Observation must never affect the worker.
        }
      },
    }
  }

  private totals() {
    let finished = 0,
      retry = 0,
      lost = 0
    for (const c of this.counters.values()) {
      for (const outcome of METRIC_OUTCOMES) finished += c.outcomes[outcome]
      retry += c.outcomes.retry
      lost += c.outcomes.lost
    }
    return { finished, retry, lost }
  }

  /** Takes one gauge sample. Cheap: in-memory peeks only, no SQL, no filesystem. */
  sample() {
    if (this.stopped || this.store.closed) return
    const mono = this.clock.monotonic(),
      interval = this.lastSampleMono === null ? 0 : Math.max(0, mono - this.lastSampleMono),
      nominal = OPERATIONAL_METRICS_LIMITS.sampleIntervalMs,
      missed = interval > nominal * 1.5 ? Math.max(0, Math.round(interval / nominal) - 1) : 0
    const live = peekLiveAggregate(this.store),
      vod = peekPlaybackAggregate(this.store),
      totals = this.totals()
    this.missedSamples += missed
    this.timeline.push({
      at: this.clock.wall(),
      elapsedMs: Math.round(mono - this.startedMono),
      intervalMs: Math.round(interval),
      missedBefore: missed,
      liveTunersUsed: live?.used ?? 0,
      liveViewerLeases: live?.viewers ?? 0,
      liveCacheReservedBytes: live?.cacheReservedBytes ?? null,
      vodSlotsActive: vod?.active ?? 0,
      vodSlotsQueued: vod?.queued ?? 0,
      vodCacheReservedBytes: vod?.reservedBytes ?? null,
      attemptsFinished: totals.finished - this.previous.finished,
      attemptsRetry: totals.retry - this.previous.retry,
      attemptsLost: totals.lost - this.previous.lost,
      vodHits: vod ? vod.hits - (this.previous.hits ?? 0) : null,
      vodRenders: vod ? vod.renders - (this.previous.renders ?? 0) : null,
    })
    if (this.timeline.length > OPERATIONAL_METRICS_LIMITS.timelineSamples) this.timeline.shift()
    this.previous = {
      ...totals,
      hits: vod ? vod.hits : this.previous.hits,
      renders: vod ? vod.renders : this.previous.renders,
    }
    this.samplesTaken++
    this.lastSampleMono = mono
    this.lastSampleWall = this.clock.wall()
  }

  /** Pure read. Never mutates counters, rings or timeline. */
  snapshot(): OperationalMetrics {
    const now = this.clock.monotonic(),
      windowStart = Math.max(this.startedMono, now - OPERATIONAL_METRICS_LIMITS.windowMs),
      coveredFrom = Math.max(windowStart, this.evictedThrough),
      // A timestamp may have more completions than the ring holds. Exclude its
      // entire cohort rather than presenting the retained tail as complete.
      inWindow = this.attempts.filter(
        (a) => a.end >= windowStart && a.end > this.evictedThrough && a.end <= now,
      )
    const kinds: JobKindMetrics[] = METRIC_JOB_KINDS.map((kind, index) => {
      const c = this.counters.get(kind)!
      let oldest: number | null = null
      for (const start of c.inFlight.values())
        oldest = oldest === null ? start : Math.min(oldest, start)
      return {
        kind,
        inFlight: c.inFlight.size,
        oldestInFlightMs: oldest === null ? null : Math.round(Math.max(0, now - oldest)),
        sinceStart: {
          claimed: c.claimed,
          recoveredLeases: c.recovered,
          finished: METRIC_OUTCOMES.reduce((n, o) => n + c.outcomes[o], 0),
          outcomes: { ...c.outcomes },
        },
        window: summarize(inWindow.filter((a) => a.kind === index)),
      }
    })
    return {
      scope: 'server-process',
      generatedAt: this.clock.wall(),
      observation: {
        state: this.state,
        startedAt: this.startedWall,
        uptimeMs: Math.round(Math.max(0, now - this.startedMono)),
        ...staticObservation(),
        samplesTaken: this.samplesTaken,
        missedSamples: this.missedSamples,
        lastSampleAt: this.lastSampleWall,
        window: {
          coveredMs: Math.round(Math.max(0, now - coveredFrom)),
          truncated: this.evictedThrough >= windowStart,
        },
        unclassifiedAttempts: this.unclassified,
      },
      jobs: { kinds, window: summarize(inWindow) },
      live: liveMetrics(this.store),
      vod: vodMetrics(this.store),
      timeline: this.timeline.map((s) => ({ ...s })),
    }
  }
}

function staticObservation() {
  return {
    sampleIntervalMs: OPERATIONAL_METRICS_LIMITS.sampleIntervalMs,
    windowMs: OPERATIONAL_METRICS_LIMITS.windowMs,
    timelineCapacity: OPERATIONAL_METRICS_LIMITS.timelineSamples,
    attemptCapacity: OPERATIONAL_METRICS_LIMITS.attemptCapacity,
  }
}
function percentile(sorted: number[], p: number) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}
function summarize(attempts: Attempt[]): WindowSummary {
  const outcomes = emptyOutcomes()
  for (const a of attempts) outcomes[METRIC_OUTCOMES[a.outcome]]++
  const durations = attempts.map((a) => a.duration).sort((a, b) => a - b)
  const duration: DurationSummary | null = durations.length
    ? {
        count: durations.length,
        p50Ms: Math.round(percentile(durations, 0.5)),
        p95Ms: Math.round(percentile(durations, 0.95)),
        maxMs: Math.round(durations[durations.length - 1]),
      }
    : null
  return {
    finished: attempts.length,
    outcomes,
    retryShare: attempts.length ? outcomes.retry / attempts.length : null,
    duration,
  }
}
function liveMetrics(store: Store): LiveMetrics {
  const live = peekLiveAggregate(store)
  return live
    ? {
        state: 'active',
        tunersUsed: live.used,
        tunerLimit: live.limit,
        viewerLeases: live.viewers,
        transports: { ...live.transports },
        videoModes: { ...live.videoModes },
        cacheReservedBytes: live.cacheReservedBytes,
        cacheLimitBytes: live.cacheLimitBytes,
      }
    : {
        state: 'not-started',
        tunersUsed: 0,
        tunerLimit: liveTunerLimit(store),
        viewerLeases: 0,
        transports: { awaiting: 0, starting: 0, live: 0, ended: 0, failed: 0, stopping: 0 },
        videoModes: { adaptive: 0, copy: 0 },
        cacheReservedBytes: null,
        cacheLimitBytes: null,
      }
}
function vodMetrics(store: Store): VodMetrics {
  const vod = peekPlaybackAggregate(store),
    slotLimit = playbackSlotLimit(store)
  return vod
    ? {
        state: 'active',
        slotsActive: vod.active,
        slotsQueued: vod.queued,
        slotLimit,
        queueLimit: PLAYBACK_QUEUE_LIMIT,
        cacheAllocatedBytes: vod.allocatedBytes,
        cacheReservedBytes: vod.reservedBytes,
        cacheLimitBytes: vod.maximum,
        cachedOutputs: vod.files,
        hitsSinceCacheOpened: vod.hits,
        rendersSinceCacheOpened: vod.renders,
      }
    : {
        state: 'not-started',
        slotsActive: 0,
        slotsQueued: 0,
        slotLimit,
        queueLimit: PLAYBACK_QUEUE_LIMIT,
        cacheAllocatedBytes: null,
        cacheReservedBytes: null,
        cacheLimitBytes: null,
        cachedOutputs: null,
        hitsSinceCacheOpened: null,
        rendersSinceCacheOpened: null,
      }
}

const registries = new WeakMap<Store, OperationalMetricsRegistry>()
const liveRegistries = new Set<OperationalMetricsRegistry>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const registry of liveRegistries) registry.stop()
    liveRegistries.clear()
  })

/**
 * Starts the per-Store registry and sampler once. Later calls return the
 * existing registry (options are then ignored). Stopped when the Store closes.
 */
export function startOperationalMetrics(store: Store, options: MetricsOptions = {}) {
  let registry = registries.get(store)
  if (!registry && !store.closed) {
    const created = new OperationalMetricsRegistry(store, options)
    registry = created
    registries.set(store, created)
    liveRegistries.add(created)
    store.disposers.add(() => {
      created.stop()
      liveRegistries.delete(created)
    })
  }
  return registry
}

/** Observation hook for the BackgroundWorker; a no-op when metrics are not started. */
export function observeAttempt(store: Store, kind: string, recoveredLease: boolean) {
  try {
    return registries.get(store)?.begin(kind, recoveredLease) ?? NOOP
  } catch {
    return NOOP
  }
}

/** Current snapshot. Without a started registry, gauges are still read (side-effect free). */
export function operationalMetrics(
  store: Store,
  clock: MetricsClock = systemClock,
): OperationalMetrics {
  const registry = registries.get(store)
  if (registry) return registry.snapshot()
  const empty: WindowSummary = {
    finished: 0,
    outcomes: emptyOutcomes(),
    retryShare: null,
    duration: null,
  }
  return {
    scope: 'server-process',
    generatedAt: clock.wall(),
    observation: {
      state: 'not-started',
      startedAt: null,
      uptimeMs: null,
      ...staticObservation(),
      samplesTaken: 0,
      missedSamples: 0,
      lastSampleAt: null,
      window: { coveredMs: 0, truncated: false },
      unclassifiedAttempts: 0,
    },
    jobs: {
      kinds: METRIC_JOB_KINDS.map((kind) => ({
        kind,
        inFlight: 0,
        oldestInFlightMs: null,
        sinceStart: { claimed: 0, recoveredLeases: 0, finished: 0, outcomes: emptyOutcomes() },
        window: { ...empty, outcomes: emptyOutcomes() },
      })),
      window: empty,
    },
    live: liveMetrics(store),
    vod: vodMetrics(store),
    timeline: [],
  }
}

// ------------------------------------------------------------------ route

/** A fresh native administrator; the demo household is always refused. */
function requireAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot read server metrics. Use a native administrator.')
  requireManager(store, profile, true)
}

/**
 * HTTP adapter for `GET /api/manage/metrics`. Returns null for other paths.
 * The parent authenticates the device, resolves `current` (including the
 * `X-Lantern-Profile` check) and applies the rate limit.
 */
export function routeOperationalMetrics(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
}): { status: number; body: OperationalMetrics } | null {
  const { store, current, fresh, method, path, query } = context
  if (path !== OPERATIONAL_METRICS_PATH && !path.startsWith(`${OPERATIONAL_METRICS_PATH}/`))
    return null
  if (path !== OPERATIONAL_METRICS_PATH) return fail(404, 'Unknown endpoint.')
  if (method !== 'GET') return fail(405, 'Server metrics are read-only.')
  requireAdmin(store, current)
  if ([...query.keys()].length) fail(400, 'Server metrics take no query parameters.')
  let body: OperationalMetrics
  try {
    body = operationalMetrics(store)
  } catch (error) {
    if (error instanceof HttpError) throw error
    return fail(500, 'Server metrics are unavailable right now.')
  }
  requireAdmin(store, fresh())
  return { status: 200, body }
}
