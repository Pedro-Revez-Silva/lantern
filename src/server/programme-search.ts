/**
 * Cross-channel upcoming programme title search, exact airing review and the
 * reviewed-airing contract used by recording confirmation. See
 * docs/programme-search.md.
 *
 * Read side: the only write either GET may cause is the existing guide refresh
 * policy (refreshTv without force). No playback, progress, history, request,
 * favourite, rule or recording state is created, and no provider is opened
 * beyond that ordinary playlist/guide refresh.
 */
import type {
  Profile,
  TvProgramme,
  TvProgrammeChannel,
  TvProgrammeReview,
  TvProgrammeSearch,
  TvProgrammeSearchResult,
} from '../lib/types.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { refreshTv, programmeSearchRuntime, recordingConfigurationKey } from './tv.ts'
import {
  guideState,
  guideKey,
  guideCurrent,
  playlistKey,
  classificationAge,
  channelClassificationKey,
  classifyProgramme,
  storedProgramme,
} from './tv-guide.ts'
import type { ReviewedAiringCheck } from './dvr.ts'

export const programmeSearchLimits = {
  page: 40,
  horizonMs: 7 * 86400000,
  durationMs: 8 * 3600000,
  queryMin: 2,
  queryMax: 100,
  cursor: 1024,
} as const

const CHANNEL = /^tv-[a-f0-9]{24}$/
const PROGRAMME = /^(tv-[a-f0-9]{24})-[a-f0-9]{32}$/
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const REVIEW = /^([a-f0-9]{32})\.([a-f0-9]{64})$/
const unavailable = 'This programme is no longer available. Search again for current airings.'
const changed =
  'This airing changed or has started since you reviewed it. Review the programme again before recording.'
const stale = 'The programme guide or your access changed. Search again for current airings.'

/** Literal, case-insensitive title matching: canonical (NFC) form, locale-independent case. */
export const programmeTitleKey = (value: string) => value.normalize('NFC').toLowerCase()

/** Strict query parameters: only `allowed` (plus the global `profile` guard), once each. */
function parameters(query: URLSearchParams, allowed: string[]) {
  const seen = new Map<string, string>()
  for (const [key, value] of query) {
    if (key !== 'profile' && !allowed.includes(key))
      fail(400, 'Unknown programme search parameter.')
    if (seen.has(key)) fail(400, 'Send each programme search parameter once.')
    seen.set(key, value)
  }
  return seen
}
export function programmeQuery(raw: string | undefined) {
  const value = (raw ?? '').trim(),
    length = Array.from(value).length
  if (
    length < programmeSearchLimits.queryMin ||
    length > programmeSearchLimits.queryMax ||
    /[\u0000-\u001f\u007f]/.test(value)
  )
    fail(400, 'Enter 2 to 100 characters of a programme title.')
  return value
}

const visible = (store: Store, profile: Profile, row: Row) => {
  if (profile.ageLimit == null) return true
  const age = classificationAge(store, row)
  return age != null && age <= profile.ageLimit
}
type Runtime = ReturnType<typeof programmeSearchRuntime>
/** Present, non-demo, profile-visible channels with a current matched guide and source. */
function eligible(store: Store, profile: Profile, runtime: Runtime, row: Row | undefined) {
  return (
    !!row &&
    !!store.options.iptvPlaylist &&
    !!row.present &&
    !row.sample &&
    visible(store, profile, row) &&
    guideState(store, row).status === 'matched' &&
    runtime.channel(row.id)
  )
}
const channelDto = (store: Store, row: Row): TvProgrammeChannel => ({
  id: row.id,
  name: row.name,
  number: row.number,
  group: row.channel_group,
  ageRating: classificationAge(store, row),
})
/** Future start within the horizon, known end, positive duration of at most eight hours. */
function inScope(start: string, end: string | null, now: number, until: number) {
  if (!end) return false
  const s = Date.parse(start),
    e = Date.parse(end)
  return (
    Number.isFinite(s) &&
    Number.isFinite(e) &&
    s > now &&
    s <= until &&
    e > s &&
    e - s <= programmeSearchLimits.durationMs
  )
}
const updatedAt = (store: Store) =>
  store.one("SELECT value FROM settings WHERE key='tv_updated_at'")?.value ?? null

/** Guide, source, mapping, classification and rating-rule revision seen by this profile. */
function revision(store: Store, profile: Profile, channels: Row[]) {
  return digest(
    JSON.stringify([
      'programme-search-v1',
      profile.id,
      profile.accountId,
      profile.ageLimit,
      guideKey(store),
      playlistKey(store),
      updatedAt(store),
      channels.map((c) => [
        c.id,
        c.number,
        c.name,
        classificationAge(store, c),
        channelClassificationKey(store, c.id),
        guideState(store, c).guideId,
        recordingConfigurationKey(store, c.id),
      ]),
      store
        .all(
          'SELECT system,value,age FROM tv_rating_rules WHERE source_key=? ORDER BY system,value',
          guideKey(store),
        )
        .map((r) => [r.system, r.value, r.age]),
    ]),
  ).slice(0, 32)
}
type Cursor = { s: string; n: number; c: string; p: string; u: number; b: string }
function readCursor(raw: string): Cursor {
  try {
    if (raw.length > programmeSearchLimits.cursor || !/^[A-Za-z0-9_-]+$/.test(raw))
      throw new Error()
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).sort().join() !== 'b,c,n,p,s,u,v' ||
      value.v !== 1 ||
      typeof value.s !== 'string' ||
      !ISO.test(value.s) ||
      !Number.isSafeInteger(value.n) ||
      typeof value.c !== 'string' ||
      !CHANNEL.test(value.c) ||
      typeof value.p !== 'string' ||
      PROGRAMME.exec(value.p)?.[1] !== value.c ||
      !Number.isSafeInteger(value.u) ||
      typeof value.b !== 'string' ||
      !/^[a-f0-9]{32}$/.test(value.b)
    )
      throw new Error()
    return value
  } catch {
    return fail(400, 'This programme results page is invalid. Search again.')
  }
}
const writeCursor = (cursor: Cursor) =>
  Buffer.from(JSON.stringify({ v: 1, ...cursor })).toString('base64url')
type Key = [string, number, string, string]
const compare = (a: Key, b: Key) =>
  a[0] < b[0]
    ? -1
    : a[0] > b[0]
      ? 1
      : a[1] - b[1] || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : a[3] < b[3] ? -1 : a[3] > b[3] ? 1 : 0)
function fullProgramme(store: Store, programmeId: string, channelId: string) {
  return store.one(
    `SELECT p.*,r.ratings,e.evidence episode_evidence FROM tv_programmes p LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
    LEFT JOIN tv_programme_episode_evidence e ON e.programme_id=p.id WHERE p.id=? AND p.channel_id=?`,
    programmeId,
    channelId,
  )
}

function emptySearch(
  store: Store,
  state: TvProgrammeSearch['state'],
  message: string | null,
  query: string,
  now: number,
  warning: string | null,
): TvProgrammeSearch {
  return {
    state,
    message,
    query,
    serverTime: new Date(now).toISOString(),
    horizonEnd: new Date(now + programmeSearchLimits.horizonMs).toISOString(),
    updatedAt: updatedAt(store),
    warning,
    results: [],
    nextCursor: null,
  }
}

/**
 * One page of visible future airings whose title contains the query.
 * `fresh` re-resolves the active profile after the guide refresh wait.
 */
export async function searchProgrammes(
  store: Store,
  fresh: () => Profile,
  query: URLSearchParams,
): Promise<TvProgrammeSearch> {
  const input = parameters(query, ['q', 'cursor'])
  const text = programmeQuery(input.get('q'))
  const cursor = input.has('cursor') ? readCursor(input.get('cursor')!) : null
  await refreshTv(store)
  const profile = fresh(),
    now = Date.now(),
    runtime = programmeSearchRuntime(store)
  if (!store.options.iptvPlaylist)
    return emptySearch(
      store,
      'not-configured',
      'Live TV is not connected. An administrator can configure an IPTV playlist and programme guide.',
      text,
      now,
      null,
    )
  if (runtime.problem || !runtime.loaded)
    return emptySearch(
      store,
      'unavailable',
      runtime.problem
        ? 'Live TV settings need an administrator before programmes can be searched.'
        : 'Live TV could not be refreshed. Try again later.',
      text,
      now,
      runtime.warning,
    )
  const channels = guideCurrent(store)
    ? store
        .all('SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,id')
        .filter((row) => eligible(store, profile, runtime, row))
    : []
  if (!store.options.iptvGuide || !channels.length)
    return emptySearch(
      store,
      'no-guide',
      'No channel available to this profile has a current programme guide.',
      text,
      now,
      runtime.warning,
    )
  const until = cursor ? cursor.u : now + programmeSearchLimits.horizonMs
  const needle = programmeTitleKey(text)
  const binding = digest(JSON.stringify([revision(store, profile, channels), needle, until])).slice(
    0,
    32,
  )
  if (
    cursor &&
    (cursor.b !== binding || until <= now || until > now + programmeSearchLimits.horizonMs)
  )
    fail(409, stale)
  const byId = new Map(channels.map((c) => [c.id, c]))
  // Access is decided per (channel, rating labels) before any title is compared.
  const restricted = new Map<string, boolean>()
  const hidden = (channel: Row, ratings: string | null) => {
    if (profile.ageLimit == null) return false
    const key = `${channel.id}\u0000${ratings ?? '[]'}`
    let value = restricted.get(key)
    if (value === undefined) {
      value = classifyProgramme(store, profile, channel, {
        id: '',
        title: '',
        description: '',
        start: '',
        end: null,
        category: '',
        ratings: JSON.parse(ratings ?? '[]'),
        ageRating: null,
        restricted: false,
      }).restricted
      restricted.set(key, value)
    }
    return value
  }
  const after: Key | null = cursor ? [cursor.s, cursor.n, cursor.c, cursor.p] : null
  const matches: { key: Key; channel: Row }[] = []
  for (const row of store.all(
    `SELECT p.id,p.channel_id,p.title,p.starts_at,p.ends_at,r.ratings FROM tv_programmes p
    LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
    WHERE p.channel_id IN (SELECT value FROM json_each(?)) AND p.starts_at>? AND p.starts_at<=? AND p.ends_at IS NOT NULL`,
    JSON.stringify(channels.map((c) => c.id)),
    new Date(now).toISOString(),
    new Date(until).toISOString(),
  )) {
    const channel = byId.get(row.channel_id)!
    if (hidden(channel, row.ratings)) continue
    if (!programmeTitleKey(row.title).includes(needle)) continue
    if (!inScope(row.starts_at, row.ends_at, now, until)) continue
    const key: Key = [row.starts_at, channel.number, channel.id, row.id]
    if (after && compare(key, after) <= 0) continue
    matches.push({ key, channel })
  }
  matches.sort((a, b) => compare(a.key, b.key))
  const page = matches.slice(0, programmeSearchLimits.page)
  const results: TvProgrammeSearchResult[] = []
  for (const match of page) {
    const programme = classifyProgramme(
      store,
      profile,
      match.channel,
      storedProgramme(fullProgramme(store, match.key[3], match.channel.id)!),
    )
    // Already filtered; kept as a final guard so a restricted row is never sent.
    if (programme.restricted) continue
    results.push({ channel: channelDto(store, match.channel), programme })
  }
  const last = page[page.length - 1]
  return {
    state: 'ok',
    message: null,
    query: text,
    serverTime: new Date(now).toISOString(),
    horizonEnd: new Date(until).toISOString(),
    updatedAt: updatedAt(store),
    warning: runtime.warning,
    results,
    nextCursor:
      matches.length > programmeSearchLimits.page && last
        ? writeCursor({
            s: last.key[0],
            n: last.key[1],
            c: last.key[2],
            p: last.key[3],
            u: until,
            b: binding,
          })
        : null,
  }
}

/**
 * The exact airing as this profile may review it now, or null. `facts` binds
 * the profile's access, the channel, its classification, guide mapping and
 * source configuration, and every programme field shown for review.
 */
function airing(store: Store, profile: Profile, channelId: string, programmeId: string) {
  if (!CHANNEL.test(channelId) || PROGRAMME.exec(programmeId)?.[1] !== channelId) return null
  const runtime = programmeSearchRuntime(store),
    now = Date.now()
  const channel = store.one('SELECT * FROM tv_channels WHERE id=?', channelId)
  if (!channel || !guideCurrent(store) || !eligible(store, profile, runtime, channel)) return null
  const row = fullProgramme(store, programmeId, channelId)
  if (!row) return null
  const programme = classifyProgramme(store, profile, channel, storedProgramme(row))
  if (
    programme.restricted ||
    !inScope(row.starts_at, row.ends_at, now, now + programmeSearchLimits.horizonMs)
  )
    return null
  const state = guideState(store, channel)
  const facts = JSON.stringify([
    'reviewed-airing-v1',
    profile.id,
    profile.accountId,
    profile.ageLimit,
    channel.id,
    channel.name,
    channel.number,
    channel.channel_group,
    classificationAge(store, channel),
    channelClassificationKey(store, channel.id),
    guideKey(store),
    state.mode,
    state.guideId,
    recordingConfigurationKey(store, channel.id),
    row.id,
    row.title,
    row.description,
    row.category,
    row.starts_at,
    row.ends_at,
    row.ratings ?? '[]',
    row.episode_evidence ?? null,
    programme.ageRating,
  ])
  return { channel, programme: programme as TvProgramme & { end: string }, facts, runtime }
}
const sealReview = (nonce: string, facts: string) => digest(`${nonce}:${facts}`)

/** Exact programme detail for review; one uniform 404 for every unavailable case. */
export async function reviewProgramme(
  store: Store,
  fresh: () => Profile,
  channelId: string,
  programmeId: string,
  query: URLSearchParams,
): Promise<TvProgrammeReview> {
  parameters(query, [])
  if (!CHANNEL.test(channelId) || PROGRAMME.exec(programmeId)?.[1] !== channelId)
    fail(404, unavailable)
  await refreshTv(store)
  const profile = fresh()
  const found = airing(store, profile, channelId, programmeId) ?? fail(404, unavailable)
  const nonce = id()
  const reason = !store.options.recordingsRoot
    ? 'An administrator must configure recording storage first.'
    : !profile.canRecord
      ? 'Recording is disabled for this profile or household.'
      : null
  return {
    channel: channelDto(store, found.channel),
    programme: found.programme,
    serverTime: new Date().toISOString(),
    updatedAt: updatedAt(store),
    warning: found.runtime.warning,
    review: `${nonce}.${sealReview(nonce, found.facts)}`,
    recording: { allowed: reason == null, reason },
  }
}

const ready = new WeakSet<Store>()
export function ensureProgrammeReviewReceipts(store: Store) {
  if (ready.has(store)) return
  store.db.exec(`CREATE TABLE IF NOT EXISTS tv_programme_review_receipts (
    review TEXT NOT NULL,profile_id TEXT NOT NULL,options TEXT NOT NULL,
    recording_id TEXT NOT NULL,created_at INTEGER NOT NULL,
    PRIMARY KEY(review,profile_id,options)
  )`)
  ready.add(store)
}
export const reviewPattern = REVIEW

/**
 * Reviewed-airing contract for scheduleRecording. The client's token is never
 * trusted for times or source: it only states which server facts were shown.
 * A retry of the same confirmation (actor, review and options) returns that
 * recording's current state; any change to the airing requires a new review.
 */
export function reviewedAiring(
  store: Store,
  review: string,
  channelId: string,
  programmeId: string,
  options: { paddingBeforeSeconds: number; paddingAfterSeconds: number; priority: number },
) {
  const match = REVIEW.exec(review) ?? fail(400, 'Review this programme again before recording.')
  const [, nonce, seal] = match
  ensureProgrammeReviewReceipts(store)
  const key = digest(review),
    bound = JSON.stringify([
      channelId,
      programmeId,
      options.paddingBeforeSeconds,
      options.paddingAfterSeconds,
      options.priority,
    ])
  const state = { outcome: 'created' as 'created' | 'existing' }
  const check: ReviewedAiringCheck = {
    replay(p) {
      const receipt = store.one(
        'SELECT recording_id FROM tv_programme_review_receipts WHERE review=? AND profile_id=? AND options=?',
        key,
        p.id,
        bound,
      )
      if (!receipt) return null
      if (
        !store.one(
          'SELECT id FROM dvr_recordings WHERE id=? AND profile_id=?',
          receipt.recording_id,
          p.id,
        )
      )
        fail(
          409,
          'This confirmation’s recording is no longer available. Review the programme again.',
        )
      state.outcome = 'existing'
      return receipt.recording_id
    },
    verify(p, channel) {
      const found = channel.id === channelId ? airing(store, p, channelId, programmeId) : null
      if (!found || sealReview(nonce, found.facts) !== seal) fail(409, changed)
    },
    remember(p, recording) {
      const now = Date.now()
      store.run(
        'DELETE FROM tv_programme_review_receipts WHERE created_at<?',
        now - programmeSearchLimits.horizonMs - 86400000,
      )
      store.run(
        'INSERT INTO tv_programme_review_receipts VALUES (?,?,?,?,?)',
        key,
        p.id,
        bound,
        recording,
        now,
      )
    },
  }
  return { check, outcome: () => state.outcome }
}

/** HTTP adapter: `GET tv/programmes` and `GET tv/programmes/:channel/:programme`. */
export async function routeProgrammeSearch(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query } = context
  if (path !== 'tv/programmes' && !path.startsWith('tv/programmes/')) return null
  if (method !== 'GET') return fail(404, 'Unknown programme search endpoint.')
  const [, , channelId, programmeId, extra] = path.split('/')
  if (channelId === undefined)
    return { status: 200, body: await searchProgrammes(store, fresh, query) }
  if (programmeId === undefined || extra !== undefined) return fail(404, unavailable)
  return {
    status: 200,
    // Identifiers are plain [a-z0-9-]; an encoded or malformed segment is unavailable.
    body: await reviewProgramme(store, fresh, channelId, programmeId, query),
  }
}
