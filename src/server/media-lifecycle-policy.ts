/**
 * Reviewed, persistent enablement of library lifecycle actions
 * (docs/library-quarantine.md). Off by default. Enabling applies the internal
 * strict-admission cutover for VOD and recording players in this process; the
 * cutover is never exposed as an HTTP or environment switch and is never proof
 * that other processes or crashed owners are quiescent. Strict admission stays
 * in memory until restart, even after the policy is turned off or paused.
 */
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  DISABLE_EXPLANATION,
  ENABLE_EXPLANATION,
  QUARANTINE_LIMITS,
  QUARANTINE_REVIEW_MS,
  type LifecyclePolicy,
  type LifecyclePolicyReceipt,
  type LifecyclePolicyReview,
  type LifecyclePolicyState,
} from '../lib/media-quarantine.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import { requireVodSourceOwnership } from './vod-ownership.ts'
import { requireRecordingViewerLeases } from './recording-viewers.ts'
import { ensureQuarantineSchema, quarantineSchemaExists } from './media-quarantine-state.ts'

export type Fresh = () => Profile
/** One uniform refusal: demo, viewers, limited or non-server administrators learn nothing more. */
export const LIFECYCLE_REFUSED =
  'Library recovery actions require an unrestricted native server administrator.'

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
/** Fresh, synchronous authority; call after every body, lock or filesystem wait. */
export function lifecycleAdministrator(store: Store, fresh: Fresh): Profile {
  const actor = fresh()
  if (actor.ageLimit !== null) fail(403, LIFECYCLE_REFUSED)
  return eligible(store, actor.id, actor.accountId) ?? fail(403, LIFECYCLE_REFUSED)
}

type Cutover = { state: 'none' | 'draining' | 'complete'; failed: boolean; promise?: Promise<void> }
const cutovers = new WeakMap<Store, Cutover>()
const cutover = (store: Store) => {
  let value = cutovers.get(store)
  if (!value) cutovers.set(store, (value = { state: 'none', failed: false }))
  return value
}
/**
 * Both primitives set strict admission synchronously before they drain known
 * local untracked work. A drain that never settles keeps this process
 * 'draining'; a timeout is never treated as closure.
 */
function startCutover(store: Store) {
  const value = cutover(store)
  if (value.state !== 'none') return value.promise!
  value.state = 'draining'
  const work = Promise.all([requireVodSourceOwnership(store), requireRecordingViewerLeases(store)])
  value.promise = work.then(
    () => {
      value.state = 'complete'
    },
    () => {
      value.failed = true
    },
  )
  return value.promise
}
export const lifecycleCutoverState = (store: Store) => cutover(store).state

const policyRow = (store: Store) =>
  store.one("SELECT * FROM media_lifecycle_policy WHERE id='library'") ??
  fail(503, 'Library recovery settings are unavailable.')
function event(
  store: Store,
  revision: number,
  action: string,
  state: LifecyclePolicyState,
  actor: { id: string | null; accountId: string | null },
  reason: string | null,
) {
  store.run(
    'INSERT INTO media_lifecycle_policy_events VALUES (?,?,?,?,?,?,?,?)',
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
function dto(store: Store, row: Row): LifecyclePolicy {
  const local = cutover(store)
  return {
    state: row.state,
    revision: row.revision,
    changedAt: row.updated_at ?? null,
    reason: row.reason ?? null,
    localCutover: local.state,
    strictAdmission: local.state !== 'none',
  }
}
/** The enabling administrator lost authority: pause, never reactivate on its own. */
function pauseIfOrphaned(store: Store) {
  const row = policyRow(store)
  if (
    !['active', 'draining'].includes(row.state) ||
    eligible(store, row.profile_id, row.account_id)
  )
    return
  store.transaction(() => {
    const now = policyRow(store)
    if (now.revision !== row.revision || !['active', 'draining'].includes(now.state)) return
    store.run(
      "UPDATE media_lifecycle_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='library'",
      now.revision + 1,
      Date.now(),
    )
    event(
      store,
      now.revision + 1,
      'paused',
      'paused',
      { id: null, accountId: null },
      'administrator-changed',
    )
  })
}
function promote(store: Store, revision: number) {
  if (!cutover(store).failed && cutover(store).state === 'complete')
    store.transaction(() => {
      store.run(
        "UPDATE media_lifecycle_policy SET state='active',updated_at=? WHERE id='library' AND state='draining' AND revision=?",
        Date.now(),
        revision,
      )
    })
}
/** Current policy; a lazily detected enablement applies this process's cutover too. */
export function lifecyclePolicy(store: Store): LifecyclePolicy {
  ensureQuarantineSchema(store)
  pauseIfOrphaned(store)
  const row = policyRow(store)
  if (['active', 'draining'].includes(row.state)) {
    const pending = cutover(store).state === 'none'
    void startCutover(store).then(() => {
      if (!store.closed) promote(store, row.revision)
    })
    if (!pending && row.state === 'draining') promote(store, row.revision)
  }
  return dto(store, policyRow(store))
}
/** Synchronous guard for new quarantine effects (not recovery or reconciliation). */
export function requireLifecycleActive(store: Store) {
  const row = policyRow(store)
  if (row.state !== 'active')
    fail(
      409,
      row.state === 'draining'
        ? 'Library recovery actions are still stopping older players. Try again shortly.'
        : 'Library recovery actions are off. Review turning them on first.',
    )
  if (!eligible(store, row.profile_id, row.account_id))
    fail(409, 'Library recovery actions are paused because their administrator changed.')
  const local = cutover(store)
  if (local.state === 'none')
    // Enabled elsewhere (another process sharing the database): start this
    // process's own strict admission now; actions wait until it has drained.
    void startCutover(store).then(() => {
      if (!store.closed) promote(store, row.revision)
    })
  if (local.state !== 'complete' || local.failed)
    fail(503, 'This server is still stopping older players. Try again shortly.')
}
/** At process start, before any media opens: refuse older players again when enabled. */
export function applyLifecyclePolicyAtStartup(store: Store) {
  if (!quarantineSchemaExists(store)) return
  pauseIfOrphaned(store)
  const row = policyRow(store)
  if (!['active', 'draining'].includes(row.state)) return
  void startCutover(store).then(() => {
    if (!store.closed) promote(store, row.revision)
  })
}

const previewSchema = z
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
  return result.success ? result.data : fail(400, 'Check the library recovery settings fields.')
}
const allowed = (action: 'enable' | 'disable', state: LifecyclePolicyState) =>
  action === 'enable' ? state === 'off' || state === 'paused' : state !== 'off'
function reviewDto(row: Row): LifecyclePolicyReview {
  return {
    id: row.id,
    action: row.action,
    revision: row.revision,
    digest: row.digest,
    expiresAt: row.expires_at,
    explanation: row.action === 'enable' ? ENABLE_EXPLANATION : DISABLE_EXPLANATION,
  }
}

export function previewLifecyclePolicy(
  store: Store,
  fresh: Fresh,
  input: unknown,
): LifecyclePolicyReview {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(previewSchema, input)
  pauseIfOrphaned(store)
  return store.transaction(() => {
    const actor = lifecycleAdministrator(store, fresh),
      row = policyRow(store),
      now = Date.now()
    if (row.revision !== value.expectedRevision)
      fail(409, 'Library recovery settings changed. Review the current state again.')
    if (!allowed(value.action, row.state))
      fail(
        409,
        value.action === 'enable'
          ? 'Library recovery actions are already on.'
          : 'Library recovery actions are already off.',
      )
    store.run(
      'DELETE FROM media_lifecycle_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
      now,
    )
    if (
      store.one(
        'SELECT COUNT(*) n FROM media_lifecycle_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
        actor.id,
      )!.n >= QUARANTINE_LIMITS.previewsPerProfile
    )
      fail(429, 'Finish or wait for an existing settings review before creating another.')
    const key = id()
    store.run(
      'INSERT INTO media_lifecycle_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      digest(JSON.stringify({ key, actor: actor.id, account: actor.accountId, ...value, at: now })),
      now,
      now + QUARANTINE_REVIEW_MS,
      null,
      null,
    )
    return reviewDto(store.one('SELECT * FROM media_lifecycle_policy_previews WHERE id=?', key)!)
  })
}

export async function confirmLifecyclePolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): Promise<LifecyclePolicyReceipt> {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  const applied = store.transaction(() => {
    // Rights are read again after the body and the write-lock wait.
    const actor = lifecycleAdministrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM media_lifecycle_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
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
    if (row.revision !== preview.revision || !allowed(preview.action, row.state))
      fail(409, 'Library recovery settings changed after this review. Review again.')
    const revision = row.revision + 1,
      state: LifecyclePolicyState = preview.action === 'enable' ? 'draining' : 'off'
    store.run(
      "UPDATE media_lifecycle_policy SET state=?,revision=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='library'",
      state,
      revision,
      actor.id,
      actor.accountId,
      preview.action,
      Date.now(),
    )
    event(store, revision, preview.action, state, actor, preview.action)
    store.run(
      'UPDATE media_lifecycle_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
      Date.now(),
      revision,
      preview.id,
    )
    return { action: preview.action, revision, replayed: false }
  })
  if (applied.action === 'enable' && !applied.replayed) {
    // Strict admission first, then local untracked players drain. A bounded
    // wait only limits this reply: it never stands in for closure, and the
    // policy stays 'draining' until the drain actually settles.
    const drained = startCutover(store).then(() => {
      if (!store.closed) promote(store, applied.revision)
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
  const policy = lifecyclePolicy(store)
  return {
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: policy.revision !== applied.revision,
    policy,
  }
}
