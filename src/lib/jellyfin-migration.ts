export const JELLYFIN_MIGRATION_PATH = 'manage/jellyfin-migration'

export const JELLYFIN_MIGRATION_LIMITS = {
  itemPage: 50,
  userStatePage: 200,
  applyTitles: 25,
  applyEpisodes: 25,
  applyState: 200,
  sourceUsers: 100,
  sourceLibraries: 100,
  listPage: 50,
  subtitleBytes: 2 * 1048576,
  segmentRestarts: 3,
  stillsBytes: 512 * 1048576,
  castPhotos: 40,
  castPhotoBytes: 256 * 1048576,
} as const

export const MIGRATION_STATES = [
  'inventory',
  'review',
  'applying',
  'completed',
  'cancelled',
  'stale',
] as const
export type MigrationState = (typeof MIGRATION_STATES)[number]

export const MIGRATION_PHASES = [
  'items',
  'state',
  'finalize',
  'review',
  'accounts',
  'titles',
  'faces',
  'episodes',
  'viewing',
  'taste',
  'done',
] as const
export type MigrationPhase = (typeof MIGRATION_PHASES)[number]

export const ITEM_MATCHES = [
  'exact',
  'grouped',
  'review',
  'conflict',
  'unmatched',
  'changed',
  'unavailable',
  'outside',
] as const
export type ItemMatch = (typeof ITEM_MATCHES)[number]

export const ITEM_OUTCOMES = ['pending', 'applied', 'source-changed', 'skipped', 'failed'] as const
export type ItemOutcome = (typeof ITEM_OUTCOMES)[number]

export const itemMatchText: Record<ItemMatch, string> = {
  exact: 'Matched to the same Lantern file',
  grouped: 'Several Jellyfin items share one Lantern title',
  review: 'Needs a decision Lantern will not guess',
  conflict: 'Conflicts that need your review',
  unmatched: 'No matching Lantern file',
  changed: 'Lantern file changed since the last scan',
  unavailable: 'Lantern file is not readable now',
  outside: 'Outside the chosen Lantern libraries',
}

export type MigrationOptions = {
  details: boolean
  artwork: boolean
  people: boolean
  providerIds: boolean
  subtitles: boolean
  viewing: boolean
  favourites: boolean
  replaceOlderNative: boolean
  classification: boolean
  likes?: boolean
}
export const DEFAULT_MIGRATION_OPTIONS: MigrationOptions = {
  details: true,
  artwork: true,
  people: true,
  providerIds: true,
  subtitles: true,
  viewing: true,
  favourites: true,
  replaceOlderNative: false,
  classification: false,
}

export type UnclassifiedReason = 'other-country' | 'not-an-age' | 'missing'
export type UnclassifiedRating = { label: string; reason: UnclassifiedReason; titles: number }

export type LibraryChoice = 'preserve' | 'broaden'
export type UserDecision =
  | { kind: 'skip' }
  | { kind: 'profile'; profileId: string; acknowledge?: boolean; libraries?: LibraryChoice }
  | {
      kind: 'new-profile'
      accountId: string
      name: string
      acknowledge?: boolean
      libraries?: LibraryChoice
    }
  | {
      kind: 'new-household'
      username: string
      name: string
      acknowledge?: boolean
      libraries?: LibraryChoice
    }

export type RatingTranslation = {
  kind: 'none' | 'age' | 'stricter' | 'untranslatable'
  age: number | null
  reason: string | null
}

export const LIBRARY_SCOPE_OUTCOMES = [
  'unrestricted',
  'preserved',
  'narrowed',
  'deny-all',
  'unknown-policy',
  'broadened',
  'kept-native',
] as const
export type LibraryScopeOutcome = (typeof LIBRARY_SCOPE_OUTCOMES)[number]

export type LibraryScopePlan = {
  mode: 'unrestricted' | 'scoped'
  outcome: LibraryScopeOutcome
  libraries: string[]
  narrowed: { id: string; name: string; sharedWith: string[] }[]
  unknownSources: number
}

export type LibraryAssociation = {
  sourceRef: string
  sourceName: string
  nativeLibraries: { id: string; name: string }[]
}

export const USER_WARNINGS = [
  'source-admin',
  'source-disabled',
  'broader-libraries',
  'less-restrictive-age',
  'no-source-password',
  'narrowed-libraries',
  'stricter-age',
  'unsupported-policy',
  'created-off-playback',
  'created-off-playback-unread',
  'playback-not-kept',
  'playback-unread',
  'live-tv-not-kept',
  'live-tv-unread',
  'remote-not-kept',
  'remote-unread',
  'recording-not-kept',
  'recording-unread',
  'source-disabled-kept-on',
  'tags-schedule-not-kept',
] as const
export type UserWarning = (typeof USER_WARNINGS)[number]
export const userWarningText: Record<UserWarning, string> = {
  'source-admin':
    'Administrator in Jellyfin. Lantern does not copy administrator rights; grant them yourself if needed.',
  'source-disabled': 'Disabled in Jellyfin. A new Lantern account for this person stays disabled.',
  'broader-libraries':
    'Jellyfin limited this person to some libraries. You chose to let them see every library their age limit allows.',
  'less-restrictive-age':
    'The chosen Lantern profile allows older ratings than this person had in Jellyfin.',
  'no-source-password':
    'This Jellyfin user has no password, so Jellyfin cannot prove who claims the account. Set a Lantern password for them in Access.',
  'narrowed-libraries':
    'Some of this person’s Jellyfin libraries share a Lantern library with libraries they could not see, so that Lantern library stays hidden from them.',
  'stricter-age':
    'Lantern cannot represent this person’s Jellyfin rating limit exactly and uses a stricter age limit.',
  'unsupported-policy':
    'Jellyfin also limited this person by tags, viewing hours or playback rights. Lantern has no such limits, so they are not kept.',
  'created-off-playback':
    'Jellyfin did not let this person play media. Lantern cannot allow browsing without playing, so this new profile starts turned off. Turn it on in Access only if they may play.',
  'created-off-playback-unread':
    'Lantern could not read whether Jellyfin let this person play media, so this new profile starts turned off. Turn it on in Access only if they may play.',
  'playback-not-kept':
    'Jellyfin did not let this person play media. Lantern cannot keep that limit on an existing profile: it will still be able to play.',
  'playback-unread':
    'Lantern could not read whether Jellyfin let this person play media. This existing profile will still be able to play.',
  'live-tv-not-kept':
    'Jellyfin did not let this person watch live TV. Lantern has no live TV permission, so this limit is not kept: they will be able to watch live TV and recordings their age limit allows.',
  'live-tv-unread':
    'Lantern could not read whether Jellyfin let this person watch live TV. They will be able to watch live TV and recordings their age limit allows.',
  'remote-not-kept':
    'Jellyfin only let this person in from the home network. Lantern does not limit where people sign in from, so this limit is not kept.',
  'remote-unread':
    'Lantern could not read whether Jellyfin let this person in from outside the home network. Lantern does not limit where people sign in from.',
  'recording-not-kept':
    'Jellyfin did not let this person manage recordings. The chosen Lantern profile can record, so this limit is not kept; change recording in Access if needed.',
  'recording-unread':
    'Lantern could not read whether Jellyfin let this person manage recordings. The chosen Lantern profile can record; change recording in Access if needed.',
  'source-disabled-kept-on':
    'Disabled in Jellyfin. Lantern keeps this existing profile turned on; turn it off in Access if needed.',
  'tags-schedule-not-kept':
    'Jellyfin also limited this person by tags or viewing hours. Lantern has no such limits, so they are not kept.',
}
export const ACKNOWLEDGED_WARNINGS: readonly UserWarning[] = [
  'broader-libraries',
  'less-restrictive-age',
  'unsupported-policy',
  'playback-not-kept',
  'playback-unread',
  'live-tv-not-kept',
  'live-tv-unread',
  'remote-not-kept',
  'remote-unread',
  'recording-not-kept',
  'recording-unread',
  'source-disabled-kept-on',
  'tags-schedule-not-kept',
]

export const JELLYFIN_LIMITS = [
  'disabled',
  'playback',
  'live-tv',
  'recording',
  'remote',
  'downloads',
  'listing',
  'tags-schedule',
] as const
export type JellyfinLimit = (typeof JELLYFIN_LIMITS)[number]
export const jellyfinLimitText: Record<JellyfinLimit, string> = {
  disabled: 'being turned off',
  playback: 'playing media',
  'live-tv': 'live TV',
  recording: 'managing recordings',
  remote: 'signing in away from home',
  downloads: 'downloads',
  listing: 'being listed',
  'tags-schedule': 'tags or viewing hours',
}
export type MigrationUserPolicy = {
  evidence: 'read' | 'legacy'
  kept: JellyfinLimit[]
  notKept: JellyfinLimit[]
  unread: JellyfinLimit[]
  createdOff: boolean
}

export type MigrationUser = {
  ref: string
  name: string
  administrator: boolean
  disabled: boolean
  hasPassword: boolean
  ageLimit: number | null
  ratingLevel: number | null
  ageTranslation: RatingTranslation
  restrictedLibraries: boolean
  libraryScope: LibraryScopePlan | null
  lastActivityAt: string | null
  stateEntries: number
  decision: UserDecision
  target: { profileId: string | null; profileName: string; accountName: string } | null
  warnings: UserWarning[]
  problem: string | null
  outcome: 'pending' | 'applied' | 'skipped' | 'refused'
  activation: 'none' | 'pending' | 'needs-password' | 'claimed' | 'revoked'
  activationWaiting: boolean
  policy?: MigrationUserPolicy
  consent?: { basis: string; waived: UserWarning[] } | null
}

export type NativeProfileChoice = {
  profileId: string
  name: string
  accountId: string
  accountName: string
  ageLimit: number | null
  disabled: boolean
  mapped: boolean
}

export type MigrationSummary = {
  matches: Record<ItemMatch, number>
  byKind: Record<'movie' | 'series' | 'episode', number>
  planned: {
    details: number
    artwork: number
    people: number
    providerIds: number
    stills: number
    subtitlesLocal: number
    subtitlesCopy: number
    subtitlesUnsupported: number
    subtitlesNative: number
    viewing: number
    favourites: number
    keptNative: number
    conflictsState: number
    classified?: number
    declassified?: number
    taste?: TastePlan
  }
  outcomes: Record<ItemOutcome, number>
  unclassifiedRatings?: UnclassifiedRating[]
  withdrawnRatings?: UnclassifiedRating[]
  classificationCountry?: string
  taste?: TasteOutcomes
}

export type TastePlan = {
  like: number
  dislike: number
  withdraw: number
  kept: number
  contradictions: number
  unsupported: number
}

export type TasteOutcomes = {
  pending: number
  applied: number
  already: number
  kept: number
  conflict: number
  skipped: number
  withdrawn: number
}

export type MigrationView = {
  id: string
  state: MigrationState
  phase: MigrationPhase
  step: number
  server: { name: string; version: string }
  libraries: { library: string; name: string; kind: string }[]
  libraryAssociations: LibraryAssociation[]
  options: MigrationOptions
  likesAvailable: boolean
  users: MigrationUser[]
  summary: MigrationSummary
  digest: string
  canConfirm: boolean
  blockers: string[]
  progress: { done: number; total: number | null; label: string }
  problem: string | null
  createdAt: number
  updatedAt: number
  confirmedAt: number | null
  completedAt: number | null
}

export type SeriesSpanEpisode = {
  sourceSeason: number | null
  sourceEpisode: number | null
  nativeSeason: number
  nativeEpisode: number
}

export type SeriesSpan = {
  titleId: string
  titleName: string
  year: number
  episodes: SeriesSpanEpisode[]
}

export type MigrationItem = {
  ref: string
  kind: 'movie' | 'series' | 'episode'
  name: string
  seriesName: string | null
  season: number | null
  episode: number | null
  episodeEnd: number | null
  match: ItemMatch
  reason: string | null
  native: { titleId: string; titleName: string; episode: string | null } | null
  outcome: ItemOutcome
  outcomeReason: string | null
  spans?: SeriesSpan[]
  attachable?: boolean
}

export type MigrationActivation = {
  accountId: string
  accountName: string
  username: string
  sourceName: string
  state: 'pending' | 'needs-password' | 'claimed' | 'revoked'
  createdAt: number
  claimedAt: number | null
  signInProvider?: string | null
  waiting: boolean
  setupInvitationExpiresAt: number | null
}

export type MigrationConfiguration =
  | { state: 'off' }
  | { state: 'invalid'; problem: string }
  | {
      state: 'ready'
      libraries: { library: string; name: string; kind: string; online: boolean }[]
    }

export type MigrationStatus = {
  configuration: MigrationConfiguration
  active: MigrationView | null
  recent: {
    id: string
    state: MigrationState
    serverName: string
    createdAt: number
    completedAt: number | null
  }[]
  activations: MigrationActivation[]
  profiles: NativeProfileChoice[]
  households: { accountId: string; name: string; ageLimit: number | null }[]
}

export type MigrationStepResult = {
  step: number
  duplicate: boolean
  migration: MigrationView
}

export type MigrationReport = {
  migrationId: string
  state: MigrationState
  server: { name: string; version: string }
  coverage: MigrationSummary
  users: MigrationUser[]
  dependsOnJellyfin: { accountName: string; username: string; sourceName: string }[]
  needsPassword: { accountName: string; username: string; sourceName: string }[]
  signsInWithProvider?: {
    accountName: string
    username: string
    sourceName: string
    activation: 'pending' | 'needs-password'
    provider: string
  }[]
  subtitles: { copied: number; local: number; unsupported: number; awaitingPlayback: number }
  castPhotos: number
  limits: string[]
  policyGaps?: {
    name: string
    profileName: string | null
    evidence: 'read' | 'legacy'
    notKept: JellyfinLimit[]
    unread: JellyfinLimit[]
  }[]
}
