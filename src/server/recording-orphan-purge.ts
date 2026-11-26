/**
 * Reviewed permanent removal of already staged recording orphan media
 * (docs/recording-orphan-purge.md). Off by default and separate from orphan
 * staging/recovery, recording hide/recovery, recording permanent removal and
 * library lifecycle; it never enables any of them or any automation.
 *
 * Order of one removal: unrestricted native administrator after the body; the
 * archive's exclusive `.owner` flock (held until every read, helper, output and
 * journal closed); exact stage-journal provenance, private identity, clocks and
 * content of each reviewed item; one positive lifecycle owner on every asset
 * scope and physical identity through the exact orphan ownership registry, with
 * a synchronous recheck of rights, review expiry, policy/dependency revisions,
 * references, protections and owners under its write lock; one short
 * transaction recording the immutable operation before any effect; then, per
 * item, an fsynced intent and the unchanged native `purge-v1` of that exact
 * private name through a fresh hold, the synchronous recheck immediately before
 * the permission, a verified closed report, a fresh observation, an fsynced
 * receipt and a truthful projection while exclusion is still held.
 *
 * No SQLite write transaction spans file I/O, a helper or an await. Nothing is
 * automatic, nothing is retried, nothing is moved or copied, and a lost or
 * unverifiable result stays unknown until an explicit reconciliation records
 * what the archive shows.
 */
import { z } from 'zod'
import { lstatSync, type BigIntStats } from 'node:fs'
import { opendir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  RECORDING_ORPHAN_PURGE_DISABLE_EXPLANATION,
  RECORDING_ORPHAN_PURGE_ENABLE_EXPLANATION,
  RECORDING_ORPHAN_PURGE_EXPLANATION,
  RECORDING_ORPHAN_PURGE_LIMITS as LIMITS,
  RECORDING_ORPHAN_PURGE_RECONCILE_EXPLANATION,
  RECORDING_ORPHAN_PURGE_REVIEW_MS,
  recordingOrphanPurgeItemReasonText,
  recordingOrphanPurgeReasonText,
  type RecordingOrphanPurgeCandidates,
  type RecordingOrphanPurgeCounts,
  type RecordingOrphanPurgeItem,
  type RecordingOrphanPurgeItemReason,
  type RecordingOrphanPurgeOperation,
  type RecordingOrphanPurgeOperationState,
  type RecordingOrphanPurgeOperations,
  type RecordingOrphanPurgeOutcome,
  type RecordingOrphanPurgePolicy,
  type RecordingOrphanPurgePolicyReceipt,
  type RecordingOrphanPurgePolicyReview,
  type RecordingOrphanPurgeReason,
  type RecordingOrphanPurgeReceipt,
  type RecordingOrphanPurgeReconcileReason,
  type RecordingOrphanPurgeReview,
  type RecordingOrphanPurgeSkipped,
  type RecordingOrphanPurgeStatus,
} from '../lib/recording-orphan-purge.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import {
  recordingLifecycleAdministrator,
  recordingLifecycleCutoverState,
  recordingLifecyclePolicy,
  storageFingerprint,
  type Fresh,
} from './recording-lifecycle.ts'
import { RecordingArchiveLock, RecordingArchiveLockError } from './recording-archive-lock.ts'
import {
  identitySchema,
  PurgeLayoutError,
  purgePaths,
  readPurgeStructure,
  type PurgePaths,
} from './recording-purge-fs.ts'
import { readOrphanJournal, type OrphanJournalItem } from './recording-orphan-journal.ts'
import { recordingOrphanMetadata, type OrphanMetadataOwner } from './recording-orphan-inventory.ts'
import {
  acquireRecordingOrphanOwner,
  ensureRecordingOrphanClaimSchema,
  settleRecordingOrphanOwners,
  type RecordingOrphanOwner,
} from './recording-orphan-ownership.ts'
import {
  recordingOrphanPolicy,
  recordingOrphanReconcileRequired,
  recordingOrphanStagingRevision,
} from './recording-orphan-workflow.ts'
import {
  isOrphanPurgeJournal,
  readOrphanPurgeJournal,
  type OrphanPurgeJournalState,
} from './recording-orphan-purge-journal.ts'
import {
  observeOrphanPurgeItem,
  OrphanPurgeArchive,
  OrphanPurgeInterrupted,
  OrphanPurgeNotStarted,
  type OrphanPurgeOutcome,
  type OrphanPurgePlan,
  type OrphanPurgeResult,
  type SlotClock,
} from './recording-orphan-purge-filesystem.ts'

const HEX32 = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const DAY = 86400 * 1000
const SCHEMA_VERSION = '1'
const OUTCOMES: RecordingOrphanPurgeOutcome[] = ['pending', 'removed', 'retained', 'unknown']
const STATES: RecordingOrphanPurgeOperationState[] = [
  'running',
  'complete',
  'partial',
  'not-removed',
  'unknown',
  'interrupted',
]

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
export const recordingOrphanPurgeSchemaExists = (store: Store) =>
  has(store, 'recording_orphan_purge_policy')
const ready = new WeakSet<Store>()
const IMMUTABLE = [
  'recording_orphan_purge_policy_events',
  'recording_orphan_purge_operations',
  'recording_orphan_purge_items',
  'recording_orphan_purge_audit',
]
function schemaVersion(store: Store) {
  const version = store.one(
    "SELECT value FROM settings WHERE key='recording_orphan_purge_schema'",
  )?.value
  if (version !== undefined && version !== SCHEMA_VERSION)
    fail(
      503,
      'Orphan media removal data was written by a different Lantern version. Nothing was changed.',
    )
}
/** Only explicit reviewed actions initialize this, outside other transactions. */
export function ensureRecordingOrphanPurgeSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Orphan media removal must be initialized before this transaction.')
  schemaVersion(store)
  ensureRecordingOrphanClaimSchema(store)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      window_days INTEGER NOT NULL CHECK(window_days BETWEEN 1 AND 365),
      profile_id TEXT, account_id TEXT, storage TEXT, staging_revision INTEGER,
      reason TEXT, updated_at INTEGER
    );
    INSERT OR IGNORE INTO recording_orphan_purge_policy(id,state,revision,window_days)
      VALUES ('recordings','off',0,${LIMITS.windowDays.default});
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, profile_id TEXT,
      account_id TEXT, state TEXT NOT NULL, window_days INTEGER NOT NULL, reason TEXT,
      at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      window_days INTEGER NOT NULL, staging_revision INTEGER, digest TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
      applied_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('purge','reconcile')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, stage_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
      operation_id TEXT
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_operations (
      id TEXT PRIMARY KEY, stage_operation_id TEXT NOT NULL,
      adopted INTEGER NOT NULL CHECK(adopted IN (0,1)), review_id TEXT NOT NULL,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_items (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_purge_operations(id),
      ordinal INTEGER NOT NULL, hash TEXT NOT NULL, owner TEXT NOT NULL, item TEXT NOT NULL,
      identity TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );
    CREATE INDEX IF NOT EXISTS recording_orphan_purge_items_source
      ON recording_orphan_purge_items(owner,hash);
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_progress (
      operation_id TEXT PRIMARY KEY REFERENCES recording_orphan_purge_operations(id),
      state TEXT NOT NULL CHECK(state IN ('running','complete','partial','not-removed','unknown','interrupted')),
      verified INTEGER NOT NULL CHECK(verified IN (0,1)), updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_outcomes (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_purge_operations(id), hash TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','removed','retained','unknown')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );
    CREATE TRIGGER IF NOT EXISTS recording_orphan_purge_outcomes_final
      BEFORE UPDATE OF outcome ON recording_orphan_purge_outcomes
      WHEN OLD.outcome<>'pending' AND NEW.outcome<>OLD.outcome
      BEGIN SELECT RAISE(ABORT,'An orphan media removal outcome is final.'); END;
    CREATE TABLE IF NOT EXISTS recording_orphan_purge_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      profile_id TEXT, account_id TEXT, detail TEXT
    );
    INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_orphan_purge_schema','${SCHEMA_VERSION}');
  `)
    for (const table of IMMUTABLE)
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Orphan media removal evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline in operations.ts so the offline CLI imports
 * no runtime module. Removal turns off, unconfirmed reviews are forgotten,
 * running operations become interrupted, every operation needs a fresh
 * observation and the archive needs a reviewed reconciliation (which also
 * adopts journals this backup does not know). Receipts, audit and immutable
 * effect evidence stay. No byte action.
 */
export const RECORDING_ORPHAN_PURGE_RESTORE_SQL = [
  'DELETE FROM recording_orphan_purge_policy_previews WHERE confirmed_at IS NULL',
  'DELETE FROM recording_orphan_purge_reviews WHERE confirmed_at IS NULL',
  "INSERT INTO recording_orphan_purge_policy_events(id,revision,action,profile_id,account_id,state,window_days,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off',window_days,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_orphan_purge_policy WHERE state<>'off'",
  "UPDATE recording_orphan_purge_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
  "UPDATE recording_orphan_purge_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
  'UPDATE recording_orphan_purge_progress SET verified=0',
]
/** Applied to every restored database with recordings, even before this feature existed. */
export const RECORDING_ORPHAN_PURGE_RESTORED_MARKER_SQL =
  "INSERT INTO settings(key,value) VALUES ('recording_orphan_purge_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value"

// ------------------------------------------------------- test-only hooks

type Hooks = {
  /** Async crash/race injection at a named boundary. */
  point?: (name: string, detail: { operation: string; hash?: string }) => void | Promise<void>
  /** Synchronous injection inside the guard immediately before a native permission. */
  checked?: (phase: 'review' | 'committed', detail: { operation: string }) => void
  replyWaitMs?: number
}
const hooks = new WeakMap<Store, Hooks>()
export const setRecordingOrphanPurgeTestHooks = (store: Store, value: Hooks) =>
  hooks.set(store, value)
const now = () => Date.now()
const point = async (store: Store, name: string, operation: string, hash?: string) => {
  await hooks.get(store)?.point?.(name, { operation, hash })
}

// ------------------------------------------------------------- authority

const administrator = (store: Store, fresh: Fresh) => recordingLifecycleAdministrator(store, fresh)
/** The same unrestricted-administrator rule, for a stored actor. */
function eligible(store: Store, profileId: string | null, accountId: string | null) {
  if (!profileId || !accountId || accountId === 'demo-household') return false
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,
       a.can_record account_can_record,a.is_admin account_admin
     FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0`,
    profileId,
    accountId,
  )
  return !!row && !!row.is_manager && !!row.account_admin && profileDto(row).ageLimit === null
}

// ---------------------------------------------------------------- policy

const policyRow = (store: Store) =>
  store.one("SELECT * FROM recording_orphan_purge_policy WHERE id='recordings'") ??
  fail(503, 'Orphan media removal settings are unavailable.')
const policyDto = (row: Row | null): RecordingOrphanPurgePolicy => ({
  state: row?.state ?? 'off',
  revision: row?.revision ?? 0,
  windowDays: row?.window_days ?? LIMITS.windowDays.default,
  changedAt: row?.updated_at ?? null,
  reason: row?.reason ?? null,
})
function policyEvent(
  store: Store,
  revision: number,
  action: string,
  state: string,
  windowDays: number,
  actor: { id: string | null; accountId: string | null },
  reason: string | null,
) {
  store.run(
    'INSERT INTO recording_orphan_purge_policy_events VALUES (?,?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    actor.id,
    actor.accountId,
    state,
    windowDays,
    reason,
    now(),
  )
}
const lifecycleRowActive = (store: Store) =>
  has(store, 'recording_lifecycle_policy') &&
  ['active', 'draining'].includes(
    store.one("SELECT state FROM recording_lifecycle_policy WHERE id='recordings'")?.state,
  )
/** Hide/recovery on with strict viewer admission complete in this process. Synchronous. */
function lifecycleActive(store: Store) {
  if (!has(store, 'recording_lifecycle_policy')) return null
  const row = store.one(
    "SELECT state,revision FROM recording_lifecycle_policy WHERE id='recordings'",
  )
  return row?.state === 'active' && recordingLifecycleCutoverState(store) === 'complete'
    ? (row.revision as number)
    : null
}
/** Persistent dependency loss pauses; nothing ever reactivates on its own. */
function pauseReason(store: Store, row: Row): string | null {
  if (!eligible(store, row.profile_id, row.account_id)) return 'administrator-changed'
  if (row.storage !== storageFingerprint(store) || !store.options.recordingsRoot)
    return 'storage-changed'
  if (recordingOrphanStagingRevision(store) !== row.staging_revision) return 'staging-changed'
  if (!lifecycleRowActive(store)) return 'lifecycle-changed'
  return null
}
type ObservedPause = { revision: number; reason: string }
/** Rollback and dependency recovery cannot erase a loss this revision observed. */
const observedPauses = new WeakMap<Store, ObservedPause>()
function observedReason(store: Store, row: Row) {
  const observed = observedPauses.get(store)
  const reason =
    observed && observed.revision === row.revision ? observed.reason : pauseReason(store, row)
  if (
    reason &&
    row.state === 'active' &&
    (!observed || observed.revision !== row.revision || observed.reason !== reason)
  )
    observedPauses.set(store, { revision: row.revision, reason })
  return reason
}
function pauseIfOrphaned(store: Store) {
  if (store.closed || !recordingOrphanPurgeSchemaExists(store)) return
  const row = policyRow(store)
  if (row.state !== 'active' || !observedReason(store, row)) {
    observedPauses.delete(store)
    return
  }
  const observed = observedPauses.get(store)!
  // The refusing caller unwinds first; a failed pause write keeps the
  // observation, and a newer reviewed revision is never paused.
  if (store.db.isTransaction) return
  store.transaction(() => {
    const current = policyRow(store)
    if (current.state !== 'active' || current.revision !== observed.revision) return
    store.run(
      "UPDATE recording_orphan_purge_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='recordings'",
      current.revision + 1,
      observed.reason,
      now(),
    )
    policyEvent(
      store,
      current.revision + 1,
      'paused',
      'paused',
      current.window_days,
      { id: null, accountId: null },
      observed.reason,
    )
  })
  if (observedPauses.get(store) === observed) observedPauses.delete(store)
}
const settle = (store: Store) => {
  // Follows (never enables) strict viewer cutover and staging's own pause.
  recordingLifecyclePolicy(store)
  recordingOrphanPolicy(store)
  pauseIfOrphaned(store)
}
export function recordingOrphanPurgePolicy(store: Store): RecordingOrphanPurgePolicy {
  if (!recordingOrphanPurgeSchemaExists(store)) return policyDto(null)
  pauseIfOrphaned(store)
  return policyDto(policyRow(store))
}
const purgeRestored = (store: Store) =>
  !!store.one("SELECT 1 FROM settings WHERE key='recording_purge_restored'")
const removalRestored = (store: Store) =>
  !!store.one("SELECT 1 FROM settings WHERE key='recording_orphan_purge_restored'")

function knownArchive(store: Store): string | null {
  const value = store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value
  return typeof value === 'string' && HEX32.test(value) ? value : null
}
/** Archive facts every removal and every policy activation needs. Synchronous. */
function archiveReasons(store: Store): RecordingOrphanPurgeReason[] {
  const reasons: RecordingOrphanPurgeReason[] = []
  if (!store.options.recordingsRoot || !knownArchive(store)) reasons.push('storage-unconfigured')
  if (recordingOrphanReconcileRequired(store)) reasons.push('orphan-reconcile-required')
  if (reconcileReasons(store).length) reasons.push('reconcile-required')
  if (purgeRestored(store)) reasons.push('removal-reconcile-required')
  return reasons
}
/** Dependencies only (never enabled here): staging and hide/recovery with strict admission. */
function dependencyReasons(store: Store): RecordingOrphanPurgeReason[] {
  const reasons: RecordingOrphanPurgeReason[] = []
  if (recordingOrphanStagingRevision(store) === null) reasons.push('staging-off')
  if (!lifecycleRowActive(store)) reasons.push('lifecycle-off')
  else if (lifecycleActive(store) === null) reasons.push('server-draining')
  return reasons
}
function removalReasons(store: Store): RecordingOrphanPurgeReason[] {
  const reasons: RecordingOrphanPurgeReason[] = []
  if (!recordingOrphanPurgeSchemaExists(store)) reasons.push('policy-off')
  else {
    const row = policyRow(store)
    if (row.state === 'off') reasons.push('policy-off')
    else if (row.state === 'paused' || observedReason(store, row)) reasons.push('policy-paused')
  }
  return [...reasons, ...dependencyReasons(store), ...archiveReasons(store)]
}
const policyFacts = (store: Store) => {
  const row = policyRow(store)
  return {
    revision: row.revision as number,
    windowDays: row.window_days as number,
    staging: recordingOrphanStagingRevision(store) ?? -1,
    lifecycle: lifecycleActive(store) ?? -1,
    storage: storageFingerprint(store),
  }
}
const refusal = (reasons: RecordingOrphanPurgeReason[]) =>
  `${[...new Set(reasons)].map((r) => recordingOrphanPurgeReasonText[r]).join(' ')} Nothing was changed.`

const policyPreviewSchema = z
  .object({
    action: z.enum(['enable', 'disable']),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    windowDays: z
      .number()
      .int()
      .min(LIMITS.windowDays.minimum)
      .max(LIMITS.windowDays.maximum)
      .optional(),
  })
  .strict()
  .refine((v) => v.action === 'enable' || v.windowDays === undefined)
const confirmSchema = z
  .object({ digest: z.string().regex(HEX64), acknowledge: z.literal(true) })
  .strict()
const note = z.string().max(LIMITS.note).optional()
const purgePreviewSchema = z
  .object({
    operationId: z.string().regex(HEX32),
    hashes: z
      .array(z.string().regex(HEX64))
      .min(1)
      .max(LIMITS.assets)
      .refine((h) => new Set(h).size === h.length),
    note,
  })
  .strict()
const reconcilePreviewSchema = z.object({ note }).strict()
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  // Bound decoded children before validation can visit an attacker-sized array.
  if (
    value &&
    typeof value === 'object' &&
    Array.isArray((value as { hashes?: unknown }).hashes) &&
    (value as { hashes: unknown[] }).hashes.length > LIMITS.assets
  )
    fail(400, 'Choose 1 to 8 distinct private media ids of one staging.')
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the orphan media removal fields.')
}
function pendingReviews(store: Store, profile: string, at: number) {
  store.run(
    'DELETE FROM recording_orphan_purge_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    at,
  )
  store.run(
    'DELETE FROM recording_orphan_purge_reviews WHERE confirmed_at IS NULL AND expires_at<=?',
    at,
  )
  const n =
    store.one(
      'SELECT COUNT(*) n FROM recording_orphan_purge_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n +
    store.one(
      'SELECT COUNT(*) n FROM recording_orphan_purge_reviews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing removal review before creating another.')
}
const policyReviewDto = (row: Row): RecordingOrphanPurgePolicyReview => ({
  id: row.id,
  action: row.action,
  revision: row.revision,
  windowDays: row.window_days,
  digest: row.digest,
  expiresAt: row.expires_at,
  explanation:
    row.action === 'enable'
      ? `${RECORDING_ORPHAN_PURGE_ENABLE_EXPLANATION} Recovery window: ${row.window_days} day${row.window_days === 1 ? '' : 's'} after staging.`
      : RECORDING_ORPHAN_PURGE_DISABLE_EXPLANATION,
})
/** Turning on requires every removal dependency and a clean archive. */
const enableRefusals = (store: Store) => [...dependencyReasons(store), ...archiveReasons(store)]

export function previewRecordingOrphanPurgePolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingOrphanPurgePolicyReview {
  administrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  ensureRecordingOrphanPurgeSchema(store)
  settle(store)
  return store.transaction(() => {
    const actor = administrator(store, fresh),
      row = policyRow(store),
      at = now()
    if (row.revision !== value.expectedRevision)
      fail(409, 'Removal settings changed. Review the current state again.')
    if (value.action === 'enable') {
      if (row.state === 'active') fail(409, 'Permanent removal is already on.')
      const reasons = enableRefusals(store)
      if (reasons.length) fail(409, `Permanent removal cannot be turned on. ${refusal(reasons)}`)
    } else if (row.state === 'off') fail(409, 'Permanent removal is already off.')
    pendingReviews(store, actor.id, at)
    const key = id()
    const windowDays =
      value.action === 'enable'
        ? (value.windowDays ?? LIMITS.windowDays.default)
        : (row.window_days as number)
    const staging = recordingOrphanStagingRevision(store)
    store.run(
      'INSERT INTO recording_orphan_purge_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      windowDays,
      staging,
      digest(
        JSON.stringify({
          key,
          actor: actor.id,
          account: actor.accountId,
          action: value.action,
          revision: row.revision,
          windowDays,
          staging,
          lifecycle: lifecycleActive(store),
          storage: storageFingerprint(store),
          archive: knownArchive(store),
          at,
        }),
      ),
      at,
      at + RECORDING_ORPHAN_PURGE_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(
      store.one('SELECT * FROM recording_orphan_purge_policy_previews WHERE id=?', key)!,
    )
  })
}

export function confirmRecordingOrphanPurgePolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): RecordingOrphanPurgePolicyReceipt {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingOrphanPurgeSchemaExists(store)) fail(404, 'This settings review is unavailable.')
  ensureRecordingOrphanPurgeSchema(store)
  settle(store)
  const applied = store.transaction(() => {
    const actor = administrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM recording_orphan_purge_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This settings review is unavailable.')
    if (preview.digest !== value.digest) fail(409, 'This settings review changed. Review again.')
    if (preview.confirmed_at !== null)
      return { action: preview.action, revision: preview.applied_revision, replayed: true }
    if (preview.expires_at <= now()) fail(409, 'This settings review expired. Review again.')
    const row = policyRow(store)
    if (row.revision !== preview.revision)
      fail(409, 'Removal settings changed after this review. Review again.')
    if (preview.action === 'enable') {
      if (row.state === 'active') fail(409, 'Permanent removal is already on.')
      const reasons = enableRefusals(store)
      if (reasons.length) fail(409, `Permanent removal cannot be turned on. ${refusal(reasons)}`)
      if (recordingOrphanStagingRevision(store) !== preview.staging_revision)
        fail(409, 'Orphan staging changed after this review. Review again.')
    } else if (row.state === 'off') fail(409, 'Permanent removal is already off.')
    const revision = row.revision + 1,
      state = preview.action === 'enable' ? 'active' : 'off'
    store.run(
      "UPDATE recording_orphan_purge_policy SET state=?,revision=?,window_days=?,profile_id=?,account_id=?,storage=?,staging_revision=?,reason=?,updated_at=? WHERE id='recordings'",
      state,
      revision,
      preview.window_days,
      actor.id,
      actor.accountId,
      storageFingerprint(store),
      recordingOrphanStagingRevision(store),
      preview.action,
      now(),
    )
    policyEvent(store, revision, preview.action, state, preview.window_days, actor, preview.action)
    store.run(
      'UPDATE recording_orphan_purge_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
      now(),
      revision,
      preview.id,
    )
    return {
      action: preview.action as 'enable' | 'disable',
      revision: revision as number,
      replayed: false,
    }
  })
  const policy = recordingOrphanPurgePolicy(store)
  administrator(store, fresh)
  return {
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: policy.revision !== applied.revision,
    policy,
  }
}

// ---------------------------------------------------------- local runs

const running = new WeakMap<Store, Map<string, Promise<void>>>()
const localRuns = (store: Store) => {
  let map = running.get(store)
  if (!map) running.set(store, (map = new Map()))
  return map
}
/** Resolves once every removal running in this process has settled. */
export async function recordingOrphanPurgeIdle(store: Store) {
  while (localRuns(store).size) await Promise.allSettled([...localRuns(store).values()])
}
function interruptedOperations(store: Store, limit = LIMITS.reconcile + 1) {
  if (!has(store, 'recording_orphan_purge_progress')) return []
  const local = localRuns(store)
  return store
    .all(
      "SELECT operation_id FROM recording_orphan_purge_progress WHERE state IN ('running','interrupted') ORDER BY updated_at,operation_id LIMIT ?",
      limit + local.size,
    )
    .map((r) => r.operation_id as string)
    .filter((op) => !local.has(op))
    .slice(0, limit)
}
function unverifiedOperations(store: Store, limit = LIMITS.reconcile + 1) {
  if (!has(store, 'recording_orphan_purge_progress')) return []
  return store
    .all(
      "SELECT operation_id FROM recording_orphan_purge_progress WHERE verified=0 AND state NOT IN ('running','interrupted') ORDER BY updated_at,operation_id LIMIT ?",
      limit,
    )
    .map((r) => r.operation_id as string)
}
/** Removal owners still present whose operation is not running here (bounded page). */
function staleOwners(store: Store) {
  if (!has(store, 'recording_orphan_claims') || !has(store, 'media_claims')) return []
  const local = localRuns(store)
  // Every removal owner, also one whose operation was never recorded (a crash
  // between acquisition and commit): its plan is immutable evidence.
  return store
    .all(
      `SELECT k.operation,c.lease_until FROM recording_orphan_claims k
       JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
       WHERE (CASE WHEN json_valid(k.plan) THEN json_extract(k.plan,'$.action') END)='purge'
       ORDER BY k.at,k.claim_id LIMIT ?`,
      LIMITS.reconcile + 1 + local.size,
    )
    .filter((r) => !local.has(r.operation))
}
function reconcileReasons(store: Store): RecordingOrphanPurgeReconcileReason[] {
  const reasons: RecordingOrphanPurgeReconcileReason[] = []
  if (removalRestored(store)) reasons.push('restored')
  if (interruptedOperations(store, 1).length) reasons.push('interrupted')
  if (unverifiedOperations(store, 1).length) reasons.push('unverified')
  if (staleOwners(store).length) reasons.push('owners')
  return reasons
}

export function recordingOrphanPurgeStatus(store: Store, fresh: Fresh): RecordingOrphanPurgeStatus {
  administrator(store, fresh)
  if (recordingOrphanPurgeSchemaExists(store)) schemaVersion(store)
  settle(store)
  const policy = recordingOrphanPurgePolicy(store)
  const reasons = reconcileReasons(store)
  const dto: RecordingOrphanPurgeStatus = {
    policy,
    stagingActive: recordingOrphanStagingRevision(store) !== null,
    lifecycleActive: lifecycleActive(store) !== null,
    configured: !!store.options.recordingsRoot,
    reasons: removalReasons(store),
    reconcile: { required: reasons.length > 0, reasons },
    enableExplanation: RECORDING_ORPHAN_PURGE_ENABLE_EXPLANATION,
    disableExplanation: RECORDING_ORPHAN_PURGE_DISABLE_EXPLANATION,
  }
  administrator(store, fresh)
  return dto
}

// ------------------------------------------------------- operation facts

const operationRow = (store: Store, operation: string) =>
  has(store, 'recording_orphan_purge_operations')
    ? store.one('SELECT * FROM recording_orphan_purge_operations WHERE id=?', operation)
    : undefined
const itemRows = (store: Store, operation: string) =>
  store.all(
    'SELECT * FROM recording_orphan_purge_items WHERE operation_id=? ORDER BY ordinal',
    operation,
  )
const outcomeRow = (store: Store, operation: string, hash: string) =>
  store.one(
    'SELECT * FROM recording_orphan_purge_outcomes WHERE operation_id=? AND hash=?',
    operation,
    hash,
  )
const journalItem = (row: Row): OrphanJournalItem => ({
  hash: row.hash,
  owner: row.owner,
  item: row.item,
  identity: identitySchema.parse(JSON.parse(row.identity)),
})
const stageRow = (store: Store, stage: string) =>
  has(store, 'recording_orphan_operations')
    ? store.one("SELECT * FROM recording_orphan_operations WHERE id=? AND action='stage'", stage)
    : undefined
/** A staging item still private with its stage receipt and no unsettled orphan work. */
function stagePrivate(store: Store, stage: string, hash: string) {
  return !!store.one(
    `SELECT 1 FROM recording_orphan_outcomes o JOIN recording_orphan_progress p
       ON p.operation_id=o.operation_id
     WHERE o.operation_id=? AND o.hash=? AND o.outcome='staged' AND o.location IN ('private','both')
       AND p.state NOT IN ('running','interrupted') AND p.verified=1 LIMIT 1`,
    stage,
    hash,
  )
}
/** Orphan staging/recovery recoverability of the item, from database facts. */
function stageRecoverable(store: Store, stage: string, hash: string) {
  if (!stagePrivate(store, stage, hash) || purgeHolds(store, stage, hash)) return false
  if (
    store.one(
      `SELECT 1 FROM recording_orphan_claims k JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
       WHERE k.operation=? LIMIT 1`,
      stage,
    )
  )
    return false
  return !store.one(
    `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_outcomes o ON o.operation_id=r.id
     WHERE r.from_operation_id=? AND o.hash=? AND o.outcome='matching' LIMIT 1`,
    stage,
    hash,
  )
}
/** A removal of this exact private item is running, unsettled, unknown or done. */
function purgeHolds(store: Store, stage: string, hash: string, except?: string) {
  if (!has(store, 'recording_orphan_purge_items')) return false
  return !!store.one(
    `SELECT 1 FROM recording_orphan_purge_items i INDEXED BY recording_orphan_purge_items_source
     JOIN recording_orphan_purge_progress p ON p.operation_id=i.operation_id
     JOIN recording_orphan_purge_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
     WHERE i.owner=? AND i.hash=? AND i.operation_id IS NOT ?
       AND (p.state IN ('running','interrupted') OR p.verified=0
            OR o.outcome IN ('pending','unknown','removed'))
     LIMIT 1`,
    stage,
    hash,
    except ?? null,
  )
}
function overall(outcomes: string[]): RecordingOrphanPurgeOperationState {
  if (outcomes.some((o) => o === 'unknown' || o === 'pending')) return 'unknown'
  const removed = outcomes.filter((o) => o === 'removed').length
  return removed === outcomes.length ? 'complete' : removed === 0 ? 'not-removed' : 'partial'
}
function operationDto(store: Store, row: Row): RecordingOrphanPurgeOperation {
  const progress = store.one(
    'SELECT state FROM recording_orphan_purge_progress WHERE operation_id=?',
    row.id,
  )?.state
  const state = (
    STATES.includes(progress) ? progress : 'interrupted'
  ) as RecordingOrphanPurgeOperationState
  const counts: RecordingOrphanPurgeCounts = {
    items: 0,
    removed: 0,
    retained: 0,
    unknown: 0,
    removedBytes: 0,
    keptBytes: 0,
  }
  const settledHere = !['running', 'interrupted'].includes(state) && !localRuns(store).has(row.id)
  const items: RecordingOrphanPurgeItem[] = itemRows(store, row.id).map((i) => {
    const o = outcomeRow(store, row.id, i.hash)
    const outcome = (
      OUTCOMES.includes(o?.outcome) ? o!.outcome : 'unknown'
    ) as RecordingOrphanPurgeOutcome
    counts.items++
    if (outcome === 'removed') {
      counts.removed++
      counts.removedBytes += i.bytes
    } else {
      if (outcome === 'retained') counts.retained++
      else counts.unknown++
      counts.keptBytes += i.bytes
    }
    return {
      hash: i.hash,
      bytes: i.bytes,
      outcome,
      recoverable:
        settledHere &&
        outcome === 'retained' &&
        has(store, 'recording_orphan_outcomes') &&
        stageRecoverable(store, row.stage_operation_id, i.hash),
    }
  })
  return {
    id: row.id,
    stageOperationId: row.stage_operation_id,
    adopted: !!row.adopted,
    createdAt: row.created_at,
    note: row.note,
    state,
    active: localRuns(store).has(row.id),
    items,
    counts,
    canRecover: items.some((i) => i.recoverable),
  }
}
function receipt(
  store: Store,
  operation: string | null,
  replayed: boolean,
  reconciled: number | null = null,
): RecordingOrphanPurgeReceipt {
  const row = operation ? operationRow(store, operation) : null
  if (operation && !row) fail(503, 'This receipt is unavailable.')
  return { operation: row ? operationDto(store, row) : null, reconciled, replayed }
}
export function recordingOrphanPurgeOperation(store: Store, fresh: Fresh, operation: string) {
  administrator(store, fresh)
  if (!HEX32.test(operation)) fail(404, 'This operation is unavailable.')
  const row = operationRow(store, operation) ?? fail(404, 'This operation is unavailable.')
  const dto = operationDto(store, row)
  administrator(store, fresh)
  return dto
}
export function recordingOrphanPurgeOperations(
  store: Store,
  fresh: Fresh,
): RecordingOrphanPurgeOperations {
  administrator(store, fresh)
  if (!has(store, 'recording_orphan_purge_operations')) return { operations: [], more: false }
  const rows = store.all(
    'SELECT * FROM recording_orphan_purge_operations ORDER BY created_at DESC,id DESC LIMIT ?',
    LIMITS.operations + 1,
  )
  const dto = {
    operations: rows.slice(0, LIMITS.operations).map((r) => operationDto(store, r)),
    more: rows.length > LIMITS.operations,
  }
  administrator(store, fresh)
  return dto
}
/**
 * Advisory selection list from database facts only (newest staging operations
 * with confirmed private items). A review re-establishes every fact itself.
 */
export function recordingOrphanPurgeCandidates(
  store: Store,
  fresh: Fresh,
): RecordingOrphanPurgeCandidates {
  administrator(store, fresh)
  if (!has(store, 'recording_orphan_operations') || !has(store, 'recording_orphan_outcomes'))
    return { stagings: [], more: false }
  const window = recordingOrphanPurgeSchemaExists(store)
    ? (policyRow(store).window_days as number)
    : null
  const rows = store.all(
    `SELECT r.* FROM recording_orphan_operations r WHERE r.action='stage' AND EXISTS
       (SELECT 1 FROM recording_orphan_outcomes o WHERE o.operation_id=r.id
        AND o.outcome='staged' AND o.location IN ('private','both'))
     ORDER BY r.created_at DESC,r.id DESC LIMIT ?`,
    LIMITS.candidates + 1,
  )
  const stagings = rows.slice(0, LIMITS.candidates).map((r) => ({
    operationId: r.id as string,
    createdAt: r.created_at as number,
    items: store
      .all(
        'SELECT * FROM recording_orphan_operation_items WHERE operation_id=? ORDER BY ordinal',
        r.id,
      )
      .filter((i) => stagePrivate(store, r.id, i.hash) && !purgeHolds(store, r.id, i.hash))
      .map((i) => ({
        hash: i.hash as string,
        bytes: i.bytes as number,
        stagedAt: r.created_at as number,
        eligibleAt: window === null ? null : (r.created_at as number) + window * DAY,
      })),
  }))
  const dto = {
    stagings: stagings.filter((s) => s.items.length),
    more: rows.length > LIMITS.candidates,
  }
  administrator(store, fresh)
  return dto
}

// ------------------------------------------------------ archive evidence

const archiveIdentity = (store: Store): string =>
  knownArchive(store) ?? fail(503, 'Recording archive identity is unavailable.')
const root = (store: Store) =>
  store.options.recordingsRoot
    ? resolve(store.options.recordingsRoot)
    : fail(409, refusal(['storage-unconfigured']))
const helperPath = (store: Store) =>
  store.options.mediaFilesystemHelper || '/usr/local/libexec/lantern-media-fs'
const busy = () =>
  fail(
    409,
    'The recording archive is being backed up or maintained, or an earlier media helper is still running. Try again after it finishes. Nothing was changed.',
  )
const asHttp = (error: unknown): never => {
  if (error instanceof RecordingArchiveLockError)
    error.code === 'busy' ? busy() : fail(503, error.message)
  if (error instanceof PurgeLayoutError) fail(503, error.message)
  throw error
}
function openArchive(store: Store, check: () => void) {
  return OrphanPurgeArchive.open(root(store), archiveIdentity(store), {
    helper: helperPath(store),
    signal: store.lifecycle.signal,
    check,
  }).catch(asHttp)
}
const sameClock = (s: BigIntStats, c: SlotClock) =>
  s.isFile() &&
  !s.isSymbolicLink() &&
  s.nlink === 1n &&
  String(s.dev) === c.device &&
  String(s.ino) === c.inode &&
  String(s.size) === c.size &&
  String(s.mtimeNs) === c.mtime &&
  String(s.ctimeNs) === c.ctime &&
  String(s.birthtimeNs) === c.birth
function lstatNow(path: string) {
  try {
    return lstatSync(path, { bigint: true })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw error
  }
}
const slotName = (paths: PurgePaths, item: { owner: string; item: string }) =>
  join(paths.items, item.owner, item.item, 'main')
/**
 * Recording removal evidence (including retained and in-use leftovers of a
 * removal adopted after a restore) is never relabelled as orphan media. The
 * same additive lookup index as orphan staging, created only by explicit actions.
 */
const PURGE_HASH_INDEX = 'recording_orphan_purge_asset_hash'
function ensurePurgeEvidenceIndex(store: Store) {
  if (has(store, 'recording_purge_assets') && !store.db.isTransaction)
    store.db.exec(
      `CREATE INDEX IF NOT EXISTS ${PURGE_HASH_INDEX} ON recording_purge_assets(hash,operation_id)`,
    )
}
function removalEvidence(store: Store, hash: string): RecordingOrphanPurgeItemReason | null {
  if (!has(store, 'recording_purge_assets')) return null
  if (!store.one("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?", PURGE_HASH_INDEX))
    return 'indexes-unavailable'
  return store.one(
    `SELECT 1 FROM recording_purge_assets INDEXED BY ${PURGE_HASH_INDEX} WHERE hash=? LIMIT 1`,
    hash,
  )
    ? 'managed-lifecycle'
    : null
}
/** Unsettled orphan staging/recovery work on this media (including the source staging). */
function orphanUnsettled(store: Store, hash: string) {
  return !!store.one(
    `SELECT 1 FROM recording_orphan_operation_items i
     JOIN recording_orphan_progress p ON p.operation_id=i.operation_id
     JOIN recording_orphan_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
     WHERE i.hash=? AND (p.state IN ('running','interrupted') OR p.verified=0
       OR o.outcome IN ('pending','unknown'))
     LIMIT 1`,
    hash,
  )
}
const METADATA_REASONS: RecordingOrphanPurgeItemReason[] = [
  'referenced',
  'purged-reference',
  'reference-unknown',
  'indexes-unavailable',
  'claim-unknown',
  'claim-budget',
  'owned',
  'publication-pending',
  'claim-age',
  'restore-required',
  'managed-lifecycle',
]
/** Clock and recovery window facts of the exact private slot. */
function windowReason(
  s: { birthtimeNs: bigint; ctimeNs: bigint; mtimeNs: bigint },
  stagedAt: number,
  windowDays: number,
  at: number,
): RecordingOrphanPurgeItemReason | null {
  if (s.birthtimeNs <= 0n || s.ctimeNs <= 0n || s.mtimeNs <= 0n) return 'clock-unknown'
  const latest = [s.birthtimeNs, s.ctimeNs, s.mtimeNs].reduce((a, b) => (a > b ? a : b))
  if (latest >= BigInt(at + 1) * 1000000n || stagedAt > at) return 'clock-unknown'
  // The staging move changed the inode's ctime; both it and the staging's own
  // record must be older than the whole recovery window.
  const limit = at - windowDays * DAY
  if (s.ctimeNs >= BigInt(limit) * 1000000n || stagedAt >= limit) return 'window'
  return null
}
/**
 * Synchronous protection facts for one exact private item (stat metadata, never
 * bytes). Missing indexes, history or proof is unknown, never unreferenced.
 */
function itemFence(
  store: Store,
  stage: string,
  hash: string,
  slot: BigIntStats,
  stagedAt: number,
  windowDays: number,
  at: number,
  owner?: OrphanMetadataOwner,
  except?: string,
): RecordingOrphanPurgeItemReason | null {
  if (!stageRow(store, stage) || !stagePrivate(store, stage, hash)) return 'not-staged'
  const clock = windowReason(slot, stagedAt, windowDays, at)
  if (clock) return clock
  if (orphanUnsettled(store, hash)) return 'orphan-pending'
  if (
    store.one(
      `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_outcomes o ON o.operation_id=r.id
       JOIN recording_orphan_progress p ON p.operation_id=r.id
       WHERE r.from_operation_id=? AND o.hash=? AND (p.state IN ('running','interrupted') OR p.verified=0 OR o.outcome IN ('pending','unknown'))
       LIMIT 1`,
      stage,
      hash,
    )
  )
    return 'orphan-pending'
  // The staging's own owner must be settled (a surviving helper may still act).
  if (
    store.one(
      `SELECT 1 FROM recording_orphan_claims k JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
       WHERE k.operation=? LIMIT 1`,
      stage,
    )
  )
    return 'orphan-pending'
  if (purgeHolds(store, stage, hash, except)) return 'purge-pending'
  const managed = removalEvidence(store, hash)
  if (managed) return managed
  const meta = recordingOrphanMetadata(store.db, hash, slot, at, owner)
  if (!meta) return null
  return METADATA_REASONS.includes(meta.reason as RecordingOrphanPurgeItemReason)
    ? (meta.reason as RecordingOrphanPurgeItemReason)
    : 'reference-unknown'
}

// --------------------------------------------------------------- reviews

type PurgeEvidence = {
  item: OrphanJournalItem
  clock: SlotClock
  bytes: number
  stagedAt: number
  publishedCopy: boolean
}
type PurgeSnapshot = {
  kind: 'purge'
  stage: string
  items: PurgeEvidence[]
  skipped: RecordingOrphanPurgeSkipped[]
  policy: ReturnType<typeof policyFacts>
}
type Observed = OrphanJournalItem & { outcome: OrphanPurgeOutcome }
type ReconcileSnapshot = {
  kind: 'reconcile'
  restored: boolean
  adopt: {
    operation: string
    from: string
    firstAt: number
    items: Observed[]
  }[]
  /** Journals whose staging this database does not know yet (orphan reconciliation first). */
  deferred: number
  settle: { operation: string; items: Observed[] }[]
  verify: { operation: string; items: Observed[] }[]
  owners: { expired: string[]; waiting: number }
  more: boolean
}
type Snapshot = PurgeSnapshot | ReconcileSnapshot

function findings(s: ReconcileSnapshot) {
  const lines: string[] = []
  const tally = (items: Observed[]) => {
    const n = (o: OrphanPurgeOutcome) => items.filter((i) => i.outcome === o).length
    return `${n('removed')} confirmed removed, ${n('retained')} still private, ${n('unknown')} unconfirmed`
  }
  if (s.restored) lines.push('This database was restored from a backup.')
  for (const a of s.adopt)
    lines.push(`A removal this database does not know will be recorded: ${tally(a.items)}.`)
  if (s.deferred)
    lines.push(
      `${s.deferred} removal${s.deferred === 1 ? '' : 's'} of a staging this database does not know yet: review orphan reconciliation first, then this again.`,
    )
  for (const o of s.settle) lines.push(`An interrupted removal: ${tally(o.items)}.`)
  for (const o of s.verify)
    lines.push(`Results of an earlier removal were checked again: ${tally(o.items)}.`)
  if (s.owners.expired.length)
    lines.push(
      `${s.owners.expired.length} stopped removal protection record${s.owners.expired.length === 1 ? '' : 's'} will be released if no helper can still be running.`,
    )
  if (s.owners.waiting)
    lines.push(
      `${s.owners.waiting} removal protection record${s.owners.waiting === 1 ? ' has' : 's have'} not expired yet; review again in a minute to release ${s.owners.waiting === 1 ? 'it' : 'them'}.`,
    )
  if (s.more) lines.push('More earlier work remains; review reconciliation again afterwards.')
  lines.push('Nothing is deleted, moved or retried.')
  return lines
}
function reviewDto(row: Row): RecordingOrphanPurgeReview {
  const s = JSON.parse(row.snapshot) as Snapshot
  const items =
    s.kind === 'purge'
      ? s.items.map((i) => ({
          hash: i.item.hash,
          bytes: i.bytes,
          stagedAt: i.stagedAt,
          publishedCopy: i.publishedCopy,
        }))
      : []
  return {
    id: row.id,
    action: row.action,
    operationId: row.stage_operation_id ?? null,
    digest: row.digest,
    expiresAt: row.expires_at,
    items,
    skipped: s.kind === 'purge' ? s.skipped : [],
    totalBytes: items.reduce((a, i) => a + i.bytes, 0),
    windowDays: s.kind === 'purge' ? s.policy.windowDays : 0,
    findings: s.kind === 'reconcile' ? findings(s) : [],
    more: s.kind === 'reconcile' ? s.more : false,
    note: row.note,
    explanation:
      s.kind === 'purge'
        ? RECORDING_ORPHAN_PURGE_EXPLANATION
        : RECORDING_ORPHAN_PURGE_RECONCILE_EXPLANATION,
  }
}
function putReview(
  store: Store,
  fresh: Fresh,
  action: 'purge' | 'reconcile',
  stage: string | null,
  snapshot: Snapshot,
  noteText: string,
) {
  const actor = administrator(store, fresh),
    at = now()
  pendingReviews(store, actor.id, at)
  const key = id(),
    serial = JSON.stringify(snapshot)
  store.run(
    'INSERT INTO recording_orphan_purge_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    key,
    action,
    actor.id,
    actor.accountId,
    stage,
    serial,
    digest(
      JSON.stringify({
        key,
        action,
        actor: actor.id,
        account: actor.accountId,
        stage,
        snapshot: serial,
        note: noteText,
        at,
      }),
    ),
    noteText,
    at,
    at + RECORDING_ORPHAN_PURGE_REVIEW_MS,
    null,
    null,
  )
  return reviewDto(store.one('SELECT * FROM recording_orphan_purge_reviews WHERE id=?', key)!)
}
class Replay extends Error {
  readonly operation: string | null
  constructor(operation: string | null) {
    super('replay')
    this.operation = operation
  }
}
function loadReview(store: Store, fresh: Fresh, action: string, reviewId: string, value: string) {
  const actor = administrator(store, fresh)
  const review =
    store.one(
      'SELECT * FROM recording_orphan_purge_reviews WHERE id=? AND action=? AND profile_id=? AND account_id=?',
      reviewId,
      action,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is unavailable.')
  if (review.digest !== value) fail(409, 'This review changed. Review the current state again.')
  return { actor, review }
}
function audit(
  store: Store,
  kind: string,
  operation: string | null,
  actor: { id: string | null; accountId: string | null },
  detail: string | null = null,
) {
  store.run(
    'INSERT INTO recording_orphan_purge_audit VALUES (?,?,?,?,?,?,?)',
    id(),
    now(),
    kind,
    operation,
    actor.id,
    actor.accountId,
    detail,
  )
}

// --------------------------------------------------------------- removal

const skippedReason = (state: string): RecordingOrphanPurgeItemReason =>
  state === 'not-staged'
    ? 'not-staged'
    : state === 'missing' || state === 'foreign'
      ? 'not-private'
      : state === 'oversized'
        ? 'oversized'
        : state === 'mismatch'
          ? 'content-mismatch'
          : 'changed'
/** Under exclusive archive ownership: provenance, identity, clocks, content and protections. */
async function assessPurge(
  store: Store,
  guard: OrphanPurgeArchive,
  stage: string,
  stagedAt: number,
  chosen: string[],
) {
  const items: PurgeEvidence[] = [],
    skipped: RecordingOrphanPurgeSkipped[] = []
  const assessed = await guard.assess(stage, chosen)
  const windowDays = policyRow(store).window_days as number
  for (const a of assessed) {
    if (a.state !== 'ok') {
      // An earlier removal explains an absent private file best.
      skipped.push({
        hash: a.hash,
        reason: purgeHolds(store, stage, a.hash) ? 'purge-pending' : skippedReason(a.state),
      })
      continue
    }
    const slot = lstatNow(slotName(guard.privatePaths, a.item))
    if (!slot || !sameClock(slot, a.clock)) {
      skipped.push({ hash: a.hash, reason: 'changed' })
      continue
    }
    const reason = itemFence(store, stage, a.hash, slot, stagedAt, windowDays, now())
    if (reason) {
      skipped.push({ hash: a.hash, reason })
      continue
    }
    const published = lstatNow(join(guard.privatePaths.assets, a.hash + '.bin'))
    items.push({
      item: a.item,
      clock: a.clock,
      bytes: a.bytes,
      stagedAt,
      // Never an argument of the effect; reported so the review is exact.
      publishedCopy: !!published,
    })
    await new Promise((r) => setImmediate(r))
  }
  return { items, skipped }
}
/** One synchronous snapshot of every reviewed item; never reads bytes. */
function purgeFenceAll(
  store: Store,
  paths: PurgePaths,
  snapshot: PurgeSnapshot,
  owner?: OrphanMetadataOwner,
  except?: string,
  done?: Set<string>,
) {
  const at = now()
  for (const e of snapshot.items) {
    if (done?.has(e.item.hash)) continue
    const s = lstatNow(slotName(paths, e.item))
    if (!s || !sameClock(s, e.clock))
      fail(409, 'A reviewed private file changed. Review again. Nothing was removed.')
    const reason = itemFence(
      store,
      snapshot.stage,
      e.item.hash,
      s!,
      e.stagedAt,
      snapshot.policy.windowDays,
      at,
      owner,
      except,
    )
    if (reason)
      fail(409, `${recordingOrphanPurgeItemReasonText[reason]} Review again. Nothing was removed.`)
  }
}

export async function previewRecordingOrphanPurge(
  store: Store,
  fresh: Fresh,
  input: unknown,
): Promise<RecordingOrphanPurgeReview> {
  administrator(store, fresh)
  const value = parse(purgePreviewSchema, input)
  if (!recordingOrphanPurgeSchemaExists(store)) fail(409, refusal(['policy-off']))
  ensureRecordingOrphanPurgeSchema(store)
  ensurePurgeEvidenceIndex(store)
  settle(store)
  const reasons = removalReasons(store)
  if (reasons.length) fail(409, refusal(reasons))
  const stage = stageRow(store, value.operationId) ?? fail(404, 'This staging is unavailable.')
  const known = new Set(
    store
      .all('SELECT hash FROM recording_orphan_operation_items WHERE operation_id=?', stage.id)
      .map((r) => r.hash as string),
  )
  if (value.hashes.some((h) => !known.has(h))) fail(400, 'Choose media from this staging only.')
  const guard = await openArchive(store, () => {
    administrator(store, fresh)
  })
  let assessed: Awaited<ReturnType<typeof assessPurge>>
  try {
    assessed = await assessPurge(store, guard, stage.id, stage.created_at, [...value.hashes])
  } catch (error) {
    return asHttp(error)
  } finally {
    await guard.close()
  }
  if (!assessed.items.length)
    fail(
      409,
      `None of these private files can be removed now. ${[...new Set(assessed.skipped.map((s) => recordingOrphanPurgeItemReasonText[s.reason]))].join(' ')} Nothing was removed.`,
    )
  const paths = purgePaths(root(store))
  return store.transaction(() => {
    administrator(store, fresh)
    const again = removalReasons(store)
    if (again.length) fail(409, refusal(again))
    const snapshot: PurgeSnapshot = {
      kind: 'purge',
      stage: stage.id,
      items: assessed.items,
      skipped: assessed.skipped,
      policy: policyFacts(store),
    }
    purgeFenceAll(store, paths, snapshot)
    return putReview(store, fresh, 'purge', stage.id, snapshot, (value.note ?? '').trim())
  })
}

class Stop extends Error {}
type Run = {
  operation: string
  plan: OrphanPurgePlan
  snapshot: PurgeSnapshot
  guard: OrphanPurgeArchive
  owner: RecordingOrphanOwner
  done: Set<string>
}
/** One short transaction per observed item; a final outcome is never rewritten. */
function projectItem(store: Store, run: Run, result: OrphanPurgeResult) {
  if (store.closed) throw new Stop()
  store.transaction(() => {
    const at = now()
    const changed = store.run(
      "UPDATE recording_orphan_purge_outcomes SET outcome=?,updated_at=? WHERE operation_id=? AND hash=? AND outcome='pending'",
      result.outcome,
      at,
      run.operation,
      result.hash,
    ).changes
    if (Number(changed) !== 1) fail(503, 'A removal outcome was already recorded.')
    tombstone(store, run.snapshot.stage, result.hash, result.outcome, at)
  })
  if (result.outcome === 'removed') run.done.add(result.hash)
}
/** The staging item's private location follows a removal; retained items keep theirs. */
function tombstone(
  store: Store,
  stage: string,
  hash: string,
  outcome: OrphanPurgeOutcome,
  at: number,
) {
  if (outcome === 'retained' || !has(store, 'recording_orphan_outcomes')) return
  store.run(
    'UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?',
    outcome === 'removed' ? 'missing' : 'unknown',
    at,
    stage,
    hash,
  )
}
function settleOperation(store: Store, operation: string) {
  store.transaction(() => {
    const rows = store.all(
      'SELECT outcome FROM recording_orphan_purge_outcomes WHERE operation_id=?',
      operation,
    )
    if (rows.some((r) => r.outcome === 'pending')) fail(503, 'Unsettled removal outcome.')
    store.run(
      "UPDATE recording_orphan_purge_progress SET state=?,verified=1,updated_at=? WHERE operation_id=? AND state='running'",
      overall(rows.map((r) => r.outcome)),
      now(),
      operation,
    )
  })
}
async function runOperation(store: Store, run: Run) {
  let interrupted = false
  try {
    try {
      await point(store, 'before-execute', run.operation)
      const results = await run.guard.execute(run.plan, run.owner.reference, {
        point: (name, hash) => point(store, name, run.operation, hash),
        project: (result) => projectItem(store, run, result),
      })
      // Items never attempted after a stop stay exactly where they were.
      for (const result of results)
        if (!result.attempted && result.outcome === 'retained')
          if (
            store.one(
              "SELECT 1 FROM recording_orphan_purge_outcomes WHERE operation_id=? AND hash=? AND outcome='pending'",
              run.operation,
              result.hash,
            )
          )
            projectItem(store, run, result)
      await point(store, 'after-execute', run.operation)
      if (!store.closed) settleOperation(store, run.operation)
      await point(store, 'after-project', run.operation)
    } catch (error) {
      interrupted = true
      // Refused before any journal: nothing was permitted, every private file
      // keeps its staging owner and state and stays recoverable.
      if (error instanceof OrphanPurgeNotStarted && !store.closed)
        try {
          for (const item of run.plan.items)
            projectItem(store, run, { hash: item.hash, outcome: 'retained', attempted: false })
          settleOperation(store, run.operation)
          interrupted = false
        } catch {
          /* Left for reconciliation, which finds no journal and observes. */
        }
      // Journal, helper or database failure: what is recorded stays; the rest
      // is settled only from the journal and observation by reconciliation.
      void (error instanceof OrphanPurgeInterrupted)
    }
    if (interrupted && !store.closed)
      try {
        store.run(
          "UPDATE recording_orphan_purge_progress SET state='interrupted',updated_at=? WHERE operation_id=? AND state='running'",
          now(),
          run.operation,
        )
      } catch {
        /* Stays running; a non-local running operation needs reconciliation. */
      }
  } finally {
    try {
      pauseIfOrphaned(store)
    } catch {
      /* Keep the observation for the next read/action. */
    }
    // Releases only after every read, helper, output and journal closed.
    await run.owner.close().catch(() => false)
  }
}

export async function confirmRecordingOrphanPurge(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingOrphanPurgeReceipt> {
  try {
    return await confirmPurgeRun(store, fresh, reviewId, input)
  } finally {
    try {
      pauseIfOrphaned(store)
    } catch {
      /* Retained for the next read/action. */
    }
  }
}
async function confirmPurgeRun(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingOrphanPurgeReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingOrphanPurgeSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingOrphanPurgeSchema(store)
  ensurePurgeEvidenceIndex(store)
  settle(store)
  const first = loadReview(store, fresh, 'purge', reviewId, value.digest).review
  if (first.confirmed_at !== null) return receipt(store, first.operation_id, true)
  const snapshot = JSON.parse(first.snapshot) as PurgeSnapshot
  const actorId = first.profile_id as string
  const paths = purgePaths(root(store))
  const archive = archiveIdentity(store)
  let owner: RecordingOrphanOwner | undefined
  let operation = ''
  let committed = false
  const done = new Set<string>()
  /** Rights, review, policy and dependency revisions before the operation is recorded. */
  const reviewFence = () => {
    observedReason(store, policyRow(store))
    const { review } = loadReview(store, fresh, 'purge', reviewId, value.digest)
    if (review.confirmed_at !== null) throw new Replay(review.operation_id)
    if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
    const reasons = removalReasons(store)
    if (reasons.length) fail(409, refusal(reasons))
    if (JSON.stringify(policyFacts(store)) !== JSON.stringify(snapshot.policy))
      fail(409, 'Removal settings or their dependencies changed after this review. Review again.')
  }
  /**
   * The archive guard's synchronous check: on open, around every read and
   * immediately before each native permission. Stat metadata only.
   */
  const check = () => {
    if (store.closed) throw new Stop()
    observedReason(store, policyRow(store))
    const actor = administrator(store, fresh)
    if (actor.id !== actorId) throw new Stop()
    if (!committed) {
      hooks.get(store)?.checked?.('review', { operation })
      return
    }
    hooks.get(store)?.checked?.('committed', { operation })
    owner!.check()
    const review = store.one(
      'SELECT expires_at FROM recording_orphan_purge_reviews WHERE id=?',
      reviewId,
    )
    if (!review || review.expires_at <= now()) throw new Stop()
    if (removalReasons(store).length) throw new Stop()
    if (JSON.stringify(policyFacts(store)) !== JSON.stringify(snapshot.policy)) throw new Stop()
    try {
      purgeFenceAll(store, paths, snapshot, owner!.metadataOwner, operation, done)
    } catch {
      throw new Stop()
    }
  }
  const guard = await openArchive(store, check)
  let settleLocal: (() => void) | undefined
  const forget = () => {
    if (operation) localRuns(store).delete(operation)
    settleLocal?.()
  }
  try {
    const assessed = await guard.assess(
      snapshot.stage,
      snapshot.items.map((i) => i.item.hash),
    )
    // The exact plan must be the reviewed evidence (provenance, identity, clocks, content).
    if (
      assessed.some(
        (a, n) =>
          a.state !== 'ok' ||
          JSON.stringify(a.item) !== JSON.stringify(snapshot.items[n].item) ||
          JSON.stringify(a.clock) !== JSON.stringify(snapshot.items[n].clock),
      )
    )
      fail(409, 'A reviewed private file changed. Review again. Nothing was removed.')
    const plan: OrphanPurgePlan = {
      archive,
      operation: id(),
      action: 'purge',
      from: snapshot.stage,
      items: snapshot.items.map((i) => i.item),
    }
    operation = plan.operation
    localRuns(store).set(operation, new Promise<void>((r) => (settleLocal = r)))
    await point(store, 'before-owner', operation)
    owner = acquireRecordingOrphanOwner(store, guard, plan, () => {
      reviewFence()
      purgeFenceAll(store, paths, snapshot)
    })
    store.transaction(() => {
      owner!.check()
      const { actor } = loadReview(store, fresh, 'purge', reviewId, value.digest)
      reviewFence()
      purgeFenceAll(store, paths, snapshot, owner!.metadataOwner, operation)
      const at = now()
      store.run(
        'INSERT INTO recording_orphan_purge_operations VALUES (?,?,0,?,?,?,?,?)',
        operation,
        snapshot.stage,
        reviewId,
        actor.id,
        actor.accountId,
        first.note,
        at,
      )
      store.run(
        "INSERT INTO recording_orphan_purge_progress VALUES (?,'running',1,?)",
        operation,
        at,
      )
      plan.items.forEach((item, n) => {
        store.run(
          'INSERT INTO recording_orphan_purge_items VALUES (?,?,?,?,?,?,?)',
          operation,
          n,
          item.hash,
          item.owner,
          item.item,
          JSON.stringify(item.identity),
          snapshot.items[n].bytes,
        )
        store.run(
          "INSERT INTO recording_orphan_purge_outcomes VALUES (?,?,'pending',?)",
          operation,
          item.hash,
          at,
        )
      })
      store.run(
        'UPDATE recording_orphan_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
        at,
        operation,
        reviewId,
      )
      audit(store, 'purge-started', operation, actor)
      committed = true
    })
    await point(store, 'after-commit', operation)
    const work = runOperation(store, { operation, plan, snapshot, guard, owner: owner!, done })
    localRuns(store).set(operation, work)
    void work.finally(forget)
  } catch (error) {
    // Nothing was recorded: close every read before releasing the owner/exclusion.
    if (owner) await owner.close().catch(() => false)
    else await guard.close()
    forget()
    if (error instanceof Replay) return receipt(store, error.operation, true)
    if (error instanceof Stop) fail(409, 'Your rights or this review changed. Nothing was removed.')
    const latest = store.one(
      'SELECT confirmed_at,operation_id FROM recording_orphan_purge_reviews WHERE id=?',
      reviewId,
    )
    if (latest?.confirmed_at != null && error instanceof HttpError && error.status === 409) {
      loadReview(store, fresh, 'purge', reviewId, value.digest)
      return receipt(store, latest.operation_id, true)
    }
    if (error instanceof HttpError) throw error
    return asHttp(error)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    localRuns(store).get(operation) ?? Promise.resolve(),
    new Promise<void>((r) => (timer = setTimeout(r, hooks.get(store)?.replyWaitMs ?? 3000))),
  ])
  clearTimeout(timer)
  // Authority after the wait and before the reply; the effect already happened or continues.
  loadReview(store, fresh, 'purge', reviewId, value.digest)
  return receipt(store, operation, false)
}

// ---------------------------------------------------------- reconciliation

function lockArchive(store: Store) {
  try {
    return new RecordingArchiveLock(root(store), archiveIdentity(store), 'removal')
  } catch (error) {
    return asHttp(error)
  }
}
/** Any reviewed producer of this archive already knows this journal id. */
function knownJournal(store: Store, op: string) {
  for (const table of [
    'recording_orphan_purge_operations',
    'recording_orphan_operations',
    'recording_purge_operations',
    'recording_purge_returns',
  ])
    if (has(store, table) && store.one(`SELECT 1 FROM ${table} WHERE id=?`, op)) return true
  return false
}
/** Bounded streaming scan for removal journals this database does not know. */
async function unknownJournals(store: Store, paths: PurgePaths, archive: string) {
  const structure = await readPurgeStructure(paths, archive)
  if (!structure?.journalPresent) return { states: [] as OrphanPurgeJournalState[], more: false }
  const states: OrphanPurgeJournalState[] = []
  let seen = 0,
    more = false
  const directory = await opendir(paths.journal, { bufferSize: 32 })
  try {
    for (;;) {
      const entry = await directory.read()
      if (!entry) break
      if (++seen > LIMITS.journalScan) {
        more = true
        break
      }
      if (!/^[a-f0-9]{32}\.jsonl$/.test(entry.name)) throw new PurgeLayoutError()
      const op = entry.name.slice(0, 32)
      if (knownJournal(store, op)) continue
      if (!(await isOrphanPurgeJournal(paths, op))) continue
      if (states.length === LIMITS.reconcile) {
        more = true
        continue
      }
      states.push(await readOrphanPurgeJournal(paths, archive, op))
    }
  } finally {
    await directory.close()
  }
  states.sort((a, b) => a.firstAt - b.firstAt || a.operation.localeCompare(b.operation))
  return { states, more }
}
/** Journal evidence plus metadata observation, never a guess. Caller holds archive exclusion. */
async function observe(
  paths: PurgePaths,
  archive: string,
  operation: string,
  items: OrphanJournalItem[],
): Promise<Observed[]> {
  let journal: OrphanPurgeJournalState | 'absent' | 'invalid'
  try {
    journal = await readOrphanPurgeJournal(paths, archive, operation)
  } catch (error) {
    journal = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid'
  }
  const out: Observed[] = []
  for (const item of items) {
    await new Promise((r) => setImmediate(r))
    let outcome: OrphanPurgeOutcome
    if (journal === 'invalid') outcome = 'unknown'
    else if (journal !== 'absent' && journal.receipts.has(item.hash))
      outcome = await observeOrphanPurgeItem(paths, item, true)
    else if (journal !== 'absent' && !journal.intents.has(item.hash)) outcome = 'retained'
    // An intent without a receipt, or no journal at all (a restore into another
    // archive): only the exact private file in place proves nothing was removed.
    else outcome = await observeOrphanPurgeItem(paths, item, false)
    out.push({ ...item, outcome })
  }
  return out
}
async function reconcileSnapshot(store: Store, paths: PurgePaths): Promise<ReconcileSnapshot> {
  const archive = archiveIdentity(store)
  const scan = await unknownJournals(store, paths, archive)
  const adopt: ReconcileSnapshot['adopt'] = []
  let deferred = 0
  for (const state of scan.states) {
    // Stagings are adopted (by orphan reconciliation) before dependent removals.
    if (!stageRow(store, state.begin.from)) {
      deferred++
      continue
    }
    adopt.push({
      operation: state.operation,
      from: state.begin.from,
      firstAt: state.firstAt,
      items: await observe(paths, archive, state.operation, state.begin.items),
    })
  }
  const settleList: ReconcileSnapshot['settle'] = []
  const interrupted = interruptedOperations(store)
  for (const op of interrupted.slice(0, LIMITS.reconcile))
    settleList.push({
      operation: op,
      items: await observe(paths, archive, op, itemRows(store, op).map(journalItem)),
    })
  const verify: ReconcileSnapshot['verify'] = []
  const unverified = unverifiedOperations(store)
  for (const op of unverified.slice(0, LIMITS.reconcile)) {
    // Final outcomes are immutable receipts; this re-applies their tombstones.
    const items = itemRows(store, op).map((r) => ({
      ...journalItem(r),
      outcome: (outcomeRow(store, op, r.hash)?.outcome ?? 'unknown') as OrphanPurgeOutcome,
    }))
    verify.push({ operation: op, items })
  }
  const owners = staleOwners(store)
  const at = now()
  const expired = [
    ...new Set(owners.filter((o) => o.lease_until <= at).map((o) => o.operation as string)),
  ].slice(0, LIMITS.reconcile)
  return {
    kind: 'reconcile',
    restored: removalRestored(store),
    adopt,
    deferred,
    settle: settleList,
    verify,
    owners: { expired, waiting: owners.filter((o) => o.lease_until > at).length },
    more:
      scan.more ||
      interrupted.length > LIMITS.reconcile ||
      unverified.length > LIMITS.reconcile ||
      owners.length > LIMITS.reconcile,
  }
}
const withoutOwners = (s: ReconcileSnapshot) => JSON.stringify({ ...s, owners: null })

export async function previewRecordingOrphanPurgeReconcile(
  store: Store,
  fresh: Fresh,
  input: unknown,
) {
  administrator(store, fresh)
  const value = parse(reconcilePreviewSchema, input)
  ensureRecordingOrphanPurgeSchema(store)
  settle(store)
  const paths = purgePaths(root(store))
  const lock = lockArchive(store)
  let snapshot: ReconcileSnapshot
  try {
    snapshot = await reconcileSnapshot(store, paths)
  } catch (error) {
    return asHttp(error)
  } finally {
    lock.close()
  }
  if (
    !snapshot.restored &&
    !snapshot.adopt.length &&
    !snapshot.settle.length &&
    !snapshot.verify.length &&
    !snapshot.owners.expired.length
  )
    fail(
      409,
      snapshot.owners.waiting
        ? 'Stopped removal protection records have not expired yet. Try again in a minute.'
        : snapshot.deferred
          ? 'Review orphan reconciliation first; removals of stagings this database does not know wait for it.'
          : 'Nothing needs removal reconciliation.',
    )
  return store.transaction(() =>
    putReview(store, fresh, 'reconcile', null, snapshot, (value.note ?? '').trim()),
  )
}

export async function confirmRecordingOrphanPurgeReconcile(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingOrphanPurgeReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingOrphanPurgeSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingOrphanPurgeSchema(store)
  const first = loadReview(store, fresh, 'reconcile', reviewId, value.digest).review
  const replayed = () =>
    receipt(
      store,
      null,
      true,
      JSON.parse(
        store.one('SELECT operation_id FROM recording_orphan_purge_reviews WHERE id=?', reviewId)
          ?.operation_id ?? '0',
      ),
    )
  if (first.confirmed_at !== null) return replayed()
  if (first.expires_at <= now()) fail(409, 'This review expired. Review again.')
  const reviewed = JSON.parse(first.snapshot) as ReconcileSnapshot
  // Exact owner settlement first, through the shared registry under its own
  // real exclusion. It never projects, replays or touches another owner.
  let retired = 0
  if (reviewed.owners.expired.length)
    try {
      retired = (await settleRecordingOrphanOwners(store, reviewed.owners.expired)).retired
    } catch (error) {
      return asHttp(error)
    }
  administrator(store, fresh)
  const paths = purgePaths(root(store))
  const lock = lockArchive(store)
  try {
    const current = await reconcileSnapshot(store, paths)
    if (withoutOwners(current) !== withoutOwners(reviewed))
      fail(409, 'The archive or database changed since this review. Review again.')
    const count = store.transaction(() => {
      const { actor, review } = loadReview(store, fresh, 'reconcile', reviewId, value.digest)
      if (review.confirmed_at !== null) throw new Replay(null)
      if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
      lock.check()
      const at = now()
      for (const a of reviewed.adopt) {
        if (operationRow(store, a.operation)) continue
        store.run(
          'INSERT INTO recording_orphan_purge_operations VALUES (?,?,1,?,?,?,?,?)',
          a.operation,
          a.from,
          reviewId,
          actor.id,
          actor.accountId,
          'Recorded from the archive.',
          at,
        )
        store.run(
          'INSERT INTO recording_orphan_purge_progress VALUES (?,?,1,?)',
          a.operation,
          overall(a.items.map((i) => i.outcome)),
          at,
        )
        a.items.forEach((item, n) => {
          const bytes = has(store, 'recording_orphan_operation_items')
            ? (store.one(
                'SELECT bytes FROM recording_orphan_operation_items WHERE operation_id=? AND hash=?',
                a.from,
                item.hash,
              )?.bytes ?? Number(item.identity.size))
            : Number(item.identity.size)
          store.run(
            'INSERT INTO recording_orphan_purge_items VALUES (?,?,?,?,?,?,?)',
            a.operation,
            n,
            item.hash,
            item.owner,
            item.item,
            JSON.stringify(item.identity),
            bytes,
          )
          store.run(
            'INSERT INTO recording_orphan_purge_outcomes VALUES (?,?,?,?)',
            a.operation,
            item.hash,
            item.outcome,
            at,
          )
          tombstone(store, a.from, item.hash, item.outcome, at)
        })
        audit(store, 'adopted', a.operation, actor)
      }
      for (const s of reviewed.settle) {
        const row = operationRow(store, s.operation)!
        for (const item of s.items) {
          store.run(
            "UPDATE recording_orphan_purge_outcomes SET outcome=?,updated_at=? WHERE operation_id=? AND hash=? AND outcome='pending'",
            item.outcome,
            at,
            s.operation,
            item.hash,
          )
          // A recorded final outcome is a receipt; its tombstone follows it.
          const final = outcomeRow(store, s.operation, item.hash)!.outcome as OrphanPurgeOutcome
          tombstone(store, row.stage_operation_id, item.hash, final, at)
        }
        store.run(
          'UPDATE recording_orphan_purge_progress SET state=?,verified=1,updated_at=? WHERE operation_id=?',
          overall(
            store
              .all(
                'SELECT outcome FROM recording_orphan_purge_outcomes WHERE operation_id=?',
                s.operation,
              )
              .map((r) => r.outcome),
          ),
          at,
          s.operation,
        )
        audit(store, 'settled', s.operation, actor)
      }
      for (const v of reviewed.verify) {
        const row = operationRow(store, v.operation)!
        for (const item of v.items)
          tombstone(store, row.stage_operation_id, item.hash, item.outcome, at)
        store.run(
          'UPDATE recording_orphan_purge_progress SET verified=1,updated_at=? WHERE operation_id=?',
          at,
          v.operation,
        )
        audit(store, 'verified', v.operation, actor)
      }
      if (reviewed.restored && !reviewed.more && !reviewed.deferred)
        store.run("DELETE FROM settings WHERE key='recording_orphan_purge_restored'")
      const count = reviewed.adopt.length + reviewed.settle.length + reviewed.verify.length
      store.run(
        'UPDATE recording_orphan_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
        at,
        JSON.stringify(count),
        reviewId,
      )
      audit(
        store,
        'reconciled',
        null,
        actor,
        JSON.stringify({
          adopted: reviewed.adopt.length,
          deferred: reviewed.deferred,
          settled: reviewed.settle.length,
          verified: reviewed.verify.length,
          retired,
        }),
      )
      return count
    })
    administrator(store, fresh)
    return receipt(store, null, false, count)
  } catch (error) {
    if (error instanceof Replay) return replayed()
    if (error instanceof HttpError) throw error
    return asHttp(error)
  } finally {
    lock.close()
  }
}

/** Server-only: a removal operation this database knows (purge journal readers). */
export const knownRecordingOrphanPurgeOperation = (store: Store, operation: string) =>
  !!operationRow(store, operation)
