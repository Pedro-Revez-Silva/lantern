/**
 * Opt-in retention for background-job EVENTS (the per-job activity log).
 *
 * `background_jobs` rows are live scheduler/deduplication state and are never
 * touched here. When a native administrator reviews and confirms a policy, a
 * bounded background pass removes only older `background_events` rows that
 * belong to finished (completed, failed or cancelled) jobs with no unexpired
 * lease, outside each job's latest events. Every other table is untouched.
 * Default off. See docs/job-retention.md.
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  JOB_EVENT_RETENTION_LIMITS as LIMITS,
  JOB_EVENT_RETENTION_TERMINAL_STATES,
  type JobEventRetentionConfirmation,
  type JobEventRetentionPassOutcome,
  type JobEventRetentionPreview,
  type JobEventRetentionState,
  type JobEventRetentionStatus,
} from '../lib/job-retention.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { requireManager } from './domain.ts'
import { requireNodeBackgroundWriter } from './background-work-owner.ts'

const DAY = 86400000
const TERMINAL = `(${JOB_EVENT_RETENTION_TERMINAL_STATES.map((s) => `'${s}'`).join(',')})`

// ------------------------------------------------------------------- schema

const schema = `
  CREATE TABLE IF NOT EXISTS job_event_retention (
    id INTEGER PRIMARY KEY CHECK (id=1),
    enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
    state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','on','paused')),
    retention_days INTEGER NOT NULL DEFAULT ${LIMITS.retentionDays.default},
    keep_per_job INTEGER NOT NULL DEFAULT ${LIMITS.keepPerJob.default},
    actor_id TEXT, actor_account_id TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    confirmed_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 0,
    last_pass_at INTEGER, last_pass_deleted INTEGER NOT NULL DEFAULT 0,
    last_pass_outcome TEXT, last_pass_cutoff INTEGER,
    total_deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS job_event_retention_previews (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    retention_days INTEGER NOT NULL, keep_per_job INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, confirmed_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS job_event_retention_previews_profile ON job_event_retention_previews(profile_id,created_at);
  CREATE INDEX IF NOT EXISTS background_events_retention ON background_events(job_id,at,id);
`
const ensured = new WeakSet<Store>()
/** Idempotent; creates side tables and an index only. Never changes existing rows. */
export function ensureJobEventRetentionSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(schema)
  ensured.add(store)
}

/**
 * Reference for the restore contract. `src/server/operations.ts` is a standalone
 * CLI and repeats these exact statements inline; tests keep both equivalent.
 */
export const JOB_EVENT_RETENTION_RESTORE_SQL = {
  policy:
    "UPDATE job_event_retention SET enabled=0,state='off',actor_id=NULL,actor_account_id=NULL,revision=revision+1,message='Restored from backup; review and confirm job event retention again.',updated_at=? WHERE enabled=1 OR state<>'off'",
  previews: 'DELETE FROM job_event_retention_previews',
} as const
/** Call inside restoreBackup's transaction. Old backups without these tables are unaffected. */
export function disableRestoredJobEventRetention(db: DatabaseSync, now = Date.now()) {
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='job_event_retention'").get())
    db.prepare(JOB_EVENT_RETENTION_RESTORE_SQL.policy).run(now)
  if (db.prepare("SELECT name FROM sqlite_master WHERE name='job_event_retention_previews'").get())
    db.prepare(JOB_EVENT_RETENTION_RESTORE_SQL.previews).run()
}

// --------------------------------------------------------------- validation

const int = (range: { min: number; max: number }) => z.number().int().min(range.min).max(range.max)
const proposalSchema = z
  .object({
    retentionDays: int(LIMITS.retentionDays),
    keepPerJob: int(LIMITS.keepPerJob),
    expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const emptySchema = z.object({}).strict()
const previewIdPattern = /^[a-f0-9]{32}$/

function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input)
  return result.success ? result.data : fail(400, message)
}
const proposalMessage = `Keep events for ${LIMITS.retentionDays.min}–${LIMITS.retentionDays.max} days and the latest ${LIMITS.keepPerJob.min}–${LIMITS.keepPerJob.max} events per job (whole numbers).`

// ---------------------------------------------------------------- authority

/** A fresh native administrator (never the public demo household). */
function requireAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage job event retention. Use a native administrator.')
  requireManager(store, profile, true)
}
/** Whether the profile that confirmed the policy may still manage the server. */
function actorIsLive(store: Store, actorId: string | null, accountId: string | null) {
  return (
    !!actorId &&
    !!accountId &&
    !!store.one(
      `SELECT 1 FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND a.id=?
       AND p.disabled=0 AND a.disabled=0 AND p.is_manager=1 AND a.is_admin=1 AND a.id<>'demo-household'`,
      actorId,
      accountId,
    )
  )
}

// ------------------------------------------------------------------ policy

type Policy = {
  enabled: boolean
  state: JobEventRetentionState
  retentionDays: number
  keepPerJob: number
  actorId: string | null
  actorAccountId: string | null
  revision: number
  message: string
  confirmedAt: number | null
  row: Row | undefined
}
function policy(store: Store): Policy {
  const row = store.one('SELECT * FROM job_event_retention WHERE id=1')
  return {
    enabled: row?.enabled === 1,
    state: (row?.state as JobEventRetentionState) ?? 'off',
    retentionDays: row?.retention_days ?? LIMITS.retentionDays.default,
    keepPerJob: row?.keep_per_job ?? LIMITS.keepPerJob.default,
    actorId: row?.actor_id ?? null,
    actorAccountId: row?.actor_account_id ?? null,
    revision: row?.revision ?? 0,
    message: row?.message ?? '',
    confirmedAt: row?.confirmed_at ?? null,
    row,
  }
}

export function jobEventRetentionStatus(store: Store, profile: Profile): JobEventRetentionStatus {
  ensureJobEventRetentionSchema(store)
  requireAdmin(store, profile)
  const p = policy(store),
    row = p.row
  return {
    policy: {
      state: p.state,
      retentionDays: p.retentionDays,
      keepPerJob: p.keepPerJob,
      revision: p.revision,
      confirmedAt: p.state === 'off' ? null : p.confirmedAt,
      confirmedBy:
        p.state === 'off' || !p.actorId
          ? null
          : (store.one('SELECT name FROM profiles WHERE id=?', p.actorId)?.name ?? null),
      confirmedByYou: p.state !== 'off' && p.actorId === profile.id,
      message: p.message,
    },
    lastPass: row?.last_pass_at
      ? {
          at: row.last_pass_at,
          deleted: row.last_pass_deleted,
          outcome: row.last_pass_outcome as JobEventRetentionPassOutcome,
          cutoff: row.last_pass_cutoff ?? null,
        }
      : null,
    totalDeleted: row?.total_deleted ?? 0,
    counts: {
      events: store.one('SELECT COUNT(*) n FROM background_events')!.n,
      jobs: store.one('SELECT COUNT(*) n FROM background_jobs')!.n,
    },
    limits: LIMITS,
  }
}

// ------------------------------------------------------------- eligibility

/**
 * Ranks each job's events newest first. Ties on `at` are broken both by event id
 * and by insertion order, and an event is protected when it is among the latest
 * `keep` under either order, so the job history the app shows is always kept.
 */
const ranked = (where: string) => `
  SELECT e.rowid rid, e.job_id, e.at,
    (j.state IN ${TERMINAL} AND j.lease_until<=?1) finished,
    ROW_NUMBER() OVER (PARTITION BY e.job_id ORDER BY e.at DESC, e.id DESC) rn_id,
    ROW_NUMBER() OVER (PARTITION BY e.job_id ORDER BY e.at DESC, e.rowid DESC) rn_row
  FROM background_events e JOIN background_jobs j ON j.id=e.job_id ${where}`
const ELIGIBLE = 'finished AND at<?2 AND rn_id>?3 AND rn_row>?3'

function measure(store: Store, cutoff: number, keep: number, now: number) {
  const row = store.one(
    `SELECT COUNT(*) events,
       COALESCE(SUM(NOT finished),0) protected_active,
       COALESCE(SUM(finished AND at>=?2),0) protected_recent,
       COALESCE(SUM(finished AND at<?2 AND (rn_id<=?3 OR rn_row<=?3)),0) protected_latest,
       COALESCE(SUM(${ELIGIBLE}),0) eligible,
       COUNT(DISTINCT CASE WHEN ${ELIGIBLE} THEN job_id END) eligible_jobs
     FROM (${ranked('')})`,
    now,
    cutoff,
    keep,
  )!
  return {
    events: row.events,
    eligibleEvents: row.eligible,
    eligibleJobs: row.eligible_jobs,
    protectedActive: row.protected_active,
    protectedRecent: row.protected_recent,
    protectedLatest: row.protected_latest,
  }
}

// ------------------------------------------------------------------ preview

const PREVIEW_MS = LIMITS.previewMinutes * 60000
const REPLAY_MS = DAY

function previewDto(row: Row, counts: JobEventRetentionPreview['counts'], cutoff: number) {
  return {
    id: row.id,
    digest: row.digest,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    baseRevision: row.base_revision,
    change: row.change === 1,
    proposal: { retentionDays: row.retention_days, keepPerJob: row.keep_per_job },
    cutoff,
    counts,
    batch: LIMITS.batch,
    estimatedPasses: Math.ceil(counts.eligibleEvents / LIMITS.batch),
    passMinutes: LIMITS.passMinutes,
    backlogMinutes: LIMITS.backlogMinutes,
  } satisfies JobEventRetentionPreview
}

/**
 * Reviews a proposed policy. Writes only an expiring preview row; nothing is
 * enabled or deleted until the same administrator confirms it.
 */
export function previewJobEventRetention(
  store: Store,
  profile: Profile,
  input: unknown,
  now = Date.now(),
): JobEventRetentionPreview {
  ensureJobEventRetentionSchema(store)
  const proposal = valid(proposalSchema, input, proposalMessage)
  requireAdmin(store, profile)
  requireNodeBackgroundWriter(store)
  const current = policy(store)
  if (proposal.expectedRevision !== current.revision)
    fail(409, 'Job event retention settings changed. Review the current settings again.')
  if (
    current.state === 'on' &&
    current.retentionDays === proposal.retentionDays &&
    current.keepPerJob === proposal.keepPerJob
  )
    fail(400, 'These retention settings are already on.')
  const cutoff = now - proposal.retentionDays * DAY
  const counts = measure(store, cutoff, proposal.keepPerJob, now)
  const previewId = id(),
    expiresAt = now + PREVIEW_MS
  const row = {
    id: previewId,
    digest: digest(
      JSON.stringify([
        'job-event-retention-v1',
        previewId,
        profile.id,
        profile.accountId,
        current.revision,
        proposal.retentionDays,
        proposal.keepPerJob,
        expiresAt,
      ]),
    ),
    created_at: now,
    expires_at: expiresAt,
    base_revision: current.revision,
    change: current.state === 'on' ? 1 : 0,
    retention_days: proposal.retentionDays,
    keep_per_job: proposal.keepPerJob,
  }
  store.transaction(() => {
    // Preview metadata stays small: one pending review per profile, confirmed
    // reviews kept a day for repeated-request answers, at most 50 pending overall.
    store.run('DELETE FROM job_event_retention_previews WHERE expires_at<?', now - REPLAY_MS)
    store.run(
      'DELETE FROM job_event_retention_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile.id,
    )
    store.run(
      'DELETE FROM job_event_retention_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM job_event_retention_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)',
    )
    store.run(
      'INSERT INTO job_event_retention_previews (id,profile_id,account_id,retention_days,keep_per_job,base_revision,change,digest,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      row.id,
      profile.id,
      profile.accountId,
      row.retention_days,
      row.keep_per_job,
      row.base_revision,
      row.change,
      row.digest,
      row.created_at,
      row.expires_at,
    )
  })
  return previewDto(row, counts, cutoff)
}

/**
 * Confirms a reviewed policy. Idempotent: confirming the same review again
 * returns the current status with `replayed: true` and changes nothing.
 */
export function confirmJobEventRetention(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now = Date.now(),
): JobEventRetentionConfirmation {
  ensureJobEventRetentionSchema(store)
  if (typeof previewId !== 'string' || !previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the settings again.')
  const confirmation = valid(
    confirmSchema,
    input,
    'Confirm that older job events will be permanently deleted.',
  )
  const outcome = store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    requireNodeBackgroundWriter(store)
    const row =
      store.one(
        'SELECT * FROM job_event_retention_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        profile.id,
        profile.accountId,
      ) ?? fail(404, 'This review is unavailable. Review the settings again.')
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the settings again.')
    if (row.confirmed_at !== null) return { profile, replayed: true }
    if (row.expires_at <= now) fail(409, 'This review expired. Review the settings again.')
    const current = policy(store)
    if (current.revision !== row.base_revision)
      fail(409, 'Job event retention settings changed since this review. Review them again.')
    const revision = row.base_revision + 1
    store.run(
      `INSERT INTO job_event_retention (id,enabled,state,retention_days,keep_per_job,actor_id,actor_account_id,revision,message,confirmed_at,updated_at)
       VALUES (1,1,'on',?,?,?,?,?,'',?,?)
       ON CONFLICT(id) DO UPDATE SET enabled=1,state='on',retention_days=excluded.retention_days,keep_per_job=excluded.keep_per_job,
         actor_id=excluded.actor_id,actor_account_id=excluded.actor_account_id,revision=excluded.revision,message='',
         confirmed_at=excluded.confirmed_at,updated_at=excluded.updated_at`,
      row.retention_days,
      row.keep_per_job,
      profile.id,
      profile.accountId,
      revision,
      now,
      now,
    )
    store.run(
      'UPDATE job_event_retention_previews SET confirmed_at=?,confirmed_revision=? WHERE id=?',
      now,
      revision,
      row.id,
    )
    return { profile, replayed: false }
  })
  if (!outcome.replayed) wakeJobEventRetention(store)
  return { status: jobEventRetentionStatus(store, outcome.profile), replayed: outcome.replayed }
}

/** Turns retention off. Deletes nothing; already-off is a no-op. */
export function disableJobEventRetention(
  store: Store,
  fresh: () => Profile,
  now = Date.now(),
): JobEventRetentionStatus {
  ensureJobEventRetentionSchema(store)
  const profile = store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    requireNodeBackgroundWriter(store)
    const current = policy(store)
    if (current.state !== 'off' || current.enabled)
      store.run(
        "UPDATE job_event_retention SET enabled=0,state='off',actor_id=NULL,actor_account_id=NULL,revision=revision+1,message='',updated_at=? WHERE id=1",
        now,
      )
    store.run('DELETE FROM job_event_retention_previews WHERE confirmed_at IS NULL')
    return profile
  })
  return jobEventRetentionStatus(store, profile)
}

// --------------------------------------------------------------------- pass

export type JobEventRetentionPassResult = {
  outcome: 'off' | JobEventRetentionPassOutcome
  deleted: number
}

/**
 * One bounded pass in a single write transaction. Policy, authority, job
 * states, leases and each job's latest events are all read at deletion time,
 * so a job revived or leased by another connection is protected.
 */
export function runJobEventRetentionPass(
  store: Store,
  options: { now?: number; batch?: number } = {},
): JobEventRetentionPassResult {
  ensureJobEventRetentionSchema(store)
  const now = options.now ?? Date.now(),
    batch = options.batch ?? LIMITS.batch
  if (!Number.isInteger(batch) || batch < 1 || batch > LIMITS.batch)
    fail(400, `A pass removes between one and ${LIMITS.batch} events.`)
  if (!Number.isSafeInteger(now) || now < 0) fail(400, 'Invalid pass time.')
  return store.transaction(() => {
    const current = policy(store)
    if (!current.enabled || current.state !== 'on') return { outcome: 'off', deleted: 0 } as const
    if (!actorIsLive(store, current.actorId, current.actorAccountId)) {
      store.run(
        `UPDATE job_event_retention SET enabled=0,state='paused',revision=revision+1,
         message='Paused because the administrator who confirmed it can no longer manage this server. Nothing was removed. Review and confirm again to resume.',
         last_pass_at=?,last_pass_deleted=0,last_pass_outcome='paused',last_pass_cutoff=NULL,updated_at=? WHERE id=1`,
        now,
        now,
      )
      store.run('DELETE FROM job_event_retention_previews WHERE confirmed_at IS NULL')
      return { outcome: 'paused', deleted: 0 } as const
    }
    const cutoff = now - current.retentionDays * DAY
    const deleted = Number(
      store.run(
        `DELETE FROM background_events WHERE rowid IN (
           SELECT rid FROM (${ranked(
             `WHERE j.state IN ${TERMINAL} AND j.lease_until<=?1
              AND EXISTS (SELECT 1 FROM background_events o WHERE o.job_id=j.id AND o.at<?2)
              AND (SELECT COUNT(*) FROM background_events c WHERE c.job_id=j.id)>?3`,
           )}) WHERE ${ELIGIBLE} ORDER BY at,rid LIMIT ?4)`,
        now,
        cutoff,
        current.keepPerJob,
        batch,
      ).changes,
    )
    const outcome: JobEventRetentionPassOutcome = deleted >= batch ? 'more' : 'complete'
    store.run(
      'UPDATE job_event_retention SET last_pass_at=?,last_pass_deleted=?,last_pass_outcome=?,last_pass_cutoff=?,total_deleted=total_deleted+? WHERE id=1',
      now,
      deleted,
      outcome,
      cutoff,
      deleted,
    )
    return { outcome, deleted }
  })
}

// ------------------------------------------------------------------- worker

type WorkerOptions = { startDelayMs?: number; passMs?: number; backlogMs?: number }
class JobEventRetentionWorker {
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private store: Store
  private options: Required<WorkerOptions>
  constructor(store: Store, options: WorkerOptions) {
    this.store = store
    this.options = {
      startDelayMs: options.startDelayMs ?? 60000,
      passMs: options.passMs ?? LIMITS.passMinutes * 60000,
      backlogMs: options.backlogMs ?? LIMITS.backlogMinutes * 60000,
    }
    store.disposers.add(() => this.stop())
    this.schedule(this.options.startDelayMs)
  }
  private schedule(delay: number) {
    if (this.stopped) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.tick(), delay)
    this.timer.unref?.()
  }
  private tick() {
    this.timer = undefined
    if (this.stopped || this.store.closed) return
    let delay = this.options.passMs
    try {
      // Synchronous: passes are serial within this process by construction.
      if (runJobEventRetentionPass(this.store).outcome === 'more') delay = this.options.backlogMs
    } catch (error) {
      console.error(
        'Lantern job event retention pass failed:',
        error instanceof Error ? error.name : 'Unknown error',
      )
    }
    this.schedule(delay)
  }
  wake() {
    this.schedule(0)
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    liveWorkers.delete(this)
  }
}
const workers = new WeakMap<Store, JobEventRetentionWorker>(),
  liveWorkers = new Set<JobEventRetentionWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const worker of liveWorkers) worker.stop()
    liveWorkers.clear()
  })

/** Call from startBackgroundJobs. Idempotent per store; a pass does nothing while off. */
export function startJobEventRetention(store: Store, options: WorkerOptions = {}) {
  ensureJobEventRetentionSchema(store)
  let worker = workers.get(store)
  if (!worker) {
    worker = new JobEventRetentionWorker(store, options)
    workers.set(store, worker)
    liveWorkers.add(worker)
  }
  return worker
}
export function wakeJobEventRetention(store: Store) {
  workers.get(store)?.wake()
}

// -------------------------------------------------------------------- route

export async function routeJobEventRetention(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, method, path, parse } = context
  const base = 'manage/job-event-retention'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  const parts = path.slice(base.length).split('/').filter(Boolean)
  if (!parts.length && method === 'GET')
    return { status: 200, body: jobEventRetentionStatus(store, current) }
  if (method === 'POST') {
    if (parts.length === 1 && parts[0] === 'previews') {
      const input = await parse(proposalSchema)
      return { status: 201, body: previewJobEventRetention(store, fresh(), input) }
    }
    if (
      parts.length === 3 &&
      parts[0] === 'previews' &&
      previewIdPattern.test(parts[1]) &&
      parts[2] === 'confirm'
    ) {
      const input = await parse(confirmSchema)
      return { status: 200, body: confirmJobEventRetention(store, fresh, parts[1], input) }
    }
    if (parts.length === 1 && parts[0] === 'disable') {
      await parse(emptySchema)
      return { status: 200, body: disableJobEventRetention(store, fresh) }
    }
  }
  return fail(404, 'Unknown job event retention endpoint.')
}
