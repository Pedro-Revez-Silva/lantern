/**
 * Reviewed staging, recovery and reconciliation of unreferenced recording
 * archive assets (docs/recording-orphan-workflow.md). Off by default, separate
 * from recording hide/recovery, permanent removal and library lifecycle.
 *
 * Order of one staging: unrestricted native administrator after the body; the
 * archive's exclusive `.owner` flock through OrphanArchive (held until every
 * read and helper closes); exact content/identity verification of the
 * reviewed files; one positive 30-second lifecycle owner on every asset scope
 * and physical identity, acquired with a synchronous fresh recheck of rights,
 * review expiry, policy, clocks, references and ownership under its write
 * lock; one short transaction recording the immutable operation before any
 * effect; then the native no-clobber move-v1 per asset, with the archive lock
 * inherited as fd 3 and the same synchronous recheck immediately before each
 * permission. Observed results are recorded while exclusion is still held.
 * No SQLite write transaction spans file I/O, a helper or an await.
 *
 * Nothing here is automatic, deletes bytes, deletes rows or retries an effect.
 * A lost or unreadable result stays unknown until an explicit reconciliation
 * records what the archive shows.
 */
import { z } from 'zod'
import { lstatSync, type BigIntStats } from 'node:fs'
import { lstat, opendir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  RECORDING_ORPHAN_DISABLE_EXPLANATION,
  RECORDING_ORPHAN_ENABLE_EXPLANATION,
  RECORDING_ORPHAN_LIMITS as LIMITS,
  RECORDING_ORPHAN_RECONCILE_EXPLANATION,
  RECORDING_ORPHAN_RECOVER_EXPLANATION,
  RECORDING_ORPHAN_REVIEW_MS,
  RECORDING_ORPHAN_STAGE_EXPLANATION,
  recordingOrphanAssetReasonText,
  recordingOrphanReasonText,
  type RecordingOrphanAssetReason,
  type RecordingOrphanCounts,
  type RecordingOrphanItem,
  type RecordingOrphanLocation,
  type RecordingOrphanOperation,
  type RecordingOrphanOperations,
  type RecordingOrphanOperationState,
  type RecordingOrphanOutcome,
  type RecordingOrphanPolicy,
  type RecordingOrphanPolicyReceipt,
  type RecordingOrphanPolicyReview,
  type RecordingOrphanReason,
  type RecordingOrphanReceipt,
  type RecordingOrphanReconcileReason,
  type RecordingOrphanReview,
  type RecordingOrphanSkipped,
  type RecordingOrphanStatus,
} from '../lib/recording-orphans.ts'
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
  OrphanArchive,
  type OrphanMovePlan,
  type OrphanMoveResult,
} from './recording-orphan-filesystem.ts'
import {
  isOrphanJournal,
  readOrphanJournal,
  type OrphanJournalItem,
  type OrphanJournalState,
} from './recording-orphan-journal.ts'
import { recordingOrphanMetadata, type OrphanMetadataOwner } from './recording-orphan-inventory.ts'
import {
  acquireRecordingOrphanOwner,
  ensureRecordingOrphanClaimSchema,
  settleRecordingOrphanOwners,
  type RecordingOrphanOwner,
} from './recording-orphan-ownership.ts'
import {
  PurgeLayoutError,
  identitySchema,
  purgePaths,
  readPurgeStructure,
  type AssetIdentity,
  type PurgePaths,
} from './recording-purge-fs.ts'
import { observeReturnItem, verifyPublished } from './recording-purge-return-fs.ts'

const HEX32 = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const HOUR = 3600 * 1000
const MAX_BYTES = 24n * 1048576n
const SCHEMA_VERSION = '1'
const OUTCOMES: RecordingOrphanOutcome[] = [
  'pending',
  'staged',
  'returned',
  'matching',
  'not-moved',
  'conflict',
  'unknown',
  'missing',
]
const LOCATIONS: RecordingOrphanLocation[] = ['published', 'private', 'both', 'missing', 'unknown']

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
export const recordingOrphanSchemaExists = (store: Store) => has(store, 'recording_orphan_policy')
const ready = new WeakSet<Store>()
const IMMUTABLE = [
  'recording_orphan_policy_events',
  'recording_orphan_operations',
  'recording_orphan_operation_items',
  'recording_orphan_audit',
]
function schemaVersion(store: Store) {
  const version = store.one("SELECT value FROM settings WHERE key='recording_orphan_schema'")?.value
  if (version !== undefined && version !== SCHEMA_VERSION)
    fail(503, 'Orphan media data was written by a different Lantern version. Nothing was changed.')
}
/** Only explicit reviewed actions initialize this, outside other transactions. */
export function ensureRecordingOrphanWorkflowSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction) fail(503, 'Orphan media must be initialized before this transaction.')
  schemaVersion(store)
  ensureRecordingOrphanClaimSchema(store)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_orphan_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      profile_id TEXT, account_id TEXT, storage TEXT, reason TEXT, updated_at INTEGER
    );
    INSERT OR IGNORE INTO recording_orphan_policy(id,state,revision) VALUES ('recordings','off',0);
    CREATE TABLE IF NOT EXISTS recording_orphan_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, profile_id TEXT,
      account_id TEXT, state TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('stage','recover','reconcile')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, from_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, operation_id TEXT
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_operations (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('stage','recover')),
      adopted INTEGER NOT NULL CHECK(adopted IN (0,1)), review_id TEXT NOT NULL,
      from_operation_id TEXT, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      note TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_operation_items (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_operations(id), ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, owner TEXT NOT NULL, item TEXT NOT NULL, identity TEXT NOT NULL,
      bytes INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );
    CREATE INDEX IF NOT EXISTS recording_orphan_items_hash ON recording_orphan_operation_items(hash);
    CREATE TABLE IF NOT EXISTS recording_orphan_progress (
      operation_id TEXT PRIMARY KEY REFERENCES recording_orphan_operations(id),
      state TEXT NOT NULL CHECK(state IN ('running','complete','partial','not-moved','unknown','interrupted')),
      verified INTEGER NOT NULL CHECK(verified IN (0,1)), updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_outcomes (
      operation_id TEXT NOT NULL REFERENCES recording_orphan_operations(id), hash TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','staged','returned','matching','not-moved','conflict','unknown','missing')),
      location TEXT NOT NULL CHECK(location IN ('published','private','both','missing','unknown')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(operation_id,hash)
    );
    CREATE TABLE IF NOT EXISTS recording_orphan_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      profile_id TEXT, account_id TEXT, detail TEXT
    );
    INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_orphan_schema','${SCHEMA_VERSION}');
  `)
    for (const table of IMMUTABLE)
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Orphan media evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline in operations.ts so the offline CLI imports
 * no runtime module. Staging turns off, unconfirmed reviews are forgotten,
 * running operations become interrupted, every operation's private files need
 * a fresh observation and the archive needs a reviewed reconciliation (which
 * also adopts journals this backup does not know). No byte action.
 */
export const RECORDING_ORPHAN_RESTORE_SQL = [
  'DELETE FROM recording_orphan_policy_previews WHERE confirmed_at IS NULL',
  'DELETE FROM recording_orphan_reviews WHERE confirmed_at IS NULL',
  "INSERT INTO recording_orphan_policy_events(id,revision,action,profile_id,account_id,state,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off','restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_orphan_policy WHERE state<>'off'",
  "UPDATE recording_orphan_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
  "UPDATE recording_orphan_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
  'UPDATE recording_orphan_progress SET verified=0',
]
/** Applied to every restored database with recordings, even before this feature existed. */
export const RECORDING_ORPHAN_RESTORED_MARKER_SQL =
  "INSERT INTO settings(key,value) VALUES ('recording_orphan_restored',lower(hex(randomblob(16)))) ON CONFLICT(key) DO UPDATE SET value=excluded.value"

// ------------------------------------------------------- test-only hooks

type Hooks = {
  /** Async crash/race injection at a named workflow boundary. */
  point?: (name: string, detail: { operation: string }) => void | Promise<void>
  /** Synchronous injection inside the guard immediately before a native permission. */
  checked?: (phase: 'review' | 'committed', detail: { operation: string }) => void
  replyWaitMs?: number
}
const hooks = new WeakMap<Store, Hooks>()
export const setRecordingOrphanTestHooks = (store: Store, value: Hooks) => hooks.set(store, value)
const now = () => Date.now()
const point = async (store: Store, name: string, operation: string) => {
  await hooks.get(store)?.point?.(name, { operation })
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
  store.one("SELECT * FROM recording_orphan_policy WHERE id='recordings'") ??
  fail(503, 'Orphan media settings are unavailable.')
const policyDto = (row: Row | null): RecordingOrphanPolicy => ({
  state: row?.state ?? 'off',
  revision: row?.revision ?? 0,
  changedAt: row?.updated_at ?? null,
  reason: row?.reason ?? null,
})
function policyEvent(
  store: Store,
  revision: number,
  action: string,
  state: string,
  actor: { id: string | null; accountId: string | null },
  reason: string | null,
) {
  store.run(
    'INSERT INTO recording_orphan_policy_events VALUES (?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    actor.id,
    actor.accountId,
    state,
    reason,
    now(),
  )
}
/** The lifecycle policy row itself (persistent dependency), not this process's cutover. */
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
  if (store.closed || !recordingOrphanSchemaExists(store)) return
  const row = policyRow(store)
  if (row.state !== 'active' || !observedReason(store, row)) {
    observedPauses.delete(store)
    return
  }
  const observed = observedPauses.get(store)!
  // The refusing caller must unwind first; retain the observation if this
  // independent pause write also fails, and never pause a newer reviewed row.
  if (store.db.isTransaction) return
  store.transaction(() => {
    const current = policyRow(store)
    if (current.state !== 'active' || current.revision !== observed.revision) return
    store.run(
      "UPDATE recording_orphan_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='recordings'",
      current.revision + 1,
      observed.reason,
      now(),
    )
    policyEvent(
      store,
      current.revision + 1,
      'paused',
      'paused',
      { id: null, accountId: null },
      observed.reason,
    )
  })
  if (observedPauses.get(store) === observed) observedPauses.delete(store)
}
const settle = (store: Store) => {
  // Follows (never enables) strict viewer cutover; pause detection writes.
  recordingLifecyclePolicy(store)
  pauseIfOrphaned(store)
}
export function recordingOrphanPolicy(store: Store): RecordingOrphanPolicy {
  if (!recordingOrphanSchemaExists(store)) return policyDto(null)
  pauseIfOrphaned(store)
  return policyDto(policyRow(store))
}
const purgeRestored = (store: Store) =>
  !!store.one("SELECT 1 FROM settings WHERE key='recording_purge_restored'")
const orphanRestored = (store: Store) =>
  !!store.one("SELECT 1 FROM settings WHERE key='recording_orphan_restored'")

/** Archive facts every orphan effect needs; recovery needs only these. */
function archiveReasons(store: Store): RecordingOrphanReason[] {
  const reasons: RecordingOrphanReason[] = []
  if (!store.options.recordingsRoot || !knownArchive(store)) reasons.push('storage-unconfigured')
  if (reconcileReasons(store).length) reasons.push('reconcile-required')
  if (purgeRestored(store)) reasons.push('removal-reconcile-required')
  return reasons
}
function stageReasons(store: Store): RecordingOrphanReason[] {
  const reasons: RecordingOrphanReason[] = []
  if (!recordingOrphanSchemaExists(store)) reasons.push('policy-off')
  else {
    const row = policyRow(store)
    if (row.state === 'off') reasons.push('policy-off')
    else if (row.state === 'paused' || observedReason(store, row)) reasons.push('policy-paused')
  }
  if (!lifecycleRowActive(store)) reasons.push('lifecycle-off')
  else if (lifecycleActive(store) === null) reasons.push('server-draining')
  return [...reasons, ...archiveReasons(store)]
}
const policyFacts = (store: Store) => ({
  revision: policyRow(store).revision as number,
  lifecycle: lifecycleActive(store) ?? -1,
  storage: storageFingerprint(store),
})
const refusal = (reasons: RecordingOrphanReason[]) =>
  `${[...new Set(reasons)].map((r) => recordingOrphanReasonText[r]).join(' ')} Nothing was changed.`

const policyPreviewSchema = z
  .object({
    action: z.enum(['enable', 'disable']),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
const confirmSchema = z
  .object({ digest: z.string().regex(HEX64), acknowledge: z.literal(true) })
  .strict()
const note = z.string().max(LIMITS.note).optional()
const hashes = z
  .array(z.string().regex(HEX64))
  .min(1)
  .max(LIMITS.assets)
  .refine((h) => new Set(h).size === h.length)
const stagePreviewSchema = z.object({ hashes, note }).strict()
const recoverPreviewSchema = z
  .object({ operationId: z.string().regex(HEX32), hashes: hashes.optional(), note })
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
    fail(400, 'Choose 1 to 8 distinct orphan media ids.')
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the orphan media fields.')
}
function pendingReviews(store: Store, profile: string, at: number) {
  store.run(
    'DELETE FROM recording_orphan_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    at,
  )
  store.run('DELETE FROM recording_orphan_reviews WHERE confirmed_at IS NULL AND expires_at<=?', at)
  const n =
    store.one(
      'SELECT COUNT(*) n FROM recording_orphan_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n +
    store.one(
      'SELECT COUNT(*) n FROM recording_orphan_reviews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing orphan review before creating another.')
}
const policyReviewDto = (row: Row): RecordingOrphanPolicyReview => ({
  id: row.id,
  action: row.action,
  revision: row.revision,
  digest: row.digest,
  expiresAt: row.expires_at,
  explanation:
    row.action === 'enable'
      ? RECORDING_ORPHAN_ENABLE_EXPLANATION
      : RECORDING_ORPHAN_DISABLE_EXPLANATION,
})
/** Turning on requires everything staging needs except the policy itself. */
function enableRefusals(store: Store) {
  return stageReasons(store).filter((r) => r !== 'policy-off' && r !== 'policy-paused')
}

export function previewRecordingOrphanPolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingOrphanPolicyReview {
  administrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  ensureRecordingOrphanWorkflowSchema(store)
  settle(store)
  return store.transaction(() => {
    const actor = administrator(store, fresh),
      row = policyRow(store),
      at = now()
    if (row.revision !== value.expectedRevision)
      fail(409, 'Orphan staging settings changed. Review the current state again.')
    if (value.action === 'enable') {
      if (row.state === 'active') fail(409, 'Orphan staging is already on.')
      const reasons = enableRefusals(store)
      if (reasons.length) fail(409, `Orphan staging cannot be turned on. ${refusal(reasons)}`)
    } else if (row.state === 'off') fail(409, 'Orphan staging is already off.')
    pendingReviews(store, actor.id, at)
    const key = id()
    store.run(
      'INSERT INTO recording_orphan_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      digest(
        JSON.stringify({
          key,
          actor: actor.id,
          account: actor.accountId,
          ...value,
          storage: storageFingerprint(store),
          at,
        }),
      ),
      at,
      at + RECORDING_ORPHAN_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(
      store.one('SELECT * FROM recording_orphan_policy_previews WHERE id=?', key)!,
    )
  })
}

export function confirmRecordingOrphanPolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): RecordingOrphanPolicyReceipt {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingOrphanSchemaExists(store)) fail(404, 'This settings review is unavailable.')
  ensureRecordingOrphanWorkflowSchema(store)
  settle(store)
  const applied = store.transaction(() => {
    const actor = administrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM recording_orphan_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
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
      fail(409, 'Orphan staging settings changed after this review. Review again.')
    if (preview.action === 'enable') {
      if (row.state === 'active') fail(409, 'Orphan staging is already on.')
      const reasons = enableRefusals(store)
      if (reasons.length) fail(409, `Orphan staging cannot be turned on. ${refusal(reasons)}`)
    } else if (row.state === 'off') fail(409, 'Orphan staging is already off.')
    const revision = row.revision + 1,
      state = preview.action === 'enable' ? 'active' : 'off'
    store.run(
      "UPDATE recording_orphan_policy SET state=?,revision=?,profile_id=?,account_id=?,storage=?,reason=?,updated_at=? WHERE id='recordings'",
      state,
      revision,
      actor.id,
      actor.accountId,
      storageFingerprint(store),
      preview.action,
      now(),
    )
    policyEvent(store, revision, preview.action, state, actor, preview.action)
    store.run(
      'UPDATE recording_orphan_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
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
  const policy = recordingOrphanPolicy(store)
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
/** Resolves once every orphan operation running in this process has settled. */
export async function recordingOrphanIdle(store: Store) {
  while (localRuns(store).size) await Promise.allSettled([...localRuns(store).values()])
}
function interruptedOperations(store: Store, limit = LIMITS.reconcile + 1) {
  if (!has(store, 'recording_orphan_progress')) return []
  const local = localRuns(store)
  // Bounded by local runs plus one page; the reconciliation review pages the rest.
  return store
    .all(
      "SELECT operation_id FROM recording_orphan_progress WHERE state IN ('running','interrupted') ORDER BY updated_at,operation_id LIMIT ?",
      limit + local.size,
    )
    .map((r) => r.operation_id as string)
    .filter((op) => !local.has(op))
    .slice(0, limit)
}
function unverifiedOperations(store: Store, limit = LIMITS.reconcile + 1) {
  if (!has(store, 'recording_orphan_progress')) return []
  return store
    .all(
      "SELECT operation_id FROM recording_orphan_progress WHERE verified=0 AND state NOT IN ('running','interrupted') ORDER BY updated_at,operation_id LIMIT ?",
      limit,
    )
    .map((r) => r.operation_id as string)
}
/** Feature-owned owners still present whose operation is not running here (bounded page). */
function staleOwners(store: Store) {
  if (!has(store, 'recording_orphan_claims') || !has(store, 'media_claims')) return []
  const local = localRuns(store)
  // Owners of reviewed removals (their immutable plan says so) are settled by
  // removal reconciliation, including one whose operation was never recorded.
  return store
    .all(
      `SELECT k.operation,c.lease_until FROM recording_orphan_claims k
       JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
       WHERE (CASE WHEN json_valid(k.plan) THEN json_extract(k.plan,'$.action') END) IS NOT 'purge'
       ORDER BY k.at,k.claim_id LIMIT ?`,
      LIMITS.reconcile + 1 + local.size,
    )
    .filter((r) => !local.has(r.operation))
}
function reconcileReasons(store: Store): RecordingOrphanReconcileReason[] {
  const reasons: RecordingOrphanReconcileReason[] = []
  if (orphanRestored(store)) reasons.push('restored')
  if (interruptedOperations(store, 1).length) reasons.push('interrupted')
  if (unverifiedOperations(store, 1).length) reasons.push('unverified')
  if (staleOwners(store).length) reasons.push('owners')
  return reasons
}

// BEGIN orphan-removal coexistence island (docs/recording-orphan-purge.md): the
// separate permanent-removal producer depends on staging; this workflow only
// reads its tables, never writes them, and never treats a removal as staging.
/** Server-only removal dependency: the active, unpaused staging revision. Synchronous. */
export function recordingOrphanStagingRevision(store: Store): number | null {
  if (!recordingOrphanSchemaExists(store)) return null
  const row = store.one("SELECT * FROM recording_orphan_policy WHERE id='recordings'")
  if (!row || row.state !== 'active' || observedReason(store, row)) return null
  return row.revision as number
}
/** Server-only: orphan reconciliation is required. Synchronous and read-only. */
export const recordingOrphanReconcileRequired = (store: Store) => reconcileReasons(store).length > 0
const removalTables = (store: Store) =>
  has(store, 'recording_orphan_purge_items') &&
  has(store, 'recording_orphan_purge_progress') &&
  has(store, 'recording_orphan_purge_outcomes')
/** A reviewed removal of this exact private item is running, unsettled, unknown or done. */
function removalHolds(store: Store, stage: string, hash: string) {
  return (
    removalTables(store) &&
    !!store.one(
      `SELECT 1 FROM recording_orphan_purge_items i INDEXED BY recording_orphan_purge_items_source
       JOIN recording_orphan_purge_progress p ON p.operation_id=i.operation_id
       JOIN recording_orphan_purge_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
       WHERE i.owner=? AND i.hash=? AND (p.state IN ('running','interrupted') OR p.verified=0
         OR o.outcome IN ('pending','unknown','removed'))
       LIMIT 1`,
      stage,
      hash,
    )
  )
}
/** The exact private item was verified removed by a reviewed removal (an immutable receipt). */
function removedByReview(store: Store, stage: string, hash: string) {
  return (
    removalTables(store) &&
    !!store.one(
      `SELECT 1 FROM recording_orphan_purge_items i INDEXED BY recording_orphan_purge_items_source
       JOIN recording_orphan_purge_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
       WHERE i.owner=? AND i.hash=? AND o.outcome='removed' LIMIT 1`,
      stage,
      hash,
    )
  )
}
// END orphan-removal coexistence island

export function recordingOrphanStatus(store: Store, fresh: Fresh): RecordingOrphanStatus {
  administrator(store, fresh)
  if (recordingOrphanSchemaExists(store)) schemaVersion(store)
  settle(store)
  const policy = recordingOrphanPolicy(store)
  const reasons = reconcileReasons(store)
  const dto: RecordingOrphanStatus = {
    policy,
    lifecycleActive: lifecycleActive(store) !== null,
    configured: !!store.options.recordingsRoot,
    reasons: stageReasons(store),
    reconcile: { required: reasons.length > 0, reasons },
    enableExplanation: RECORDING_ORPHAN_ENABLE_EXPLANATION,
    disableExplanation: RECORDING_ORPHAN_DISABLE_EXPLANATION,
  }
  administrator(store, fresh)
  return dto
}

// ------------------------------------------------------- operation facts

const operationRow = (store: Store, operation: string) =>
  has(store, 'recording_orphan_operations')
    ? store.one('SELECT * FROM recording_orphan_operations WHERE id=?', operation)
    : undefined
const itemRows = (store: Store, operation: string) =>
  store.all(
    'SELECT * FROM recording_orphan_operation_items WHERE operation_id=? ORDER BY ordinal',
    operation,
  )
const outcomeRow = (store: Store, operation: string, hash: string) =>
  store.one(
    'SELECT * FROM recording_orphan_outcomes WHERE operation_id=? AND hash=?',
    operation,
    hash,
  )
const progressState = (store: Store, operation: string) =>
  store.one('SELECT state FROM recording_orphan_progress WHERE operation_id=?', operation)
    ?.state as RecordingOrphanOperationState | undefined
const journalItem = (row: Row): OrphanJournalItem => ({
  hash: row.hash,
  owner: row.owner,
  item: row.item,
  identity: identitySchema.parse(JSON.parse(row.identity)),
})
/** Any unsettled orphan work, or private copies of this exact media, protects it. */
function orphanPending(store: Store, hash: string, except?: string) {
  if (!has(store, 'recording_orphan_operation_items')) return false
  return !!store.one(
    `SELECT 1 FROM recording_orphan_operation_items i
     JOIN recording_orphan_progress p ON p.operation_id=i.operation_id
     JOIN recording_orphan_outcomes o ON o.operation_id=i.operation_id AND o.hash=i.hash
     WHERE i.hash=? AND i.operation_id IS NOT ?
       AND (p.state IN ('running','interrupted') OR p.verified=0 OR o.outcome IN ('pending','unknown')
            OR o.location IN ('private','both','unknown'))
     LIMIT 1`,
    hash,
    except ?? null,
  )
}
/**
 * Recording removal evidence (including retained and in-use leftovers of a
 * removal adopted after a restore) is never relabelled as orphan media. The
 * lookup index is additive and created only by an explicit orphan action.
 */
const PURGE_HASH_INDEX = 'recording_orphan_purge_asset_hash'
function ensurePurgeEvidenceIndex(store: Store) {
  if (has(store, 'recording_purge_assets') && !store.db.isTransaction)
    store.db.exec(
      `CREATE INDEX IF NOT EXISTS ${PURGE_HASH_INDEX} ON recording_purge_assets(hash,operation_id)`,
    )
}
function purgeEvidence(store: Store, hash: string): RecordingOrphanAssetReason | null {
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
/** Source stage operation reconciled with its owners settled: recovery may use its intent. */
function sourceSettled(store: Store, operation: string) {
  const progress = store.one(
    'SELECT state,verified FROM recording_orphan_progress WHERE operation_id=?',
    operation,
  )
  // A restored record is only an old belief until reconciliation observed it again.
  if (!progress || ['running', 'interrupted'].includes(progress.state) || progress.verified !== 1)
    return false
  if (localRuns(store).has(operation)) return false
  return !store.one(
    `SELECT 1 FROM recording_orphan_claims k JOIN media_claims c ON c.id=k.claim_id AND c.owner=k.owner
     WHERE k.operation=? LIMIT 1`,
    operation,
  )
}
/** Hashes whose private copy a later recovery already reported matching (nothing more to do). */
function matchedHashes(store: Store, stage: string) {
  return new Set(
    store
      .all(
        `SELECT o.hash FROM recording_orphan_operations r JOIN recording_orphan_outcomes o
         ON o.operation_id=r.id WHERE r.from_operation_id=? AND o.outcome='matching' LIMIT 64`,
        stage,
      )
      .map((r) => r.hash as string),
  )
}
function recoveryBlocked(store: Store, stage: string, hash: string) {
  return !!store.one(
    `SELECT 1 FROM recording_orphan_operations r JOIN recording_orphan_progress p ON p.operation_id=r.id
     JOIN recording_orphan_outcomes o ON o.operation_id=r.id
     WHERE r.from_operation_id=? AND o.hash=? AND (p.state IN ('running','interrupted') OR o.outcome IN ('pending','unknown'))
     LIMIT 1`,
    stage,
    hash,
  )
}
function recoverableItems(store: Store, row: Row) {
  const out = new Set<string>()
  if (row.action !== 'stage' || !sourceSettled(store, row.id) || archiveReasons(store).length)
    return out
  const matched = matchedHashes(store, row.id)
  for (const item of itemRows(store, row.id)) {
    const o = outcomeRow(store, row.id, item.hash)
    if (!o || !['staged', 'unknown'].includes(o.outcome)) continue
    if (!['private', 'both'].includes(o.location) || matched.has(item.hash)) continue
    if (recoveryBlocked(store, row.id, item.hash) || removalHolds(store, row.id, item.hash))
      continue
    out.add(item.hash)
  }
  return out
}
function operationDto(store: Store, row: Row): RecordingOrphanOperation {
  const state = progressState(store, row.id) ?? 'interrupted'
  const recoverable = recoverableItems(store, row)
  const counts: RecordingOrphanCounts = {
    items: 0,
    staged: 0,
    returned: 0,
    matching: 0,
    notMoved: 0,
    conflict: 0,
    unknown: 0,
    missing: 0,
    removed: 0,
    privateBytes: 0,
  }
  const items: RecordingOrphanItem[] = itemRows(store, row.id).map((i) => {
    const o = outcomeRow(store, row.id, i.hash)
    const outcome = (
      OUTCOMES.includes(o?.outcome) ? o!.outcome : 'unknown'
    ) as RecordingOrphanOutcome
    const location = (
      LOCATIONS.includes(o?.location) ? o!.location : 'unknown'
    ) as RecordingOrphanLocation
    counts.items++
    if (outcome === 'staged') counts.staged++
    else if (outcome === 'returned') counts.returned++
    else if (outcome === 'matching') counts.matching++
    else if (outcome === 'not-moved') counts.notMoved++
    else if (outcome === 'conflict') counts.conflict++
    else if (outcome === 'unknown' || outcome === 'pending') counts.unknown++
    // A staged private item a reviewed removal deleted is not "missing".
    const removed = row.action === 'stage' && removedByReview(store, row.id, i.hash)
    if (removed) counts.removed++
    else if (location === 'missing' || outcome === 'missing') counts.missing++
    // Only a stage operation's own item says where its private copy is.
    if (row.action === 'stage' && (location === 'private' || location === 'both'))
      counts.privateBytes += i.bytes
    return {
      hash: i.hash,
      bytes: i.bytes,
      outcome,
      location,
      recoverable: recoverable.has(i.hash),
      removed,
    }
  })
  return {
    id: row.id,
    action: row.action,
    adopted: !!row.adopted,
    fromOperationId: row.from_operation_id ?? null,
    createdAt: row.created_at,
    note: row.note,
    state,
    active: localRuns(store).has(row.id),
    items,
    counts,
    canRecover: recoverable.size > 0,
  }
}
function receipt(
  store: Store,
  operation: string | null,
  replayed: boolean,
  reconciled: number | null = null,
): RecordingOrphanReceipt {
  const row = operation ? operationRow(store, operation) : null
  if (operation && !row) fail(503, 'This receipt is unavailable.')
  return { operation: row ? operationDto(store, row) : null, reconciled, replayed }
}
export function recordingOrphanOperation(store: Store, fresh: Fresh, operation: string) {
  administrator(store, fresh)
  if (!HEX32.test(operation)) fail(404, 'This operation is unavailable.')
  const row = operationRow(store, operation) ?? fail(404, 'This operation is unavailable.')
  const dto = operationDto(store, row)
  administrator(store, fresh)
  return dto
}
export function recordingOrphanOperations(store: Store, fresh: Fresh): RecordingOrphanOperations {
  administrator(store, fresh)
  if (!has(store, 'recording_orphan_operations')) return { operations: [], more: false }
  const rows = store.all(
    'SELECT * FROM recording_orphan_operations ORDER BY created_at DESC,id DESC LIMIT ?',
    LIMITS.operations + 1,
  )
  const dto = {
    operations: rows.slice(0, LIMITS.operations).map((r) => operationDto(store, r)),
    more: rows.length > LIMITS.operations,
  }
  administrator(store, fresh)
  return dto
}

// ------------------------------------------------------ archive evidence

function knownArchive(store: Store): string | null {
  const value = store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value
  return typeof value === 'string' && HEX32.test(value) ? value : null
}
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
  return OrphanArchive.open(root(store), archiveIdentity(store), {
    helper: helperPath(store),
    signal: store.lifecycle.signal,
    check,
  }).catch(asHttp)
}
/** Exact clock/identity evidence; server-only, never a response field. */
type Clock = {
  device: string
  inode: string
  size: string
  mtime: string
  ctime: string
  birth: string
}
const clockOf = (s: BigIntStats): Clock => ({
  device: String(s.dev),
  inode: String(s.ino),
  size: String(s.size),
  mtime: String(s.mtimeNs),
  ctime: String(s.ctimeNs),
  birth: String(s.birthtimeNs),
})
const sameClock = (s: BigIntStats, c: Clock) =>
  s.isFile() &&
  !s.isSymbolicLink() &&
  s.nlink === 1n &&
  JSON.stringify(clockOf(s)) === JSON.stringify(c)
/** The metadata check reads only dev/ino and the three clocks of a stat. */
const statOf = (c: Clock) =>
  ({
    dev: BigInt(c.device),
    ino: BigInt(c.inode),
    size: BigInt(c.size),
    mtimeNs: BigInt(c.mtime),
    ctimeNs: BigInt(c.ctime),
    birthtimeNs: BigInt(c.birth),
  }) as unknown as BigIntStats
function clockReason(s: { birthtimeNs: bigint; ctimeNs: bigint; mtimeNs: bigint }, at: number) {
  const latest = [s.birthtimeNs, s.ctimeNs, s.mtimeNs].reduce((a, b) => (a > b ? a : b))
  if (s.birthtimeNs <= 0n || s.ctimeNs <= 0n || s.mtimeNs <= 0n) return 'clock-unknown' as const
  if (latest >= BigInt(at + 1) * 1000000n) return 'clock-unknown' as const
  if (latest >= BigInt(at - LIMITS.minimumAgeHours * HOUR) * 1000000n) return 'recent' as const
  return null
}
const publishedName = (store: Store, hash: string) => join(root(store), 'assets', hash + '.bin')
const slotName = (paths: PurgePaths, item: { owner: string; item: string }) =>
  join(paths.items, item.owner, item.item, 'main')
function lstatNow(path: string) {
  try {
    return lstatSync(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}
const assetState = (reason: RecordingOrphanAssetReason): RecordingOrphanSkipped['state'] =>
  reason === 'referenced'
    ? 'referenced'
    : [
          'missing',
          'foreign-entry',
          'changed',
          'oversized',
          'content-mismatch',
          'clock-unknown',
          'reference-unknown',
          'indexes-unavailable',
          'claim-unknown',
          'claim-budget',
        ].includes(reason)
      ? 'unresolved'
      : 'protected'
/** Synchronous protection facts for one published file (stat metadata, never bytes). */
function stageFence(
  store: Store,
  hash: string,
  stat: BigIntStats,
  at: number,
  owner?: OrphanMetadataOwner,
  except?: string,
): RecordingOrphanAssetReason | null {
  const clock = clockReason(stat, at)
  if (clock) return clock
  if (orphanPending(store, hash, except)) return 'orphan-pending'
  const managed = purgeEvidence(store, hash)
  if (managed) return managed
  const meta = recordingOrphanMetadata(store.db, hash, stat, at, owner)
  return meta ? (meta.reason as RecordingOrphanAssetReason) : null
}
// BEGIN candidate-browser read-only island (docs/recording-orphan-candidates.md)
/**
 * Server-only, synchronous and read-only: the staging review's own metadata
 * fence for one published file's stat (never bytes, never an owner exclusion).
 * It creates no schema or index and decides nothing: staging re-verifies.
 */
export function recordingOrphanCandidateFence(
  store: Store,
  hash: string,
  stat: BigIntStats,
  at: number,
): RecordingOrphanAssetReason | null {
  if (recordingOrphanSchemaExists(store)) schemaVersion(store)
  return stageFence(store, hash, stat, at)
}
// END candidate-browser read-only island

// --------------------------------------------------------------- reviews

type StageEvidence = { hash: string; clock: Clock; identity: AssetIdentity; bytes: number }
type StageSnapshot = {
  kind: 'stage'
  items: StageEvidence[]
  skipped: RecordingOrphanSkipped[]
  policy: ReturnType<typeof policyFacts>
}
type RecoverEvidence = {
  item: OrphanJournalItem
  bytes: number
  destination: 'free' | 'matching'
  published: AssetIdentity | null
}
type RecoverSnapshot = {
  kind: 'recover'
  from: string
  items: RecoverEvidence[]
  skipped: RecordingOrphanSkipped[]
  storage: string
}
type Observed = {
  hash: string
  owner: string
  item: string
  identity: AssetIdentity
  outcome: RecordingOrphanOutcome
  location: RecordingOrphanLocation
}
type ReconcileSnapshot = {
  kind: 'reconcile'
  restored: boolean
  adopt: {
    operation: string
    action: 'stage' | 'recover'
    from: string | null
    firstAt: number
    items: Observed[]
  }[]
  settle: { operation: string; items: Observed[] }[]
  verify: { operation: string; items: Observed[] }[]
  owners: { expired: string[]; waiting: number }
  more: boolean
}
type Snapshot = StageSnapshot | RecoverSnapshot | ReconcileSnapshot

function findings(s: ReconcileSnapshot) {
  const lines: string[] = []
  const tally = (items: Observed[]) => {
    const n = (f: (o: Observed) => boolean) => items.filter(f).length
    return `${n((o) => o.location === 'private' || o.location === 'both')} in private storage, ${n((o) => o.location === 'published')} published, ${n((o) => o.location === 'missing')} missing, ${n((o) => o.outcome === 'unknown')} unconfirmed`
  }
  if (s.restored) lines.push('This database was restored from a backup.')
  for (const a of s.adopt)
    lines.push(
      `An orphan ${a.action === 'stage' ? 'staging' : 'recovery'} this database does not know will be recorded: ${tally(a.items)}.`,
    )
  for (const o of s.settle) lines.push(`An interrupted orphan operation: ${tally(o.items)}.`)
  for (const o of s.verify)
    lines.push(`Private files of an earlier orphan operation were checked: ${tally(o.items)}.`)
  if (s.owners.expired.length)
    lines.push(
      `${s.owners.expired.length} stopped orphan protection record${s.owners.expired.length === 1 ? '' : 's'} will be released if no helper can still be running.`,
    )
  if (s.owners.waiting)
    lines.push(
      `${s.owners.waiting} orphan protection record${s.owners.waiting === 1 ? ' has' : 's have'} not expired yet; review again in a minute to release ${s.owners.waiting === 1 ? 'it' : 'them'}.`,
    )
  if (s.more) lines.push('More earlier work remains; review reconciliation again afterwards.')
  return lines
}
function reviewDto(row: Row): RecordingOrphanReview {
  const s = JSON.parse(row.snapshot) as Snapshot
  return {
    id: row.id,
    action: row.action,
    operationId: row.from_operation_id ?? null,
    digest: row.digest,
    expiresAt: row.expires_at,
    items:
      s.kind === 'stage'
        ? s.items.map((i) => ({ hash: i.hash, bytes: i.bytes, destination: null }))
        : s.kind === 'recover'
          ? s.items.map((i) => ({ hash: i.item.hash, bytes: i.bytes, destination: i.destination }))
          : [],
    skipped: s.kind === 'reconcile' ? [] : s.skipped,
    findings: s.kind === 'reconcile' ? findings(s) : [],
    more: s.kind === 'reconcile' ? s.more : false,
    note: row.note,
    explanation:
      s.kind === 'stage'
        ? RECORDING_ORPHAN_STAGE_EXPLANATION
        : s.kind === 'recover'
          ? RECORDING_ORPHAN_RECOVER_EXPLANATION
          : RECORDING_ORPHAN_RECONCILE_EXPLANATION,
  }
}
function putReview(
  store: Store,
  fresh: Fresh,
  action: 'stage' | 'recover' | 'reconcile',
  from: string | null,
  snapshot: Snapshot,
  noteText: string,
) {
  const actor = administrator(store, fresh),
    at = now()
  pendingReviews(store, actor.id, at)
  const key = id(),
    serial = JSON.stringify(snapshot)
  store.run(
    'INSERT INTO recording_orphan_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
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
        note: noteText,
        at,
      }),
    ),
    noteText,
    at,
    at + RECORDING_ORPHAN_REVIEW_MS,
    null,
    null,
  )
  return reviewDto(store.one('SELECT * FROM recording_orphan_reviews WHERE id=?', key)!)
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
      'SELECT * FROM recording_orphan_reviews WHERE id=? AND action=? AND profile_id=? AND account_id=?',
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
    'INSERT INTO recording_orphan_audit VALUES (?,?,?,?,?,?,?)',
    id(),
    now(),
    kind,
    operation,
    actor.id,
    actor.accountId,
    detail,
  )
}

// ---------------------------------------------------------------- staging

/** Under exclusive archive ownership: exact metadata, content and protection per asset. */
async function assessStage(store: Store, guard: OrphanArchive, chosen: string[]) {
  const items: StageEvidence[] = [],
    skipped: RecordingOrphanSkipped[] = []
  const skip = (hash: string, reason: RecordingOrphanAssetReason) =>
    skipped.push({ hash, state: assetState(reason), reason })
  for (const hash of chosen) {
    const path = publishedName(store, hash)
    let before: BigIntStats
    try {
      before = await lstat(path, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        skip(hash, 'missing')
        continue
      }
      throw error
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size < 1n) {
      skip(hash, 'foreign-entry')
      continue
    }
    if (before.size > MAX_BYTES) {
      skip(hash, 'oversized')
      continue
    }
    const early = stageFence(store, hash, before, now())
    if (early) {
      skip(hash, early)
      continue
    }
    let plan: OrphanMovePlan
    try {
      plan = await guard.prepareStage([hash])
    } catch (error) {
      if (!(error instanceof PurgeLayoutError)) throw error
      skip(hash, 'content-mismatch')
      continue
    }
    const after = await lstat(path, { bigint: true }).catch(() => null)
    const identity = plan.items[0].identity
    if (
      !after ||
      !sameClock(after, clockOf(before)) ||
      identity.device !== String(before.dev) ||
      identity.inode !== String(before.ino) ||
      identity.size !== String(before.size) ||
      identity.mtime !== String(before.mtimeNs)
    ) {
      skip(hash, 'changed')
      continue
    }
    items.push({ hash, clock: clockOf(before), identity, bytes: Number(before.blocks * 512n) })
  }
  return { items, skipped }
}
/** One synchronous snapshot of every reviewed asset; never reads bytes. */
function stageFenceAll(
  store: Store,
  items: StageEvidence[],
  owner?: OrphanMetadataOwner,
  except?: string,
) {
  const at = now()
  for (const item of items) {
    const s = lstatNow(publishedName(store, item.hash))
    if (!s || !sameClock(s, item.clock))
      fail(409, 'A reviewed media file changed. Review again. Nothing was changed.')
    const reason = stageFence(store, item.hash, s!, at, owner, except)
    if (reason)
      fail(409, `${recordingOrphanAssetReasonText[reason]} Review again. Nothing was changed.`)
  }
}

export async function previewRecordingOrphanStage(
  store: Store,
  fresh: Fresh,
  input: unknown,
): Promise<RecordingOrphanReview> {
  administrator(store, fresh)
  const value = parse(stagePreviewSchema, input)
  if (!recordingOrphanSchemaExists(store)) fail(409, refusal(['policy-off']))
  ensureRecordingOrphanWorkflowSchema(store)
  ensurePurgeEvidenceIndex(store)
  settle(store)
  const reasons = stageReasons(store)
  if (reasons.length) fail(409, refusal(reasons))
  const chosen = [...value.hashes]
  const guard = await openArchive(store, () => {
    administrator(store, fresh)
  })
  let assessed: Awaited<ReturnType<typeof assessStage>>
  try {
    assessed = await assessStage(store, guard, chosen)
  } catch (error) {
    return asHttp(error)
  } finally {
    await guard.close()
  }
  if (!assessed.items.length)
    fail(
      409,
      `None of these media files can be staged. ${[...new Set(assessed.skipped.map((s) => recordingOrphanAssetReasonText[s.reason]))].join(' ')} Nothing was changed.`,
    )
  return store.transaction(() => {
    administrator(store, fresh)
    const again = stageReasons(store)
    if (again.length) fail(409, refusal(again))
    stageFenceAll(store, assessed.items)
    return putReview(
      store,
      fresh,
      'stage',
      null,
      {
        kind: 'stage',
        items: assessed.items,
        skipped: assessed.skipped,
        policy: policyFacts(store),
      },
      (value.note ?? '').trim(),
    )
  })
}

// --------------------------------------------------------------- recovery

async function locate(
  paths: PurgePaths,
  item: OrphanJournalItem,
): Promise<RecordingOrphanLocation> {
  try {
    const seen = await observeReturnItem(paths, item)
    if (seen === 'staged') return 'private'
    if (seen === 'returned') return 'published'
    if (seen === 'occupied') return 'both'
    const slot = await lstat(join(paths.items, item.owner, item.item)).catch((e) =>
      (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : Promise.reject(e),
    )
    // The exact reviewed inode is in neither place (another file may be published).
    return slot ? 'unknown' : 'missing'
  } catch {
    return 'unknown'
  }
}
function recoveryRefs(store: Store, item: OrphanJournalItem): RecordingOrphanAssetReason | null {
  const meta = recordingOrphanMetadata(
    store.db,
    item.hash,
    statOf({ ...item.identity, ctime: item.identity.mtime, birth: item.identity.mtime }),
    now(),
  )
  // Never put bytes back for a permanently removed recording or unreadable references.
  if (
    meta &&
    ['purged-reference', 'reference-unknown', 'indexes-unavailable'].includes(meta.reason)
  )
    return meta.reason as RecordingOrphanAssetReason
  return null
}
async function assessRecovery(
  store: Store,
  guard: OrphanArchive,
  paths: PurgePaths,
  from: string,
  chosen: string[],
) {
  const items: RecoverEvidence[] = [],
    skipped: RecordingOrphanSkipped[] = []
  const rows = new Map(itemRows(store, from).map((r) => [r.hash as string, r]))
  for (const hash of chosen) {
    const row = rows.get(hash)
    if (!row) fail(400, 'Choose media from this operation only.')
    const item = journalItem(row!)
    const refs = recoveryRefs(store, item)
    if (refs) {
      skipped.push({ hash, state: assetState(refs), reason: refs })
      continue
    }
    try {
      await guard.prepareRecovery(from, [hash])
    } catch (error) {
      if (!(error instanceof PurgeLayoutError)) throw error
      skipped.push({ hash, state: 'unresolved', reason: 'changed' })
      continue
    }
    const published = await lstat(join(paths.assets, hash + '.bin'), { bigint: true }).catch((e) =>
      (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : Promise.reject(e),
    )
    let destination: RecoverEvidence['destination'] = 'free',
      publishedIdentity: AssetIdentity | null = null
    if (published) {
      const verified = await verifyPublished(paths, hash, null)
      if (verified.state !== 'ok') {
        // A different file uses this name; it is never overwritten.
        skipped.push({ hash, state: 'protected', reason: 'occupied' })
        continue
      }
      destination = 'matching'
      publishedIdentity = verified.identity
    }
    items.push({ item, bytes: row!.bytes, destination, published: publishedIdentity })
  }
  return { items, skipped }
}
function recoverFenceAll(store: Store, paths: PurgePaths, snapshot: RecoverSnapshot) {
  if (!sourceSettled(store, snapshot.from))
    fail(409, 'The staging of this media needs reconciliation first. Nothing was changed.')
  const matched = matchedHashes(store, snapshot.from)
  for (const e of snapshot.items) {
    const slot = lstatNow(slotName(paths, e.item))
    if (
      !slot ||
      !slot.isFile() ||
      slot.nlink !== 1n ||
      String(slot.dev) !== e.item.identity.device ||
      String(slot.ino) !== e.item.identity.inode ||
      String(slot.size) !== e.item.identity.size ||
      String(slot.mtimeNs) !== e.item.identity.mtime
    )
      fail(409, 'A private media file changed. Review again. Nothing was changed.')
    const published = lstatNow(join(paths.assets, e.item.hash + '.bin'))
    const seen = published
      ? {
          device: String(published.dev),
          inode: String(published.ino),
          size: String(published.size),
          mtime: String(published.mtimeNs),
          links: 1,
        }
      : null
    if (
      JSON.stringify(seen) !== JSON.stringify(e.published) ||
      (published && published.nlink !== 1n)
    )
      fail(409, 'The published name of a reviewed media file changed. Review again.')
    if (recoveryBlocked(store, snapshot.from, e.item.hash) || matched.has(e.item.hash))
      fail(409, 'Another recovery of this media is unsettled. Nothing was changed.')
    if (removalHolds(store, snapshot.from, e.item.hash))
      fail(
        409,
        'A permanent removal of this media is running, unsettled or done. Nothing was changed.',
      )
    const refs = recoveryRefs(store, e.item)
    if (refs) fail(409, `${recordingOrphanAssetReasonText[refs]} Nothing was changed.`)
  }
}

export async function previewRecordingOrphanRecovery(
  store: Store,
  fresh: Fresh,
  input: unknown,
): Promise<RecordingOrphanReview> {
  administrator(store, fresh)
  const value = parse(recoverPreviewSchema, input)
  if (!recordingOrphanSchemaExists(store)) fail(404, 'This operation is unavailable.')
  ensureRecordingOrphanWorkflowSchema(store)
  settle(store)
  const row = operationRow(store, value.operationId)
  if (!row || row.action !== 'stage') fail(404, 'This operation is unavailable.')
  const reasons = archiveReasons(store)
  if (reasons.length) fail(409, refusal(reasons))
  const recoverable = recoverableItems(store, row!)
  const chosen = value.hashes ? [...value.hashes] : [...recoverable]
  if (!chosen.length) fail(409, 'Nothing from this operation can be returned now.')
  for (const hash of chosen)
    if (!recoverable.has(hash))
      fail(409, 'This media cannot be returned now. Reload the operation. Nothing was changed.')
  const paths = purgePaths(root(store))
  const guard = await openArchive(store, () => {
    administrator(store, fresh)
  })
  let assessed: Awaited<ReturnType<typeof assessRecovery>>
  try {
    assessed = await assessRecovery(store, guard, paths, row!.id, chosen)
  } catch (error) {
    return asHttp(error)
  } finally {
    await guard.close()
  }
  if (!assessed.items.length)
    fail(
      409,
      `None of this media can be returned now. ${[...new Set(assessed.skipped.map((s) => recordingOrphanAssetReasonText[s.reason]))].join(' ')} Nothing was changed.`,
    )
  return store.transaction(() => {
    administrator(store, fresh)
    const again = archiveReasons(store)
    if (again.length) fail(409, refusal(again))
    const snapshot: RecoverSnapshot = {
      kind: 'recover',
      from: row!.id,
      items: assessed.items,
      skipped: assessed.skipped,
      storage: storageFingerprint(store),
    }
    recoverFenceAll(store, paths, snapshot)
    return putReview(store, fresh, 'recover', row!.id, snapshot, (value.note ?? '').trim())
  })
}

// ---------------------------------------------------------------- confirm

class Stop extends Error {}
type Run = {
  operation: string
  action: 'stage' | 'recover'
  plan: OrphanMovePlan
  guard: OrphanArchive
  owner: RecordingOrphanOwner
  paths: PurgePaths
  archive: string
  from: string | null
}
const SUCCESS = new Set(['staged', 'returned', 'matching'])
function overall(outcomes: RecordingOrphanOutcome[]): RecordingOrphanOperationState {
  if (outcomes.some((o) => o === 'unknown' || o === 'pending')) return 'unknown'
  const done = outcomes.filter((o) => SUCCESS.has(o)).length
  return done === outcomes.length ? 'complete' : done === 0 ? 'not-moved' : 'partial'
}
/** Journal evidence + metadata observation, never a guess. Caller holds archive exclusion. */
async function observe(
  paths: PurgePaths,
  archive: string,
  operation: string,
  items: OrphanJournalItem[],
  action: 'stage' | 'recover',
  results: OrphanMoveResult[] | null,
): Promise<Observed[]> {
  let journal: OrphanJournalState | 'absent' | 'invalid'
  try {
    journal = await readOrphanJournal(paths, archive, operation)
  } catch (error) {
    journal = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'invalid'
  }
  const out: Observed[] = []
  for (const item of items) {
    await new Promise((r) => setImmediate(r))
    const location = await locate(paths, item)
    const result = results?.find((r) => r.hash === item.hash)
    let outcome: RecordingOrphanOutcome
    if (result) outcome = result.state
    else if (journal === 'absent') outcome = 'not-moved'
    else if (journal === 'invalid') outcome = 'unknown'
    else if (journal.receipts.has(item.hash)) outcome = journal.receipts.get(item.hash)!
    else if (journal.intents.has(item.hash)) outcome = 'unknown'
    else outcome = 'not-moved'
    // A stage that never moved leaves the original at its published name.
    if (outcome === 'not-moved' && action === 'stage' && location !== 'published')
      outcome = location === 'missing' ? 'missing' : 'unknown'
    out.push({ ...item, outcome, location })
  }
  return out
}
function project(
  store: Store,
  operation: string,
  action: 'stage' | 'recover',
  from: string | null,
  observed: Observed[],
) {
  store.transaction(() => {
    const at = now()
    for (const o of observed) {
      store.run(
        'UPDATE recording_orphan_outcomes SET outcome=?,location=?,updated_at=? WHERE operation_id=? AND hash=?',
        o.outcome,
        o.location,
        at,
        operation,
        o.hash,
      )
      // The stage item's private copy is the same inode: keep its location current.
      if (action === 'recover' && from)
        store.run(
          'UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?',
          o.location,
          at,
          from,
          o.hash,
        )
    }
    store.run(
      'UPDATE recording_orphan_progress SET state=?,verified=1,updated_at=? WHERE operation_id=?',
      overall(observed.map((o) => o.outcome)),
      at,
      operation,
    )
  })
}
async function runOperation(store: Store, run: Run) {
  let results: OrphanMoveResult[] | null = null
  try {
    try {
      await point(store, 'before-execute', run.operation)
      results = (await run.guard.execute(run.plan, run.owner.reference)).items
    } catch {
      results = null
    }
    await point(store, 'after-execute', run.operation)
    // Truthful projection while archive exclusion is still held.
    const observed = await observe(
      run.paths,
      run.archive,
      run.operation,
      run.plan.items,
      run.action,
      results,
    )
    if (!store.closed) {
      project(store, run.operation, run.action, run.from, observed)
      // Authority loss observed during the run pauses persistently.
      pauseIfOrphaned(store)
    }
    await point(store, 'after-project', run.operation)
  } catch {
    // Store closed or unreadable: the operation stays running/interrupted for reconciliation.
  } finally {
    try {
      pauseIfOrphaned(store)
    } catch {
      /* Keep the observation for the next read/action. */
    }
    await run.owner.close().catch(() => false)
  }
}

async function confirmEffect(
  ...args: Parameters<typeof confirmEffectRun>
): Promise<RecordingOrphanReceipt> {
  try {
    return await confirmEffectRun(...args)
  } finally {
    pauseIfOrphaned(args[0])
  }
}

async function confirmEffectRun(
  store: Store,
  fresh: Fresh,
  action: 'stage' | 'recover',
  reviewId: string,
  input: unknown,
): Promise<RecordingOrphanReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingOrphanSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingOrphanWorkflowSchema(store)
  ensurePurgeEvidenceIndex(store)
  settle(store)
  const first = loadReview(store, fresh, action, reviewId, value.digest).review
  if (first.confirmed_at !== null) return receipt(store, first.operation_id, true)
  const snapshot = JSON.parse(first.snapshot) as StageSnapshot | RecoverSnapshot
  const actorId = first.profile_id as string
  const paths = purgePaths(root(store))
  const archive = archiveIdentity(store)
  let owner: RecordingOrphanOwner | undefined
  let operation = ''
  let committed = false
  /** Rights, review and policy before the operation is recorded. */
  const reviewFence = () => {
    if (snapshot.kind === 'stage') observedReason(store, policyRow(store))
    const { review } = loadReview(store, fresh, action, reviewId, value.digest)
    if (review.confirmed_at !== null) throw new Replay(review.operation_id)
    if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
    if (snapshot.kind === 'stage') {
      const reasons = stageReasons(store)
      if (reasons.length) fail(409, refusal(reasons))
      if (JSON.stringify(policyFacts(store)) !== JSON.stringify(snapshot.policy))
        fail(409, 'Orphan staging settings changed after this review. Review again.')
    } else {
      const reasons = archiveReasons(store)
      if (reasons.length) fail(409, refusal(reasons))
      if (storageFingerprint(store) !== snapshot.storage)
        fail(409, 'The recording archive changed after this review. Review again.')
    }
  }
  /**
   * The archive guard's synchronous check: on open, around every read, and
   * immediately before each native permission. Stat metadata only.
   */
  const check = () => {
    if (store.closed) throw new Stop()
    if (snapshot.kind === 'stage') observedReason(store, policyRow(store))
    const actor = administrator(store, fresh)
    if (actor.id !== actorId) throw new Stop()
    if (!committed) {
      hooks.get(store)?.checked?.('review', { operation })
      return
    }
    hooks.get(store)?.checked?.('committed', { operation })
    owner!.check()
    const review = store.one('SELECT expires_at FROM recording_orphan_reviews WHERE id=?', reviewId)
    if (!review || review.expires_at <= now()) throw new Stop()
    if (snapshot.kind === 'stage') {
      if (stageReasons(store).length) throw new Stop()
      if (JSON.stringify(policyFacts(store)) !== JSON.stringify(snapshot.policy)) throw new Stop()
      const at = now()
      for (const item of snapshot.items) {
        const s = lstatNow(publishedName(store, item.hash))
        // A moved item is absent; a present name must still be the exact reviewed file.
        if (s && !sameClock(s, item.clock)) throw new Stop()
        if (
          stageFence(store, item.hash, s ?? statOf(item.clock), at, owner!.metadataOwner, operation)
        )
          throw new Stop()
      }
    } else if (archiveReasons(store).length) throw new Stop()
  }
  const guard = await openArchive(store, check)
  let settleLocal: (() => void) | undefined
  const forget = () => {
    if (operation) localRuns(store).delete(operation)
    settleLocal?.()
  }
  try {
    const plan =
      snapshot.kind === 'stage'
        ? await guard.prepareStage(snapshot.items.map((i) => i.hash))
        : await guard.prepareRecovery(
            snapshot.from,
            snapshot.items.map((i) => i.item.hash),
          )
    operation = plan.operation
    localRuns(store).set(operation, new Promise<void>((r) => (settleLocal = r)))
    // The exact plan must be the reviewed evidence.
    if (
      snapshot.kind === 'stage'
        ? plan.items.some(
            (p, n) => JSON.stringify(p.identity) !== JSON.stringify(snapshot.items[n].identity),
          )
        : plan.items.some((p, n) => JSON.stringify(p) !== JSON.stringify(snapshot.items[n].item))
    )
      fail(409, 'A reviewed media file changed. Review again. Nothing was changed.')
    await point(store, 'before-owner', operation)
    owner = acquireRecordingOrphanOwner(store, guard, plan, () => {
      reviewFence()
      if (snapshot.kind === 'stage') stageFenceAll(store, snapshot.items)
      else recoverFenceAll(store, paths, snapshot)
    })
    store.transaction(() => {
      owner!.check()
      const { actor } = loadReview(store, fresh, action, reviewId, value.digest)
      reviewFence()
      if (snapshot.kind === 'stage')
        stageFenceAll(store, snapshot.items, owner!.metadataOwner, operation)
      else recoverFenceAll(store, paths, snapshot)
      const at = now()
      store.run(
        'INSERT INTO recording_orphan_operations VALUES (?,?,0,?,?,?,?,?,?)',
        operation,
        action,
        reviewId,
        snapshot.kind === 'recover' ? snapshot.from : null,
        actor.id,
        actor.accountId,
        first.note,
        at,
      )
      store.run("INSERT INTO recording_orphan_progress VALUES (?,'running',1,?)", operation, at)
      plan.items.forEach((item, n) => {
        const bytes = snapshot.items[n].bytes
        store.run(
          'INSERT INTO recording_orphan_operation_items VALUES (?,?,?,?,?,?,?)',
          operation,
          n,
          item.hash,
          item.owner,
          item.item,
          JSON.stringify(item.identity),
          bytes,
        )
        store.run(
          "INSERT INTO recording_orphan_outcomes VALUES (?,?,'pending',?,?)",
          operation,
          item.hash,
          action === 'stage' ? 'published' : 'private',
          at,
        )
      })
      store.run(
        'UPDATE recording_orphan_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
        at,
        operation,
        reviewId,
      )
      audit(store, action === 'stage' ? 'stage-started' : 'recover-started', operation, actor)
      committed = true
    })
    await point(store, 'after-commit', operation)
    const work = runOperation(store, {
      operation,
      action,
      plan,
      guard,
      owner: owner!,
      paths,
      archive,
      from: snapshot.kind === 'recover' ? snapshot.from : null,
    })
    localRuns(store).set(operation, work)
    void work.finally(forget)
  } catch (error) {
    // Nothing was recorded: close every read before releasing the owner/exclusion.
    if (owner) await owner.close().catch(() => false)
    else await guard.close()
    forget()
    if (error instanceof Replay) return receipt(store, error.operation, true)
    if (error instanceof Stop) fail(409, 'Your rights or this review changed. Nothing was changed.')
    const latest = store.one(
      'SELECT confirmed_at,operation_id FROM recording_orphan_reviews WHERE id=?',
      reviewId,
    )
    if (latest?.confirmed_at != null && error instanceof HttpError && error.status === 409) {
      loadReview(store, fresh, action, reviewId, value.digest)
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
  loadReview(store, fresh, action, reviewId, value.digest)
  return receipt(store, operation, false)
}
export const confirmRecordingOrphanStage = (
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
) => confirmEffect(store, fresh, 'stage', reviewId, input)
export const confirmRecordingOrphanRecovery = (
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
) => confirmEffect(store, fresh, 'recover', reviewId, input)

// ---------------------------------------------------------- reconciliation

function lockArchive(store: Store) {
  try {
    return new RecordingArchiveLock(root(store), archiveIdentity(store), 'removal')
  } catch (error) {
    return asHttp(error)
  }
}
/** Bounded streaming scan for orphan journals this database does not know. */
async function unknownJournals(store: Store, paths: PurgePaths, archive: string) {
  const structure = await readPurgeStructure(paths, archive)
  if (!structure?.journalPresent) return { states: [] as OrphanJournalState[], more: false }
  const states: OrphanJournalState[] = []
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
      if (operationRow(store, op)) continue
      if (!(await isOrphanJournal(paths, op))) continue
      if (states.length === LIMITS.reconcile) {
        more = true
        continue
      }
      states.push(await readOrphanJournal(paths, archive, op))
    }
  } finally {
    await directory.close()
  }
  // Stagings before the recoveries that depend on them.
  states.sort(
    (a, b) =>
      (a.begin.action === 'stage' ? 0 : 1) - (b.begin.action === 'stage' ? 0 : 1) ||
      a.firstAt - b.firstAt ||
      a.operation.localeCompare(b.operation),
  )
  return { states, more }
}
async function reconcileSnapshot(store: Store, paths: PurgePaths): Promise<ReconcileSnapshot> {
  const archive = archiveIdentity(store)
  const scan = await unknownJournals(store, paths, archive)
  const adopt: ReconcileSnapshot['adopt'] = []
  for (const state of scan.states)
    adopt.push({
      operation: state.operation,
      action: state.begin.action,
      from: state.begin.from,
      firstAt: state.firstAt,
      items: await observe(
        paths,
        archive,
        state.operation,
        state.begin.items,
        state.begin.action,
        null,
      ),
    })
  const settleList: ReconcileSnapshot['settle'] = []
  const interrupted = interruptedOperations(store)
  for (const op of interrupted.slice(0, LIMITS.reconcile)) {
    const row = operationRow(store, op)!
    const items = itemRows(store, op).map(journalItem)
    settleList.push({
      operation: op,
      items: await observe(paths, archive, op, items, row.action, null),
    })
  }
  const verify: ReconcileSnapshot['verify'] = []
  const unverified = unverifiedOperations(store)
  for (const op of unverified.slice(0, LIMITS.reconcile)) {
    const items: Observed[] = []
    for (const r of itemRows(store, op)) {
      const item = journalItem(r)
      const o = outcomeRow(store, op, r.hash)
      // A reviewed removal's receipt is the location of a deleted private item.
      const location = removedByReview(store, op, r.hash) ? 'missing' : await locate(paths, item)
      items.push({ ...item, outcome: o?.outcome ?? 'unknown', location })
    }
    verify.push({ operation: op, items })
  }
  const owners = staleOwners(store)
  const at = now()
  const expired = [
    ...new Set(owners.filter((o) => o.lease_until <= at).map((o) => o.operation as string)),
  ].slice(0, LIMITS.reconcile)
  return {
    kind: 'reconcile',
    restored: orphanRestored(store),
    adopt,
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

export async function previewRecordingOrphanReconcile(store: Store, fresh: Fresh, input: unknown) {
  administrator(store, fresh)
  const value = parse(reconcilePreviewSchema, input)
  ensureRecordingOrphanWorkflowSchema(store)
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
        ? 'Stopped orphan protection records have not expired yet. Try again in a minute.'
        : 'Nothing needs orphan reconciliation.',
    )
  return store.transaction(() =>
    putReview(store, fresh, 'reconcile', null, snapshot, (value.note ?? '').trim()),
  )
}

export async function confirmRecordingOrphanReconcile(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingOrphanReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingOrphanSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingOrphanWorkflowSchema(store)
  const first = loadReview(store, fresh, 'reconcile', reviewId, value.digest).review
  const replayed = () =>
    receipt(
      store,
      null,
      true,
      JSON.parse(
        store.one('SELECT operation_id FROM recording_orphan_reviews WHERE id=?', reviewId)
          ?.operation_id ?? '0',
      ),
    )
  if (first.confirmed_at !== null) return replayed()
  if (first.expires_at <= now()) fail(409, 'This review expired. Review again.')
  const reviewed = JSON.parse(first.snapshot) as ReconcileSnapshot
  // Exact owner settlement first, through the root registry under its own real
  // exclusion. It never projects, replays or touches another owner.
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
          'INSERT INTO recording_orphan_operations VALUES (?,?,1,?,?,?,?,?,?)',
          a.operation,
          a.action,
          reviewId,
          a.from,
          actor.id,
          actor.accountId,
          'Recorded from the archive.',
          at,
        )
        store.run(
          'INSERT INTO recording_orphan_progress VALUES (?,?,1,?)',
          a.operation,
          overall(a.items.map((i) => i.outcome)),
          at,
        )
        a.items.forEach((item, n) => {
          store.run(
            'INSERT INTO recording_orphan_operation_items VALUES (?,?,?,?,?,?,?)',
            a.operation,
            n,
            item.hash,
            item.owner,
            item.item,
            JSON.stringify(item.identity),
            Number(item.identity.size),
          )
          store.run(
            'INSERT INTO recording_orphan_outcomes VALUES (?,?,?,?,?)',
            a.operation,
            item.hash,
            item.outcome,
            item.location,
            at,
          )
          // A known source stage item is the same inode: keep its location current.
          if (a.action === 'recover' && a.from && operationRow(store, a.from))
            store.run(
              'UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?',
              item.location,
              at,
              a.from,
              item.hash,
            )
        })
        audit(store, 'adopted', a.operation, actor)
      }
      for (const s of reviewed.settle) {
        for (const item of s.items)
          store.run(
            'UPDATE recording_orphan_outcomes SET outcome=?,location=?,updated_at=? WHERE operation_id=? AND hash=?',
            item.outcome,
            item.location,
            at,
            s.operation,
            item.hash,
          )
        store.run(
          'UPDATE recording_orphan_progress SET state=?,verified=1,updated_at=? WHERE operation_id=?',
          overall(s.items.map((i) => i.outcome)),
          at,
          s.operation,
        )
        audit(store, 'settled', s.operation, actor)
      }
      for (const v of reviewed.verify) {
        for (const item of v.items)
          store.run(
            'UPDATE recording_orphan_outcomes SET location=?,updated_at=? WHERE operation_id=? AND hash=?',
            item.location,
            at,
            v.operation,
            item.hash,
          )
        store.run(
          'UPDATE recording_orphan_progress SET verified=1,updated_at=? WHERE operation_id=?',
          at,
          v.operation,
        )
        audit(store, 'verified', v.operation, actor)
      }
      if (reviewed.restored && !reviewed.more)
        store.run("DELETE FROM settings WHERE key='recording_orphan_restored'")
      const count = reviewed.adopt.length + reviewed.settle.length + reviewed.verify.length
      store.run(
        'UPDATE recording_orphan_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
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

/** Server-only: an orphan operation this database knows (purge journal readers). */
export const knownRecordingOrphanOperation = (store: Store, operation: string) =>
  !!operationRow(store, operation)
