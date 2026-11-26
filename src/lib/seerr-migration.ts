export const SEERR_MIGRATION_PATH = 'manage/seerr-migration'

export const SEERR_MIGRATION_LIMITS = {
  pageSize: 50,
  maxUsers: 2000,
  maxRequests: 10000,
  maxTitles: 1000,
  titlesPerStep: 10,
  requestsPerApplyStep: 25,
  itemsPerPage: 100,
  pageRestarts: 3,
  timeoutMs: 15000,
  pageBytes: 4 * 1024 * 1024,
  detailBytes: 4 * 1024 * 1024,
} as const

export type SeerrRequestStatus = 'pending' | 'approved' | 'declined' | 'failed' | 'completed'
export type SeerrMediaStatus =
  | 'unknown'
  | 'pending'
  | 'processing'
  | 'partially-available'
  | 'available'
  | 'blocklisted'
  | 'deleted'
export type SeerrQuality = 'standard' | '4k'
export type ImportQuality = 'standard' | '4k' | 'both'

export type SeerrMigrationConfiguration =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | { state: 'ready'; jellyfinLinks: boolean }

export type SeerrMigrationState =
  'reading' | 'review' | 'applying' | 'completed' | 'cancelled' | 'stale'

export type SeerrNewHousehold = {
  kind: 'new-household'
  username: string
  name: string
  ageLimit: number | null
  historyWithoutRequestPermission?: true
}

export type SeerrNewProfile = {
  kind: 'new-profile'
  accountId: string
  name: string
  ageLimit: number | null
  historyWithoutRequestPermission?: true
}

export type SeerrNewTarget = SeerrNewHousehold | SeerrNewProfile

export type SeerrUserDecision =
  | { kind: 'skip' }
  | { kind: 'profile'; profileId: string; historyWithoutRequestPermission?: true }
  | SeerrNewTarget

export type SeerrTargetPreview = {
  kind: 'profile' | 'new-household' | 'new-profile'
  householdName: string
  profileName: string
  username: string | null
  ageLimit: number | null
  access: SeerrProfileAccess
}

export type SeerrHouseholdChoice = {
  accountId: string
  name: string
  ageLimit: number | null
  canRequest: boolean
  enabledProfiles: number
  librariesLimited: boolean
}

export type SeerrWaitingHousehold = {
  accountId: string
  accountName: string
  username: string
  sourceName: string
  createdAt: number
  waiting: boolean
  setupInvitationExpiresAt: number | null
}

export type SeerrUserProof = 'earlier-migration' | 'jellyfin-link' | null

export type SeerrProfileAccess = 'requests' | 'history-only'

export type SeerrIdentityNotice = 'jellyfin-proof-unavailable' | 'jellyfin-not-linked'

export type SeerrMigrationUser = {
  sourceUserId: string
  name: string
  username: string | null
  kind: 'jellyfin' | 'local' | 'plex' | 'emby' | 'other'
  requests: number
  decision: SeerrUserDecision
  proof: SeerrUserProof
  proposedProfileId: string | null
  problem: string | null
  access?: SeerrProfileAccess | null
  notice?: SeerrIdentityNotice | null
  canCreate?: boolean
  createBlocked?: string | null
  target?: SeerrTargetPreview | null
}

export type SeerrProfileChoice = {
  id: string
  name: string
  householdName: string
  ageLimit: number | null
  canRequest: boolean
  linkedSourceUserId: string | null
}

export type SeerrPlannedOutcome =
  | 'import'
  | 'already-in-lantern'
  | 'imported-earlier'
  | 'person-not-mapped'
  | 'profile-unavailable'
  | 'not-classified-for-profile'
  | 'title-conflict'
  | 'title-identity-conflict'
  | 'title-unavailable'
  | 'no-known-seasons'
  | 'source-unreadable'
  | 'changed-in-lantern'
  | 'title-source-error'
  | 'profile-cannot-request'
  | 'permission-changed'
  | 'identity-conflict'
  | 'identity-changed'
  | 'outside-profile-libraries'
  | 'new-target-unavailable'

export type SeerrFinalOutcome =
  SeerrPlannedOutcome | 'imported' | 'changed-in-seerr' | 'removed-from-seerr' | 'not-applied'

export type SeerrSeasonIntent = { season: number; status: SeerrRequestStatus }

export type SeerrMigrationRequest = {
  sourceRequestId: string
  kind: 'movie' | 'series'
  tmdbId: number
  titleName: string
  year: number
  titleId: string | null
  newTitle: boolean
  requester: { sourceUserId: string; name: string }
  reviewer: { sourceUserId: string; name: string } | null
  status: SeerrRequestStatus
  quality: SeerrQuality
  seasons: SeerrSeasonIntent[]
  missingSeasons: number[]
  requestedAt: string
  updatedAt: string
  sourceAvailability: SeerrMediaStatus
  outcome: SeerrFinalOutcome
  detail: string | null
  historyOnly?: boolean
}

export type SeerrMigrationCounts = {
  users: number
  mappedUsers: number
  requests: number
  toImport: number
  newTitles: number
  alreadyInLantern: number
  importedEarlier: number
  refused: number
  historyOnly?: number
}

export type SeerrTitleRef = { kind: 'movie' | 'series'; tmdbId: number }

export type SeerrReadFailure = {
  title: SeerrTitleRef
  kind: string
  status: number | null
  serverErrors: number
  attempts: number
  firstAt: number
  lastAt: number
  requests: number
  revision: string
  canContinueWithout: boolean
}

export type SeerrExcludedTitle = {
  title: SeerrTitleRef
  requests: number
  serverErrors: number
  decidedAt: number
}

export type SeerrMigrationView = {
  id: string
  state: SeerrMigrationState
  step: number
  phase: 'users' | 'requests' | 'titles' | 'review' | 'people' | 'requests-apply' | 'done'
  serverName: string
  problem: string | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
  digest: string | null
  confirmed: boolean
  counts: SeerrMigrationCounts
  progress: { done: number; total: number | null }
  users: SeerrMigrationUser[]
  profiles: SeerrProfileChoice[]
  households?: SeerrHouseholdChoice[]
  readLimits: string[]
  readFailure?: SeerrReadFailure
  excludedTitles?: SeerrExcludedTitle[]
  routeSummary?: SeerrRouteSummary
}

export type SeerrMigrationStatus = {
  configuration: SeerrMigrationConfiguration
  active: SeerrMigrationView | null
  recent: {
    id: string
    state: SeerrMigrationState
    serverName: string
    createdAt: number
    completedAt: number | null
  }[]
  holds: ImportHoldSummary
  waitingHouseholds?: SeerrWaitingHousehold[]
}

export type SeerrMigrationStepResult = {
  step: number
  duplicate: boolean
  message: string
  migration: SeerrMigrationView
}

export type SeerrRequestPage = {
  items: SeerrMigrationRequest[]
  total: number
  offset: number
}

export type SeerrRouteFact<T> =
  { fact: 'value'; value: T } | { fact: 'unset' | 'absent' | 'unreadable' | 'not-applicable' }

export type SeerrRouteFields = {
  serverId: SeerrRouteFact<number>
  profileId: SeerrRouteFact<number>
  rootFolder: SeerrRouteFact<string>
  languageProfileId: SeerrRouteFact<number>
  tags: SeerrRouteFact<number[]>
}

export type SeerrRouteState = 'recorded' | 'malformed' | 'incomplete' | 'no-choice'

export type SeerrRouteOrigin = {
  instanceId: string
  sourceRequestId: string
  asOf: string
  state: SeerrRouteState | 'not-recorded'
  version: 1 | null
  fields: SeerrRouteFields | null
}

export type SeerrRouteDisclosure = {
  origins: SeerrRouteOrigin[]
  acknowledgement: { required: boolean; digest: string | null }
}

export type SeerrRouteSummary = {
  recorded: number
  malformed: number
  incomplete: number
  noChoice: number
  notRecorded: number
}

export type HeldRequest = {
  interestId: string
  titleId: string
  titleName: string
  profileName: string
  householdName: string
  decision: 'pending' | 'approved' | 'declined'
  quality: ImportQuality
  seasons: number[] | null
  sourceStatuses: SeerrRequestStatus[]
  sourceRequestIds: string[]
  requestedAt: string
  availability: 'unavailable' | 'partial' | 'ready'
  fourKAvailable: boolean
  canAllow: boolean
  allowBlocked: string | null
  seerrRoutes: SeerrRouteDisclosure
}

export type ImportHoldSummary = { held: number; allowed: number; superseded: number }

export type HeldRequestPage = { items: HeldRequest[]; total: number; offset: number }

export type SeerrMigrationReport = {
  id: string
  state: SeerrMigrationState
  serverName: string
  completedAt: number | null
  imported: { requests: number; titles: number; people: number; newTitles: number }
  onHold: number
  historyOnly?: number
  availability: {
    ready: number
    partial: number
    unavailable: number
    fourKRequested: number
    fourKAvailable: number
    seerrSaidAvailableButNotInLantern: number
  }
  notImported: { outcome: SeerrFinalOutcome; count: number }[]
  limits: string[]
  excludedTitles?: SeerrExcludedTitle[]
  routeSummary?: SeerrRouteSummary
}

export type RequestImportHold = {
  source: 'seerr'
  state: 'held' | 'allowed'
  quality: ImportQuality
  sourceStatuses: SeerrRequestStatus[]
  allowedAt: number | null
}

export const OUTCOME_TEXT: Record<SeerrFinalOutcome, string> = {
  import: 'Will be added on hold',
  imported: 'Added on hold',
  'already-in-lantern': 'Lantern already has this person’s request; it is kept as it is',
  'imported-earlier': 'Brought across by an earlier move',
  'person-not-mapped': 'The person is not brought across',
  'profile-unavailable': 'The chosen profile can’t make requests',
  'not-classified-for-profile': 'Not classified for the chosen profile’s age limit',
  'title-conflict': 'Several Lantern titles claim this title; review them first',
  'title-identity-conflict':
    'This title’s IMDb or TVDB id clashes with another title or with Seerr’s own request; review them first',
  'title-unavailable': 'Seerr could not describe this title',
  'no-known-seasons': 'None of the requested seasons are known for this series',
  'source-unreadable': 'Seerr returned a request Lantern could not read',
  'changed-in-seerr': 'Changed in Seerr after the review; not added',
  'changed-in-lantern': 'Lantern’s titles changed after the review; review it again in a new move',
  'title-source-error':
    'Seerr kept failing to describe this title; left out by an administrator and not added',
  'removed-from-seerr': 'Removed from Seerr after the review; not added',
  'profile-cannot-request':
    'The chosen profile can’t make requests, and keeping this person’s Seerr history on hold was not chosen',
  'permission-changed':
    'The chosen profile’s request permission changed after the review; review it again in a new move',
  'identity-conflict':
    'This Seerr person’s Jellyfin or earlier Seerr link proves a different Lantern profile',
  'identity-changed':
    'This Seerr person’s Jellyfin link changed after the review; review it again in a new move',
  'outside-profile-libraries': 'This title is outside the libraries the chosen profile can see',
  'new-target-unavailable':
    'The new Lantern household or profile for this person can’t be created as chosen; review it again',
  'not-applied': 'Not added because the move stopped',
}

export const HISTORY_ONLY_TEXT =
  'This profile can’t make requests in Lantern. Their Seerr requests can be kept as history, on hold: they still can’t ask for anything new, and Lantern won’t look for these until their household is allowed to request and someone approves or allows each one.'

export const NOTICE_TEXT: Record<SeerrIdentityNotice, string> = {
  'jellyfin-proof-unavailable':
    'This is a Jellyfin person in Seerr, but Lantern is not set up to check Jellyfin links, so nothing proves which profile is theirs. Choose only if you are sure.',
  'jellyfin-not-linked':
    'This is a Jellyfin person in Seerr, but your Jellyfin move linked no Lantern profile to them, so nothing proves which profile is theirs. Choose only if you are sure.',
}

export const CREATE_BLOCKED_TEXT = {
  jellyfin:
    'This is a Jellyfin person in Seerr. Bring them across with Move from Jellyfin first, so their Jellyfin limits come with them, then link that profile here.',
  other:
    'Only people with a local Seerr account can get a new Lantern household or profile here. Link this person to an existing profile, or leave them out.',
  linked: 'An earlier move linked this Seerr person to a Lantern profile. Choose that profile.',
} as const

export const NEW_TARGET_TEXT =
  'Lantern creates this household or profile when you confirm. It starts without request or recording permission and is never an administrator. A new household signs in only after you give them a one-time setup link to choose their own password.'

export const STATUS_TEXT: Record<SeerrRequestStatus, string> = {
  pending: 'Waiting for approval in Seerr',
  approved: 'Approved in Seerr',
  declined: 'Declined in Seerr',
  failed: 'Approved in Seerr; sending it to a downloader failed',
  completed: 'Marked done in Seerr',
}

export const QUALITY_TEXT: Record<ImportQuality, string> = {
  standard: 'Standard quality',
  '4k': '4K',
  both: 'Standard quality and 4K',
}

export const ROUTE_NOTE_TEXT =
  'Seerr’s server, quality profile, folder and tags are shown as Seerr’s request record stood when Lantern read it. A request that was still pending may never have been sent. Lantern does not use them to choose where or how to look for anything, and shows ids rather than names because Seerr only knows its current names.'

const ROUTE_FIELD_NAMES: Record<keyof SeerrRouteFields, string> = {
  serverId: 'server',
  profileId: 'quality profile',
  rootFolder: 'folder',
  languageProfileId: 'language profile',
  tags: 'tags',
}

const ROUTE_FACT_TEXT = {
  unset: 'no choice',
  absent: 'not in Seerr’s answer',
  unreadable: 'could not be read',
} as const

function routeFieldText(name: keyof SeerrRouteFields, fact: SeerrRouteFact<unknown>) {
  if (fact.fact === 'not-applicable') return null
  if (fact.fact !== 'value') return `${ROUTE_FIELD_NAMES[name]} ${ROUTE_FACT_TEXT[fact.fact]}`
  if (name === 'rootFolder') return `folder ${fact.value as string}`
  if (name === 'tags') {
    const tags = fact.value as number[]
    return tags.length ? `tags ${tags.map((t) => `#${t}`).join(', ')}` : 'no tags in the record'
  }
  return `${ROUTE_FIELD_NAMES[name]} #${fact.value as number}`
}

export function routeOriginText(origin: SeerrRouteOrigin) {
  const fields = origin.fields
  if (origin.state === 'not-recorded' || !fields)
    return 'Seerr’s server, profile and folder for this request were not recorded when it was brought across.'
  if (origin.state === 'no-choice')
    return 'Seerr’s request record has no server, profile, folder or tag choice.'
  const entries = Object.entries(fields) as [keyof SeerrRouteFields, SeerrRouteFact<unknown>][]
  if (origin.state === 'incomplete')
    return `Seerr’s answer did not include: ${entries
      .filter(([, fact]) => fact.fact === 'absent')
      .map(([name]) => ROUTE_FIELD_NAMES[name])
      .join(', ')}.`
  if (origin.state === 'malformed' && !entries.some(([, fact]) => fact.fact === 'value'))
    return 'Seerr’s route details for this request could not be read.'
  return `${entries
    .map(([name, fact]) => routeFieldText(name, fact))
    .filter((text): text is string => text !== null)
    .join(' · ')}.`
}

export function routeAcknowledgementLabel(disclosure: SeerrRouteDisclosure) {
  const readable = disclosure.origins.some(
    (origin) =>
      (origin.state === 'recorded' || origin.state === 'malformed') &&
      Object.values(origin.fields ?? {}).some((fact) => fact.fact === 'value'),
  )
  return readable
    ? 'Look for it with Lantern’s own settings, not the Seerr details above'
    : 'Look for it with Lantern’s own settings; the unreadable Seerr details are not used'
}

export function routeSummaryText(summary: SeerrRouteSummary) {
  return `Seerr route details: ${summary.recorded} recorded · ${summary.malformed} unreadable · ${summary.incomplete} incomplete · ${summary.noChoice} with no choice · ${summary.notRecorded} not recorded`
}

export function importHoldText(hold: RequestImportHold) {
  const quality =
    hold.quality === 'standard' ? '' : ` It was asked for in ${QUALITY_TEXT[hold.quality]}.`
  return hold.state === 'held'
    ? `Brought across from Seerr. Lantern won’t look for it until the household approves it in Requests or allows it in Settings → Move from Seerr; either counts toward today’s request allowance.${quality}`
    : `Brought across from Seerr and allowed, so Lantern can look for it.${quality}`
}
