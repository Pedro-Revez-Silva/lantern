/**
 * Structured background-job event timeline: the contract shared by the server,
 * web client and tests. See docs/job-event-export.md.
 *
 * The document is a private, read-only snapshot of the STORED event chronology
 * of background jobs a native administrator can see. It carries identifiers,
 * enums, counts and timestamps only: no event or job messages, targets,
 * payloads, provider data, leases, people or file locations.
 *
 * It is not a backup and not an import format. Nothing in Lantern reads it back,
 * and events already removed by job event retention are not in it.
 */
export const JOB_EVENT_EXPORT_FORMAT = 'lantern.job-event-timeline'
export const JOB_EVENT_EXPORT_SCHEMA_VERSION = 1
/** API path (relative to `/api/`). GET only; optional `kind` and `state` query parameters. */
export const JOB_EVENT_EXPORT_PATH = 'manage/job-event-export'
/** The download always has this name. */
export const JOB_EVENT_EXPORT_FILENAME = 'lantern-job-event-timeline.json'
/** Most stored events in one file. */
export const JOB_EVENT_EXPORT_MAX_EVENTS = 50_000
/** Most jobs in one file. */
export const JOB_EVENT_EXPORT_MAX_JOBS = 20_000
/** Largest serialized export, in UTF-8 bytes. */
export const JOB_EVENT_EXPORT_MAX_BYTES = 32 * 1024 * 1024

/** Job kinds, matching the automation dashboard's Job type filter. */
export const JOB_EVENT_EXPORT_KINDS = ['acquire', 'library', 'iptv'] as const
/** Current job states, matching the automation dashboard's Job status filter. */
export const JOB_EVENT_EXPORT_STATES = [
  'queued',
  'running',
  'waiting',
  'retry',
  'review',
  'completed',
  'failed',
  'cancelled',
] as const
/**
 * Event kinds the scheduler records. `started`/`recovered`/`retry` mark worker
 * or administrator actions; the others are the state a run finished in.
 */
export const JOB_EVENT_EXPORT_EVENT_KINDS = [
  'started',
  'recovered',
  'retry',
  'queued',
  'waiting',
  'review',
  'completed',
  'failed',
  'cancelled',
] as const

export type JobEventExportKind = (typeof JOB_EVENT_EXPORT_KINDS)[number]
export type JobEventExportState = (typeof JOB_EVENT_EXPORT_STATES)[number]
export type JobEventExportEventKind = (typeof JOB_EVENT_EXPORT_EVENT_KINDS)[number]
export type JobEventExportFilters = {
  kind: JobEventExportKind | null
  /** Filters on each job's CURRENT state, not on the kind of its past events. */
  currentState: JobEventExportState | null
}

export type JobEventExportJob = {
  /** Opaque Lantern job identifier. */
  id: string
  kind: JobEventExportKind
  /** Opaque Lantern title identifier for acquisition jobs; null for library and guide refresh. */
  titleId: string | null
  /** The job's state when this file was exported. Not a historical event. */
  currentState: JobEventExportState
  /** When the job's current state was last written (UTC, ISO 8601). */
  currentStateUpdatedAt: string | null
  /** Scheduled next check while queued, waiting or retrying; otherwise null. */
  nextCheckAt: string | null
  /** Worker runs started for this job so far. */
  attempts: number
  /** Stored events for this job in `events`. */
  eventCount: number
}
export type JobEventExportEvent = {
  /** Opaque Lantern event identifier. */
  id: string
  jobId: string
  /** What was recorded at `at`. Not the job's current state. */
  eventKind: JobEventExportEventKind
  /** UTC, ISO 8601. */
  at: string
}

export type JobEventExport = {
  format: typeof JOB_EVENT_EXPORT_FORMAT
  schemaVersion: typeof JOB_EVENT_EXPORT_SCHEMA_VERSION
  /** When this file was produced (UTC, ISO 8601). Not a job or event time. */
  exportedAt: string
  /** Always true: an export that cannot be complete fails instead. */
  complete: true
  /** Always false: this file cannot restore jobs or removed events. */
  backup: false
  scope: {
    filters: JobEventExportFilters
    /** The exporting profile's effective age limit; jobs for titles outside it are left out. */
    ageLimit: number | null
    included: string[]
    excluded: string[]
  }
  units: { timestamps: 'UTC ISO 8601'; attempts: 'count' }
  order: { jobs: 'currentStateUpdatedAt DESC, id DESC'; events: 'at ASC, id ASC' }
  counts: { jobs: number; events: number }
  jobs: JobEventExportJob[]
  /** Every stored event of `jobs`, oldest first; equal times are ordered by event id. */
  events: JobEventExportEvent[]
}

/** Query string for the given dashboard filters ('' means all). */
export function jobEventExportPath(filters: { kind?: string; state?: string } = {}) {
  const query = new URLSearchParams()
  if (filters.kind) query.set('kind', filters.kind)
  if (filters.state) query.set('state', filters.state)
  const text = query.toString()
  return text ? `${JOB_EVENT_EXPORT_PATH}?${text}` : JOB_EVENT_EXPORT_PATH
}

/** Shape check the client applies before offering the file. */
export function isJobEventExport(value: unknown): value is JobEventExport {
  const v = value as Partial<JobEventExport> | null
  return (
    !!v &&
    typeof v === 'object' &&
    v.format === JOB_EVENT_EXPORT_FORMAT &&
    v.schemaVersion === JOB_EVENT_EXPORT_SCHEMA_VERSION &&
    v.complete === true &&
    v.backup === false &&
    Array.isArray(v.jobs) &&
    Array.isArray(v.events) &&
    !!v.counts &&
    v.counts.jobs === v.jobs.length &&
    v.counts.events === v.events.length &&
    !!v.scope?.filters
  )
}
