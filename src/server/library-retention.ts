/**
 * Reviewed library retention (docs/library-retention.md).
 *
 * Off by default: no schema exists and nothing runs until an unrestricted
 * native server administrator reviews and confirms a concrete policy. The only
 * basis is POSITIVE completion: for each physical library file group, every
 * enabled native profile that can currently see each logical item the group
 * represents has a valid, attributable completion older than the configured
 * period. Missing, reset, partial, imported, future or unattributable history
 * is never completion, and a group nobody can see is never eligible.
 *
 * Retention only PROPOSES. Each batch (1–8 exact proposed groups) is reviewed
 * by an administrator and moved through the existing reviewed library
 * quarantine (previewLibraryQuarantine + confirmLibraryAction) with a
 * server-owned `fresh` wrapper that re-validates this policy revision, the
 * proposal/attempt and the exact completion/source evidence every time the
 * quarantine path asks for fresh authority: before its claim, inside the claim
 * transaction after its lock wait and before every move. The quarantine's own
 * keeper/claim/availability guards stay authoritative. There is no second
 * filesystem path here: this module only reads metadata (lstat) and never
 * moves, unlinks, purges, hashes or probes media, and it never enables library
 * recovery, purge or any automation. No write transaction spans an await.
 */
import { lstat } from 'node:fs/promises'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  LIBRARY_RETENTION_BASIS as BASIS,
  LIBRARY_RETENTION_DAY_MS as DAY,
  LIBRARY_RETENTION_DISABLE_EXPLANATION,
  LIBRARY_RETENTION_EXPLANATION,
  LIBRARY_RETENTION_LIMITS as LIMITS,
  LIBRARY_RETENTION_MOVE_EXPLANATION,
  LIBRARY_RETENTION_REVIEW_MS,
  libraryRetentionReasonText,
  type LibraryRetentionDismissal,
  type LibraryRetentionItem,
  type LibraryRetentionLibraryPage,
  type LibraryRetentionPassOutcome,
  type LibraryRetentionPolicy,
  type LibraryRetentionPolicyReason,
  type LibraryRetentionPolicyReceipt,
  type LibraryRetentionPolicyReview,
  type LibraryRetentionPolicyReviewState,
  type LibraryRetentionPrerequisite,
  type LibraryRetentionProposal,
  type LibraryRetentionProposalDetail,
  type LibraryRetentionProposalPage,
  type LibraryRetentionReason,
  type LibraryRetentionReceipt,
  type LibraryRetentionReview,
  type LibraryRetentionReviewState,
  type LibraryRetentionReviewStateName,
  type LibraryRetentionScope,
  type LibraryRetentionStatus,
} from '../lib/library-retention.ts'
import { QUARANTINE_TERMINAL, type QuarantineReview } from '../lib/media-quarantine.ts'
import { fileVersionKey } from '../lib/combined-episodes.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import { parseLibraryDescriptors, resolveLibraries } from './library-sources.ts'
import { filePermanentlyKept, fileProtection } from './media-keep.ts'
import { mediaClaimConflict, type MediaClaimResource } from './media-claims.ts'
import { lifecycleCutoverState, lifecyclePolicy } from './media-lifecycle-policy.ts'
import { ensureQuarantineSchema, quarantineSchemaExists } from './media-quarantine-state.ts'
import {
  confirmLibraryAction,
  databaseReconcileReasons,
  previewLibraryQuarantine,
  receipt as quarantineReceipt,
  running as quarantineRunning,
} from './media-quarantine.ts'
import { upgradeResume } from './acquisition-upgrade-defaults.ts'

export type Fresh = () => Profile
/** One uniform refusal: demo, viewers, limited or non-server administrators learn nothing more. */
export const LIBRARY_RETENTION_REFUSED =
  'Library retention requires an unrestricted native server administrator.'
const HEX32 = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const FILE_ID = /^[a-zA-Z0-9._:-]{1,200}$/
const LIBRARY_ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const LOST = 'Library retention lost its worker lease. Nothing further is applied.'
const NOTE = 'Library retention proposal'

// ---------------------------------------------------------------- test hooks

type Hooks = {
  /** Clock for completion cutoffs, activity windows, leases and review expiry. */
  now?: () => number
  leaseMs?: number
  /** After each chunk of examined rows (a yield follows). */
  afterChunk?: (info: { examined: number }) => void | Promise<void>
  /** After physical facts were read and before the proposal transaction. */
  beforePublish?: () => void | Promise<void>
  /** Manual attempt boundaries (crash/race tests). */
  point?: (name: 'attempt-recorded' | 'effect-returned') => void | Promise<void>
  /** Every server-owned fresh call made by the reviewed quarantine path. */
  fresh?: (phase: { inTransaction: boolean }) => void
}
const hooks = new WeakMap<Store, Hooks>()
/** Test-only clock and boundaries; never reachable from a request. */
export const setLibraryRetentionTestHooks = (store: Store, value: Hooks) => hooks.set(store, value)
const now = (store: Store) => hooks.get(store)?.now?.() ?? Date.now()
const leaseMs = (store: Store) => hooks.get(store)?.leaseMs ?? 60000

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
export const libraryRetentionSchemaExists = (store: Store) => has(store, 'library_retention_policy')
const ready = new WeakSet<Store>()

/** Initialize outside other transactions; only the first policy review creates it. */
export function ensureLibraryRetentionSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Library retention must be initialized before this transaction.')
  // Retention reviews reference reviewed quarantine previews; that schema first.
  ensureQuarantineSchema(store)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS library_retention_policy (
      id TEXT PRIMARY KEY CHECK(id='library'),
      state TEXT NOT NULL CHECK(state IN ('off','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      days INTEGER, libraries TEXT NOT NULL DEFAULT '[]', library_fingerprint TEXT,
      participants TEXT, participant_count INTEGER, household_count INTEGER,
      profile_id TEXT, account_id TEXT, lifecycle_revision INTEGER, reason TEXT, updated_at INTEGER
    );
    INSERT OR IGNORE INTO library_retention_policy(id,state,revision) VALUES ('library','off',0);
    CREATE TABLE IF NOT EXISTS library_retention_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, days INTEGER, libraries TEXT, participants TEXT,
      reason TEXT, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS library_retention_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('configure','disable')), base_revision INTEGER NOT NULL,
      days INTEGER, libraries TEXT NOT NULL DEFAULT '[]', library_fingerprint TEXT,
      participants TEXT, participant_count INTEGER, household_count INTEGER, lifecycle_revision INTEGER,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );
    CREATE INDEX IF NOT EXISTS library_retention_policy_previews_actor
      ON library_retention_policy_previews(profile_id,confirmed_at,expires_at);
    CREATE TABLE IF NOT EXISTS library_retention_worker (
      id TEXT PRIMARY KEY CHECK(id='library'),
      lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
      policy_revision INTEGER, cursor_library INTEGER NOT NULL DEFAULT 0,
      cursor_after TEXT NOT NULL DEFAULT '', next_pass_at INTEGER NOT NULL DEFAULT 0,
      last_pass_at INTEGER, last_outcome TEXT, last_examined INTEGER NOT NULL DEFAULT 0,
      last_proposed INTEGER NOT NULL DEFAULT 0, last_refused INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO library_retention_worker(id) VALUES ('library');
    CREATE TABLE IF NOT EXISTS library_retention_proposals (
      id TEXT PRIMARY KEY, policy_revision INTEGER NOT NULL, library_id TEXT NOT NULL,
      pass_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','closed','dismissed','restored')),
      items INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS library_retention_proposals_order
      ON library_retention_proposals(created_at DESC,id DESC);
    CREATE TABLE IF NOT EXISTS library_retention_proposal_items (
      proposal_id TEXT NOT NULL REFERENCES library_retention_proposals(id),
      ordinal INTEGER NOT NULL, group_id TEXT NOT NULL, file_ids TEXT NOT NULL,
      evidence TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','dismissed','quarantined','restored')),
      review_id TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(proposal_id,group_id), UNIQUE(proposal_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS library_retention_items_state
      ON library_retention_proposal_items(state,proposal_id);
    CREATE TABLE IF NOT EXISTS library_retention_decisions (
      policy_revision INTEGER NOT NULL, file_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('proposed','attempted','quarantined','dismissed')),
      ref TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(policy_revision,file_id)
    );
    CREATE TABLE IF NOT EXISTS library_retention_reviews (
      id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, policy_revision INTEGER NOT NULL,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, library_id TEXT NOT NULL,
      snapshot TEXT NOT NULL, quarantine_preview_id TEXT NOT NULL UNIQUE,
      quarantine_digest TEXT NOT NULL, quarantine TEXT NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('ready','attempting','applied','refused','abandoned')),
      attempted_at INTEGER, confirmed_at INTEGER, operation_id TEXT, refusal TEXT
    );
    CREATE INDEX IF NOT EXISTS library_retention_reviews_state ON library_retention_reviews(state);
    CREATE INDEX IF NOT EXISTS library_retention_reviews_actor
      ON library_retention_reviews(profile_id,confirmed_at,expires_at);
    CREATE TABLE IF NOT EXISTS library_retention_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, policy_revision INTEGER,
      review_id TEXT, proposal_id TEXT, group_id TEXT, operation_id TEXT, profile_id TEXT
    );
    -- Bounded keyset paging per selected library. An index only: no file row changes.
    CREATE INDEX IF NOT EXISTS library_retention_scan ON files(library_id,id);
    CREATE TRIGGER IF NOT EXISTS library_retention_items_evidence BEFORE UPDATE OF
      proposal_id,ordinal,group_id,file_ids,evidence ON library_retention_proposal_items
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS library_retention_items_no_delete BEFORE DELETE ON library_retention_proposal_items
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS library_retention_proposals_evidence BEFORE UPDATE OF
      id,policy_revision,library_id,pass_id,created_at ON library_retention_proposals
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS library_retention_proposals_no_delete BEFORE DELETE ON library_retention_proposals
      BEGIN SELECT RAISE(ABORT,'Library retention proposals are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS library_retention_reviews_evidence BEFORE UPDATE OF
      id,proposal_id,policy_revision,profile_id,account_id,library_id,snapshot,quarantine_preview_id,
      quarantine_digest,quarantine,digest,created_at,expires_at ON library_retention_reviews
      BEGIN SELECT RAISE(ABORT,'Library retention reviews are immutable.'); END;
  `)
    for (const table of ['library_retention_policy_events', 'library_retention_audit'])
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Library retention evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Library retention evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline by operations.ts (import-free CLI) and kept
 * identical by tests. Retention turns off with a new revision and an immutable
 * event; unconfirmed policy reviews are dropped, unconfirmed batch reviews are
 * abandoned (kept as evidence, never usable), pending proposals are closed and
 * the worker lease/cursor is cleared. A review whose
 * quarantine preview was already confirmed records that exact operation (its
 * truthful receipt). Confirmed receipts, decisions, audit and actual file
 * availability are kept; nothing acts, nothing is replayed.
 */
export const LIBRARY_RETENTION_RESTORE_SQL = [
  'DELETE FROM library_retention_policy_previews WHERE confirmed_at IS NULL',
  "UPDATE library_retention_reviews SET state='applied',operation_id=(SELECT q.operation_id FROM media_quarantine_previews q WHERE q.id=library_retention_reviews.quarantine_preview_id AND q.confirmed_at IS NOT NULL),confirmed_at=(SELECT q.confirmed_at FROM media_quarantine_previews q WHERE q.id=library_retention_reviews.quarantine_preview_id AND q.confirmed_at IS NOT NULL) WHERE confirmed_at IS NULL AND EXISTS (SELECT 1 FROM media_quarantine_previews q WHERE q.id=library_retention_reviews.quarantine_preview_id AND q.confirmed_at IS NOT NULL)",
  "UPDATE library_retention_reviews SET state='abandoned',refusal='restored' WHERE confirmed_at IS NULL",
  "UPDATE library_retention_proposal_items SET state='restored' WHERE state='pending'",
  "UPDATE library_retention_proposals SET state='restored' WHERE state='pending'",
  "UPDATE library_retention_worker SET lease_owner=NULL,lease_until=0,policy_revision=NULL,cursor_library=0,cursor_after='',next_pass_at=0",
  "INSERT INTO library_retention_policy_events(id,revision,action,state,profile_id,account_id,days,libraries,participants,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored','off',NULL,NULL,days,libraries,participants,'restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM library_retention_policy",
  "UPDATE library_retention_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000",
]
/** Reference application of the restore contract (tests compare it with operations.ts). */
export function disableRestoredLibraryRetention(db: DatabaseSync) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='library_retention_policy'").get())
    return
  for (const statement of LIBRARY_RETENTION_RESTORE_SQL) db.exec(statement)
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
export function libraryRetentionAdministrator(store: Store, fresh: Fresh): Profile {
  const actor = fresh()
  if (actor.ageLimit !== null) fail(403, LIBRARY_RETENTION_REFUSED)
  return eligibleAdmin(store, actor.id, actor.accountId) ?? fail(403, LIBRARY_RETENTION_REFUSED)
}

// ------------------------------------------------------ participant scope

type Participant = { id: string; account: string; ageLimit: number | null }
type Scope = { list: Participant[]; overflow: boolean; households: number }
/** Every enabled native profile on an enabled non-demo account; bounded, never truncated silently. */
function participantScope(store: Store): Scope {
  const rows = store.all(
    `SELECT p.id,p.account_id,p.age_limit,a.age_limit account_age_limit FROM profiles p
     JOIN accounts a ON a.id=p.account_id
     WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' ORDER BY p.id LIMIT ?`,
    LIMITS.participants + 1,
  )
  const list = rows.slice(0, LIMITS.participants).map((r) => ({
    id: String(r.id),
    account: String(r.account_id),
    ageLimit:
      r.account_age_limit == null
        ? r.age_limit == null
          ? null
          : Number(r.age_limit)
        : r.age_limit == null
          ? Number(r.account_age_limit)
          : Math.min(Number(r.age_limit), Number(r.account_age_limit)),
  }))
  return {
    list,
    overflow: rows.length > LIMITS.participants,
    households: new Set(list.map((p) => p.account)).size,
  }
}
const scopeFingerprint = (scope: Scope) =>
  digest(
    JSON.stringify(
      scope.overflow ? ['overflow'] : scope.list.map((p) => [p.id, p.account, p.ageLimit]),
    ),
  )
const scopeDto = (scope: Scope): LibraryRetentionScope => ({
  profiles: scope.list.length,
  households: scope.households,
  overflow: scope.overflow,
})
const canSee = (p: Participant, title: Row) =>
  p.ageLimit === null || (title.age_rating != null && Number(title.age_rating) <= p.ageLimit)

// ------------------------------------------------------------ libraries

type Descriptor = { id?: unknown; name?: unknown; path?: unknown; quarantine?: unknown }
function descriptor(store: Store, libraryId: string): Descriptor | null {
  const raw = store.options.libraries as unknown
  // Production startup passes LANTERN_LIBRARIES as JSON; embedded callers may
  // pass descriptors directly. Keep existing array fingerprints unchanged.
  const list = typeof raw === 'string' ? parseLibraryDescriptors(raw).descriptors : raw
  if (!Array.isArray(list)) return null
  const found = list.filter((d) => d && typeof d === 'object' && (d as Descriptor).id === libraryId)
  return found.length === 1 ? (found[0] as Descriptor) : null
}
/** Configuration identity of the selected libraries; read-only and filesystem-free. */
function libraryFingerprint(store: Store, libraries: string[]) {
  return digest(
    JSON.stringify(
      libraries.map((libraryId) => {
        const d = descriptor(store, libraryId)
        return d
          ? [libraryId, String(d.path ?? ''), d.quarantine == null ? null : String(d.quarantine)]
          : [libraryId, null]
      }),
    ),
  )
}
const libraryName = (store: Store, libraryId: string) => {
  const d = descriptor(store, libraryId)
  return d && typeof d.name === 'string' ? d.name : 'Unavailable library'
}
const libraryDtos = (store: Store, libraries: string[]) =>
  libraries.map((libraryId) => ({ id: libraryId, name: libraryName(store, libraryId) }))
const parseList = (value: unknown): string[] => {
  try {
    const list = JSON.parse(String(value))
    if (Array.isArray(list) && list.every((o) => typeof o === 'string')) return list
  } catch {}
  return fail(503, 'Library retention settings are unreadable. Nothing was changed.')
}

export function libraryRetentionLibraries(
  store: Store,
  fresh: Fresh,
  cursor: string | null,
): LibraryRetentionLibraryPage {
  libraryRetentionAdministrator(store, fresh)
  if (cursor !== null && !LIBRARY_ID.test(cursor)) fail(400, 'Check the library page.')
  const resolved = resolveLibraries(store)
  const all = [...resolved.libraries]
    .filter((l) => !l.legacy && (cursor === null || l.id > cursor))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
  const page = all.slice(0, LIMITS.libraryPage)
  return {
    libraries: page.map((l) => ({
      id: l.id,
      name: l.name,
      kind: l.kind,
      recovery: !!(l as { quarantine?: string }).quarantine,
      online: l.online && !l.problem && !resolved.error,
    })),
    nextCursor: all.length > LIMITS.libraryPage ? page[page.length - 1].id : null,
  }
}

// ---------------------------------------------------- policy and prerequisites

type Policy = Row & {
  state: 'off' | 'active' | 'paused'
  revision: number
  days: number | null
}
const policyRow = (store: Store) =>
  (store.one("SELECT * FROM library_retention_policy WHERE id='library'") as Policy | null) ??
  fail(503, 'Library retention settings are unavailable.')
const workerRow = (store: Store) =>
  store.one("SELECT * FROM library_retention_worker WHERE id='library'") ??
  fail(503, 'Library retention worker state is unavailable.')
const lifecycleRow = (store: Store): Row | null =>
  quarantineSchemaExists(store)
    ? (store.one(
        "SELECT state,revision,profile_id,account_id FROM media_lifecycle_policy WHERE id='library'",
      ) ?? null)
    : null
/**
 * Synchronous, write-free prerequisites. `filesystem` resolves library roots
 * (metadata only); never pass it inside a write transaction.
 */
function prerequisiteReasons(
  store: Store,
  libraries: string[] | null,
  filesystem: boolean,
): LibraryRetentionPrerequisite[] {
  const reasons = new Set<LibraryRetentionPrerequisite>()
  const lifecycle = lifecycleRow(store)
  if (
    !lifecycle ||
    lifecycle.state !== 'active' ||
    !eligibleAdmin(store, lifecycle.profile_id, lifecycle.account_id)
  )
    reasons.add('lifecycle-off')
  else if (lifecycleCutoverState(store) !== 'complete') reasons.add('cutover-incomplete')
  const scope = participantScope(store)
  if (scope.overflow) reasons.add('participants-overflow')
  else if (!scope.list.length) reasons.add('no-participants')
  const resolved = filesystem ? resolveLibraries(store) : null
  for (const libraryId of libraries ?? []) {
    const d = descriptor(store, libraryId)
    if (!d || typeof d.quarantine !== 'string' || !d.quarantine)
      reasons.add('recovery-unconfigured')
    if (resolved) {
      const found = resolved.libraries.find((l) => l.id === libraryId)
      if (resolved.error || !found || !found.online || found.problem)
        reasons.add('library-unavailable')
    }
    if (quarantineSchemaExists(store) && databaseReconcileReasons(store, libraryId).length)
      reasons.add('reconcile-required')
  }
  return [...reasons]
}
/** Outside transactions: lets the lifecycle policy settle this process's cutover, then reads. */
function prerequisites(store: Store, libraries: string[] | null) {
  if (quarantineSchemaExists(store)) lifecyclePolicy(store)
  return prerequisiteReasons(store, libraries, true)
}
/** A changed dependency pauses an active policy; it never resumes on its own. */
function dependencyChange(store: Store, row: Policy): LibraryRetentionPolicyReason | null {
  if (!eligibleAdmin(store, row.profile_id, row.account_id)) return 'administrator-changed'
  const scope = participantScope(store)
  if (scope.overflow || !scope.list.length || scopeFingerprint(scope) !== row.participants)
    return 'participants-changed'
  const libraries = parseList(row.libraries)
  if (!libraries.length || libraryFingerprint(store, libraries) !== row.library_fingerprint)
    return 'libraries-changed'
  const lifecycle = lifecycleRow(store)
  if (
    !lifecycle ||
    !['active', 'draining'].includes(lifecycle.state) ||
    lifecycle.revision !== row.lifecycle_revision
  )
    return 'lifecycle-changed'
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
    'INSERT INTO library_retention_policy_events VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    state,
    actor.id,
    actor.accountId,
    row.days ?? null,
    row.libraries ?? '[]',
    row.participants ?? null,
    reason,
    now(store),
  )
}
type ObservedPause = { revision: number; reason: LibraryRetentionPolicyReason }
/** A failed transaction cannot erase a dependency change it already observed. */
const observedPauses = new WeakMap<Store, ObservedPause>()
function observedReason(store: Store, row: Policy) {
  const observed = observedPauses.get(store)
  return observed?.revision === row.revision ? observed.reason : dependencyChange(store, row)
}
export function pauseLibraryRetentionIfNeeded(store: Store) {
  if (store.closed || !libraryRetentionSchemaExists(store)) return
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
    // An old observation never pauses a newer explicit policy.
    if (current.state !== 'active' || current.revision !== observed.revision) return
    store.run(
      "UPDATE library_retention_policy SET state='paused',revision=?,reason=?,updated_at=? WHERE id='library'",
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
    pauseLibraryRetentionIfNeeded(store)
    throw error
  }
}
function policyDto(store: Store, row: Policy | null): LibraryRetentionPolicy {
  const configured = !!row && row.days != null
  return {
    state: row?.state ?? 'off',
    revision: row?.revision ?? 0,
    basis: configured ? BASIS : null,
    days: row?.days ?? null,
    mode: configured ? 'propose' : null,
    libraries: row ? libraryDtos(store, parseList(row.libraries)) : [],
    scope:
      row?.participant_count != null
        ? {
            profiles: Number(row.participant_count),
            households: Number(row.household_count),
            overflow: false,
          }
        : null,
    changedAt: row?.updated_at ?? null,
    reason: (row?.reason ?? null) as LibraryRetentionPolicyReason | null,
  }
}
function pendingCounts(store: Store, revision: number) {
  const row = store.one(
    `SELECT COUNT(DISTINCT p.id) proposals,COUNT(i.group_id) items FROM library_retention_proposals p
     JOIN library_retention_proposal_items i ON i.proposal_id=p.id
     WHERE p.policy_revision=? AND p.state='pending' AND i.state='pending'`,
    revision,
  )!
  return { proposals: Number(row.proposals), items: Number(row.items) }
}

export function libraryRetentionStatus(store: Store, fresh: Fresh): LibraryRetentionStatus {
  libraryRetentionAdministrator(store, fresh)
  // Reading never creates the schema, schedules work or enables anything.
  const exists = libraryRetentionSchemaExists(store)
  if (exists) {
    pauseLibraryRetentionIfNeeded(store)
    settleFinishedReviews(store)
  }
  const row = exists ? policyRow(store) : null
  const libraries = row && row.state !== 'off' ? parseList(row.libraries) : null
  const reasons = prerequisites(store, libraries)
  const worker = exists ? workerRow(store) : null
  const pending = row ? pendingCounts(store, row.revision) : { proposals: 0, items: 0 }
  const scope = participantScope(store)
  libraryRetentionAdministrator(store, fresh)
  return {
    policy: policyDto(store, row),
    prerequisites: reasons,
    scope: scopeDto(scope),
    lastPass:
      worker?.last_pass_at != null
        ? {
            at: worker.last_pass_at,
            outcome: worker.last_outcome as LibraryRetentionPassOutcome,
            examined: worker.last_examined,
            proposed: worker.last_proposed,
            refused: worker.last_refused,
          }
        : null,
    nextPassAt: row?.state === 'active' && worker ? worker.next_pass_at || null : null,
    pending: { ...pending, capped: pending.items >= LIMITS.pendingItems },
    explanation: LIBRARY_RETENTION_EXPLANATION,
  }
}

// --------------------------------------------------------- policy reviews

const revisionField = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const policyPreviewSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('configure'),
      expectedRevision: revisionField,
      libraries: z.array(z.string().regex(LIBRARY_ID)).min(1).max(LIMITS.libraries),
      basis: z.literal(BASIS),
      days: z.number().int().min(LIMITS.days.min).max(LIMITS.days.max),
      mode: z.literal('propose'),
    })
    .strict(),
  z.object({ action: z.literal('disable'), expectedRevision: revisionField }).strict(),
])
const confirmSchema = z
  .object({ digest: z.string().regex(HEX64), acknowledge: z.literal(true) })
  .strict()
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the library retention fields.')
}
const PREREQUISITE_REFUSAL: Record<LibraryRetentionPrerequisite, string> = {
  'lifecycle-off': 'reviewed library recovery actions are not on',
  'cutover-incomplete': 'this server is still stopping older players',
  'recovery-unconfigured': 'a selected library has no private recovery storage',
  'library-unavailable': 'a selected library is offline or misconfigured',
  'reconcile-required': 'a selected library needs reconciliation',
  'no-participants': 'there is no enabled native profile',
  'participants-overflow': 'there are more enabled profiles than retention can evaluate',
}
const prerequisiteRefusal = (reasons: LibraryRetentionPrerequisite[]) =>
  fail(
    409,
    `Library retention cannot be turned on now: ${reasons.map((r) => PREREQUISITE_REFUSAL[r]).join('; ')}. Nothing was changed.`,
  )

function policyReviewLines(store: Store, row: Row): string[] {
  if (row.action === 'disable') return [LIBRARY_RETENTION_DISABLE_EXPLANATION]
  const names = libraryDtos(store, parseList(row.libraries))
    .map((l) => l.name)
    .join(', ')
  return [
    `Basis: every enabled profile that can see a file’s title or episode completed it, and every one of those completions is more than ${row.days} days old. Missing, reset, partial, imported or unattributable history makes a file NOT eligible, and a file no enabled profile can see is never eligible.`,
    `Profiles: currently ${row.participant_count} enabled profiles in ${row.household_count} households, across every household on this server. Adding, removing, disabling or changing the content limit of a profile pauses this policy.`,
    `Libraries: ${names}. Other libraries are never considered.`,
    'Mode: proposals only. Nothing moves until you review a batch of up to 8 proposed files and confirm the full move review (files, links, captions, size).',
    'Never eligible: kept media (directly or through a title, episode, range or link), download-client payloads and their links, unknown links, single parts of joined episodes, media with pending downloads, upgrades, bindings, ranges or parts reviews, anything in use, anything someone watched in the last 24 hours, anything on a watchlist or in favourites, sample media and anything Lantern cannot verify.',
    'Moving keeps files in private recovery storage with exact recovery as a separate review. Catalogue rows, history, progress, version labels and provenance are kept. Retention never deletes or permanently removes media and never turns on library recovery, permanent removal or any automation.',
    `Reviewed library recovery actions (settings revision ${row.lifecycle_revision}) must stay on; turning them off or changing them pauses retention.`,
  ]
}
function policyReviewDto(store: Store, row: Row): LibraryRetentionPolicyReview {
  return {
    id: row.id,
    action: row.action,
    revision: row.base_revision,
    digest: row.digest,
    expiresAt: row.expires_at,
    basis: row.action === 'configure' ? BASIS : null,
    days: row.days ?? null,
    mode: row.action === 'configure' ? 'propose' : null,
    libraries: libraryDtos(store, parseList(row.libraries)),
    scope:
      row.action === 'configure'
        ? {
            profiles: Number(row.participant_count),
            households: Number(row.household_count),
            overflow: false,
          }
        : null,
    lines: policyReviewLines(store, row),
  }
}
function pendingReviewLimit(store: Store, profile: string, at: number) {
  store.run(
    'DELETE FROM library_retention_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    at - DAY,
  )
  const n =
    Number(
      store.one(
        'SELECT COUNT(*) n FROM library_retention_policy_previews WHERE profile_id=? AND confirmed_at IS NULL AND expires_at>?',
        profile,
        at,
      )!.n,
    ) +
    Number(
      store.one(
        "SELECT COUNT(*) n FROM library_retention_reviews WHERE profile_id=? AND state='ready' AND expires_at>?",
        profile,
        at,
      )!.n,
    )
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing retention review before creating another.')
}

export function previewLibraryRetentionPolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): LibraryRetentionPolicyReview {
  libraryRetentionAdministrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  let libraries: string[] = []
  if (value.action === 'configure') {
    if (new Set(value.libraries).size !== value.libraries.length)
      fail(400, 'Choose each library only once.')
    libraries = [...value.libraries].sort()
    if (libraries.some((l) => !descriptor(store, l)))
      fail(409, 'A chosen library is unavailable. Choose libraries again.')
  }
  ensureLibraryRetentionSchema(store)
  pauseLibraryRetentionIfNeeded(store)
  if (value.action === 'configure') {
    const reasons = prerequisites(store, libraries)
    if (reasons.length) prerequisiteRefusal(reasons)
  }
  return store.transaction(() => {
    const actor = libraryRetentionAdministrator(store, fresh),
      row = policyRow(store),
      at = now(store)
    if (row.revision !== value.expectedRevision)
      fail(409, 'Library retention changed. Review the current state again.')
    if (value.action === 'disable' && row.state === 'off')
      fail(409, 'Library retention is already off.')
    const scope = participantScope(store)
    let lifecycle: Row | null = null
    if (value.action === 'configure') {
      const reasons = prerequisiteReasons(store, libraries, false)
      if (reasons.length) prerequisiteRefusal(reasons)
      lifecycle = lifecycleRow(store)
    }
    pendingReviewLimit(store, actor.id, at)
    const key = id()
    const configure = value.action === 'configure'
    const fields = {
      days: configure ? value.days : null,
      libraries: JSON.stringify(libraries),
      libraryFingerprint: configure ? libraryFingerprint(store, libraries) : null,
      participants: configure ? scopeFingerprint(scope) : null,
      participantCount: configure ? scope.list.length : null,
      householdCount: configure ? scope.households : null,
      lifecycleRevision: lifecycle ? Number(lifecycle.revision) : null,
    }
    store.run(
      'INSERT INTO library_retention_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      fields.days,
      fields.libraries,
      fields.libraryFingerprint,
      fields.participants,
      fields.participantCount,
      fields.householdCount,
      fields.lifecycleRevision,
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
      at + LIBRARY_RETENTION_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(
      store,
      store.one('SELECT * FROM library_retention_policy_previews WHERE id=?', key)!,
    )
  })
}

export function libraryRetentionPolicyReview(
  store: Store,
  fresh: Fresh,
  previewId: string,
): LibraryRetentionPolicyReviewState {
  const actor = libraryRetentionAdministrator(store, fresh)
  if (!HEX32.test(previewId) || !libraryRetentionSchemaExists(store))
    fail(404, 'This settings review is unavailable.')
  const row =
    store.one(
      'SELECT * FROM library_retention_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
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

export function confirmLibraryRetentionPolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): LibraryRetentionPolicyReceipt {
  libraryRetentionAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!HEX32.test(previewId) || !libraryRetentionSchemaExists(store))
    fail(404, 'This settings review is unavailable.')
  ensureLibraryRetentionSchema(store)
  pauseLibraryRetentionIfNeeded(store)
  // Lets the lifecycle policy settle this process's strict admission before the check.
  if (quarantineSchemaExists(store)) lifecyclePolicy(store)
  const applied = store.transaction(() => {
    // Rights are read again after the body and after the write-lock wait.
    const actor = libraryRetentionAdministrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM library_retention_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This settings review is unavailable.')
    if (preview.digest !== value.digest)
      fail(409, 'This settings review changed. Review the current state again.')
    if (preview.confirmed_at !== null)
      return {
        action: preview.action as 'configure' | 'disable',
        revision: preview.applied_revision as number,
        replayed: true,
      }
    if (preview.expires_at <= now(store)) fail(409, 'This settings review expired. Review again.')
    const row = policyRow(store)
    // A stale review never overwrites a newer decision (stale disables included).
    if (
      row.revision !== preview.base_revision ||
      (preview.action === 'disable' && row.state === 'off')
    )
      fail(409, 'Library retention changed after this review. Review again.')
    const revision = row.revision + 1,
      at = now(store)
    if (preview.action === 'configure') {
      const libraries = parseList(preview.libraries)
      const reasons = prerequisiteReasons(store, libraries, false)
      if (reasons.length) prerequisiteRefusal(reasons)
      const lifecycle = lifecycleRow(store)
      if (
        scopeFingerprint(participantScope(store)) !== preview.participants ||
        libraryFingerprint(store, libraries) !== preview.library_fingerprint ||
        lifecycle?.revision !== preview.lifecycle_revision
      )
        fail(409, 'Profiles, libraries or reviewed library recovery actions changed. Review again.')
      store.run(
        `UPDATE library_retention_policy SET state='active',revision=?,days=?,libraries=?,library_fingerprint=?,
         participants=?,participant_count=?,household_count=?,profile_id=?,account_id=?,lifecycle_revision=?,
         reason='configured',updated_at=? WHERE id='library'`,
        revision,
        preview.days,
        preview.libraries,
        preview.library_fingerprint,
        preview.participants,
        preview.participant_count,
        preview.household_count,
        actor.id,
        actor.accountId,
        preview.lifecycle_revision,
        at,
      )
      policyEvent(store, revision, 'configured', 'active', actor, preview, 'configured')
      // A new revision starts its own cycle at the first library; due at once.
      store.run(
        "UPDATE library_retention_worker SET policy_revision=?,cursor_library=0,cursor_after='',next_pass_at=0 WHERE id='library'",
        revision,
      )
    } else {
      store.run(
        "UPDATE library_retention_policy SET state='off',revision=?,reason='disabled',updated_at=? WHERE id='library'",
        revision,
        at,
      )
      policyEvent(store, revision, 'disabled', 'off', actor, row, 'disabled')
    }
    store.run(
      'UPDATE library_retention_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
      at,
      revision,
      preview.id,
    )
    return { action: preview.action as 'configure' | 'disable', revision, replayed: false }
  })
  if (applied.action === 'configure' && !applied.replayed) wakeLibraryRetention(store, 1000)
  const row = policyRow(store)
  libraryRetentionAdministrator(store, fresh)
  return {
    reviewId: previewId,
    reviewDigest: value.digest,
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: row.revision !== applied.revision,
    policy: policyDto(store, row),
  }
}

// ------------------------------------------------------- group facts

type Identity = { device: string; inode: string }
type Group = {
  groupId: string
  files: Row[]
  identity: Identity | null
  problem: LibraryRetentionReason | null
}
const marks = (values: unknown[]) => values.map(() => '?').join(',')
function currentIdentity(store: Store, file: Row): Identity | null {
  if (!has(store, 'catalogued_file_identities')) return null
  const rows = store.all(
    'SELECT DISTINCT device,inode FROM catalogued_file_identities WHERE file_id=? AND path=?',
    file.id,
    file.path,
  )
  return rows.length === 1 ? { device: String(rows[0].device), inode: String(rows[0].inode) } : null
}
/** The closed physical group: every catalogue file whose current identity is the same inode. */
function groupOf(store: Store, file: Row): Group {
  const identity = currentIdentity(store, file)
  if (!identity)
    return { groupId: file.id, files: [file], identity, problem: 'identity-unverified' }
  const candidates = store.all(
    `SELECT DISTINCT f.* FROM catalogued_file_identities i JOIN files f ON f.id=i.file_id
     WHERE i.device=? AND i.inode=? ORDER BY f.id LIMIT ?`,
    identity.device,
    identity.inode,
    LIMITS.batchFiles * 4,
  )
  const files = candidates.filter((f) => {
    const own = f.id === file.id ? identity : currentIdentity(store, f)
    return own?.device === identity.device && own.inode === identity.inode
  })
  if (!files.some((f) => f.id === file.id)) files.push(file)
  files.sort((a, b) => (a.id < b.id ? -1 : 1))
  return {
    groupId: files[0].id,
    files,
    identity,
    problem:
      files.length > LIMITS.batchFiles || candidates.length >= LIMITS.batchFiles * 4
        ? 'group-too-large'
        : null,
  }
}
type Item = {
  titleId: string
  itemId: string
  episodeId: string | null
  fileId: string
  segmentId: string | null
}
/** Logical items a group represents: whole files, or every reviewed range of a combined source. */
function itemsOf(
  store: Store,
  files: Row[],
): { items: Item[]; problem: LibraryRetentionReason | null } {
  const items: Item[] = []
  const sets = has(store, 'combined_episode_sets') && has(store, 'episode_file_segments')
  for (const f of files) {
    const set = sets ? store.one('SELECT * FROM combined_episode_sets WHERE file_id=?', f.id) : null
    if (set) {
      if (set.path !== f.path) return { items, problem: 'range-unsupported' }
      const segments = store.all(
        'SELECT id,title_id,episode_id FROM episode_file_segments WHERE set_id=? ORDER BY ordinal',
        set.id,
      )
      if (!segments.length) return { items, problem: 'range-unsupported' }
      // A combined source requires every reviewed episode it carries.
      for (const s of segments)
        items.push({
          titleId: s.title_id,
          itemId: s.episode_id,
          episodeId: s.episode_id,
          fileId: f.id,
          segmentId: s.id,
        })
      continue
    }
    const title = store.one('SELECT kind FROM titles WHERE id=?', f.title_id)
    if (!title) return { items, problem: 'not-available' }
    if (title.kind === 'series' && !f.episode_id) return { items, problem: 'history-ambiguous' }
    items.push({
      titleId: f.title_id,
      itemId: f.episode_id ?? f.title_id,
      episodeId: f.episode_id ?? null,
      fileId: f.id,
      segmentId: null,
    })
  }
  return { items, problem: null }
}
const sqlTime = (value: unknown) => {
  if (typeof value === 'number') return value
  const text = String(value)
  return Date.parse(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text) ? text.replace(' ', 'T') + 'Z' : text,
  )
}
/** Positive completion: completed=1, a finished position and a valid, past time. */
function positive(p: Row, at: number): number | 'invalid' | null {
  if (!p || p.completed !== 1) return null
  const { position, duration } = p
  if (
    typeof position !== 'number' ||
    typeof duration !== 'number' ||
    !Number.isFinite(position) ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    position < duration * 0.95 ||
    position > duration + 1
  )
    return null
  const time = sqlTime(p.updated_at)
  if (!Number.isFinite(time) || time <= 0 || time > at) return 'invalid'
  return time
}
type Completion =
  | { ok: number; evidence: unknown[] }
  | { reason: 'not-completed' | 'history-ambiguous' | 'activity-unreadable'; evidence: unknown[] }
const optional = (
  store: Store,
  table: string,
  sql: string,
  ...values: (string | number)[]
): Row[] => (has(store, table) ? store.all(sql, ...values) : [])
/**
 * One profile's completion of one item through one exact file or range, using
 * media-versions' attribution: per-source rows are authoritative unless the
 * ordinary row is newer (a version-unaware write), which belongs only to the
 * exact upgrade association or an unambiguous sole whole-file version. Nothing
 * is relabelled and another version's completion never counts.
 */
function completion(
  store: Store,
  profile: string,
  item: Item,
  present: Set<string>,
  at: number,
): Completion {
  const ordinary = store.one(
    'SELECT position,duration,completed,activity_order,updated_at FROM progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profile,
    item.itemId,
    item.titleId,
  )
  const versions = optional(
    store,
    'media_version_progress',
    'SELECT file_id,position,duration,completed,progress_order,updated_at FROM media_version_progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profile,
    item.itemId,
    item.titleId,
  ).map((r): Row => ({ ...r, key: fileVersionKey(r.file_id) }))
  const segments = optional(
    store,
    'episode_segment_progress',
    'SELECT segment_id,position,duration,completed,progress_order,updated_at FROM episode_segment_progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profile,
    item.itemId,
    item.titleId,
  )
  const parts = optional(
    store,
    'episode_part_progress',
    'SELECT set_id,position,duration,completed,progress_order,updated_at FROM episode_part_progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profile,
    item.itemId,
    item.titleId,
  )
  const evidence = [profile, item.itemId, ordinary ?? null, versions, segments, parts]
  const orders = [...versions, ...segments, ...parts].map((r) => Number(r.progress_order))
  const newest = orders.length ? Math.max(...orders) : -1
  const legacy = !!ordinary && Number(ordinary.activity_order) > newest
  let own: Row | undefined
  if (legacy) {
    // A version-unaware write never belongs to a reviewed range.
    if (item.segmentId) return { reason: 'not-completed', evidence }
    if (!(Number(ordinary!.activity_order) > 0)) return { reason: 'history-ambiguous', evidence }
    const resume = upgradeResume(store, profile, item.titleId, item.itemId, {
      ordinary: ordinary!,
      rows: versions,
      legacy: true,
    })
    let target: string | null = null
    if (resume.legacyKey) target = resume.legacyKey
    else if (!(
      has(store, 'media_default_promotions') &&
      store.one(
        'SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1',
        item.titleId,
        item.itemId,
      )
    )) {
      // Unambiguous only when this file is the item's sole source: one whole
      // file and no reviewed range or joined parts for the same item.
      const rows = store.all(
        'SELECT id,present FROM files WHERE title_id=? AND episode_id IS ? ORDER BY rowid LIMIT 65',
        item.titleId,
        item.episodeId,
      )
      const versionsNow = rows.filter((f) => present.has(f.id) || f.present === 1)
      const otherSources =
        (has(store, 'episode_file_segments') &&
          !!store.one(
            'SELECT 1 FROM episode_file_segments WHERE episode_id=? LIMIT 1',
            item.itemId,
          )) ||
        (has(store, 'episode_part_sets') &&
          !!store.one('SELECT 1 FROM episode_part_sets WHERE episode_id=? LIMIT 1', item.itemId))
      if (rows.length <= 64 && versionsNow.length === 1 && !otherSources)
        target = fileVersionKey(versionsNow[0].id)
    }
    if (target === null) return { reason: 'history-ambiguous', evidence }
    if (target !== fileVersionKey(item.fileId)) return { reason: 'not-completed', evidence }
    own = ordinary!
  } else
    own = item.segmentId
      ? segments.find((r) => r.segment_id === item.segmentId)
      : versions.find((r) => r.file_id === item.fileId)
  if (!own) return { reason: 'not-completed', evidence }
  const time = positive(own, at)
  if (time === 'invalid') return { reason: 'activity-unreadable', evidence }
  if (time === null) return { reason: 'not-completed', evidence }
  return { ok: time, evidence }
}

type Snapshot = {
  groupId: string
  fileIds: string[]
  libraryId: string
  titles: string[]
  /** Relevant profiles (count only). */
  profiles: number
  /** Latest required completion (server-side evidence only). */
  basisAt: number
  evidence: string
}
type Inspection = { reasons: LibraryRetentionReason[]; snapshot: Snapshot; group: Group }
type InspectOptions = {
  claims: boolean
  decisions: boolean
  /** The retention attempt's own quarantine preview: its pending projection is expected. */
  attempt?: string | null
}
function attemptOperation(store: Store, preview: string | null | undefined) {
  if (!preview) return null
  return (
    (store.one('SELECT operation_id FROM media_quarantine_previews WHERE id=?', preview)
      ?.operation_id as string | null | undefined) ?? null
  )
}
/**
 * Every eligibility fact for one group under a policy revision, plus the exact
 * evidence a proposal and a review bind. Synchronous, SQL only, write-free.
 * Physical facts (lstat, keep identity observation) are read separately.
 */
function inspect(
  store: Store,
  policy: Policy,
  file: Row,
  at: number,
  options: InspectOptions,
): Inspection {
  const reasons = new Set<LibraryRetentionReason>()
  const libraries = parseList(policy.libraries)
  const group = groupOf(store, file)
  if (group.problem) reasons.add(group.problem)
  const ids = group.files.map((f) => f.id as string)
  const operation = attemptOperation(store, options.attempt)
  const present = new Set(ids)
  for (const f of group.files) {
    if (f.source !== 'library')
      reasons.add(f.source === 'download' ? 'download-owned' : 'shared-identity')
    if (f.library_id !== file.library_id) reasons.add('shared-identity')
    if (!libraries.includes(f.library_id)) reasons.add('not-in-scope')
    const availability = has(store, 'media_file_availability')
      ? store.one('SELECT state,operation_id FROM media_file_availability WHERE file_id=?', f.id)
      : null
    const ours =
      !!operation && availability?.state === 'pending' && availability.operation_id === operation
    if (!ours && (f.present !== 1 || (availability && availability.state !== 'available')))
      reasons.add('not-available')
  }
  if (store.one(`SELECT 1 FROM download_files WHERE file_id IN (${marks(ids)}) LIMIT 1`, ...ids))
    reasons.add('download-owned')
  // Joined parts never move alone; the quarantine producer refuses them too.
  if (
    has(store, 'episode_part_members') &&
    store.one(
      `SELECT 1 FROM episode_part_members WHERE file_id IN (${marks(ids)}) ${group.identity ? 'OR (device=? AND inode=?)' : ''} LIMIT 1`,
      ...ids,
      ...(group.identity ? [group.identity.device, group.identity.inode] : []),
    )
  )
    reasons.add('joined-part')
  const titleIds = [...new Set(group.files.map((f) => f.title_id as string))]
  const { items, problem } = itemsOf(store, group.files)
  if (problem) reasons.add(problem)
  for (const t of items) if (!titleIds.includes(t.titleId)) titleIds.push(t.titleId)
  const titles = store.all(
    `SELECT * FROM titles WHERE id IN (${marks(titleIds)}) ORDER BY id`,
    ...titleIds,
  )
  if (titles.length !== titleIds.length) reasons.add('not-available')
  if (titles.some((t) => t.sample)) reasons.add('sample')
  const segmentIds = items.filter((i) => i.segmentId).map((i) => i.segmentId!)
  // Pending work on these files or titles.
  if (
    store.one(
      `SELECT 1 FROM download_jobs WHERE title_id IN (${marks(titleIds)}) AND state NOT IN ('failed','imported') LIMIT 1`,
      ...titleIds,
    ) ||
    optional(
      store,
      'acquisition_upgrade_policies',
      `SELECT 1 FROM acquisition_upgrade_policies WHERE title_id IN (${marks(titleIds)}) AND state='active' LIMIT 1`,
      ...titleIds,
    ).length ||
    optional(
      store,
      'acquisition_upgrade_attempts',
      `SELECT 1 FROM acquisition_upgrade_attempts WHERE title_id IN (${marks(titleIds)}) AND state IN ('searching','dispatching','tracking') LIMIT 1`,
      ...titleIds,
    ).length ||
    optional(
      store,
      'file_binding_previews',
      `SELECT 1 FROM file_binding_previews WHERE file_id IN (${marks(ids)}) AND confirmed_at IS NULL AND expires_at>? LIMIT 1`,
      ...ids,
      at,
    ).length ||
    optional(
      store,
      'combined_episode_staging',
      `SELECT 1 FROM combined_episode_staging WHERE path IN (${marks(ids)}) AND confirmed_at IS NULL AND expires_at>? LIMIT 1`,
      ...group.files.map((f) => f.path as string),
      at,
    ).length ||
    optional(
      store,
      'episode_part_reviews',
      `SELECT 1 FROM episode_part_reviews WHERE title_id IN (${marks(titleIds)}) AND confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at>? LIMIT 1`,
      ...titleIds,
      at,
    ).length
  )
    reasons.add('pending-work')
  if (
    quarantineSchemaExists(store) &&
    databaseReconcileReasons(store, String(file.library_id)).length
  )
    reasons.add('reconcile-required')
  try {
    if (group.files.some((f) => filePermanentlyKept(store, f.id, group.identity ?? undefined)))
      reasons.add('kept')
  } catch {
    reasons.add('protection-unknown')
  }
  if (options.claims) {
    const scope: MediaClaimResource[] = group.files.map((f) => ({
      kind: 'file',
      id: f.id,
      libraryId: f.library_id ?? undefined,
      ...(group.identity ? { device: group.identity.device, inode: group.identity.inode } : {}),
    }))
    if (mediaClaimConflict(store, 'lifecycle', scope)) reasons.add('in-use')
  }
  // Recent viewing by ANY profile blocks; its absence never proves inactivity.
  const activity = [
    ...store.all(
      `SELECT updated_at FROM progress WHERE title_id IN (${marks(titleIds)})`,
      ...titleIds,
    ),
    ...store.all(
      `SELECT updated_at FROM viewing_sessions WHERE title_id IN (${marks(titleIds)})`,
      ...titleIds,
    ),
    ...optional(
      store,
      'media_version_progress',
      `SELECT updated_at FROM media_version_progress WHERE file_id IN (${marks(ids)})`,
      ...ids,
    ),
    ...optional(
      store,
      'episode_segment_progress',
      `SELECT updated_at FROM episode_segment_progress WHERE segment_id IN (${marks(segmentIds)})`,
      ...segmentIds,
    ),
  ]
  let unreadable = false
  for (const row of activity) {
    const time = sqlTime(row.updated_at)
    if (!Number.isFinite(time) || time > at) unreadable = true
    else if (time >= at - LIMITS.activityMs) reasons.add('recent-activity')
  }
  if (unreadable) reasons.add('activity-unreadable')
  if (
    store.one(
      `SELECT 1 FROM watchlist WHERE title_id IN (${marks(titleIds)}) UNION ALL SELECT 1 FROM favorites WHERE title_id IN (${marks(titleIds)}) LIMIT 1`,
      ...titleIds,
      ...titleIds,
    )
  )
    reasons.add('wanted')
  // Positive completion by every enabled native profile that can see each item.
  const scope = participantScope(store)
  if (scope.overflow) reasons.add('scope-overflow')
  const cutoff = at - (policy.days ?? LIMITS.days.max) * DAY
  const relevant = new Set<string>()
  const completions: unknown[] = []
  let basisAt = -1
  for (const item of items) {
    const title = titles.find((t) => t.id === item.titleId)
    const viewers = title ? scope.list.filter((p) => canSee(p, title)) : []
    if (!viewers.length) reasons.add('no-participants')
    for (const p of viewers) {
      relevant.add(p.id)
      const found = completion(store, p.id, item, present, at)
      completions.push(found.evidence)
      if ('reason' in found) reasons.add(found.reason)
      else if (found.ok >= cutoff) reasons.add('too-recent')
      else basisAt = Math.max(basisAt, found.ok)
    }
  }
  if (!items.length) reasons.add('not-completed')
  if (
    options.decisions &&
    store.one(
      `SELECT 1 FROM library_retention_decisions WHERE policy_revision=? AND file_id IN (${marks(ids)}) LIMIT 1`,
      policy.revision,
      ...ids,
    )
  )
    reasons.add('decided')
  const keeps = has(store, 'media_keep_current')
    ? store.all(
        `SELECT scope,scope_id,kept,revision FROM media_keep_current WHERE scope_id IN (${marks([...ids, ...titleIds, ...items])}) ORDER BY scope,scope_id`,
        ...ids,
        ...titleIds,
        ...items.map((i) => i.itemId),
      )
    : []
  const evidence = digest(
    JSON.stringify({
      files: group.files.map(({ present: _present, ...row }) => row),
      identity: group.identity,
      subtitles: store.all(
        `SELECT * FROM subtitles WHERE file_id IN (${marks(ids)}) ORDER BY file_id,id`,
        ...ids,
      ),
      items,
      titles: titles.map((t) => [t.id, t.kind, t.age_rating, t.sample]),
      episodes: store.all(
        `SELECT id,title_id FROM episodes WHERE id IN (${marks(items)}) ORDER BY id`,
        ...items.map((i) => i.itemId),
      ),
      participants: scopeFingerprint(scope),
      completions,
      interests: store.all(
        `SELECT i.id,i.profile_id,i.title_id,i.withdrawn,d.state,d.seasons FROM interests i
         LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.title_id IN (${marks(titleIds)}) ORDER BY i.id`,
        ...titleIds,
      ),
      keeps,
    }),
  )
  return {
    reasons: [...reasons],
    group,
    snapshot: {
      groupId: group.groupId,
      fileIds: ids,
      libraryId: String(file.library_id),
      titles: titleIds.map((t) =>
        String(titles.find((x) => x.id === t)?.name ?? 'Unavailable title'),
      ),
      profiles: relevant.size,
      basisAt,
      evidence,
    },
  }
}
/** Physical metadata facts only (no content, probe or effect); outside any transaction. */
async function physicalReasons(store: Store, group: Group): Promise<LibraryRetentionReason[]> {
  const reasons = new Set<LibraryRetentionReason>()
  if (!group.identity) return ['identity-unverified']
  for (const f of group.files) {
    try {
      const s = await lstat(f.path, { bigint: true })
      if (
        !s.isFile() ||
        s.isSymbolicLink() ||
        String(s.dev) !== group.identity.device ||
        String(s.ino) !== group.identity.inode
      )
        reasons.add('identity-unverified')
      else if (Number(s.nlink) !== group.files.length) reasons.add('unknown-links')
    } catch {
      reasons.add('identity-unverified')
    }
    try {
      const protection = fileProtection(store, f.id, group.identity)
      if (protection === 'kept') reasons.add('kept')
      else if (protection !== 'unprotected') reasons.add('protection-unknown')
    } catch {
      reasons.add('protection-unknown')
    }
  }
  return [...reasons]
}
const fileRow = (store: Store, fileId: string) =>
  FILE_ID.test(fileId) ? store.one('SELECT * FROM files WHERE id=?', fileId) : null
const refusal = (reasons: LibraryRetentionReason[]) =>
  `These files cannot be moved by retention now. ${[...new Set(reasons)]
    .map((r) => libraryRetentionReasonText[r])
    .join(' ')} Nothing was changed.`
/**
 * The exact reviewed evidence is unchanged and still eligible. Claims are not
 * consulted here: inside the quarantine path a conversion or lifecycle owner of
 * our own is present, and that path performs the authoritative claim check.
 */
function verifySnapshots(
  store: Store,
  policy: Policy,
  snapshots: Snapshot[],
  decision: { kind: 'proposed' | 'attempted'; ref: string },
  attempt: string | null,
) {
  const at = now(store)
  for (const s of snapshots) {
    const file = fileRow(store, s.groupId) ?? fail(409, 'This file changed. Review again.')
    const current = inspect(store, policy, file, at, { claims: false, decisions: false, attempt })
    if (current.reasons.length) fail(409, refusal(current.reasons))
    if (JSON.stringify(current.snapshot) !== JSON.stringify(s))
      fail(
        409,
        'These files, their history or their protection changed. Review again. Nothing was changed.',
      )
    for (const fileId of s.fileIds) {
      const d = store.one(
        'SELECT kind,ref FROM library_retention_decisions WHERE policy_revision=? AND file_id=?',
        policy.revision,
        fileId,
      )
      if (!d || d.kind !== decision.kind || d.ref !== decision.ref)
        fail(409, 'These files were already decided. Review the current state again.')
    }
  }
}
function activePolicy(store: Store, revision: number) {
  const policy = policyRow(store)
  if (policy.state !== 'active' || policy.revision !== revision)
    fail(
      409,
      'Library retention changed or is off. Review the current state again. Nothing was changed.',
    )
  const reason = observedReason(store, policy)
  if (reason) {
    observedPauses.set(store, { revision, reason })
    if (!store.db.isTransaction) pauseLibraryRetentionIfNeeded(store)
    fail(
      409,
      'Library retention is paused because its administrator, profiles, libraries or library recovery actions changed. Nothing was changed.',
    )
  }
  if (prerequisiteReasons(store, parseList(policy.libraries), false).length)
    fail(409, 'Library retention prerequisites are not met now. Nothing was changed.')
  return policy
}
function audit(
  store: Store,
  kind: string,
  fields: {
    revision?: number | null
    review?: string | null
    proposal?: string | null
    group?: string | null
    operation?: string | null
    profile?: string | null
  },
) {
  store.run(
    'INSERT INTO library_retention_audit VALUES (?,?,?,?,?,?,?,?,?)',
    id(),
    now(store),
    kind,
    fields.revision ?? null,
    fields.review ?? null,
    fields.proposal ?? null,
    fields.group ?? null,
    fields.operation ?? null,
    fields.profile ?? null,
  )
}
function decide(
  store: Store,
  revision: number,
  fileIds: string[],
  kind: 'proposed' | 'attempted' | 'quarantined' | 'dismissed',
  ref: string,
  at: number,
) {
  for (const fileId of fileIds)
    store.run(
      `INSERT INTO library_retention_decisions VALUES (?,?,?,?,?)
       ON CONFLICT(policy_revision,file_id) DO UPDATE SET kind=excluded.kind,ref=excluded.ref,at=excluded.at`,
      revision,
      fileId,
      kind,
      ref,
      at,
    )
}

// ------------------------------------------------------------ proposals

function proposalDto(store: Store, row: Row, current: number): LibraryRetentionProposal {
  const undecided = Number(
    store.one(
      "SELECT COUNT(*) n FROM library_retention_proposal_items WHERE proposal_id=? AND state='pending'",
      row.id,
    )!.n,
  )
  return {
    id: row.id,
    policyRevision: row.policy_revision,
    libraryId: row.library_id,
    libraryName: libraryName(store, row.library_id),
    createdAt: row.created_at,
    state: row.state,
    items: row.items,
    undecided,
    superseded: row.policy_revision !== current,
  }
}
export function libraryRetentionProposals(
  store: Store,
  fresh: Fresh,
  cursor: string | null,
): LibraryRetentionProposalPage {
  libraryRetentionAdministrator(store, fresh)
  const match = cursor === null ? null : cursor.match(/^(\d{1,16})-([a-f0-9]{32})$/)
  if (cursor !== null && !match) fail(400, 'Check the proposal page.')
  if (!libraryRetentionSchemaExists(store)) return { proposals: [], nextCursor: null }
  const current = policyRow(store).revision
  const rows = match
    ? store.all(
        `SELECT * FROM library_retention_proposals WHERE (created_at<?) OR (created_at=? AND id<?)
         ORDER BY created_at DESC,id DESC LIMIT ?`,
        Number(match[1]),
        Number(match[1]),
        match[2],
        LIMITS.proposalPage + 1,
      )
    : store.all(
        'SELECT * FROM library_retention_proposals ORDER BY created_at DESC,id DESC LIMIT ?',
        LIMITS.proposalPage + 1,
      )
  const page = rows.slice(0, LIMITS.proposalPage)
  return {
    proposals: page.map((r) => proposalDto(store, r, current)),
    nextCursor:
      rows.length > LIMITS.proposalPage
        ? `${page[page.length - 1].created_at}-${page[page.length - 1].id}`
        : null,
  }
}
const proposalRow = (store: Store, proposal: string) =>
  (HEX32.test(proposal) && libraryRetentionSchemaExists(store)
    ? store.one('SELECT * FROM library_retention_proposals WHERE id=?', proposal)
    : null) ?? fail(404, 'This proposal is unavailable.')

export function libraryRetentionProposal(
  store: Store,
  fresh: Fresh,
  proposal: string,
  cursor: string | null,
): LibraryRetentionProposalDetail {
  libraryRetentionAdministrator(store, fresh)
  if (cursor !== null && !/^\d{1,4}$/.test(cursor)) fail(400, 'Check the proposal page.')
  const row = proposalRow(store, proposal)
  const policy = policyRow(store)
  const after = cursor === null ? -1 : Number(cursor)
  const rows = store.all(
    'SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND ordinal>? ORDER BY ordinal LIMIT ?',
    row.id,
    after,
    LIMITS.itemPage + 1,
  )
  const page = rows.slice(0, LIMITS.itemPage)
  const at = now(store)
  const items = page.map((item): LibraryRetentionItem => {
    const fileIds = parseList(item.file_ids)
    const file = fileRow(store, item.group_id)
    let reasons: LibraryRetentionReason[] = []
    let evidence = item.evidence as string,
      profiles = 0,
      titles: string[] = []
    if (row.policy_revision !== policy.revision || policy.state !== 'active')
      reasons.push('policy-changed')
    if (!file) reasons.push('not-available')
    else {
      const found = inspect(store, policy, file, at, { claims: true, decisions: false })
      evidence = found.snapshot.evidence
      profiles = found.snapshot.profiles
      titles = found.snapshot.titles
      if (item.state === 'pending') {
        reasons = [...reasons, ...found.reasons]
        // The exact proposed group must still be the same closed group.
        if (JSON.stringify(found.snapshot.fileIds) !== JSON.stringify(fileIds))
          reasons.push('shared-identity')
      } else reasons.push('decided')
    }
    const review = item.review_id
      ? store.one('SELECT operation_id FROM library_retention_reviews WHERE id=?', item.review_id)
      : null
    return {
      groupId: item.group_id,
      fileIds,
      titles,
      state: item.state,
      evidence,
      profiles,
      eligible: item.state === 'pending' && reasons.length === 0,
      reasons: [...new Set(reasons)],
      operationId: (review?.operation_id as string | null) ?? null,
    }
  })
  libraryRetentionAdministrator(store, fresh)
  return {
    proposal: proposalDto(store, row, policy.revision),
    items,
    nextCursor: rows.length > LIMITS.itemPage ? String(page[page.length - 1].ordinal) : null,
  }
}

const dismissSchema = z
  .object({
    items: z.array(z.string().regex(FILE_ID)).min(1).max(LIMITS.dismissItems).optional(),
    acknowledge: z.literal(true),
  })
  .strict()
/** Dismissal has no media effect; dismissed groups are not proposed again under this revision. */
export function dismissLibraryRetentionProposal(
  store: Store,
  fresh: Fresh,
  proposal: string,
  input: unknown,
): LibraryRetentionDismissal {
  libraryRetentionAdministrator(store, fresh)
  const value = parse(dismissSchema, input)
  if (value.items && new Set(value.items).size !== value.items.length)
    fail(400, 'Choose each proposed file only once.')
  proposalRow(store, proposal)
  const result = store.transaction(() => {
    const actor = libraryRetentionAdministrator(store, fresh)
    const row = proposalRow(store, proposal),
      at = now(store)
    const named = value.items
      ? value.items.map(
          (group) =>
            store.one(
              'SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND group_id=?',
              row.id,
              group,
            ) ?? fail(404, 'This proposal item is unavailable.'),
        )
      : store.all(
          "SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND state='pending' ORDER BY ordinal",
          row.id,
        )
    let dismissed = 0
    for (const item of named) {
      if (item.state !== 'pending') continue
      // A group whose live attempt holds it is decided by that attempt.
      const files = parseList(item.file_ids)
      if (
        store.one(
          `SELECT 1 FROM library_retention_decisions WHERE policy_revision=? AND kind='attempted' AND file_id IN (${marks(files)}) LIMIT 1`,
          row.policy_revision,
          ...files,
        )
      )
        fail(409, 'A move of one of these files is being confirmed. Check its review first.')
      store.run(
        "UPDATE library_retention_proposal_items SET state='dismissed',updated_at=? WHERE proposal_id=? AND group_id=? AND state='pending'",
        at,
        row.id,
        item.group_id,
      )
      decide(store, row.policy_revision, files, 'dismissed', row.id, at)
      audit(store, 'dismissed', {
        revision: row.policy_revision,
        proposal: row.id,
        group: item.group_id,
        profile: actor.id,
      })
      dismissed++
    }
    closeIfDecided(store, row.id, at)
    return dismissed
  })
  const row = proposalRow(store, proposal)
  libraryRetentionAdministrator(store, fresh)
  return {
    proposal: proposalDto(store, row, policyRow(store).revision),
    dismissed: result,
    replayed: result === 0,
  }
}
function closeIfDecided(store: Store, proposal: string, at: number) {
  const row = store.one('SELECT state FROM library_retention_proposals WHERE id=?', proposal)
  if (row?.state !== 'pending') return
  const counts = store.one(
    "SELECT SUM(state='pending') pending,SUM(state='quarantined') moved FROM library_retention_proposal_items WHERE proposal_id=?",
    proposal,
  )!
  if (Number(counts.pending) > 0) return
  store.run(
    'UPDATE library_retention_proposals SET state=?,updated_at=? WHERE id=?',
    Number(counts.moved) > 0 ? 'closed' : 'dismissed',
    at,
    proposal,
  )
}

// ---------------------------------------------- reviewed quarantine batches

const reviewSchema = z
  .object({
    proposalId: z.string().regex(HEX32),
    items: z
      .array(
        z
          .object({ groupId: z.string().regex(FILE_ID), evidence: z.string().regex(HEX64) })
          .strict(),
      )
      .min(1)
      .max(LIMITS.batch),
  })
  .strict()
type Binding = {
  profile: string
  account: string
  revision: number
  proposal: string
  /** Set once the review exists: the exact retention review bound to this attempt. */
  review: string | null
  /** The one reviewed quarantine preview of this attempt. */
  preview: string | null
}
/**
 * Server-owned fresh for the reviewed quarantine: the requesting administrator
 * plus this exact policy, proposal, attempt and evidence. The quarantine path
 * calls it before its claim, inside its claim transaction and before every move.
 */
function retentionFresh(
  store: Store,
  fresh: Fresh,
  binding: Binding,
  snapshots: Snapshot[],
): Fresh {
  return () => {
    hooks.get(store)?.fresh?.({ inTransaction: store.db.isTransaction })
    const actor = libraryRetentionAdministrator(store, fresh)
    if (actor.id !== binding.profile || actor.accountId !== binding.account)
      fail(409, 'The active profile changed.')
    const policy = activePolicy(store, binding.revision)
    const proposal = store.one(
      'SELECT * FROM library_retention_proposals WHERE id=?',
      binding.proposal,
    )
    if (!proposal || proposal.state !== 'pending' || proposal.policy_revision !== binding.revision)
      fail(409, 'This proposal changed. Review the current state again. Nothing was changed.')
    for (const s of snapshots) {
      const item = store.one(
        'SELECT state FROM library_retention_proposal_items WHERE proposal_id=? AND group_id=?',
        binding.proposal,
        s.groupId,
      )
      if (item?.state !== 'pending')
        fail(409, 'A file group in this review was already decided. Nothing was changed.')
    }
    if (binding.review) {
      const review = store.one(
        'SELECT state FROM library_retention_reviews WHERE id=?',
        binding.review,
      )
      if (!review || !['ready', 'attempting'].includes(review.state))
        fail(409, 'This retention review is no longer current. Nothing was changed.')
    }
    verifySnapshots(
      store,
      policy,
      snapshots,
      binding.review &&
        store.one('SELECT state FROM library_retention_reviews WHERE id=?', binding.review)
          ?.state === 'attempting'
        ? { kind: 'attempted', ref: binding.review }
        : { kind: 'proposed', ref: binding.proposal },
      binding.preview,
    )
    return actor
  }
}
function reviewGroups(snapshots: Snapshot[]) {
  return snapshots.map((s) => ({
    groupId: s.groupId,
    fileIds: s.fileIds,
    titles: s.titles,
    profiles: s.profiles,
  }))
}
function reviewDto(store: Store, row: Row): LibraryRetentionReview {
  const snapshots = JSON.parse(row.snapshot) as Snapshot[]
  const days = Number(JSON.parse(row.quarantine).days ?? 0)
  const quarantine = JSON.parse(row.quarantine).review as QuarantineReview
  const profiles = Math.max(...snapshots.map((s) => s.profiles))
  void store
  return {
    id: row.id,
    proposalId: row.proposal_id,
    policyRevision: row.policy_revision,
    days,
    digest: row.digest,
    expiresAt: row.expires_at,
    groups: reviewGroups(snapshots),
    quarantine,
    basis: [
      `Retention basis: every enabled profile that can see each item completed it more than ${days} days ago (up to ${profiles} profiles per file; names and history are not shown).`,
      'Profiles with missing, reset, partial, imported or unattributable history would have made a file ineligible; these files were rechecked just now and are rechecked before every move.',
      'Retention does not delete anything. Recovery to the exact original locations is a separate review from library recovery.',
    ],
    explanation: LIBRARY_RETENTION_MOVE_EXPLANATION,
  }
}

export async function previewLibraryRetentionMove(
  store: Store,
  fresh: Fresh,
  input: unknown,
): Promise<LibraryRetentionReview> {
  try {
    return await prepareMove(store, fresh, input)
  } catch (error) {
    pauseLibraryRetentionIfNeeded(store)
    throw error
  }
}
async function prepareMove(store: Store, fresh: Fresh, input: unknown) {
  const actor = libraryRetentionAdministrator(store, fresh)
  const value = parse(reviewSchema, input)
  if (new Set(value.items.map((i) => i.groupId)).size !== value.items.length)
    fail(400, 'Choose each proposed file only once.')
  const proposal = proposalRow(store, value.proposalId)
  pauseLibraryRetentionIfNeeded(store)
  const policy = policyRow(store)
  if (prerequisites(store, parseList(policy.libraries)).length)
    fail(409, 'Library retention prerequisites are not met now. Nothing was changed.')
  preserveDependencyPause(store, () => activePolicy(store, proposal.policy_revision))
  if (proposal.state !== 'pending') fail(409, 'This proposal was already decided.')
  const at = now(store)
  const snapshots: Snapshot[] = []
  for (const item of value.items) {
    const listed =
      store.one(
        'SELECT * FROM library_retention_proposal_items WHERE proposal_id=? AND group_id=?',
        proposal.id,
        item.groupId,
      ) ?? fail(404, 'This proposal item is unavailable.')
    if (listed.state !== 'pending') fail(409, 'A file group in this review was already decided.')
    const file = fileRow(store, item.groupId) ?? fail(404, 'This proposal item is unavailable.')
    // A new review captures the actual current completion, source and protection evidence.
    const found = inspect(store, policy, file, at, { claims: true, decisions: false })
    if (JSON.stringify(found.snapshot.fileIds) !== listed.file_ids)
      fail(409, refusal(['shared-identity']))
    const physical = await physicalReasons(store, found.group)
    libraryRetentionAdministrator(store, fresh)
    const reasons = [...found.reasons, ...physical]
    if (reasons.length) fail(409, refusal(reasons))
    if (found.snapshot.evidence !== item.evidence)
      fail(
        409,
        'These files, their history or their protection changed. Review the current state again.',
      )
    snapshots.push(found.snapshot)
  }
  const fileIds = snapshots.flatMap((s) => s.fileIds)
  if (fileIds.length > LIMITS.batchFiles)
    fail(413, `Choose groups with at most ${LIMITS.batchFiles} catalogue files in total.`)
  store.transaction(() => pendingReviewLimit(store, actor.id, now(store)))
  const binding: Binding = {
    profile: actor.id,
    account: actor.accountId,
    revision: policy.revision,
    proposal: proposal.id,
    review: null,
    preview: null,
  }
  const wrapped = retentionFresh(store, fresh, binding, snapshots)
  // The existing reviewed quarantine creates its own exact review.
  const quarantine = await previewLibraryQuarantine(store, wrapped, { fileIds, note: NOTE })
  const reviewed = quarantine.files.map((f) => f.id).sort()
  if (JSON.stringify(reviewed) !== JSON.stringify([...fileIds].sort()))
    fail(
      409,
      'The move review found physical links outside these proposed files. Nothing was changed.',
    )
  return store.transaction(() => {
    const current = wrapped()
    pendingReviewLimit(store, current.id, now(store))
    const key = id(),
      serial = JSON.stringify(snapshots),
      created = now(store)
    store.run(
      'INSERT INTO library_retention_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      proposal.id,
      policy.revision,
      current.id,
      current.accountId,
      proposal.library_id,
      serial,
      quarantine.id,
      quarantine.digest,
      JSON.stringify({ review: quarantine, days: policy.days }),
      digest(
        JSON.stringify({
          key,
          actor: current.id,
          account: current.accountId,
          proposal: proposal.id,
          revision: policy.revision,
          quarantine: quarantine.digest,
          snapshot: serial,
          at: created,
        }),
      ),
      created,
      Math.min(quarantine.expiresAt, created + LIBRARY_RETENTION_REVIEW_MS),
      'ready',
      null,
      null,
      null,
      null,
    )
    audit(store, 'reviewed', {
      revision: policy.revision,
      review: key,
      proposal: proposal.id,
      profile: current.id,
    })
    return reviewDto(store, store.one('SELECT * FROM library_retention_reviews WHERE id=?', key)!)
  })
}

const quarantinePreview = (store: Store, review: Row) =>
  store.one(
    'SELECT confirmed_at,operation_id,expires_at FROM media_quarantine_previews WHERE id=?',
    review.quarantine_preview_id,
  )
/**
 * Records the reviewed quarantine's actual operation exactly once, from its own
 * exact receipt. A settled "nothing moved" outcome leaves the groups proposed;
 * every other (moved, partial, unknown or still unsettled elsewhere) outcome
 * decides them under this revision, protectively.
 */
function settle(store: Store, reviewId: string, operation: string) {
  store.transaction(() => {
    const review = store.one('SELECT * FROM library_retention_reviews WHERE id=?', reviewId)
    if (!review || review.confirmed_at !== null) return
    const op = store.one('SELECT state FROM media_quarantine_operations WHERE id=?', operation)
    const at = now(store)
    store.run(
      "UPDATE library_retention_reviews SET state='applied',confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL",
      at,
      operation,
      reviewId,
    )
    const nothingMoved = op?.state === 'not-moved' || op?.state === 'conflict'
    for (const s of JSON.parse(review.snapshot) as Snapshot[]) {
      if (nothingMoved) {
        decide(store, review.policy_revision, s.fileIds, 'proposed', review.proposal_id, at)
        continue
      }
      decide(store, review.policy_revision, s.fileIds, 'quarantined', reviewId, at)
      store.run(
        "UPDATE library_retention_proposal_items SET state='quarantined',review_id=?,updated_at=? WHERE proposal_id=? AND group_id=? AND state='pending'",
        reviewId,
        at,
        review.proposal_id,
        s.groupId,
      )
    }
    audit(store, nothingMoved ? 'not-moved' : 'moved', {
      revision: review.policy_revision,
      review: reviewId,
      proposal: review.proposal_id,
      operation,
      profile: review.profile_id,
    })
    closeIfDecided(store, review.proposal_id, at)
  })
}
/** An attempt that can never apply (its quarantine was never confirmed). */
function retire(store: Store, reviewId: string, state: 'refused' | 'abandoned', message: string) {
  store.transaction(() => {
    const row = store.one('SELECT * FROM library_retention_reviews WHERE id=?', reviewId)
    if (!row || row.confirmed_at !== null || !['ready', 'attempting'].includes(row.state)) return
    // Never retire an attempt whose quarantine was confirmed meanwhile.
    if (quarantinePreview(store, row)?.confirmed_at != null) return
    store.run(
      'UPDATE library_retention_reviews SET state=?,refusal=? WHERE id=? AND confirmed_at IS NULL',
      state,
      message.slice(0, 500),
      reviewId,
    )
    const at = now(store)
    for (const s of JSON.parse(row.snapshot) as Snapshot[])
      for (const fileId of s.fileIds)
        store.run(
          "UPDATE library_retention_decisions SET kind='proposed',ref=?,at=? WHERE policy_revision=? AND file_id=? AND kind='attempted' AND ref=?",
          row.proposal_id,
          at,
          row.policy_revision,
          fileId,
          reviewId,
        )
    audit(store, state, {
      revision: row.policy_revision,
      review: reviewId,
      proposal: row.proposal_id,
    })
  })
}
const confirmRunning = (store: Store, review: Row) =>
  quarantineRunning(store).confirms.has(review.quarantine_preview_id)
/** Read-side truth for attempts nobody is running: settled from the exact receipt, never confirmed. */
function settleReview(store: Store, row: Row) {
  if (row.confirmed_at !== null || !['ready', 'attempting'].includes(row.state)) return
  const q = quarantinePreview(store, row)
  if (q?.confirmed_at != null) {
    const op = store.one('SELECT state FROM media_quarantine_operations WHERE id=?', q.operation_id)
    // A local effect still running settles when it returns.
    if (
      op &&
      !(QUARANTINE_TERMINAL as readonly string[]).includes(op.state) &&
      quarantineRunning(store).operations.has(q.operation_id)
    )
      return
    settle(store, row.id, q.operation_id)
  } else if (!confirmRunning(store, row) && (!q || q.expires_at <= now(store)))
    retire(
      store,
      row.id,
      'refused',
      'The reviewed move expired before it was confirmed. Nothing moved.',
    )
}
function settleFinishedReviews(store: Store) {
  for (const row of store.all(
    "SELECT * FROM library_retention_reviews WHERE state IN ('ready','attempting') ORDER BY created_at LIMIT 32",
  ))
    settleReview(store, row)
}
function receiptOf(store: Store, reviewId: string, replayed: boolean): LibraryRetentionReceipt {
  const review =
    store.one('SELECT * FROM library_retention_reviews WHERE id=?', reviewId) ??
    fail(503, 'This receipt is unavailable.')
  if (!review.operation_id) fail(503, 'This receipt is unavailable.')
  const quarantine = JSON.parse(review.quarantine).review as QuarantineReview
  return {
    reviewId: review.id,
    reviewDigest: review.digest,
    quarantineReviewId: quarantine.id,
    quarantineReviewDigest: quarantine.digest,
    proposalId: review.proposal_id,
    quarantine: quarantineReceipt(store, review.operation_id, replayed),
    replayed,
  }
}

export async function confirmLibraryRetentionMove(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<LibraryRetentionReceipt> {
  try {
    return await applyMove(store, fresh, reviewId, input)
  } catch (error) {
    pauseLibraryRetentionIfNeeded(store)
    throw error
  }
}
async function applyMove(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<LibraryRetentionReceipt> {
  libraryRetentionAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!HEX32.test(reviewId) || !libraryRetentionSchemaExists(store))
    fail(404, 'This review is unavailable.')
  const load = () => {
    const actor = libraryRetentionAdministrator(store, fresh)
    const review =
      store.one(
        'SELECT * FROM library_retention_reviews WHERE id=? AND profile_id=? AND account_id=?',
        reviewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This review is unavailable.')
    if (review.digest !== value.digest)
      fail(409, 'This review changed. Review the current state again.')
    return review
  }
  let review = load()
  // Exact replays answer the original receipt and current state, even after
  // later decisions, retention being off or a newer policy. No effect re-runs.
  if (review.confirmed_at !== null) return receiptOf(store, review.id, true)
  const prior = quarantinePreview(store, review)
  if (prior?.confirmed_at != null) {
    const pending = quarantineRunning(store).confirms.get(review.quarantine_preview_id)
    if (pending) await pending.catch(() => {})
    settle(store, review.id, prior.operation_id)
    load()
    return receiptOf(store, review.id, true)
  }
  if (!['ready', 'attempting'].includes(review.state))
    fail(
      409,
      review.refusal
        ? `This review can no longer apply: ${review.refusal}`
        : 'This review is no longer current.',
    )
  if (review.expires_at <= now(store) && review.state === 'ready')
    fail(409, 'This review expired. Review again.')
  const snapshots = JSON.parse(review.snapshot) as Snapshot[]
  // The attempt is durable before any effect: the groups are held by it.
  store.transaction(() => {
    review = load()
    if (review.confirmed_at !== null || !['ready', 'attempting'].includes(review.state))
      fail(409, 'This review changed. Check its state.')
    if (review.state === 'ready') {
      activePolicy(store, review.policy_revision)
      const at = now(store)
      for (const s of snapshots)
        for (const fileId of s.fileIds) {
          const d = store.one(
            'SELECT kind,ref FROM library_retention_decisions WHERE policy_revision=? AND file_id=?',
            review.policy_revision,
            fileId,
          )
          if (!d || d.kind !== 'proposed' || d.ref !== review.proposal_id)
            fail(409, 'These files were already decided. Review the current state again.')
        }
      for (const s of snapshots)
        decide(store, review.policy_revision, s.fileIds, 'attempted', review.id, at)
      store.run(
        "UPDATE library_retention_reviews SET state='attempting',attempted_at=? WHERE id=? AND state='ready'",
        at,
        review.id,
      )
      audit(store, 'attempt', {
        revision: review.policy_revision,
        review: review.id,
        proposal: review.proposal_id,
        profile: review.profile_id,
      })
    }
  })
  await hooks.get(store)?.point?.('attempt-recorded')
  const wrapped = retentionFresh(
    store,
    fresh,
    {
      profile: review.profile_id,
      account: review.account_id,
      revision: review.policy_revision,
      proposal: review.proposal_id,
      review: review.id,
      preview: review.quarantine_preview_id,
    },
    snapshots,
  )
  let operation: string, replayed: boolean
  try {
    const result = await confirmLibraryAction(
      store,
      wrapped,
      'quarantine',
      review.quarantine_preview_id,
      {
        digest: review.quarantine_digest,
        acknowledge: true,
      },
    )
    operation = result.operation.id
    replayed = result.replayed
  } catch (error) {
    pauseLibraryRetentionIfNeeded(store)
    const latest = quarantinePreview(store, review)
    if (latest?.confirmed_at == null) {
      // The quarantine's claim (and its confirmation) never committed: nothing moved.
      if (error instanceof HttpError && error.status < 500)
        retire(store, review.id, 'refused', error.message)
      throw error
    }
    operation = latest.operation_id
    replayed = true
  }
  await hooks.get(store)?.point?.('effect-returned')
  settle(store, review.id, operation)
  load()
  return receiptOf(store, review.id, replayed)
}

export function libraryRetentionReview(
  store: Store,
  fresh: Fresh,
  reviewId: string,
): LibraryRetentionReviewState {
  const actor = libraryRetentionAdministrator(store, fresh)
  if (!HEX32.test(reviewId) || !libraryRetentionSchemaExists(store))
    fail(404, 'This review is unavailable.')
  const row =
    store.one(
      'SELECT * FROM library_retention_reviews WHERE id=? AND profile_id=? AND account_id=?',
      reviewId,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is unavailable.')
  // A lost reply after the quarantine committed is settled from its own receipt.
  settleReview(store, row)
  const current = store.one('SELECT * FROM library_retention_reviews WHERE id=?', row.id)!
  const result: LibraryRetentionReviewState = {
    review: reviewDto(store, current),
    state: current.state as LibraryRetentionReviewStateName,
    confirmed: current.confirmed_at !== null,
    expired: current.confirmed_at === null && current.expires_at <= now(store),
    refusal: ['refused', 'abandoned'].includes(current.state)
      ? (current.refusal ?? 'Not applied.')
      : null,
    receipt: current.confirmed_at !== null ? receiptOf(store, current.id, true) : null,
  }
  libraryRetentionAdministrator(store, fresh)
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
      "UPDATE library_retention_worker SET lease_owner=?,lease_until=? WHERE id='library'",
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
      "UPDATE library_retention_worker SET lease_until=? WHERE id='library' AND lease_owner=?",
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
          "UPDATE library_retention_worker SET lease_owner=NULL,lease_until=0 WHERE id='library' AND lease_owner=?",
          owner,
        )
      })
  } catch {
    // A busy database leaves the lease to expire; it never authorizes anyone.
  }
}
const yieldTurn = () => new Promise<void>((done) => setImmediate(done))
/** One durable proposal batch; returns how many were added and where a cap stopped it. */
function propose(
  store: Store,
  owner: string,
  policy: Policy,
  group: Snapshot[],
  pass: { id: string; proposals: Map<string, string> },
) {
  return store.transaction(() => {
    const result = (() => {
      // The actual lease, after the write-lock wait and at commit.
      leaseCheck(store, owner)
      const current = activePolicy(store, policy.revision)
      const at = now(store)
      let room = LIMITS.pendingItems - pendingCounts(store, current.revision).items
      let added = 0,
        refused = 0
      for (let i = 0; i < group.length; i++) {
        if (room <= 0) return { added, refused, stoppedAt: group[i].groupId }
        const s = group[i]
        const file = fileRow(store, s.groupId)
        const found = file
          ? inspect(store, current, file, at, { claims: true, decisions: true })
          : null
        if (
          !found ||
          found.reasons.length ||
          JSON.stringify(found.snapshot) !== JSON.stringify(s)
        ) {
          refused++
          continue
        }
        const known = pass.proposals.get(s.libraryId)
        let proposal = known
          ? store.one('SELECT * FROM library_retention_proposals WHERE id=?', known)
          : null
        if (!proposal || proposal.items >= LIMITS.proposalItems || proposal.state !== 'pending') {
          const created = id()
          store.run(
            "INSERT INTO library_retention_proposals VALUES (?,?,?,?,?,'pending',0,?)",
            created,
            current.revision,
            s.libraryId,
            pass.id,
            at,
            at,
          )
          pass.proposals.set(s.libraryId, created)
          proposal = store.one('SELECT * FROM library_retention_proposals WHERE id=?', created)!
        }
        store.run(
          "INSERT INTO library_retention_proposal_items VALUES (?,?,?,?,?,'pending',NULL,?)",
          proposal.id,
          proposal.items,
          s.groupId,
          JSON.stringify(s.fileIds),
          s.evidence,
          at,
        )
        store.run(
          'UPDATE library_retention_proposals SET items=items+1,updated_at=? WHERE id=?',
          at,
          proposal.id,
        )
        decide(store, current.revision, s.fileIds, 'proposed', proposal.id, at)
        audit(store, 'proposed', {
          revision: current.revision,
          proposal: proposal.id,
          group: s.groupId,
        })
        added++
        room--
      }
      return { added, refused, stoppedAt: null as string | null }
    })()
    // Slow inspection or writes can outlast the lease inside this transaction.
    // Roll back every proposal, decision and audit write before publication.
    leaseCheck(store, owner)
    return result
  })
}
function recordPass(
  store: Store,
  owner: string | null,
  outcome: LibraryRetentionPassOutcome,
  counts: { examined: number; proposed: number; refused: number },
  cursor: { revision: number; library: number; after: string } | null,
  nextMs: number,
) {
  try {
    store.transaction(() => {
      const w = workerRow(store),
        at = now(store)
      if (
        owner ? w.lease_owner !== owner || w.lease_until <= at : w.lease_owner && w.lease_until > at
      )
        return
      store.run(
        `UPDATE library_retention_worker SET last_pass_at=?,last_outcome=?,last_examined=?,last_proposed=?,
         last_refused=?,next_pass_at=? WHERE id='library'`,
        at,
        outcome,
        counts.examined,
        counts.proposed,
        counts.refused,
        at + nextMs,
      )
      if (cursor)
        store.run(
          "UPDATE library_retention_worker SET policy_revision=?,cursor_library=?,cursor_after=? WHERE id='library'",
          cursor.revision,
          cursor.library,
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
  cursor: { revision: number; library: number; after: string },
) {
  store.transaction(() => {
    leaseCheck(store, owner)
    store.run(
      "UPDATE library_retention_worker SET policy_revision=?,cursor_library=?,cursor_after=? WHERE id='library'",
      cursor.revision,
      cursor.library,
      cursor.after,
    )
  })
}

export type LibraryRetentionPassResult = {
  outcome: LibraryRetentionPassOutcome | 'busy'
  examined: number
  proposed: number
  refused: number
}
const HOUR = 3600000
const passes = new WeakMap<Store, Promise<LibraryRetentionPassResult>>()
/**
 * One bounded pass. Serial per process; a durable lease makes passes serial
 * across processes. Never holds a write transaction across an await.
 */
export function runLibraryRetentionPass(
  store: Store,
  options: { passMs?: number; backlogMs?: number } = {},
): Promise<LibraryRetentionPassResult> {
  const active = passes.get(store)
  if (active) return active
  const pass = runPass(store, {
    passMs: options.passMs ?? 24 * HOUR,
    backlogMs: options.backlogMs ?? 5 * 60000,
  }).finally(() => {
    passes.delete(store)
    pauseLibraryRetentionIfNeeded(store)
  })
  passes.set(store, pass)
  return pass
}
async function runPass(
  store: Store,
  timing: { passMs: number; backlogMs: number },
): Promise<LibraryRetentionPassResult> {
  const counts = { examined: 0, proposed: 0, refused: 0 }
  if (store.closed || !libraryRetentionSchemaExists(store)) return { outcome: 'off', ...counts }
  pauseLibraryRetentionIfNeeded(store)
  settleFinishedReviews(store)
  const policy = policyRow(store)
  if (policy.state !== 'active')
    return { outcome: policy.state === 'paused' ? 'paused' : 'off', ...counts }
  const libraries = parseList(policy.libraries)
  if (prerequisites(store, libraries).length) {
    recordPass(store, null, 'waiting', counts, null, HOUR)
    return { outcome: 'waiting', ...counts }
  }
  const owner = id()
  if (!acquireLease(store, owner)) return { outcome: 'busy', ...counts }
  let outcome: LibraryRetentionPassOutcome = 'more'
  let cursor = { revision: policy.revision, library: 0, after: '' }
  try {
    const w = workerRow(store)
    if (w.policy_revision === policy.revision)
      cursor = { revision: policy.revision, library: w.cursor_library, after: w.cursor_after }
    const pass = { id: id(), proposals: new Map<string, string>() }
    while (true) {
      if (store.closed) throw new Superseded()
      if (counts.examined >= LIMITS.passRows || counts.proposed >= LIMITS.proposalItems) {
        outcome = 'more'
        break
      }
      renewLease(store, owner, policy.revision)
      if (cursor.library >= libraries.length) {
        outcome = 'complete'
        cursor = { revision: policy.revision, library: 0, after: '' }
        break
      }
      const rows = store.all(
        "SELECT * FROM files WHERE library_id=? AND source='library' AND id>? ORDER BY id LIMIT ?",
        libraries[cursor.library],
        cursor.after,
        Math.min(LIMITS.chunkRows, LIMITS.passRows - counts.examined),
      )
      if (!rows.length) {
        cursor = { revision: policy.revision, library: cursor.library + 1, after: '' }
        saveCursor(store, owner, cursor)
        continue
      }
      const at = now(store)
      const sql: Inspection[] = []
      for (const r of rows) {
        counts.examined++
        const found = inspect(store, policy, r, at, { claims: true, decisions: true })
        // Each closed group is considered once, at its first catalogue file.
        if (found.group.groupId === r.id && !found.reasons.length) sql.push(found)
      }
      // Physical metadata outside any transaction; the proposal recheck follows.
      const eligible: Snapshot[] = []
      for (const found of sql) {
        const physical = await physicalReasons(store, found.group)
        if (physical.length) counts.refused++
        else eligible.push(found.snapshot)
      }
      await hooks.get(store)?.beforePublish?.()
      let stoppedAt: string | null = null
      for (let i = 0; i < eligible.length && !stoppedAt; i += LIMITS.batch) {
        let group = eligible.slice(i, i + LIMITS.batch)
        const room = LIMITS.proposalItems - counts.proposed
        if (room <= 0) {
          stoppedAt = group[0].groupId
          outcome = 'more'
          break
        }
        if (group.length > room) {
          stoppedAt = group[room].groupId
          outcome = 'more'
          group = group.slice(0, room)
        }
        const result = propose(store, owner, policy, group, pass)
        counts.proposed += result.added
        counts.refused += result.refused
        if (result.stoppedAt) {
          stoppedAt = result.stoppedAt
          outcome = 'capped'
        }
        await yieldTurn()
      }
      if (stoppedAt) {
        // Undispatched groups keep their place: resume just before the first one.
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
    pauseLibraryRetentionIfNeeded(store)
    outcome =
      policyRow(store).state === 'paused'
        ? 'paused'
        : error instanceof Superseded
          ? 'superseded'
          : 'failed'
    if (!(error instanceof LeaseLost)) recordPass(store, owner, outcome, counts, null, HOUR)
    if (outcome === 'failed' && !(error instanceof LeaseLost))
      console.error(
        'Lantern library retention pass failed:',
        error instanceof Error ? error.name : 'Unknown error',
      )
    return { outcome: error instanceof LeaseLost ? 'superseded' : outcome, ...counts }
  } finally {
    releaseLease(store, owner)
  }
}

type WorkerOptions = { startDelayMs?: number; checkMs?: number }
class LibraryRetentionWorker {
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
      if (libraryRetentionSchemaExists(this.store)) {
        const policy = policyRow(this.store)
        const due = Number(workerRow(this.store).next_pass_at)
        if (policy.state === 'active' && due <= now(this.store))
          await runLibraryRetentionPass(this.store)
        if (!this.store.closed && libraryRetentionSchemaExists(this.store)) {
          const next = Number(workerRow(this.store).next_pass_at)
          delay = Math.min(this.checkMs, Math.max(1000, next - now(this.store)))
        }
      }
    } catch (error) {
      console.error(
        'Lantern library retention check failed:',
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
const workers = new WeakMap<Store, LibraryRetentionWorker>(),
  liveWorkers = new Set<LibraryRetentionWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const worker of liveWorkers) worker.stop()
    liveWorkers.clear()
  })
/** Call from startBackgroundJobs. Creates no schema and does nothing until a policy is confirmed. */
export function startLibraryRetention(store: Store, options: WorkerOptions = {}) {
  let worker = workers.get(store)
  if (!worker) {
    worker = new LibraryRetentionWorker(store, options)
    workers.set(store, worker)
    liveWorkers.add(worker)
  }
  return worker
}
export function wakeLibraryRetention(store: Store, delay = 0) {
  workers.get(store)?.schedule(delay)
}
