/**
 * Reviewed permanent removal of hidden recordings' generated media
 * (docs/recording-purge.md). Off by default, separate from metadata-only
 * hide/recovery (recording-lifecycle.ts) and from library purge.
 *
 * Order of one removal: unrestricted native administrator after the body; the
 * archive's exclusive `.owner` flock (before any journal or projection read,
 * held until all I/O actually closes); a positive lifecycle claim on every
 * reviewed recording; one short transaction that rechecks everything, records
 * the immutable operation and projects the recordings `purged` (dropping only
 * their references through the shared recording-media.ts rule); a fsynced
 * per-operation journal. Then, per bounded batch of at most 64 assets: an
 * atomic lifecycle claim on the exact asset scopes (conflicting publishers,
 * readers or stale owners are kept as in use), the shared purge graph re-read
 * under that ownership, content-id and exact identity verification, a fsynced
 * intent, and per asset a fresh synchronous guard, the native no-clobber
 * `move-v1` into private storage and `purge-v1` through a fresh hold, both with
 * the archive lock inherited as fd 3, then a fsynced receipt. No SQLite write
 * transaction spans file I/O, a helper or an await.
 *
 * Nothing here is automatic. Rows, history, positions, events and edit links
 * are never deleted. Unconfirmed results stay unknown and are never retried.
 */
import { z } from 'zod'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  RECORDING_PURGE_CONTINUE_EXPLANATION,
  RECORDING_PURGE_DISABLE_EXPLANATION,
  RECORDING_PURGE_ENABLE_EXPLANATION,
  RECORDING_PURGE_EXPLANATION,
  RECORDING_PURGE_LIMITS as LIMITS,
  RECORDING_PURGE_RECONCILE_EXPLANATION,
  RECORDING_PURGE_REVIEW_MS,
  recordingPurgeReasonText,
  type RecordingPurgeCounts,
  type RecordingPurgeOperation,
  type RecordingPurgeOperationState,
  type RecordingPurgePolicy,
  type RecordingPurgePolicyReceipt,
  type RecordingPurgePolicyReview,
  type RecordingPurgePolicyState,
  type RecordingPurgeReason,
  type RecordingPurgeReceipt,
  type RecordingPurgeReconcileReason,
  type RecordingPurgeRecording,
  type RecordingPurgeReview,
  type RecordingPurgeStatus,
} from '../lib/recording-purge.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import { acquireMediaClaim, mediaClaimConflict, type MediaClaim } from './media-claims.ts'
import { archiveAssetScope, recordingMediaScope } from './archive-claims.ts'
import { recordingArchivePurgeCandidates, recordingMediaState } from './recording-media.ts'
import { recordingPermanentlyKept } from './media-keep.ts'
import { RecordingArchiveLock, RecordingArchiveLockError } from './recording-archive-lock.ts'
import { recordingStorage } from './dvr-storage.ts'
import {
  keepFingerprint,
  ensureRecordingLifecycleSchema,
  ownHide,
  recordingLifecycleAdministrator,
  recordingLifecycleCutoverState,
  recordingLifecyclePolicy,
  storageFingerprint,
  trimPending,
  type Fresh,
} from './recording-lifecycle.ts'
import {
  PurgeHelperError,
  PurgeJournal,
  PurgeLayoutError,
  ensureItemDirectory,
  ensurePurgeLayout,
  inspectAsset,
  identitySchema,
  observePurgeItem,
  purgePaths,
  readPurgeJournal,
  readPurgeLayout,
  runPurgeHelper,
  type AssetIdentity,
  type PurgeJournalItem,
  type PurgeObservation,
  type PurgePaths,
} from './recording-purge-fs.ts'
// Reviewed return of staged media (docs/recording-purge-return.md). Functions
// only; the cycle with that module is never used at module evaluation.
import {
  applyRecordingPurgeReturnReconcile,
  ensureRecordingPurgeReturnSchema,
  interruptedRecordingPurgeReturns,
  knownRecordingPurgeReturn,
  recordingPurgeReturnAvailability,
  recordingPurgeReturnFindings,
  recordingPurgeReturnReconcileSnapshot,
  recordingPurgeReturnTouched,
  type ReturnReconcile,
} from './recording-purge-return.ts'
import {
  isReturnJournal,
  readReturnJournal,
  type ReturnJournalState,
} from './recording-purge-return-fs.ts'
// BEGIN recording-orphan reader island (docs/recording-orphan-workflow.md): the
// distinct orphan journal format is recognized and fully validated, never read
// as a removal. Only the journal module is imported (no workflow cycle).
import { isOrphanJournal, readOrphanJournal } from './recording-orphan-journal.ts'
const knownOrphanOperation = (store: Store, operation: string) =>
  has(store, 'recording_orphan_operations') &&
  !!store.one('SELECT 1 FROM recording_orphan_operations WHERE id=?', operation)
export const RECORDING_ORPHAN_RECONCILE_REQUIRED =
  'An orphan media journal this database does not know needs orphan reconciliation (Automation → Recording orphans) first. Nothing was changed.'
/** Full validation; a known operation must match its recorded plan exactly. */
async function validateOrphanJournal(store: Store, paths: PurgePaths, archive: string, op: string) {
  const state = await readOrphanJournal(paths, archive, op)
  if (!knownOrphanOperation(store, op)) return false
  const row = store.one(
    'SELECT action,from_operation_id FROM recording_orphan_operations WHERE id=?',
    op,
  )!
  const items = store
    .all(
      'SELECT hash,owner,item,identity FROM recording_orphan_operation_items WHERE operation_id=? ORDER BY ordinal',
      op,
    )
    .map((i) => ({ hash: i.hash, owner: i.owner, item: i.item, identity: JSON.parse(i.identity) }))
  if (
    state.begin.action !== row.action ||
    state.begin.from !== (row.from_operation_id ?? null) ||
    JSON.stringify(state.begin.items) !== JSON.stringify(items)
  )
    throw new PurgeLayoutError(
      'An orphan media journal does not match this database; it was preserved.',
    )
  return true
}
// END recording-orphan reader island
// BEGIN recording-orphan-purge reader island (docs/recording-orphan-purge.md): the
// distinct orphan-removal journal format is recognized and fully validated, never
// read as a recording removal, return or staging. Only the journal module is imported.
import { isOrphanPurgeJournal, readOrphanPurgeJournal } from './recording-orphan-purge-journal.ts'
export const RECORDING_ORPHAN_PURGE_RECONCILE_REQUIRED =
  'An orphan media removal journal this database does not know needs removal reconciliation (Automation → Permanent removal of staged orphans) first. Nothing was changed.'
const knownOrphanPurgeOperation = (store: Store, operation: string) =>
  has(store, 'recording_orphan_purge_operations') &&
  !!store.one('SELECT 1 FROM recording_orphan_purge_operations WHERE id=?', operation)
/** Full validation; a known removal must match its recorded staging and items exactly. */
async function validateOrphanPurgeJournal(
  store: Store,
  paths: PurgePaths,
  archive: string,
  op: string,
) {
  const state = await readOrphanPurgeJournal(paths, archive, op)
  if (!knownOrphanPurgeOperation(store, op)) return false
  const row = store.one(
    'SELECT stage_operation_id FROM recording_orphan_purge_operations WHERE id=?',
    op,
  )!
  const items = store
    .all(
      'SELECT hash,owner,item,identity FROM recording_orphan_purge_items WHERE operation_id=? ORDER BY ordinal',
      op,
    )
    .map((i) => ({ hash: i.hash, owner: i.owner, item: i.item, identity: JSON.parse(i.identity) }))
  if (
    state.begin.from !== row.stage_operation_id ||
    JSON.stringify(state.begin.items) !== JSON.stringify(items)
  )
    throw new PurgeLayoutError(
      'An orphan media removal journal does not match this database; it was preserved.',
    )
  return true
}
// END recording-orphan-purge reader island

const DAY = 24 * 60 * 60 * 1000
const TERMINAL = ['complete', 'partial', 'failed', 'cancelled', 'blocked']
const HEX32 = /^[a-f0-9]{32}$/
const LEASE = 120000
const SCHEMA_VERSION = '1'
type Outcome =
  'pending' | 'removed' | 'shared' | 'in-use' | 'retained' | 'staged' | 'unknown' | 'missing'

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
export const recordingPurgeSchemaExists = (store: Store) => has(store, 'recording_purge_policy')
const ready = new WeakSet<Store>()
const IMMUTABLE = [
  'recording_purge_policy_events',
  'recording_purge_operations',
  'recording_purge_operation_items',
  'recording_purge_claims',
  'recording_purge_audit',
]
function schemaVersion(store: Store) {
  const version = store.one("SELECT value FROM settings WHERE key='recording_purge_schema'")?.value
  // A database written by a different (newer) purge implementation is never adopted.
  if (version !== undefined && version !== SCHEMA_VERSION)
    fail(
      503,
      'Recording removal data was written by a different Lantern version. Nothing was changed.',
    )
}
/** Initialize outside other transactions; requires the hide/recovery schema first. */
export function ensureRecordingPurgeSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Recording removal must be initialized before this transaction.')
  schemaVersion(store)
  if (!has(store, 'recording_lifecycle_policy') || !has(store, 'dvr_recording_media'))
    fail(409, `Permanent removal is unavailable. ${recordingPurgeReasonText['lifecycle-off']}`)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_purge_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0), dwell_ms INTEGER NOT NULL,
      profile_id TEXT, account_id TEXT, reason TEXT, updated_at INTEGER
    );
    INSERT OR IGNORE INTO recording_purge_policy(id,state,revision,dwell_ms) VALUES ('recordings','off',0,${LIMITS.dwellDays.default * DAY});
    CREATE TABLE IF NOT EXISTS recording_purge_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, profile_id TEXT,
      account_id TEXT, state TEXT NOT NULL, dwell_ms INTEGER NOT NULL, reason TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_purge_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      dwell_ms INTEGER NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, confirmed_at INTEGER, applied_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS recording_purge_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('purge','continue','reconcile')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, from_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, operation_id TEXT
    );
    CREATE TABLE IF NOT EXISTS recording_purge_operations (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('purge','continue','adopted')),
      review_id TEXT NOT NULL, from_operation_id TEXT, profile_id TEXT NOT NULL,
      account_id TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_purge_operation_items (
      operation_id TEXT NOT NULL REFERENCES recording_purge_operations(id), ordinal INTEGER NOT NULL,
      recording_id TEXT NOT NULL, prior_state TEXT NOT NULL, prior_operation_id TEXT,
      prior_revision INTEGER NOT NULL, revision INTEGER, PRIMARY KEY(operation_id,recording_id)
    );
    CREATE TABLE IF NOT EXISTS recording_purge_progress (
      operation_id TEXT PRIMARY KEY REFERENCES recording_purge_operations(id),
      state TEXT NOT NULL CHECK(state IN ('running','purged','partial','not-moved','unknown','interrupted')),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_purge_assets (
      operation_id TEXT NOT NULL REFERENCES recording_purge_operations(id), ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, owner TEXT, item_id TEXT, identity TEXT, bytes INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','removed','shared','in-use','retained','staged','unknown','missing')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );
    CREATE TABLE IF NOT EXISTS recording_purge_claims (
      claim_id TEXT PRIMARY KEY, owner TEXT NOT NULL, operation_id TEXT NOT NULL,
      resources TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_purge_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      recording_id TEXT, profile_id TEXT, account_id TEXT, detail TEXT
    );
    INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_purge_schema','${SCHEMA_VERSION}');
  `)
    for (const table of IMMUTABLE)
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording removal evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline in operations.ts so the offline CLI imports
 * no runtime module. Removal turns off, unconfirmed decisions are forgotten,
 * running operations become interrupted without any byte action, and recovery
 * of hidden media waits for an explicit archive reconciliation. History,
 * receipts and evidence stay; nothing claims that removed bytes returned.
 */
export const RECORDING_PURGE_RESTORE_SQL = [
  'DELETE FROM recording_purge_policy_previews WHERE confirmed_at IS NULL',
  'DELETE FROM recording_purge_reviews WHERE confirmed_at IS NULL',
  "INSERT INTO recording_purge_policy_events(id,revision,action,profile_id,account_id,state,dwell_ms,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off',dwell_ms,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_purge_policy WHERE state<>'off'",
  "UPDATE recording_purge_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
  "UPDATE recording_purge_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
]
/** Applied even to restored databases from before hide/recovery existed. */
export const RECORDING_PURGE_RESTORED_MARKER_SQL =
  "INSERT INTO settings(key,value) VALUES ('recording_purge_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value"

// ------------------------------------------------------- test-only hooks

type Hooks = {
  /** Shifts only the dwell comparison. */
  clockOffset?: number
  /** Crash/race injection at a named effect boundary (tests only). */
  point?: (name: string, detail: { operation: string; hash?: string }) => void | Promise<void>
  replyWaitMs?: number
}
const hooks = new WeakMap<Store, Hooks>()
export const setRecordingPurgeTestHooks = (store: Store, value: Hooks) => hooks.set(store, value)
const now = () => Date.now()
const dwellNow = (store: Store) => now() + (hooks.get(store)?.clockOffset ?? 0)
const point = async (store: Store, name: string, detail: { operation: string; hash?: string }) => {
  await hooks.get(store)?.point?.(name, detail)
}

// ------------------------------------------------------------- authority

export const RECORDING_PURGE_REFUSED =
  'Recording media actions require an unrestricted native server administrator.'
const administrator = (store: Store, fresh: Fresh) => recordingLifecycleAdministrator(store, fresh)
/** The same unrestricted-administrator rule as hide/recovery, for a stored actor. */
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
  store.one("SELECT * FROM recording_purge_policy WHERE id='recordings'") ??
  fail(503, 'Recording removal settings are unavailable.')
function policyDto(row: Row | null): RecordingPurgePolicy {
  return {
    state: row?.state ?? 'off',
    revision: row?.revision ?? 0,
    dwellDays: Math.round((row?.dwell_ms ?? LIMITS.dwellDays.default * DAY) / DAY),
    changedAt: row?.updated_at ?? null,
    reason: row?.reason ?? null,
  }
}
function policyEvent(
  store: Store,
  revision: number,
  action: string,
  state: string,
  dwell: number,
  actor: { id: string | null; accountId: string | null },
  reason: string | null,
) {
  store.run(
    'INSERT INTO recording_purge_policy_events VALUES (?,?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    actor.id,
    actor.accountId,
    state,
    dwell,
    reason,
    now(),
  )
}
/** The enabling administrator lost authority: pause, never reactivate on its own. */
function pauseIfOrphaned(store: Store) {
  if (!recordingPurgeSchemaExists(store)) return
  const row = policyRow(store)
  if (row.state !== 'active' || eligible(store, row.profile_id, row.account_id)) return
  store.transaction(() => {
    const current = policyRow(store)
    if (current.revision !== row.revision || current.state !== 'active') return
    store.run(
      "UPDATE recording_purge_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='recordings'",
      current.revision + 1,
      now(),
    )
    policyEvent(
      store,
      current.revision + 1,
      'paused',
      'paused',
      current.dwell_ms,
      { id: null, accountId: null },
      'administrator-changed',
    )
  })
}
export function recordingPurgePolicy(store: Store): RecordingPurgePolicy {
  if (!recordingPurgeSchemaExists(store)) return policyDto(null)
  pauseIfOrphaned(store)
  return policyDto(policyRow(store))
}
/** Hide/recovery must be on, with strict viewer admission complete in this process. Synchronous. */
function lifecycleActive(store: Store) {
  if (!has(store, 'recording_lifecycle_policy')) return null
  const row = store.one(
    "SELECT state,revision FROM recording_lifecycle_policy WHERE id='recordings'",
  )
  return row?.state === 'active' && recordingLifecycleCutoverState(store) === 'complete'
    ? (row.revision as number)
    : null
}
const settle = (store: Store) => {
  // Pause detection writes; never inside another transaction.
  recordingLifecyclePolicy(store)
  pauseIfOrphaned(store)
}
function policyReasons(store: Store): RecordingPurgeReason[] {
  if (!recordingPurgeSchemaExists(store)) return ['policy-off']
  const row = policyRow(store),
    reasons: RecordingPurgeReason[] = []
  if (row.state === 'off') reasons.push('policy-off')
  else if (row.state === 'paused' || !eligible(store, row.profile_id, row.account_id))
    reasons.push('policy-paused')
  if (lifecycleActive(store) === null) reasons.push('lifecycle-off')
  return reasons
}

const policyPreviewSchema = z
  .object({
    action: z.enum(['enable', 'disable']),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    dwellDays: z
      .number()
      .int()
      .min(LIMITS.dwellDays.minimum)
      .max(LIMITS.dwellDays.maximum)
      .optional(),
  })
  .strict()
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the recording removal fields.')
}
function pendingReviews(store: Store, profile: string, at: number) {
  store.run(
    'DELETE FROM recording_purge_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    at,
  )
  store.run('DELETE FROM recording_purge_reviews WHERE confirmed_at IS NULL AND expires_at<=?', at)
  const n =
    store.one(
      'SELECT COUNT(*) n FROM recording_purge_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n +
    store.one(
      'SELECT COUNT(*) n FROM recording_purge_reviews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing removal review before creating another.')
}
const policyReviewDto = (row: Row): RecordingPurgePolicyReview => ({
  id: row.id,
  action: row.action,
  revision: row.revision,
  dwellDays: Math.round(row.dwell_ms / DAY),
  digest: row.digest,
  expiresAt: row.expires_at,
  explanation:
    row.action === 'enable'
      ? RECORDING_PURGE_ENABLE_EXPLANATION
      : RECORDING_PURGE_DISABLE_EXPLANATION,
})

export function previewRecordingPurgePolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingPurgePolicyReview {
  administrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  if (value.action === 'disable' && value.dwellDays !== undefined)
    fail(400, 'Check the recording removal fields.')
  ensureRecordingPurgeSchema(store)
  settle(store)
  return store.transaction(() => {
    const actor = administrator(store, fresh),
      row = policyRow(store),
      at = now()
    if (row.revision !== value.expectedRevision)
      fail(409, 'Permanent removal settings changed. Review the current state again.')
    if (value.action === 'enable') {
      if (row.state === 'active') fail(409, 'Permanent removal is already on.')
      if (lifecycleActive(store) === null)
        fail(
          409,
          `Permanent removal cannot be turned on. ${recordingPurgeReasonText['lifecycle-off']}`,
        )
    } else if (row.state === 'off') fail(409, 'Permanent removal is already off.')
    pendingReviews(store, actor.id, at)
    const key = id(),
      dwell =
        value.action === 'enable'
          ? (value.dwellDays ?? LIMITS.dwellDays.default) * DAY
          : row.dwell_ms
    store.run(
      'INSERT INTO recording_purge_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      dwell,
      digest(
        JSON.stringify({ key, actor: actor.id, account: actor.accountId, ...value, dwell, at }),
      ),
      at,
      at + RECORDING_PURGE_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(
      store.one('SELECT * FROM recording_purge_policy_previews WHERE id=?', key)!,
    )
  })
}

export function confirmRecordingPurgePolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): RecordingPurgePolicyReceipt {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingPurgeSchemaExists(store)) fail(404, 'This settings review is unavailable.')
  ensureRecordingPurgeSchema(store)
  settle(store)
  const applied = store.transaction(() => {
    const actor = administrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM recording_purge_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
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
      fail(409, 'Permanent removal settings changed after this review. Review again.')
    if (preview.action === 'enable' && (row.state === 'active' || lifecycleActive(store) === null))
      fail(
        409,
        `Permanent removal cannot be turned on. ${recordingPurgeReasonText['lifecycle-off']}`,
      )
    if (preview.action === 'disable' && row.state === 'off')
      fail(409, 'Permanent removal is already off.')
    const revision = row.revision + 1,
      state: RecordingPurgePolicyState = preview.action === 'enable' ? 'active' : 'off'
    store.run(
      "UPDATE recording_purge_policy SET state=?,revision=?,dwell_ms=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='recordings'",
      state,
      revision,
      preview.dwell_ms,
      actor.id,
      actor.accountId,
      preview.action,
      now(),
    )
    policyEvent(store, revision, preview.action, state, preview.dwell_ms, actor, preview.action)
    store.run(
      'UPDATE recording_purge_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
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
  const policy = recordingPurgePolicy(store)
  return {
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: policy.revision !== applied.revision,
    policy,
  }
}

// ----------------------------------------------- active effects and reconcile

const running = new WeakMap<Store, Map<string, Promise<void>>>()
const localRuns = (store: Store) => {
  let map = running.get(store)
  if (!map) running.set(store, (map = new Map()))
  return map
}
/** Resolves once every removal running in this process has settled (tests and shutdown). */
export async function recordingPurgeIdle(store: Store) {
  while (localRuns(store).size) await Promise.allSettled([...localRuns(store).values()])
}
const restoredMarker = (store: Store) =>
  !!store.one("SELECT 1 FROM settings WHERE key='recording_purge_restored'")
function interruptedOperations(store: Store) {
  if (!has(store, 'recording_purge_progress')) return []
  const local = localRuns(store)
  return store
    .all(
      "SELECT operation_id FROM recording_purge_progress WHERE state IN ('running','interrupted') ORDER BY operation_id",
    )
    .map((r) => r.operation_id as string)
    .filter((op) => !local.has(op))
}
/** Purge-owned claims that still exist and whose operation is not running here. */
function staleOwners(store: Store) {
  if (!has(store, 'recording_purge_claims') || !has(store, 'media_claims')) return []
  const local = localRuns(store)
  return store
    .all(
      `SELECT p.claim_id,p.owner,p.operation_id,p.resources,c.lease_until FROM recording_purge_claims p
       JOIN media_claims c ON c.id=p.claim_id AND c.owner=p.owner ORDER BY p.at,p.claim_id`,
    )
    .filter((r) => !local.has(r.operation_id))
}
const journalAhead = new WeakMap<Store, boolean>()
function reconcileReasons(store: Store): RecordingPurgeReconcileReason[] {
  const reasons: RecordingPurgeReconcileReason[] = []
  if (restoredMarker(store)) reasons.push('restored')
  if (interruptedOperations(store).length || interruptedRecordingPurgeReturns(store).length)
    reasons.push('interrupted')
  if (journalAhead.get(store)) reasons.push('journal-ahead')
  if (staleOwners(store).length) reasons.push('owners')
  return reasons
}

export function recordingPurgeStatus(store: Store, fresh: Fresh): RecordingPurgeStatus {
  administrator(store, fresh)
  if (recordingPurgeSchemaExists(store)) schemaVersion(store)
  settle(store)
  const policy = recordingPurgePolicy(store)
  const reasons =
    recordingPurgeSchemaExists(store) || restoredMarker(store) ? reconcileReasons(store) : []
  administrator(store, fresh)
  return {
    policy,
    lifecycleActive: lifecycleActive(store) !== null,
    configured: !!store.options.recordingsRoot,
    reconcile: { required: reasons.length > 0, reasons },
    enableExplanation: RECORDING_PURGE_ENABLE_EXPLANATION,
    disableExplanation: RECORDING_PURGE_DISABLE_EXPLANATION,
  }
}

// ------------------------------------------------------- recording facts

type Media = {
  state: 'available' | 'hidden' | 'purged'
  operationId: string | null
  revision: number
  updatedAt: number | null
}
function media(store: Store, recording: string): Media {
  let state: Media['state']
  try {
    state = recordingMediaState(store.db, recording)
  } catch {
    return fail(503, 'Recording media availability is unreadable. Nothing was changed.')
  }
  const row = has(store, 'dvr_recording_media')
    ? store.one('SELECT * FROM dvr_recording_media WHERE recording_id=?', recording)
    : undefined
  if (!row) return { state, operationId: null, revision: 0, updatedAt: null }
  if (
    !Number.isSafeInteger(row.revision) ||
    row.revision < 1 ||
    !Number.isSafeInteger(row.updated_at)
  )
    fail(503, 'Recording media availability is unreadable. Nothing was changed.')
  return { state, operationId: row.operation_id, revision: row.revision, updatedAt: row.updated_at }
}
function recordingRow(store: Store, recording: string) {
  if (!HEX32.test(recording)) fail(404, 'Recording unavailable.')
  return (
    store.one('SELECT * FROM dvr_recordings WHERE id=?', recording) ??
    fail(404, 'Recording unavailable.')
  )
}
const dwellMs = (store: Store) =>
  recordingPurgeSchemaExists(store) ? policyRow(store).dwell_ms : LIMITS.dwellDays.default * DAY
function purgeReasons(store: Store, r: Row, claims: boolean): RecordingPurgeReason[] {
  const reasons: RecordingPurgeReason[] = []
  const m = media(store, r.id)
  if (!store.options.recordingsRoot) reasons.push('storage-unconfigured')
  if (recordingPurgeSchemaExists(store) && reconcileReasons(store).length)
    reasons.push('reconcile-required')
  if (m.state === 'purged') reasons.push('purged')
  else if (m.state !== 'hidden') reasons.push('not-hidden')
  else if (!ownHide(store, m.operationId)) reasons.push('other-operation')
  else if ((m.updatedAt ?? Infinity) + dwellMs(store) > dwellNow(store)) reasons.push('dwell')
  if (!TERMINAL.includes(r.state) || r.lease_owner) reasons.push('not-finished')
  if (r.ends_at > now()) reasons.push('window-open')
  if (recordingPermanentlyKept(store, r.id)) reasons.push('kept')
  if (trimPending(store, r.id)) reasons.push('trim-pending')
  if (claims && mediaClaimConflict(store, 'lifecycle', [recordingMediaScope(r.id)]))
    reasons.push('in-use')
  return reasons
}
type Evidence = {
  id: string
  title: string
  revision: number
  operationId: string | null
  hiddenAt: number | null
  source: string
  keep: string
  storage: string
}
function evidence(store: Store, r: Row): Evidence {
  const m = media(store, r.id)
  const fragments = store.one(
    'SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
    r.id,
  )!
  return {
    id: r.id,
    title: String(r.title),
    revision: m.revision,
    operationId: m.operationId,
    hiddenAt: m.updatedAt,
    source: digest(
      JSON.stringify([
        r.profile_id,
        r.channel_id,
        r.state,
        r.ends_at,
        r.lease_owner ?? null,
        r.master ?? null,
        fragments.n,
        fragments.last,
      ]),
    ),
    keep: keepFingerprint(store, r.id),
    storage: storageFingerprint(store),
  }
}
const refusal = (reasons: RecordingPurgeReason[]) =>
  `This media cannot be permanently removed now. ${[...new Set(reasons)].map((r) => recordingPurgeReasonText[r]).join(' ')} Nothing was changed.`
const graphOf = (store: Store, recordings: string[]) => {
  try {
    return recordingArchivePurgeCandidates(store.db, recordings)
  } catch {
    return fail(503, 'Recording media references are unreadable. Nothing was changed.')
  }
}
const graphDigest = (g: ReturnType<typeof recordingArchivePurgeCandidates>) =>
  digest(JSON.stringify([g.exclusiveHashes, g.sharedHashes]))
const archiveIdentity = (store: Store) => {
  const value = store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value
  return typeof value === 'string' && HEX32.test(value)
    ? value
    : fail(503, 'Recording archive identity is unavailable.')
}
function lockArchive(store: Store) {
  const root = recordingStorage(store).root
  try {
    return new RecordingArchiveLock(root, archiveIdentity(store), 'removal')
  } catch (error) {
    if (error instanceof RecordingArchiveLockError)
      fail(
        error.code === 'busy' ? 409 : 503,
        error.code === 'busy'
          ? 'The recording archive is being backed up or maintained, or a removal helper is still running. Try again after it finishes. Nothing was changed.'
          : error.message,
      )
    throw error
  }
}
/** Under the exclusive lock: every journaled operation must be known to this database. */
async function assertJournalKnown(store: Store, paths: PurgePaths) {
  let layout
  try {
    layout = await readPurgeLayout(paths, archiveIdentity(store))
  } catch (error) {
    if (error instanceof PurgeLayoutError) fail(503, error.message)
    throw error
  }
  const candidates = (layout?.journals ?? []).filter(
    (op) =>
      (!has(store, 'recording_purge_operations') ||
        !store.one('SELECT 1 FROM recording_purge_operations WHERE id=?', op)) &&
      !knownRecordingPurgeReturn(store, op) &&
      !knownOrphanOperation(store, op) &&
      !knownOrphanPurgeOperation(store, op),
  )
  // Orphan journals are not removals: unknown ones gate orphan reconciliation.
  const unknown: string[] = []
  let orphans = 0,
    removals = 0
  for (const op of candidates) {
    let orphan: boolean
    try {
      orphan = await isOrphanJournal(paths, op)
      if (orphan) await readOrphanJournal(paths, archiveIdentity(store), op)
      // An unknown orphan-removal journal gates removal like an unknown staging.
      else if (await isOrphanPurgeJournal(paths, op)) {
        await readOrphanPurgeJournal(paths, archiveIdentity(store), op)
        removals++
        continue
      }
    } catch (error) {
      if (error instanceof PurgeLayoutError) fail(503, error.message)
      throw error
    }
    if (orphan) orphans++
    else unknown.push(op)
  }
  journalAhead.set(store, unknown.length > 0)
  if (unknown.length) fail(409, refusal(['reconcile-required']))
  if (orphans) fail(409, RECORDING_ORPHAN_RECONCILE_REQUIRED)
  if (removals) fail(409, RECORDING_ORPHAN_PURGE_RECONCILE_REQUIRED)
}

function operationRow(store: Store, operation: string) {
  return store.one('SELECT * FROM recording_purge_operations WHERE id=?', operation)
}
function operationDto(store: Store, row: Row): RecordingPurgeOperation {
  const progress = store.one(
    'SELECT state FROM recording_purge_progress WHERE operation_id=?',
    row.id,
  )
  const counts: RecordingPurgeCounts = {
    candidates: 0,
    removed: 0,
    shared: 0,
    inUse: 0,
    retained: 0,
    staged: 0,
    unknown: 0,
    missing: 0,
    removedBytes: 0,
    chargedBytes: 0,
  }
  for (const a of store.all(
    'SELECT outcome,bytes FROM recording_purge_assets WHERE operation_id=?',
    row.id,
  )) {
    counts.candidates++
    const o = a.outcome as Outcome
    if (o === 'removed') {
      counts.removed++
      counts.removedBytes += a.bytes
    } else if (o === 'shared') counts.shared++
    else if (o === 'missing') counts.missing++
    else {
      if (o === 'in-use') counts.inUse++
      else if (o === 'retained' || o === 'pending') counts.retained++
      else if (o === 'staged') counts.staged++
      else counts.unknown++
      counts.chargedBytes += a.bytes
    }
  }
  const items = store
    .all(
      'SELECT i.recording_id,r.title FROM recording_purge_operation_items i LEFT JOIN dvr_recordings r ON r.id=i.recording_id WHERE i.operation_id=? ORDER BY i.ordinal',
      row.id,
    )
    .map((i) => ({
      recordingId: i.recording_id,
      title: i.title == null ? 'Unknown recording' : String(i.title),
      current: i.title == null ? ('purged' as const) : media(store, i.recording_id).state,
    }))
  const state = (progress?.state ?? 'interrupted') as RecordingPurgeOperationState
  return {
    id: row.id,
    action: row.action,
    fromOperationId: row.from_operation_id ?? null,
    createdAt: row.created_at,
    note: row.note,
    state,
    active: localRuns(store).has(row.id),
    items,
    counts,
    canContinue:
      ['partial', 'not-moved', 'unknown'].includes(state) &&
      !continuationBlocked(store, row.id) &&
      continuationCandidates(store, row.id).length > 0 &&
      !store.one(
        "SELECT 1 FROM recording_purge_operations o JOIN recording_purge_progress p ON p.operation_id=o.id WHERE o.from_operation_id=? AND p.state='running'",
        row.id,
      ),
  }
}
/**
 * Facts that make every continuation of this chain refuse: its recordings are
 * no longer purged by its root (a return or later decision), a permanent keep
 * protects one of them, or a reviewed return touched the chain.
 */
function continuationBlocked(store: Store, operation: string) {
  const root = rootOperation(store, operation)
  if (recordingPurgeReturnTouched(store, root.id)) return true
  for (const item of store.all(
    'SELECT recording_id FROM recording_purge_operation_items WHERE operation_id=?',
    root.id,
  )) {
    const m = media(store, item.recording_id)
    if (m.state !== 'purged' || m.operationId !== root.id) return true
    if (
      store.one('SELECT 1 FROM dvr_recordings WHERE id=?', item.recording_id) &&
      recordingPermanentlyKept(store, item.recording_id)
    )
      return true
  }
  return false
}
function receipt(
  store: Store,
  operation: string | null,
  replayed: boolean,
  reconciled: number | null = null,
): RecordingPurgeReceipt {
  const row = operation ? operationRow(store, operation) : null
  if (operation && !row) fail(503, 'This receipt is unavailable.')
  return { operation: row ? operationDto(store, row) : null, reconciled, replayed }
}
export function recordingPurgeOperation(store: Store, fresh: Fresh, operation: string) {
  administrator(store, fresh)
  if (!HEX32.test(operation) || !has(store, 'recording_purge_operations'))
    fail(404, 'This operation is unavailable.')
  const row = operationRow(store, operation) ?? fail(404, 'This operation is unavailable.')
  const dto = operationDto(store, row)
  administrator(store, fresh)
  return dto
}
/** The removal operation that owns a recording's purged projection, if any. */
function owningOperation(store: Store, m: Media) {
  if (m.state !== 'purged' || !m.operationId || !has(store, 'recording_purge_operations'))
    return null
  const row = operationRow(store, m.operationId)
  return row ? operationDto(store, row) : null
}
export function recordingPurgeRecording(
  store: Store,
  fresh: Fresh,
  recording: string,
): RecordingPurgeRecording {
  administrator(store, fresh)
  const r = recordingRow(store, recording)
  settle(store)
  const m = media(store, r.id)
  const reasons = [...policyReasons(store), ...purgeReasons(store, r, true)]
  const hidden = m.state === 'hidden' && ownHide(store, m.operationId)
  const dto: RecordingPurgeRecording = {
    recordingId: r.id,
    title: String(r.title),
    state: m.state,
    revision: m.revision,
    operationId: m.operationId,
    hiddenAt: hidden ? m.updatedAt : null,
    eligibleAt:
      hidden && m.updatedAt !== null
        ? m.updatedAt + dwellMs(store) - (hooks.get(store)?.clockOffset ?? 0)
        : null,
    kept: recordingPermanentlyKept(store, r.id),
    canPurge: !reasons.length,
    reasons: [...new Set(reasons)],
    purge: owningOperation(store, m),
    return: recordingPurgeReturnAvailability(store, r.id),
  }
  administrator(store, fresh)
  return dto
}

// --------------------------------------------------------------- reviews

const itemSchema = z
  .object({
    id: z.string().regex(HEX32),
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    operationId: z.string().regex(HEX32),
  })
  .strict()
const purgePreviewSchema = z
  .object({
    items: z.array(itemSchema).min(1).max(LIMITS.recordings),
    note: z.string().max(LIMITS.note).optional(),
  })
  .strict()
const continuePreviewSchema = z
  .object({ operationId: z.string().regex(HEX32), note: z.string().max(LIMITS.note).optional() })
  .strict()
const reconcilePreviewSchema = z.object({ note: z.string().max(LIMITS.note).optional() }).strict()

type PurgeSnapshot = {
  kind: 'purge'
  recordings: Evidence[]
  graph: string
  removable: number
  shared: number
  bytes: number
  policy: { revision: number; lifecycle: number }
}
type ContinueSnapshot = {
  kind: 'continue'
  from: string
  candidates: string
  removable: number
  bytes: number
  policy: { revision: number; lifecycle: number }
}
type ReconcileSnapshot = {
  kind: 'reconcile'
  restored: boolean
  adopt: {
    operation: string
    action: 'purge' | 'continue'
    from: string | null
    recordings: string[]
    items: {
      hash: string
      owner: string
      item: string
      identity: AssetIdentity
      observed: PurgeObservation
    }[]
  }[]
  settle: { operation: string; items: { hash: string; observed: Outcome }[] }[]
  retire: { claim: string; owner: string; resources: string }[]
  /** Interrupted returns and return journals this database does not know. */
  returns: ReturnReconcile
}
function reviewDto(row: Row): RecordingPurgeReview {
  const s = JSON.parse(row.snapshot) as PurgeSnapshot | ContinueSnapshot | ReconcileSnapshot
  const findings: string[] = []
  if (s.kind === 'reconcile') {
    if (s.restored)
      findings.push(
        'This database was restored from a backup; recovery of hidden media resumes after reconciliation.',
      )
    for (const a of s.adopt) {
      const removed = a.items.filter((i) => i.observed === 'removed').length,
        unknown = a.items.filter((i) => i.observed === 'unknown').length
      findings.push(
        `An earlier removal of ${a.recordings.length} recording${a.recordings.length === 1 ? '' : 's'} this database does not know: ${removed} media item${removed === 1 ? '' : 's'} removed, ${unknown} unconfirmed. It will be recorded; nothing comes back.`,
      )
    }
    for (const o of s.settle) {
      const removed = o.items.filter((i) => i.observed === 'removed').length,
        unknown = o.items.filter((i) => i.observed === 'unknown').length
      findings.push(
        `An interrupted removal: ${removed} media item${removed === 1 ? '' : 's'} confirmed removed, ${unknown} unconfirmed, the rest kept.`,
      )
    }
    findings.push(...recordingPurgeReturnFindings(s.returns))
    if (s.retire.length)
      findings.push(
        `${s.retire.length} stopped removal protection record${s.retire.length === 1 ? '' : 's'} will be released.`,
      )
  }
  return {
    id: row.id,
    action: row.action,
    operationId: row.from_operation_id ?? null,
    digest: row.digest,
    expiresAt: row.expires_at,
    items:
      s.kind === 'purge'
        ? s.recordings.map((e) => ({ recordingId: e.id, title: e.title, revision: e.revision }))
        : [],
    counts:
      s.kind === 'purge'
        ? { removable: s.removable, shared: s.shared, bytes: s.bytes }
        : s.kind === 'continue'
          ? { removable: s.removable, shared: 0, bytes: s.bytes }
          : { removable: 0, shared: 0, bytes: 0 },
    findings,
    note: row.note,
    explanation:
      row.action === 'purge'
        ? RECORDING_PURGE_EXPLANATION
        : row.action === 'continue'
          ? RECORDING_PURGE_CONTINUE_EXPLANATION
          : RECORDING_PURGE_RECONCILE_EXPLANATION,
  }
}
function putReview(
  store: Store,
  fresh: Fresh,
  action: 'purge' | 'continue' | 'reconcile',
  from: string | null,
  snapshot: object,
  note: string,
) {
  const actor = administrator(store, fresh),
    at = now()
  pendingReviews(store, actor.id, at)
  const key = id(),
    serial = JSON.stringify(snapshot)
  store.run(
    'INSERT INTO recording_purge_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    key,
    action,
    actor.id,
    actor.accountId,
    from,
    serial,
    digest(
      JSON.stringify({
        key,
        action,
        actor: actor.id,
        account: actor.accountId,
        from,
        snapshot: serial,
        note,
        at,
      }),
    ),
    note,
    at,
    at + RECORDING_PURGE_REVIEW_MS,
    null,
    null,
  )
  return reviewDto(store.one('SELECT * FROM recording_purge_reviews WHERE id=?', key)!)
}
const policyFacts = (store: Store) => ({
  revision: policyRow(store).revision as number,
  lifecycle: lifecycleActive(store) ?? -1,
})
/** Upper bound of stored bytes whose last name a removal could drop (metadata only). */
async function assetBytes(store: Store, hashes: string[]) {
  const paths = purgePaths(recordingStorage(store).root)
  let bytes = 0
  for (const [n, hash] of hashes.entries()) {
    if (n % 128 === 127) await new Promise((r) => setImmediate(r))
    try {
      bytes += (await lstat(join(paths.assets, hash + '.bin'))).blocks * 512
    } catch {}
  }
  return bytes
}

function purgeSnapshot(
  store: Store,
  recordings: string[],
  expected?: { id: string; revision: number; operationId: string }[],
): Omit<PurgeSnapshot, 'bytes'> & { hashes: string[] } {
  const policy = policyReasons(store)
  if (policy.length) fail(409, refusal(policy))
  const snapshot: Evidence[] = []
  for (const [n, recording] of recordings.entries()) {
    const r = recordingRow(store, recording)
    const e = evidence(store, r)
    if (
      expected &&
      (e.revision !== expected[n].revision || e.operationId !== expected[n].operationId)
    )
      fail(409, 'This recording’s media state changed. Review the current state again.')
    const reasons = purgeReasons(store, r, true)
    if (reasons.length) fail(409, refusal(reasons))
    snapshot.push(e)
  }
  const g = graphOf(store, recordings)
  return {
    kind: 'purge',
    recordings: snapshot,
    graph: graphDigest(g),
    removable: g.exclusiveHashes.length,
    shared: g.sharedHashes.length,
    policy: policyFacts(store),
    hashes: g.exclusiveHashes,
  }
}

export async function previewRecordingPurge(
  store: Store,
  fresh: Fresh,
  input: unknown,
): Promise<RecordingPurgeReview> {
  administrator(store, fresh)
  const value = parse(purgePreviewSchema, input)
  if (new Set(value.items.map((i) => i.id)).size !== value.items.length)
    fail(400, 'Choose each recording only once.')
  if (!recordingPurgeSchemaExists(store)) fail(409, refusal(['policy-off']))
  ensureRecordingPurgeSchema(store)
  settle(store)
  const ids = value.items.map((i) => i.id),
    note = (value.note ?? '').trim()
  // Reading the journal requires the exclusive archive lock; nothing changes.
  await recordingStorage(store).usage()
  const lock = lockArchive(store)
  try {
    await assertJournalKnown(store, purgePaths(recordingStorage(store).root))
  } finally {
    lock.close()
  }
  const first = purgeSnapshot(store, ids, value.items)
  const bytes = await assetBytes(store, first.hashes)
  return store.transaction(() => {
    administrator(store, fresh)
    const { hashes: _h, ...again } = purgeSnapshot(store, ids, value.items)
    const { hashes: _f, ...reviewed } = first
    if (JSON.stringify(again) !== JSON.stringify(reviewed))
      fail(
        409,
        'This recording or its shared media changed while the review was prepared. Review again.',
      )
    return putReview(store, fresh, 'purge', null, { ...again, bytes }, note)
  })
}

/** Remaining work of an operation chain: kept (not unknown) items of the latest settled attempt. */
function continuationCandidates(store: Store, operation: string) {
  const chain = [operation]
  for (let next = operation; ;) {
    const later = store.one(
      "SELECT o.id FROM recording_purge_operations o JOIN recording_purge_progress p ON p.operation_id=o.id WHERE o.from_operation_id=? AND p.state<>'running' ORDER BY o.created_at DESC,o.id LIMIT 1",
      next,
    )
    if (!later) break
    chain.push(later.id)
    next = later.id
    if (chain.length > 64) break
  }
  const latest = new Map<string, Row>()
  for (const op of chain)
    for (const a of store.all(
      'SELECT * FROM recording_purge_assets WHERE operation_id=? ORDER BY ordinal',
      op,
    ))
      latest.set(a.hash, a)
  return [...latest.values()].filter((a) =>
    ['retained', 'in-use', 'staged', 'pending'].includes(a.outcome),
  )
}
function rootOperation(store: Store, operation: string): Row {
  let row = operationRow(store, operation)
  for (let n = 0; row?.from_operation_id && n < 64; n++)
    row = operationRow(store, row.from_operation_id)
  return row ?? fail(404, 'This operation is unavailable.')
}
function continueSnapshot(
  store: Store,
  from: string,
  claims = true,
): Omit<ContinueSnapshot, 'bytes'> & { rows: Row[] } {
  const policy = policyReasons(store)
  if (policy.length) fail(409, refusal(policy))
  if (reconcileReasons(store).length) fail(409, refusal(['reconcile-required']))
  const op = operationRow(store, from) ?? fail(404, 'This operation is unavailable.')
  const progress = store.one(
    'SELECT state FROM recording_purge_progress WHERE operation_id=?',
    from,
  )?.state
  if (!['partial', 'not-moved', 'unknown'].includes(progress))
    fail(409, 'Only an incomplete removal can be continued.')
  const root = rootOperation(store, op.id)
  // A reviewed return acted on this chain's private media: never continue it.
  if (recordingPurgeReturnTouched(store, root.id)) fail(409, refusal(['other-operation']))
  for (const item of store.all(
    'SELECT recording_id FROM recording_purge_operation_items WHERE operation_id=?',
    root.id,
  )) {
    const m = media(store, item.recording_id)
    if (m.state !== 'purged' || m.operationId !== root.id) fail(409, refusal(['other-operation']))
    const r = store.one('SELECT * FROM dvr_recordings WHERE id=?', item.recording_id)
    if (r && recordingPermanentlyKept(store, r.id)) fail(409, refusal(['kept']))
    if (r && claims && mediaClaimConflict(store, 'lifecycle', [recordingMediaScope(r.id)]))
      fail(409, refusal(['in-use']))
  }
  const rows = continuationCandidates(store, from)
  if (!rows.length) fail(409, 'Nothing removable remains for this operation.')
  return {
    kind: 'continue',
    from,
    candidates: digest(JSON.stringify(rows.map((r) => [r.hash, r.outcome, r.operation_id]))),
    removable: rows.length,
    policy: policyFacts(store),
    rows,
  }
}
export async function previewRecordingPurgeContinuation(
  store: Store,
  fresh: Fresh,
  input: unknown,
) {
  administrator(store, fresh)
  const value = parse(continuePreviewSchema, input)
  if (!recordingPurgeSchemaExists(store) || !operationRow(store, value.operationId))
    fail(404, 'This operation is unavailable.')
  ensureRecordingPurgeSchema(store)
  settle(store)
  const first = continueSnapshot(store, value.operationId)
  const bytes = first.rows.reduce((n, r) => n + (r.bytes ?? 0), 0)
  return store.transaction(() => {
    administrator(store, fresh)
    const { rows: _r, ...again } = continueSnapshot(store, value.operationId)
    const { rows: _f, ...reviewed } = first
    if (JSON.stringify(again) !== JSON.stringify(reviewed))
      fail(409, 'This removal changed. Review again.')
    return putReview(
      store,
      fresh,
      'continue',
      value.operationId,
      { ...again, bytes },
      (value.note ?? '').trim(),
    )
  })
}

// ---------------------------------------------------------------- confirm

class Replay extends Error {
  readonly operation: string | null
  constructor(operation: string | null) {
    super('replay')
    this.operation = operation
  }
}
class Stop extends Error {}
function loadReview(
  store: Store,
  fresh: Fresh,
  action: string,
  reviewId: string,
  digestValue: string,
) {
  const actor = administrator(store, fresh)
  const review =
    store.one(
      'SELECT * FROM recording_purge_reviews WHERE id=? AND action=? AND profile_id=? AND account_id=?',
      reviewId,
      action,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is unavailable.')
  if (review.digest !== digestValue)
    fail(409, 'This review changed. Review the current state again.')
  return { actor, review }
}
const claimEvidence =
  (store: Store, operation: string) => (reference: { id: string; owner: string }) => {
    store.run(
      'INSERT INTO recording_purge_claims VALUES (?,?,?,?,?)',
      reference.id,
      reference.owner,
      operation,
      JSON.stringify(
        store.all(
          'SELECT ordinal,scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal',
          reference.id,
        ),
      ),
      now(),
    )
  }
function audit(
  store: Store,
  kind: string,
  operation: string | null,
  recording: string | null,
  actor: { id: string | null; accountId: string | null },
  detail: string | null = null,
) {
  store.run(
    'INSERT INTO recording_purge_audit VALUES (?,?,?,?,?,?,?,?)',
    id(),
    now(),
    kind,
    operation,
    recording,
    actor.id,
    actor.accountId,
    detail,
  )
}

function sameSnapshot(
  store: Store,
  snapshot: PurgeSnapshot | ContinueSnapshot,
  recordings: string[],
  claims: boolean,
) {
  if (snapshot.kind === 'purge') {
    const { hashes: _h, ...current } = purgeSnapshot(
      store,
      recordings,
      snapshot.recordings.map((e) => ({
        id: e.id,
        revision: e.revision,
        operationId: e.operationId!,
      })),
    )
    void claims
    return JSON.stringify({ ...current, bytes: snapshot.bytes }) === JSON.stringify(snapshot)
  }
  const { rows: _r, ...current } = continueSnapshot(store, snapshot.from, claims)
  return JSON.stringify({ ...current, bytes: snapshot.bytes }) === JSON.stringify(snapshot)
}

export async function confirmRecordingPurge(
  store: Store,
  fresh: Fresh,
  action: 'purge' | 'continue',
  reviewId: string,
  input: unknown,
): Promise<RecordingPurgeReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingPurgeSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingPurgeSchema(store)
  settle(store)
  const first = loadReview(store, fresh, action, reviewId, value.digest).review
  if (first.confirmed_at !== null) return receipt(store, first.operation_id, true)
  const snapshot = JSON.parse(first.snapshot) as PurgeSnapshot | ContinueSnapshot
  const storage = recordingStorage(store)
  await storage.usage()
  const paths = purgePaths(storage.root)
  const operation = id()
  let lock: RecordingArchiveLock | undefined, claim: MediaClaim | undefined
  let recordings: string[] = []
  /** Before acquisition: fresh rights, expiry and the exact reviewed snapshot, including conflicts. */
  const fence = () => {
    const { review } = loadReview(store, fresh, action, reviewId, value.digest)
    if (review.confirmed_at !== null) throw new Replay(review.operation_id)
    if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
    lock!.check()
    if (!sameSnapshot(store, snapshot, recordings, true))
      fail(
        409,
        'This recording, its protection, its shared media or the settings changed. Review again.',
      )
  }
  // This operation's own owners are never "stale" to its own checks.
  let settleLocal!: () => void
  localRuns(store).set(operation, new Promise<void>((r) => (settleLocal = r)))
  const forget = () => {
    localRuns(store).delete(operation)
    settleLocal()
  }
  try {
    // Exclusive archive ownership before any journal or projection read.
    lock = lockArchive(store)
    await assertJournalKnown(store, paths)
    recordings =
      snapshot.kind === 'purge'
        ? snapshot.recordings.map((e) => e.id)
        : store
            .all(
              'SELECT recording_id FROM recording_purge_operation_items WHERE operation_id=? ORDER BY ordinal',
              rootOperation(store, snapshot.from).id,
            )
            .map((r) => r.recording_id)
    claim = acquireMediaClaim(store, 'lifecycle', recordings.map(recordingMediaScope), LEASE, {
      beforeAcquire: fence,
      acquired: claimEvidence(store, operation),
    })
  } catch (error) {
    claim?.release()
    lock?.close()
    forget()
    if (error instanceof Replay) return receipt(store, error.operation, true)
    const latest = store.one(
      'SELECT confirmed_at,operation_id FROM recording_purge_reviews WHERE id=?',
      reviewId,
    )
    if (latest?.confirmed_at != null && error instanceof HttpError && error.status === 409) {
      loadReview(store, fresh, action, reviewId, value.digest)
      return receipt(store, latest.operation_id, true)
    }
    throw error
  }
  let candidates: {
    hash: string
    owner: string | null
    item: string | null
    identity: string | null
    bytes: number
    stage: 'asset' | 'staged'
  }[]
  try {
    candidates = store.transaction(() => {
      claim!.check()
      // Our own recording owner now exists; every other fact is rechecked exactly.
      const actor = (() => {
        const { actor, review } = loadReview(store, fresh, action, reviewId, value.digest)
        if (review.confirmed_at !== null) throw new Replay(review.operation_id)
        if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
        lock!.check()
        const policy = policyReasons(store)
        if (policy.length) fail(409, refusal(policy))
        if (JSON.stringify(policyFacts(store)) !== JSON.stringify(snapshot.policy))
          fail(409, 'Permanent removal settings changed after this review. Review again.')
        return actor
      })()
      let list: typeof candidates
      if (snapshot.kind === 'purge') {
        for (const [n, recording] of recordings.entries()) {
          const r = recordingRow(store, recording)
          const reasons = purgeReasons(store, r, false)
          if (reasons.length) fail(409, refusal(reasons))
          if (JSON.stringify(evidence(store, r)) !== JSON.stringify(snapshot.recordings[n]))
            fail(409, 'This recording, its protection or its storage changed. Review again.')
        }
        const g = graphOf(store, recordings)
        if (graphDigest(g) !== snapshot.graph)
          fail(409, 'The shared media of these recordings changed. Review again.')
        list = g.exclusiveHashes.map((hash) => ({
          hash,
          owner: null,
          item: null,
          identity: null,
          bytes: 0,
          stage: 'asset' as const,
        }))
      } else {
        const { rows, ...current } = continueSnapshot(store, snapshot.from, false)
        if (JSON.stringify({ ...current, bytes: snapshot.bytes }) !== JSON.stringify(snapshot))
          fail(409, 'This removal changed. Review again.')
        list = rows.map((r) => {
          // A stopped older continuation could label an inherited private
          // source retained/in-use. Its exact pointer still names that source;
          // never fall back to the published name and stage a second copy.
          const staged =
            r.outcome === 'staged' ||
            (r.owner != null &&
              r.owner !== r.operation_id &&
              r.item_id != null &&
              r.identity != null)
          return {
            hash: r.hash,
            owner: staged ? r.owner : null,
            item: staged ? r.item_id : null,
            identity: staged ? r.identity : null,
            bytes: r.bytes,
            stage: staged ? ('staged' as const) : ('asset' as const),
          }
        })
      }
      const at = now()
      store.run(
        'INSERT INTO recording_purge_operations VALUES (?,?,?,?,?,?,?,?)',
        operation,
        action === 'purge' ? 'purge' : 'continue',
        reviewId,
        snapshot.kind === 'continue' ? snapshot.from : null,
        actor.id,
        actor.accountId,
        first.note,
        at,
      )
      store.run("INSERT INTO recording_purge_progress VALUES (?,'running',?)", operation, at)
      list.forEach((c, n) =>
        store.run(
          'INSERT INTO recording_purge_assets VALUES (?,?,?,?,?,?,?,?,?)',
          operation,
          n,
          c.hash,
          c.owner,
          c.item,
          c.identity,
          c.bytes,
          'pending',
          at,
        ),
      )
      recordings.forEach((recording, ordinal) => {
        const prior = media(store, recording)
        let revision: number | null = null
        if (snapshot.kind === 'purge') {
          revision = prior.revision + 1
          // Only from the exact reviewed hide; never overwrite a later decision.
          const changed = store.run(
            "UPDATE dvr_recording_media SET state='purged',operation_id=?,revision=?,updated_at=? WHERE recording_id=? AND state='hidden' AND operation_id=? AND revision=?",
            operation,
            revision,
            at,
            recording,
            snapshot.recordings[ordinal].operationId,
            prior.revision,
          ).changes
          if (changed !== 1) fail(409, 'This recording changed. Review again. Nothing was changed.')
        }
        store.run(
          'INSERT INTO recording_purge_operation_items VALUES (?,?,?,?,?,?,?)',
          operation,
          ordinal,
          recording,
          prior.state,
          prior.operationId,
          prior.revision,
          revision,
        )
        audit(
          store,
          action === 'purge' ? 'purge-started' : 'continue-started',
          operation,
          recording,
          actor,
        )
      })
      store.run(
        'UPDATE recording_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
        at,
        operation,
        reviewId,
      )
      return list
    })
  } catch (error) {
    claim!.release()
    lock!.close()
    forget()
    if (error instanceof Replay) return receipt(store, error.operation, true)
    throw error
  }
  // Effects continue in this process with the archive lock and claim held; the
  // reply waits briefly and reports the current, truthful state.
  const actorId = first.profile_id as string
  const work = runEffects(store, fresh, {
    operation,
    action,
    recordings,
    candidates,
    lock: lock!,
    claim: claim!,
    paths,
    actorId,
    policy: snapshot.policy,
  })
  localRuns(store).set(operation, work)
  void work.finally(forget)
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work,
    new Promise<void>((r) => (timer = setTimeout(r, hooks.get(store)?.replyWaitMs ?? 3000))),
  ])
  clearTimeout(timer)
  return receipt(store, operation, false)
}

// ----------------------------------------------------------------- effects

type Run = {
  operation: string
  action: 'purge' | 'continue'
  recordings: string[]
  candidates: {
    hash: string
    owner: string | null
    item: string | null
    identity: string | null
    bytes: number
    stage: 'asset' | 'staged'
  }[]
  lock: RecordingArchiveLock
  claim: MediaClaim
  paths: PurgePaths
  actorId: string
  policy: { revision: number; lifecycle: number }
}
const setOutcome = (
  store: Store,
  operation: string,
  hash: string,
  outcome: Outcome,
  extra: { owner?: string; item?: string; identity?: AssetIdentity; bytes?: number } = {},
) =>
  store.transaction(() => {
    store.run(
      'UPDATE recording_purge_assets SET outcome=?,owner=COALESCE(?,owner),item_id=COALESCE(?,item_id),identity=COALESCE(?,identity),bytes=COALESCE(?,bytes),updated_at=? WHERE operation_id=? AND hash=?',
      outcome,
      extra.owner ?? null,
      extra.item ?? null,
      extra.identity ? JSON.stringify(extra.identity) : null,
      extra.bytes ?? null,
      now(),
      operation,
      hash,
    )
  })
const observedOutcome = (o: PurgeObservation): Outcome =>
  o === 'retained'
    ? 'retained'
    : o === 'staged'
      ? 'staged'
      : o === 'removed'
        ? 'removed'
        : 'unknown'
const helperPath = (store: Store) =>
  store.options.mediaFilesystemHelper || '/usr/local/libexec/lantern-media-fs'

async function runEffects(store: Store, fresh: Fresh, run: Run) {
  const helper = helperPath(store)
  const signal = store.lifecycle.signal
  const claims = new Set<MediaClaim>()
  let journal: PurgeJournal | undefined
  let stopped = false
  let interrupted = false
  /** Fresh, synchronous authority/settings/ownership before every effect. No I/O. */
  const guard = () => {
    if (store.closed) throw new Stop()
    try {
      const actor = administrator(store, fresh)
      if (actor.id !== run.actorId) throw new Stop()
      if (
        policyReasons(store).length ||
        JSON.stringify(policyFacts(store)) !== JSON.stringify(run.policy)
      )
        throw new Stop()
      if (restoredMarker(store)) throw new Stop()
      // A positive keep may be committed by another admin after confirmation,
      // including while a helper is preparing its next effect. It stops all
      // later effects; already receipted removals remain truthful.
      if (run.recordings.some((recording) => recordingPermanentlyKept(store, recording)))
        throw new Stop()
      run.claim.check()
      run.lock.check()
    } catch {
      throw new Stop()
    }
  }
  const yieldTurn = () => new Promise<void>((r) => setImmediate(r))
  try {
    try {
      guard()
      await ensurePurgeLayout(run.paths, archiveIdentity(store))
      await point(store, 'claimed', { operation: run.operation })
      journal = await PurgeJournal.create(run.paths, archiveIdentity(store), run.operation, {
        kind: 'begin',
        action: run.action,
        from:
          run.action === 'continue'
            ? (operationRow(store, run.operation)!.from_operation_id as string)
            : null,
        recordings: run.recordings,
      })
      await point(store, 'journal', { operation: run.operation })
      // Charged bytes for every candidate (metadata only), so kept media is reported truthfully.
      for (let start = 0; start < run.candidates.length; start += 256) {
        const sizes: [number, string][] = []
        for (const c of run.candidates.slice(start, start + 256)) {
          if (c.stage === 'staged') continue
          const size = await lstat(join(run.paths.assets, c.hash + '.bin')).then(
            (s) => s.blocks * 512,
            () => 0,
          )
          sizes.push([size, c.hash])
        }
        store.transaction(() => {
          for (const [size, hash] of sizes)
            store.run(
              "UPDATE recording_purge_assets SET bytes=? WHERE operation_id=? AND hash=? AND outcome='pending'",
              size,
              run.operation,
              hash,
            )
        })
        await yieldTurn()
      }
    } catch (error) {
      stopped = true
      if (!(error instanceof Stop)) throw error
    }
    for (
      let start = 0, batch = 0;
      !stopped && start < run.candidates.length;
      start += 64, batch++
    ) {
      await yieldTurn()
      const slice = run.candidates.slice(start, start + 64)
      const batchClaims: MediaClaim[] = []
      const retain = (claim: MediaClaim) => {
        claims.add(claim)
        batchClaims.push(claim)
      }
      // Positive ownership of exactly these assets before any effect on them.
      const owned = new Set<string>()
      try {
        guard()
        const scopes = slice.map((c) => archiveAssetScope(c.hash))
        try {
          retain(
            acquireMediaClaim(store, 'lifecycle', scopes, LEASE, {
              beforeAcquire: guard,
              acquired: claimEvidence(store, run.operation),
            }),
          )
          slice.forEach((c) => owned.add(c.hash))
        } catch (error) {
          if (error instanceof Stop || !(error instanceof HttpError) || error.status !== 409)
            throw error
          for (const c of slice) {
            await yieldTurn()
            try {
              retain(
                acquireMediaClaim(store, 'lifecycle', [archiveAssetScope(c.hash)], LEASE, {
                  beforeAcquire: guard,
                  acquired: claimEvidence(store, run.operation),
                }),
              )
              owned.add(c.hash)
            } catch (e) {
              if (e instanceof Stop || !(e instanceof HttpError) || e.status !== 409) throw e
              setOutcome(store, run.operation, c.hash, 'in-use')
            }
          }
        }
        if (!owned.size) continue
        guard()
        // The shared reference rule, re-read under this ownership.
        const exclusive = new Set(graphOf(store, run.recordings).exclusiveHashes)
        const plan: PurgeJournalItem[] = []
        for (const c of slice.filter((c) => owned.has(c.hash))) {
          await yieldTurn()
          guard()
          if (!exclusive.has(c.hash)) {
            setOutcome(store, run.operation, c.hash, 'shared')
            continue
          }
          if (c.stage === 'staged') {
            plan.push({
              hash: c.hash,
              owner: c.owner!,
              item: c.item!,
              identity: JSON.parse(c.identity!),
              stage: 'staged',
            })
            continue
          }
          const inspected = await inspectAsset(run.paths, c.hash)
          if (inspected.state === 'missing') setOutcome(store, run.operation, c.hash, 'missing')
          else if (inspected.state === 'foreign') {
            // A foreign link, replacement or corrupt bytes: preserved, never touched.
            setOutcome(store, run.operation, c.hash, 'unknown')
          } else {
            const item = id()
            await ensureItemDirectory(run.paths, run.operation, item)
            setOutcome(store, run.operation, c.hash, 'pending', {
              owner: run.operation,
              item,
              identity: inspected.identity,
              bytes: inspected.bytes,
            })
            plan.push({
              hash: c.hash,
              owner: run.operation,
              item,
              identity: inspected.identity,
              stage: 'asset',
            })
          }
        }
        if (!plan.length) continue
        guard()
        await journal!.append({ kind: 'intent', batch, items: plan })
        await point(store, 'intent', { operation: run.operation })
        for (const p of plan) {
          await yieldTurn()
          guard()
          const state = { receipt: false }
          let outcome: Outcome
          try {
            outcome = await effect(store, run, helper, signal, journal!, p, guard, state)
          } catch (error) {
            // Stopped or failed mid-item: record only what is observed now.
            outcome = await observePurgeItem(run.paths, p, state.receipt).then(
              observedOutcome,
              () => 'unknown' as const,
            )
            setOutcome(store, run.operation, p.hash, outcome)
            throw error
          }
          setOutcome(store, run.operation, p.hash, outcome)
          if (outcome === 'unknown') throw new Stop()
        }
      } catch (error) {
        stopped = true
        if (!(error instanceof Stop)) throw error
      } finally {
        // Every helper, payload descriptor, receipt and observation of this
        // batch has settled. Publishers of these hashes can now continue;
        // later batches must not keep them waiting for the whole operation.
        for (const claim of batchClaims) if (claim.release()) claims.delete(claim)
        recordingStorage(store).invalidateUsage()
      }
    }
  } catch {
    // Journal, helper or database failure: what is already recorded stays; the
    // rest is settled from observation by an explicit reconciliation.
    stopped = true
    interrupted = true
  } finally {
    try {
      await journal?.close()
    } catch {
      interrupted = true
    }
    try {
      if (!store.closed) {
        if (interrupted)
          // A receipt may be durable while its SQL outcome failed. Pending
          // cannot mean untouched here: explicit reconciliation reads the journal.
          store.run(
            "UPDATE recording_purge_progress SET state='interrupted',updated_at=? WHERE operation_id=? AND state='running'",
            now(),
            run.operation,
          )
        else settleOperation(store, run.operation, null)
      }
    } catch {}
    // Release only after every helper and descriptor closed. A failed release
    // leaves a protective row for reconciliation.
    for (const c of claims) c.release()
    run.claim.release()
    run.lock.close()
  }
}

/** One asset: no-clobber move to private storage, then removal through a fresh hold. */
async function effect(
  store: Store,
  run: Run,
  helper: string,
  signal: AbortSignal,
  journal: PurgeJournal,
  p: PurgeJournalItem,
  guard: () => void,
  state: { receipt: boolean },
): Promise<Outcome> {
  const lifecycle = await lstat(run.paths.lifecycle, { bigint: true })
  const root = await lstat(run.paths.root, { bigint: true })
  const id6 = [p.identity.device, p.identity.inode, p.identity.size, p.identity.mtime, '1']
  const observe = async () => observedOutcome(await observePurgeItem(run.paths, p, false))
  if (p.stage === 'asset') {
    let moved
    try {
      moved = await runPurgeHelper(
        'move',
        [
          run.paths.root,
          run.paths.lifecycle,
          `assets/${p.hash}.bin`,
          `items/${p.owner}/${p.item}/main`,
          String(root.dev),
          String(root.ino),
          String(lifecycle.dev),
          String(lifecycle.ino),
          ...id6,
        ],
        { helper, lock: run.lock, check: guard, signal },
      )
    } catch (error) {
      if (error instanceof PurgeHelperError && error.effect === 'not-started') return observe()
      return 'unknown'
    }
    if (moved.outcome !== 'moved') return moved.outcome === 'refused' ? observe() : 'unknown'
    await point(store, 'moved', { operation: run.operation, hash: p.hash })
    guard()
  }
  let purged
  try {
    purged = await runPurgeHelper(
      'purge',
      [
        run.paths.lifecycle,
        String(lifecycle.dev),
        String(lifecycle.ino),
        `items/${p.owner}/${p.item}`,
        'main',
        `.hold-${p.item}`,
        ...id6,
      ],
      { helper, lock: run.lock, check: guard, signal },
    )
  } catch (error) {
    if (error instanceof PurgeHelperError && error.effect === 'not-started') return observe()
    return 'unknown'
  }
  if (purged.outcome !== 'purged') return purged.outcome === 'refused' ? observe() : 'unknown'
  await point(store, 'reported', { operation: run.operation, hash: p.hash })
  await journal.append({ kind: 'receipt', hash: p.hash, item: p.item, result: 'removed' })
  state.receipt = true
  await point(store, 'receipt', { operation: run.operation, hash: p.hash })
  return observedOutcome(await observePurgeItem(run.paths, p, true))
}

/** Final projection in one short transaction; pending items were never attempted. */
function settleOperation(
  store: Store,
  operation: string,
  actor: { id: string | null; accountId: string | null } | null,
) {
  store.transaction(() => {
    const progress = store.one(
      'SELECT state FROM recording_purge_progress WHERE operation_id=?',
      operation,
    )
    if (!progress || !['running', 'interrupted'].includes(progress.state)) return
    store.run(
      `UPDATE recording_purge_assets SET outcome=CASE
         WHEN owner IS NOT NULL AND owner<>operation_id THEN 'staged'
         ELSE 'retained' END,updated_at=? WHERE operation_id=? AND outcome='pending'`,
      now(),
      operation,
    )
    const rows = store
      .all('SELECT outcome FROM recording_purge_assets WHERE operation_id=?', operation)
      .map((r) => r.outcome as Outcome)
    const n = (o: Outcome) => rows.filter((r) => r === o).length
    const state: RecordingPurgeOperationState = n('unknown')
      ? 'unknown'
      : n('removed') || n('staged')
        ? n('retained') + n('in-use') + n('staged')
          ? 'partial'
          : 'purged'
        : n('retained') + n('in-use')
          ? 'not-moved'
          : 'purged'
    store.run(
      'UPDATE recording_purge_progress SET state=?,updated_at=? WHERE operation_id=?',
      state,
      now(),
      operation,
    )
    const op = operationRow(store, operation)!
    if (state === 'not-moved' && op.action === 'purge') {
      // Nothing was removed: the exact prior hide owns the media again.
      for (const item of store.all(
        'SELECT * FROM recording_purge_operation_items WHERE operation_id=?',
        operation,
      ))
        store.run(
          "UPDATE dvr_recording_media SET state='hidden',operation_id=?,revision=revision+1,updated_at=? WHERE recording_id=? AND state='purged' AND operation_id=? AND revision=?",
          item.prior_operation_id,
          now(),
          item.recording_id,
          operation,
          item.revision,
        )
    }
    audit(store, 'settled', operation, null, actor ?? { id: null, accountId: null }, state)
  })
}

// ---------------------------------------------------------- reconciliation

async function reconcileSnapshot(store: Store, paths: PurgePaths): Promise<ReconcileSnapshot> {
  const archive = archiveIdentity(store)
  let layout
  try {
    layout = await readPurgeLayout(paths, archive)
  } catch (error) {
    if (error instanceof PurgeLayoutError) fail(503, error.message)
    throw error
  }
  const journals = new Map<string, Awaited<ReturnType<typeof readPurgeJournal>>>()
  const returnJournals: ReturnJournalState[] = []
  for (const op of layout?.journals ?? []) {
    try {
      // A return journal has its own format; it is never read as a removal.
      if (knownRecordingPurgeReturn(store, op) || (await isReturnJournal(paths, op)))
        returnJournals.push(await readReturnJournal(paths, archive, op))
      // Orphan journals are validated here and adopted only by orphan reconciliation.
      else if (knownOrphanOperation(store, op) || (await isOrphanJournal(paths, op)))
        await validateOrphanJournal(store, paths, archive, op)
      // Orphan-removal journals likewise; adopted only by removal reconciliation.
      else if (knownOrphanPurgeOperation(store, op) || (await isOrphanPurgeJournal(paths, op)))
        await validateOrphanPurgeJournal(store, paths, archive, op)
      else journals.set(op, await readPurgeJournal(paths, archive, op))
    } catch (error) {
      if (error instanceof PurgeLayoutError) fail(503, error.message)
      throw error
    }
  }
  const adopt: ReconcileSnapshot['adopt'] = []
  for (const state of [...journals.values()].sort(
    (a, b) => a.firstAt - b.firstAt || a.operation.localeCompare(b.operation),
  )) {
    if (operationRow(store, state.operation)) continue
    const items = []
    for (const item of state.items.values()) {
      await new Promise((r) => setImmediate(r))
      items.push({
        hash: item.hash,
        owner: item.owner,
        item: item.item,
        identity: item.identity,
        observed: await observePurgeItem(paths, item, state.receipts.has(item.hash)),
      })
    }
    adopt.push({
      operation: state.operation,
      action: state.begin.action,
      from: state.begin.from,
      recordings: state.begin.recordings,
      items,
    })
  }
  const settleList: ReconcileSnapshot['settle'] = []
  for (const op of interruptedOperations(store)) {
    const journal = journals.get(op)
    const items: { hash: string; observed: Outcome }[] = []
    for (const a of store.all(
      'SELECT * FROM recording_purge_assets WHERE operation_id=? ORDER BY ordinal',
      op,
    )) {
      await new Promise((r) => setImmediate(r))
      const known = journal?.items.get(a.hash)
      if (known)
        items.push({
          hash: a.hash,
          observed: observedOutcome(
            await observePurgeItem(paths, known, journal!.receipts.has(a.hash)),
          ),
        })
      else if (['shared', 'in-use', 'missing', 'unknown', 'removed'].includes(a.outcome))
        items.push({ hash: a.hash, observed: a.outcome })
      // No intent was journaled: this operation never touched the bytes, but
      // it may have inherited a private slot from an earlier operation.
      else if (a.owner != null || a.item_id != null || a.identity != null) {
        let item: PurgeJournalItem | null = null
        try {
          if (HEX32.test(a.owner) && HEX32.test(a.item_id))
            item = {
              hash: a.hash,
              owner: a.owner,
              item: a.item_id,
              identity: identitySchema.parse(JSON.parse(a.identity)),
              stage: 'asset',
            }
        } catch {
          /* Unverifiable evidence stays protected. */
        }
        items.push({
          hash: a.hash,
          observed: item
            ? await observePurgeItem(paths, item, false).then(
                observedOutcome,
                () => 'unknown' as const,
              )
            : 'unknown',
        })
      } else
        items.push({
          hash: a.hash,
          observed: await lstat(join(paths.assets, a.hash + '.bin')).then(
            () => 'retained' as const,
            (error) =>
              (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? ('missing' as const)
                : ('unknown' as const),
          ),
        })
    }
    settleList.push({ operation: op, items })
  }
  const retire = staleOwners(store)
    .filter((r) => r.lease_until <= now())
    .map((r) => ({
      claim: r.claim_id as string,
      owner: r.owner as string,
      resources: r.resources as string,
    }))
  const returns = await recordingPurgeReturnReconcileSnapshot(store, paths, returnJournals)
  return {
    kind: 'reconcile',
    restored: restoredMarker(store),
    adopt,
    settle: settleList,
    retire,
    returns,
  }
}
export async function previewRecordingPurgeReconcile(store: Store, fresh: Fresh, input: unknown) {
  administrator(store, fresh)
  const value = parse(reconcilePreviewSchema, input)
  // A pre-lifecycle backup has neither schema. Reconciliation can initialize
  // their off defaults without enabling hide/recovery or permanent removal.
  ensureRecordingLifecycleSchema(store)
  ensureRecordingPurgeSchema(store)
  ensureRecordingPurgeReturnSchema(store)
  const storage = recordingStorage(store)
  await storage.usage()
  const lock = lockArchive(store)
  let snapshot: ReconcileSnapshot
  try {
    snapshot = await reconcileSnapshot(store, purgePaths(storage.root))
  } finally {
    lock.close()
  }
  journalAhead.set(store, snapshot.adopt.length + snapshot.returns.adopt.length > 0)
  if (
    !snapshot.restored &&
    !snapshot.adopt.length &&
    !snapshot.settle.length &&
    !snapshot.retire.length &&
    !snapshot.returns.adopt.length &&
    !snapshot.returns.settle.length
  )
    fail(409, 'Nothing needs reconciliation.')
  return store.transaction(() =>
    putReview(store, fresh, 'reconcile', null, snapshot, (value.note ?? '').trim()),
  )
}
export async function confirmRecordingPurgeReconcile(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingPurgeReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingPurgeSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingPurgeSchema(store)
  ensureRecordingPurgeReturnSchema(store)
  const first = loadReview(store, fresh, 'reconcile', reviewId, value.digest).review
  if (first.confirmed_at !== null)
    return receipt(store, null, true, JSON.parse(first.operation_id ?? '0'))
  const storage = recordingStorage(store)
  await storage.usage()
  const lock = lockArchive(store)
  try {
    // Exclusive ownership positively excludes every removal helper and reader:
    // each removal holds this lock until all its I/O closed.
    const current = await reconcileSnapshot(store, purgePaths(storage.root))
    const reviewed = JSON.parse(first.snapshot) as ReconcileSnapshot
    if (JSON.stringify(current) !== JSON.stringify(reviewed))
      fail(409, 'The archive or database changed since this review. Review again.')
    const applied = store.transaction(() => {
      const { actor, review } = loadReview(store, fresh, 'reconcile', reviewId, value.digest)
      if (review.confirmed_at !== null) throw new Replay(null)
      if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
      lock.check()
      const at = now()
      for (const a of reviewed.adopt) {
        if (operationRow(store, a.operation)) continue
        store.run(
          'INSERT INTO recording_purge_operations VALUES (?,?,?,?,?,?,?,?)',
          a.operation,
          'adopted',
          reviewId,
          a.from && operationRow(store, a.from) ? a.from : null,
          actor.id,
          actor.accountId,
          `Recorded from the archive (${a.action}).`,
          at,
        )
        store.run(
          "INSERT INTO recording_purge_progress VALUES (?,'interrupted',?)",
          a.operation,
          at,
        )
        a.items.forEach((item, n) =>
          store.run(
            'INSERT INTO recording_purge_assets VALUES (?,?,?,?,?,?,?,?,?)',
            a.operation,
            n,
            item.hash,
            item.owner,
            item.item,
            JSON.stringify(item.identity),
            Number(item.identity.size),
            observedOutcome(item.observed),
            at,
          ),
        )
        // A shared-only purge has no intents: its references were deliberately
        // dropped, and a later purge may have removed every shared byte. A bare
        // begin record cannot prove a not-moved outcome after a database restore.
        const affected = !a.items.length || a.items.some((i) => i.observed !== 'retained')
        a.recordings.forEach((recording, ordinal) => {
          const exists = !!store.one('SELECT 1 FROM dvr_recordings WHERE id=?', recording)
          const prior = exists
            ? media(store, recording)
            : { state: 'available', operationId: null, revision: 0 }
          let revision: number | null = null
          // Bytes are gone or unconfirmed: the restored row may no longer offer them.
          if (exists && affected && prior.state !== 'purged') {
            revision = prior.revision + 1
            store.run(
              `INSERT INTO dvr_recording_media(recording_id,state,operation_id,revision,updated_at) VALUES (?,'purged',?,?,?)
               ON CONFLICT(recording_id) DO UPDATE SET state='purged',operation_id=excluded.operation_id,revision=excluded.revision,updated_at=excluded.updated_at
               WHERE dvr_recording_media.revision=?`,
              recording,
              a.operation,
              revision,
              at,
              prior.revision,
            )
          }
          store.run(
            'INSERT INTO recording_purge_operation_items VALUES (?,?,?,?,?,?,?)',
            a.operation,
            ordinal,
            recording,
            prior.state,
            prior.operationId,
            prior.revision,
            revision,
          )
          audit(store, 'adopted', a.operation, recording, actor)
        })
      }
      for (const s of reviewed.settle)
        for (const item of s.items)
          store.run(
            'UPDATE recording_purge_assets SET outcome=?,updated_at=? WHERE operation_id=? AND hash=?',
            item.observed,
            at,
            s.operation,
            item.hash,
          )
      for (const r of reviewed.retire) {
        const actual = JSON.stringify(
          store.all(
            'SELECT ordinal,scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal',
            r.claim,
          ),
        )
        if (actual !== r.resources) fail(409, 'A removal protection record changed. Review again.')
        store.run(
          "DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?",
          r.claim,
          r.owner,
          at,
        )
        audit(store, 'owner-retired', null, null, actor, r.claim)
      }
      // After the removal journals they depend on were adopted above.
      applyRecordingPurgeReturnReconcile(store, reviewed.returns, reviewId, actor)
      store.run("DELETE FROM settings WHERE key='recording_purge_restored'")
      const count =
        reviewed.adopt.length +
        reviewed.settle.length +
        reviewed.returns.adopt.length +
        reviewed.returns.settle.length
      store.run(
        'UPDATE recording_purge_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
        at,
        JSON.stringify(count),
        reviewId,
      )
      audit(
        store,
        'reconciled',
        null,
        null,
        actor,
        JSON.stringify({
          adopted: reviewed.adopt.length,
          settled: reviewed.settle.length,
          retired: reviewed.retire.length,
          returnsAdopted: reviewed.returns.adopt.length,
          returnsSettled: reviewed.returns.settle.length,
        }),
      )
      return { actor, count }
    })
    for (const op of [
      ...reviewed.adopt.map((a) => a.operation),
      ...reviewed.settle.map((s) => s.operation),
    ])
      settleOperation(store, op, applied.actor)
    journalAhead.set(store, false)
    recordingStorage(store).invalidateUsage()
    return receipt(store, null, false, applied.count)
  } catch (error) {
    if (error instanceof Replay)
      return receipt(
        store,
        null,
        true,
        JSON.parse(
          store.one('SELECT operation_id FROM recording_purge_reviews WHERE id=?', reviewId)
            ?.operation_id ?? '0',
        ),
      )
    throw error
  } finally {
    lock.close()
  }
}

/**
 * Narrow internals for the reviewed return of staged media
 * (recording-purge-return.ts). Read at call time only.
 */
export const recordingPurgeInternals = {
  media,
  operationRow,
  lockArchive,
  archiveIdentity,
  assertJournalKnown,
  claimEvidence,
  localRuns,
  reconcileReasons,
  restoredMarker,
  helperPath,
  point,
  replyWaitMs: (store: Store) => hooks.get(store)?.replyWaitMs ?? 3000,
}
