/**
 * Reviewed tuner reservation and recording-first policy (docs/dvr-tuner-policy.md).
 *
 * Default `share` keeps the original first-come, first-served behaviour. A
 * native server administrator may review and confirm `reserve` (refuse a new
 * independent live channel that would delay an eligible imminent recording) or
 * `preempt` (the same, and a due DB-leased capture may stop live-only channels;
 * never another recording). Reading, reviewing or confirming the policy never
 * opens a provider, scans, stops a viewer or writes recordings/history.
 *
 * Decisions use the pure core in dvr-tuner-planning.ts over fresh, bounded,
 * provider-free facts. tv.ts supplies the runtime source facts (`TunerRuntime`)
 * so this module never imports the live/DVR servers.
 */
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import type { PlannedCapture } from '../lib/dvr-plan.ts'
import {
  TUNER_POLICY_LIMITS as LIMITS,
  type TunerPolicyConfirmation,
  type TunerPolicyDisable,
  type TunerPolicyImpact,
  type TunerPolicyMode,
  type TunerPolicyPreview,
  type TunerPolicyState,
  type TunerPolicyStatus,
  type TunerPolicyVisibility,
} from '../lib/dvr-tuner-policy.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { profileDto, requireManager } from './domain.ts'
import { captureGuidePolicyProblem } from './guide-evidence.ts'
import { captureEpisodeIdentityProblem } from './episode-identity.ts'
import { reserveForCaptures, TUNER_POLICY_PLAN_LIMITS } from './dvr-tuner-planning.ts'
import {
  peekLiveManager,
  liveTunerLimit,
  type LiveIdentity,
  type LiveManager,
} from './tv-sessions.ts'
import { tunerGroupState } from './tv-tuner-groups.ts'

// ------------------------------------------------------------------- schema

const schema = `
  CREATE TABLE IF NOT EXISTS dvr_tuner_policy (
    id INTEGER PRIMARY KEY CHECK (id=1),
    state TEXT NOT NULL DEFAULT 'off' CHECK (state IN ('off','on','paused')),
    mode TEXT NOT NULL DEFAULT 'share' CHECK (mode IN ('share','reserve','preempt')),
    lead_seconds INTEGER NOT NULL DEFAULT ${LIMITS.leadSeconds.default},
    actor_id TEXT, actor_account_id TEXT,
    revision INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    confirmed_at INTEGER, updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS dvr_tuner_policy_previews (
    id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    mode TEXT NOT NULL, lead_seconds INTEGER NOT NULL,
    base_revision INTEGER NOT NULL, change INTEGER NOT NULL DEFAULT 0, digest TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    confirmed_at INTEGER, confirmed_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS dvr_tuner_policy_previews_profile ON dvr_tuner_policy_previews(profile_id,created_at);
  CREATE TABLE IF NOT EXISTS dvr_tuner_policy_audit (
    id TEXT PRIMARY KEY, at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('confirmed','disabled','paused','restored')),
    base_revision INTEGER NOT NULL, revision INTEGER NOT NULL,
    mode TEXT NOT NULL, lead_seconds INTEGER NOT NULL, actor_id TEXT
  );
  CREATE INDEX IF NOT EXISTS dvr_tuner_policy_audit_base ON dvr_tuner_policy_audit(kind,base_revision);
`
const ensured = new WeakSet<Store>()
/** Idempotent; creates side tables only. Never changes existing rows. */
export function ensureTunerPolicySchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(schema)
  ensured.add(store)
}

/**
 * Reference for the restore contract. `src/server/operations.ts` is a standalone
 * CLI and repeats these exact statements inline; tests keep both equivalent.
 * Confirmed receipts (previews) and the audit trail are kept.
 */
export const TUNER_POLICY_RESTORE_SQL = {
  audit:
    "INSERT INTO dvr_tuner_policy_audit (id,at,kind,base_revision,revision,mode,lead_seconds,actor_id) SELECT lower(hex(randomblob(16))),?,'restored',revision,revision+1,mode,lead_seconds,NULL FROM dvr_tuner_policy WHERE id=1 AND state<>'off'",
  policy:
    "UPDATE dvr_tuner_policy SET state='off',mode='share',actor_id=NULL,actor_account_id=NULL,revision=revision+1,message='Restored from backup; review and confirm the tuner policy again.',updated_at=? WHERE id=1 AND state<>'off'",
  previews: 'DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL',
} as const
/** Call inside restoreBackup's transaction. Old backups without these tables are unaffected. */
export function disableRestoredTunerPolicy(db: DatabaseSync, now = Date.now()) {
  const has = (name: string) =>
    !!db.prepare('SELECT name FROM sqlite_master WHERE name=?').get(name)
  if (has('dvr_tuner_policy')) {
    if (has('dvr_tuner_policy_audit')) db.prepare(TUNER_POLICY_RESTORE_SQL.audit).run(now)
    db.prepare(TUNER_POLICY_RESTORE_SQL.policy).run(now)
  }
  if (has('dvr_tuner_policy_previews')) db.prepare(TUNER_POLICY_RESTORE_SQL.previews).run()
}

// --------------------------------------------------------------- validation

const proposalSchema = z
  .object({
    mode: z.enum(['reserve', 'preempt']),
    leadSeconds: z.number().int().min(LIMITS.leadSeconds.min).max(LIMITS.leadSeconds.max),
    expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const disableSchema = z
  .object({ expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
  .strict()
const previewIdPattern = /^[a-f0-9]{32}$/
const proposalMessage = `Choose a tuner policy and a lead time from ${LIMITS.leadSeconds.min} to ${LIMITS.leadSeconds.max} seconds (whole seconds).`
function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input)
  return result.success ? result.data : fail(400, message)
}

// ---------------------------------------------------------------- authority

/** A fresh native server administrator; the public demo household is always refused. */
function requireAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage the tuner policy. Use a native administrator.')
  requireManager(store, profile, true)
}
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
  state: TunerPolicyState
  mode: TunerPolicyMode
  leadSeconds: number
  actorId: string | null
  actorAccountId: string | null
  revision: number
  message: string
  confirmedAt: number | null
}
function readPolicy(store: Store): Policy {
  ensureTunerPolicySchema(store)
  const row = store.one('SELECT * FROM dvr_tuner_policy WHERE id=1')
  const state = (['on', 'paused'].includes(row?.state) ? row!.state : 'off') as TunerPolicyState
  const mode = (
    state !== 'off' && ['reserve', 'preempt'].includes(row?.mode) ? row!.mode : 'share'
  ) as TunerPolicyMode
  const lead = row?.lead_seconds
  return {
    state,
    mode,
    leadSeconds:
      Number.isInteger(lead) && lead >= LIMITS.leadSeconds.min && lead <= LIMITS.leadSeconds.max
        ? lead
        : LIMITS.leadSeconds.default,
    actorId: row?.actor_id ?? null,
    actorAccountId: row?.actor_account_id ?? null,
    revision: row?.revision ?? 0,
    message: row?.message ?? '',
    confirmedAt: row?.confirmed_at ?? null,
  }
}
function audit(
  store: Store,
  kind: 'confirmed' | 'disabled' | 'paused',
  base: number,
  revision: number,
  mode: TunerPolicyMode,
  lead: number,
  actor: string | null,
  now: number,
) {
  store.run(
    'INSERT INTO dvr_tuner_policy_audit (id,at,kind,base_revision,revision,mode,lead_seconds,actor_id) VALUES (?,?,?,?,?,?,?,?)',
    id(),
    now,
    kind,
    base,
    revision,
    mode,
    lead,
    actor,
  )
  // Bounded audit: the latest 500 decisions are kept.
  store.run(
    'DELETE FROM dvr_tuner_policy_audit WHERE id NOT IN (SELECT id FROM dvr_tuner_policy_audit ORDER BY at DESC,rowid DESC LIMIT 500)',
  )
}
const pausedMessage =
  'Paused because the administrator who confirmed it can no longer manage this server. Recordings and live TV share tuners first come, first served. Review and confirm again to resume.'

/**
 * Effective policy. An `on` policy whose confirming administrator was
 * disabled or demoted is paused (persisted, unless `persist` is false); a
 * paused policy never resumes silently when rights return.
 */
export function effectiveTunerPolicy(store: Store, persist = true) {
  const current = readPolicy(store)
  if (current.state === 'on' && !actorIsLive(store, current.actorId, current.actorAccountId)) {
    if (persist) {
      const now = Date.now()
      const write = () => {
        const changed = store.run(
          "UPDATE dvr_tuner_policy SET state='paused',revision=revision+1,message=?,updated_at=? WHERE id=1 AND state='on' AND revision=?",
          pausedMessage,
          now,
          current.revision,
        )
        if (changed.changes) {
          audit(
            store,
            'paused',
            current.revision,
            current.revision + 1,
            current.mode,
            current.leadSeconds,
            null,
            now,
          )
          store.run('DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL')
        }
      }
      if (store.db.isTransaction) write()
      else store.transaction(write)
    }
    return { ...current, state: 'paused' as const, mode: 'share' as const, effective: false }
  }
  return {
    ...current,
    mode: current.state === 'on' ? current.mode : ('share' as const),
    effective: current.state === 'on',
  }
}
/** Current effective mode for admission decisions (persists a pause). */
export function tunerPolicyMode(store: Store): TunerPolicyMode {
  return effectiveTunerPolicy(store).mode
}
/** Safe policy visibility for viewers' forecasts. Never writes. */
export function tunerPolicyVisibility(store: Store): TunerPolicyVisibility {
  const p = effectiveTunerPolicy(store, false)
  return { mode: p.mode, state: p.state, leadSeconds: p.leadSeconds }
}
/** DVR worker heartbeat: persist a pause promptly after authority is lost. */
export function checkTunerPolicyAuthority(store: Store) {
  try {
    effectiveTunerPolicy(store)
  } catch {
    /* A busy database is retried on the next tick. */
  }
}

// ------------------------------------------------------------- eligibility

/**
 * Provider-free runtime facts from tv.ts. `capture` returns the actual live
 * identity (the manager's channelSourceKey and server group) a capture would
 * claim, or null when its configuration binding is stale, the source is not
 * loaded, the channel is absent or the owner may not watch it now.
 */
export type TunerRuntime = {
  capture: (
    row: Row,
    owner: Profile,
    due: boolean,
  ) => { sourceKey: string; group: string | null } | null
}
/** Bound of the fresh capture set. More is treated as incomplete, never unconstrained. */
export const TUNER_POLICY_CAPTURE_LIMIT = 256
function recordingOwner(store: Store, profileId: string) {
  const r = store.one(
    'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record,a.disabled account_disabled FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
    profileId,
  )
  if (!r || r.disabled || r.account_disabled || r.account_id === 'demo-household') return null
  const p = profileDto(r)
  return p.canRecord ? p : null
}
/**
 * Fresh, bounded, global set of captures relevant to the next `leadSeconds`:
 * running captures (protected) and due/imminent scheduled ones whose owner,
 * permission, access, source binding, guide new-only and native-episode gates
 * currently pass. Ineligible captures reserve nothing. Null: incomplete.
 * Reads only; never fetches a provider or writes.
 */
export function eligibleTunerCaptures(
  store: Store,
  runtime: TunerRuntime,
  now: number,
  leadSeconds: number,
): PlannedCapture[] | null {
  // The worker cannot run without an archive. Leftover schedule rows must not
  // reserve live headroom when recording has been disabled by configuration.
  if (!store.options.recordingsRoot) return []
  const horizon = now + leadSeconds * 1000
  const rows = store.all(
    `SELECT * FROM dvr_recordings WHERE ends_at>? AND (state='recording' OR (state='scheduled' AND MAX(starts_at,retry_at)<=?))
     ORDER BY priority DESC,starts_at,created_at,id LIMIT ?`,
    now,
    horizon,
    TUNER_POLICY_CAPTURE_LIMIT + 1,
  )
  if (rows.length > TUNER_POLICY_CAPTURE_LIMIT) return null
  const captures: PlannedCapture[] = []
  for (const row of rows) {
    const active = row.state === 'recording' && row.lease_until >= now
    const owner = recordingOwner(store, row.profile_id)
    if (!owner) continue
    const startsAt = active ? row.starts_at : Math.max(row.starts_at, row.retry_at ?? 0)
    const due = active || startsAt <= now
    let facts: ReturnType<TunerRuntime['capture']>
    try {
      facts = runtime.capture(row, owner, due)
      if (!facts) continue
      if (!active) {
        if (captureGuidePolicyProblem(store, row)) continue
        if (captureEpisodeIdentityProblem(store, row, owner)) continue
      }
    } catch {
      continue
    }
    captures.push({
      id: row.id,
      channelId: row.channel_id,
      sourceKey: facts.sourceKey,
      startsAt,
      // The worker keeps a capture running until 8 s after its saved end.
      endsAt: row.ends_at + (active ? 8000 : 0),
      createdAt: row.created_at,
      priority: row.priority,
      active,
      group: facts.group,
    })
  }
  return captures.length > TUNER_POLICY_PLAN_LIMITS.captures ? null : captures
}

export const reservationRefusal =
  'A scheduled recording starting soon needs the free tuner, so this channel can’t start now. Watch a channel that is already playing, or try again after the recording starts.'
export const incompleteRefusal =
  'Lantern could not check upcoming recordings, so new live channels are paused by the tuner policy. Watch a channel that is already playing, or ask an administrator to review the schedule.'

/**
 * Headroom admission for a NEW independent live slot (tv-sessions claim's
 * `admit`). Off/paused: no effect. Otherwise the candidate is refused when it
 * would make an eligible imminent capture start later or lose its window, or
 * when the schedule cannot be evaluated honestly.
 */
export function admitLiveTuner(
  store: Store,
  manager: LiveManager,
  identity: LiveIdentity,
  runtime: TunerRuntime,
) {
  const policy = effectiveTunerPolicy(store)
  if (policy.mode === 'share') return
  const snapshot = manager.tunerSnapshot()
  const captures = eligibleTunerCaptures(store, runtime, snapshot.now, policy.leadSeconds)
  const decision = captures
    ? reserveForCaptures(snapshot, captures, {
        channelId: identity.channel,
        sourceKey: identity.source,
        group: identity.group ?? null,
      })
    : ({ kind: 'incomplete' } as const)
  if (decision.kind === 'reserve') fail(409, reservationRefusal)
  if (decision.kind === 'incomplete') fail(409, incompleteRefusal)
}

// ------------------------------------------------------------------ impact

function impact(
  store: Store,
  runtime: TunerRuntime,
  mode: TunerPolicyMode,
  leadSeconds: number,
  now: number,
): TunerPolicyImpact {
  // Peek only: reading status never creates a manager, pipeline or provider.
  const manager = peekLiveManager(store)
  const snapshot = manager?.tunerSnapshot()
  const slots = snapshot?.slots.filter((s) => !s.key.startsWith('\u0001')) ?? []
  let liveViewers = 0
  for (const s of manager?.sessions.values() ?? []) if (!s.capture) liveViewers++
  const captures = eligibleTunerCaptures(store, runtime, now, leadSeconds)
  return {
    liveChannels: slots.length,
    liveViewers,
    recordingChannels: slots.filter((s) => s.protected).length,
    imminentCaptures: captures ? captures.filter((c) => !c.active).length : 0,
    stoppableChannels:
      mode === 'preempt' ? slots.filter((s) => !s.protected && !s.closing && s.viewers).length : 0,
    complete: captures !== null,
  }
}

// ------------------------------------------------------------------ status

export function tunerPolicyStatus(
  store: Store,
  profile: Profile,
  runtime: TunerRuntime,
  now = Date.now(),
): TunerPolicyStatus {
  requireAdmin(store, profile)
  const p = effectiveTunerPolicy(store)
  const saved = readPolicy(store)
  return {
    policy: {
      mode: p.mode,
      state: p.state,
      savedMode: saved.mode,
      leadSeconds: p.leadSeconds,
      revision: saved.revision,
      confirmedAt: saved.state === 'off' ? null : saved.confirmedAt,
      confirmedBy:
        saved.state === 'off' || !saved.actorId
          ? null
          : (store.one('SELECT name FROM profiles WHERE id=?', saved.actorId)?.name ?? null),
      confirmedByYou: saved.state !== 'off' && saved.actorId === profile.id,
      message: saved.message,
    },
    tuners: {
      limit: liveTunerLimit(store),
      tunerGroups: tunerGroupState(store).state === 'configured',
    },
    impact: impact(store, runtime, p.mode, p.leadSeconds, now),
    limits: LIMITS,
  }
}

// ------------------------------------------------------------------ preview

const PREVIEW_MS = LIMITS.previewMinutes * 60000,
  REPLAY_MS = 86400000

/**
 * Reviews a proposed mode and lead time. Writes only an expiring preview row
 * for this profile; nothing changes until the same administrator confirms it.
 */
export function previewTunerPolicy(
  store: Store,
  fresh: () => Profile,
  input: unknown,
  runtime: TunerRuntime,
  now = Date.now(),
): TunerPolicyPreview {
  ensureTunerPolicySchema(store)
  const proposal = valid(proposalSchema, input, proposalMessage)
  return store.transaction(() => {
    // Resolved after the body and the write lock: never an earlier snapshot.
    const profile = fresh()
    requireAdmin(store, profile)
    const current = effectiveTunerPolicy(store)
    if (proposal.expectedRevision !== current.revision)
      fail(409, 'The tuner policy changed. Review the current policy again.')
    if (
      current.state === 'on' &&
      current.mode === proposal.mode &&
      current.leadSeconds === proposal.leadSeconds
    )
      fail(400, 'This tuner policy is already on.')
    const previewId = id(),
      expiresAt = now + PREVIEW_MS
    const row = {
      id: previewId,
      digest: digest(
        JSON.stringify([
          'dvr-tuner-policy-v1',
          previewId,
          profile.id,
          profile.accountId,
          current.revision,
          proposal.mode,
          proposal.leadSeconds,
          expiresAt,
        ]),
      ),
      created_at: now,
      expires_at: expiresAt,
      base_revision: current.revision,
      change: current.state === 'on' ? 1 : 0,
    }
    // One pending review per profile; confirmed receipts kept a day for
    // repeated-request answers; at most 50 pending overall.
    store.run(
      'DELETE FROM dvr_tuner_policy_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      now,
      now - REPLAY_MS,
    )
    store.run(
      'DELETE FROM dvr_tuner_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile.id,
    )
    store.run(
      'DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)',
    )
    store.run(
      'INSERT INTO dvr_tuner_policy_previews (id,profile_id,account_id,mode,lead_seconds,base_revision,change,digest,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      row.id,
      profile.id,
      profile.accountId,
      proposal.mode,
      proposal.leadSeconds,
      row.base_revision,
      row.change,
      row.digest,
      row.created_at,
      row.expires_at,
    )
    return {
      id: row.id,
      digest: row.digest,
      createdAt: now,
      expiresAt,
      baseRevision: row.base_revision,
      change: row.change === 1,
      proposal: { mode: proposal.mode, leadSeconds: proposal.leadSeconds },
      impact: impact(store, runtime, proposal.mode, proposal.leadSeconds, now),
    }
  })
}

/**
 * Confirms an exact review. Repeating it returns the current status with
 * `replayed`, and `superseded` when a later decision replaced it; it never
 * re-applies a stale mode over a newer one.
 */
export function confirmTunerPolicy(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  runtime: TunerRuntime,
  now = Date.now(),
): TunerPolicyConfirmation {
  ensureTunerPolicySchema(store)
  if (typeof previewId !== 'string' || !previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the tuner policy again.')
  const confirmation = valid(
    confirmSchema,
    input,
    'Confirm that this policy affects live TV for every household.',
  )
  const outcome = store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row =
      store.one(
        'SELECT * FROM dvr_tuner_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        profile.id,
        profile.accountId,
      ) ?? fail(404, 'This review is unavailable. Review the tuner policy again.')
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the tuner policy again.')
    const current = effectiveTunerPolicy(store)
    if (row.confirmed_at !== null)
      return {
        profile,
        replayed: true,
        superseded: current.revision !== row.confirmed_revision,
      }
    if (row.expires_at <= now) fail(409, 'This review expired. Review the tuner policy again.')
    if (current.revision !== row.base_revision)
      fail(409, 'The tuner policy changed since this review. Review it again.')
    const revision = row.base_revision + 1
    store.run(
      `INSERT INTO dvr_tuner_policy (id,state,mode,lead_seconds,actor_id,actor_account_id,revision,message,confirmed_at,updated_at)
       VALUES (1,'on',?,?,?,?,?,'',?,?)
       ON CONFLICT(id) DO UPDATE SET state='on',mode=excluded.mode,lead_seconds=excluded.lead_seconds,
         actor_id=excluded.actor_id,actor_account_id=excluded.actor_account_id,revision=excluded.revision,message='',
         confirmed_at=excluded.confirmed_at,updated_at=excluded.updated_at`,
      row.mode,
      row.lead_seconds,
      profile.id,
      profile.accountId,
      revision,
      now,
      now,
    )
    store.run(
      'UPDATE dvr_tuner_policy_previews SET confirmed_at=?,confirmed_revision=? WHERE id=?',
      now,
      revision,
      row.id,
    )
    store.run('DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL AND id<>?', row.id)
    audit(
      store,
      'confirmed',
      row.base_revision,
      revision,
      row.mode,
      row.lead_seconds,
      profile.id,
      now,
    )
    return { profile, replayed: false, superseded: false }
  })
  return {
    status: tunerPolicyStatus(store, outcome.profile, runtime),
    replayed: outcome.replayed,
    superseded: outcome.superseded,
  }
}

/**
 * Turns the policy off for the revision the administrator saw. A lost reply
 * retried with the same revision answers `replayed` (with `superseded` when a
 * newer decision replaced it) and never overwrites a newer activation.
 * Active recordings and already-stopped live sessions are unaffected.
 */
export function disableTunerPolicy(
  store: Store,
  fresh: () => Profile,
  input: unknown,
  runtime: TunerRuntime,
  now = Date.now(),
): TunerPolicyDisable {
  ensureTunerPolicySchema(store)
  const { expectedRevision } = valid(
    disableSchema,
    input,
    'Turning the tuner policy off needs the revision you reviewed.',
  )
  const outcome = store.transaction(() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const current = effectiveTunerPolicy(store)
    if (current.revision === expectedRevision) {
      if (current.state === 'off')
        return { profile, outcome: 'already-off' as const, superseded: false }
      store.run(
        "UPDATE dvr_tuner_policy SET state='off',mode='share',actor_id=NULL,actor_account_id=NULL,revision=revision+1,message='',updated_at=? WHERE id=1",
        now,
      )
      store.run('DELETE FROM dvr_tuner_policy_previews WHERE confirmed_at IS NULL')
      audit(
        store,
        'disabled',
        expectedRevision,
        expectedRevision + 1,
        current.mode,
        current.leadSeconds,
        profile.id,
        now,
      )
      return { profile, outcome: 'disabled' as const, superseded: false }
    }
    const receipt = store.one(
      "SELECT revision FROM dvr_tuner_policy_audit WHERE kind='disabled' AND base_revision=? ORDER BY at DESC LIMIT 1",
      expectedRevision,
    )
    if (receipt)
      return {
        profile,
        outcome: 'replayed' as const,
        superseded: current.revision !== receipt.revision,
      }
    if (current.state === 'off')
      return { profile, outcome: 'already-off' as const, superseded: false }
    return fail(
      409,
      'The tuner policy changed since you loaded it. Review the current policy before turning it off.',
    )
  })
  return {
    status: tunerPolicyStatus(store, outcome.profile, runtime),
    outcome: outcome.outcome,
    superseded: outcome.superseded,
  }
}

// -------------------------------------------------------------------- route

export async function routeTunerPolicy(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
  runtime: TunerRuntime
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, method, path, parse, runtime } = context
  const base = 'manage/tuner-policy'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  const parts = path.slice(base.length).split('/').filter(Boolean)
  if (!parts.length && method === 'GET')
    return { status: 200, body: tunerPolicyStatus(store, current, runtime) }
  if (method === 'POST') {
    if (parts.length === 1 && parts[0] === 'previews') {
      const input = await parse(proposalSchema)
      return { status: 201, body: previewTunerPolicy(store, fresh, input, runtime) }
    }
    if (
      parts.length === 3 &&
      parts[0] === 'previews' &&
      previewIdPattern.test(parts[1]) &&
      parts[2] === 'confirm'
    ) {
      const input = await parse(confirmSchema)
      return { status: 200, body: confirmTunerPolicy(store, fresh, parts[1], input, runtime) }
    }
    if (parts.length === 1 && parts[0] === 'disable') {
      const input = await parse(disableSchema)
      return { status: 200, body: disableTunerPolicy(store, fresh, input, runtime) }
    }
  }
  return fail(404, 'Unknown tuner policy endpoint.')
}
