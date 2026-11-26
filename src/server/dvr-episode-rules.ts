/**
 * Reviewed guide-to-native episode links and native-episode recording rules
 * (docs/dvr-episode-identity.md).
 *
 * Links: a native administrator reviews ONE current broadcast carrying ONE
 * episode-scoped guide identifier and explicitly links that identifier (in
 * the broadcast's trusted guide namespace) to ONE existing Lantern episode, or
 * retires the current link. Nothing is matched by title or numbering.
 *
 * Rules: a recording-permitted profile records, on an explicit set of
 * channels, airings whose reviewed link names an episode of one series (all
 * episodes including later additions, or an explicit list). Each Lantern
 * episode is scheduled at most once per owner across all these rules,
 * broadcasts and channels. Every schedule goes through dvr.ts
 * scheduleRecording with a ReviewedAiringCheck whose verify/remember run in
 * the insert transaction, so the claim and the immutable identity snapshot
 * commit atomically with the recording. Exact-title rules (dvr-rules.ts) are
 * unchanged apart from sharing the 25-rule limit.
 */
import { z } from 'zod'
import { setImmediate as yieldToEvents } from 'node:timers/promises'
import type { Profile, TvProgramme } from '../lib/types.ts'
import {
  episodeIdentityLimits as LIMITS,
  episodeIdentityReasons as reasons,
  type EpisodeIdentityClass,
  type EpisodeLinkCandidate,
  type EpisodeLinkCandidates,
  type EpisodeLinkHistoryEntry,
  type EpisodeLinkList,
  type EpisodeLinkPreview,
  type EpisodeLinkReceipt,
  type EpisodeLinkSummary,
  type EpisodeRule,
  type EpisodeRuleChoices,
  type EpisodeRuleMatch,
  type EpisodeRulePreview,
  type EpisodeRuleReceipt,
  type EpisodeRules,
  type EpisodeRuleScopeFacts,
  type GuideBroadcastFacts,
  type NativeEpisodeFacts,
} from '../lib/dvr-episode-identity.ts'
import {
  airingPolicyLabel,
  dvrRuleAiringPolicies,
  guideEpisodeLabel,
  guideEpisodeText,
  isDvrRuleAiringPolicy,
  type DvrRuleAiringPolicy,
  type GuideEpisodeEvidence,
} from '../lib/guide-evidence.ts'
import { dvrRuleLimits } from '../lib/dvr-rules.ts'
import { Store, digest, fail, id, HttpError, type Row } from './store.ts'
import { profileDto, requireManager, visible } from './domain.ts'
import { scheduleRecording, changeRecording, type ReviewedAiringCheck } from './dvr.ts'
import { ensureDvrRuleSchema, ownedRecordingRules } from './dvr-rules.ts'
import { newOnlyCheck } from './guide-evidence.ts'
import {
  programmeSearchRuntime,
  recordingChannel,
  recordingConfigurationKey,
  refreshTv,
} from './tv.ts'
import {
  classificationAge,
  classifyProgramme,
  guideCurrent,
  guideEvidenceNamespace,
  guideState,
  storedProgramme,
} from './tv-guide.ts'
import {
  currentEvidence,
  currentLink,
  ensureEpisodeIdentitySchema,
  episodeClaim,
  episodeIdentityKey,
  evidenceGuard,
  linkedEpisode,
  programmeIdentity,
  saveEpisodeSnapshot,
  scopedIdentifiers,
  type ProgrammeIdentity,
} from './episode-identity.ts'

const PREVIEW_MS = LIMITS.previewMinutes * 60000
const REPLAY_MS = LIMITS.replayHours * 3600000
const HORIZON_MS = LIMITS.horizonDays * 86400000
const CHANNEL = /^tv-[a-f0-9]{24}$/
const HANDLE = /^((tv-[a-f0-9]{24})-[a-f0-9]{32})\.([0-7])$/
const PREVIEW_ID = /^[a-f0-9]{32}$/
const unavailableAiring =
  'This airing is no longer available for review. Load the current guide airings again.'
const changedAiring =
  'This airing, its guide identifier or the chosen episode changed since the review. Review it again.'

function ensure(store: Store) {
  ensureDvrRuleSchema(store)
  ensureEpisodeIdentitySchema(store)
}

// ----------------------------------------------------------------- authority

function requireNativeAdmin(store: Store, profile: Profile) {
  requireManager(store, profile, true)
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot review episode links. Use a native administrator account.')
}
function ownerRow(store: Store, profileId: string) {
  return store.one(
    'SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record,a.disabled account_disabled FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?',
    profileId,
  )
}
function ownerProblem(store: Store, profileId: string): string | null {
  const r = ownerRow(store, profileId)
  if (!r || r.disabled || r.account_disabled || r.account_id === 'demo-household')
    return 'The rule owner is unavailable.'
  if (!profileDto(r).canRecord) return 'Recording is disabled for the rule owner or household.'
  return null
}
function ruleOwner(store: Store, profileId: string): Profile {
  const problem = ownerProblem(store, profileId)
  if (problem) fail(403, problem)
  return profileDto(ownerRow(store, profileId)!)
}
function seriesFor(store: Store, profile: Profile, titleId: string) {
  const title = store.one("SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", titleId)
  if (!title || !visible(profile, title))
    return fail(404, 'This series is not available for this profile.')
  return title
}

// ------------------------------------------------------------------ helpers

function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input ?? {})
  return result.success ? result.data : fail(400, message)
}
function parameters(query: URLSearchParams, allowed: string[]) {
  const seen = new Map<string, string>()
  for (const [key, value] of query) {
    if (key !== 'profile' && !allowed.includes(key)) fail(400, 'Unknown parameter.')
    if (seen.has(key)) fail(400, 'Send each parameter once.')
    seen.set(key, value)
  }
  return seen
}
function searchText(raw: string | undefined) {
  if (raw === undefined) return null
  const value = raw.trim(),
    length = Array.from(value).length
  if (!value) return null
  if (length < LIMITS.queryMin || length > LIMITS.queryMax || /[\u0000-\u001f\u007f]/.test(value))
    fail(400, 'Enter 2 to 100 characters to search.')
  return value.normalize('NFC').toLowerCase()
}
type Runtime = ReturnType<typeof programmeSearchRuntime>
/** Present, non-demo channel visible to the profile, with a current matched guide and source. */
function eligibleChannel(store: Store, profile: Profile, runtime: Runtime, row: Row | undefined) {
  if (!row || !row.present || row.sample || !store.options.iptvPlaylist) return false
  const age = classificationAge(store, row)
  if (profile.ageLimit != null && (age == null || age > profile.ageLimit)) return false
  return guideState(store, row).status === 'matched' && runtime.channel(row.id)
}
const programmeOf = (row: Row): TvProgramme =>
  storedProgramme({ ...row, episode_evidence: row.episode_evidence ?? null })
function nativeFacts(
  store: Store,
  episodeId: string | null | undefined,
): NativeEpisodeFacts | null {
  if (!episodeId) return null
  const row = store.one(
    "SELECT e.*,t.name series_name FROM episodes e JOIN titles t ON t.id=e.title_id WHERE e.id=? AND t.kind='series'",
    episodeId,
  )
  return row
    ? {
        titleId: row.title_id,
        seriesName: row.series_name,
        episodeId: row.id,
        season: row.season,
        number: row.number,
        name: row.name,
      }
    : null
}
function broadcastFacts(
  store: Store,
  viewer: Profile,
  channel: Row,
  programme: Row,
): GuideBroadcastFacts {
  const shown = classifyProgramme(store, viewer, channel, programmeOf(programme))
  return {
    programmeId: programme.id,
    channelId: channel.id,
    channelName: channel.name,
    channelNumber: channel.number,
    title: shown.title,
    start: programme.starts_at,
    end: programme.ends_at ?? null,
    guideEpisode: shown.restricted ? null : (shown.guideEpisode ?? null),
  }
}
function linkSummary(store: Store, link: Row): EpisodeLinkSummary {
  const native = linkedEpisode(store, link)
  return {
    id: link.id,
    identityClass: link.identity_class,
    native: native
      ? {
          titleId: native.title.id,
          seriesName: native.title.name,
          episodeId: native.episode.id,
          season: native.episode.season,
          number: native.episode.number,
          name: native.episode.name,
        }
      : null,
    guideTitle: link.guide_title,
    guideEpisodeText: link.guide_episode,
    reviewedAt: link.created_at,
    reviewedBy: store.one('SELECT name FROM profiles WHERE id=?', link.actor_id)?.name ?? null,
    problem: native ? null : reasons.native,
  }
}
const updatedAt = (store: Store) =>
  store.one("SELECT value FROM settings WHERE key='tv_updated_at'")?.value ?? ''

// -------------------------------------------------------- link candidates

type CandidateKey = [string, number, string, string, number]
const compareKeys = (a: CandidateKey, b: CandidateKey) => {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1
    if (a[i] > b[i]) return 1
  }
  return 0
}
function readCursor(raw: string, binding: string): CandidateKey {
  try {
    if (raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error()
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (
      !Array.isArray(value?.k) ||
      value.k.length !== 5 ||
      value.b !== binding ||
      typeof value.k[0] !== 'string' ||
      !Number.isSafeInteger(value.k[1]) ||
      typeof value.k[2] !== 'string' ||
      typeof value.k[3] !== 'string' ||
      !Number.isSafeInteger(value.k[4])
    )
      throw new Error()
    return value.k
  } catch {
    return fail(409, 'The guide changed since this page was loaded. Load the airings again.')
  }
}

/**
 * Current or upcoming (seven days) broadcasts visible to the administrator
 * that carry a supported episode-scoped identifier in their channel's
 * trusted namespace, one entry per distinct identifier (its earliest airing).
 * Read-only apart from the ordinary non-forced guide refresh.
 */
export async function episodeLinkCandidates(
  store: Store,
  fresh: () => Profile,
  query: URLSearchParams,
): Promise<EpisodeLinkCandidates> {
  ensure(store)
  const input = parameters(query, ['q', 'cursor'])
  const needle = searchText(input.get('q'))
  requireNativeAdmin(store, fresh())
  await refreshTv(store)
  const profile = fresh()
  requireNativeAdmin(store, profile)
  const now = Date.now(),
    runtime = programmeSearchRuntime(store)
  const empty = (state: EpisodeLinkCandidates['state'], message: string) => ({
    state,
    message,
    serverTime: new Date(now).toISOString(),
    items: [],
    nextCursor: null,
  })
  if (!store.options.iptvPlaylist)
    return empty('not-configured', 'Live TV is not connected, so there are no guide airings.')
  if (runtime.problem || !runtime.loaded)
    return empty('unavailable', 'Live TV could not be refreshed. Try again later.')
  const channels = guideCurrent(store)
    ? store
        .all('SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,id')
        .filter((row) => eligibleChannel(store, profile, runtime, row))
    : []
  if (!store.options.iptvGuide || !channels.length)
    return empty('no-guide', 'No channel available to this profile has a current programme guide.')
  const byId = new Map(channels.map((c) => [c.id, c]))
  const binding = digest(
    JSON.stringify([
      'episode-link-candidates-v1',
      profile.id,
      profile.ageLimit,
      needle,
      updatedAt(store),
      channels.map((c) => c.id),
    ]),
  ).slice(0, 32)
  const after = input.has('cursor') ? readCursor(input.get('cursor')!, binding) : null
  const groups = new Map<
    string,
    {
      key: CandidateKey
      channel: Row
      programme: Row
      slot: number
      kind: EpisodeIdentityClass
      airings: number
      identityKey: string
    }
  >()
  const namespaces = new Map<string, string>()
  for (const row of store.all(
    `SELECT p.*,r.ratings,e.namespace evidence_namespace,e.evidence episode_evidence FROM tv_programmes p
     JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
     LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
     WHERE p.channel_id IN (SELECT value FROM json_each(?)) AND p.ends_at IS NOT NULL AND p.ends_at>? AND p.starts_at<?
     ORDER BY p.starts_at,p.id LIMIT ?`,
    JSON.stringify(channels.map((c) => c.id)),
    new Date(now).toISOString(),
    new Date(now + HORIZON_MS).toISOString(),
    LIMITS.candidateScan,
  )) {
    const channel = byId.get(row.channel_id)!
    if (!namespaces.has(channel.id)) {
      const state = guideState(store, channel)
      namespaces.set(
        channel.id,
        state.guideId ? guideEvidenceNamespace(store, state.guideId, channel.id) : '',
      )
    }
    if (row.evidence_namespace !== namespaces.get(channel.id)) continue
    if (classifyProgramme(store, profile, channel, programmeOf(row)).restricted) continue
    if (needle && !String(row.title).normalize('NFC').toLowerCase().includes(needle)) continue
    const evidence = JSON.parse(row.episode_evidence) as GuideEpisodeEvidence
    if (!evidenceGuard(evidence)) continue
    const scoped = scopedIdentifiers(evidence)
    if (!scoped.ok) continue
    for (const item of scoped.items) {
      const identityKey = episodeIdentityKey(row.evidence_namespace, item.system, item.value)
      const prior = groups.get(identityKey)
      if (prior) {
        prior.airings++
        continue
      }
      groups.set(identityKey, {
        key: [row.starts_at, channel.number, channel.id, row.id, item.slot],
        channel,
        programme: row,
        slot: item.slot,
        kind: item.kind,
        airings: 1,
        identityKey,
      })
    }
  }
  const ordered = [...groups.values()]
    .filter((g) => !after || compareKeys(g.key, after) > 0)
    .sort((a, b) => compareKeys(a.key, b.key))
  const page = ordered.slice(0, LIMITS.candidatesPage)
  const items: EpisodeLinkCandidate[] = page.map((g) => {
    const link = currentLink(store, g.identityKey)
    return {
      handle: `${g.programme.id}.${g.slot}`,
      identityClass: g.kind,
      broadcast: broadcastFacts(store, profile, g.channel, g.programme),
      airings: g.airings,
      current: link ? linkSummary(store, link) : null,
    }
  })
  const last = page[page.length - 1]
  return {
    state: 'ok',
    message: items.length
      ? null
      : 'No current or upcoming airing on your channels carries a supported episode identifier.',
    serverTime: new Date(now).toISOString(),
    items,
    nextCursor:
      ordered.length > page.length && last
        ? Buffer.from(JSON.stringify({ k: last.key, b: binding })).toString('base64url')
        : null,
  }
}

export function episodeLinks(
  store: Store,
  profile: Profile,
  query: URLSearchParams,
): EpisodeLinkList {
  ensure(store)
  const input = parameters(query, ['titleId'])
  requireNativeAdmin(store, profile)
  const titleId = input.get('titleId')
  const rows = store.all(
    `SELECT * FROM dvr_episode_links WHERE state='current' AND (? IS NULL OR title_id=?)
     ORDER BY created_at DESC,id LIMIT ?`,
    titleId ?? null,
    titleId ?? null,
    LIMITS.links + 1,
  )
  return {
    items: rows.slice(0, LIMITS.links).map((r) => linkSummary(store, r)),
    more: rows.length > LIMITS.links,
  }
}
export function episodeLinkHistory(store: Store, profile: Profile): EpisodeLinkHistoryEntry[] {
  ensure(store)
  requireNativeAdmin(store, profile)
  return store
    .all(
      `SELECT c.*,p.name actor_name FROM dvr_episode_link_changes c LEFT JOIN profiles p ON p.id=c.actor_id
       ORDER BY c.at DESC,c.rowid DESC LIMIT ?`,
      LIMITS.history,
    )
    .map((c) => ({
      id: c.id,
      at: c.at,
      action: c.action,
      identityClass: c.identity_class,
      guideTitle: c.guide_title,
      from: nativeFacts(store, c.from_episode_id),
      to: nativeFacts(store, c.to_episode_id),
      actorName: c.actor_name ?? null,
    }))
}

// ---------------------------------------------------------- link review

export const episodeLinkPreviewSchema = z
  .object({
    handle: z.string().regex(HANDLE),
    episodeId: z.string().min(1).max(100).nullable(),
  })
  .strict()
export const episodeConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()

/**
 * Everything a link review shows and binds, as read now, or a refusal.
 * Shared by review and confirmation so both see exactly the same facts.
 */
function linkReviewFacts(store: Store, profile: Profile, handle: string, now: number) {
  const match = HANDLE.exec(handle) ?? fail(404, unavailableAiring)
  const [, programmeId, channelId, slotText] = match
  const runtime = programmeSearchRuntime(store)
  const channel = store.one('SELECT * FROM tv_channels WHERE id=?', channelId)
  if (
    !CHANNEL.test(channelId) ||
    !guideCurrent(store) ||
    !eligibleChannel(store, profile, runtime, channel)
  )
    fail(404, unavailableAiring)
  const found = currentEvidence(store, channel!, programmeId)
  if (!found.ok) return fail(409, found.reason)
  const programme = found.programme
  if (
    !programme.ends_at ||
    Date.parse(programme.ends_at) <= now ||
    Date.parse(programme.starts_at) > now + HORIZON_MS
  )
    fail(404, unavailableAiring)
  if (classifyProgramme(store, profile, channel!, programmeOf(programme)).restricted)
    fail(404, unavailableAiring)
  const scoped = scopedIdentifiers(found.evidence)
  if (!scoped.ok) return fail(409, scoped.reason)
  const item = scoped.items.find((i) => i.slot === Number(slotText)) ?? fail(409, reasons.none)
  const guard =
    evidenceGuard(found.evidence) ??
    fail(
      409,
      'The guide’s season or episode numbers for this airing are malformed or conflicting, so its identifier cannot be linked.',
    )
  const identityKey = episodeIdentityKey(found.namespace, item.system, item.value)
  const label = guideEpisodeLabel(found.evidence)
  return {
    channel: channel!,
    programme,
    namespace: found.namespace,
    item,
    guard,
    identityKey,
    current: currentLink(store, identityKey) ?? null,
    guideTitle: String(programme.title).slice(0, 200),
    guideEpisode: guideEpisodeText(label).slice(0, 200),
    facts: JSON.stringify([
      'episode-link-facts-v1',
      channel!.id,
      channel!.name,
      channel!.number,
      classificationAge(store, channel!),
      programme.id,
      programme.title,
      programme.description,
      programme.starts_at,
      programme.ends_at,
      programme.ratings ?? '[]',
      found.namespace,
      item.system,
      item.value,
      guard,
    ]),
  }
}
function linkTarget(store: Store, profile: Profile, episodeId: string | null) {
  if (!episodeId) return null
  const episode = store.one('SELECT * FROM episodes WHERE id=?', episodeId)
  const title = episode
    ? store.one("SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", episode.title_id)
    : undefined
  if (!episode || !title || !visible(profile, title))
    return fail(400, 'Choose an existing Lantern episode of a series.')
  return { episode, title }
}
/** Airings currently listed in this namespace that carry this identifier. */
function airingsWith(store: Store, namespace: string, system: string, value: string, now: number) {
  let n = 0
  for (const row of store.all(
    `SELECT e.evidence FROM tv_programme_episode_evidence e JOIN tv_programmes p ON p.id=e.programme_id
     WHERE e.namespace=? AND p.ends_at>? LIMIT ?`,
    namespace,
    new Date(now).toISOString(),
    LIMITS.candidateScan,
  )) {
    const scoped = scopedIdentifiers(JSON.parse(row.evidence))
    if (scoped.ok && scoped.items.some((i) => i.system === system && i.value === value)) n++
  }
  return n
}

/** Writes only an expiring review row; links stay unchanged until confirmation. */
export function previewEpisodeLink(
  store: Store,
  profile: Profile,
  input: unknown,
  now = Date.now(),
): EpisodeLinkPreview {
  ensure(store)
  const proposal = valid(episodeLinkPreviewSchema, input, 'Choose a guide airing and an episode.')
  requireNativeAdmin(store, profile)
  const facts = linkReviewFacts(store, profile, proposal.handle, now)
  const target = linkTarget(store, profile, proposal.episodeId)
  if (!target && !facts.current) fail(400, 'This identifier has no current link to retire.')
  if (
    target &&
    facts.current &&
    facts.current.episode_id === target.episode.id &&
    linkedEpisode(store, facts.current)
  )
    fail(400, 'This identifier already links to that episode.')
  const previewId = id(),
    expiresAt = now + PREVIEW_MS
  const bound = JSON.stringify([
    'episode-link-v1',
    previewId,
    profile.id,
    profile.accountId,
    proposal.handle,
    facts.facts,
    facts.current?.id ?? null,
    target?.episode.id ?? null,
    target?.title.id ?? null,
    target?.episode.season ?? null,
    target?.episode.number ?? null,
    expiresAt,
  ])
  const previewDigest = digest(bound)
  const count = (sql: string, ...args: (string | number)[]) => Number(store.one(sql, ...args)!.n)
  const result: EpisodeLinkPreview = {
    id: previewId,
    digest: previewDigest,
    createdAt: now,
    expiresAt,
    identityClass: facts.item.kind,
    broadcast: broadcastFacts(store, profile, facts.channel, facts.programme),
    airings: airingsWith(store, facts.namespace, facts.item.system, facts.item.value, now),
    current: facts.current ? linkSummary(store, facts.current) : null,
    proposed: target
      ? {
          titleId: target.title.id,
          seriesName: target.title.name,
          episodeId: target.episode.id,
          season: target.episode.season,
          number: target.episode.number,
          name: target.episode.name,
        }
      : null,
    effects: {
      futureOnly: true,
      unstartedSchedules: facts.current
        ? count(
            "SELECT COUNT(*) n FROM dvr_recording_episode_identity s JOIN dvr_recordings r ON r.id=s.recording_id WHERE s.link_id=? AND r.state='scheduled'",
            facts.current.id,
          )
        : 0,
      capturedRecordings: facts.current
        ? count(
            "SELECT COUNT(*) n FROM dvr_recording_episode_identity s JOIN dvr_recordings r ON r.id=s.recording_id WHERE s.link_id=? AND r.state IN ('recording','complete','partial')",
            facts.current.id,
          )
        : 0,
    },
  }
  store.transaction(() => {
    store.run(
      'DELETE FROM dvr_episode_link_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      now,
      now - REPLAY_MS,
    )
    store.run(
      'DELETE FROM dvr_episode_link_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile.id,
    )
    store.run(
      'DELETE FROM dvr_episode_link_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM dvr_episode_link_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)',
    )
    store.run(
      `INSERT INTO dvr_episode_link_previews (id,digest,profile_id,account_id,programme_id,channel_id,identity_key,namespace,system,value,
       identity_class,guard,guide_title,guide_episode,facts,from_link_id,to_title_id,to_episode_id,to_season,to_number,created_at,expires_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      previewDigest,
      profile.id,
      profile.accountId,
      facts.programme.id,
      facts.channel.id,
      facts.identityKey,
      facts.namespace,
      facts.item.system,
      facts.item.value,
      facts.item.kind,
      JSON.stringify(facts.guard),
      facts.guideTitle,
      facts.guideEpisode,
      bound,
      facts.current?.id ?? null,
      target?.title.id ?? null,
      target?.episode.id ?? null,
      target?.episode.season ?? null,
      target?.episode.number ?? null,
      now,
      expiresAt,
    )
  })
  return result
}

function linkReceipt(store: Store, change: Row, replayed: boolean): EpisodeLinkReceipt {
  const link = currentLink(store, change.identity_key)
  return {
    changeId: change.id,
    replayed,
    at: change.at,
    action: change.action,
    to: nativeFacts(store, change.to_episode_id),
    current: {
      link: link ? linkSummary(store, link) : null,
      superseded: (link?.id ?? null) !== (change.to_link_id ?? null),
    },
  }
}

/**
 * Confirms one exact link review in a single write transaction: the active
 * profile is re-resolved, still a native administrator with the same age
 * access, the review is its own, unexpired and its digest matches, and the
 * broadcast, namespace, identifier, coordinates, current link and target
 * episode are exactly as reviewed. A repeated confirmation returns the
 * original change with `replayed: true` and the link as stored now.
 */
export function confirmEpisodeLink(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now = Date.now(),
): EpisodeLinkReceipt {
  ensure(store)
  if (!PREVIEW_ID.test(previewId)) fail(404, 'This review is unavailable. Review the link again.')
  const confirmation = valid(
    episodeConfirmSchema,
    input,
    'Confirm that you checked this guide identifier is this episode.',
  )
  return store.transaction(() => {
    const profile = fresh()
    requireNativeAdmin(store, profile)
    const row =
      store.one(
        'SELECT * FROM dvr_episode_link_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        profile.id,
        profile.accountId,
      ) ?? fail(404, 'This review is unavailable. Review the link again.')
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the link again.')
    if (row.confirmed_at !== null)
      return linkReceipt(
        store,
        store.one('SELECT * FROM dvr_episode_link_changes WHERE id=?', row.change_id)!,
        true,
      )
    if (row.expires_at <= now) fail(409, 'This review expired. Review the link again.')
    const bound = JSON.parse(row.facts) as unknown[]
    const facts = (() => {
      try {
        return linkReviewFacts(store, profile, String(bound[4]), now)
      } catch (error) {
        if (error instanceof HttpError && error.status < 500) fail(409, changedAiring)
        throw error
      }
    })()
    if (
      facts.facts !== bound[5] ||
      facts.identityKey !== row.identity_key ||
      (facts.current?.id ?? null) !== (row.from_link_id ?? null)
    )
      fail(409, changedAiring)
    const target = row.to_episode_id
      ? store.one(
          'SELECT * FROM episodes WHERE id=? AND title_id=? AND season=? AND number=?',
          row.to_episode_id,
          row.to_title_id,
          row.to_season,
          row.to_number,
        )
      : null
    const series = target
      ? store.one("SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0", row.to_title_id)
      : null
    if (row.to_episode_id && (!target || !series || !visible(profile, series)))
      fail(409, changedAiring)
    const changeId = id()
    let toLink: string | null = null
    if (facts.current) {
      const ended = store.run(
        "UPDATE dvr_episode_links SET state=?,ended_at=? WHERE id=? AND state='current'",
        target ? 'superseded' : 'retired',
        now,
        facts.current.id,
      )
      if (Number(ended.changes) !== 1) fail(409, changedAiring)
    }
    if (target) {
      toLink = id()
      store.run(
        `INSERT INTO dvr_episode_links (id,identity_key,namespace,system,value,identity_class,guard,title_id,episode_id,native_season,native_number,
         guide_title,guide_episode,state,change_id,actor_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'current',?,?,?)`,
        toLink,
        row.identity_key,
        row.namespace,
        row.system,
        row.value,
        row.identity_class,
        row.guard,
        row.to_title_id,
        row.to_episode_id,
        row.to_season,
        row.to_number,
        row.guide_title,
        row.guide_episode,
        changeId,
        profile.id,
        now,
      )
    }
    store.run(
      `INSERT INTO dvr_episode_link_changes (id,identity_key,action,from_link_id,to_link_id,from_episode_id,to_episode_id,title_id,
       identity_class,guide_title,actor_id,actor_account_id,preview_id,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      changeId,
      row.identity_key,
      !target ? 'retired' : facts.current ? 'corrected' : 'linked',
      facts.current?.id ?? null,
      toLink,
      facts.current?.episode_id ?? null,
      row.to_episode_id ?? null,
      row.to_title_id ?? facts.current?.title_id,
      row.identity_class,
      row.guide_title,
      profile.id,
      profile.accountId,
      row.id,
      now,
    )
    store.run(
      'UPDATE dvr_episode_link_previews SET confirmed_at=?,change_id=? WHERE id=?',
      now,
      changeId,
      row.id,
    )
    return linkReceipt(
      store,
      store.one('SELECT * FROM dvr_episode_link_changes WHERE id=?', changeId)!,
      false,
    )
  })
}

// ------------------------------------------------------------ series choices

export function nativeSeries(store: Store, profile: Profile, query: URLSearchParams) {
  ensure(store)
  const input = parameters(query, ['q'])
  if (profile.accountId === 'demo-household') return { items: [] }
  const needle = searchText(input.get('q'))
  return {
    items: store
      .all(
        "SELECT id,name,year,age_rating FROM titles WHERE kind='series' AND sample=0 AND (? IS NULL OR LOWER(name) LIKE ?) ORDER BY name,id LIMIT 500",
        needle,
        needle ? `%${needle}%` : null,
      )
      .filter((t) => visible(profile, t))
      .slice(0, LIMITS.seriesResults)
      .map((t) => ({ id: t.id, name: t.name, year: t.year })),
  }
}

/** Bounded choices for one series: recordable channels, seasons and one season's episodes. */
export async function episodeRuleChoices(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  query: URLSearchParams,
): Promise<EpisodeRuleChoices> {
  ensure(store)
  const input = parameters(query, ['season'])
  if (fresh().accountId === 'demo-household')
    fail(404, 'This series is not available for this profile.')
  seriesFor(store, fresh(), titleId)
  await refreshTv(store)
  const profile = fresh()
  const series = seriesFor(store, profile, titleId)
  const runtime = programmeSearchRuntime(store)
  const seasons = store
    .all(
      'SELECT season number,COUNT(*) episodes FROM episodes WHERE title_id=? GROUP BY season ORDER BY season',
      series.id,
    )
    .map((s) => ({ number: Number(s.number), episodes: Number(s.episodes) }))
  const requested = input.has('season') ? Number(input.get('season')) : null
  if (requested !== null && (!Number.isInteger(requested) || requested < 0 || requested > 99999))
    fail(400, 'Choose a season number.')
  const season =
    requested ?? seasons.find((s) => s.number > 0)?.number ?? seasons[0]?.number ?? null
  const channels =
    guideCurrent(store) && runtime.loaded && !runtime.problem
      ? store
          .all('SELECT * FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number,id')
          .filter((row) => eligibleChannel(store, profile, runtime, row))
          .slice(0, LIMITS.channelChoices)
          .map((c) => ({ id: c.id, name: c.name, number: c.number }))
      : []
  const reason = !store.options.recordingsRoot
    ? 'An administrator must configure recording storage first.'
    : !profile.canRecord
      ? 'Recording is disabled for this profile or household.'
      : !channels.length
        ? 'No channel available to this profile has a current programme guide.'
        : null
  return {
    configured: !!store.options.recordingsRoot,
    canRecord: profile.canRecord,
    reason,
    series: { id: series.id, name: series.name },
    channels,
    seasons,
    season,
    episodes:
      season === null
        ? []
        : store
            .all(
              'SELECT * FROM episodes WHERE title_id=? AND season=? ORDER BY number,id LIMIT ?',
              series.id,
              season,
              LIMITS.seasonEpisodes,
            )
            .map((e) => ({
              titleId: series.id,
              seriesName: series.name,
              episodeId: e.id,
              season: e.season,
              number: e.number,
              name: e.name,
            })),
    linkedEpisodes: usableLinkedEpisodes(store, series.id, null),
  }
}
/** Distinct episodes of the series with a current, still-valid reviewed link. */
function usableLinkedEpisodes(store: Store, titleId: string, episodeIds: string[] | null) {
  const ids = new Set<string>()
  for (const link of store.all(
    "SELECT * FROM dvr_episode_links WHERE title_id=? AND state='current' LIMIT 5000",
    titleId,
  ))
    if ((!episodeIds || episodeIds.includes(link.episode_id)) && linkedEpisode(store, link))
      ids.add(link.episode_id)
  return ids.size
}

// --------------------------------------------------------------------- rules

const padding = z.number().int().min(0)
export const episodeRulePreviewSchema = z
  .object({
    titleId: z.string().min(1).max(100),
    channelIds: z
      .array(z.string().regex(CHANNEL))
      .min(1)
      .max(LIMITS.channelsPerRule)
      .refine((v) => new Set(v).size === v.length),
    scope: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('all') }).strict(),
      z
        .object({
          kind: z.literal('episodes'),
          episodeIds: z
            .array(z.string().min(1).max(100))
            .min(1)
            .max(LIMITS.episodesPerRule)
            .refine((v) => new Set(v).size === v.length),
        })
        .strict(),
    ]),
    airingPolicy: z.enum(dvrRuleAiringPolicies),
    paddingBeforeSeconds: padding.max(dvrRuleLimits.paddingBeforeSeconds),
    paddingAfterSeconds: padding.max(dvrRuleLimits.paddingAfterSeconds),
    priority: z.number().int().min(dvrRuleLimits.priorityMin).max(dvrRuleLimits.priorityMax),
    ruleId: z.string().regex(PREVIEW_ID).optional(),
    expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine((v) => (v.ruleId === undefined) === (v.expectedRevision === undefined))
export const episodeRuleStopSchema = z
  .object({
    cancelScheduled: z.boolean().optional(),
    expectedRevision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
export const episodeRuleEvaluateSchema = z.object({}).strict()
function ruleInput(input: unknown) {
  const parsed = episodeRulePreviewSchema.safeParse(input ?? {})
  if (parsed.success) return parsed.data
  const field = parsed.error.issues[0]?.path[0]
  if (field === 'channelIds')
    return fail(400, `Choose 1 to ${LIMITS.channelsPerRule} different channels.`)
  if (field === 'scope')
    return fail(
      400,
      `Choose all episodes, or 1 to ${LIMITS.episodesPerRule} different episodes of this series.`,
    )
  if (field === 'airingPolicy')
    return fail(400, 'Choose all matching airings or only guide-labelled new broadcasts.')
  if (field === 'paddingBeforeSeconds' || field === 'paddingAfterSeconds')
    return fail(400, 'Padding must be up to 30 minutes before and 60 minutes after a programme.')
  if (field === 'priority') return fail(400, 'Choose a rule priority from 0 to 100.')
  return fail(400, 'Check the rule and try again.')
}
type RuleDraft = {
  titleId: string
  channels: { id: string; sourceKey: string; name: string; number: number }[]
  scope: 'all' | 'episodes'
  episodes: { id: string; season: number; number: number }[]
  policy: DvrRuleAiringPolicy
  before: number
  after: number
  priority: number
}
function ownRule(store: Store, profile: Profile, ruleId: string) {
  const rule = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
  if (!rule || rule.profile_id !== profile.id || profile.accountId === 'demo-household')
    return fail(404, 'Recording rule unavailable.')
  return rule
}
function safeKey(store: Store, channelId: string) {
  try {
    return recordingConfigurationKey(store, channelId)
  } catch {
    return null
  }
}
function scopeFacts(store: Store, rule: Row): EpisodeRuleScopeFacts {
  if (rule.scope === 'all') return { kind: 'all' }
  let missing = 0
  const episodes: NativeEpisodeFacts[] = []
  for (const e of store.all(
    'SELECT * FROM dvr_episode_rule_episodes WHERE rule_id=? ORDER BY season,number,episode_id',
    rule.id,
  )) {
    const facts = nativeFacts(store, e.episode_id)
    if (
      facts &&
      facts.titleId === rule.title_id &&
      facts.season === e.season &&
      facts.number === e.number
    )
      episodes.push(facts)
    else missing++
  }
  return { kind: 'episodes', episodes, missing }
}
function ruleChannels(store: Store, rule: Row) {
  return store
    .all(
      `SELECT c.channel_id,c.source_key,t.name,t.number,t.present,t.sample FROM dvr_episode_rule_channels c
       LEFT JOIN tv_channels t ON t.id=c.channel_id WHERE c.rule_id=? ORDER BY t.number,c.channel_id`,
      rule.id,
    )
    .map((c) => ({
      id: c.channel_id as string,
      name: (c.name as string | null) ?? 'Unavailable channel',
      number: (c.number as number | null) ?? 0,
      sourceKey: c.source_key as string,
      current:
        !!c.present &&
        !c.sample &&
        !!store.options.iptvPlaylist &&
        safeKey(store, c.channel_id) === c.source_key,
    }))
}
function ruleDto(store: Store, viewer: Profile, rule: Row, matchLimit: number): EpisodeRule {
  const series = store.one('SELECT name FROM titles WHERE id=?', rule.title_id)
  const now = Date.now()
  const matches = store
    .all(
      `SELECT * FROM dvr_episode_rule_matches WHERE rule_id=? ORDER BY (ends_at<=?),
       CASE WHEN ends_at>? THEN starts_at ELSE -starts_at END,id LIMIT ?`,
      rule.id,
      now,
      now,
      matchLimit,
    )
    .map((m): EpisodeRuleMatch => {
      const restricted =
        viewer.ageLimit != null && (m.age_rating == null || m.age_rating > viewer.ageLimit)
      const episode = nativeFacts(store, m.episode_id)
      const recording = m.recording_id
        ? store.one('SELECT state FROM dvr_recordings WHERE id=?', m.recording_id)
        : null
      return {
        id: m.id,
        programmeId: restricted ? null : m.programme_id,
        channelName:
          store.one('SELECT name FROM tv_channels WHERE id=?', m.channel_id)?.name ??
          'Unavailable channel',
        title: restricted ? 'Restricted programme' : m.title,
        startsAt: m.starts_at,
        endsAt: m.ends_at,
        episode: episode
          ? {
              episodeId: episode.episodeId,
              season: episode.season,
              number: episode.number,
              name: episode.name,
            }
          : null,
        state: m.state,
        message: m.message,
        recordingId: m.recording_id ?? null,
        recordingState: recording?.state ?? null,
        restricted,
        updatedAt: m.updated_at,
      }
    })
  return {
    id: rule.id,
    titleId: rule.title_id,
    seriesName: series?.name ?? 'Unavailable series',
    enabled: !!rule.enabled,
    status: rule.enabled ? rule.status : 'disabled',
    message: rule.message,
    scope: scopeFacts(store, rule),
    channels: ruleChannels(store, rule).map(({ sourceKey: _key, ...c }) => c),
    airingPolicy: isDvrRuleAiringPolicy(rule.airing_policy) ? rule.airing_policy : 'all-airings',
    paddingBeforeSeconds: rule.padding_before,
    paddingAfterSeconds: rule.padding_after,
    priority: rule.priority,
    revision: rule.revision,
    createdAt: rule.created_at,
    updatedAt: rule.updated_at,
    evaluatedAt: rule.evaluated_at || null,
    scheduledCount: Number(
      store.one(
        "SELECT COUNT(*) n FROM dvr_episode_rule_matches m JOIN dvr_recordings r ON r.id=m.recording_id WHERE m.rule_id=? AND m.state='scheduled' AND r.state IN ('scheduled','recording')",
        rule.id,
      )!.n,
    ),
    matches,
    events: store.all(
      'SELECT kind,message,at FROM dvr_episode_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT 10',
      rule.id,
    ) as EpisodeRule['events'],
  }
}
function ruleEvent(store: Store, ruleId: string, kind: string, message: string) {
  store.run(
    'INSERT INTO dvr_episode_rule_events VALUES (?,?,?,?,?)',
    id(),
    ruleId,
    kind,
    message.slice(0, 500),
    Date.now(),
  )
  store.run(
    'DELETE FROM dvr_episode_rule_events WHERE rule_id=? AND id NOT IN (SELECT id FROM dvr_episode_rule_events WHERE rule_id=? ORDER BY at DESC,rowid DESC LIMIT ?)',
    ruleId,
    ruleId,
    LIMITS.events,
  )
}

export function episodeRules(store: Store, profile: Profile, query: URLSearchParams): EpisodeRules {
  ensure(store)
  const input = parameters(query, ['titleId'])
  if (profile.accountId === 'demo-household')
    return {
      configured: false,
      canRecord: false,
      items: [],
      used: 0,
      limit: dvrRuleLimits.rulesPerProfile,
    }
  const titleId = input.get('titleId') ?? null
  return {
    configured: !!store.options.recordingsRoot,
    canRecord: profile.canRecord,
    items: store
      .all(
        'SELECT * FROM dvr_episode_rules WHERE profile_id=? AND (? IS NULL OR title_id=?) ORDER BY created_at DESC,id LIMIT ?',
        profile.id,
        titleId,
        titleId,
        dvrRuleLimits.rulesPerProfile,
      )
      .map((r) => ruleDto(store, profile, r, LIMITS.listMatches)),
    used: ownedRecordingRules(store, profile.id),
    limit: dvrRuleLimits.rulesPerProfile,
  }
}
export function episodeRuleDetails(store: Store, profile: Profile, ruleId: string) {
  ensure(store)
  return ruleDto(store, profile, ownRule(store, profile, ruleId), LIMITS.detailMatches)
}

/**
 * Reviews a new rule, or an edit (which also enables a disabled rule and
 * rebinds its channels' current sources). Writes only an expiring review row.
 */
export async function previewEpisodeRule(
  store: Store,
  fresh: () => Profile,
  raw: unknown,
  now = Date.now(),
): Promise<EpisodeRulePreview> {
  ensure(store)
  const input = ruleInput(raw)
  if (!store.options.recordingsRoot)
    fail(409, 'An administrator must configure recording storage first.')
  let p = ruleOwner(store, fresh().id)
  seriesFor(store, p, input.titleId)
  const channels: Row[] = []
  for (const channelId of input.channelIds) {
    const channel = await recordingChannel(store, p, channelId)
    if (channel.sample) fail(409, 'Demo trailers cannot be recorded.')
    channels.push(channel)
  }
  // Revalidate after the asynchronous source refreshes.
  p = ruleOwner(store, fresh().id)
  const series = seriesFor(store, p, input.titleId)
  const draftChannels = channels
    .map((channel) => {
      const current = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', channel.id)
      if (!current || guideState(store, current).status !== 'matched')
        fail(409, `${channel.name} needs a current, matched guide before it can be used.`)
      const age = classificationAge(store, current!)
      if (p.ageLimit != null && (age == null || age > p.ageLimit))
        fail(404, 'This channel is unavailable for this profile.')
      const sourceKey =
        safeKey(store, channel.id) ?? fail(409, 'Live TV settings need an administrator first.')
      return { id: channel.id, sourceKey, name: current!.name, number: current!.number }
    })
    .sort((a, b) => a.number - b.number || (a.id < b.id ? -1 : 1))
  const episodes =
    input.scope.kind === 'episodes'
      ? input.scope.episodeIds
          .map((episodeId) => {
            const e =
              store.one('SELECT * FROM episodes WHERE id=? AND title_id=?', episodeId, series.id) ??
              fail(400, 'Choose existing episodes of this series.')
            return { id: e.id as string, season: e.season as number, number: e.number as number }
          })
          .sort((a, b) => a.season - b.season || a.number - b.number || (a.id < b.id ? -1 : 1))
      : []
  let existing: Row | null = null
  if (input.ruleId) {
    existing = ownRule(store, p, input.ruleId)
    if (existing.revision !== input.expectedRevision)
      fail(409, 'This rule changed. Reload it and try again.')
    if (existing.title_id !== series.id) fail(400, 'A rule keeps its series.')
  } else if (ownedRecordingRules(store, p.id) >= dvrRuleLimits.rulesPerProfile)
    fail(409, 'This profile already has 25 recording rules. Delete one first.')
  const draft: RuleDraft = {
    titleId: series.id,
    channels: draftChannels,
    scope: input.scope.kind,
    episodes,
    policy: input.airingPolicy,
    before: input.paddingBeforeSeconds,
    after: input.paddingAfterSeconds,
    priority: input.priority,
  }
  const previewId = id(),
    expiresAt = now + PREVIEW_MS,
    draftText = JSON.stringify(draft)
  const previewDigest = digest(
    JSON.stringify([
      'episode-rule-v1',
      previewId,
      p.id,
      p.accountId,
      existing?.id ?? null,
      existing?.revision ?? null,
      draftText,
      expiresAt,
    ]),
  )
  store.transaction(() => {
    store.run(
      'DELETE FROM dvr_episode_rule_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      now,
      now - REPLAY_MS,
    )
    store.run(
      'DELETE FROM dvr_episode_rule_previews WHERE profile_id=? AND confirmed_at IS NULL',
      p.id,
    )
    store.run(
      'DELETE FROM dvr_episode_rule_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM dvr_episode_rule_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 99)',
    )
    store.run(
      'INSERT INTO dvr_episode_rule_previews (id,digest,profile_id,account_id,rule_id,base_revision,draft,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
      previewId,
      previewDigest,
      p.id,
      p.accountId,
      existing?.id ?? null,
      existing?.revision ?? null,
      draftText,
      now,
      expiresAt,
    )
  })
  const previous = existing ? ruleDto(store, p, existing, 0) : null
  return {
    id: previewId,
    digest: previewDigest,
    createdAt: now,
    expiresAt,
    ruleId: existing?.id ?? null,
    baseRevision: existing?.revision ?? null,
    series: { id: series.id, name: series.name },
    channels: draftChannels.map(({ sourceKey: _key, ...c }) => c),
    scope:
      draft.scope === 'all'
        ? { kind: 'all' }
        : {
            kind: 'episodes',
            episodes: episodes.map((e) => nativeFacts(store, e.id)!),
            missing: 0,
          },
    airingPolicy: draft.policy,
    paddingBeforeSeconds: draft.before,
    paddingAfterSeconds: draft.after,
    priority: draft.priority,
    linkedEpisodes: usableLinkedEpisodes(
      store,
      series.id,
      draft.scope === 'all' ? null : episodes.map((e) => e.id),
    ),
    previous: previous
      ? {
          enabled: previous.enabled,
          revision: previous.revision,
          scope: previous.scope,
          channels: previous.channels,
        }
      : null,
  }
}

function ruleReceipt(
  store: Store,
  profile: Profile,
  preview: Row,
  replayed: boolean,
): EpisodeRuleReceipt {
  const rule = store.one(
    'SELECT * FROM dvr_episode_rules WHERE id=? AND profile_id=?',
    preview.result_rule_id,
    profile.id,
  )
  return {
    replayed,
    outcome: preview.outcome,
    rule: rule ? ruleDto(store, profile, rule, LIMITS.detailMatches) : null,
    superseded: !rule || rule.revision !== preview.result_revision,
  }
}

/**
 * Confirms one exact rule review. After the ordinary guide refresh, a single
 * write transaction re-resolves the active profile and its recording rights,
 * the series and episodes, every channel's CURRENT source key against the
 * reviewed one, the rule revision and the shared rule limit. The rule is then
 * created or updated, enabled and bound; a first evaluation follows. A
 * repeated confirmation returns the rule as stored now (possibly disabled or
 * deleted since), never a fresh success.
 */
export async function confirmEpisodeRule(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now = Date.now(),
): Promise<EpisodeRuleReceipt> {
  ensure(store)
  if (!PREVIEW_ID.test(previewId)) fail(404, 'This review is unavailable. Review the rule again.')
  const confirmation = valid(
    episodeConfirmSchema,
    input,
    'Confirm that you reviewed which episodes and channels this rule records.',
  )
  const early = store.one(
    'SELECT confirmed_at FROM dvr_episode_rule_previews WHERE id=? AND profile_id=?',
    previewId,
    fresh().id,
  )
  // A first confirmation binds sources only after the ordinary refresh.
  if (early && early.confirmed_at === null) await refreshTv(store)
  const result = store.transaction(() => {
    const profile = fresh()
    const row =
      store.one(
        'SELECT * FROM dvr_episode_rule_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        profile.id,
        profile.accountId,
      ) ?? fail(404, 'This review is unavailable. Review the rule again.')
    if (row.digest !== confirmation.digest)
      fail(409, 'This review does not match. Review the rule again.')
    if (row.confirmed_at !== null) return { receipt: ruleReceipt(store, profile, row, true) }
    if (row.expires_at <= now) fail(409, 'This review expired. Review the rule again.')
    if (!store.options.recordingsRoot)
      fail(409, 'An administrator must configure recording storage first.')
    const owner = ruleOwner(store, profile.id)
    const draft = JSON.parse(row.draft) as RuleDraft
    const series = seriesFor(store, owner, draft.titleId)
    for (const c of draft.channels) {
      const channel = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', c.id)
      const age = channel ? classificationAge(store, channel) : null
      if (
        !channel ||
        channel.sample ||
        !store.options.iptvPlaylist ||
        (owner.ageLimit != null && (age == null || age > owner.ageLimit)) ||
        guideState(store, channel).status !== 'matched' ||
        safeKey(store, c.id) !== c.sourceKey
      )
        fail(
          409,
          'A chosen channel or its source changed since this review. Review the rule again.',
        )
    }
    for (const e of draft.episodes)
      if (
        !store.one(
          'SELECT id FROM episodes WHERE id=? AND title_id=? AND season=? AND number=?',
          e.id,
          series.id,
          e.season,
          e.number,
        )
      )
        fail(409, 'A chosen episode changed since this review. Review the rule again.')
    let ruleId: string
    let outcome: 'created' | 'updated'
    if (row.rule_id) {
      const rule = store.one(
        'SELECT * FROM dvr_episode_rules WHERE id=? AND profile_id=?',
        row.rule_id,
        owner.id,
      )
      if (!rule || rule.revision !== row.base_revision)
        fail(409, 'This rule changed. Reload it and try again.')
      store.run(
        `UPDATE dvr_episode_rules SET scope=?,airing_policy=?,padding_before=?,padding_after=?,priority=?,enabled=1,status='active',message='',
         revision=revision+1,updated_at=?,evaluated_at=0 WHERE id=?`,
        draft.scope,
        draft.policy,
        draft.before,
        draft.after,
        draft.priority,
        now,
        rule!.id,
      )
      store.run('DELETE FROM dvr_episode_rule_channels WHERE rule_id=?', rule!.id)
      store.run('DELETE FROM dvr_episode_rule_episodes WHERE rule_id=?', rule!.id)
      ruleId = rule!.id
      outcome = 'updated'
      ruleEvent(
        store,
        ruleId,
        rule!.enabled ? 'edited' : 'enabled',
        `${rule!.enabled ? 'Rule changed' : 'Rule enabled'} after review and bound to the chosen channels’ current sources. Existing schedules, captures and history keep the identity they were created with.`,
      )
    } else {
      if (ownedRecordingRules(store, owner.id) >= dvrRuleLimits.rulesPerProfile)
        fail(409, 'This profile already has 25 recording rules. Delete one first.')
      ruleId = id()
      outcome = 'created'
      store.run(
        `INSERT INTO dvr_episode_rules (id,profile_id,title_id,scope,airing_policy,padding_before,padding_after,priority,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        ruleId,
        owner.id,
        series.id,
        draft.scope,
        draft.policy,
        draft.before,
        draft.after,
        draft.priority,
        now,
        now,
      )
      ruleEvent(
        store,
        ruleId,
        'created',
        `Rule created for reviewed episode links on ${draft.channels.length} channel${draft.channels.length === 1 ? '' : 's'} with priority ${draft.priority}. Airings: ${airingPolicyLabel[draft.policy].toLowerCase()}.`,
      )
    }
    for (const c of draft.channels)
      store.run('INSERT INTO dvr_episode_rule_channels VALUES (?,?,?)', ruleId, c.id, c.sourceKey)
    for (const e of draft.episodes)
      store.run(
        'INSERT INTO dvr_episode_rule_episodes VALUES (?,?,?,?)',
        ruleId,
        e.id,
        e.season,
        e.number,
      )
    const revision = store.one(
      'SELECT revision FROM dvr_episode_rules WHERE id=?',
      ruleId,
    )!.revision
    store.run(
      'UPDATE dvr_episode_rule_previews SET confirmed_at=?,outcome=?,result_rule_id=?,result_revision=? WHERE id=?',
      now,
      outcome,
      ruleId,
      revision,
      row.id,
    )
    return { ruleId }
  })
  if (result.receipt) return result.receipt
  await evaluateEpisodeRules(store, { ruleId: result.ruleId! })
  wakeDvrEpisodeRules(store)
  const profile = fresh()
  return ruleReceipt(
    store,
    profile,
    store.one('SELECT * FROM dvr_episode_rule_previews WHERE id=?', previewId)!,
    false,
  )
}

async function stopUnstarted(store: Store, actor: Profile, ruleId: string) {
  let stopped = 0
  for (const r of store.all(
    `SELECT r.id,m.id match_id FROM dvr_episode_rule_matches m JOIN dvr_recordings r ON r.id=m.recording_id
     WHERE m.rule_id=? AND m.state='scheduled' AND r.state='scheduled' AND r.lease_owner IS NULL AND r.starts_at>? LIMIT 50`,
    ruleId,
    Date.now(),
  )) {
    try {
      changeRecording(store, actor, r.id, 'stop')
      store.run(
        "UPDATE dvr_episode_rule_matches SET state='skipped',message='Stopped when the rule was disabled or deleted.',updated_at=? WHERE id=?",
        Date.now(),
        r.match_id,
      )
      stopped++
    } catch {
      // Already started, finished or no longer manageable; left untouched.
    }
  }
  return stopped
}
/** Disables a rule (owner only). Existing recordings, captures and history are kept. */
export async function disableEpisodeRule(
  store: Store,
  fresh: () => Profile,
  ruleId: string,
  raw: unknown,
) {
  ensure(store)
  const input = valid(episodeRuleStopSchema, raw, 'Reload this rule and try again.')
  const actor = store.transaction(() => {
    const profile = fresh()
    const rule = ownRule(store, profile, ruleId)
    if (rule.revision !== input.expectedRevision)
      fail(409, 'This rule changed. Reload it and try again.')
    store.run(
      "UPDATE dvr_episode_rules SET enabled=0,status='disabled',message='Disabled. Existing recordings, captures and history are kept.',revision=revision+1,updated_at=? WHERE id=?",
      Date.now(),
      rule.id,
    )
    if (rule.enabled)
      ruleEvent(
        store,
        rule.id,
        'disabled',
        'Rule disabled. Existing recordings and history are kept.',
      )
    return profile
  })
  if (input.cancelScheduled) {
    const stopped = await stopUnstarted(store, actor, ruleId)
    store.run(
      'UPDATE dvr_episode_rules SET message=? WHERE id=?',
      `Disabled. ${stopped} unstarted recording${stopped === 1 ? ' was' : 's were'} stopped; captures and history are kept.`,
      ruleId,
    )
    ruleEvent(store, ruleId, 'stopped', `Stopped ${stopped} unstarted rule recording(s).`)
  }
  return episodeRuleDetails(store, fresh(), ruleId)
}
/** Deletes a rule, its matches and events. Recordings and their identity snapshots are kept. */
export async function deleteEpisodeRule(
  store: Store,
  fresh: () => Profile,
  ruleId: string,
  raw: unknown,
) {
  ensure(store)
  const input = valid(episodeRuleStopSchema, raw, 'Reload this rule and try again.')
  const actor = store.transaction(() => {
    const profile = fresh()
    const rule = ownRule(store, profile, ruleId)
    if (rule.revision !== input.expectedRevision)
      fail(409, 'This rule changed. Reload it and try again.')
    // Stop new schedules first so a running evaluation cannot add one afterwards.
    store.run(
      'UPDATE dvr_episode_rules SET enabled=0,revision=revision+1,updated_at=? WHERE id=?',
      Date.now(),
      rule.id,
    )
    return profile
  })
  const stopped = input.cancelScheduled ? await stopUnstarted(store, actor, ruleId) : 0
  store.transaction(() => {
    store.run('DELETE FROM dvr_episode_rules WHERE id=? AND profile_id=?', ruleId, actor.id)
  })
  return { ok: true as const, stopped }
}
export async function evaluateEpisodeRuleNow(store: Store, fresh: () => Profile, ruleId: string) {
  ensure(store)
  const rule = ownRule(store, fresh(), ruleId)
  if (!rule.enabled) fail(409, 'Review and enable this rule before checking the guide.')
  await evaluateEpisodeRules(store, { ruleId })
  return episodeRuleDetails(store, fresh(), ruleId)
}

// ---------------------------------------------------------------- evaluation

export type EpisodeRuleEvaluation = {
  rules: number
  scheduled: number
  duplicates: number
  skipped: number
  blocked: number
}
export type EpisodeRuleEvaluationOptions = {
  ruleId?: string
  forceRefresh?: boolean
  /** Test seam: runs before scheduleRecording for one airing. */
  beforeSchedule?: (programmeId: string) => Promise<void> | void
}
const passes = new WeakMap<Store, Promise<unknown>>()
/** Serialised per store: concurrent callers queue behind the running pass. */
export function evaluateEpisodeRules(
  store: Store,
  options: EpisodeRuleEvaluationOptions = {},
): Promise<EpisodeRuleEvaluation> {
  const prior = passes.get(store) ?? Promise.resolve()
  const next = prior.catch(() => {}).then(() => pass(store, options))
  passes.set(
    store,
    next.catch(() => {}),
  )
  return next
}
async function pass(store: Store, options: EpisodeRuleEvaluationOptions) {
  const summary: EpisodeRuleEvaluation = {
    rules: 0,
    scheduled: 0,
    duplicates: 0,
    skipped: 0,
    blocked: 0,
  }
  if (store.closed) return summary
  ensure(store)
  const ids = (
    options.ruleId
      ? store.all('SELECT id FROM dvr_episode_rules WHERE id=? AND enabled=1', options.ruleId)
      : store.all(
          'SELECT id FROM dvr_episode_rules WHERE enabled=1 ORDER BY evaluated_at,id LIMIT ?',
          LIMITS.rulesPerPass,
        )
  ).map((r) => r.id as string)
  if (!ids.length) return summary
  if (!store.options.recordingsRoot) {
    for (const ruleId of ids) note(store, ruleId, 'Recording storage is not configured.')
    return summary
  }
  await refreshTv(store, !!options.forceRefresh)
  for (const ruleId of ids) {
    // Promise continuations alone do not let HTTP, tuner sweeps or capture
    // heartbeats run. A pass must relinquish the event loop between rules.
    await yieldToEvents()
    if (store.closed) break
    try {
      await evaluateRule(store, ruleId, summary, options)
    } catch (error) {
      if (store.closed) break
      note(
        store,
        ruleId,
        error instanceof HttpError ? error.message : 'The rule could not be evaluated.',
      )
    }
  }
  return summary
}
function note(store: Store, ruleId: string, message: string) {
  store.run(
    'UPDATE dvr_episode_rules SET message=?,evaluated_at=? WHERE id=? AND enabled=1',
    message,
    Date.now(),
    ruleId,
  )
}
function block(store: Store, rule: Row, problem: string) {
  if (rule.status !== 'blocked' || rule.message !== problem)
    ruleEvent(store, rule.id, 'blocked', problem)
  store.run(
    "UPDATE dvr_episode_rules SET status='blocked',message=?,evaluated_at=? WHERE id=?",
    problem,
    Date.now(),
    rule.id,
  )
}
/** Rule-level conditions; any failure blocks scheduling until it clears or the rule is re-reviewed. */
function ruleProblem(store: Store, rule: Row) {
  const problem = ownerProblem(store, rule.profile_id)
  if (problem) return { problem }
  if (!isDvrRuleAiringPolicy(rule.airing_policy))
    return { problem: 'This rule’s airing policy is not supported here. Review the rule again.' }
  const owner = profileDto(ownerRow(store, rule.profile_id)!)
  const series = store.one(
    "SELECT * FROM titles WHERE id=? AND kind='series' AND sample=0",
    rule.title_id,
  )
  if (!series) return { problem: 'The rule’s series is no longer in the catalogue.' }
  if (!visible(owner, series)) return { problem: reasons.access }
  const channels = ruleChannels(store, rule)
  if (!channels.length) return { problem: 'The rule has no channels. Review the rule again.' }
  for (const c of channels) {
    const row = store.one('SELECT * FROM tv_channels WHERE id=? AND present=1', c.id)
    const age = row ? classificationAge(store, row) : null
    if (!row || row.sample || !store.options.iptvPlaylist)
      return { problem: 'A chosen channel is no longer available. Review the rule again.' }
    if (owner.ageLimit != null && (age == null || age > owner.ageLimit))
      return { problem: 'A chosen channel is unavailable under the owner’s content limits.' }
    if (!c.current)
      return {
        problem:
          'A chosen channel’s source changed or is unavailable. Review the rule and confirm it again to use the current source.',
      }
  }
  return { owner, series, channels }
}
type Airing = {
  programme: Row
  channel: Row
  identity: Extract<ProgrammeIdentity, { ok: true }>
  age: number | null
}
function setMatch(
  store: Store,
  rule: Row,
  programme: Row,
  channelId: string,
  age: number | null,
  episodeId: string | null,
  state: EpisodeRuleMatch['state'],
  message: string,
  recordingId: string | null,
) {
  store.run(
    `INSERT INTO dvr_episode_rule_matches (id,rule_id,programme_id,channel_id,title,starts_at,ends_at,age_rating,episode_id,state,message,recording_id,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(rule_id,programme_id) DO UPDATE SET channel_id=excluded.channel_id,title=excluded.title,
     starts_at=excluded.starts_at,ends_at=excluded.ends_at,age_rating=excluded.age_rating,episode_id=excluded.episode_id,state=excluded.state,
     message=excluded.message,recording_id=COALESCE(excluded.recording_id,dvr_episode_rule_matches.recording_id),updated_at=excluded.updated_at`,
    id(),
    rule.id,
    programme.id,
    channelId,
    programme.title,
    Date.parse(programme.starts_at),
    Date.parse(programme.ends_at ?? programme.starts_at),
    age,
    episodeId,
    state,
    message.slice(0, 500),
    recordingId,
    Date.now(),
  )
}
/**
 * One airing of a match whose own recording stopped without completing it
 * (viewer stop, failure, partial) is not rescheduled: same-airing
 * suppression. A schedule refused at capture start on its identity snapshot
 * is released, so a later correction can schedule that airing again.
 */
function suppressed(store: Store, ruleId: string, programmeId: string) {
  // Match rows are mutable UI projections: later passes/competing claims can
  // replace them. The recording's immutable rule/airing snapshot is the source
  // of truth for a viewer stop or failed/partial attempt on this airing.
  const r = store.one(
    `SELECT r.id,r.state FROM dvr_recording_episode_identity s
     JOIN dvr_recordings r ON r.id=s.recording_id
     LEFT JOIN dvr_recording_guide_policy g ON g.recording_id=r.id
     WHERE s.rule_id=? AND s.programme_id=?
       AND r.state NOT IN ('scheduled','recording','complete')
       AND NOT (r.state='blocked' AND (COALESCE(s.refused_at,0)<>0 OR COALESCE(g.refused_at,0)<>0))
     ORDER BY r.created_at,r.id LIMIT 1`,
    ruleId,
    programmeId,
  )
  return r ? { recording: r.id as string, state: r.state as string } : null
}
async function evaluateRule(
  store: Store,
  ruleId: string,
  summary: EpisodeRuleEvaluation,
  options: EpisodeRuleEvaluationOptions,
) {
  let rule = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
  if (!rule?.enabled) return
  summary.rules++
  const revision = rule.revision
  const checked = ruleProblem(store, rule)
  if ('problem' in checked) {
    block(store, rule, checked.problem!)
    summary.blocked++
    return
  }
  if (rule.status === 'blocked') {
    ruleEvent(store, rule.id, 'resumed', 'Rule conditions cleared.')
    store.run("UPDATE dvr_episode_rules SET status='active',message='' WHERE id=?", rule.id)
  }
  const channelRows = new Map<string, Row>()
  let unavailableGuides = 0
  for (const c of checked.channels!) {
    const row = store.one('SELECT * FROM tv_channels WHERE id=?', c.id)!
    if (guideState(store, row).status === 'matched') channelRows.set(c.id, row)
    else unavailableGuides++
  }
  const scope =
    rule.scope === 'episodes'
      ? new Set(
          store
            .all('SELECT episode_id FROM dvr_episode_rule_episodes WHERE rule_id=?', rule.id)
            .map((e) => e.episode_id as string),
        )
      : null
  const now = Date.now()
  const rows = channelRows.size
    ? store.all(
        `SELECT p.*,r.ratings,e.namespace evidence_namespace,e.evidence episode_evidence FROM tv_programmes p JOIN tv_programme_episode_evidence e ON e.programme_id=p.id
         LEFT JOIN tv_programme_ratings r ON r.programme_id=p.id
         WHERE p.channel_id IN (SELECT value FROM json_each(?)) AND p.starts_at>? AND p.starts_at<?
         ORDER BY p.starts_at,p.id LIMIT ?`,
        JSON.stringify([...channelRows.keys()]),
        new Date(now).toISOString(),
        new Date(now + HORIZON_MS - 60000).toISOString(),
        LIMITS.airingsPerRule,
      )
    : []
  const counts = { scheduled: 0, duplicates: 0, skipped: 0, unlinked: 0 }
  const owner = checked.owner!
  const groups = new Map<string, Airing[]>()
  const policy = rule.airing_policy as DvrRuleAiringPolicy
  // A cheap prefilter, never authority for scheduling: only reviewed identities
  // naming this series can contribute a match. Full currentEvidence/link/native
  // checks still run for candidates and inside the recording transaction.
  const candidateKeys = new Set(
    store
      .all(
        "SELECT identity_key FROM dvr_episode_links WHERE title_id=? AND state='current'",
        rule.title_id,
      )
      .map((link) => link.identity_key as string),
  )
  let work = 0
  const stillCurrent = () => {
    if (store.closed) return false
    const current = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
    if (!current?.enabled || current.revision !== revision) return false
    const problem = ruleProblem(store, current)
    if ('problem' in problem) {
      block(store, current, problem.problem!)
      summary.blocked++
      return false
    }
    return true
  }
  const pause = () => (++work % 32 === 0 ? yieldToEvents() : null)
  for (const programme of rows) {
    const pending = pause()
    if (pending) {
      await pending
      if (!stillCurrent()) return
    }
    const evidence = candidateKeys.size
      ? (JSON.parse(programme.episode_evidence) as GuideEpisodeEvidence)
      : null
    const scoped = evidence ? scopedIdentifiers(evidence) : null
    if (
      !scoped?.ok ||
      !scoped.items.some((item) =>
        candidateKeys.has(
          episodeIdentityKey(programme.evidence_namespace, item.system, item.value),
        ),
      )
    ) {
      counts.unlinked++
      continue
    }
    const channel = channelRows.get(programme.channel_id)!
    const identity = programmeIdentity(store, channel, programme.id)
    const age = classifyProgramme(
      store,
      { ...owner, ageLimit: null },
      channel,
      programmeOf(programme),
    ).ageRating
    if (!identity.ok) {
      // Only airings a reviewed link attributes to this series are reported.
      if (identity.titles?.includes(rule.title_id)) {
        setMatch(store, rule, programme, channel.id, age, null, 'skipped', identity.reason, null)
        counts.skipped++
      } else counts.unlinked++
      continue
    }
    if (identity.title.id !== rule.title_id) continue
    if (scope && !scope.has(identity.episode.id)) continue
    const skip = (message: string) => {
      setMatch(
        store,
        rule!,
        programme,
        channel.id,
        age,
        identity.episode.id,
        'skipped',
        message,
        null,
      )
      counts.skipped++
    }
    if (!programme.ends_at) {
      skip(reasons.ended)
      continue
    }
    if (owner.ageLimit != null && (age == null || age > owner.ageLimit)) {
      skip(reasons.restricted)
      continue
    }
    if (policy === 'guide-new-only') {
      const eligible = newOnlyCheck(store, channel, programme.id)
      if (!eligible.eligible) {
        skip(eligible.reason)
        continue
      }
    }
    const list = groups.get(identity.episode.id) ?? []
    list.push({ programme, channel, identity, age })
    groups.set(identity.episode.id, list)
  }
  // Earliest eligible airing first; ties: lower channel number, then channel id, then programme id.
  const ordered = [...groups.entries()].map(([episodeId, airings]) => ({
    episodeId,
    airings: airings.sort(
      (a, b) =>
        (a.programme.starts_at < b.programme.starts_at
          ? -1
          : a.programme.starts_at > b.programme.starts_at
            ? 1
            : 0) ||
        a.channel.number - b.channel.number ||
        (a.channel.id < b.channel.id ? -1 : a.channel.id > b.channel.id ? 1 : 0) ||
        (a.programme.id < b.programme.id ? -1 : 1),
    ),
  }))
  ordered.sort((a, b) =>
    a.airings[0].programme.starts_at < b.airings[0].programme.starts_at
      ? -1
      : a.airings[0].programme.starts_at > b.airings[0].programme.starts_at
        ? 1
        : a.episodeId < b.episodeId
          ? -1
          : 1,
  )
  let created = 0
  for (const group of ordered) {
    const pending = pause()
    if (pending) await pending
    if (store.closed) return
    rule = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
    if (!rule?.enabled || rule.revision !== revision) return
    const recheck = ruleProblem(store, rule)
    if ('problem' in recheck) {
      block(store, rule, recheck.problem!)
      summary.blocked++
      return
    }
    const covered = async (claim: Row) => {
      for (const a of group.airings) {
        const pending = pause()
        if (pending) {
          await pending
          if (!stillCurrent()) return
        }
        const own = claim.rule_id === rule!.id && claim.programme_id === a.programme.id
        setMatch(
          store,
          rule!,
          a.programme,
          a.channel.id,
          a.age,
          group.episodeId,
          own ? 'scheduled' : 'duplicate',
          own ? 'Scheduled.' : reasons.claimed,
          claim.id,
        )
        if (!own) counts.duplicates++
      }
    }
    const claim = episodeClaim(store, rule.profile_id, group.episodeId)
    if (claim) {
      await covered(claim)
      continue
    }
    if (created >= LIMITS.schedulesPerPass) break
    let done = false
    for (const airing of group.airings) {
      const pending = pause()
      if (pending) {
        await pending
        if (!stillCurrent()) return
      }
      if (done) break
      const stopped = suppressed(store, rule.id, airing.programme.id)
      if (stopped) {
        setMatch(
          store,
          rule,
          airing.programme,
          airing.channel.id,
          airing.age,
          group.episodeId,
          'duplicate',
          stopped.state === 'cancelled'
            ? 'A viewer stopped this rule’s recording of this airing; it is not rescheduled.'
            : 'This rule’s recording of this airing did not complete; this airing is not retried automatically.',
          stopped.recording,
        )
        counts.duplicates++
        continue
      }
      await options.beforeSchedule?.(airing.programme.id)
      if (store.closed) return
      let captured = null as Extract<ProgrammeIdentity, { ok: true }> | null
      const reviewed: ReviewedAiringCheck = {
        replay: () => null,
        verify(p, channel) {
          const current = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
          if (!current?.enabled || current.revision !== revision || current.profile_id !== p.id)
            return fail(409, 'The rule changed or was disabled while scheduling.')
          const bound = store.one(
            'SELECT source_key FROM dvr_episode_rule_channels WHERE rule_id=? AND channel_id=?',
            ruleId,
            channel.id,
          )
          if (!bound || safeKey(store, channel.id) !== bound.source_key)
            fail(409, 'The channel source changed while scheduling.')
          const latest = programmeIdentity(store, channel, airing.programme.id)
          if (!latest.ok) return fail(409, latest.reason)
          const okNow = latest
          if (okNow.link.id !== airing.identity.link.id || okNow.episode.id !== group.episodeId)
            fail(409, reasons.changed)
          if (
            current.scope === 'episodes' &&
            !store.one(
              'SELECT 1 FROM dvr_episode_rule_episodes WHERE rule_id=? AND episode_id=?',
              ruleId,
              group.episodeId,
            )
          )
            fail(409, reasons.scope)
          if (!visible(p, okNow.title)) fail(403, reasons.access)
          if (episodeClaim(store, p.id, group.episodeId)) fail(409, reasons.claimed)
          captured = okNow
        },
        remember(p, recording) {
          saveEpisodeSnapshot(store, recording, {
            profileId: p.id,
            ruleId,
            channelId: airing.channel.id,
            identity: captured!,
            sourceKey: safeKey(store, airing.channel.id)!,
          })
        },
      }
      try {
        const recording = await scheduleRecording(store, owner, airing.channel.id, {
          programmeId: airing.programme.id,
          paddingBeforeSeconds: rule.padding_before,
          paddingAfterSeconds: rule.padding_after,
          priority: rule.priority,
          ...(policy === 'guide-new-only'
            ? { airingPolicy: { policy: 'guide-new-only' as const, ruleId } }
            : {}),
          reviewed,
        })
        if (store.closed) return
        setMatch(
          store,
          rule,
          airing.programme,
          airing.channel.id,
          airing.age,
          group.episodeId,
          'scheduled',
          'Scheduled.',
          recording.id,
        )
        for (const other of group.airings) {
          const pending = pause()
          if (pending) {
            await pending
            if (!stillCurrent()) return
          }
          if (other !== airing && !suppressed(store, rule.id, other.programme.id)) {
            setMatch(
              store,
              rule,
              other.programme,
              other.channel.id,
              other.age,
              group.episodeId,
              'duplicate',
              reasons.claimed,
              recording.id,
            )
            counts.duplicates++
          }
        }
        ruleEvent(
          store,
          ruleId,
          'scheduled',
          `Scheduled S${airing.identity.episode.season} E${airing.identity.episode.number} at ${airing.programme.starts_at}.`,
        )
        counts.scheduled++
        created++
        done = true
      } catch (error) {
        if (store.closed) return
        const message =
          error instanceof HttpError ? error.message : 'The airing could not be scheduled.'
        const raced = episodeClaim(store, rule.profile_id, group.episodeId)
        if (raced) {
          await covered(raced)
          done = true
          break
        }
        const sameProgramme =
          error instanceof HttpError && error.status === 409 && /already scheduled/.test(message)
            ? store.one(
                "SELECT id FROM dvr_recordings WHERE profile_id=? AND programme_id=? AND state IN ('scheduled','recording','complete') LIMIT 1",
                rule.profile_id,
                airing.programme.id,
              )
            : undefined
        setMatch(
          store,
          rule,
          airing.programme,
          airing.channel.id,
          airing.age,
          group.episodeId,
          sameProgramme ? 'duplicate' : 'skipped',
          sameProgramme
            ? 'Your existing recording of this airing covers it; it is not a claim on the Lantern episode.'
            : message,
          sameProgramme?.id ?? null,
        )
        if (sameProgramme) counts.duplicates++
        else counts.skipped++
        const current = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
        if (!current?.enabled || current.revision !== revision) return
        const problem = ruleProblem(store, current)
        if ('problem' in problem) {
          block(store, current, problem.problem!)
          summary.blocked++
          return
        }
      }
    }
  }
  if (store.closed) return
  summary.scheduled += counts.scheduled
  summary.duplicates += counts.duplicates
  summary.skipped += counts.skipped
  const final = store.one('SELECT * FROM dvr_episode_rules WHERE id=?', ruleId)
  if (!final?.enabled || final.revision !== revision || final.status === 'blocked') return
  const linked = groups.size
  const guideNote = unavailableGuides
    ? ` ${unavailableGuides} chosen channel${unavailableGuides === 1 ? ' has' : 's have'} no current guide and ${unavailableGuides === 1 ? 'was' : 'were'} not checked.`
    : ''
  store.run(
    "UPDATE dvr_episode_rules SET status='active',message=?,evaluated_at=? WHERE id=?",
    (linked || counts.skipped
      ? `Checked upcoming airings with reviewed links to ${linked} episode${linked === 1 ? '' : 's'}: ${counts.scheduled} newly scheduled, ${counts.duplicates} already covered, ${counts.skipped} not scheduled.`
      : 'No upcoming airing on the chosen channels in the next seven days has a usable reviewed link to an episode this rule covers.') +
      guideNote,
    Date.now(),
    ruleId,
  )
  store.run(
    `DELETE FROM dvr_episode_rule_matches WHERE rule_id=? AND ends_at<?
     AND id NOT IN (SELECT id FROM dvr_episode_rule_matches WHERE rule_id=? ORDER BY starts_at DESC LIMIT 100)`,
    ruleId,
    Date.now() - 30 * 86400000,
    ruleId,
  )
}

// -------------------------------------------------------------------- worker

export class DvrEpisodeRuleWorker {
  private store: Store
  private timer: ReturnType<typeof setInterval> | null = null
  private running: Promise<unknown> | null = null
  private again = false
  private stopped = false
  readonly intervalMs: number
  constructor(store: Store, intervalMs = 5 * 60000) {
    this.store = store
    this.intervalMs = intervalMs
    store.disposers.add(() => this.stop())
  }
  start() {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => this.wake(), this.intervalMs)
    this.timer.unref()
    this.wake()
  }
  /** Request a pass soon (after a confirmation or guide refresh); coalesces while one runs. */
  wake() {
    if (this.stopped || this.store.closed) return
    if (this.running) {
      this.again = true
      return
    }
    this.running = evaluateEpisodeRules(this.store)
      .catch(() => {})
      .finally(() => {
        this.running = null
        if (this.again && !this.stopped) {
          this.again = false
          this.wake()
        }
      })
  }
  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
  }
  async settled() {
    while (this.running) await this.running
  }
}
const workers = new WeakMap<Store, DvrEpisodeRuleWorker>(),
  liveWorkers = new Set<DvrEpisodeRuleWorker>()
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    for (const w of liveWorkers) w.stop()
    liveWorkers.clear()
  })
/** Called from startBackgroundJobs. Idempotent per store; schedules nothing until a rule is confirmed. */
export function startDvrEpisodeRules(store: Store, intervalMs?: number) {
  ensure(store)
  let w = workers.get(store)
  if (!w) {
    w = new DvrEpisodeRuleWorker(store, intervalMs)
    workers.set(store, w)
    liveWorkers.add(w)
    store.disposers.add(() => liveWorkers.delete(w!))
    w.start()
  }
  return w
}
/** After confirmations and successful guide refreshes. No-op before startDvrEpisodeRules. */
export function wakeDvrEpisodeRules(store: Store) {
  workers.get(store)?.wake()
}
export async function settleDvrEpisodeRules(store: Store) {
  await workers.get(store)?.settled()
  await passes.get(store)
}

// --------------------------------------------------------------------- route

/**
 * HTTP adapter for `dvr-episodes/...` (see docs/dvr-episode-identity.md).
 * `fresh` must be http.ts's checkedProfile so writes re-resolve the active
 * profile after their body was read.
 */
export async function routeDvrEpisodes(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, parse } = context
  if (path !== 'dvr-episodes' && !path.startsWith('dvr-episodes/')) return null
  const parts = path.split('/').slice(1)
  const [area, a, b, c, extra] = parts
  const unknown = () => fail(404, 'Unknown native-episode endpoint.')
  if (extra !== undefined) return unknown()
  if (area === 'links') {
    if (method === 'GET' && a === 'candidates' && b === undefined)
      return { status: 200, body: await episodeLinkCandidates(store, fresh, query) }
    if (method === 'GET' && a === undefined)
      return { status: 200, body: episodeLinks(store, fresh(), query) }
    if (method === 'GET' && a === 'history' && b === undefined) {
      parameters(query, [])
      return { status: 200, body: episodeLinkHistory(store, fresh()) }
    }
    if (method === 'POST' && a === 'previews' && b === undefined) {
      const input = await parse(episodeLinkPreviewSchema)
      return { status: 201, body: previewEpisodeLink(store, fresh(), input) }
    }
    if (method === 'POST' && a === 'previews' && b && c === 'confirm') {
      if (!PREVIEW_ID.test(b)) fail(404, 'This review is unavailable. Review the link again.')
      const input = await parse(episodeConfirmSchema)
      return { status: 200, body: confirmEpisodeLink(store, fresh, b, input) }
    }
    return unknown()
  }
  if (area === 'series' && method === 'GET') {
    if (a === undefined) return { status: 200, body: nativeSeries(store, fresh(), query) }
    if (b === undefined && /^[^/]{1,100}$/.test(a))
      return { status: 200, body: await episodeRuleChoices(store, fresh, a, query) }
    return unknown()
  }
  if (area === 'rules') {
    if (a === undefined && method === 'GET')
      return { status: 200, body: episodeRules(store, fresh(), query) }
    if (a === 'previews' && method === 'POST') {
      if (b === undefined) {
        const input = await parse(episodeRulePreviewSchema)
        return { status: 201, body: await previewEpisodeRule(store, fresh, input) }
      }
      if (c === 'confirm') {
        if (!PREVIEW_ID.test(b)) fail(404, 'This review is unavailable. Review the rule again.')
        const input = await parse(episodeConfirmSchema)
        return { status: 200, body: await confirmEpisodeRule(store, fresh, b, input) }
      }
      return unknown()
    }
    if (a && PREVIEW_ID.test(a) && c === undefined) {
      if (b === undefined && method === 'GET') {
        parameters(query, [])
        return { status: 200, body: episodeRuleDetails(store, fresh(), a) }
      }
      if (method === 'POST' && b === 'disable') {
        const input = await parse(episodeRuleStopSchema)
        return { status: 200, body: await disableEpisodeRule(store, fresh, a, input) }
      }
      if (method === 'POST' && b === 'delete') {
        const input = await parse(episodeRuleStopSchema)
        return { status: 200, body: await deleteEpisodeRule(store, fresh, a, input) }
      }
      if (method === 'POST' && b === 'evaluate') {
        await parse(episodeRuleEvaluateSchema)
        return { status: 200, body: await evaluateEpisodeRuleNow(store, fresh, a) }
      }
    }
    return unknown()
  }
  return unknown()
}
