/**
 * Reviewed recording retention (docs/recording-retention.md).
 *
 * Off by default: no schema exists and nothing runs until an unrestricted
 * native server administrator reviews and confirms a concrete policy. A policy
 * names its basis (owner completion or age), 7–3650 whole days, 1–32 exact
 * recording-owner profiles and its mode. Age only proposes. Automatic hiding
 * exists only for the completion basis and only after it is acknowledged.
 *
 * Every effect goes through the existing reviewed metadata-only hide
 * (recording-lifecycle.ts): previewRecordingHide + confirmRecordingReview,
 * with a server-owned `fresh` wrapper that re-validates this policy revision,
 * the worker lease and the exact progress/basis snapshot every time the hide
 * path asks for fresh authority — before claim acquisition, after the claim's
 * write-lock wait and inside the hide's own commit transaction. The hide's own
 * reasons, claims and evidence stay authoritative. Retention never deletes,
 * purges, moves or unlinks media, never writes recording rows, tracks,
 * fragments, events, links, progress or viewing history, and never enables
 * hide/recovery or permanent removal.
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  RECORDING_RETENTION_DAY_MS as DAY,
  RECORDING_RETENTION_DISABLE_EXPLANATION,
  RECORDING_RETENTION_EXPLANATION,
  RECORDING_RETENTION_HIDE_EXPLANATION,
  RECORDING_RETENTION_LIMITS as LIMITS,
  RECORDING_RETENTION_REVIEW_MS,
  recordingRetentionReasonText,
  type RecordingRetentionBasis,
  type RecordingRetentionDismissal,
  type RecordingRetentionItem,
  type RecordingRetentionMode,
  type RecordingRetentionOwner,
  type RecordingRetentionOwnerPage,
  type RecordingRetentionPass,
  type RecordingRetentionPassOutcome,
  type RecordingRetentionPolicy,
  type RecordingRetentionPolicyReason,
  type RecordingRetentionPolicyReceipt,
  type RecordingRetentionPolicyReview,
  type RecordingRetentionPolicyReviewState,
  type RecordingRetentionPrerequisite,
  type RecordingRetentionProposal,
  type RecordingRetentionProposalDetail,
  type RecordingRetentionProposalPage,
  type RecordingRetentionReason,
  type RecordingRetentionReceipt,
  type RecordingRetentionReview,
  type RecordingRetentionReviewState,
  type RecordingRetentionStatus,
} from '../lib/recording-retention.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import { mediaClaimConflict } from './media-claims.ts'
import { recordingMediaScope } from './archive-claims.ts'
import { recordingMediaState } from './recording-media.ts'
import { recordingPermanentlyKept } from './media-keep.ts'
import {
  confirmRecordingReview,
  ensureRecordingLifecycleSchema,
  previewRecordingHide,
  recordingLifecycleCutoverState,
  recordingLifecycleOperation,
  recordingLifecyclePolicy,
  storageFingerprint,
  trimPending,
} from './recording-lifecycle.ts'
import { recordingPurgeInternals, recordingPurgeSchemaExists } from './recording-purge.ts'

export type Fresh = () => Profile
/** One uniform refusal: demo, viewers, limited or non-server administrators learn nothing more. */
export const RECORDING_RETENTION_REFUSED =
  'Recording retention requires an unrestricted native server administrator.'
const TERMINAL = ['complete', 'partial', 'failed', 'cancelled', 'blocked']
const HEX32 = /^[a-f0-9]{32}$/
const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/
const LOST = 'Recording retention lost its worker lease. Nothing further is applied.'

// ---------------------------------------------------------------- test hooks

type Hooks = {
  /** Clock for basis cutoffs, activity windows, leases and review expiry. */
  now?: () => number
  leaseMs?: number
  /** After each chunk of examined rows (a yield follows). */
  afterChunk?: (info: { examined: number }) => void | Promise<void>
  /** Automatic attempt boundaries (crash/race tests). */
  point?: (name: 'intent' | 'prepared' | 'applied') => void | Promise<void>
  /** Every server-owned fresh call made by the reviewed hide path. */
  fresh?: (phase: { kind: 'manual' | 'automatic'; inTransaction: boolean }) => void
}
const hooks = new WeakMap<Store, Hooks>()
/** Test-only clock and boundaries; never reachable from a request. */
export const setRecordingRetentionTestHooks = (store: Store, value: Hooks) =>
  hooks.set(store, value)
const now = (store: Store) => hooks.get(store)?.now?.() ?? Date.now()
const leaseMs = (store: Store) => hooks.get(store)?.leaseMs ?? 60000

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
export const recordingRetentionSchemaExists = (store: Store) =>
  has(store, 'recording_retention_policy')
const ready = new WeakSet<Store>()

/** Initialize outside other transactions; only the first policy review creates it. */
export function ensureRecordingRetentionSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Recording retention must be initialized before this transaction.')
  // Retention reviews reference reviewed hides; that schema must exist first.
  ensureRecordingLifecycleSchema(store)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_retention_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      basis TEXT CHECK(basis IN ('completion','age')), days INTEGER,
      mode TEXT CHECK(mode IN ('propose','hide')), owners TEXT NOT NULL DEFAULT '[]',
      owner_fingerprint TEXT, profile_id TEXT, account_id TEXT, storage TEXT,
      hide_revision INTEGER, reason TEXT, updated_at INTEGER
    );
    INSERT OR IGNORE INTO recording_retention_policy(id,state,revision) VALUES ('recordings','off',0);
    CREATE TABLE IF NOT EXISTS recording_retention_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, basis TEXT, days INTEGER, mode TEXT, owners TEXT,
      reason TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_retention_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('configure','disable')), base_revision INTEGER NOT NULL,
      basis TEXT, days INTEGER, mode TEXT, owners TEXT NOT NULL DEFAULT '[]',
      owner_fingerprint TEXT, storage TEXT, hide_revision INTEGER,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );
    CREATE INDEX IF NOT EXISTS recording_retention_policy_previews_actor
      ON recording_retention_policy_previews(profile_id,confirmed_at,expires_at);
    CREATE TABLE IF NOT EXISTS recording_retention_worker (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
      policy_revision INTEGER, cursor_owner INTEGER NOT NULL DEFAULT 0,
      cursor_after TEXT NOT NULL DEFAULT '', next_pass_at INTEGER NOT NULL DEFAULT 0,
      last_pass_at INTEGER, last_outcome TEXT, last_examined INTEGER NOT NULL DEFAULT 0,
      last_proposed INTEGER NOT NULL DEFAULT 0, last_hidden INTEGER NOT NULL DEFAULT 0,
      last_refused INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO recording_retention_worker(id) VALUES ('recordings');
    CREATE TABLE IF NOT EXISTS recording_retention_proposals (
      id TEXT PRIMARY KEY, policy_revision INTEGER NOT NULL, basis TEXT NOT NULL,
      pass_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','closed','dismissed','restored')),
      items INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recording_retention_proposals_order
      ON recording_retention_proposals(created_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS recording_retention_proposal_items (
      proposal_id TEXT NOT NULL REFERENCES recording_retention_proposals(id),
      ordinal INTEGER NOT NULL, recording_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','dismissed','hidden','restored')),
      review_id TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(proposal_id,recording_id), UNIQUE(proposal_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS recording_retention_items_state
      ON recording_retention_proposal_items(state,proposal_id);
    CREATE TABLE IF NOT EXISTS recording_retention_decisions (
      policy_revision INTEGER NOT NULL, recording_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('proposed','attempted','hidden','dismissed')),
      ref TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(policy_revision,recording_id)
    );
    CREATE TABLE IF NOT EXISTS recording_retention_reviews (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('manual','automatic')),
      proposal_id TEXT, policy_revision INTEGER NOT NULL,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      lifecycle_review_id TEXT, lifecycle_digest TEXT, snapshot TEXT NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('preparing','ready','applied','refused','abandoned')),
      attempted_at INTEGER, confirmed_at INTEGER, operation_id TEXT, refusal TEXT
    );
    CREATE INDEX IF NOT EXISTS recording_retention_reviews_state
      ON recording_retention_reviews(kind,state);
    CREATE INDEX IF NOT EXISTS recording_retention_reviews_actor
      ON recording_retention_reviews(profile_id,confirmed_at,expires_at);
    CREATE TABLE IF NOT EXISTS recording_retention_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, policy_revision INTEGER,
      review_id TEXT, proposal_id TEXT, recording_id TEXT, operation_id TEXT, profile_id TEXT
    );
    -- Bounded keyset paging over each selected owner's recordings. An index
    -- only: no recording row is changed.
    CREATE INDEX IF NOT EXISTS recording_retention_owner_scan ON dvr_recordings(profile_id,id);
  `)
    for (const table of ['recording_retention_policy_events', 'recording_retention_audit'])
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording retention evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording retention evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline by operations.ts (import-free CLI) and
 * kept identical by tests. Retention turns off with a new revision and an
 * immutable event; unconfirmed policy reviews, unconfirmed hide reviews,
 * pending proposals and the worker lease/cursor are dropped or closed. A
 * review whose reviewed hide was already confirmed keeps that truthful
 * receipt. Hidden state, confirmed receipts and audit are kept; nothing acts.
 * It runs before the recording-lifecycle restore, which deletes unconfirmed
 * reviewed hides that these reviews reference.
 */
export const RECORDING_RETENTION_RESTORE_SQL = [
  'DELETE FROM recording_retention_policy_previews WHERE confirmed_at IS NULL',
  "UPDATE recording_retention_reviews SET state='applied',operation_id=(SELECT l.operation_id FROM recording_lifecycle_reviews l WHERE l.id=recording_retention_reviews.lifecycle_review_id AND l.confirmed_at IS NOT NULL),confirmed_at=(SELECT l.confirmed_at FROM recording_lifecycle_reviews l WHERE l.id=recording_retention_reviews.lifecycle_review_id AND l.confirmed_at IS NOT NULL) WHERE confirmed_at IS NULL AND EXISTS (SELECT 1 FROM recording_lifecycle_reviews l WHERE l.id=recording_retention_reviews.lifecycle_review_id AND l.confirmed_at IS NOT NULL)",
  'DELETE FROM recording_retention_reviews WHERE confirmed_at IS NULL',
  "UPDATE recording_retention_proposal_items SET state='restored' WHERE state='pending'",
  "UPDATE recording_retention_proposals SET state='restored' WHERE state='pending'",
  "UPDATE recording_retention_worker SET lease_owner=NULL,lease_until=0,policy_revision=NULL,cursor_owner=0,cursor_after='',next_pass_at=0",
  "INSERT INTO recording_retention_policy_events(id,revision,action,state,profile_id,account_id,basis,days,mode,owners,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored','off',NULL,NULL,basis,days,mode,owners,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_retention_policy",
  "UPDATE recording_retention_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000",
]
/** Reference application of the restore contract (tests compare it with operations.ts). */
export function disableRestoredRecordingRetention(db: DatabaseSync) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='recording_retention_policy'").get())
    return
  for (const statement of RECORDING_RETENTION_RESTORE_SQL) db.exec(statement)
}

// ------------------------------------------------------------- authority

function eligibleAdmin(store: Store, profileId: string | null, accountId: string | null) {
  if (!profileId || !accountId || accountId === 'demo-household') return null
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,
       a.can_record account_can_record,a.is_admin account_admin
     FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0`,
    profileId,
    accountId,
  )
  if (!row || !row.is_manager || !row.account_admin) return null
  const current = profileDto(row)
  return current.ageLimit === null ? current : null
}
/** Fresh, synchronous authority; call after every body, lock and wait, and before replying. */
export function recordingRetentionAdministrator(store: Store, fresh: Fresh): Profile {
  const actor = fresh()
  if (actor.ageLimit !== null) fail(403, RECORDING_RETENTION_REFUSED)
  return eligibleAdmin(store, actor.id, actor.accountId) ?? fail(403, RECORDING_RETENTION_REFUSED)
}

// ------------------------------------------------------------ owners

type OwnerRow = Row & { id: string; name: string; account_name: string }
const ownerRow = (store: Store, profile: string) =>
  store.one(
    `SELECT p.id,p.name,p.disabled,p.account_id,a.name account_name,a.disabled account_disabled
     FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profile,
  ) as OwnerRow | null
const activeOwner = (row: Row | null) =>
  !!row && !row.disabled && !row.account_disabled && row.account_id !== 'demo-household'
function ownerFingerprint(store: Store, owners: string[]) {
  return digest(
    JSON.stringify(
      owners.map((profile) => {
        const r = ownerRow(store, profile)
        return r ? [r.id, r.account_id, r.disabled, r.account_disabled] : [profile, null]
      }),
    ),
  )
}
const ownerDtos = (store: Store, owners: string[]): RecordingRetentionOwner[] =>
  owners.map((profile) => {
    const r = ownerRow(store, profile)
    return {
      id: profile,
      name: r ? String(r.name) : 'Unavailable profile',
      accountName: r ? String(r.account_name) : '',
    }
  })
const parseOwners = (value: unknown): string[] => {
  try {
    const owners = JSON.parse(String(value))
    if (Array.isArray(owners) && owners.every((o) => typeof o === 'string')) return owners
  } catch {}
  return fail(503, 'Recording retention settings are unreadable. Nothing was changed.')
}

export function recordingRetentionOwners(
  store: Store,
  fresh: Fresh,
  cursor: string | null,
): RecordingRetentionOwnerPage {
  recordingRetentionAdministrator(store, fresh)
  if (cursor !== null && !PROFILE_ID.test(cursor)) fail(400, 'Check the owner page.')
  const rows = store.all(
    `SELECT p.id,p.name,a.name account_name FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' AND p.id>? ORDER BY p.id LIMIT ?`,
    cursor ?? '',
    LIMITS.ownerPage + 1,
  )
  const page = rows.slice(0, LIMITS.ownerPage)
  return {
    owners: page.map((r) => ({
      id: r.id,
      name: String(r.name),
      accountName: String(r.account_name),
    })),
    nextCursor: rows.length > LIMITS.ownerPage ? page[page.length - 1].id : null,
  }
}

// ---------------------------------------------------- policy and prerequisites

type Policy = Row & {
  state: 'off' | 'active' | 'paused'
  revision: number
  basis: RecordingRetentionBasis | null
  days: number | null
  mode: RecordingRetentionMode | null
}
const policyRow = (store: Store) =>
  (store.one("SELECT * FROM recording_retention_policy WHERE id='recordings'") as Policy | null) ??
  fail(503, 'Recording retention settings are unavailable.')
const workerRow = (store: Store) =>
  store.one("SELECT * FROM recording_retention_worker WHERE id='recordings'") ??
  fail(503, 'Recording retention worker state is unavailable.')
const lifecycleRow = (store: Store): Row | null =>
  has(store, 'recording_lifecycle_policy')
    ? (store.one("SELECT state,revision FROM recording_lifecycle_policy WHERE id='recordings'") ??
      null)
    : null
/** A restored archive or interrupted removal/return work must be reconciled first. */
function reconcileRequired(store: Store) {
  if (recordingPurgeInternals.restoredMarker(store)) return true
  return (
    recordingPurgeSchemaExists(store) && recordingPurgeInternals.reconcileReasons(store).length > 0
  )
}
/** Synchronous, write-free prerequisites (safe inside a transaction). */
function prerequisiteReasons(store: Store): RecordingRetentionPrerequisite[] {
  const reasons: RecordingRetentionPrerequisite[] = []
  if (!store.options.recordingsRoot) reasons.push('storage-unconfigured')
  const lifecycle = lifecycleRow(store)
  if (!lifecycle || lifecycle.state !== 'active') reasons.push('hide-policy-off')
  else if (recordingLifecycleCutoverState(store) !== 'complete') reasons.push('cutover-incomplete')
  if (reconcileRequired(store)) reasons.push('reconcile-required')
  return reasons
}
/** Outside transactions: lets the hide policy apply this process's strict admission, then reads. */
function prerequisites(store: Store) {
  recordingLifecyclePolicy(store)
  return prerequisiteReasons(store)
}
/** A changed dependency pauses an active policy; it never resumes on its own. */
function dependencyChange(store: Store, row: Policy): RecordingRetentionPolicyReason | null {
  if (!eligibleAdmin(store, row.profile_id, row.account_id)) return 'administrator-changed'
  const owners = parseOwners(row.owners)
  if (
    !owners.length ||
    ownerFingerprint(store, owners) !== row.owner_fingerprint ||
    owners.some((o) => !activeOwner(ownerRow(store, o)))
  )
    return 'owners-changed'
  const lifecycle = lifecycleRow(store)
  if (
    !lifecycle ||
    !['active', 'draining'].includes(lifecycle.state) ||
    lifecycle.revision !== row.hide_revision
  )
    return 'hide-policy-changed'
  if (storageFingerprint(store) !== row.storage) return 'storage-changed'
  return null
}
function policyEvent(
  store: Store,
  revision: number,
  action: string,
  state: string,
  actor: { id: string | null; accountId: string | null },
  row: Row,
  reason: string,
) {
  store.run(
    'INSERT INTO recording_retention_policy_events VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    state,
    actor.id,
    actor.accountId,
    row.basis ?? null,
    row.days ?? null,
    row.mode ?? null,
    row.owners ?? '[]',
    reason,
    now(store),
  )
}
type ObservedPause = { revision: number; reason: RecordingRetentionPolicyReason }
/** A failed transaction cannot erase a dependency change it already observed. */
const observedPauses = new WeakMap<Store, ObservedPause>()
function observedReason(store: Store, row: Policy) {
  const observed = observedPauses.get(store)
  return observed?.revision === row.revision ? observed.reason : dependencyChange(store, row)
}
export function pauseRecordingRetentionIfNeeded(store: Store) {
  if (store.closed || !recordingRetentionSchemaExists(store)) return
  const row = policyRow(store)
  if (row.state !== 'active') {
    observedPauses.delete(store)
    return
  }
  const reason = observedReason(store, row)
  if (!reason) {
    observedPauses.delete(store)
    return
  }
  const observed = { revision: row.revision, reason }
  observedPauses.set(store, observed)
  // Call after the refusing transaction unwinds. Keep the observation if this
  // independent write fails, so another operation cannot resume the revision.
  if (store.db.isTransaction) return
  store.transaction(() => {
    const current = policyRow(store)
    if (current.state !== 'active' || current.revision !== observed.revision) return
    store.run(
      "UPDATE recording_retention_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='recordings'",
      current.revision + 1,
      observed.reason,
      now(store),
    )
    policyEvent(
      store,
      current.revision + 1,
      'paused',
      'paused',
      { id: null, accountId: null },
      current,
      observed.reason,
    )
  })
  if (observedPauses.get(store) === observed) observedPauses.delete(store)
}
function preserveDependencyPause<T>(store: Store, work: () => T): T {
  try {
    return work()
  } catch (error) {
    pauseRecordingRetentionIfNeeded(store)
    throw error
  }
}
function policyDto(store: Store, row: Policy | null): RecordingRetentionPolicy {
  return {
    state: row?.state ?? 'off',
    revision: row?.revision ?? 0,
    basis: row?.basis ?? null,
    days: row?.days ?? null,
    mode: row?.mode ?? null,
    owners: row ? ownerDtos(store, parseOwners(row.owners)) : [],
    changedAt: row?.updated_at ?? null,
    reason: (row?.reason ?? null) as RecordingRetentionPolicyReason | null,
  }
}
function pendingCounts(store: Store, revision: number) {
  const row = store.one(
    `SELECT COUNT(DISTINCT p.id) proposals,COUNT(i.recording_id) items FROM recording_retention_proposals p
     JOIN recording_retention_proposal_items i ON i.proposal_id=p.id
     WHERE p.policy_revision=? AND p.state='pending' AND i.state='pending'`,
    revision,
  )!
  return { proposals: Number(row.proposals), items: Number(row.items) }
}

export function recordingRetentionStatus(store: Store, fresh: Fresh): RecordingRetentionStatus {
  recordingRetentionAdministrator(store, fresh)
  // Reading never creates the schema, schedules work or enables anything.
  const exists = recordingRetentionSchemaExists(store)
  if (exists) {
    pauseRecordingRetentionIfNeeded(store)
    settleFinishedAttempts(store)
  }
  const reasons = prerequisites(store)
  const row = exists ? policyRow(store) : null
  const worker = exists ? workerRow(store) : null
  const pending = row ? pendingCounts(store, row.revision) : { proposals: 0, items: 0 }
  // Pausing and the hide policy's claim settlement can wait for another writer.
  recordingRetentionAdministrator(store, fresh)
  return {
    policy: policyDto(store, row),
    prerequisites: reasons,
    lastPass:
      worker?.last_pass_at != null
        ? {
            at: worker.last_pass_at,
            outcome: worker.last_outcome as RecordingRetentionPassOutcome,
            examined: worker.last_examined,
            proposed: worker.last_proposed,
            hidden: worker.last_hidden,
            refused: worker.last_refused,
          }
        : null,
    nextPassAt: row?.state === 'active' && worker ? worker.next_pass_at || null : null,
    pending: { ...pending, capped: pending.items >= LIMITS.pendingItems },
    explanation: RECORDING_RETENTION_EXPLANATION,
  }
}

// --------------------------------------------------------- policy reviews

const days = z.number().int().min(LIMITS.days.min).max(LIMITS.days.max)
const revisionField = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const policyPreviewSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('configure'),
      expectedRevision: revisionField,
      basis: z.enum(['completion', 'age']),
      days,
      mode: z.enum(['propose', 'hide']),
      owners: z.array(z.string().regex(PROFILE_ID)).min(1).max(LIMITS.owners),
    })
    .strict(),
  z.object({ action: z.literal('disable'), expectedRevision: revisionField }).strict(),
])
const policyConfirmSchema = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    acknowledge: z.literal(true),
    unwatched: z.literal(true).optional(),
    automaticHide: z.literal(true).optional(),
  })
  .strict()
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the recording retention fields.')
}
const prerequisiteRefusal = (reasons: RecordingRetentionPrerequisite[]) =>
  fail(
    409,
    `Recording retention cannot be turned on now: ${reasons
      .map((r) =>
        r === 'storage-unconfigured'
          ? 'recording storage is not configured'
          : r === 'hide-policy-off'
            ? 'reviewed recording media actions are not on'
            : r === 'cutover-incomplete'
              ? 'this server is still stopping older recording players'
              : 'the recording archive needs reconciliation',
      )
      .join('; ')}. Nothing was changed.`,
  )

function policyReviewLines(store: Store, row: Row, owners: RecordingRetentionOwner[]): string[] {
  if (row.action === 'disable') return [RECORDING_RETENTION_DISABLE_EXPLANATION]
  const names = owners.map((o) => o.name).join(', ')
  const lines = [
    row.basis === 'completion'
      ? `Basis: recordings their owner completed more than ${row.days} days ago. Missing, reset or another profile’s progress never counts as completion.`
      : `Basis: finished recordings that ended and last changed more than ${row.days} days ago. This includes UNWATCHED recordings.`,
    `Recording owners: ${names} (${owners.length} selected). Recordings of other profiles are never considered.`,
    row.mode === 'hide'
      ? 'Mode: automatically hide eligible recordings once a day, through the same reviewed metadata-only hide.'
      : 'Mode: propose recordings only. Nothing is hidden until you review and confirm a proposal.',
    'Never eligible: kept recordings (directly, through trims or a native title or episode), captures, pending trims, recordings in use, recordings someone saved progress on in the last 24 hours, and anything Lantern cannot verify.',
    'Hiding keeps every file on disk and all history and saved positions. Recovery is a separate review on each recording. Retention never deletes or permanently removes media and never turns on any other setting.',
  ]
  void store
  return lines
}
function policyReviewDto(store: Store, row: Row): RecordingRetentionPolicyReview {
  const owners = ownerDtos(store, parseOwners(row.owners))
  return {
    id: row.id,
    action: row.action,
    revision: row.base_revision,
    digest: row.digest,
    expiresAt: row.expires_at,
    basis: row.basis ?? null,
    days: row.days ?? null,
    mode: row.mode ?? null,
    owners,
    requires: { unwatched: row.basis === 'age', automaticHide: row.mode === 'hide' },
    lines: policyReviewLines(store, row, owners),
  }
}
function pendingReviewLimit(store: Store, profile: string, at: number) {
  // Expired unconfirmed reviews can never apply; old ones are pruned.
  store.run(
    'DELETE FROM recording_retention_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    at - DAY,
  )
  const n =
    Number(
      store.one(
        'SELECT COUNT(*) n FROM recording_retention_policy_previews WHERE profile_id=? AND confirmed_at IS NULL AND expires_at>?',
        profile,
        at,
      )!.n,
    ) +
    Number(
      store.one(
        "SELECT COUNT(*) n FROM recording_retention_reviews WHERE profile_id=? AND kind='manual' AND confirmed_at IS NULL AND expires_at>?",
        profile,
        at,
      )!.n,
    )
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing retention review before creating another.')
}

export function previewRecordingRetentionPolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingRetentionPolicyReview {
  recordingRetentionAdministrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  if (value.action === 'configure') {
    if (value.basis === 'age' && value.mode !== 'propose')
      fail(400, 'The age basis only creates proposals; it can never hide automatically.')
    if (new Set(value.owners).size !== value.owners.length)
      fail(400, 'Choose each recording owner only once.')
  }
  ensureRecordingRetentionSchema(store)
  pauseRecordingRetentionIfNeeded(store)
  if (value.action === 'configure') {
    const reasons = prerequisites(store)
    if (reasons.length) prerequisiteRefusal(reasons)
  }
  return store.transaction(() => {
    const actor = recordingRetentionAdministrator(store, fresh),
      row = policyRow(store),
      at = now(store)
    if (row.revision !== value.expectedRevision)
      fail(409, 'Recording retention changed. Review the current state again.')
    if (value.action === 'disable' && row.state === 'off')
      fail(409, 'Recording retention is already off.')
    let owners: string[] = [],
      lifecycle: Row | null = null
    if (value.action === 'configure') {
      const reasons = prerequisiteReasons(store)
      if (reasons.length) prerequisiteRefusal(reasons)
      owners = [...value.owners].sort()
      if (owners.some((o) => !activeOwner(ownerRow(store, o))))
        fail(409, 'A chosen recording owner is unavailable. Choose owners again.')
      lifecycle = lifecycleRow(store)
    }
    pendingReviewLimit(store, actor.id, at)
    const key = id()
    const fields = {
      basis: value.action === 'configure' ? value.basis : null,
      days: value.action === 'configure' ? value.days : null,
      mode: value.action === 'configure' ? value.mode : null,
      owners: JSON.stringify(owners),
      ownerFingerprint: value.action === 'configure' ? ownerFingerprint(store, owners) : null,
      storage: value.action === 'configure' ? storageFingerprint(store) : null,
      hideRevision: lifecycle ? Number(lifecycle.revision) : null,
    }
    store.run(
      'INSERT INTO recording_retention_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      fields.basis,
      fields.days,
      fields.mode,
      fields.owners,
      fields.ownerFingerprint,
      fields.storage,
      fields.hideRevision,
      digest(
        JSON.stringify({
          key,
          actor: actor.id,
          account: actor.accountId,
          action: value.action,
          base: row.revision,
          ...fields,
          at,
        }),
      ),
      at,
      at + RECORDING_RETENTION_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(
      store,
      store.one('SELECT * FROM recording_retention_policy_previews WHERE id=?', key)!,
    )
  })
}

export function recordingRetentionPolicyReview(
  store: Store,
  fresh: Fresh,
  previewId: string,
): RecordingRetentionPolicyReviewState {
  const actor = recordingRetentionAdministrator(store, fresh)
  if (!HEX32.test(previewId) || !recordingRetentionSchemaExists(store))
    fail(404, 'This settings review is unavailable.')
  const row =
    store.one(
      'SELECT * FROM recording_retention_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
      previewId,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This settings review is unavailable.')
  return {
    review: policyReviewDto(store, row),
    confirmed: row.confirmed_at !== null,
    appliedRevision: row.applied_revision ?? null,
    expired: row.confirmed_at === null && row.expires_at <= now(store),
  }
}

export function confirmRecordingRetentionPolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): RecordingRetentionPolicyReceipt {
  recordingRetentionAdministrator(store, fresh)
  const value = parse(policyConfirmSchema, input)
  if (!recordingRetentionSchemaExists(store)) fail(404, 'This settings review is unavailable.')
  ensureRecordingRetentionSchema(store)
  pauseRecordingRetentionIfNeeded(store)
  // Lets the hide policy settle this process's strict admission before the check.
  recordingLifecyclePolicy(store)
  const applied = store.transaction(() => {
    // Rights are read again after the body and after the write-lock wait.
    const actor = recordingRetentionAdministrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM recording_retention_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This settings review is unavailable.')
    if (preview.digest !== value.digest)
      fail(409, 'This settings review changed. Review the current state again.')
    if (preview.confirmed_at !== null)
      return {
        action: preview.action,
        revision: preview.applied_revision as number,
        replayed: true,
      }
    if (preview.expires_at <= now(store)) fail(409, 'This settings review expired. Review again.')
    const ageGate = preview.basis === 'age',
      hideGate = preview.mode === 'hide'
    if (ageGate !== !!value.unwatched || hideGate !== !!value.automaticHide)
      fail(
        400,
        ageGate
          ? 'Acknowledge that this policy includes unwatched recordings.'
          : hideGate
            ? 'Acknowledge automatic hiding before turning it on.'
            : 'Check the recording retention fields.',
      )
    const row = policyRow(store)
    // A stale review never overwrites a newer decision.
    if (
      row.revision !== preview.base_revision ||
      (preview.action === 'disable' && row.state === 'off')
    )
      fail(409, 'Recording retention changed after this review. Review again.')
    const revision = row.revision + 1,
      at = now(store)
    if (preview.action === 'configure') {
      const reasons = prerequisiteReasons(store)
      if (reasons.length) prerequisiteRefusal(reasons)
      const owners = parseOwners(preview.owners)
      const lifecycle = lifecycleRow(store)
      if (
        owners.some((o) => !activeOwner(ownerRow(store, o))) ||
        ownerFingerprint(store, owners) !== preview.owner_fingerprint ||
        storageFingerprint(store) !== preview.storage ||
        lifecycle?.revision !== preview.hide_revision
      )
        fail(409, 'Recording owners, storage or recording media actions changed. Review again.')
      store.run(
        `UPDATE recording_retention_policy SET state='active',revision=?,basis=?,days=?,mode=?,owners=?,
         owner_fingerprint=?,profile_id=?,account_id=?,storage=?,hide_revision=?,reason='configured',updated_at=?
         WHERE id='recordings'`,
        revision,
        preview.basis,
        preview.days,
        preview.mode,
        preview.owners,
        preview.owner_fingerprint,
        actor.id,
        actor.accountId,
        preview.storage,
        preview.hide_revision,
        at,
      )
      policyEvent(store, revision, 'configured', 'active', actor, preview, 'configured')
      // A new revision starts its own cycle at the first owner; due at once.
      store.run(
        "UPDATE recording_retention_worker SET policy_revision=?,cursor_owner=0,cursor_after='',next_pass_at=0 WHERE id='recordings'",
        revision,
      )
    } else {
      store.run(
        "UPDATE recording_retention_policy SET state='off',revision=?,reason='disabled',updated_at=? WHERE id='recordings'",
        revision,
        at,
      )
      policyEvent(store, revision, 'disabled', 'off', actor, row, 'disabled')
    }
    store.run(
      'UPDATE recording_retention_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
      at,
      revision,
      preview.id,
    )
    return { action: preview.action, revision, replayed: false }
  })
  if (applied.action === 'configure' && !applied.replayed) wakeRecordingRetention(store, 1000)
  const row = policyRow(store)
  recordingRetentionAdministrator(store, fresh)
  return {
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: row.revision !== applied.revision,
    policy: policyDto(store, row),
  }
}

// ------------------------------------------------------- recording facts

type Snapshot = {
  id: string
  owner: string
  title: string
  basis: RecordingRetentionBasis
  /** Media-state revision (0 = never decided). */
  revision: number
  /** The owner's completed progress (completion) or the recording's end (age). */
  basisAt: number
  source: string
  progress: string
}
type Inspection = { reasons: RecordingRetentionReason[]; snapshot: Snapshot }
function hasMedia(store: Store, r: Row) {
  return (
    !!r.master &&
    !!store.one(
      'SELECT f.id FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? LIMIT 1',
      r.id,
    ) &&
    !store.one(
      'SELECT t.id FROM dvr_tracks t WHERE t.recording_id=? AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id) LIMIT 1',
      r.id,
    )
  )
}
function media(store: Store, recording: string): { state: string; revision: number } | null {
  try {
    const state = recordingMediaState(store.db, recording)
    if (!has(store, 'dvr_recording_media')) return { state, revision: 0 }
    const row = store.one(
      'SELECT revision FROM dvr_recording_media WHERE recording_id=?',
      recording,
    )
    if (!row) return { state, revision: 0 }
    return Number.isSafeInteger(row.revision) && row.revision > 0
      ? { state, revision: row.revision }
      : null
  } catch {
    return null
  }
}
const validTime = (value: unknown, at: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= at
/** Positive owner completion: completed=1, a finished position and a valid saved time. */
function completion(p: Row | undefined, at: number) {
  if (!p || p.completed !== 1) return null
  const { position, duration } = p
  if (
    typeof position !== 'number' ||
    typeof duration !== 'number' ||
    !Number.isFinite(position) ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    position < duration * 0.95 ||
    position > duration + 1 ||
    !validTime(p.updated_at, at) ||
    p.updated_at <= 0
  )
    return null
  return p.updated_at as number
}
/**
 * Every eligibility fact for one recording under a policy revision, plus the
 * exact evidence a review binds. Synchronous and write-free.
 */
function inspect(
  store: Store,
  policy: Policy,
  r: Row,
  at: number,
  options: { claims: boolean; decisions: boolean },
): Inspection {
  const reasons: RecordingRetentionReason[] = []
  const owners = parseOwners(policy.owners)
  if (!owners.includes(r.profile_id)) reasons.push('not-in-scope')
  else if (!activeOwner(ownerRow(store, r.profile_id))) reasons.push('owner-inactive')
  if (!store.options.recordingsRoot) reasons.push('storage-unconfigured')
  if (reconcileRequired(store)) reasons.push('reconcile-required')
  // Any capture lease, even a stale one, protects until a capture settles it.
  if (!TERMINAL.includes(r.state) || r.lease_owner != null) reasons.push('not-finished')
  if (!Number.isSafeInteger(r.ends_at) || r.ends_at > at) reasons.push('window-open')
  if (!hasMedia(store, r)) reasons.push('no-media')
  const m = media(store, r.id)
  if (!m || m.state !== 'available') reasons.push('not-available')
  try {
    if (recordingPermanentlyKept(store, r.id)) reasons.push('kept')
  } catch {
    reasons.push('protection-unknown')
  }
  if (trimPending(store, r.id)) reasons.push('trim-pending')
  if (options.claims && mediaClaimConflict(store, 'lifecycle', [recordingMediaScope(r.id)]))
    reasons.push('in-use')
  // Recent progress by ANY profile blocks; absence never proves inactivity.
  const progress = store.all(
    'SELECT profile_id,position,duration,completed,updated_at FROM dvr_progress WHERE recording_id=? ORDER BY profile_id',
    r.id,
  )
  let unreadable = false,
    last = -1
  for (const p of progress) {
    if (!validTime(p.updated_at, at)) unreadable = true
    else last = Math.max(last, p.updated_at)
  }
  if (unreadable) reasons.push('activity-unreadable')
  else if (last >= at - LIMITS.activityMs) reasons.push('recent-activity')
  const cutoff = at - (policy.days ?? LIMITS.days.max) * DAY
  let basisAt = -1
  if (policy.basis === 'completion') {
    const completed = completion(
      progress.find((p) => p.profile_id === r.profile_id),
      at,
    )
    if (completed === null) reasons.push('not-completed')
    else if (completed >= cutoff) reasons.push('too-recent')
    else basisAt = completed
  } else if (policy.basis === 'age') {
    if (
      !Number.isSafeInteger(r.ends_at) ||
      r.ends_at >= cutoff ||
      !validTime(r.updated_at, at) ||
      r.updated_at >= cutoff
    )
      reasons.push('too-recent')
    else basisAt = r.ends_at
  } else reasons.push('policy-changed')
  if (
    options.decisions &&
    store.one(
      'SELECT 1 FROM recording_retention_decisions WHERE policy_revision=? AND recording_id=?',
      policy.revision,
      r.id,
    )
  )
    reasons.push('decided')
  const fragments = store.one(
    'SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
    r.id,
  )!
  return {
    reasons,
    snapshot: {
      id: r.id,
      owner: r.profile_id,
      title: String(r.title),
      basis: (policy.basis ?? 'completion') as RecordingRetentionBasis,
      revision: m?.revision ?? -1,
      basisAt,
      source: digest(
        JSON.stringify([
          r.profile_id,
          r.channel_id,
          r.state,
          r.starts_at,
          r.ends_at,
          r.updated_at,
          r.lease_owner ?? null,
          r.master ?? null,
          r.age_rating ?? null,
          fragments.n,
          fragments.last,
        ]),
      ),
      progress: digest(JSON.stringify(progress)),
    },
  }
}
const recordingRow = (store: Store, recording: string) =>
  HEX32.test(recording) ? store.one('SELECT * FROM dvr_recordings WHERE id=?', recording) : null
const refusal = (reasons: RecordingRetentionReason[]) =>
  `This recording cannot be hidden by retention now. ${[...new Set(reasons)]
    .map((r) => recordingRetentionReasonText[r])
    .join(' ')} Nothing was changed.`
/**
 * The exact reviewed evidence is unchanged and still eligible. Claims are not
 * consulted here: inside the hide's claim our own lifecycle owner is present,
 * and the hide path performs the authoritative claim check itself.
 */
function verifySnapshots(
  store: Store,
  policy: Policy,
  snapshots: Snapshot[],
  decision: { kind: 'proposed' | 'attempted'; ref: string },
) {
  const at = now(store)
  for (const s of snapshots) {
    const r = recordingRow(store, s.id) ?? fail(409, 'This recording changed. Review again.')
    const current = inspect(store, policy, r, at, { claims: false, decisions: false })
    if (current.reasons.length) fail(409, refusal(current.reasons))
    if (JSON.stringify(current.snapshot) !== JSON.stringify(s))
      fail(
        409,
        'This recording, its progress or its media changed. Review again. Nothing was changed.',
      )
    const d = store.one(
      'SELECT kind,ref FROM recording_retention_decisions WHERE policy_revision=? AND recording_id=?',
      policy.revision,
      s.id,
    )
    if (!d || d.kind !== decision.kind || d.ref !== decision.ref)
      fail(409, 'This recording was already decided. Review the current state again.')
  }
}
function activePolicy(store: Store, revision: number) {
  const policy = policyRow(store)
  if (policy.state !== 'active' || policy.revision !== revision)
    fail(
      409,
      'Recording retention changed or is off. Review the current state again. Nothing was changed.',
    )
  const reason = observedReason(store, policy)
  if (reason) {
    observedPauses.set(store, { revision, reason })
    if (!store.db.isTransaction) pauseRecordingRetentionIfNeeded(store)
    fail(
      409,
      'Recording retention is paused because its administrator, owners, storage or media actions changed. Nothing was changed.',
    )
  }
  if (prerequisiteReasons(store).length)
    fail(409, 'Recording retention prerequisites are not met now. Nothing was changed.')
  return policy
}
function audit(
  store: Store,
  kind: string,
  fields: {
    revision?: number | null
    review?: string | null
    proposal?: string | null
    recording?: string | null
    operation?: string | null
    profile?: string | null
  },
) {
  store.run(
    'INSERT INTO recording_retention_audit VALUES (?,?,?,?,?,?,?,?,?)',
    id(),
    now(store),
    kind,
    fields.revision ?? null,
    fields.review ?? null,
    fields.proposal ?? null,
    fields.recording ?? null,
    fields.operation ?? null,
    fields.profile ?? null,
  )
}

// ------------------------------------------------------------ proposals

function proposalDto(store: Store, row: Row, current: number): RecordingRetentionProposal {
  const undecided = Number(
    store.one(
      "SELECT COUNT(*) n FROM recording_retention_proposal_items WHERE proposal_id=? AND state='pending'",
      row.id,
    )!.n,
  )
  return {
    id: row.id,
    policyRevision: row.policy_revision,
    basis: row.basis,
    createdAt: row.created_at,
    state: row.state,
    items: row.items,
    undecided,
    superseded: row.policy_revision !== current,
  }
}
const proposalCursor = (row: Row) => `${row.created_at}-${row.id}`
export function recordingRetentionProposals(
  store: Store,
  fresh: Fresh,
  cursor: string | null,
): RecordingRetentionProposalPage {
  recordingRetentionAdministrator(store, fresh)
  const match = cursor === null ? null : cursor.match(/^(\d{1,16})-([a-f0-9]{32})$/)
  if (cursor !== null && !match) fail(400, 'Check the proposal page.')
  if (!recordingRetentionSchemaExists(store)) return { proposals: [], nextCursor: null }
  const current = policyRow(store).revision
  const rows = match
    ? store.all(
        `SELECT * FROM recording_retention_proposals WHERE (created_at<?) OR (created_at=? AND id<?)
         ORDER BY created_at DESC,id DESC LIMIT ?`,
        Number(match[1]),
        Number(match[1]),
        match[2],
        LIMITS.proposalPage + 1,
      )
    : store.all(
        'SELECT * FROM recording_retention_proposals ORDER BY created_at DESC,id DESC LIMIT ?',
        LIMITS.proposalPage + 1,
      )
  const page = rows.slice(0, LIMITS.proposalPage)
  return {
    proposals: page.map((r) => proposalDto(store, r, current)),
    nextCursor: rows.length > LIMITS.proposalPage ? proposalCursor(page[page.length - 1]) : null,
  }
}
const proposalRow = (store: Store, proposal: string) =>
  (HEX32.test(proposal) && recordingRetentionSchemaExists(store)
    ? store.one('SELECT * FROM recording_retention_proposals WHERE id=?', proposal)
    : null) ?? fail(404, 'This proposal is unavailable.')

export function recordingRetentionProposal(
  store: Store,
  fresh: Fresh,
  proposal: string,
  cursor: string | null,
): RecordingRetentionProposalDetail {
  recordingRetentionAdministrator(store, fresh)
  if (cursor !== null && !/^\d{1,4}$/.test(cursor)) fail(400, 'Check the proposal page.')
  const row = proposalRow(store, proposal)
  const policy = policyRow(store)
  const after = cursor === null ? -1 : Number(cursor)
  const rows = store.all(
    `SELECT i.*,r.title,r.id rid FROM recording_retention_proposal_items i
     LEFT JOIN dvr_recordings r ON r.id=i.recording_id
     WHERE i.proposal_id=? AND i.ordinal>? ORDER BY i.ordinal LIMIT ?`,
    row.id,
    after,
    LIMITS.itemPage + 1,
  )
  const page = rows.slice(0, LIMITS.itemPage)
  const at = now(store)
  const items = page.map((item): RecordingRetentionItem => {
    const r = item.rid ? recordingRow(store, item.recording_id) : null
    const m = media(store, item.recording_id)
    let reasons: RecordingRetentionReason[] = []
    if (row.policy_revision !== policy.revision || policy.state !== 'active')
      reasons.push('policy-changed')
    if (!r) reasons.push('not-available')
    else if (item.state === 'pending') {
      const found = inspect(store, policy, r, at, { claims: true, decisions: false })
      reasons = [...reasons, ...found.reasons]
    } else reasons.push('decided')
    const owner = ownerRow(store, item.owner_id)
    return {
      recordingId: item.recording_id,
      title: r ? String(r.title) : 'Unavailable recording',
      ownerName: owner ? String(owner.name) : 'Unavailable profile',
      state: item.state,
      media: (m?.state ?? 'available') as RecordingRetentionItem['media'],
      revision: m?.revision ?? -1,
      eligible: item.state === 'pending' && reasons.length === 0,
      reasons: [...new Set(reasons)],
    }
  })
  recordingRetentionAdministrator(store, fresh)
  return {
    proposal: proposalDto(store, row, policy.revision),
    items,
    nextCursor: rows.length > LIMITS.itemPage ? String(page[page.length - 1].ordinal) : null,
  }
}

const dismissSchema = z
  .object({
    items: z.array(z.string().regex(HEX32)).min(1).max(LIMITS.dismissItems).optional(),
    acknowledge: z.literal(true),
  })
  .strict()
/** Dismissal has no media effect; dismissed recordings are not proposed again under this revision. */
export function dismissRecordingRetentionProposal(
  store: Store,
  fresh: Fresh,
  proposal: string,
  input: unknown,
): RecordingRetentionDismissal {
  recordingRetentionAdministrator(store, fresh)
  const value = parse(dismissSchema, input)
  if (value.items && new Set(value.items).size !== value.items.length)
    fail(400, 'Choose each recording only once.')
  proposalRow(store, proposal)
  const result = store.transaction(() => {
    const actor = recordingRetentionAdministrator(store, fresh)
    const row = proposalRow(store, proposal),
      at = now(store)
    const named = value.items
      ? value.items.map(
          (recording) =>
            store.one(
              'SELECT * FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=?',
              row.id,
              recording,
            ) ?? fail(404, 'This proposal item is unavailable.'),
        )
      : store.all(
          "SELECT * FROM recording_retention_proposal_items WHERE proposal_id=? AND state='pending' ORDER BY ordinal",
          row.id,
        )
    let dismissed = 0
    for (const item of named) {
      if (item.state !== 'pending') continue
      store.run(
        "UPDATE recording_retention_proposal_items SET state='dismissed',updated_at=? WHERE proposal_id=? AND recording_id=? AND state='pending'",
        at,
        row.id,
        item.recording_id,
      )
      store.run(
        `INSERT INTO recording_retention_decisions VALUES (?,?,'dismissed',?,?)
         ON CONFLICT(policy_revision,recording_id) DO UPDATE SET kind='dismissed',ref=excluded.ref,at=excluded.at`,
        row.policy_revision,
        item.recording_id,
        row.id,
        at,
      )
      audit(store, 'dismissed', {
        revision: row.policy_revision,
        proposal: row.id,
        recording: item.recording_id,
        profile: actor.id,
      })
      dismissed++
    }
    closeIfDecided(store, row.id, at)
    return dismissed
  })
  const row = proposalRow(store, proposal)
  recordingRetentionAdministrator(store, fresh)
  return {
    proposal: proposalDto(store, row, policyRow(store).revision),
    dismissed: result,
    replayed: result === 0,
  }
}
function closeIfDecided(store: Store, proposal: string, at: number) {
  const row = store.one('SELECT state FROM recording_retention_proposals WHERE id=?', proposal)
  if (row?.state !== 'pending') return
  const counts = store.one(
    "SELECT SUM(state='pending') pending,SUM(state='hidden') hidden FROM recording_retention_proposal_items WHERE proposal_id=?",
    proposal,
  )!
  if (Number(counts.pending) > 0) return
  store.run(
    'UPDATE recording_retention_proposals SET state=?,updated_at=? WHERE id=?',
    Number(counts.hidden) > 0 ? 'closed' : 'dismissed',
    at,
    proposal,
  )
}

// ---------------------------------------------------- manual hide reviews

const itemSchema = z
  .object({
    id: z.string().regex(HEX32),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
const reviewSchema = z
  .object({
    proposalId: z.string().regex(HEX32),
    items: z.array(itemSchema).min(1).max(LIMITS.batch),
  })
  .strict()

/** Server-owned fresh for the reviewed hide: the requesting administrator plus this exact proposal evidence. */
function manualFresh(
  store: Store,
  fresh: Fresh,
  binding: { profile: string; account: string; revision: number; proposal: string },
  snapshots: Snapshot[],
): Fresh {
  return () => {
    hooks.get(store)?.fresh?.({ kind: 'manual', inTransaction: store.db.isTransaction })
    const actor = recordingRetentionAdministrator(store, fresh)
    if (actor.id !== binding.profile || actor.accountId !== binding.account)
      fail(409, 'The active profile changed.')
    const policy = activePolicy(store, binding.revision)
    const proposal = store.one(
      'SELECT * FROM recording_retention_proposals WHERE id=?',
      binding.proposal,
    )
    if (!proposal || proposal.state !== 'pending' || proposal.policy_revision !== binding.revision)
      fail(409, 'This proposal changed. Review the current state again. Nothing was changed.')
    for (const s of snapshots) {
      const item = store.one(
        'SELECT state FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=?',
        binding.proposal,
        s.id,
      )
      if (item?.state !== 'pending')
        fail(409, 'A recording in this review was already decided. Nothing was changed.')
    }
    verifySnapshots(store, policy, snapshots, { kind: 'proposed', ref: binding.proposal })
    return actor
  }
}
function reviewItems(store: Store, snapshots: Snapshot[]) {
  return snapshots.map((s) => {
    const owner = ownerRow(store, s.owner)
    return {
      recordingId: s.id,
      title: s.title,
      ownerName: owner ? String(owner.name) : 'Unavailable profile',
      revision: s.revision,
      basis: s.basis,
      basisAt: s.basisAt,
    }
  })
}
function reviewDto(store: Store, row: Row): RecordingRetentionReview {
  const snapshots = JSON.parse(row.snapshot) as Snapshot[]
  return {
    id: row.id,
    proposalId: row.proposal_id,
    policyRevision: row.policy_revision,
    digest: row.digest,
    expiresAt: row.expires_at,
    items: reviewItems(store, snapshots),
    explanation: RECORDING_RETENTION_HIDE_EXPLANATION,
  }
}

export function previewRecordingRetentionHide(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingRetentionReview {
  return preserveDependencyPause(store, () => prepareRecordingRetentionHide(store, fresh, input))
}
function prepareRecordingRetentionHide(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingRetentionReview {
  const actor = recordingRetentionAdministrator(store, fresh)
  const value = parse(reviewSchema, input)
  if (new Set(value.items.map((i) => i.id)).size !== value.items.length)
    fail(400, 'Choose each recording only once.')
  const proposal = proposalRow(store, value.proposalId)
  pauseRecordingRetentionIfNeeded(store)
  const reasons = prerequisites(store)
  if (reasons.length)
    fail(409, 'Recording retention prerequisites are not met now. Nothing was changed.')
  const policy = activePolicy(store, proposal.policy_revision)
  if (proposal.state !== 'pending') fail(409, 'This proposal was already decided.')
  const at = now(store)
  const snapshots = value.items.map((item) => {
    const listed =
      store.one(
        'SELECT * FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=?',
        proposal.id,
        item.id,
      ) ?? fail(404, 'This proposal item is unavailable.')
    if (listed.state !== 'pending') fail(409, 'A recording in this review was already decided.')
    const r = recordingRow(store, item.id) ?? fail(404, 'This proposal item is unavailable.')
    // A new review captures the actual current basis, progress and media evidence.
    const found = inspect(store, policy, r, at, { claims: true, decisions: false })
    if (found.reasons.length) fail(409, refusal(found.reasons))
    if (found.snapshot.revision !== item.revision)
      fail(409, 'This recording’s media state changed. Review the current state again.')
    return found.snapshot
  })
  store.transaction(() => pendingReviewLimit(store, actor.id, now(store)))
  const binding = {
    profile: actor.id,
    account: actor.accountId,
    revision: policy.revision,
    proposal: proposal.id,
  }
  const wrapped = manualFresh(store, fresh, binding, snapshots)
  // The existing reviewed hide creates and binds its own review.
  const hide = previewRecordingHide(store, wrapped, {
    items: snapshots.map((s) => ({ id: s.id, revision: s.revision })),
    note: 'Recording retention proposal',
  })
  return store.transaction(() => {
    const current = wrapped()
    pendingReviewLimit(store, current.id, now(store))
    const key = id(),
      serial = JSON.stringify(snapshots)
    store.run(
      'INSERT INTO recording_retention_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      'manual',
      proposal.id,
      policy.revision,
      current.id,
      current.accountId,
      hide.id,
      hide.digest,
      serial,
      digest(
        JSON.stringify({
          key,
          actor: current.id,
          account: current.accountId,
          proposal: proposal.id,
          revision: policy.revision,
          hide: hide.digest,
          snapshot: serial,
          at: now(store),
        }),
      ),
      now(store),
      hide.expiresAt,
      'ready',
      null,
      null,
      null,
      null,
    )
    return reviewDto(store, store.one('SELECT * FROM recording_retention_reviews WHERE id=?', key)!)
  })
}

const lifecycleReview = (store: Store, review: Row) =>
  review.lifecycle_review_id
    ? store.one(
        'SELECT confirmed_at,operation_id,expires_at FROM recording_lifecycle_reviews WHERE id=?',
        review.lifecycle_review_id,
      )
    : null
/** Records the reviewed hide's actual operation exactly once. */
function settle(store: Store, reviewId: string, operation: string, lease?: string) {
  store.transaction(() => {
    if (lease) {
      const w = workerRow(store)
      // An expired or replaced worker never publishes; the next owner settles from the receipt.
      if (w.lease_owner !== lease || w.lease_until <= now(store)) throw new LeaseLost(LOST)
    }
    const review = store.one('SELECT * FROM recording_retention_reviews WHERE id=?', reviewId)
    if (!review || review.confirmed_at !== null) return
    const at = now(store)
    store.run(
      "UPDATE recording_retention_reviews SET state='applied',confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL",
      at,
      operation,
      reviewId,
    )
    for (const s of JSON.parse(review.snapshot) as Snapshot[]) {
      store.run(
        `INSERT INTO recording_retention_decisions VALUES (?,?,'hidden',?,?)
         ON CONFLICT(policy_revision,recording_id) DO UPDATE SET kind='hidden',ref=excluded.ref,at=excluded.at`,
        review.policy_revision,
        s.id,
        reviewId,
        at,
      )
      if (review.proposal_id)
        store.run(
          "UPDATE recording_retention_proposal_items SET state='hidden',review_id=?,updated_at=? WHERE proposal_id=? AND recording_id=? AND state='pending'",
          reviewId,
          at,
          review.proposal_id,
          s.id,
        )
      audit(store, 'hidden', {
        revision: review.policy_revision,
        review: reviewId,
        proposal: review.proposal_id,
        recording: s.id,
        operation,
        profile: review.profile_id,
      })
    }
    if (review.proposal_id) closeIfDecided(store, review.proposal_id, at)
  })
}
function receipt(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  replayed: boolean,
): RecordingRetentionReceipt {
  const review =
    store.one('SELECT * FROM recording_retention_reviews WHERE id=?', reviewId) ??
    fail(503, 'This receipt is unavailable.')
  if (!review.operation_id) fail(503, 'This receipt is unavailable.')
  return {
    reviewId: review.id,
    proposalId: review.proposal_id ?? null,
    operation: recordingLifecycleOperation(store, fresh, review.operation_id),
    replayed,
  }
}

export async function confirmRecordingRetentionHide(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingRetentionReceipt> {
  try {
    return await applyRecordingRetentionHide(store, fresh, reviewId, input)
  } catch (error) {
    pauseRecordingRetentionIfNeeded(store)
    throw error
  }
}
async function applyRecordingRetentionHide(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingRetentionReceipt> {
  recordingRetentionAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!HEX32.test(reviewId) || !recordingRetentionSchemaExists(store))
    fail(404, 'This review is unavailable.')
  const load = () => {
    const actor = recordingRetentionAdministrator(store, fresh)
    const review =
      store.one(
        "SELECT * FROM recording_retention_reviews WHERE id=? AND kind='manual' AND profile_id=? AND account_id=?",
        reviewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This review is unavailable.')
    if (review.digest !== value.digest)
      fail(409, 'This review changed. Review the current state again.')
    return review
  }
  let review = load()
  if (!['ready', 'applied'].includes(review.state)) fail(409, 'This review is no longer current.')
  // Exact replays answer the original receipt and current state, even after later decisions.
  if (review.confirmed_at !== null) return receipt(store, fresh, review.id, true)
  const prior = lifecycleReview(store, review)
  if (prior?.confirmed_at != null) {
    settle(store, review.id, prior.operation_id)
    load()
    return receipt(store, fresh, review.id, true)
  }
  if (review.expires_at <= now(store)) fail(409, 'This review expired. Review again.')
  // The attempt is durable before any effect.
  store.transaction(() => {
    review = load()
    store.run(
      'UPDATE recording_retention_reviews SET attempted_at=COALESCE(attempted_at,?) WHERE id=? AND confirmed_at IS NULL',
      now(store),
      review.id,
    )
  })
  const snapshots = JSON.parse(review.snapshot) as Snapshot[]
  const wrapped = manualFresh(
    store,
    fresh,
    {
      profile: review.profile_id,
      account: review.account_id,
      revision: review.policy_revision,
      proposal: review.proposal_id,
    },
    snapshots,
  )
  let operation: string, replayed: boolean
  try {
    const result = await confirmRecordingReview(
      store,
      wrapped,
      'hide',
      review.lifecycle_review_id,
      {
        digest: review.lifecycle_digest,
        acknowledge: true,
      },
    )
    operation = result.operation.id
    replayed = result.replayed
  } catch (error) {
    pauseRecordingRetentionIfNeeded(store)
    const latest = lifecycleReview(store, review)
    if (latest?.confirmed_at == null) throw error
    operation = latest.operation_id
    replayed = true
  }
  settle(store, review.id, operation)
  load()
  return receipt(store, fresh, review.id, replayed)
}

export function recordingRetentionReview(
  store: Store,
  fresh: Fresh,
  reviewId: string,
): RecordingRetentionReviewState {
  const actor = recordingRetentionAdministrator(store, fresh)
  if (!HEX32.test(reviewId) || !recordingRetentionSchemaExists(store))
    fail(404, 'This review is unavailable.')
  const row =
    store.one(
      "SELECT * FROM recording_retention_reviews WHERE id=? AND kind='manual' AND profile_id=? AND account_id=?",
      reviewId,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is unavailable.')
  // A lost reply after the hide committed is settled from the hide's own receipt.
  const hide = lifecycleReview(store, row)
  if (row.confirmed_at === null && hide?.confirmed_at != null)
    settle(store, row.id, hide.operation_id)
  const current = store.one('SELECT * FROM recording_retention_reviews WHERE id=?', row.id)!
  const result = {
    review: reviewDto(store, current),
    confirmed: current.confirmed_at !== null,
    expired: current.confirmed_at === null && current.expires_at <= now(store),
    receipt: current.confirmed_at !== null ? receipt(store, fresh, current.id, true) : null,
  }
  recordingRetentionAdministrator(store, fresh)
  return result
}

// ------------------------------------------------------------- worker

class LeaseLost extends Error {}
class Superseded extends Error {}
function leaseCheck(store: Store, owner: string) {
  const w = workerRow(store)
  if (w.lease_owner !== owner || w.lease_until <= now(store)) throw new LeaseLost(LOST)
}
function acquireLease(store: Store, owner: string) {
  return store.transaction(() => {
    const w = workerRow(store),
      at = now(store)
    if (w.lease_owner && w.lease_owner !== owner && w.lease_until > at) return false
    store.run(
      "UPDATE recording_retention_worker SET lease_owner=?,lease_until=? WHERE id='recordings'",
      owner,
      at + leaseMs(store),
    )
    return true
  })
}
function renewLease(store: Store, owner: string, revision: number) {
  store.transaction(() => {
    leaseCheck(store, owner)
    const policy = policyRow(store)
    if (policy.state !== 'active' || policy.revision !== revision) throw new Superseded()
    activePolicy(store, revision)
    store.run(
      "UPDATE recording_retention_worker SET lease_until=? WHERE id='recordings' AND lease_owner=?",
      now(store) + leaseMs(store),
      owner,
    )
  })
}
function releaseLease(store: Store, owner: string) {
  try {
    if (!store.closed)
      store.transaction(() => {
        store.run(
          "UPDATE recording_retention_worker SET lease_owner=NULL,lease_until=0 WHERE id='recordings' AND lease_owner=?",
          owner,
        )
      })
  } catch {
    // A busy database leaves the lease to expire; it never authorizes anyone.
  }
}
/** Server-owned fresh for an automatic hide: the confirming administrator, this lease and exact evidence. */
function automaticFresh(
  store: Store,
  owner: string,
  review: string,
  revision: number,
  snapshots: Snapshot[],
): Fresh {
  return () => {
    hooks.get(store)?.fresh?.({ kind: 'automatic', inTransaction: store.db.isTransaction })
    leaseCheck(store, owner)
    const policy = activePolicy(store, revision)
    if (policy.basis !== 'completion' || policy.mode !== 'hide')
      fail(409, 'Recording retention no longer hides automatically. Nothing was changed.')
    const row = store.one('SELECT state FROM recording_retention_reviews WHERE id=?', review)
    if (!row || !['preparing', 'ready'].includes(row.state))
      fail(409, 'This retention attempt is no longer current. Nothing was changed.')
    verifySnapshots(store, policy, snapshots, { kind: 'attempted', ref: review })
    return (
      eligibleAdmin(store, policy.profile_id, policy.account_id) ??
      fail(403, RECORDING_RETENTION_REFUSED)
    )
  }
}
const yieldTurn = () => new Promise<void>((done) => setImmediate(done))
async function point(store: Store, name: 'intent' | 'prepared' | 'applied') {
  await hooks.get(store)?.point?.(name)
}
/** Marks an attempt that can no longer apply and allows a later pass to consider it again. */
function retire(store: Store, review: string, state: 'refused' | 'abandoned', message: string) {
  store.transaction(() => {
    const row = store.one('SELECT * FROM recording_retention_reviews WHERE id=?', review)
    if (!row || row.confirmed_at !== null || !['preparing', 'ready'].includes(row.state)) return
    store.run(
      'UPDATE recording_retention_reviews SET state=?,refusal=? WHERE id=? AND confirmed_at IS NULL',
      state,
      message.slice(0, 500),
      review,
    )
    store.run(
      "DELETE FROM recording_retention_decisions WHERE policy_revision=? AND kind='attempted' AND ref=?",
      row.policy_revision,
      review,
    )
    audit(store, state, { revision: row.policy_revision, review })
  })
}
/** Confirms a durable automatic attempt at most once; a crash or lost reply re-answers from the hide receipt. */
async function confirmAttempt(
  store: Store,
  owner: string,
  review: Row,
): Promise<'hidden' | 'refused' | 'unknown'> {
  const prior = lifecycleReview(store, review)
  if (prior?.confirmed_at != null) {
    settle(store, review.id, prior.operation_id, owner)
    return 'hidden'
  }
  if (!prior || prior.expires_at <= now(store)) {
    retire(store, review.id, 'refused', 'The reviewed hide expired before it was confirmed.')
    return 'refused'
  }
  const snapshots = JSON.parse(review.snapshot) as Snapshot[]
  const wrapped = automaticFresh(store, owner, review.id, review.policy_revision, snapshots)
  let operation: string
  try {
    operation = (
      await confirmRecordingReview(store, wrapped, 'hide', review.lifecycle_review_id, {
        digest: review.lifecycle_digest,
        acknowledge: true,
      })
    ).operation.id
  } catch (error) {
    pauseRecordingRetentionIfNeeded(store)
    const latest = lifecycleReview(store, review)
    if (latest?.confirmed_at != null) operation = latest.operation_id
    else if (error instanceof LeaseLost) throw error
    else if (error instanceof HttpError && error.status < 500) {
      retire(store, review.id, 'refused', error.message)
      return 'refused'
    } else return 'unknown'
  }
  await point(store, 'applied')
  settle(store, review.id, operation, owner)
  return 'hidden'
}
/** One durable automatic attempt of ≤8 recordings through the existing reviewed hide. */
async function attempt(store: Store, owner: string, policy: Policy, group: Snapshot[]) {
  const key = id()
  const accepted = store.transaction(() => {
    leaseCheck(store, owner)
    const current = activePolicy(store, policy.revision)
    const at = now(store)
    const keep: Snapshot[] = []
    for (const s of group) {
      const r = recordingRow(store, s.id)
      if (!r) continue
      const found = inspect(store, current, r, at, { claims: true, decisions: true })
      if (!found.reasons.length && JSON.stringify(found.snapshot) === JSON.stringify(s))
        keep.push(s)
    }
    if (!keep.length) return keep
    const serial = JSON.stringify(keep)
    store.run(
      'INSERT INTO recording_retention_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      'automatic',
      null,
      current.revision,
      current.profile_id,
      current.account_id,
      null,
      null,
      serial,
      digest(JSON.stringify({ key, revision: current.revision, snapshot: serial, at })),
      at,
      at + RECORDING_RETENTION_REVIEW_MS,
      'preparing',
      null,
      null,
      null,
      null,
    )
    for (const s of keep) {
      store.run(
        "INSERT INTO recording_retention_decisions VALUES (?,?,'attempted',?,?)",
        current.revision,
        s.id,
        key,
        at,
      )
      audit(store, 'attempt', { revision: current.revision, review: key, recording: s.id })
    }
    return keep
  })
  const refusedEarly = group.length - accepted.length
  if (!accepted.length) return { hidden: 0, refused: refusedEarly }
  await point(store, 'intent')
  await yieldTurn()
  const wrapped = automaticFresh(store, owner, key, policy.revision, accepted)
  let hide: { id: string; digest: string }
  try {
    hide = previewRecordingHide(store, wrapped, {
      items: accepted.map((s) => ({ id: s.id, revision: s.revision })),
      note: 'Automatic recording retention',
    })
  } catch (error) {
    pauseRecordingRetentionIfNeeded(store)
    if (error instanceof LeaseLost) throw error
    retire(store, key, 'refused', error instanceof Error ? error.message : 'Refused.')
    return { hidden: 0, refused: group.length }
  }
  store.transaction(() => {
    leaseCheck(store, owner)
    store.run(
      "UPDATE recording_retention_reviews SET lifecycle_review_id=?,lifecycle_digest=?,state='ready',attempted_at=? WHERE id=? AND state='preparing'",
      hide.id,
      hide.digest,
      now(store),
      key,
    )
  })
  await point(store, 'prepared')
  await yieldTurn()
  const row = store.one('SELECT * FROM recording_retention_reviews WHERE id=?', key)!
  const outcome = await confirmAttempt(store, owner, row)
  return outcome === 'hidden'
    ? { hidden: accepted.length, refused: refusedEarly }
    : { hidden: 0, refused: group.length }
}
/**
 * Read-side truth for attempts nobody owns any more (also while retention is
 * off or paused): a confirmed reviewed hide is recorded from its own receipt;
 * an expired, never-confirmed one can no longer apply. Never confirms anything.
 */
function settleFinishedAttempts(store: Store) {
  const w = workerRow(store)
  if (w.lease_owner && w.lease_until > now(store)) return
  for (const row of store.all(
    "SELECT * FROM recording_retention_reviews WHERE kind='automatic' AND state IN ('preparing','ready') ORDER BY created_at LIMIT 16",
  )) {
    const hide = lifecycleReview(store, row)
    if (hide?.confirmed_at != null) settle(store, row.id, hide.operation_id)
    else if (row.state === 'preparing' && row.expires_at <= now(store))
      retire(store, row.id, 'abandoned', 'The attempt stopped before a reviewed hide was prepared.')
    else if (row.state === 'ready' && (!hide || hide.expires_at <= now(store)))
      retire(store, row.id, 'refused', 'The reviewed hide expired before it was confirmed.')
  }
}
/** Truthfully finish attempts left by a crashed, stopped or expired worker. */
async function recoverAttempts(store: Store, owner: string) {
  let hidden = 0
  const rows = store.all(
    "SELECT * FROM recording_retention_reviews WHERE kind='automatic' AND state IN ('preparing','ready') ORDER BY created_at LIMIT 64",
  )
  for (const row of rows) {
    if (row.state === 'preparing' || !row.lifecycle_review_id) {
      // No reviewed hide was ever bound to this attempt, so nothing applied.
      retire(store, row.id, 'abandoned', 'The attempt stopped before a reviewed hide was prepared.')
      continue
    }
    renewLease(store, owner, policyRow(store).revision)
    const before = row.confirmed_at
    if ((await confirmAttempt(store, owner, row)) === 'hidden' && before === null)
      hidden += (JSON.parse(row.snapshot) as Snapshot[]).length
    await yieldTurn()
  }
  return hidden
}
/** One durable proposal batch; returns how many were added and where a cap stopped it. */
function propose(
  store: Store,
  owner: string,
  policy: Policy,
  group: Snapshot[],
  pass: { id: string; proposal: string | null },
) {
  return store.transaction(() => {
    leaseCheck(store, owner)
    const current = activePolicy(store, policy.revision)
    const at = now(store)
    let room = LIMITS.pendingItems - pendingCounts(store, current.revision).items
    let added = 0,
      refused = 0
    for (let i = 0; i < group.length; i++) {
      if (room <= 0) return { added, refused, stoppedAt: group[i].id }
      const s = group[i]
      const r = recordingRow(store, s.id)
      const found = r ? inspect(store, current, r, at, { claims: true, decisions: true }) : null
      if (!found || found.reasons.length) {
        refused++
        continue
      }
      let proposal = pass.proposal
        ? store.one('SELECT * FROM recording_retention_proposals WHERE id=?', pass.proposal)
        : null
      if (!proposal || proposal.items >= LIMITS.proposalItems || proposal.state !== 'pending') {
        const created = id()
        store.run(
          "INSERT INTO recording_retention_proposals VALUES (?,?,?,?,?,'pending',0,?)",
          created,
          current.revision,
          current.basis,
          pass.id,
          at,
          at,
        )
        pass.proposal = created
        proposal = store.one('SELECT * FROM recording_retention_proposals WHERE id=?', created)!
      }
      store.run(
        "INSERT INTO recording_retention_proposal_items VALUES (?,?,?,?,'pending',NULL,?)",
        proposal.id,
        proposal.items,
        s.id,
        s.owner,
        at,
      )
      store.run(
        'UPDATE recording_retention_proposals SET items=items+1,updated_at=? WHERE id=?',
        at,
        proposal.id,
      )
      store.run(
        "INSERT INTO recording_retention_decisions VALUES (?,?,'proposed',?,?)",
        current.revision,
        s.id,
        proposal.id,
        at,
      )
      audit(store, 'proposed', {
        revision: current.revision,
        proposal: proposal.id,
        recording: s.id,
      })
      added++
      room--
    }
    return { added, refused, stoppedAt: null as string | null }
  })
}
function recordPass(
  store: Store,
  owner: string | null,
  outcome: RecordingRetentionPassOutcome,
  counts: { examined: number; proposed: number; hidden: number; refused: number },
  cursor: { revision: number; owner: number; after: string } | null,
  nextMs: number,
) {
  try {
    store.transaction(() => {
      const w = workerRow(store),
        at = now(store)
      if (owner ? w.lease_owner !== owner : w.lease_owner && w.lease_until > at) return
      store.run(
        `UPDATE recording_retention_worker SET last_pass_at=?,last_outcome=?,last_examined=?,last_proposed=?,
         last_hidden=?,last_refused=?,next_pass_at=? WHERE id='recordings'`,
        at,
        outcome,
        counts.examined,
        counts.proposed,
        counts.hidden,
        counts.refused,
        at + nextMs,
      )
      if (cursor)
        store.run(
          "UPDATE recording_retention_worker SET policy_revision=?,cursor_owner=?,cursor_after=? WHERE id='recordings'",
          cursor.revision,
          cursor.owner,
          cursor.after,
        )
    })
  } catch {
    // Best effort: the next pass reports again.
  }
}
function saveCursor(
  store: Store,
  owner: string,
  cursor: { revision: number; owner: number; after: string },
) {
  store.transaction(() => {
    leaseCheck(store, owner)
    store.run(
      "UPDATE recording_retention_worker SET policy_revision=?,cursor_owner=?,cursor_after=? WHERE id='recordings'",
      cursor.revision,
      cursor.owner,
      cursor.after,
    )
  })
}

export type RecordingRetentionPassResult = {
  outcome: RecordingRetentionPassOutcome | 'busy'
  examined: number
  proposed: number
  hidden: number
  refused: number
}
const HOUR = 3600000
const passes = new WeakMap<Store, Promise<RecordingRetentionPassResult>>()
/**
 * One bounded pass. Serial per process; a durable lease makes passes serial
 * across processes. Never holds a write transaction across an await.
 */
export function runRecordingRetentionPass(
  store: Store,
  options: { passMs?: number; backlogMs?: number } = {},
): Promise<RecordingRetentionPassResult> {
  const running = passes.get(store)
  if (running) return running
  const pass = runPass(store, {
    passMs: options.passMs ?? 24 * HOUR,
    backlogMs: options.backlogMs ?? 5 * 60000,
  }).finally(() => {
    passes.delete(store)
    pauseRecordingRetentionIfNeeded(store)
  })
  passes.set(store, pass)
  return pass
}
async function runPass(
  store: Store,
  timing: { passMs: number; backlogMs: number },
): Promise<RecordingRetentionPassResult> {
  const counts = { examined: 0, proposed: 0, hidden: 0, refused: 0 }
  if (store.closed || !recordingRetentionSchemaExists(store)) return { outcome: 'off', ...counts }
  pauseRecordingRetentionIfNeeded(store)
  const policy = policyRow(store)
  if (policy.state !== 'active')
    return { outcome: policy.state === 'paused' ? 'paused' : 'off', ...counts }
  if (prerequisites(store).length) {
    recordPass(store, null, 'waiting', counts, null, HOUR)
    return { outcome: 'waiting', ...counts }
  }
  const owner = id()
  if (!acquireLease(store, owner)) return { outcome: 'busy', ...counts }
  let outcome: RecordingRetentionPassOutcome = 'more'
  const owners = parseOwners(policy.owners)
  let cursor = { revision: policy.revision, owner: 0, after: '' }
  try {
    // Recovered attempts are reported with this pass (settled from the hide's own receipt).
    counts.hidden += await recoverAttempts(store, owner)
    const w = workerRow(store)
    if (w.policy_revision === policy.revision)
      cursor = { revision: policy.revision, owner: w.cursor_owner, after: w.cursor_after }
    const pass = { id: id(), proposal: null as string | null }
    while (true) {
      if (store.closed) throw new Superseded()
      if (
        counts.examined >= LIMITS.passRows ||
        counts.hidden >= LIMITS.passHides ||
        counts.proposed >= LIMITS.proposalItems
      ) {
        outcome = 'more'
        break
      }
      renewLease(store, owner, policy.revision)
      if (cursor.owner >= owners.length) {
        outcome = 'complete'
        cursor = { revision: policy.revision, owner: 0, after: '' }
        break
      }
      const rows = store.all(
        'SELECT * FROM dvr_recordings WHERE profile_id=? AND id>? ORDER BY id LIMIT ?',
        owners[cursor.owner],
        cursor.after,
        Math.min(LIMITS.chunkRows, LIMITS.passRows - counts.examined),
      )
      if (!rows.length) {
        cursor = { revision: policy.revision, owner: cursor.owner + 1, after: '' }
        saveCursor(store, owner, cursor)
        continue
      }
      const at = now(store)
      const eligible: Snapshot[] = []
      for (const r of rows) {
        counts.examined++
        const found = inspect(store, policy, r, at, { claims: true, decisions: true })
        if (!found.reasons.length) eligible.push(found.snapshot)
      }
      let stoppedAt: string | null = null
      for (let i = 0; i < eligible.length && !stoppedAt; i += LIMITS.batch) {
        let group = eligible.slice(i, i + LIMITS.batch)
        const room =
          policy.mode === 'propose'
            ? LIMITS.proposalItems - counts.proposed
            : LIMITS.passHides - counts.hidden
        if (room <= 0) {
          stoppedAt = group[0].id
          outcome = 'more'
          break
        }
        if (group.length > room) {
          // The rest of this chunk stays undispatched for the next pass.
          stoppedAt = group[room].id
          outcome = 'more'
          group = group.slice(0, room)
        }
        if (policy.mode === 'propose') {
          const result = propose(store, owner, policy, group, pass)
          counts.proposed += result.added
          counts.refused += result.refused
          if (result.stoppedAt) {
            stoppedAt = result.stoppedAt
            outcome = 'capped'
          }
        } else {
          const result = await attempt(store, owner, policy, group)
          counts.hidden += result.hidden
          counts.refused += result.refused
        }
        await yieldTurn()
      }
      if (stoppedAt) {
        // Undispatched recordings keep their place: resume just before the first one.
        const index = rows.findIndex((r) => r.id === stoppedAt)
        if (index > 0) cursor = { ...cursor, after: rows[index - 1].id }
        saveCursor(store, owner, cursor)
        break
      }
      cursor = { ...cursor, after: rows[rows.length - 1].id }
      saveCursor(store, owner, cursor)
      await hooks.get(store)?.afterChunk?.({ examined: counts.examined })
      await yieldTurn()
    }
    recordPass(
      store,
      owner,
      outcome,
      counts,
      cursor,
      outcome === 'more' ? timing.backlogMs : outcome === 'capped' ? HOUR : timing.passMs,
    )
    return { outcome, ...counts }
  } catch (error) {
    pauseRecordingRetentionIfNeeded(store)
    outcome =
      policyRow(store).state === 'paused'
        ? 'paused'
        : error instanceof Superseded
          ? 'superseded'
          : 'failed'
    if (!(error instanceof LeaseLost)) recordPass(store, owner, outcome, counts, null, HOUR)
    if (outcome === 'failed' && !(error instanceof LeaseLost))
      console.error(
        'Lantern recording retention pass failed:',
        error instanceof Error ? error.name : 'Unknown error',
      )
    return { outcome: error instanceof LeaseLost ? 'superseded' : outcome, ...counts }
  } finally {
    releaseLease(store, owner)
  }
}

type WorkerOptions = { startDelayMs?: number; checkMs?: number }
class RecordingRetentionWorker {
  private timer?: ReturnType<typeof setTimeout>
  private stopped = false
  private store: Store
  private checkMs: number
  constructor(store: Store, options: WorkerOptions) {
    this.store = store
    this.checkMs = options.checkMs ?? HOUR
    store.disposers.add(() => this.stop())
    this.schedule(options.startDelayMs ?? 60000)
  }
  schedule(delay: number) {
    if (this.stopped) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.tick(), Math.max(0, delay))
    this.timer.unref?.()
  }
  private async tick() {
    this.timer = undefined
    if (this.stopped || this.store.closed) return
    let delay = this.checkMs
    try {
      // Reads only: an install that never confirmed a policy has no schema and no work.
      if (recordingRetentionSchemaExists(this.store)) {
        const policy = policyRow(this.store)
        const due = Number(workerRow(this.store).next_pass_at)
        if (policy.state === 'active' && due <= now(this.store))
          await runRecordingRetentionPass(this.store)
        if (!this.store.closed && recordingRetentionSchemaExists(this.store)) {
          const next = Number(workerRow(this.store).next_pass_at)
          delay = Math.min(this.checkMs, Math.max(1000, next - now(this.store)))
        }
      }
    } catch (error) {
      console.error(
        'Lantern recording retention check failed:',
        error instanceof Error ? error.name : 'Unknown error',
      )
    }
    this.schedule(delay)
  }
  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    liveWorkers.delete(this)
  }
}
const workers = new WeakMap<Store, RecordingRetentionWorker>(),
  liveWorkers = new Set<RecordingRetentionWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const worker of liveWorkers) worker.stop()
    liveWorkers.clear()
  })
/** Call from startBackgroundJobs. Creates no schema and does nothing until a policy is confirmed. */
export function startRecordingRetention(store: Store, options: WorkerOptions = {}) {
  let worker = workers.get(store)
  if (!worker) {
    worker = new RecordingRetentionWorker(store, options)
    workers.set(store, worker)
    liveWorkers.add(worker)
  }
  return worker
}
export function wakeRecordingRetention(store: Store, delay = 0) {
  workers.get(store)?.schedule(delay)
}
