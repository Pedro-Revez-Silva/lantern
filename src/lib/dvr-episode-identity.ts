// Browser-safe contract for reviewed guide-to-native episode links and
// native-episode recording rules (docs/dvr-episode-identity.md).
//
// A guide identifier is the guide provider's ASSERTION about one broadcast. A
// reviewed link records a native administrator's DECISION that one
// episode-scoped identifier of one trusted guide namespace means one existing
// Lantern episode. Neither proves what a broadcast contains, its language or
// whether a capture is the whole episode. Lantern never derives a native
// episode from titles, guide season/episode numbers or years.
//
// This file must not import server code. Companion to src/lib/types.ts, which
// is intentionally unchanged.
import type { GuideCoordinates, GuideEpisodeLabel } from './guide-evidence.ts'
import type { DvrRuleAiringPolicy } from './guide-evidence.ts'

export const episodeIdentityLimits = {
  /** How long a link or rule review stays confirmable. */
  previewMinutes: 10,
  /** How long a confirmed review answers a repeated confirmation. */
  replayHours: 24,
  /** Link candidates per page (one per distinct identifier). */
  candidatesPage: 30,
  /** Guide rows examined per candidate page. */
  candidateScan: 5000,
  /** Current links listed for administrators. */
  links: 100,
  /** Link history entries listed. */
  history: 30,
  /** Channels a native-episode rule may select. */
  channelsPerRule: 16,
  /** Exact native episodes a rule may list. */
  episodesPerRule: 50,
  /** Native series returned by a series search. */
  seriesResults: 20,
  /** Native episodes returned for one season. */
  seasonEpisodes: 200,
  /** Recordable channels offered when choosing a rule's channels. */
  channelChoices: 200,
  /** Enabled rules evaluated per background pass. */
  rulesPerPass: 100,
  /** Guide rows with evidence examined per rule and pass. */
  airingsPerRule: 2000,
  /** New schedules one rule may create per pass. */
  schedulesPerPass: 20,
  listMatches: 5,
  detailMatches: 50,
  events: 50,
  horizonDays: 7,
  queryMin: 2,
  queryMax: 100,
} as const

// ------------------------------------------------------------ identity class

/**
 * Only identifier classes that genuinely name ONE episode can establish a
 * link. The guide parser (src/lib/guide-evidence.ts) also keeps series, film,
 * sports and title-level identifiers; those never become episode identity.
 * - dd_progid `EP` + 8 digits + 4-digit episode suffix other than 0000
 *   (Schedules Direct episode programme; `SH`/`MV`/`SP` and `EP…0000` are not).
 * - thetvdb.com `episode/N` (TheTVDB episode record; `series/N` is not).
 * TMDB `movie/N` and IMDb `title/ttN` are film/title scoped or ambiguous.
 */
export const episodeIdentityClasses = ['schedules-direct-episode', 'thetvdb-episode'] as const
export type EpisodeIdentityClass = (typeof episodeIdentityClasses)[number]
export const episodeIdentityClassLabel: Record<EpisodeIdentityClass, string> = {
  'schedules-direct-episode': 'Schedules Direct episode identifier',
  'thetvdb-episode': 'TheTVDB episode identifier',
}

/** The canonical episode-scoped form of one stored guide identifier, or null. */
export function episodeScopedIdentifier(
  system: string,
  value: string,
): { system: string; value: string; kind: EpisodeIdentityClass } | null {
  if (typeof system !== 'string' || typeof value !== 'string') return null
  if (system === 'dd_progid') {
    const match = /^EP(\d{8})\.?(\d{4})$/.exec(value)
    if (!match || match[2] === '0000') return null
    return { system, value: `EP${match[1]}.${match[2]}`, kind: 'schedules-direct-episode' }
  }
  if (system === 'thetvdb.com') {
    const match = /^episode\/(\d{1,10})$/.exec(value)
    if (!match || Number(match[1]) < 1) return null
    return { system, value: `episode/${Number(match[1])}`, kind: 'thetvdb-episode' }
  }
  return null
}

/**
 * Guard stored with a link: the guide's own season/episode/part assertion
 * (or its absence) for that identifier when it was reviewed. A later broadcast
 * carrying the same identifier with different coordinates is treated as a
 * possible provider reuse and is skipped, never re-pointed. Totals are not
 * part of the guard.
 */
export type EpisodeIdentityGuard = {
  status: GuideCoordinates['status']
  season: number | null
  episode: number | null
  part: number | null
}
export const coordinateGuard = (c: GuideCoordinates): EpisodeIdentityGuard => ({
  status: c.status,
  season: c.status === 'listed' ? c.season : null,
  episode: c.status === 'listed' ? c.episode : null,
  part: c.status === 'listed' ? c.part : null,
})
export const sameGuard = (a: EpisodeIdentityGuard, b: EpisodeIdentityGuard) =>
  a.status === b.status && a.season === b.season && a.episode === b.episode && a.part === b.part

/** Viewer-safe skip/refusal reasons. No titles, identifiers or source details. */
export const episodeIdentityReasons = {
  unavailable:
    'The channel guide is unavailable, so this airing’s episode identifier cannot be checked.',
  missing: 'The guide no longer lists this airing.',
  source: 'This airing’s guide identifiers are not from the channel’s current guide source.',
  none: 'The guide gives no supported episode identifier for this airing.',
  ambiguous: 'The guide gives several different episode identifiers for this airing.',
  unlinked:
    'No administrator has reviewed a link from this airing’s episode identifier to a Lantern episode.',
  conflicting: 'This airing’s reviewed identifiers link to different Lantern episodes.',
  drift:
    'The guide’s season or episode numbers for this identifier changed since the link was reviewed.',
  native: 'The linked Lantern episode changed or is no longer available.',
  changed: 'The reviewed link for this airing’s identifier was corrected or retired.',
  scope: 'This airing’s Lantern episode is not part of the rule.',
  claimed:
    'Another airing of this Lantern episode is already scheduled, recording or recorded for this profile.',
  access: 'This Lantern series is unavailable under the owner’s content limits.',
  ended: 'The guide has no end time for this airing.',
  restricted: 'Unavailable under the owner’s content limits, or its classification is unknown.',
} as const
export const episodeIdentityRefusal = (reason: string) =>
  `Not captured: this schedule records a reviewed Lantern episode link. ${reason} Retry to check the guide again.`

export const episodeLinkAssertion =
  'Guide identifiers are the guide provider’s assertions about a broadcast. A reviewed link records an administrator’s decision that this identifier means this Lantern episode. It does not verify what is broadcast, its language, or that a recording will contain the whole episode.'
export const episodeRuleExplanation =
  'Lantern records airings whose guide identifier an administrator has explicitly linked to an episode of this series, on the channels you choose. Titles, guide season and episode numbers and years are never used to guess an episode. Within this rule, the earliest eligible airing is chosen (ties go to the lower channel number, then the channel’s id). Across your rules, the first rule to schedule an episode claims it; another airing is not scheduled while one is scheduled, recording or complete. Your manual recordings and other profiles’ recordings are not counted. Recordings are not checked for complete or correct content.'

// ------------------------------------------------------------- shared facts

export type NativeEpisodeFacts = {
  titleId: string
  seriesName: string
  episodeId: string
  season: number
  number: number
  name: string
}
export const nativeEpisodeText = (e: Pick<NativeEpisodeFacts, 'season' | 'number' | 'name'>) =>
  `S${e.season} E${e.number}${e.name ? ` · ${e.name}` : ''}`

export type GuideBroadcastFacts = {
  programmeId: string
  channelId: string
  channelName: string
  channelNumber: number
  title: string
  start: string
  end: string | null
  guideEpisode: GuideEpisodeLabel | null
}

// --------------------------------------------------------- admin link review

export type EpisodeLinkSummary = {
  id: string
  identityClass: EpisodeIdentityClass
  /** Null when the linked Lantern episode no longer exists. */
  native: NativeEpisodeFacts | null
  /** Guide title and episode text shown when the link was reviewed. */
  guideTitle: string
  guideEpisodeText: string
  reviewedAt: number
  reviewedBy: string | null
  /** Null when the link can be used; otherwise why matching skips it. */
  problem: string | null
}
export type EpisodeLinkCandidate = {
  /** Opaque review handle: `<programmeId>.<slot>`. Never contains the identifier. */
  handle: string
  identityClass: EpisodeIdentityClass
  broadcast: GuideBroadcastFacts
  /** Current listed airings in this guide namespace carrying this identifier. */
  airings: number
  current: EpisodeLinkSummary | null
}
export type EpisodeLinkCandidates = {
  state: 'ok' | 'not-configured' | 'unavailable' | 'no-guide'
  message: string | null
  serverTime: string
  items: EpisodeLinkCandidate[]
  nextCursor: string | null
}
export type EpisodeLinkList = { items: EpisodeLinkSummary[]; more: boolean }
export type EpisodeLinkHistoryEntry = {
  id: string
  at: number
  action: 'linked' | 'corrected' | 'retired'
  identityClass: EpisodeIdentityClass
  guideTitle: string
  from: NativeEpisodeFacts | null
  to: NativeEpisodeFacts | null
  actorName: string | null
}
export type EpisodeLinkPreviewRequest = {
  handle: string
  /** Null retires the current link for this identifier. */
  episodeId: string | null
}
export type EpisodeLinkPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  identityClass: EpisodeIdentityClass
  broadcast: GuideBroadcastFacts
  airings: number
  current: EpisodeLinkSummary | null
  /** Null when this review retires the current link. */
  proposed: NativeEpisodeFacts | null
  effects: {
    futureOnly: true
    /** Recordings already scheduled from the current link; unstarted ones are rechecked at capture start. */
    unstartedSchedules: number
    /** Captures and archives keep the identity they were captured with. */
    capturedRecordings: number
  }
}
export type EpisodeLinkReceipt = {
  changeId: string
  replayed: boolean
  at: number
  action: 'linked' | 'corrected' | 'retired'
  to: NativeEpisodeFacts | null
  current: { link: EpisodeLinkSummary | null; superseded: boolean }
}

// ------------------------------------------------------ native-episode rules

export type EpisodeRuleScope = { kind: 'all' } | { kind: 'episodes'; episodeIds: string[] }
export type EpisodeRuleDraft = {
  titleId: string
  channelIds: string[]
  scope: EpisodeRuleScope
  airingPolicy: DvrRuleAiringPolicy
  paddingBeforeSeconds: number
  paddingAfterSeconds: number
  priority: number
}
export type EpisodeRulePreviewRequest = EpisodeRuleDraft & {
  /** Present to edit (and enable) an existing rule; absent to create one. */
  ruleId?: string
  expectedRevision?: number
}
export type EpisodeRuleChannel = {
  id: string
  name: string
  number: number
  /** False when the channel is gone or its source changed since the rule was confirmed. */
  current: boolean
}
export type EpisodeRuleMatch = {
  id: string
  programmeId: string | null
  channelName: string
  title: string
  startsAt: number
  endsAt: number
  episode: Pick<NativeEpisodeFacts, 'episodeId' | 'season' | 'number' | 'name'> | null
  state: 'scheduled' | 'duplicate' | 'skipped'
  message: string
  recordingId: string | null
  recordingState: string | null
  restricted: boolean
  updatedAt: number
}
export type EpisodeRuleScopeFacts =
  { kind: 'all' } | { kind: 'episodes'; episodes: NativeEpisodeFacts[]; missing: number }
export type EpisodeRule = {
  id: string
  titleId: string
  seriesName: string
  enabled: boolean
  status: 'active' | 'blocked' | 'disabled'
  message: string
  scope: EpisodeRuleScopeFacts
  channels: EpisodeRuleChannel[]
  airingPolicy: DvrRuleAiringPolicy
  paddingBeforeSeconds: number
  paddingAfterSeconds: number
  priority: number
  revision: number
  createdAt: number
  updatedAt: number
  evaluatedAt: number | null
  scheduledCount: number
  matches: EpisodeRuleMatch[]
  events: { kind: string; message: string; at: number }[]
}
export type EpisodeRules = {
  configured: boolean
  canRecord: boolean
  items: EpisodeRule[]
  /** Rules this profile owns of both kinds, against the shared per-profile limit. */
  used: number
  limit: number
}
export type EpisodeRuleChoices = {
  configured: boolean
  canRecord: boolean
  reason: string | null
  series: { id: string; name: string }
  channels: { id: string; name: string; number: number }[]
  seasons: { number: number; episodes: number }[]
  season: number | null
  episodes: NativeEpisodeFacts[]
  /** Current usable reviewed links to episodes of this series. */
  linkedEpisodes: number
}
export type EpisodeRulePreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  ruleId: string | null
  baseRevision: number | null
  series: { id: string; name: string }
  channels: { id: string; name: string; number: number }[]
  scope: EpisodeRuleScopeFacts
  airingPolicy: DvrRuleAiringPolicy
  paddingBeforeSeconds: number
  paddingAfterSeconds: number
  priority: number
  /** Usable reviewed links to episodes this rule would cover now. */
  linkedEpisodes: number
  previous: Pick<EpisodeRule, 'enabled' | 'revision' | 'scope' | 'channels'> | null
}
export type EpisodeRuleReceipt = {
  replayed: boolean
  outcome: 'created' | 'updated'
  /** The rule as stored NOW; null when it was deleted since. */
  rule: EpisodeRule | null
  /** True when a later change (another edit, disable or delete) replaced this confirmation. */
  superseded: boolean
}
export type EpisodeRuleStop = { cancelScheduled?: boolean; expectedRevision: number }

export const isEpisodeRuleScope = (value: unknown): value is EpisodeRuleScope =>
  !!value &&
  typeof value === 'object' &&
  ((value as EpisodeRuleScope).kind === 'all' ||
    ((value as EpisodeRuleScope).kind === 'episodes' &&
      Array.isArray((value as { episodeIds?: unknown }).episodeIds)))

export function episodeScopeText(scope: EpisodeRuleScopeFacts) {
  if (scope.kind === 'all') return 'All episodes of this series, including episodes added later'
  const n = scope.episodes.length
  return `${n} chosen episode${n === 1 ? '' : 's'} only${scope.missing ? ` (${scope.missing} no longer in the catalogue)` : ''}`
}
export const episodeMatchState: Record<EpisodeRuleMatch['state'], string> = {
  scheduled: 'Scheduled',
  duplicate: 'Already covered',
  skipped: 'Not scheduled',
}
