export type ArrApp = 'radarr' | 'sonarr'
export type ArrKind = 'movie'
export type ArrTier = 'standard'
export type ArrMinimumAvailability = 'announced' | 'inCinemas' | 'released'

export type ArrSubmissionState =
  | 'planned'
  | 'submitting'
  | 'unknown'
  | 'failed'
  | 'added'
  | 'adopted'
  | 'mismatch'
  | 'conflict'
  | 'removed'
  | 'searching'
  | 'downloading'
  | 'importing'
  | 'arr-imported'
  | 'nonconforming'
  | 'available'

export const ARR_STAGE: Record<
  ArrSubmissionState,
  'searching' | 'downloading' | 'validating' | 'failed' | null
> = {
  planned: 'searching',
  submitting: 'searching',
  unknown: 'failed',
  failed: 'failed',
  added: 'searching',
  adopted: 'searching',
  mismatch: 'failed',
  conflict: 'failed',
  removed: 'failed',
  searching: 'searching',
  downloading: 'downloading',
  importing: 'validating',
  'arr-imported': 'validating',
  nonconforming: 'failed',
  available: null,
}

export type ArrTargetProblem = { id: string; problem: string }

export type ArrQualityProfileSummary = {
  id: number
  name: string
  upgradeAllowed: boolean
  allowedHeights: number[]
  minFormatScore: number
  formats: { id: number; score: number }[]
}

export type ArrTargetView = {
  id: string
  app: ArrApp
  configured: boolean
  problem: string | null
  verified: null | {
    state: 'verified' | 'stale'
    version: string
    verifiedAt: number
    qualityProfiles: ArrQualityProfileSummary[]
    rootFolders: { path: string; mapped: boolean; libraryId: string | null; pathMapped?: true }[]
    tags: { id: number; label: string }[]
    customFormats: { id: number; name: string; requiresOriginalLanguage?: boolean }[]
  }
}

export type ArrOriginalAudioByFormat = { customFormatId: number }

export type ArrOriginalAudioByProfileLanguage = { profileLanguage: 'original' }

export type ArrOriginalAudio = ArrOriginalAudioByFormat | ArrOriginalAudioByProfileLanguage

export const RADARR_ORIGINAL_LANGUAGE_ID = -2

export type ArrTranslationInput = {
  targetId: string
  kind: ArrKind
  tier: ArrTier
  qualityProfileId: number
  rootFolderPath: string
  tags: number[]
  minimumAvailability: ArrMinimumAvailability
  searchOnAdd: boolean
  audio: { original?: ArrOriginalAudio }
}

export type ArrTranslationReview = {
  digest: string
  translation: ArrTranslationInput
  qualityProfileName: string
  upgradeAllowed: boolean
  requiresUpgradeAcknowledgement: false
  semantics: string[]
}

export type ArrRouteView = {
  kind: ArrKind
  tier: ArrTier
  targetId: string
  translationDigest: string
  enabledAt: number
  stale: boolean
}

export type ArrSubmissionView = {
  id: string
  titleId: string
  targetId: string
  state: ArrSubmissionState
  message: string
  progress: number | null
  arrId: number | null
  createdAt: number
  updatedAt: number
  resolvedAt: number | null
}

export type ArrStatus = {
  targets: ArrTargetView[]
  problems: ArrTargetProblem[]
  routes: ArrRouteView[]
  submissions: ArrSubmissionView[]
  series?: ArrSeriesStatus
}

export type ArrTitleStatus = {
  route: { kind: ArrKind; tier: ArrTier; targetId: string } | null
  submission: ArrSubmissionView | null
  series?: {
    route: { kind: 'series'; tier: ArrTier; targetId: string } | null
    submission: ArrSeriesSubmissionView | null
  }
}

export type ArrSeriesSubmissionState =
  | 'planned'
  | 'sending'
  | 'unknown'
  | 'failed'
  | 'mapping'
  | 'tracking'
  | 'downloading'
  | 'importing'
  | 'mismatch'
  | 'conflict'
  | 'removed'
  | 'nonconforming'
  | 'available'

export type ArrSeriesPhase = 'add' | 'monitor' | 'search' | 'none'

export const ARR_SERIES_STAGE: Record<
  ArrSeriesSubmissionState,
  'searching' | 'downloading' | 'validating' | 'failed' | null
> = {
  planned: 'searching',
  sending: 'searching',
  unknown: 'failed',
  failed: 'failed',
  mapping: 'searching',
  tracking: 'searching',
  downloading: 'downloading',
  importing: 'validating',
  mismatch: 'failed',
  conflict: 'failed',
  removed: 'failed',
  nonconforming: 'failed',
  available: null,
}

export type ArrSeriesTranslationInput = {
  targetId: string
  kind: 'series'
  tier: ArrTier
  qualityProfileId: number
  rootFolderPath: string
  tags: number[]
  seasonFolder: boolean
  searchMissing: boolean
  audio: { original?: { customFormatId: number } }
}

export type ArrSeriesTranslationReview = {
  digest: string
  translation: ArrSeriesTranslationInput
  qualityProfileName: string
  semantics: string[]
}

export type ArrSeriesRouteView = {
  kind: 'series'
  tier: ArrTier
  targetId: string
  translationDigest: string
  enabledAt: number
  stale: boolean
}

export type ArrSeriesEpisodeView = {
  episodeId: string
  season: number
  number: number
  arrEpisodeId: number | null
  available: boolean
}

export type ArrSeriesSubmissionView = {
  id: string
  titleId: string
  targetId: string
  state: ArrSeriesSubmissionState
  phase: ArrSeriesPhase
  message: string
  progress: number | null
  arrId: number | null
  seasons: number[]
  episodes: ArrSeriesEpisodeView[]
  createdAt: number
  updatedAt: number
  resolvedAt: number | null
}

export type ArrSeriesStatus = {
  routes: ArrSeriesRouteView[]
  submissions: ArrSeriesSubmissionView[]
}

export const ARR_SETUP_PATH = 'manage/arr/setup'

export const ARR_ROUTE_TAG_LIMIT = 20

export type ArrSetupAddress = {
  scheme: 'http' | 'https'
  host: string
  port: number
  basePath: string
}

export type ArrSetupServer = {
  app: ArrApp
  serverId: number
  name: string
  address: ArrSetupAddress | null
  addressProblem: string | null
  is4k: boolean
  isDefault: boolean
  qualityProfileId: number
  qualityProfileName: string
  rootFolderPath: string
  tags: number[]
  searchOnAdd: boolean
  tagRequests: boolean
  overrideRuleIds: number[]
  minimumAvailability: string | null
  seasonFolder: boolean | null
  seriesType: string | null
  anime: { qualityProfileId: number | null; rootFolderPath: string | null; tags: number[] } | null
}

export type ArrSetupOverrideRule = {
  id: number
  app: ArrApp | null
  serverId: number | null
  conditions: ('users' | 'genre' | 'language' | 'keywords')[]
  qualityProfileId: number | null
  rootFolderPath: string | null
  tags: number[]
}

export type ArrSetupSnapshot = {
  sha: string
  instance: string
  readAt: number
  servers: ArrSetupServer[]
  overrideRules: ArrSetupOverrideRule[] | null
}

export type ArrSetupLink = {
  app: ArrApp
  serverId: number
  targetId: string
  snapshotSha: string
  aliasRevision: string
  targetRevision: string
  fingerprint: string
  linkedBy: string
  linkedAt: number
  current: boolean
}

export type ArrSetupChoice = {
  qualityProfileId: number
  rootFolderPath: string
  tags: number[]
  audio: { original?: ArrOriginalAudio }
}

export type ArrSetupOption = {
  kind: 'qualityProfile' | 'rootFolder'
  value: string
  label: string
  eligible: boolean
  reason: string | null
}

export type ArrSetupReviewView = {
  id: string
  app: ArrApp
  serverId: number
  targetId: string
  state: 'pending' | 'confirmed' | 'stale' | 'refused'
  digest: string | null
  translation: ArrTranslationInput | ArrSeriesTranslationInput
  refusal: string | null
  semantics: string[]
  options: ArrSetupOption[]
  createdAt: number
}

export type ArrSetupDisclosure = { code: string; text: string }

export type ArrSetupStatus = {
  configuration: { state: 'off' } | { state: 'invalid'; problem: string } | { state: 'ready' }
  source: { instance: string; state: 'connected' | 'stored' } | null
  snapshot: ArrSetupSnapshot | null
  targets: { id: string; app: ArrApp; seerrAddresses: ArrSetupAddress[] }[]
  links: ArrSetupLink[]
  reviews: ArrSetupReviewView[]
  disclosures: ArrSetupDisclosure[]
  heldRequests: number
}
