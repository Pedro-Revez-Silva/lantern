/**
 * Reviewed recording media hide and recovery (docs/recording-lifecycle.md).
 *
 * Off by default. Unrestricted native server administrators only. A hide is
 * metadata only: it writes `dvr_recording_media` state `hidden` and its own
 * append-only receipts. No recording asset, track, fragment, event, trim link,
 * progress, viewing or catalogue row is moved, rewritten or removed, and no
 * filesystem work happens here at all. Hidden media stays an effective archive
 * reference (recording-media.ts): only a future, separately reviewed purge
 * could drop references. Nothing in this module purges, retains or reconciles.
 *
 * Ownership is positive: a hide or recovery holds a `lifecycle` media claim on
 * every reviewed recording scope while it commits, so live viewers (tracked or
 * legacy), captures, trims and unresolved foreign/crashed owners refuse it.
 * Absent or old progress is never treated as inactivity.
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  RECORDING_HIDE_EXPLANATION,
  RECORDING_LIFECYCLE_DISABLE_EXPLANATION,
  RECORDING_LIFECYCLE_ENABLE_EXPLANATION,
  RECORDING_LIFECYCLE_LIMITS as LIMITS,
  RECORDING_LIFECYCLE_REVIEW_MS,
  RECORDING_RECOVER_EXPLANATION,
  recordingLifecycleReasonText,
  type RecordingLifecycleItem,
  type RecordingLifecycleOperation,
  type RecordingLifecyclePolicy,
  type RecordingLifecyclePolicyReceipt,
  type RecordingLifecyclePolicyReview,
  type RecordingLifecyclePolicyState,
  type RecordingLifecycleReason,
  type RecordingLifecycleReceipt,
  type RecordingLifecycleRecording,
  type RecordingLifecycleReview,
  type RecordingLifecycleStatus,
  type RecordingMediaManagementState,
} from '../lib/recording-lifecycle.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import { requireRecordingViewerLeases } from './recording-viewers.ts'
import { acquireMediaClaim, mediaClaimConflict } from './media-claims.ts'
import { ARCHIVE_MEDIA_SCOPE, recordingMediaScope } from './archive-claims.ts'
import { recordingMediaState } from './recording-media.ts'
import { recordingPermanentlyKept } from './media-keep.ts'

export type Fresh = () => Profile
/** One uniform refusal: demo, viewers, limited or non-server administrators learn nothing more. */
export const RECORDING_LIFECYCLE_REFUSED =
  'Recording media actions require an unrestricted native server administrator.'
const TERMINAL = ['complete', 'partial', 'failed', 'cancelled', 'blocked']
const ACTIVE_TRIMS = ['queued', 'running', 'retry']
const HEX32 = /^[a-f0-9]{32}$/

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
/** The feature exists only after an administrator explicitly prepared its first review. */
export const recordingLifecycleSchemaExists = (store: Store) =>
  has(store, 'recording_lifecycle_policy')
const ready = new WeakSet<Store>()
const MEDIA_COLUMNS = ['recording_id', 'state', 'operation_id', 'revision', 'updated_at']

/** Initialize outside other transactions. An incompatible availability table is never adopted. */
export function ensureRecordingLifecycleSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Recording media actions must be initialized before this transaction.')
  const media = store.one("SELECT type FROM sqlite_master WHERE name='dvr_recording_media'")
  if (media) {
    const columns = store.all('PRAGMA table_info(dvr_recording_media)').map((c) => c.name)
    if (media.type !== 'table' || MEDIA_COLUMNS.some((c) => !columns.includes(c)))
      fail(503, 'Recording media availability uses an unsupported layout. Nothing was changed.')
  }
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_lifecycle_policy (
      id TEXT PRIMARY KEY CHECK(id='recordings'),
      state TEXT NOT NULL CHECK(state IN ('off','draining','active','paused')),
      revision INTEGER NOT NULL CHECK(revision>=0),
      profile_id TEXT, account_id TEXT, reason TEXT, updated_at INTEGER
    );
    INSERT OR IGNORE INTO recording_lifecycle_policy(id,state,revision) VALUES ('recordings','off',0);
    CREATE TABLE IF NOT EXISTS recording_lifecycle_policy_events (
      id TEXT PRIMARY KEY, revision INTEGER NOT NULL, action TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, state TEXT NOT NULL, reason TEXT, at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS recording_lifecycle_policy_events_no_update BEFORE UPDATE ON recording_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS recording_lifecycle_policy_events_no_delete BEFORE DELETE ON recording_lifecycle_policy_events
      BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;
    CREATE TABLE IF NOT EXISTS recording_lifecycle_policy_previews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('enable','disable')), revision INTEGER NOT NULL,
      digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, applied_revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS recording_lifecycle_reviews (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('hide','recover')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, from_operation_id TEXT,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, operation_id TEXT
    );
    CREATE INDEX IF NOT EXISTS recording_lifecycle_reviews_actor ON recording_lifecycle_reviews(profile_id,confirmed_at);
    CREATE TABLE IF NOT EXISTS recording_lifecycle_metadata_claims (
      claim_id TEXT PRIMARY KEY, owner TEXT NOT NULL, review_id TEXT NOT NULL,
      resources TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_lifecycle_operations (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('hide','recover')),
      review_id TEXT NOT NULL UNIQUE, from_operation_id TEXT REFERENCES recording_lifecycle_operations(id),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL, note TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_lifecycle_operation_items (
      operation_id TEXT NOT NULL REFERENCES recording_lifecycle_operations(id),
      ordinal INTEGER NOT NULL, recording_id TEXT NOT NULL REFERENCES dvr_recordings(id),
      prior_state TEXT NOT NULL, prior_operation_id TEXT, prior_revision INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('available','hidden')), revision INTEGER NOT NULL,
      PRIMARY KEY(operation_id,recording_id)
    );
    CREATE TABLE IF NOT EXISTS recording_lifecycle_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, operation_id TEXT,
      recording_id TEXT, profile_id TEXT, account_id TEXT, state TEXT, revision INTEGER
    );
    CREATE TABLE IF NOT EXISTS dvr_recording_media (
      recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
      state TEXT NOT NULL CHECK(state IN ('available','hidden','purged')),
      operation_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
      updated_at INTEGER NOT NULL
    );
  `)
    for (const table of [
      'recording_lifecycle_operations',
      'recording_lifecycle_operation_items',
      'recording_lifecycle_audit',
      'recording_lifecycle_metadata_claims',
    ])
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording lifecycle evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline by operations.ts so the offline CLI imports
 * no runtime owner module: turn actions off, forget unconfirmed decisions, keep
 * hidden media state, receipts and immutable evidence.
 */
export const RECORDING_LIFECYCLE_RESTORE_SQL = [
  'DELETE FROM recording_lifecycle_policy_previews WHERE confirmed_at IS NULL',
  'DELETE FROM recording_lifecycle_reviews WHERE confirmed_at IS NULL',
  "INSERT INTO recording_lifecycle_policy_events(id,revision,action,profile_id,account_id,state,reason,at) SELECT lower(hex(randomblob(16))),revision+1,'restored',NULL,NULL,'off','restored',CAST(strftime('%s','now') AS INTEGER)*1000 FROM recording_lifecycle_policy WHERE state<>'off'",
  "UPDATE recording_lifecycle_policy SET state='off',revision=revision+1,reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'off'",
]

// ------------------------------------------------------------- authority

function eligible(store: Store, profileId: string | null, accountId: string | null) {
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
/** Fresh, synchronous authority; call after every body, lock and wait. */
export function recordingLifecycleAdministrator(store: Store, fresh: Fresh): Profile {
  const actor = fresh()
  if (actor.ageLimit !== null) fail(403, RECORDING_LIFECYCLE_REFUSED)
  return eligible(store, actor.id, actor.accountId) ?? fail(403, RECORDING_LIFECYCLE_REFUSED)
}

// --------------------------------------------------- policy and cutover

type Cutover = { state: 'none' | 'draining' | 'complete'; failed: boolean; promise?: Promise<void> }
const cutovers = new WeakMap<Store, Cutover>()
const metadataResources = (store: Store, claim: string) =>
  store.all(
    'SELECT ordinal,scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal',
    claim,
  )
/**
 * These exact feature-owned reservations protect synchronous DB changes only;
 * they never own reads, files or child processes. A crashed/rolled-back owner
 * cannot commit after its lease is lost. Other lifecycle owners (including any
 * filesystem consumer), unknown references and changed scopes stay protective.
 */
function settleExpiredMetadataClaims(store: Store) {
  if (!has(store, 'recording_lifecycle_metadata_claims') || !has(store, 'media_claims')) return
  const pending = store.all(
    `SELECT k.* FROM recording_lifecycle_metadata_claims k JOIN media_claims c
     ON c.id=k.claim_id AND c.owner=k.owner
     WHERE c.kind='lifecycle' AND c.lease_until<=? ORDER BY k.at LIMIT 64`,
    Date.now(),
  )
  if (!pending.length) return
  const settle = () => {
    for (const known of pending) {
      if (
        !store.one(
          "SELECT 1 FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?",
          known.claim_id,
          known.owner,
          Date.now(),
        )
      )
        continue
      const actual = metadataResources(store, known.claim_id)
      if (
        actual.length < 1 ||
        actual.length > LIMITS.recordings ||
        JSON.stringify(actual) !== known.resources ||
        actual.some(
          (r) =>
            r.scope !== 'recording' ||
            !HEX32.test(r.target_id) ||
            r.library_id !== ARCHIVE_MEDIA_SCOPE.id ||
            r.device !== null ||
            r.inode !== null,
        )
      )
        continue
      store.run(
        "DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?",
        known.claim_id,
        known.owner,
        Date.now(),
      )
    }
  }
  if (store.db.isTransaction) settle()
  else store.transaction(settle)
}
const cutover = (store: Store) => {
  let value = cutovers.get(store)
  if (!value) cutovers.set(store, (value = { state: 'none', failed: false }))
  return value
}
/**
 * Sets strict recording-viewer admission synchronously, then drains known local
 * legacy readers. A drain that never settles keeps this process 'draining'; no
 * timeout is ever treated as closure.
 */
function startCutover(store: Store) {
  const value = cutover(store)
  if (value.state !== 'none') return value.promise!
  value.state = 'draining'
  value.promise = requireRecordingViewerLeases(store).then(
    () => {
      value.state = 'complete'
    },
    () => {
      value.failed = true
    },
  )
  return value.promise
}
export const recordingLifecycleCutoverState = (store: Store) => cutover(store).state

const policyRow = (store: Store) =>
  store.one("SELECT * FROM recording_lifecycle_policy WHERE id='recordings'") ??
  fail(503, 'Recording media settings are unavailable.')
function policyEvent(
  store: Store,
  revision: number,
  action: string,
  state: RecordingLifecyclePolicyState,
  actor: { id: string | null; accountId: string | null },
  reason: string | null,
) {
  store.run(
    'INSERT INTO recording_lifecycle_policy_events VALUES (?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    actor.id,
    actor.accountId,
    state,
    reason,
    Date.now(),
  )
}
function policyDto(store: Store, row: Row | null): RecordingLifecyclePolicy {
  const local = cutover(store)
  return {
    state: row?.state ?? 'off',
    revision: row?.revision ?? 0,
    changedAt: row?.updated_at ?? null,
    reason: row?.reason ?? null,
    localCutover: local.state,
    strictAdmission: local.state !== 'none',
  }
}
/** An observed authority loss belongs to one revision, even if its write fails. */
const observedPauses = new WeakMap<Store, number>()
function invalidPolicy(store: Store): Row | null {
  const row = policyRow(store)
  if (!['active', 'draining'].includes(row.state)) {
    observedPauses.delete(store)
    return null
  }
  if (
    observedPauses.get(store) === row.revision ||
    !eligible(store, row.profile_id, row.account_id)
  ) {
    observedPauses.set(store, row.revision)
    return row
  }
  observedPauses.delete(store)
  return null
}
/** Policy-only observation: no claim settlement, viewer cutover or schema creation. */
export function pauseRecordingLifecycleIfNeeded(store: Store) {
  if (store.closed || !recordingLifecycleSchemaExists(store)) return
  const row = invalidPolicy(store)
  // Persist after the refusing transaction unwinds; retain the observation if
  // that independent write fails or the administrator regains their rights.
  if (!row || store.db.isTransaction) return
  store.transaction(() => {
    const now = policyRow(store)
    if (now.revision !== row.revision || !['active', 'draining'].includes(now.state)) return
    store.run(
      "UPDATE recording_lifecycle_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='recordings'",
      now.revision + 1,
      Date.now(),
    )
    policyEvent(
      store,
      now.revision + 1,
      'paused',
      'paused',
      { id: null, accountId: null },
      'administrator-changed',
    )
  })
  if (observedPauses.get(store) === row.revision) observedPauses.delete(store)
}
/** The enabling administrator lost authority: pause, never reactivate on its own. */
function pauseIfOrphaned(store: Store) {
  // Remember loss before the metadata settlement's possible write-lock wait.
  invalidPolicy(store)
  settleExpiredMetadataClaims(store)
  pauseRecordingLifecycleIfNeeded(store)
}
function promote(store: Store, revision: number) {
  if (store.closed || cutover(store).failed || cutover(store).state !== 'complete') return
  store.transaction(() => {
    store.run(
      "UPDATE recording_lifecycle_policy SET state='active',updated_at=? WHERE id='recordings' AND state='draining' AND revision=?",
      Date.now(),
      revision,
    )
  })
}
function follow(store: Store, revision: number) {
  void startCutover(store).then(() => {
    try {
      promote(store, revision)
    } catch {
      // A busy or closed database leaves the policy 'draining'; a later read promotes it.
    }
  })
}
/** Current policy; a policy enabled elsewhere applies this process's strict admission too. */
export function recordingLifecyclePolicy(store: Store): RecordingLifecyclePolicy {
  if (!recordingLifecycleSchemaExists(store)) return policyDto(store, null)
  pauseIfOrphaned(store)
  const row = policyRow(store)
  if (['active', 'draining'].includes(row.state)) {
    const pending = cutover(store).state === 'none'
    follow(store, row.revision)
    if (!pending && row.state === 'draining') promote(store, row.revision)
  }
  return policyDto(store, policyRow(store))
}
/** Policy refusal categories for new hides (recovery does not need an enabled policy). */
function policyReasons(store: Store): RecordingLifecycleReason[] {
  if (recordingLifecycleSchemaExists(store)) invalidPolicy(store)
  settleExpiredMetadataClaims(store)
  if (!recordingLifecycleSchemaExists(store)) return ['policy-off']
  const row = policyRow(store)
  if (row.state === 'off') return ['policy-off']
  if (row.state === 'paused' || invalidPolicy(store)) return ['policy-paused']
  const local = cutover(store)
  if (local.state === 'none') follow(store, row.revision)
  if (row.state === 'draining') return ['policy-draining']
  if (local.state !== 'complete' || local.failed) return ['server-draining']
  return []
}
/** At process start, before any media opens: refuse older recording players again when enabled. */
export function applyRecordingLifecycleAtStartup(store: Store) {
  if (!recordingLifecycleSchemaExists(store)) return
  pauseIfOrphaned(store)
  const row = policyRow(store)
  if (['active', 'draining'].includes(row.state)) follow(store, row.revision)
}

const policyPreviewSchema = z
  .object({
    action: z.enum(['enable', 'disable']),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the recording media action fields.')
}
const allowedPolicy = (action: 'enable' | 'disable', state: RecordingLifecyclePolicyState) =>
  action === 'enable' ? state === 'off' || state === 'paused' : state !== 'off'
function policyReviewDto(row: Row): RecordingLifecyclePolicyReview {
  return {
    id: row.id,
    action: row.action,
    revision: row.revision,
    digest: row.digest,
    expiresAt: row.expires_at,
    explanation:
      row.action === 'enable'
        ? RECORDING_LIFECYCLE_ENABLE_EXPLANATION
        : RECORDING_LIFECYCLE_DISABLE_EXPLANATION,
  }
}
function pendingReviews(store: Store, profile: string, now: number) {
  store.run(
    'DELETE FROM recording_lifecycle_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    now,
  )
  store.run(
    'DELETE FROM recording_lifecycle_reviews WHERE confirmed_at IS NULL AND expires_at<=?',
    now,
  )
  const n =
    store.one(
      'SELECT COUNT(*) n FROM recording_lifecycle_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n +
    store.one(
      'SELECT COUNT(*) n FROM recording_lifecycle_reviews WHERE profile_id=? AND confirmed_at IS NULL',
      profile,
    )!.n
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing recording review before creating another.')
}

export function previewRecordingLifecyclePolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): RecordingLifecyclePolicyReview {
  recordingLifecycleAdministrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  ensureRecordingLifecycleSchema(store)
  pauseIfOrphaned(store)
  return store.transaction(() => {
    const actor = recordingLifecycleAdministrator(store, fresh),
      row = policyRow(store),
      now = Date.now()
    if (row.revision !== value.expectedRevision)
      fail(409, 'Recording media settings changed. Review the current state again.')
    if (!allowedPolicy(value.action, row.state))
      fail(
        409,
        value.action === 'enable'
          ? 'Recording media actions are already on.'
          : 'Recording media actions are already off.',
      )
    pendingReviews(store, actor.id, now)
    const key = id()
    store.run(
      'INSERT INTO recording_lifecycle_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      digest(JSON.stringify({ key, actor: actor.id, account: actor.accountId, ...value, at: now })),
      now,
      now + RECORDING_LIFECYCLE_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(
      store.one('SELECT * FROM recording_lifecycle_policy_previews WHERE id=?', key)!,
    )
  })
}

export async function confirmRecordingLifecyclePolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): Promise<RecordingLifecyclePolicyReceipt> {
  recordingLifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingLifecycleSchemaExists(store)) fail(404, 'This settings review is unavailable.')
  ensureRecordingLifecycleSchema(store)
  const applied = store.transaction(() => {
    // Rights are read again after the body and after the write-lock wait.
    const actor = recordingLifecycleAdministrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM recording_lifecycle_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This settings review is unavailable.')
    if (preview.digest !== value.digest)
      fail(409, 'This settings review changed. Review the current state again.')
    if (preview.confirmed_at !== null)
      return { action: preview.action, revision: preview.applied_revision, replayed: true }
    if (preview.expires_at <= Date.now()) fail(409, 'This settings review expired. Review again.')
    const row = policyRow(store)
    if (row.revision !== preview.revision || !allowedPolicy(preview.action, row.state))
      fail(409, 'Recording media settings changed after this review. Review again.')
    const revision = row.revision + 1,
      state: RecordingLifecyclePolicyState = preview.action === 'enable' ? 'draining' : 'off'
    store.run(
      "UPDATE recording_lifecycle_policy SET state=?,revision=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='recordings'",
      state,
      revision,
      actor.id,
      actor.accountId,
      preview.action,
      Date.now(),
    )
    policyEvent(store, revision, preview.action, state, actor, preview.action)
    store.run(
      'UPDATE recording_lifecycle_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
      Date.now(),
      revision,
      preview.id,
    )
    return {
      action: preview.action as 'enable' | 'disable',
      revision: revision as number,
      replayed: false,
    }
  })
  if (applied.action === 'enable' && !applied.replayed) {
    // Persisted first; strict admission starts synchronously in this same turn,
    // before any later request can open media. A bounded wait only limits this
    // reply: the policy stays 'draining' until older players actually settle.
    const drained = startCutover(store).then(() => {
      try {
        promote(store, applied.revision)
      } catch {}
    })
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      drained,
      new Promise<void>((done) => {
        timer = setTimeout(done, 2000)
      }),
    ])
    clearTimeout(timer)
  }
  const policy = recordingLifecyclePolicy(store)
  return {
    reviewId: previewId,
    digest: value.digest,
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: policy.revision !== applied.revision,
    policy,
  }
}

export function recordingLifecycleStatus(store: Store, fresh: Fresh): RecordingLifecycleStatus {
  recordingLifecycleAdministrator(store, fresh)
  const policy = recordingLifecyclePolicy(store)
  // Settling metadata reservations can wait for a competing database writer.
  recordingLifecycleAdministrator(store, fresh)
  return {
    policy,
    configured: !!store.options.recordingsRoot,
    enableExplanation: RECORDING_LIFECYCLE_ENABLE_EXPLANATION,
    disableExplanation: RECORDING_LIFECYCLE_DISABLE_EXPLANATION,
  }
}

// ------------------------------------------------------- recording facts

type MediaRow = {
  state: RecordingMediaManagementState
  operationId: string | null
  revision: number
  updatedAt: number | null
}
function mediaRow(store: Store, recording: string): MediaRow {
  let state: RecordingMediaManagementState
  try {
    state = recordingMediaState(store.db, recording)
  } catch {
    return fail(503, 'Recording media availability is unreadable. Nothing was changed.')
  }
  if (!has(store, 'dvr_recording_media'))
    return { state, operationId: null, revision: 0, updatedAt: null }
  const columns = store.all('PRAGMA table_info(dvr_recording_media)').map((c) => c.name)
  if (MEDIA_COLUMNS.some((c) => !columns.includes(c)))
    fail(503, 'Recording media availability uses an unsupported layout. Nothing was changed.')
  const row = store.one('SELECT * FROM dvr_recording_media WHERE recording_id=?', recording)
  if (!row) return { state, operationId: null, revision: 0, updatedAt: null }
  if (!Number.isSafeInteger(row.revision) || row.revision < 1)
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
/** Keeps that apply through trim ancestry and native title/episode identity. */
export function keepFingerprint(store: Store, recording: string) {
  if (!has(store, 'media_keep_current')) return digest('[]')
  const ancestry = has(store, 'dvr_edit_links')
    ? 'UNION SELECT l.source_id FROM dvr_edit_links l JOIN ancestry a ON l.recording_id=a.id'
    : ''
  const native = has(store, 'dvr_recording_episode_identity')
    ? `OR EXISTS (SELECT 1 FROM dvr_recording_episode_identity s WHERE s.recording_id=a.id
        AND ((k.scope='title' AND k.scope_id=s.title_id) OR (k.scope='episode' AND k.scope_id=s.episode_id)))`
    : ''
  const rows = store.all(
    `WITH RECURSIVE ancestry(id) AS (SELECT ? ${ancestry})
     SELECT DISTINCT k.scope,k.scope_id,k.kept,k.revision FROM ancestry a JOIN media_keep_current k
     ON (k.scope='recording' AND k.scope_id=a.id) ${native} ORDER BY k.scope,k.scope_id`,
    recording,
  )
  return digest(JSON.stringify(rows))
}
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
export function trimPending(store: Store, recording: string) {
  if (!has(store, 'dvr_edit_jobs')) return false
  return !!store.one(
    `SELECT id FROM dvr_edit_jobs WHERE (source_id=? OR copy_id=?) AND state IN (${ACTIVE_TRIMS.map(() => '?').join(',')}) LIMIT 1`,
    recording,
    recording,
    ...ACTIVE_TRIMS,
  )
}
export const storageFingerprint = (store: Store) =>
  digest(
    JSON.stringify([
      store.options.recordingsRoot ?? null,
      store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value ?? null,
    ]),
  )
/** Binding evidence for one reviewed recording; any change refuses the confirmation. */
type Evidence = {
  id: string
  title: string
  revision: number
  state: RecordingMediaManagementState
  operationId: string | null
  source: string
  keep: string
  storage: string
}
function evidence(store: Store, r: Row): Evidence {
  const media = mediaRow(store, r.id)
  const fragments = store.one(
    'SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
    r.id,
  )!
  return {
    id: r.id,
    title: String(r.title),
    revision: media.revision,
    state: media.state,
    operationId: media.operationId,
    source: digest(
      JSON.stringify([
        r.profile_id,
        r.channel_id,
        r.state,
        r.ends_at,
        r.lease_owner ?? null,
        r.master ?? null,
        r.age_rating ?? null,
        fragments.n,
        fragments.last,
      ]),
    ),
    keep: keepFingerprint(store, r.id),
    storage: storageFingerprint(store),
  }
}
export const ownHide = (store: Store, operation: string | null) =>
  !!operation &&
  has(store, 'recording_lifecycle_operations') &&
  !!store.one(
    "SELECT 1 FROM recording_lifecycle_operations WHERE id=? AND action='hide'",
    operation,
  )
function hideReasons(store: Store, r: Row, claims: boolean): RecordingLifecycleReason[] {
  const reasons: RecordingLifecycleReason[] = []
  const media = mediaRow(store, r.id)
  if (!store.options.recordingsRoot) reasons.push('storage-unconfigured')
  if (media.state === 'hidden') reasons.push('already-hidden')
  if (media.state === 'purged') reasons.push('purged')
  if (!TERMINAL.includes(r.state) || r.lease_owner) reasons.push('not-finished')
  if (r.ends_at > Date.now()) reasons.push('window-open')
  if (!hasMedia(store, r)) reasons.push('no-media')
  if (recordingPermanentlyKept(store, r.id)) reasons.push('kept')
  if (trimPending(store, r.id)) reasons.push('trim-pending')
  if (claims && mediaClaimConflict(store, 'lifecycle', [recordingMediaScope(r.id)]))
    reasons.push('in-use')
  return reasons
}
function recoverReasons(
  store: Store,
  r: Row,
  claims: boolean,
  operation?: string,
): RecordingLifecycleReason[] {
  const reasons: RecordingLifecycleReason[] = []
  const media = mediaRow(store, r.id)
  if (!store.options.recordingsRoot) reasons.push('storage-unconfigured')
  // recording-purge.ts: a restored database may name media that the live
  // archive already removed; recovery waits for explicit reconciliation.
  if (store.one("SELECT 1 FROM settings WHERE key='recording_purge_restored'"))
    reasons.push('reconcile-required')
  if (media.state === 'purged') reasons.push('purged')
  else if (media.state !== 'hidden') reasons.push('not-hidden')
  else if (!ownHide(store, media.operationId) || (operation && media.operationId !== operation))
    reasons.push('other-operation')
  if (claims && mediaClaimConflict(store, 'lifecycle', [recordingMediaScope(r.id)]))
    reasons.push('in-use')
  return reasons
}
const refusal = (action: 'hide' | 'recover', reasons: RecordingLifecycleReason[]) =>
  `${action === 'hide' ? 'This media cannot be hidden now.' : 'This media cannot be recovered now.'} ${[
    ...new Set(reasons),
  ]
    .map((r) => recordingLifecycleReasonText[r])
    .join(' ')} Nothing was changed.`

export function recordingLifecycleRecording(
  store: Store,
  fresh: Fresh,
  recording: string,
): RecordingLifecycleRecording {
  recordingLifecycleAdministrator(store, fresh)
  const r = recordingRow(store, recording)
  const media = mediaRow(store, r.id)
  const policy = policyReasons(store)
  const hide = [...policy, ...hideReasons(store, r, true)]
  const recover = recoverReasons(store, r, true)
  recordingLifecycleAdministrator(store, fresh)
  return {
    recordingId: r.id,
    title: String(r.title),
    state: media.state,
    revision: media.revision,
    operationId: media.operationId,
    changedAt: media.updatedAt,
    kept: recordingPermanentlyKept(store, r.id),
    canHide: !hide.length,
    hideReasons: hide,
    canRecover: !recover.length,
    recoverReasons: recover,
  }
}

// --------------------------------------------------------------- reviews

const itemSchema = z
  .object({
    id: z.string().regex(HEX32),
    revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
const items = z.array(itemSchema).min(1).max(LIMITS.recordings)
const hidePreviewSchema = z.object({ items, note: z.string().max(LIMITS.note).optional() }).strict()
const recoverPreviewSchema = z
  .object({
    operationId: z.string().regex(HEX32),
    items,
    note: z.string().max(LIMITS.note).optional(),
  })
  .strict()

function reviewDto(row: Row): RecordingLifecycleReview {
  const snapshot = JSON.parse(row.snapshot) as Evidence[]
  return {
    id: row.id,
    action: row.action,
    operationId: row.from_operation_id ?? null,
    digest: row.digest,
    expiresAt: row.expires_at,
    items: snapshot.map((e): RecordingLifecycleItem => ({
      recordingId: e.id,
      title: e.title,
      revision: e.revision,
    })),
    note: row.note,
    explanation: row.action === 'hide' ? RECORDING_HIDE_EXPLANATION : RECORDING_RECOVER_EXPLANATION,
  }
}

function preview(
  store: Store,
  fresh: Fresh,
  action: 'hide' | 'recover',
  value: { items: { id: string; revision: number }[]; note?: string; operationId?: string },
): RecordingLifecycleReview {
  if (new Set(value.items.map((i) => i.id)).size !== value.items.length)
    fail(400, 'Choose each recording only once.')
  const note = (value.note ?? '').trim()
  return store.transaction(() => {
    const actor = recordingLifecycleAdministrator(store, fresh),
      now = Date.now()
    if (action === 'hide') {
      const policy = policyReasons(store)
      if (policy.length) fail(409, refusal('hide', policy))
    }
    const snapshot: Evidence[] = []
    for (const item of value.items) {
      const r = recordingRow(store, item.id)
      const current = evidence(store, r)
      if (current.revision !== item.revision)
        fail(409, 'This recording’s media state changed. Review the current state again.')
      const reasons =
        action === 'hide'
          ? hideReasons(store, r, true)
          : recoverReasons(store, r, true, value.operationId)
      if (reasons.length) fail(409, refusal(action, reasons))
      snapshot.push(current)
    }
    pendingReviews(store, actor.id, now)
    const key = id(),
      serial = JSON.stringify(snapshot)
    store.run(
      'INSERT INTO recording_lifecycle_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      key,
      action,
      actor.id,
      actor.accountId,
      value.operationId ?? null,
      serial,
      digest(
        JSON.stringify({
          key,
          action,
          actor: actor.id,
          account: actor.accountId,
          operation: value.operationId ?? null,
          snapshot: serial,
          note,
          at: now,
        }),
      ),
      note,
      now,
      now + RECORDING_LIFECYCLE_REVIEW_MS,
      null,
      null,
    )
    return reviewDto(store.one('SELECT * FROM recording_lifecycle_reviews WHERE id=?', key)!)
  })
}

export function previewRecordingHide(store: Store, fresh: Fresh, input: unknown) {
  recordingLifecycleAdministrator(store, fresh)
  const value = parse(hidePreviewSchema, input)
  if (!recordingLifecycleSchemaExists(store)) fail(409, refusal('hide', ['policy-off']))
  ensureRecordingLifecycleSchema(store)
  pauseIfOrphaned(store)
  return preview(store, fresh, 'hide', value)
}

export function previewRecordingRecovery(store: Store, fresh: Fresh, input: unknown) {
  recordingLifecycleAdministrator(store, fresh)
  const value = parse(recoverPreviewSchema, input)
  if (!recordingLifecycleSchemaExists(store)) fail(404, 'This operation is unavailable.')
  ensureRecordingLifecycleSchema(store)
  if (!ownHide(store, value.operationId)) fail(404, 'This operation is unavailable.')
  return preview(store, fresh, 'recover', value)
}

/** Thrown inside a transaction when the exact confirmation already committed. */
class Replay extends Error {
  readonly operation: string
  constructor(operation: string) {
    super('replay')
    this.operation = operation
  }
}

export async function confirmRecordingReview(
  store: Store,
  fresh: Fresh,
  action: 'hide' | 'recover',
  reviewId: string,
  input: unknown,
): Promise<RecordingLifecycleReceipt> {
  recordingLifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingLifecycleSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingLifecycleSchema(store)
  pauseIfOrphaned(store)
  const load = () => {
    const actor = recordingLifecycleAdministrator(store, fresh)
    const review =
      store.one(
        'SELECT * FROM recording_lifecycle_reviews WHERE id=? AND action=? AND profile_id=? AND account_id=?',
        reviewId,
        action,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This review is unavailable.')
    if (review.digest !== value.digest)
      fail(409, 'This review changed. Review the current state again.')
    return { actor, review }
  }
  const first = load().review
  if (first.confirmed_at !== null) return receipt(store, first.operation_id, true)
  const reviewed = JSON.parse(first.snapshot) as Evidence[]
  /** Fresh rights, policy, expiry and exact evidence. Synchronous; no filesystem work. */
  const fence = (claimed: boolean) => {
    const { actor, review } = load()
    if (review.confirmed_at !== null) throw new Replay(review.operation_id)
    if (review.expires_at <= Date.now()) fail(409, 'This review expired. Review again.')
    if (action === 'hide') {
      const policy = policyReasons(store)
      if (policy.length) fail(409, refusal('hide', policy))
    }
    for (const item of reviewed) {
      const r = recordingRow(store, item.id)
      // Inside the claim our own lifecycle owner is the conflict check already made.
      const reasons =
        action === 'hide'
          ? hideReasons(store, r, !claimed)
          : recoverReasons(store, r, !claimed, review.from_operation_id)
      if (reasons.length) fail(409, refusal(action, reasons))
      if (JSON.stringify(evidence(store, r)) !== JSON.stringify(item))
        fail(409, 'This recording, its protection or its storage changed. Review again.')
    }
    return actor
  }
  let claim: ReturnType<typeof acquireMediaClaim>
  try {
    claim = acquireMediaClaim(
      store,
      'lifecycle',
      reviewed.map((e) => recordingMediaScope(e.id)),
      30000,
      {
        beforeAcquire: () => {
          fence(false)
        },
        acquired: (reference) => {
          store.run(
            'INSERT INTO recording_lifecycle_metadata_claims VALUES (?,?,?,?,?)',
            reference.id,
            reference.owner,
            reviewId,
            JSON.stringify(metadataResources(store, reference.id)),
            Date.now(),
          )
        },
      },
    )
  } catch (error) {
    if (error instanceof Replay) return receipt(store, error.operation, true)
    // A concurrent identical confirmation may hold the claim and then commit.
    const latest = store.one(
      'SELECT confirmed_at,operation_id FROM recording_lifecycle_reviews WHERE id=?',
      reviewId,
    )
    if (latest?.confirmed_at != null && error instanceof HttpError && error.status === 409) {
      load()
      return receipt(store, latest.operation_id, true)
    }
    throw error
  }
  try {
    const operation = store.transaction(() => {
      claim.check()
      const actor = fence(true)
      const key = id(),
        now = Date.now()
      store.run(
        'INSERT INTO recording_lifecycle_operations VALUES (?,?,?,?,?,?,?,?)',
        key,
        action,
        reviewId,
        first.from_operation_id ?? null,
        actor.id,
        actor.accountId,
        first.note,
        now,
      )
      reviewed.forEach((item, ordinal) => {
        const prior = mediaRow(store, item.id),
          revision = prior.revision + 1,
          state = action === 'hide' ? 'hidden' : 'available'
        const changed =
          action === 'hide'
            ? store.run(
                `INSERT INTO dvr_recording_media(recording_id,state,operation_id,revision,updated_at)
                 VALUES (?,'hidden',?,?,?) ON CONFLICT(recording_id) DO UPDATE
                 SET state='hidden',operation_id=excluded.operation_id,revision=excluded.revision,updated_at=excluded.updated_at
                 WHERE dvr_recording_media.revision=? AND dvr_recording_media.state='available'`,
                item.id,
                key,
                revision,
                now,
                prior.revision,
              ).changes
            : store.run(
                `UPDATE dvr_recording_media SET state='available',operation_id=?,revision=?,updated_at=?
                 WHERE recording_id=? AND state='hidden' AND operation_id=? AND revision=?`,
                key,
                revision,
                now,
                item.id,
                first.from_operation_id,
                prior.revision,
              ).changes
        if (changed !== 1) fail(409, 'This recording changed. Review again. Nothing was changed.')
        store.run(
          'INSERT INTO recording_lifecycle_operation_items VALUES (?,?,?,?,?,?,?,?)',
          key,
          ordinal,
          item.id,
          prior.state,
          prior.operationId,
          prior.revision,
          state,
          revision,
        )
        store.run(
          'INSERT INTO recording_lifecycle_audit VALUES (?,?,?,?,?,?,?,?,?)',
          id(),
          now,
          action === 'hide' ? 'hidden' : 'recovered',
          key,
          item.id,
          actor.id,
          actor.accountId,
          state,
          revision,
        )
      })
      store.run(
        'UPDATE recording_lifecycle_reviews SET confirmed_at=?,operation_id=? WHERE id=? AND confirmed_at IS NULL',
        now,
        key,
        reviewId,
      )
      // Release under the same write lock as the availability decision. There
      // is no asynchronous I/O behind this metadata-only reservation.
      if (!claim.release())
        fail(503, 'Recording media protection could not be released. The change was not applied.')
      return key
    })
    return receipt(store, operation, false)
  } catch (error) {
    if (error instanceof Replay) return receipt(store, error.operation, true)
    throw error
  } finally {
    // On rollback, the exact acquired reference remains recorded. Only an
    // expired, matching metadata-only owner can be settled on a later visit.
    claim.release()
  }
}

// ------------------------------------------------------------ operations

function operationDto(store: Store, row: Row): RecordingLifecycleOperation {
  const items = store
    .all(
      `SELECT i.*,r.title FROM recording_lifecycle_operation_items i JOIN dvr_recordings r ON r.id=i.recording_id
       WHERE i.operation_id=? ORDER BY i.ordinal`,
      row.id,
    )
    .map((item) => {
      const now = mediaRow(store, item.recording_id)
      return {
        recordingId: item.recording_id,
        title: String(item.title),
        applied: item.state,
        current: now.state,
        superseded: now.operationId !== row.id || now.revision !== item.revision,
      }
    })
  return {
    id: row.id,
    action: row.action,
    fromOperationId: row.from_operation_id ?? null,
    createdAt: row.created_at,
    note: row.note,
    items,
    superseded: items.some((i) => i.superseded),
  }
}
function receipt(store: Store, operation: string, replayed: boolean): RecordingLifecycleReceipt {
  const row =
    store.one('SELECT * FROM recording_lifecycle_operations WHERE id=?', operation) ??
    fail(503, 'This receipt is unavailable.')
  const review =
    store.one('SELECT digest FROM recording_lifecycle_reviews WHERE id=?', row.review_id) ??
    fail(503, 'This receipt is unavailable.')
  return {
    reviewId: row.review_id,
    digest: review.digest,
    operation: operationDto(store, row),
    replayed,
  }
}
export function recordingLifecycleOperation(
  store: Store,
  fresh: Fresh,
  operation: string,
): RecordingLifecycleOperation {
  recordingLifecycleAdministrator(store, fresh)
  if (!HEX32.test(operation) || !has(store, 'recording_lifecycle_operations'))
    fail(404, 'This operation is unavailable.')
  const row =
    store.one('SELECT * FROM recording_lifecycle_operations WHERE id=?', operation) ??
    fail(404, 'This operation is unavailable.')
  return operationDto(store, row)
}
