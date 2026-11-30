/**
 * Provider catch-up for finite provider HLS (docs/provider-catchup.md).
 *
 * Off by default. A playlist's Kodi-style declaration is only a candidate; a
 * native unrestricted server administrator reviews and confirms an exact
 * channel/source/template/guide binding and window. Viewers then list
 * finished guide airings inside that window and open ONE finite lease per
 * attempt. The lease is a separate tuner slot in the shared live manager
 * (global and provider-group budgets, the reviewed reservation gate, DVR
 * preemption), never the current-live slot, the pause buffer or DVR.
 *
 * Historical access is its own rule. A content-limited profile needs a valid
 * channel classification AND explicit, understood ratings on the exact past
 * airing, no overlapping airing, and archive media whose provider times stay
 * inside that airing. Current-live permission (playbackPolicy) and the
 * generic floor inheritance of unrated programmes are never used.
 *
 * Nothing writes progress, history, requests, recordings or library rows.
 * Archive addresses, templates and credentials never leave the server.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto'
import type {
  Profile,
  TvCatchupChannelStatus,
  TvCatchupLease,
  TvCatchupManagement,
  TvCatchupPage,
  TvCatchupProgramme,
  TvCatchupReason,
  TvCatchupReview,
  TvCatchupStatus,
} from '../lib/types.ts'
import { Store, digest, fail, HttpError, id as newId, type Row } from './store.ts'
import { active, requireManager } from './domain.ts'
import { prepareCatchupRuntime, catchupRuntime } from './tv.ts'
import {
  guideState,
  guideKey,
  classificationAge,
  classifyProgramme,
  storedProgramme,
} from './tv-guide.ts'
import { liveManager, type LiveSession } from './tv-sessions.ts'
import {
  catchupLimits,
  CatchupPlaylistError,
  expandCatchup,
  parseCatchup,
  parseCatchupMedia,
  parseCatchupRoot,
  templateFingerprint,
  withinInterval,
  type CatchupMedia,
  type CatchupTemplate,
} from './tv-catchup-template.ts'

export const CATCHUP_PROTOCOL = 1
const REVIEW_MS = 10 * 60000
const LEASE_MS = 45000
const PAGE_DEFAULT = 20
const PAGE_MAX = 50
const SEGMENT_BYTES = 64 * 1048576
const SEGMENT_MS = 120000
const PLAYLIST_MS = 20000
export const CATCHUP_LIMITED_MESSAGE =
  'This past programme is unavailable on profiles with content limits.'
const ADMIN_REFUSED =
  'Catch-up settings require a native server administrator profile without content limits.'
const ENDED = 'This catch-up session has ended. Choose the programme again.'

type Rt = ReturnType<typeof catchupRuntime>

// ------------------------------------------------------------------ setting

export function catchupSetting(store: Store): {
  state: 'off' | 'reviewed' | 'invalid'
  error: string | null
} {
  const raw = store.options.iptvCatchup?.trim() ?? ''
  if (!raw || raw === 'off') return { state: 'off', error: null }
  if (raw === 'reviewed') return { state: 'reviewed', error: null }
  return { state: 'invalid', error: 'LANTERN_IPTV_CATCHUP must be off or reviewed.' }
}

// ------------------------------------------------------------------- schema

const schemas = new WeakSet<Store>()
export function ensureCatchupSchema(store: Store) {
  if (schemas.has(store)) return
  store.db.exec(`CREATE TABLE IF NOT EXISTS tv_catchup_reviews (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, binding TEXT NOT NULL,
    window_hours INTEGER NOT NULL, actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
    cancelled_at INTEGER, decision_id TEXT);
  CREATE TABLE IF NOT EXISTS tv_catchup_decisions (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, binding TEXT NOT NULL,
    window_hours INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('active','paused','disabled')), reason TEXT,
    actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL, review_id TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
  CREATE INDEX IF NOT EXISTS tv_catchup_decisions_channel ON tv_catchup_decisions(channel_id,state);
  CREATE TABLE IF NOT EXISTS tv_catchup_events (
    id TEXT PRIMARY KEY, channel_id TEXT, decision_id TEXT, review_id TEXT, kind TEXT NOT NULL,
    actor_id TEXT, detail TEXT NOT NULL, at INTEGER NOT NULL);`)
  schemas.add(store)
}
function event(
  store: Store,
  kind: string,
  fields: {
    channel?: string | null
    decision?: string | null
    review?: string | null
    actor?: string | null
  },
  detail: Record<string, unknown> = {},
) {
  store.run(
    'INSERT INTO tv_catchup_events VALUES (?,?,?,?,?,?,?,?)',
    newId(),
    fields.channel ?? null,
    fields.decision ?? null,
    fields.review ?? null,
    kind,
    fields.actor ?? null,
    JSON.stringify(detail),
    Date.now(),
  )
}

// ------------------------------------------------------------------- actors

/** Native, enabled, unrestricted server administrator (profile + household). */
function actorEligible(store: Store, profileId: string, accountId: string) {
  const row = store.one(
    `SELECT a.is_admin,a.disabled account_disabled,a.age_limit account_age_limit,p.is_manager,p.disabled,p.age_limit
     FROM accounts a JOIN profiles p ON p.account_id=a.id WHERE a.id=? AND p.id=?`,
    accountId,
    profileId,
  )
  return (
    !!row &&
    accountId !== 'demo-household' &&
    !!row.is_admin &&
    !row.account_disabled &&
    !!row.is_manager &&
    !row.disabled &&
    row.age_limit == null &&
    row.account_age_limit == null
  )
}
/** The fresh actor, refused uniformly unless an unrestricted native administrator. */
export function catchupAdministrator(store: Store, fresh: () => Profile): Profile {
  let actor: Profile
  try {
    actor = fresh()
    requireManager(store, actor, true)
  } catch {
    return fail(403, ADMIN_REFUSED)
  }
  if (actor.ageLimit != null || !actorEligible(store, actor.id, actor.accountId))
    fail(403, ADMIN_REFUSED)
  return actor
}

// ----------------------------------------------------------------- bindings

type Candidate =
  | { ok: true; template: CatchupTemplate; binding: string; revision: string }
  | { ok: false; state: 'none' | 'unsupported'; reason: string }
function candidate(store: Store, rt: Rt, channelId: string): Candidate {
  const hint = rt.hint(channelId)
  if (!hint)
    return { ok: false, state: 'none', reason: 'This channel’s playlist declares no catch-up.' }
  if (rt.selected(channelId))
    return {
      ok: false,
      state: 'unsupported',
      reason: 'Catch-up is unavailable for channels with an MPEG-TS programme selection.',
    }
  const parsed = parseCatchup(hint, rt.address(channelId))
  if (!parsed.ok) return { ok: false, state: 'unsupported', reason: parsed.reason }
  const row = store.one('SELECT * FROM tv_channels WHERE id=?', channelId)
  if (!row || row.sample)
    return { ok: false, state: 'unsupported', reason: 'This channel is unavailable.' }
  let source: string
  try {
    source = rt.sourceKey(channelId)
  } catch {
    return { ok: false, state: 'unsupported', reason: 'Live TV settings are invalid.' }
  }
  const guide = guideState(store, row)
  const binding = digest(
    JSON.stringify([
      'tv-catchup-v1',
      channelId,
      source,
      templateFingerprint(parsed.template),
      guideKey(store),
      guide.mode,
      guide.guideId,
    ]),
  )
  return { ok: true, template: parsed.template, binding, revision: binding.slice(0, 32) }
}

const statusMessages: Record<TvCatchupReason, string> = {
  off: 'Catch-up is not turned on for this server.',
  invalid: 'Catch-up is unavailable because of a server setting. Ask the server owner to check it.',
  unsupported: 'Catch-up is not available for this channel.',
  unreviewed: 'Catch-up for this channel has not been turned on by the server owner.',
  paused:
    'Catch-up for this channel is paused. The server owner must review it again before it can be used.',
  stale:
    'This channel’s source or guide changed since catch-up was reviewed. The server owner must review it again.',
  guide: 'Catch-up needs this channel’s programme guide, which is not available right now.',
  source: 'Refresh the current IPTV source before using catch-up.',
}
type Evaluation = {
  status: TvCatchupStatus
  decision?: Row
  template?: CatchupTemplate
  binding?: string
}
const unavailable = (reason: TvCatchupReason, message?: string): Evaluation => ({
  status: {
    protocol: 1,
    available: false,
    reason,
    message: message ?? statusMessages[reason],
    windowHours: 0,
  },
})
/** Latest decision of a channel that is not disabled. */
const currentDecision = (store: Store, channelId: string) =>
  store.one(
    "SELECT * FROM tv_catchup_decisions WHERE channel_id=? AND state<>'disabled' ORDER BY created_at DESC,rowid DESC LIMIT 1",
    channelId,
  )
/**
 * Effective state of one channel. A decision whose confirming administrator
 * is no longer an unrestricted native administrator is paused here, durably;
 * nothing ever resumes it automatically.
 */
function evaluate(store: Store, rt: Rt, channelId: string): Evaluation {
  ensureCatchupSchema(store)
  const setting = catchupSetting(store)
  if (setting.state === 'off') return unavailable('off')
  if (setting.state === 'invalid') return unavailable('invalid')
  if (!rt.loaded()) return unavailable('source')
  try {
    rt.policy()
  } catch {
    return unavailable('invalid')
  }
  const found = candidate(store, rt, channelId)
  const decision = currentDecision(store, channelId)
  if (!found.ok) return decision ? unavailable('stale') : unavailable('unsupported')
  if (!decision) return unavailable('unreviewed')
  if (
    decision.state === 'active' &&
    !actorEligible(store, decision.actor_id, decision.actor_account_id)
  ) {
    store.transaction(() => {
      const fresh = currentDecision(store, channelId)
      if (
        !fresh ||
        fresh.id !== decision.id ||
        fresh.state !== 'active' ||
        actorEligible(store, fresh.actor_id, fresh.actor_account_id)
      )
        return
      store.run(
        "UPDATE tv_catchup_decisions SET state='paused',reason='actor',updated_at=? WHERE id=?",
        Date.now(),
        decision.id,
      )
      event(store, 'paused', { channel: channelId, decision: decision.id }, { reason: 'actor' })
    })
    return unavailable('paused')
  }
  if (decision.state === 'paused') return unavailable('paused')
  if (decision.binding !== found.binding) return unavailable('stale')
  const row = store.one('SELECT * FROM tv_channels WHERE id=?', channelId)
  if (!row || guideState(store, row).status !== 'matched') return unavailable('guide')
  return {
    status: {
      protocol: 1,
      available: true,
      reason: null,
      message: null,
      windowHours: decision.window_hours,
    },
    decision,
    template: found.template,
    binding: found.binding,
  }
}

// --------------------------------------------------------- historical access

const programmeRow = (store: Store, channelId: string, programmeId: string) =>
  store.one(
    `SELECT p.*,r.ratings,e.evidence episode_evidence,d.declared_end FROM tv_programmes p
     LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
     LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
     LEFT JOIN tv_programme_declared_ends d ON d.programme_id=p.id
     WHERE p.id=? AND p.channel_id=?`,
    programmeId,
    channelId,
  )
/** Exact guide evidence one lease was opened against. */
const evidence = (p: Row) =>
  digest(
    JSON.stringify([
      p.id,
      p.channel_id,
      p.title,
      p.starts_at,
      p.ends_at,
      p.declared_end ?? null,
      p.ratings ?? null,
    ]),
  )
/**
 * Separate historical rule (never playbackPolicy and never floor inheritance):
 * a content-limited profile needs a current channel classification within its
 * limit, at least one rating, every rating understood, the resolved age within
 * the limit and no other airing overlapping this one.
 */
export function historicalAccess(store: Store, profile: Profile, channel: Row, p: Row) {
  if (profile.ageLimit == null) return { allowed: true }
  const limit = profile.ageLimit,
    floor = classificationAge(store, channel)
  if (floor == null || floor > limit) return { allowed: false }
  let ratings: unknown[]
  try {
    ratings = JSON.parse(p.ratings ?? '[]')
  } catch {
    return { allowed: false }
  }
  if (!Array.isArray(ratings) || !ratings.length) return { allowed: false }
  const classified = classifyProgramme(
    store,
    { ageLimit: null } as Profile,
    channel,
    storedProgramme(p),
  )
  if (classified.ageRating == null || classified.ageRating > limit) return { allowed: false }
  if (!p.ends_at || p.declared_end !== p.ends_at) return { allowed: false }
  const overlapping = store.one(
    'SELECT COUNT(*) n FROM tv_programmes WHERE channel_id=? AND id<>? AND starts_at<? AND (ends_at IS NULL OR ends_at>?)',
    channel.id,
    p.id,
    p.ends_at,
    p.starts_at,
  )!.n
  if (overlapping) return { allowed: false }
  return { allowed: true }
}
/** Finished, known-length airing inside the reviewed window at `now`. */
function eligibleTimes(p: Row, now: number, windowHours: number) {
  const start = Date.parse(p.starts_at),
    end = p.ends_at ? Date.parse(p.ends_at) : NaN
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  if (end > now) return null
  if (end - start > catchupLimits.programmeMs) return null
  if (start < now - windowHours * 3600000) return null
  return { start, end }
}

// ------------------------------------------------------------------ listing

type Cursor = { v: 1; s: string; p: string; b: string; u: string }
const cursorMac = (store: Store, body: string) =>
  createHmac('sha256', registry(store).key)
    .update(`catchup-cursor:${body}`)
    .digest('base64url')
    .slice(0, 22)
function writeCursor(store: Store, cursor: Cursor) {
  const body = Buffer.from(JSON.stringify(cursor)).toString('base64url')
  return `${body}.${cursorMac(store, body)}`
}
function readCursor(store: Store, raw: string, binding: string, profile: string): Cursor {
  try {
    const [body, mac, extra] = raw.split('.')
    if (raw.length > 1024 || extra !== undefined || !body || !mac || !/^[A-Za-z0-9_-]+$/.test(body))
      throw new Error()
    const expected = Buffer.from(cursorMac(store, body))
    if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), expected))
      throw new Error()
    const value = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (
      !value ||
      Object.keys(value).sort().join() !== 'b,p,s,u,v' ||
      value.v !== 1 ||
      typeof value.s !== 'string' ||
      !Number.isFinite(Date.parse(value.s)) ||
      typeof value.p !== 'string' ||
      value.p.length > 200 ||
      typeof value.b !== 'string' ||
      typeof value.u !== 'string'
    )
      throw new Error()
    if (value.b !== binding.slice(0, 32) || value.u !== profile)
      fail(409, 'The past programme list changed. Load it again.')
    return value
  } catch (error) {
    if (error instanceof HttpError) throw error
    return fail(400, 'This past programme page is invalid. Load the list again.')
  }
}
const restricted = (p: TvCatchupProgramme): TvCatchupProgramme => {
  const { guideEpisode: _hidden, ...visible } = p
  return {
    ...visible,
    title: 'Restricted programme',
    description: '',
    category: '',
    ratings: [],
    ageRating: null,
    restricted: true,
    playable: false,
    message: CATCHUP_LIMITED_MESSAGE,
  }
}
function programmeDto(store: Store, profile: Profile, channel: Row, p: Row): TvCatchupProgramme {
  const base = classifyProgramme(store, { ageLimit: null } as Profile, channel, storedProgramme(p))
  const dto: TvCatchupProgramme = {
    ...base,
    end: p.ends_at,
    restricted: false,
    playable: true,
    message: null,
  }
  if (!historicalAccess(store, profile, channel, p).allowed) return restricted(dto)
  return dto
}
export async function catchupPage(
  store: Store,
  fresh: () => Profile,
  channelId: string,
  query: URLSearchParams,
): Promise<TvCatchupPage> {
  for (const key of query.keys())
    if (!['cursor', 'limit', 'profile'].includes(key)) fail(400, 'Unknown catch-up list option.')
  await prepareCatchupRuntime(store)
  const profile = fresh(),
    rt = catchupRuntime(store)
  const row = rt.channel(profile, channelId)
  const state = evaluate(store, rt, channelId)
  const base = {
    protocol: 1 as const,
    channelId,
    status: state.status,
    serverTime: new Date().toISOString(),
  }
  if (!state.status.available || row.sample) return { ...base, programmes: [], next: null }
  const limit = Math.min(PAGE_MAX, Math.max(1, Number(query.get('limit')) || PAGE_DEFAULT))
  const raw = query.get('cursor')
  const cursor = raw ? readCursor(store, raw, state.binding!, profile.id) : null
  const now = Date.now(),
    oldest = new Date(now - state.status.windowHours * 3600000).toISOString()
  const rows = store.all(
    `SELECT p.*,r.ratings,e.evidence episode_evidence,d.declared_end FROM tv_programmes p
     LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
     LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
     LEFT JOIN tv_programme_declared_ends d ON d.programme_id=p.id
     WHERE p.channel_id=? AND p.ends_at IS NOT NULL AND p.ends_at<=? AND p.starts_at>=?
     ${cursor ? 'AND (p.starts_at<? OR (p.starts_at=? AND p.id<?))' : ''}
     ORDER BY p.starts_at DESC,p.id DESC LIMIT ?`,
    channelId,
    new Date(now).toISOString(),
    oldest,
    ...(cursor ? [cursor.s, cursor.s, cursor.p] : []),
    limit + 1,
  )
  const page = rows
    .slice(0, limit)
    .filter((p) => eligibleTimes(p, now, state.status.windowHours))
    .map((p) => programmeDto(store, profile, row, p))
  const last = rows[limit - 1]
  return {
    ...base,
    programmes: page,
    next:
      rows.length > limit
        ? writeCursor(store, {
            v: 1,
            s: last.starts_at,
            p: last.id,
            b: state.binding!.slice(0, 32),
            u: profile.id,
          })
        : null,
  }
}

// ------------------------------------------------------------------ leases

type Accepted = {
  media: CatchupMedia
  /** Resolved, origin-checked segment addresses. Server memory only. */
  urls: string[]
  text?: string
}
type Attempt = {
  id: string
  session?: LiveSession
  channel: string
  programme: string
  profile: string
  device: string
  start: number
  end: number
  url: string
  sourceKey: string
  binding: string
  decision: string
  evidence: string
  limited: boolean
  cap: number | null
  alignment: 'verified' | 'provider'
  duration: number
  master: { text: string; variants: { attributes: string }[] } | null
  variants: Accepted[]
  controller: AbortController
  closed: boolean
}
type Registry = {
  attempts: Map<string, Attempt>
  key: Buffer
  timer: ReturnType<typeof setInterval> | null
}
const registries = new WeakMap<Store, Registry>()
function registry(store: Store) {
  let value = registries.get(store)
  if (!value) {
    const created: Registry = { attempts: new Map(), key: randomBytes(32), timer: null }
    value = created
    registries.set(store, created)
    store.disposers.add(() => {
      if (created.timer) clearInterval(created.timer)
      created.timer = null
      for (const attempt of [...created.attempts.values()]) closeAttempt(store, attempt)
    })
  }
  return value
}
/** Close leases whose live-manager session is gone (expiry, revocation, preemption). */
function watch(store: Store) {
  const reg = registry(store)
  if (reg.timer) return
  reg.timer = setInterval(() => {
    const manager = liveManager(store)
    for (const attempt of [...reg.attempts.values()])
      if (!attempt.session || manager.sessions.get(attempt.id) !== attempt.session)
        closeAttempt(store, attempt)
    if (!reg.attempts.size && reg.timer) {
      clearInterval(reg.timer)
      reg.timer = null
    }
  }, 1000)
  reg.timer.unref?.()
}
function closeAttempt(store: Store, attempt: Attempt) {
  if (attempt.closed) return
  attempt.closed = true
  attempt.controller.abort()
  registry(store).attempts.delete(attempt.id)
  liveManager(store).release(attempt.id)
}
export function activeCatchupLeases(store: Store) {
  return registries.get(store)?.attempts.size ?? 0
}
const limitedProfile = (store: Store, attempt: Attempt) => {
  const viewer = active(store, attempt.device)
  if (viewer.id !== attempt.profile)
    fail(409, 'The active profile changed. Choose your profile again.')
  return viewer
}
/**
 * Full recheck of one lease: setting, live policy, loaded source and binding,
 * the same active decision, current device profile, channel visibility, the
 * exact guide evidence, the window and (for limited profiles) historical
 * access. Runs at claim, every heartbeat, every sweep, after every provider
 * hop and before every streamed pull. A failure aborts the lease's reads.
 */
function verify(store: Store, attempt: Attempt) {
  try {
    if (attempt.closed || store.closed) fail(410, ENDED)
    const rt = catchupRuntime(store)
    const state = evaluate(store, rt, attempt.channel)
    if (!state.status.available) fail(409, state.status.message ?? ENDED)
    if (state.decision!.id !== attempt.decision || state.binding !== attempt.binding)
      fail(409, statusMessages.stale)
    if (rt.sourceKey(attempt.channel) !== attempt.sourceKey)
      fail(409, 'The channel source changed. Reload the channel.')
    const viewer = limitedProfile(store, attempt)
    if (viewer.ageLimit != null && !attempt.limited) fail(403, CATCHUP_LIMITED_MESSAGE)
    const channel = rt.channel(viewer, attempt.channel)
    const p = programmeRow(store, attempt.channel, attempt.programme)
    if (!p || evidence(p) !== attempt.evidence)
      fail(409, 'This programme’s guide information changed. Open it again from the guide.')
    if (!eligibleTimes(p!, Date.now(), state.status.windowHours))
      fail(410, 'This programme is no longer within the catch-up window.')
    if (viewer.ageLimit != null && !historicalAccess(store, viewer, channel, p!).allowed)
      fail(403, CATCHUP_LIMITED_MESSAGE)
  } catch (error) {
    attempt.controller.abort()
    throw error
  }
}
/** The lease's live-manager session is still the current, unexpired one. */
function owned(store: Store, attempt: Attempt) {
  const session = attempt.session
  if (
    attempt.closed ||
    !session ||
    liveManager(store).sessions.get(attempt.id) !== session ||
    !session.slot.viewers.has(attempt.id) ||
    Date.now() - session.last > LEASE_MS
  ) {
    closeAttempt(store, attempt)
    // A recording that needed this tuner: say so to this lease's own viewer only.
    liveManager(store).preempted(attempt.id, attempt.profile, attempt.device)
    fail(410, ENDED)
  }
  return session!
}
const leaseDto = (attempt: Attempt): TvCatchupLease => ({
  protocol: 1,
  id: attempt.id,
  channelId: attempt.channel,
  programmeId: attempt.programme,
  profileId: attempt.profile,
  start: new Date(attempt.start).toISOString(),
  end: new Date(attempt.end).toISOString(),
  duration: Math.round(attempt.duration * 1000) / 1000,
  streamUrl: `/api/tv/catchup/stream/${attempt.id}?profile=${encodeURIComponent(attempt.profile)}`,
  leaseSeconds: 45,
  heartbeatSeconds: 15,
  alignment: attempt.alignment,
  qualityCap: attempt.cap,
})

// --------------------------------------------------------- sealed resources

type Token = {
  l: string
  c: string
  p: string
  q: string
  s: number
  e: number
  k: string
  v: number
  n: number
}
function seal(store: Store, value: Token) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', registry(store).key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url')
}
function unseal(store: Store, raw: string): Token {
  try {
    if (raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error()
    const data = Buffer.from(raw, 'base64url'),
      decipher = createDecipheriv('aes-256-gcm', registry(store).key, data.subarray(0, 12))
    decipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(
      Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString(),
    )
  } catch {
    return fail(403, 'This catch-up address is invalid. Choose the programme again.')
  }
}
const resource = (store: Store, attempt: Attempt, kind: 'm' | 's', variant: number, segment = 0) =>
  `/api/tv/catchup/stream/${attempt.id}?profile=${encodeURIComponent(attempt.profile)}&resource=${seal(
    store,
    {
      l: attempt.id,
      c: attempt.channel,
      p: attempt.programme,
      q: attempt.profile,
      s: attempt.start,
      e: attempt.end,
      k: kind,
      v: variant,
      n: segment,
    },
  )}`

// -------------------------------------------------------------- provider I/O

async function boundedText(response: Response, limit: number, signal: AbortSignal) {
  if (Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel().catch(() => {})
    fail(422, catchupProblem('size'))
  }
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  const abort = () => void reader.cancel().catch(() => {})
  signal.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      const part = await reader.read()
      if (signal.aborted) fail(504, 'The provider took too long to return the archive.')
      if (part.done) break
      size += part.value.length
      if (size > limit) {
        await reader.cancel().catch(() => {})
        fail(422, catchupProblem('size'))
      }
      chunks.push(part.value)
    }
  } finally {
    signal.removeEventListener('abort', abort)
  }
  return Buffer.concat(chunks).toString('utf8')
}
const catchupProblem = (problem: 'size') => new CatchupPlaylistError(problem).message
const absolute = (uri: string, base: string) => {
  try {
    const url = new URL(uri, base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error()
    return url.href
  } catch {
    return fail(422, new CatchupPlaylistError('malformed').message)
  }
}
/** One playlist through sourceFetch, owned by the lease and its slot. */
async function readPlaylist(
  store: Store,
  rt: Rt,
  attempt: Attempt,
  address: string,
  cancel?: AbortSignal,
) {
  const session = attempt.session!
  const deadline = AbortSignal.timeout(PLAYLIST_MS)
  const signal = AbortSignal.any([
    attempt.controller.signal,
    session.slot.controller.signal,
    deadline,
    ...(cancel ? [cancel] : []),
  ])
  const check = () => verify(store, attempt)
  const { response, url } = await rt.fetch(address, undefined, signal, check)
  try {
    check()
  } catch (error) {
    await response.body?.cancel().catch(() => {})
    throw error
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {})
    fail(502, 'The provider did not return this programme’s archive. Try again later.')
  }
  const text = await boundedText(response, catchupLimits.playlistBytes, signal)
  check()
  return { text, url }
}
const mediaPlaylist = (store: Store, attempt: Attempt, variant: number) => {
  const accepted = attempt.variants[variant]
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(accepted.media.target))}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
  ]
  accepted.media.segments.forEach((segment, index) => {
    if (segment.discontinuity && index) lines.push('#EXT-X-DISCONTINUITY')
    lines.push(`#EXTINF:${segment.duration},`, resource(store, attempt, 's', variant, index))
  })
  lines.push('#EXT-X-ENDLIST', '')
  return lines.join('\n')
}
/**
 * Fetch and accept the archive once, at lease start: root, every kept variant
 * playlist, origin checks for every address, quality cap, the finite-playlist
 * contract and the interval rule. Playlists are then served from this
 * accepted copy; a later provider change can neither add media nor widen it.
 */
async function acceptArchive(store: Store, rt: Rt, attempt: Attempt, cancel?: AbortSignal) {
  const allowed = (url: string) => {
    if (!rt.allowed(url))
      fail(
        409,
        'This archive references a stream host that is not allowed by the IPTV configuration.',
      )
  }
  const root = await readPlaylist(store, rt, attempt, attempt.url, cancel)
  const accept = (media: CatchupMedia, base: string): Accepted => {
    const span = attempt.end - attempt.start
    const inside = withinInterval(media, attempt.start, attempt.end)
    if (attempt.limited && !inside) throw new CatchupPlaylistError('alignment')
    if (!attempt.limited && media.total * 1000 > span + catchupLimits.slackMs)
      throw new CatchupPlaylistError('length')
    const urls = media.segments.map((s) => absolute(s.uri, base))
    urls.forEach(allowed)
    if (!inside) attempt.alignment = 'provider'
    return { media, urls }
  }
  attempt.alignment = 'verified'
  const parsed = parseCatchupRoot(root.text)
  if (parsed.kind === 'media') {
    if (attempt.cap != null)
      fail(
        422,
        `This archive offers a single version without a declared resolution, so Lantern cannot keep it within ${attempt.cap}p. Choose Auto.`,
      )
    attempt.variants = [accept(parsed.media, root.url)]
    attempt.master = null
  } else {
    const kept = parsed.variants.filter(
      (v) => attempt.cap == null || (v.height != null && v.height <= attempt.cap),
    )
    if (!kept.length) throw new CatchupPlaylistError('cap')
    const variants: Accepted[] = []
    let segments = 0
    for (const variant of kept) {
      const address = absolute(variant.uri, root.url)
      allowed(address)
      const media = await readPlaylist(store, rt, attempt, address, cancel)
      const accepted = accept(parseCatchupMedia(media.text), media.url)
      segments += accepted.media.segments.length
      if (segments > catchupLimits.segments) throw new CatchupPlaylistError('size')
      variants.push(accepted)
    }
    attempt.variants = variants
    attempt.master = { text: '', variants: kept.map((v) => ({ attributes: v.attributes })) }
  }
  attempt.duration = attempt.variants[0].media.total
  attempt.variants.forEach((v, index) => (v.text = mediaPlaylist(store, attempt, index)))
  if (attempt.master)
    attempt.master.text = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      ...attempt.master.variants.flatMap((v, index) => [
        `#EXT-X-STREAM-INF:${v.attributes}`,
        resource(store, attempt, 'm', index),
      ]),
      '',
    ].join('\n')
}

// ------------------------------------------------------------- viewer API

export async function startCatchup(
  store: Store,
  fresh: () => Profile,
  device: string,
  input: { channelId: string; programmeId: string; qualityCap?: number | null },
  cancel?: AbortSignal,
): Promise<TvCatchupLease> {
  await prepareCatchupRuntime(store)
  const profile = fresh(),
    rt = catchupRuntime(store)
  const channel = rt.channel(profile, input.channelId)
  if (channel.sample) fail(409, statusMessages.unsupported)
  const state = evaluate(store, rt, input.channelId)
  if (!state.status.available) fail(409, state.status.message!)
  const p =
    programmeRow(store, input.channelId, input.programmeId) ??
    fail(404, 'This programme is not available for catch-up.')
  const now = Date.now()
  const times =
    eligibleTimes(p, now, state.status.windowHours) ??
    fail(409, 'This programme is not a finished airing within the catch-up window.')
  if (!historicalAccess(store, profile, channel, p).allowed) fail(403, CATCHUP_LIMITED_MESSAGE)
  const limited = profile.ageLimit != null
  const address = rt.address(input.channelId)
  // Content-limited profiles never let a unit conversion widen the request.
  const url = (() => {
    try {
      return expandCatchup(
        state.template!,
        address,
        { ...times, now },
        limited ? 'inward' : 'outward',
      )
    } catch (error) {
      if (error instanceof CatchupPlaylistError) fail(409, error.message)
      throw error
    }
  })()
  if (!rt.allowed(url))
    fail(409, 'This channel’s archive host is not allowed by the IPTV configuration.')
  const cap = input.qualityCap ?? null
  const sourceKey = rt.sourceKey(input.channelId)
  const attempt: Attempt = {
    id: '',
    channel: input.channelId,
    programme: input.programmeId,
    profile: profile.id,
    device,
    start: times.start,
    end: times.end,
    url,
    sourceKey,
    binding: state.binding!,
    decision: state.decision!.id,
    evidence: evidence(p),
    limited,
    cap,
    alignment: 'provider',
    duration: 0,
    master: null,
    variants: [],
    controller: new AbortController(),
    closed: false,
  }
  // A separate slot: only an identical archive request (same reviewed binding,
  // airing, address, limited mode and cap) can join it; never current live.
  const identity = {
    channel: input.channelId,
    source: `catchup:${digest(JSON.stringify([attempt.binding, attempt.programme, attempt.start, attempt.end, url, limited, cap]))}`,
    profile: profile.id,
    device,
    group: rt.group(input.channelId),
  }
  const manager = liveManager(store)
  const session = manager.claim(identity, () => verify(store, attempt), false, {
    admit: () => rt.admit(identity),
  })
  attempt.id = session.id
  attempt.session = session
  registry(store).attempts.set(attempt.id, attempt)
  watch(store)
  try {
    await manager.fenceRead(session.slot, () => acceptArchive(store, rt, attempt, cancel))
    owned(store, attempt)
    verify(store, attempt)
    if (fresh().id !== profile.id)
      fail(409, 'The active profile changed. Choose your profile again.')
  } catch (error) {
    closeAttempt(store, attempt)
    if (error instanceof CatchupPlaylistError) fail(422, error.message)
    throw error
  }
  return leaseDto(attempt)
}
function lookup(store: Store, profile: Profile, device: string, id: string) {
  const attempt = registries.get(store)?.attempts.get(id)
  if (!attempt) {
    // A recording that needed this tuner: tell its own viewer only.
    liveManager(store).preempted(id, profile.id, device)
    return fail(410, ENDED)
  }
  if (attempt.profile !== profile.id || attempt.device !== device)
    fail(403, 'This catch-up session belongs to another viewer.')
  return attempt
}
export function touchCatchup(
  store: Store,
  profile: Profile,
  device: string,
  id: string,
  stop: boolean,
): TvCatchupLease | { ok: true } {
  if (stop) {
    const attempt = registries.get(store)?.attempts.get(id)
    if (!attempt) {
      liveManager(store).forget(id, profile.id, device)
      return { ok: true }
    }
    if (attempt.profile !== profile.id || attempt.device !== device)
      fail(403, 'This catch-up session belongs to another viewer.')
    closeAttempt(store, attempt)
    return { ok: true }
  }
  const attempt = lookup(store, profile, device, id)
  owned(store, attempt)
  try {
    // Renews the lease (playing or paused) and runs the full recheck.
    liveManager(store).use(id, attempt.session!.identity)
  } catch (error) {
    closeAttempt(store, attempt)
    throw error
  }
  return leaseDto(attempt)
}
type MediaRange = { start: number; end: number; total: number }
/** A server may ignore malformed/multiple ranges or ranges of unknown length. */
function mediaRange(raw: string | null, length: string | null): MediaRange | null | false {
  if (!raw || length === null || !/^\d+$/.test(length)) return null
  const total = Number(length),
    match = /^bytes=(\d*)-(\d*)$/.exec(raw)
  if (!Number.isSafeInteger(total) || total < 0 || !match || (!match[1] && !match[2])) return null
  const a = match[1] ? Number(match[1]) : null,
    b = match[2] ? Number(match[2]) : null
  if ((a !== null && !Number.isSafeInteger(a)) || (b !== null && !Number.isSafeInteger(b)))
    return false
  const start = a === null ? Math.max(0, total - b!) : a,
    end = a === null || b === null ? total - 1 : Math.min(b, total - 1)
  if (!total || start >= total || end < start || (a === null && !b)) return false
  return { start, end, total }
}
/** A provider body: bounded, cancellable deadline and fresh checks per pull. */
function guarded(
  store: Store,
  attempt: Attempt,
  response: Response,
  first: Uint8Array | null,
  signal: AbortSignal,
  range: MediaRange | null,
) {
  const reader = response.body!.getReader()
  let bytes = first?.length ?? 0,
    position = 0,
    pending = first,
    closing: Promise<void> | null = null
  const done = () => {
    signal.removeEventListener('abort', stop)
    reader.releaseLock()
  }
  const close = () =>
    (closing ??= reader
      .cancel()
      .catch(() => {})
      .finally(done))
  const stop = () => void close()
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          for (;;) {
            signal.throwIfAborted()
            owned(store, attempt)
            verify(store, attempt)
            const part = pending ? { done: false as const, value: pending } : await reader.read()
            const initial = pending !== null
            pending = null
            signal.throwIfAborted()
            owned(store, attempt)
            verify(store, attempt)
            if (part.done) {
              if (range && position <= range.end) fail(502, 'The archive segment ended early.')
              done()
              controller.close()
              return
            }
            if (!initial) bytes += part.value.length
            if (bytes > SEGMENT_BYTES) fail(502, 'The archive segment exceeds its size limit.')
            const from = range ? Math.max(0, range.start - position) : 0,
              to = range ? Math.min(part.value.length, range.end + 1 - position) : part.value.length
            position += part.value.length
            if (to > from) controller.enqueue(part.value.subarray(from, to))
            if (range && position > range.end) {
              await close()
              controller.close()
              return
            }
            if (to > from) return
          }
        } catch (error) {
          await close()
          controller.error(error)
        }
      },
      async cancel() {
        await close()
      },
    },
    { highWaterMark: 0 },
  )
}
async function segment(
  store: Store,
  rt: Rt,
  attempt: Attempt,
  session: LiveSession,
  address: string,
  request: Request,
) {
  const check = () => {
    owned(store, attempt)
    verify(store, attempt)
  }
  // Validate this same full response before deriving any client byte range.
  // A second prefix request could validate different bytes at a mutable URL.
  const signal = AbortSignal.any([
    attempt.controller.signal,
    session.slot.controller.signal,
    request.signal,
    AbortSignal.timeout(SEGMENT_MS),
  ])
  const manager = liveManager(store)
  return manager.fenceRead(session.slot, async () => {
    const { response } = await rt.fetch(address, undefined, signal, check)
    let first: Uint8Array | null = null
    try {
      check()
      if (response.status === 416) {
        await response.body?.cancel().catch(() => {})
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': response.headers.get('Content-Range') ?? 'bytes */*',
            'Cache-Control': 'private, no-store',
          },
        })
      }
      if (response.status !== 200)
        fail(502, 'This part of the archive is unavailable. Try again later.')
      const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() ?? ''
      if (
        !/^(video\/(mp2t|mpeg|mpegts|x-mpegts)|application\/octet-stream|video\/vnd\.dlna\.mpeg-tts)$/.test(
          type,
        )
      )
        fail(502, new CatchupPlaylistError('media').message)
      if (Number(response.headers.get('Content-Length')) > SEGMENT_BYTES)
        fail(502, 'The archive segment exceeds its size limit.')
      if (response.status === 200 && response.body) {
        // Check packet framing on this response, including tiny network chunks.
        // This is not codec/content verification; programme bounds use PDT.
        const reader = response.body.getReader()
        const cancel = () => void reader.cancel().catch(() => {})
        const parts: Uint8Array[] = []
        let size = 0
        signal.addEventListener('abort', cancel, { once: true })
        try {
          while (size < 188 * 3) {
            signal.throwIfAborted()
            const part = await reader.read()
            signal.throwIfAborted()
            if (part.done) break
            if (part.value.length > SEGMENT_BYTES - size)
              fail(502, 'The archive segment exceeds its size limit.')
            size += part.value.length
            parts.push(part.value)
          }
          first = parts.length === 1 ? parts[0] : Buffer.concat(parts, size)
        } finally {
          signal.removeEventListener('abort', cancel)
          reader.releaseLock()
        }
        check()
        if (size < 188) fail(502, new CatchupPlaylistError('media').message)
        for (let at = 0; at < Math.min(size, 188 * 3); at += 188)
          if (
            first[at] !== 0x47 ||
            first[at + 1] & 0x80 ||
            first[at + 3] & 0xc0 ||
            !(first[at + 3] & 0x30)
          )
            fail(502, new CatchupPlaylistError('media').message)
      }
    } catch (error) {
      await response.body?.cancel().catch(() => {})
      throw error
    }
    const headers = new Headers({
      'Content-Type': 'video/mp2t',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    const range = mediaRange(request.headers.get('Range'), response.headers.get('Content-Length'))
    if (range === false) {
      await response.body?.cancel().catch(() => {})
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': `bytes */${response.headers.get('Content-Length')}`,
          'Cache-Control': 'private, no-store',
        },
      })
    }
    const length = response.headers.get('Content-Length')
    if (length) headers.set('Content-Length', length)
    headers.set('Accept-Ranges', 'bytes')
    if (range) {
      headers.set('Content-Length', String(range.end - range.start + 1))
      headers.set('Content-Range', `bytes ${range.start}-${range.end}/${range.total}`)
    }
    const status = range ? 206 : 200
    if (request.method === 'HEAD' || !response.body) {
      await response.body?.cancel().catch(() => {})
      return new Response(null, { status, headers })
    }
    return new Response(
      rt.fence(session, guarded(store, attempt, response, first, signal, range)),
      {
        status,
        headers,
      },
    )
  })
}
export async function catchupStream(
  store: Store,
  profile: Profile,
  device: string,
  id: string,
  request: Request,
) {
  const incoming = new URL(request.url)
  for (const key of incoming.searchParams.keys())
    if (!['profile', 'resource'].includes(key)) fail(400, 'Unknown catch-up stream option.')
  const attempt = lookup(store, profile, device, id)
  const session = owned(store, attempt)
  verify(store, attempt)
  const raw = incoming.searchParams.getAll('resource')
  if (raw.length > 1) fail(400, 'Unknown catch-up stream option.')
  const playlist = (text: string) =>
    new Response(request.method === 'HEAD' ? null : text, {
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  if (!raw.length) return playlist(attempt.master ? attempt.master.text : attempt.variants[0].text!)
  const token = unseal(store, raw[0])
  if (
    token.l !== attempt.id ||
    token.c !== attempt.channel ||
    token.p !== attempt.programme ||
    token.q !== attempt.profile ||
    token.s !== attempt.start ||
    token.e !== attempt.end ||
    !Number.isInteger(token.v) ||
    !attempt.variants[token.v]
  )
    fail(403, 'This catch-up address is invalid. Choose the programme again.')
  const variant = attempt.variants[token.v]
  if (token.k === 'm' && attempt.master) return playlist(variant.text!)
  if (token.k !== 's' || !Number.isInteger(token.n) || !variant.urls[token.n])
    fail(403, 'This catch-up address is invalid. Choose the programme again.')
  return segment(store, catchupRuntime(store), attempt, session, variant.urls[token.n], request)
}

// ------------------------------------------------------------ management

function channelStatus(store: Store, rt: Rt, row: Row): TvCatchupChannelStatus {
  const found = candidate(store, rt, row.id)
  const decision =
    currentDecision(store, row.id) ??
    store.one(
      'SELECT * FROM tv_catchup_decisions WHERE channel_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      row.id,
    )
  // Evaluating also pauses a decision whose administrator lost authority.
  if (decision && decision.state === 'active') evaluate(store, rt, row.id)
  const latest = decision
    ? store.one('SELECT * FROM tv_catchup_decisions WHERE id=?', decision.id)!
    : null
  const confirmer = latest
    ? (store.one('SELECT name FROM profiles WHERE id=?', latest.actor_id)?.name ??
      'Unavailable profile')
    : ''
  let originAllowed = false
  if (found.ok) {
    const hour = Math.floor(Date.now() / 3600000) * 3600000
    originAllowed = rt.allowed(
      expandCatchup(
        found.template,
        rt.address(row.id),
        { start: hour - 3600000, end: hour, now: hour },
        'outward',
      ),
    )
  }
  return {
    channelId: row.id,
    name: row.name,
    number: row.number,
    revision: found.ok ? found.revision : null,
    declaration: found.ok
      ? {
          state: 'candidate',
          mode: found.template.mode,
          declaredDays: found.template.days,
          substitutions: found.template.tokens,
          originAllowed,
        }
      : found.state === 'none'
        ? { state: 'none' }
        : { state: 'unsupported', reason: found.reason },
    decision: latest
      ? {
          id: latest.id,
          state:
            latest.state === 'active' && (!found.ok || found.binding !== latest.binding)
              ? 'stale'
              : latest.state,
          reason: latest.reason ?? null,
          windowHours: latest.window_hours,
          confirmedAt: latest.created_at,
          confirmedBy: confirmer,
        }
      : null,
    guideMatched: guideState(store, row).status === 'matched',
  }
}
export async function catchupManagement(
  store: Store,
  fresh: () => Profile,
  query: URLSearchParams,
): Promise<TvCatchupManagement> {
  catchupAdministrator(store, fresh)
  ensureCatchupSchema(store)
  await prepareCatchupRuntime(store)
  catchupAdministrator(store, fresh)
  const rt = catchupRuntime(store),
    setting = catchupSetting(store)
  const q = (query.get('q') ?? '').trim().toLocaleLowerCase().slice(0, 100)
  const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 60))
  const rows = store
    .all('SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,name')
    .filter((r) => !q || String(r.name).toLocaleLowerCase().includes(q))
  // Channels with a declaration or a decision first; others are only counted.
  const relevant = rows.filter(
    (r) =>
      rt.hint(r.id) ||
      store.one('SELECT 1 FROM tv_catchup_decisions WHERE channel_id=? LIMIT 1', r.id),
  )
  return {
    protocol: 1,
    setting,
    loaded: rt.loaded(),
    total: relevant.length,
    channels: relevant.slice(0, limit).map((r) => channelStatus(store, rt, r)),
    activeLeases: activeCatchupLeases(store),
    events: store
      .all('SELECT * FROM tv_catchup_events ORDER BY at DESC,rowid DESC LIMIT 30')
      .map((e) => ({
        id: e.id,
        kind: e.kind,
        channelId: e.channel_id,
        at: e.at,
        detail: JSON.parse(e.detail),
      })),
  }
}
function reviewDto(store: Store, row: Row, facts: string[] = []): TvCatchupReview {
  const state = row.confirmed_at
    ? 'confirmed'
    : row.cancelled_at
      ? 'cancelled'
      : row.expires_at < Date.now()
        ? 'expired'
        : 'pending'
  return {
    id: row.id,
    channelId: row.channel_id,
    revision: String(row.binding).slice(0, 32),
    windowHours: row.window_hours,
    expiresAt: row.expires_at,
    state,
    facts,
    decisionId: row.decision_id ?? null,
  }
}
function reviewFacts(
  store: Store,
  rt: Rt,
  channelId: string,
  template: CatchupTemplate,
  hours: number,
) {
  const row = store.one('SELECT * FROM tv_channels WHERE id=?', channelId)!
  return [
    `Channel: ${row.name} (channel ${row.number}).`,
    `Declared mode: ${template.mode === 'append' ? 'append to the channel address' : 'full archive template'}; declared window ${template.days} day${template.days === 1 ? '' : 's'}.`,
    `Substitutions: ${template.tokens.join(' ')}.`,
    `Reviewed window: ${hours} hour${hours === 1 ? '' : 's'} of finished guide airings.`,
    'Only finished MPEG-TS HLS archives with an end marker play. Encrypted, fragmented-MP4, byte-range, low-latency and alternate-rendition archives are refused.',
    'Profiles with content limits play only airings with explicit, understood ratings whose provider media times stay inside the airing.',
    'Lantern cannot verify that the provider’s archive matches the guide. Unrestricted viewers see times as declared.',
    `The archive address stays on the server; it is bound to the current playlist, channel address and guide match.`,
  ]
}
export function reviewCatchup(
  store: Store,
  fresh: () => Profile,
  input: { channelId: string; revision: string; windowHours: number },
): TvCatchupReview {
  catchupAdministrator(store, fresh)
  ensureCatchupSchema(store)
  if (catchupSetting(store).state !== 'reviewed')
    fail(409, 'Set LANTERN_IPTV_CATCHUP=reviewed on the server before reviewing catch-up.')
  const rt = catchupRuntime(store)
  if (!rt.loaded()) fail(409, statusMessages.source)
  const found = candidate(store, rt, input.channelId)
  if (!found.ok) fail(409, found.reason)
  const ok = found as Extract<Candidate, { ok: true }>
  if (input.revision !== ok.revision)
    fail(409, 'This channel’s catch-up declaration or source changed. Reload and review it again.')
  if (input.windowHours > ok.template.days * 24)
    fail(409, 'Choose a window no longer than the channel declares.')
  const row = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', input.channelId)
  if (!row || guideState(store, row).status !== 'matched')
    fail(409, 'Match this channel to the programme guide before turning on catch-up.')
  const hour = Math.floor(Date.now() / 3600000) * 3600000
  if (
    !rt.allowed(
      expandCatchup(
        ok.template,
        rt.address(input.channelId),
        { start: hour - 3600000, end: hour, now: hour },
        'outward',
      ),
    )
  )
    fail(409, 'Allow this channel’s archive host in the IPTV configuration first.')
  const facts = reviewFacts(store, rt, input.channelId, ok.template, input.windowHours)
  return store.transaction(() => {
    // After the body and the write lock: the actor again, and the binding.
    const actor = catchupAdministrator(store, fresh)
    const again = candidate(store, rt, input.channelId)
    if (!again.ok || again.binding !== ok.binding)
      fail(
        409,
        'This channel’s catch-up declaration or source changed. Reload and review it again.',
      )
    store.run(
      'DELETE FROM tv_catchup_reviews WHERE confirmed_at IS NULL AND expires_at<?',
      Date.now() - 86400000,
    )
    if (
      store.one(
        'SELECT COUNT(*) n FROM tv_catchup_reviews WHERE confirmed_at IS NULL AND cancelled_at IS NULL AND expires_at>?',
        Date.now(),
      )!.n >= 100
    )
      fail(429, 'Too many catch-up reviews are open. Finish or cancel some first.')
    const id = newId(),
      now = Date.now()
    store.run(
      'INSERT INTO tv_catchup_reviews (id,channel_id,binding,window_hours,actor_id,actor_account_id,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)',
      id,
      input.channelId,
      ok.binding,
      input.windowHours,
      actor.id,
      actor.accountId,
      now,
      now + REVIEW_MS,
    )
    event(
      store,
      'review',
      { channel: input.channelId, review: id, actor: actor.id },
      { windowHours: input.windowHours },
    )
    return reviewDto(store, store.one('SELECT * FROM tv_catchup_reviews WHERE id=?', id)!, facts)
  })
}
export function catchupReview(store: Store, fresh: () => Profile, reviewId: string) {
  catchupAdministrator(store, fresh)
  ensureCatchupSchema(store)
  const row =
    store.one('SELECT * FROM tv_catchup_reviews WHERE id=?', reviewId) ??
    fail(404, 'This catch-up review no longer exists.')
  return reviewDto(store, row)
}
export function confirmCatchup(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
): TvCatchupReview {
  catchupAdministrator(store, fresh)
  ensureCatchupSchema(store)
  const rt = catchupRuntime(store)
  return store.transaction(() => {
    const actor = catchupAdministrator(store, fresh)
    const review =
      store.one('SELECT * FROM tv_catchup_reviews WHERE id=?', reviewId) ??
      fail(404, 'This catch-up review no longer exists. Review the channel again.')
    // Replay-safe: the same confirmation returns its own receipt, writing nothing.
    if (review.confirmed_at) return reviewDto(store, review)
    if (review.cancelled_at) fail(409, 'This catch-up review was cancelled.')
    if (review.expires_at < Date.now())
      fail(409, 'This catch-up review expired. Review the channel again.')
    if (review.actor_id !== actor.id)
      fail(409, 'Confirm this review from the profile that started it.')
    if (catchupSetting(store).state !== 'reviewed')
      fail(409, 'Set LANTERN_IPTV_CATCHUP=reviewed on the server before confirming catch-up.')
    if (!rt.loaded()) fail(409, statusMessages.source)
    const found = candidate(store, rt, review.channel_id)
    if (!found.ok || found.binding !== review.binding)
      fail(409, 'This channel’s catch-up declaration or source changed. Review it again.')
    const row = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', review.channel_id)
    if (!row || guideState(store, row).status !== 'matched')
      fail(409, 'Match this channel to the programme guide before turning on catch-up.')
    const now = Date.now(),
      decision = newId()
    for (const prior of store.all(
      "SELECT id FROM tv_catchup_decisions WHERE channel_id=? AND state<>'disabled'",
      review.channel_id,
    )) {
      store.run(
        "UPDATE tv_catchup_decisions SET state='disabled',reason='replaced',updated_at=? WHERE id=?",
        now,
        prior.id,
      )
      event(store, 'replaced', { channel: review.channel_id, decision: prior.id, actor: actor.id })
    }
    store.run(
      "INSERT INTO tv_catchup_decisions VALUES (?,?,?,?,'active',NULL,?,?,?,?,?)",
      decision,
      review.channel_id,
      review.binding,
      review.window_hours,
      actor.id,
      actor.accountId,
      review.id,
      now,
      now,
    )
    store.run(
      'UPDATE tv_catchup_reviews SET confirmed_at=?,decision_id=? WHERE id=?',
      now,
      decision,
      review.id,
    )
    event(
      store,
      'confirmed',
      { channel: review.channel_id, decision, review: review.id, actor: actor.id },
      { windowHours: review.window_hours },
    )
    return reviewDto(store, store.one('SELECT * FROM tv_catchup_reviews WHERE id=?', review.id)!)
  })
}
export function cancelCatchupReview(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
): TvCatchupReview {
  catchupAdministrator(store, fresh)
  ensureCatchupSchema(store)
  return store.transaction(() => {
    const actor = catchupAdministrator(store, fresh)
    const review =
      store.one('SELECT * FROM tv_catchup_reviews WHERE id=?', reviewId) ??
      fail(404, 'This catch-up review no longer exists.')
    if (review.confirmed_at) fail(409, 'This catch-up review was already confirmed.')
    if (!review.cancelled_at) {
      store.run('UPDATE tv_catchup_reviews SET cancelled_at=? WHERE id=?', Date.now(), review.id)
      event(store, 'cancelled', { channel: review.channel_id, review: review.id, actor: actor.id })
    }
    return reviewDto(store, store.one('SELECT * FROM tv_catchup_reviews WHERE id=?', review.id)!)
  })
}
export function disableCatchup(store: Store, fresh: () => Profile, decisionId: string) {
  catchupAdministrator(store, fresh)
  ensureCatchupSchema(store)
  return store.transaction(() => {
    const actor = catchupAdministrator(store, fresh)
    const decision =
      store.one('SELECT * FROM tv_catchup_decisions WHERE id=?', decisionId) ??
      fail(404, 'This catch-up decision no longer exists.')
    if (decision.state !== 'disabled') {
      store.run(
        "UPDATE tv_catchup_decisions SET state='disabled',reason='operator',updated_at=? WHERE id=?",
        Date.now(),
        decision.id,
      )
      event(store, 'disabled', {
        channel: decision.channel_id,
        decision: decision.id,
        actor: actor.id,
      })
    }
    return { ok: true as const, decisionId: decision.id, state: 'disabled' as const }
  })
}
/**
 * Restore contract (mirrored inline in operations.ts restoreBackup): every
 * decision is disabled, unconfirmed reviews are removed; confirmed review
 * receipts and the audit trail are kept.
 */
export const CATCHUP_RESTORE_SQL = [
  "INSERT INTO tv_catchup_events (id,channel_id,decision_id,review_id,kind,actor_id,detail,at) SELECT lower(hex(randomblob(16))),channel_id,id,NULL,'restored',NULL,'{}',CAST(strftime('%s','now') AS INTEGER)*1000 FROM tv_catchup_decisions WHERE state<>'disabled'",
  "UPDATE tv_catchup_decisions SET state='disabled',reason='restored',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state<>'disabled'",
  'DELETE FROM tv_catchup_reviews WHERE confirmed_at IS NULL',
]
