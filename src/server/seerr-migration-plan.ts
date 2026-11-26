import type { Profile } from '../lib/types.ts'
import type {
  ImportQuality,
  SeerrIdentityNotice,
  SeerrPlannedOutcome,
  SeerrProfileAccess,
  SeerrProfileChoice,
  SeerrRequestStatus,
  SeerrUserDecision,
  SeerrUserProof,
} from '../lib/seerr-migration.ts'
import { digest, id, type Row, type Store } from './store.ts'
import { profileDto, visible } from './domain.ts'
import {
  certification,
  identityLookup,
  image,
  providerDetails,
  seasons as providerSeasons,
  text,
  year,
} from './metadata.ts'
import {
  ensureExternalIdentitiesSchema,
  externalIdentitiesForNative,
  lookupExternalIdentity,
} from './external-identities.ts'
import { titleLibraryHidden, withLibraryScope } from './library-access.ts'
import { currentTitleId } from './title-consolidation.ts'
import { recordImportHold } from './request-import-holds.ts'
import {
  createdProfile,
  isNewTarget,
  newTargetProblem,
  plannedProfile,
  plannedTitleHidden,
  targetBasis,
} from './seerr-migration-people.ts'
import type {
  SeerrConfig,
  SourceRequest,
  SourceUser,
  StoredRouteFact,
} from './seerr-migration-source.ts'
import { routeStateOf } from './seerr-migration-source.ts'

type Kind = 'movie' | 'series'

export const decisionOf = (row: Row): SeerrUserDecision => JSON.parse(row.decision)

export function profileChoices(store: Store, instance: string): SeerrProfileChoice[] {
  ensureExternalIdentitiesSchema(store)
  return store
    .all(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id
       WHERE p.disabled=0 AND a.disabled=0 AND a.id<>'demo-household' ORDER BY a.name,p.name,p.id`,
    )
    .map((row) => {
      const profile = profileDto(row)
      const linked = store.one(
        "SELECT external_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' AND native_id=?",
        instance,
        row.id,
      )
      return {
        id: row.id,
        name: row.name,
        householdName: row.account_name,
        ageLimit: profile.ageLimit,
        canRequest: profile.canRequest,
        linkedSourceUserId: linked ? String(linked.external_id) : null,
      }
    })
}

export function liveProfile(store: Store, profileId: string) {
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record,
       a.disabled account_disabled FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
    profileId,
  )
  if (!row || row.disabled || row.account_disabled || row.account_id === 'demo-household')
    return null
  return { row, profile: profileDto(row) }
}

export function userProposal(
  store: Store,
  config: SeerrConfig,
  user: SourceUser,
): { proof: SeerrUserProof; profileId: string | null } {
  const earlier = lookupExternalIdentity(store, {
    source: 'seerr',
    serverId: config.instance,
    kind: 'user',
    externalId: user.id,
  })
  if (earlier) return { proof: 'earlier-migration', profileId: earlier.nativeId }
  if (config.jellyfinServer && user.kind === 'jellyfin' && user.jellyfinUserId) {
    const linked = lookupExternalIdentity(store, {
      source: 'jellyfin',
      serverId: config.jellyfinServer,
      kind: 'user',
      externalId: user.jellyfinUserId,
    })
    if (linked) return { proof: 'jellyfin-link', profileId: linked.nativeId }
  }
  return { proof: null, profileId: null }
}

export type SeerrIdentityScope = { instance: string; jellyfinServer: string | null }

export const identityScopeOf = (config: SeerrConfig): SeerrIdentityScope => ({
  instance: config.instance,
  jellyfinServer: config.jellyfinServer,
})

export const accessOf = (profile: Profile): SeerrProfileAccess =>
  profile.canRequest ? 'requests' : 'history-only'

const provableJellyfinUser = (user: Row): string | null =>
  user.kind === 'jellyfin' && user.jellyfin_user_id ? String(user.jellyfin_user_id) : null

function jellyfinProfileOf(store: Store, scope: SeerrIdentityScope, user: Row) {
  const jellyfinUserId = provableJellyfinUser(user)
  if (!scope.jellyfinServer || !jellyfinUserId) return null
  return (
    lookupExternalIdentity(store, {
      source: 'jellyfin',
      serverId: scope.jellyfinServer,
      kind: 'user',
      externalId: jellyfinUserId,
    })?.nativeId ?? null
  )
}

function jellyfinUsersOfProfile(store: Store, scope: SeerrIdentityScope, profileId: string) {
  if (!scope.jellyfinServer) return []
  return externalIdentitiesForNative(store, {
    source: 'jellyfin',
    serverId: scope.jellyfinServer,
    kind: 'user',
    nativeId: profileId,
  })
    .map((b) => b.externalId)
    .sort()
}

export function jellyfinBasis(
  store: Store,
  scope: SeerrIdentityScope,
  user: Row,
  profileId: string | null,
) {
  return JSON.stringify([
    scope.jellyfinServer,
    provableJellyfinUser(user),
    jellyfinProfileOf(store, scope, user),
    profileId ? jellyfinUsersOfProfile(store, scope, profileId) : [],
  ])
}

export function earlierSeerrProfile(store: Store, scope: SeerrIdentityScope, user: Row) {
  return (
    lookupExternalIdentity(store, {
      source: 'seerr',
      serverId: scope.instance,
      kind: 'user',
      externalId: String(user.source_user_id),
    })?.nativeId ?? null
  )
}

export function identityProblem(
  store: Store,
  scope: SeerrIdentityScope,
  user: Row,
  profileId: string,
): string | null {
  const earlier = earlierSeerrProfile(store, scope, user)
  if (earlier && earlier !== profileId)
    return 'An earlier move linked this Seerr person to another profile.'
  const taken = store.one(
    "SELECT external_id FROM external_identities WHERE source='seerr' AND server_id=? AND kind='user' AND native_id=?",
    scope.instance,
    profileId,
  )
  if (taken && String(taken.external_id) !== String(user.source_user_id))
    return 'This profile is already linked to another Seerr person.'
  const jellyfinProfile = jellyfinProfileOf(store, scope, user)
  if (jellyfinProfile && jellyfinProfile !== profileId)
    return 'This Seerr person’s Jellyfin account is linked to another Lantern profile.'
  const jellyfinUserId = provableJellyfinUser(user)
  if (
    jellyfinUserId &&
    jellyfinUsersOfProfile(store, scope, profileId).some((other) => other !== jellyfinUserId)
  )
    return 'This profile is linked to a different Jellyfin person.'
  return null
}

export function identityNotice(
  store: Store,
  scope: SeerrIdentityScope,
  user: Row,
): SeerrIdentityNotice | null {
  if (!provableJellyfinUser(user) || earlierSeerrProfile(store, scope, user)) return null
  if (!scope.jellyfinServer) return 'jellyfin-proof-unavailable'
  return jellyfinProfileOf(store, scope, user) ? null : 'jellyfin-not-linked'
}

export function decisionProblem(
  store: Store,
  config: SeerrConfig,
  users: Row[],
  user: Row,
  decision: SeerrUserDecision,
): string | null {
  if (decision.kind === 'skip') return null
  if (isNewTarget(decision)) return newTargetProblem(store, config.instance, users, user, decision)
  const live = liveProfile(store, decision.profileId)
  if (!live) return 'This profile is not available.'
  const identity = identityProblem(store, identityScopeOf(config), user, decision.profileId)
  if (identity) return identity
  const other = users.find(
    (u) =>
      u.source_user_id !== user.source_user_id &&
      (() => {
        const d = decisionOf(u)
        return d.kind === 'profile' && d.profileId === live.row.id
      })(),
  )
  if (other) return 'Another Seerr person is already going to this profile.'
  return null
}

export const sqliteTime = (iso: string) =>
  new Date(iso).toISOString().slice(0, 19).replace('T', ' ')

export type PlannedRequest = {
  sourceRequestId: string
  position: number
  request: SourceRequest | null
  outcome: SeerrPlannedOutcome
  detail: string | null
  profileId: string | null
  titleId: string | null
  newTitle: { kind: Kind; tmdbId: number; fingerprint: string } | null
  titleName: string
  titleYear: number
  importedSeasons: number[] | null
  missingSeasons: number[]
  groupKey: string | null
  reviewerProfileId: string | null
  access: SeerrProfileAccess | null
  jellyfinBasis: string | null
  targetKey: string | null
}

export function excludedTitle(store: Store, migration: Row, kind: Kind, tmdbId: number) {
  return !!store.one(
    "SELECT 1 FROM seerr_migration_read_failures WHERE migration_id=? AND title_kind=? AND tmdb_id=? AND state='excluded'",
    migration.id,
    kind,
    tmdbId,
  )
}

function excludedTitleDigest(store: Store, migration: Row) {
  const excluded = store
    .all(
      "SELECT title_kind,tmdb_id,revision FROM seerr_migration_read_failures WHERE migration_id=? AND state='excluded' ORDER BY title_kind,tmdb_id",
      migration.id,
    )
    .map((r) => [r.title_kind, r.tmdb_id, r.revision])
  return excluded.length ? [['excluded-titles', excluded]] : []
}

type TitlePlan =
  | { state: 'existing'; row: Row; knownSeasons: number[] }
  | { state: 'new'; provider: Row; fingerprint: string; age: number | null; knownSeasons: number[] }
  | { state: 'conflict' }
  | { state: 'identity-conflict'; detail: string }
  | { state: 'unavailable'; detail?: string }
  | { state: 'source-error' }

type Alternates = { held: Set<string>; staged: Map<string, number> }

const NO_NAME = 'Seerr gave this title no name.'

const providerName = (kind: Kind, provider: Row) =>
  text(kind === 'movie' ? provider.title : provider.name, 300).trim()

function repeatedSeason(kind: Kind, provider: Row) {
  if (kind !== 'series') return null
  const seen = new Set<number>()
  for (const season of providerSeasons(provider) as Row[]) {
    if (seen.has(season.season_number)) return season.season_number as number
    seen.add(season.season_number)
  }
  return null
}

export const validTvdbHint = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647

const describedImdb = (described: Row) =>
  (described.imdb_id as string | null) ??
  (text(JSON.parse(described.provider).external_ids?.imdb_id, 30).toLowerCase() || null)

function alternateKeys(described: Row) {
  const imdb = describedImdb(described)
  return [
    ...(imdb ? [{ key: `${described.kind}:imdb:${imdb}`, label: `IMDb id ${imdb}` }] : []),
    ...(described.kind === 'series' &&
    described.tvdb_state === 'validated' &&
    described.tvdb_id != null
      ? [{ key: `series:tvdb:${described.tvdb_id}`, label: `TVDB id ${described.tvdb_id}` }]
      : []),
  ]
}

function disputedTvdb(store: Store, migration: Row, described: Row) {
  const hints = store
    .all(
      'SELECT data FROM seerr_migration_requests WHERE migration_id=? AND data IS NOT NULL',
      migration.id,
    )
    .map((row) => (row.data === 'null' ? null : JSON.parse(row.data)))
    .filter(
      (request) =>
        request?.kind === 'series' &&
        request.tmdbId === described.tmdb_id &&
        validTvdbHint(request.tvdbId) &&
        request.tvdbId !== described.tvdb_id,
    )
    .map((request) => request.tvdbId as number)
    .sort((a, b) => a - b)
  return `Seerr’s request names TVDB id ${hints[0] ?? 'another'} for this series, but Seerr’s description of it names TVDB id ${described.tvdb_id}.`
}

export function alternateIndex(store: Store, migration: Row): Alternates {
  const held = new Set<string>()
  const add = (kind: unknown, provider: string, value: unknown) => {
    if (value !== null && value !== undefined && value !== '')
      held.add(`${kind}:${provider}:${String(value).toLowerCase()}`)
  }
  for (const row of store.all(
    `SELECT kind,CAST(json_extract(external_ids,'$.imdb') AS TEXT) imdb,CAST(json_extract(external_ids,'$.tvdb') AS TEXT) tvdb
     FROM titles WHERE json_valid(external_ids)`,
  )) {
    add(row.kind, 'imdb', row.imdb)
    add(row.kind, 'tvdb', row.tvdb)
  }
  if (
    store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='jellyfin_migration_provider_ids'",
    )
  )
    for (const row of store.all(
      `SELECT t.kind,p.provider,p.value FROM jellyfin_migration_provider_ids p JOIN titles t ON t.id=p.title_id
       WHERE p.provider IN ('imdb','tvdb')`,
    ))
      add(row.kind, row.provider, row.value)
  const staged = new Map<string, number>()
  for (const described of store.all(
    "SELECT * FROM seerr_migration_titles WHERE migration_id=? AND state='described'",
    migration.id,
  ))
    for (const { key } of alternateKeys(described)) staged.set(key, (staged.get(key) ?? 0) + 1)
  return { held, staged }
}

function alternateConflict(alternates: Alternates, described: Row) {
  for (const { key, label } of alternateKeys(described)) {
    if (alternates.held.has(key)) return `Another Lantern title already has ${label}.`
    if ((alternates.staged.get(key) ?? 0) > 1)
      return `Another title in this move from Seerr has ${label}.`
  }
  return null
}

function knownSeasonsOf(store: Store, titleId: string) {
  return store
    .all(
      'SELECT number season FROM title_seasons WHERE title_id=? UNION SELECT season FROM episodes WHERE title_id=? ORDER BY 1',
      titleId,
      titleId,
    )
    .map((r) => Number(r.season))
}

export function titlePlan(
  store: Store,
  migration: Row,
  kind: Kind,
  tmdbId: number,
  lookup = identityLookup(store),
  alternates: () => Alternates = () => alternateIndex(store, migration),
): TitlePlan {
  if (excludedTitle(store, migration, kind, tmdbId)) return { state: 'source-error' }
  const rows = new Map<string, Row>()
  const created = store.one(
    'SELECT t.* FROM seerr_imported_titles s JOIN titles t ON t.id=s.title_id WHERE s.instance_id=? AND s.kind=? AND s.tmdb_id=?',
    migration.instance_id,
    kind,
    tmdbId,
  )
  for (const match of [
    ...lookup(kind, tmdbId),
    ...(created && created.kind === kind ? [created] : []),
  ]) {
    const current = currentTitleId(store, String(match.id))
    const row = current === match.id ? match : store.one('SELECT * FROM titles WHERE id=?', current)
    if (row && row.kind === kind) rows.set(current, row)
  }
  if (rows.size > 1) return { state: 'conflict' }
  const [row] = rows.values()
  if (row) return { state: 'existing', row, knownSeasons: knownSeasonsOf(store, row.id) }
  const described = store.one(
    "SELECT * FROM seerr_migration_titles WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='described'",
    migration.id,
    kind,
    tmdbId,
  )
  if (!described) return { state: 'unavailable' }
  const provider = JSON.parse(described.provider)
  if (provider.adult === true) return { state: 'unavailable' }
  if (!providerName(kind, provider)) return { state: 'unavailable', detail: NO_NAME }
  const repeated = repeatedSeason(kind, provider)
  if (repeated !== null)
    return {
      state: 'unavailable',
      detail: `Seerr lists season ${repeated} more than once for this series.`,
    }
  if (described.tvdb_state === 'disputed')
    return { state: 'identity-conflict', detail: disputedTvdb(store, migration, described) }
  const conflict = alternateConflict(alternates(), described)
  if (conflict) return { state: 'identity-conflict', detail: conflict }
  const country = store.options.metadataCountry || 'PT'
  return {
    state: 'new',
    provider,
    fingerprint: described.fingerprint,
    age: certification(provider, kind, country).age,
    knownSeasons:
      kind === 'series' ? providerSeasons(provider).map((s: Row) => s.season_number) : [],
  }
}

export type ReviewedPlan = {
  titleKey: string
  profileId: string
  seasons: number[] | null
  reviewerProfileId: string | null
  access?: SeerrProfileAccess
  jellyfinBasis?: string
}

const titleKeyOf = (plan: PlannedRequest) =>
  plan.titleId ?? `new:${plan.newTitle!.kind}:${plan.newTitle!.tmdbId}`

export const reviewedPlanOf = (plan: PlannedRequest): ReviewedPlan => ({
  titleKey: titleKeyOf(plan),
  profileId: plan.targetKey!,
  seasons: plan.importedSeasons,
  reviewerProfileId: plan.reviewerProfileId,
  access: plan.access!,
  jellyfinBasis: plan.jellyfinBasis!,
})

function sameReviewedTitle(
  store: Store,
  migration: Row,
  reviewed: ReviewedPlan,
  plan: PlannedRequest,
  request: SourceRequest,
) {
  if (plan.targetKey !== reviewed.profileId) return false
  const key = plan.titleId ?? `new:${request.kind}:${request.tmdbId}`
  if (key === reviewed.titleKey) return true
  return (
    reviewed.titleKey === `new:${request.kind}:${request.tmdbId}` &&
    !!plan.titleId &&
    !!store.one(
      'SELECT 1 FROM seerr_imported_titles WHERE title_id=? AND migration_id=?',
      plan.titleId,
      migration.id,
    )
  )
}

const ACTIVE: SeerrRequestStatus[] = ['pending', 'approved', 'failed', 'completed']
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000

export function planRequests(
  store: Store,
  migration: Row,
  scope: SeerrIdentityScope,
  now: number,
  only?: string[],
): PlannedRequest[] {
  const users = new Map(
    store
      .all('SELECT * FROM seerr_migration_users WHERE migration_id=?', migration.id)
      .map((u) => [String(u.source_user_id), u]),
  )
  const titles = new Map<string, TitlePlan>()
  const lookup = identityLookup(store)
  const scoped = new Map<string, Profile>()
  const libraryProfile = (profile: Profile) => {
    if (!scoped.has(profile.id)) scoped.set(profile.id, withLibraryScope(store, profile))
    return scoped.get(profile.id)!
  }
  let alternates: Alternates | null = null
  const alternatesOnce = () => (alternates ??= alternateIndex(store, migration))
  const titleFor = (kind: Kind, tmdbId: number) => {
    const key = `${kind}:${tmdbId}`
    if (!titles.has(key))
      titles.set(key, titlePlan(store, migration, kind, tmdbId, lookup, alternatesOnce))
    return titles.get(key)!
  }
  const rows = only
    ? store.all(
        `SELECT * FROM seerr_migration_requests WHERE migration_id=? AND source_request_id IN (SELECT value FROM json_each(?))
         ORDER BY position,source_request_id`,
        migration.id,
        JSON.stringify(only),
      )
    : store.all(
        'SELECT * FROM seerr_migration_requests WHERE migration_id=? ORDER BY position,source_request_id',
        migration.id,
      )
  return rows.map((row) => {
    const request: SourceRequest | null = row.data === 'null' ? null : JSON.parse(row.data)
    const base: PlannedRequest = {
      sourceRequestId: String(row.source_request_id),
      position: row.position,
      request,
      outcome: 'import',
      detail: null,
      profileId: null,
      titleId: null,
      newTitle: null,
      titleName: request ? `TMDB ${request.tmdbId}` : '',
      titleYear: 0,
      importedSeasons: null,
      missingSeasons: [],
      groupKey: null,
      reviewerProfileId: null,
      access: null,
      jellyfinBasis: null,
      targetKey: null,
    }
    const refuse = (outcome: SeerrPlannedOutcome, detail: string | null = null) => ({
      ...base,
      outcome,
      detail,
    })
    if (!request) return refuse('source-unreadable')
    if (
      Date.parse(request.createdAt) > now + FUTURE_TOLERANCE_MS ||
      Date.parse(request.updatedAt) > now + FUTURE_TOLERANCE_MS
    )
      return refuse('source-unreadable', 'Seerr reports a request time in the future.')
    const title = titleFor(request.kind, request.tmdbId)
    if (title.state === 'existing') {
      base.titleId = title.row.id
      base.titleName = title.row.name
      base.titleYear = title.row.year
    } else if (title.state === 'new') {
      base.newTitle = { kind: request.kind, tmdbId: request.tmdbId, fingerprint: title.fingerprint }
      base.titleName = providerName(request.kind, title.provider)
      base.titleYear = year(title.provider.release_date || title.provider.first_air_date)
    }
    if (
      store.one(
        'SELECT 1 FROM seerr_request_imports WHERE instance_id=? AND source_request_id=?',
        migration.instance_id,
        request.id,
      )
    )
      return refuse('imported-earlier')
    if (title.state === 'source-error') return refuse('title-source-error')
    const user = users.get(request.requestedBy.id)
    const decision = user ? decisionOf(user) : ({ kind: 'skip' } as SeerrUserDecision)
    if (decision.kind === 'skip') return refuse('person-not-mapped')
    const reviewed: ReviewedPlan | null = row.reviewed_plan ? JSON.parse(row.reviewed_plan) : null
    const newTarget = isNewTarget(decision) ? decision : null
    const targetKey = newTarget
      ? `new:${user!.source_user_id}`
      : (decision as { profileId: string }).profileId
    const targetProfileId = newTarget
      ? createdProfile(store, migration.id, String(user!.source_user_id))
      : targetKey
    if (newTarget && !targetProfileId) {
      if (reviewed) return refuse('new-target-unavailable')
      const problem = newTargetProblem(
        store,
        migration.instance_id,
        [...users.values()],
        user!,
        newTarget,
      )
      if (problem) return refuse('new-target-unavailable', problem)
    }
    const live = targetProfileId ? liveProfile(store, targetProfileId) : null
    if (targetProfileId && !live) return refuse('profile-unavailable')
    const targetProfile = live ? live.profile : plannedProfile(store, newTarget!)
    const access = accessOf(targetProfile)
    const reviewedAccess = reviewed ? (reviewed.access ?? 'requests') : null
    if (reviewedAccess === 'requests' && access === 'history-only')
      return refuse('profile-unavailable')
    if (reviewedAccess && reviewedAccess !== access) return refuse('permission-changed')
    if (access === 'history-only' && decision.historyWithoutRequestPermission !== true)
      return refuse('profile-cannot-request')
    if (targetProfileId && identityProblem(store, scope, user!, targetProfileId))
      return refuse('identity-conflict')
    const identity = jellyfinBasis(store, scope, user!, targetProfileId)
    const applyingReviewedIdentity = reviewed?.jellyfinBasis !== undefined
    if (applyingReviewedIdentity && reviewed.jellyfinBasis !== identity)
      return refuse('identity-changed')
    if (applyingReviewedIdentity && earlierSeerrProfile(store, scope, user!) !== targetProfileId)
      return refuse('identity-changed')
    base.profileId = targetProfileId
    base.access = access
    base.jellyfinBasis = identity
    base.targetKey = targetKey
    if (title.state === 'conflict') return refuse('title-conflict')
    if (title.state === 'identity-conflict') return refuse('title-identity-conflict', title.detail)
    if (title.state === 'unavailable') return refuse('title-unavailable', title.detail ?? null)
    if (reviewed && !sameReviewedTitle(store, migration, reviewed, base, request))
      return refuse('changed-in-lantern')
    const age = title.state === 'existing' ? title.row.age_rating : title.age
    if (!visible(targetProfile, { age_rating: age })) return refuse('not-classified-for-profile')
    if (
      base.titleId &&
      (live
        ? titleLibraryHidden(store, libraryProfile(live.profile), base.titleId)
        : plannedTitleHidden(store, newTarget!, base.titleId))
    )
      return refuse('outside-profile-libraries')
    if (request.kind === 'series') {
      const wanted = request.seasons
        .map((s) => s.season)
        .filter((s) => !reviewed || (reviewed.seasons ?? []).includes(s))
      base.importedSeasons = wanted.filter((s) => title.knownSeasons.includes(s))
      base.missingSeasons = wanted.filter((s) => !title.knownSeasons.includes(s))
      if (!base.importedSeasons.length) return refuse('no-known-seasons')
    }
    const reviewer = request.modifiedBy ? users.get(request.modifiedBy.id) : undefined
    const reviewerDecision = reviewer ? decisionOf(reviewer) : null
    base.reviewerProfileId =
      reviewer &&
      reviewerDecision?.kind === 'profile' &&
      liveProfile(store, reviewerDecision.profileId) &&
      !identityProblem(store, scope, reviewer, reviewerDecision.profileId) &&
      (!applyingReviewedIdentity ||
        earlierSeerrProfile(store, scope, reviewer) === reviewerDecision.profileId)
        ? reviewerDecision.profileId
        : null
    if (reviewed && reviewed.reviewerProfileId !== base.reviewerProfileId)
      base.reviewerProfileId = null
    const titleKey = base.titleId ?? `new:${request.kind}:${request.tmdbId}`
    if (
      base.titleId &&
      targetProfileId &&
      store.one(
        'SELECT 1 FROM interests WHERE profile_id=? AND title_id=?',
        targetProfileId,
        base.titleId,
      )
    )
      return refuse('already-in-lantern')
    base.groupKey = `${targetKey}|${titleKey}`
    return base
  })
}

export function userFingerprintRows(store: Store, migration: Row) {
  return store
    .all(
      'SELECT source_user_id,fingerprint,decision FROM seerr_migration_users WHERE migration_id=? ORDER BY CAST(source_user_id AS INTEGER)',
      migration.id,
    )
    .map((u) => {
      const decision = decisionOf(u)
      const live = decision.kind === 'profile' ? liveProfile(store, decision.profileId) : null
      return [
        u.source_user_id,
        u.fingerprint,
        decision,
        live
          ? [live.row.account_id, live.profile.ageLimit, live.profile.canRequest, live.row.name]
          : null,
      ]
    })
}

function identityRows(store: Store, migration: Row, scope: SeerrIdentityScope) {
  return store
    .all(
      'SELECT * FROM seerr_migration_users WHERE migration_id=? ORDER BY CAST(source_user_id AS INTEGER)',
      migration.id,
    )
    .map((u) => {
      const decision = decisionOf(u)
      if (isNewTarget(decision))
        return [
          u.source_user_id,
          earlierSeerrProfile(store, scope, u),
          jellyfinBasis(store, scope, u, null),
          targetBasis(store, decision),
        ]
      return [
        u.source_user_id,
        earlierSeerrProfile(store, scope, u),
        decision.kind === 'profile' ? jellyfinBasis(store, scope, u, decision.profileId) : null,
      ]
    })
}

export function reviewDigest(
  store: Store,
  migration: Row,
  config: SeerrConfig,
  plan: PlannedRequest[],
) {
  return digest(
    JSON.stringify([
      'seerr-review-1',
      config.revision,
      migration.instance_id,
      migration.id,
      userFingerprintRows(store, migration),
      ['identity', identityRows(store, migration, identityScopeOf(config))],
      plan.map((p) => [
        p.sourceRequestId,
        p.request ? digest(JSON.stringify(p.request)) : null,
        p.outcome,
        p.profileId,
        p.titleId,
        p.newTitle,
        p.importedSeasons,
        p.groupKey,
        p.reviewerProfileId,
        p.access,
        p.jellyfinBasis,
      ]),
      ...excludedTitleDigest(store, migration),
      ...titleIdentityDigest(store, migration),
      ...requestRouteDigest(store, migration),
    ]),
  )
}

function requestRouteDigest(store: Store, migration: Row) {
  const rows = store
    .all(
      `SELECT source_request_id,route_digest FROM seerr_migration_requests
       WHERE migration_id=? AND route_digest IS NOT NULL
       ORDER BY CAST(source_request_id AS INTEGER)`,
      migration.id,
    )
    .map((r) => [String(r.source_request_id), r.route_digest])
  return rows.length ? [['request-routes', rows]] : []
}

function reviewedRoute(store: Store, migration: Row, sourceRequestId: string) {
  const row = store.one(
    'SELECT route,route_digest FROM seerr_migration_requests WHERE migration_id=? AND source_request_id=?',
    migration.id,
    sourceRequestId,
  )
  if (!row?.route) return { route: null, state: null, version: null, digest: null }
  const stored = JSON.parse(row.route) as { v: number; fields: Record<string, StoredRouteFact> }
  return {
    route: row.route as string,
    state: routeStateOf(Object.values(stored.fields).filter((fact) => fact.f !== 'not-applicable')),
    version: stored.v,
    digest: row.route_digest as string,
  }
}

function titleIdentityDigest(store: Store, migration: Row) {
  const rows = store
    .all(
      `SELECT kind,tmdb_id,tvdb_id,tvdb_state,imdb_id FROM seerr_migration_titles
       WHERE migration_id=? AND state='described'
         AND (tvdb_id IS NOT NULL OR tvdb_state IS NOT NULL OR imdb_id IS NOT NULL)
       ORDER BY kind,tmdb_id`,
      migration.id,
    )
    .map((r) => [r.kind, r.tmdb_id, r.tvdb_id, r.tvdb_state, r.imdb_id])
  return rows.length ? [['title-identities', rows]] : []
}

export type GroupDecision = {
  state: 'pending' | 'approved' | 'declined'
  seasons: number[] | null
  requestedAt: string
  updatedAt: string
  reviewedBy: string | null
  quality: ImportQuality
  statuses: SeerrRequestStatus[]
}

export function groupDecision(members: PlannedRequest[]): GroupDecision {
  const requests = members.map((m) => m.request!)
  const active = members.filter((m) => ACTIVE.includes(m.request!.status))
  const deciding = active.length ? active : members
  const state = !active.length
    ? 'declined'
    : active.some((m) => m.request!.status === 'pending')
      ? 'pending'
      : 'approved'
  const seasons =
    requests[0].kind === 'movie'
      ? null
      : [...new Set(deciding.flatMap((m) => m.importedSeasons ?? []))].sort((a, b) => a - b)
  const reviewers = new Set(
    deciding.filter((m) => m.request!.status !== 'pending').map((m) => m.reviewerProfileId),
  )
  const qualities = new Set(deciding.map((m) => m.request!.quality))
  return {
    state,
    seasons,
    requestedAt: requests.map((r) => r.createdAt).sort()[0],
    updatedAt: requests
      .map((r) => r.updatedAt)
      .sort()
      .at(-1)!,
    reviewedBy: state !== 'pending' && reviewers.size === 1 ? [...reviewers][0] : null,
    quality: qualities.size === 2 ? 'both' : qualities.has('4k') ? '4k' : 'standard',
    statuses: [...new Set(requests.map((r) => r.status))].sort() as SeerrRequestStatus[],
  }
}

function createTitle(
  store: Store,
  migration: Row,
  kind: Kind,
  described: Row,
  now: number,
): string | null {
  const provider = JSON.parse(described.provider)
  const name = providerName(kind, provider)
  if (
    !name ||
    provider.adult === true ||
    provider.id !== described.tmdb_id ||
    repeatedSeason(kind, provider) !== null ||
    titlePlan(store, migration, kind, described.tmdb_id).state !== 'new'
  )
    return null
  const country = store.options.metadataCountry || 'PT'
  const { rating, details, genres } = providerDetails(provider, kind, country)
  const imdb = describedImdb(described)
  const tvdb =
    kind === 'series' && described.tvdb_state === 'validated' && described.tvdb_id != null
      ? { tvdb: described.tvdb_id }
      : {}
  const titleId = id()
  store.run(
    `INSERT INTO titles (id,name,kind,year,overview,genres,age_rating,duration,poster,backdrop,external_ids) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    titleId,
    name,
    kind,
    year(provider.release_date || provider.first_air_date),
    text(provider.overview),
    JSON.stringify(genres),
    rating.age,
    kind === 'movie' ? Math.max(0, Math.min(1440, Number(provider.runtime) || 0)) * 60 : 0,
    image(provider.poster_path),
    image(provider.backdrop_path, 'w1280'),
    JSON.stringify({ tmdb: provider.id, ...(imdb ? { imdb } : {}), ...tvdb }),
  )
  store.run(
    'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
    titleId,
    provider.id,
    kind,
    JSON.stringify(details),
  )
  if (kind === 'series')
    for (const s of providerSeasons(provider))
      store.run(
        'INSERT INTO title_seasons (title_id,number,name,episode_count) VALUES (?,?,?,?)',
        titleId,
        s.season_number,
        text(s.name, 200) || `Season ${s.season_number}`,
        s.episode_count,
      )
  store.run(
    'INSERT INTO seerr_imported_titles (instance_id,kind,tmdb_id,title_id,migration_id,created_at) VALUES (?,?,?,?,?,?)',
    migration.instance_id,
    kind,
    provider.id,
    titleId,
    migration.id,
    now,
  )
  return titleId
}

export type GroupResult = {
  sourceRequestId: string
  outcome: string
  detail: string | null
  interestId: string | null
}

function provenance(
  store: Store,
  migration: Row,
  member: PlannedRequest,
  titleId: string,
  interestId: string | null,
  outcome: 'imported' | 'already-in-lantern',
  now: number,
) {
  const r = member.request!
  const route = reviewedRoute(store, migration, r.id)
  store.run(
    `INSERT INTO seerr_request_imports (instance_id,source_request_id,migration_id,interest_id,title_id,profile_id,outcome,kind,tmdb_id,
      quality,source_status,source_availability,seasons,requested_at,source_updated_at,requested_by,modified_by,modified_by_profile,fingerprint,imported_at,
      route,route_state,route_version,route_digest)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    migration.instance_id,
    r.id,
    migration.id,
    interestId,
    titleId,
    member.profileId,
    outcome,
    r.kind,
    r.tmdbId,
    r.quality,
    r.status,
    r.availability,
    JSON.stringify(r.seasons),
    r.createdAt,
    r.updatedAt,
    r.requestedBy.id,
    r.modifiedBy?.id ?? null,
    member.reviewerProfileId,
    digest(JSON.stringify(r)),
    now,
    route.route,
    route.state,
    route.version,
    route.digest,
  )
}

export function applyGroup(
  store: Store,
  migration: Row,
  members: PlannedRequest[],
  now: number,
): GroupResult[] {
  const results: GroupResult[] = []
  const importable = members.filter((m) => m.outcome === 'import')
  for (const m of members)
    if (m.outcome !== 'import')
      results.push({
        sourceRequestId: m.sourceRequestId,
        outcome: m.outcome,
        detail: m.detail,
        interestId: null,
      })
  if (!importable.length) return results
  const first = importable[0]
  const profileId = first.profileId!
  let titleId = first.titleId
  if (!titleId) {
    const described = store.one(
      "SELECT * FROM seerr_migration_titles WHERE migration_id=? AND kind=? AND tmdb_id=? AND state='described'",
      migration.id,
      first.newTitle!.kind,
      first.newTitle!.tmdbId,
    )
    const created =
      described && described.fingerprint === first.newTitle!.fingerprint
        ? createTitle(store, migration, first.newTitle!.kind, described, now)
        : null
    if (!created) {
      for (const m of importable)
        results.push({
          sourceRequestId: m.sourceRequestId,
          outcome: 'changed-in-lantern',
          detail: null,
          interestId: null,
        })
      return results
    }
    titleId = created
  }
  const existing = store.one(
    'SELECT id FROM interests WHERE profile_id=? AND title_id=?',
    profileId,
    titleId,
  )
  if (existing) {
    for (const m of importable) {
      provenance(store, migration, m, titleId, null, 'already-in-lantern', now)
      results.push({
        sourceRequestId: m.sourceRequestId,
        outcome: 'already-in-lantern',
        detail: null,
        interestId: null,
      })
    }
    return results
  }
  const decision = groupDecision(importable)
  const interestId = id()
  const requestedAt = sqliteTime(decision.requestedAt)
  store.run(
    'INSERT INTO interests (id,profile_id,title_id,requested_at) VALUES (?,?,?,?)',
    interestId,
    profileId,
    titleId,
    requestedAt,
  )
  store.run(
    'INSERT INTO request_decisions (interest_id,state,seasons,note,reviewed_by,updated_at) VALUES (?,?,?,?,?,?)',
    interestId,
    decision.state,
    JSON.stringify(decision.seasons),
    '',
    decision.reviewedBy,
    sqliteTime(decision.updatedAt),
  )
  store.run(
    "INSERT INTO request_events (id,title_id,profile_id,kind,occurred_at) VALUES (?,?,?,'requested',?)",
    id(),
    titleId,
    profileId,
    requestedAt,
  )
  recordImportHold(store, {
    interestId,
    instanceId: migration.instance_id,
    migrationId: migration.id,
    quality: decision.quality,
    sourceStatuses: decision.statuses,
    now,
  })
  for (const m of importable) {
    provenance(store, migration, m, titleId, interestId, 'imported', now)
    results.push({
      sourceRequestId: m.sourceRequestId,
      outcome: 'imported',
      detail: null,
      interestId,
    })
  }
  return results
}
