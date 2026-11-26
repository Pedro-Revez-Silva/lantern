/**
 * Structured background-job event timeline export (see docs/job-event-export.md).
 *
 * Guarantees:
 * - Native administrators only (never the public demo household). The active
 *   profile is re-read as the first statement of one SQLite read transaction,
 *   so authority, the age limit and every row come from the same snapshot. A
 *   profile, household, role or age-limit change since the request was
 *   authorized fails with 409/403 instead of exporting stale scope.
 * - The dashboard's job type and CURRENT status filters, and the profile's
 *   effective age limit, are applied in SQL before any count or limit. Jobs for
 *   titles that are missing or outside the age limit are left out, exactly as
 *   the dashboard hides them. Library and guide refresh jobs carry no title.
 * - Complete or it fails: job and event counts are checked against documented
 *   maximums before rows are read, and the serialized size before sending.
 * - Read-only: no schema creation, materialization, queueing, retry, pruning or
 *   policy change.
 * - Explicit allow-list projection of identifiers, enums, counts and
 *   timestamps. Every emitted value is validated; a stored value that does not
 *   fit fails the whole export with a generic error that never repeats it.
 *   Messages, targets, payloads, signatures, leases/owners, actors and anything
 *   provider-, device- or person-related never leave the server.
 */
import type { Profile } from '../lib/types.ts'
import {
  JOB_EVENT_EXPORT_EVENT_KINDS,
  JOB_EVENT_EXPORT_FILENAME,
  JOB_EVENT_EXPORT_FORMAT,
  JOB_EVENT_EXPORT_KINDS,
  JOB_EVENT_EXPORT_MAX_BYTES,
  JOB_EVENT_EXPORT_MAX_EVENTS,
  JOB_EVENT_EXPORT_MAX_JOBS,
  JOB_EVENT_EXPORT_PATH,
  JOB_EVENT_EXPORT_SCHEMA_VERSION,
  JOB_EVENT_EXPORT_STATES,
  type JobEventExport,
  type JobEventExportEvent,
  type JobEventExportEventKind,
  type JobEventExportFilters,
  type JobEventExportJob,
  type JobEventExportKind,
  type JobEventExportState,
} from '../lib/job-event-export.ts'
import { requireManager } from './domain.ts'
import { Store, fail, type Row } from './store.ts'

export type JobEventExportLimits = { jobs: number; events: number; bytes: number }
const DEFAULT_LIMITS: JobEventExportLimits = {
  jobs: JOB_EVENT_EXPORT_MAX_JOBS,
  events: JOB_EVENT_EXPORT_MAX_EVENTS,
  bytes: JOB_EVENT_EXPORT_MAX_BYTES,
}

// ---------------------------------------------------------------- filters

const KINDS: readonly string[] = JOB_EVENT_EXPORT_KINDS
const STATES: readonly string[] = JOB_EVENT_EXPORT_STATES
const EVENT_KINDS: readonly string[] = JOB_EVENT_EXPORT_EVENT_KINDS
const FILTER_MESSAGE =
  'Choose a valid job type and status. This export accepts only those two filters.'

/** Strict: only `kind` and `state`, each at most once; empty means all. */
export function parseJobEventExportQuery(query: URLSearchParams): JobEventExportFilters {
  const seen = new Set<string>()
  for (const key of query.keys()) {
    if ((key !== 'kind' && key !== 'state') || seen.has(key)) fail(400, FILTER_MESSAGE)
    seen.add(key)
  }
  const kind = query.get('kind') || null
  const state = query.get('state') || null
  if ((kind !== null && !KINDS.includes(kind)) || (state !== null && !STATES.includes(state)))
    fail(400, FILTER_MESSAGE)
  return {
    kind: kind as JobEventExportKind | null,
    currentState: state as JobEventExportState | null,
  }
}

// -------------------------------------------------------------- authority

/** A native administrator (never the public demo household), read now. */
function requireAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot export job events. Use a native administrator.')
  requireManager(store, profile, true)
}

// ------------------------------------------------------------- validation

const UNREADABLE = () =>
  fail(
    500,
    'A stored background job or event could not be read safely, so nothing was downloaded. The jobs list is unaffected.',
  )
const OPAQUE_ID = /^[a-f0-9]{32}$/
const TITLE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
/** Latest instant `Date` can represent. */
const MAX_TIME = 8.64e15

function opaque(value: unknown) {
  return typeof value === 'string' && OPAQUE_ID.test(value) ? value : UNREADABLE()
}
function member<T extends string>(value: unknown, allowed: readonly string[]): T {
  return typeof value === 'string' && allowed.includes(value) ? (value as T) : UNREADABLE()
}
function instant(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIME
    ? new Date(value).toISOString()
    : UNREADABLE()
}
/** 0 is the column default: "never written", so it is not a time. */
const optionalInstant = (value: unknown) => (value === 0 ? null : instant(value))
function whole(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : UNREADABLE()
}

const SCHEDULED = new Set(['queued', 'waiting', 'retry'])
function jobDto(row: Row, eventCount: number): JobEventExportJob {
  const currentState = member<JobEventExportState>(row.state, STATES)
  const titleId =
    row.title_id == null
      ? null
      : typeof row.title_id === 'string' && TITLE_ID.test(row.title_id)
        ? row.title_id
        : UNREADABLE()
  return {
    id: opaque(row.id),
    kind: member<JobEventExportKind>(row.kind, KINDS),
    titleId,
    currentState,
    currentStateUpdatedAt: optionalInstant(row.updated_at),
    nextCheckAt: SCHEDULED.has(currentState) ? optionalInstant(row.next_at) : null,
    attempts: whole(row.attempts),
    eventCount,
  }
}
function eventDto(row: Row): JobEventExportEvent {
  return {
    id: opaque(row.id),
    jobId: opaque(row.job_id),
    eventKind: member<JobEventExportEventKind>(row.kind, EVENT_KINDS),
    at: instant(row.at),
  }
}

// ------------------------------------------------------------------ build

/**
 * The jobs this profile may see under the filters, as a CTE. Matches the
 * dashboard: kind and current state filters, then the title must still exist
 * and be within the effective age limit. ?1 kind, ?2 state, ?3 age limit.
 */
const VISIBLE_JOBS = `WITH visible AS (
  SELECT j.id,j.kind,j.title_id,j.state,j.attempts,j.next_at,j.updated_at
  FROM background_jobs j LEFT JOIN titles t ON t.id=j.title_id
  WHERE (?1 IS NULL OR j.kind=?1) AND (?2 IS NULL OR j.state=?2)
    AND (j.title_id IS NULL OR (t.id IS NOT NULL
      AND (?3 IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?3)))))`

const plural = (n: number, one: string, many: string) =>
  `${n.toLocaleString('en')} ${n === 1 ? one : many}`
const tooLarge = (found: number, limit: number, one: string, many: string) =>
  fail(
    413,
    `These filters match ${plural(found, one, many)}, more than the ${limit.toLocaleString('en')} this server exports in one file. Nothing was downloaded. Choose a job type or status to export fewer.`,
  )

function describeFilters(filters: JobEventExportFilters) {
  const kind = filters.kind ? `${filters.kind} jobs` : 'jobs of every type'
  const state = filters.currentState
    ? ` whose current status is ${filters.currentState}`
    : ' in every current status'
  return `Stored events of ${kind}${state}.`
}

/**
 * Builds the export from one consistent read snapshot. `fresh` must re-read the
 * active profile for the requesting device (the HTTP adapter passes the
 * parent's `checkedProfile`); it runs first inside the read transaction.
 */
export function buildJobEventExport(
  store: Store,
  current: Profile,
  fresh: () => Profile,
  filters: JobEventExportFilters,
  options: { now?: number; limits?: Partial<JobEventExportLimits> } = {},
): JobEventExport {
  requireAdmin(store, current)
  const limits = { ...DEFAULT_LIMITS, ...options.limits }
  const own = !store.db.isTransaction
  if (own) store.db.exec('BEGIN DEFERRED')
  try {
    // First read in the transaction: establishes the snapshot everything uses.
    const profile = fresh()
    if (
      profile.id !== current.id ||
      profile.accountId !== current.accountId ||
      profile.ageLimit !== current.ageLimit
    )
      fail(409, 'Your profile or its access changed. Choose your profile again, then retry.')
    requireAdmin(store, profile)
    const values = [filters.kind, filters.currentState, profile.ageLimit] as const
    const totals = store.one(
      `${VISIBLE_JOBS} SELECT (SELECT COUNT(*) FROM visible) jobs,
         (SELECT COUNT(*) FROM background_events e JOIN visible v ON v.id=e.job_id) events`,
      ...values,
    )!
    const jobCount = Number(totals.jobs),
      eventCount = Number(totals.events)
    if (jobCount > limits.jobs) tooLarge(jobCount, limits.jobs, 'job', 'jobs')
    if (eventCount > limits.events) tooLarge(eventCount, limits.events, 'event', 'events')
    const events = store
      .all(
        `${VISIBLE_JOBS} SELECT e.id,e.job_id,e.kind,e.at FROM background_events e
         JOIN visible v ON v.id=e.job_id ORDER BY e.at ASC,e.id ASC LIMIT ?4`,
        ...values,
        limits.events + 1,
      )
      .map(eventDto)
    const perJob = new Map<string, number>()
    for (const event of events) perJob.set(event.jobId, (perJob.get(event.jobId) ?? 0) + 1)
    const jobs = store
      .all(
        `${VISIBLE_JOBS} SELECT * FROM visible ORDER BY updated_at DESC,id DESC LIMIT ?4`,
        ...values,
        limits.jobs + 1,
      )
      .map((row) => jobDto(row, perJob.get(row.id) ?? 0))
    // Same snapshot, so these always agree; a mismatch would mean a partial file.
    if (
      jobs.length !== jobCount ||
      events.length !== eventCount ||
      jobs.reduce((sum, job) => sum + job.eventCount, 0) !== eventCount
    )
      fail(500, 'Background jobs changed while they were being read. Nothing was downloaded.')
    return {
      format: JOB_EVENT_EXPORT_FORMAT,
      schemaVersion: JOB_EVENT_EXPORT_SCHEMA_VERSION,
      exportedAt: new Date(options.now ?? Date.now()).toISOString(),
      complete: true,
      backup: false,
      scope: {
        filters,
        ageLimit: profile.ageLimit,
        included: [
          describeFilters(filters),
          'Each job’s opaque identifier, type, title identifier (acquisition only), current status, attempt count and schedule as of this export.',
          'Each stored event’s opaque identifier, job, recorded kind and time. An event kind is what happened then; it is not the job’s current status.',
        ],
        excluded: [
          'Event and job messages and other free-text diagnostics; they stay in the jobs list in Lantern.',
          'Job targets, payloads, signatures, download or release details, provider addresses and hashes, worker leases and owners.',
          'Which administrator or profile caused an event, accounts, devices, sessions, file names and paths, and anyone’s viewing history.',
          'Events already removed by job event retention. They cannot be recovered, and this file is not a backup: Lantern cannot import or restore it.',
          profile.ageLimit == null
            ? 'Acquisition jobs for titles that no longer exist.'
            : `Acquisition jobs for titles rated above ${profile.ageLimit}, without a rating or no longer existing, under this profile’s age limit.`,
        ],
      },
      units: { timestamps: 'UTC ISO 8601', attempts: 'count' },
      order: { jobs: 'currentStateUpdatedAt DESC, id DESC', events: 'at ASC, id ASC' },
      counts: { jobs: jobCount, events: eventCount },
      jobs,
      events,
    }
  } finally {
    // Read-only snapshot: nothing to keep.
    if (own && store.db.isTransaction) store.db.exec('ROLLBACK')
  }
}

/** Serializes with the byte limit applied; never returns a truncated document. */
export function serializeJobEventExport(
  document: JobEventExport,
  maxBytes = JOB_EVENT_EXPORT_MAX_BYTES,
): string {
  const text = JSON.stringify(document)
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > maxBytes)
    fail(
      413,
      `This job event export would be ${Math.ceil(bytes / 1048576)} MB, more than the ${Math.floor(maxBytes / 1048576)} MB this server sends in one file. Nothing was downloaded. Choose a job type or status to export fewer.`,
    )
  return text
}

/**
 * HTTP adapter for `GET /api/manage/job-event-export`. Returns null for other
 * paths. Errors are thrown as `HttpError` for the parent's JSON error handling.
 * The parent must already have authenticated the device, resolved `current`
 * (including the `X-Lantern-Profile` check) and applied its rate limit.
 */
export function routeJobEventExport(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  now?: number
  limits?: Partial<JobEventExportLimits>
}): Response | null {
  const { store, current, fresh, method, path } = context
  if (path !== JOB_EVENT_EXPORT_PATH) return null
  if (method !== 'GET') return fail(404, 'Unknown endpoint.')
  requireAdmin(store, current)
  const filters = parseJobEventExportQuery(context.query)
  const document = buildJobEventExport(store, current, fresh, filters, {
    now: context.now,
    limits: context.limits,
  })
  const text = serializeJobEventExport(
    document,
    context.limits?.bytes ?? JOB_EVENT_EXPORT_MAX_BYTES,
  )
  return new Response(text, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="${JOB_EVENT_EXPORT_FILENAME}"`,
      'Content-Length': String(Buffer.byteLength(text, 'utf8')),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
