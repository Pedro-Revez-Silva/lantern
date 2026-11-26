export const TITLE_CONSOLIDATION_PATH = 'manage/title-consolidations'
export const MAX_ABSORBED_TITLES = 20

export type ConsolidationTitle = {
  id: string
  name: string
  year: number
  ageRating: number | null
  episodes: number
  files: number
}

export type ConsolidationEpisode = {
  id: string
  fromTitleId: string
  season: number
  number: number
  name: string
  files: number
}

export const CONSOLIDATION_CONFLICTS = [
  'not-series',
  'unavailable',
  'already-consolidated',
  'same-title',
  'coordinate-collision',
  'stricter-classification',
  'provider-identity',
  'live-binding',
  'mixed-libraries',
  'differing-feedback',
  'duplicate-request',
  'series-level-progress',
  'migration-running',
  'unknown-reference',
] as const
export type ConsolidationConflictCode = (typeof CONSOLIDATION_CONFLICTS)[number]

export const CONSOLIDATION_WARNINGS = ['classification-applies', 'becomes-stricter'] as const
export type ConsolidationWarningCode = (typeof CONSOLIDATION_WARNINGS)[number]

export type ConsolidationConflict = {
  code: ConsolidationConflictCode
  titleId: string | null
  message: string
}

export type ConsolidationWarning = {
  code: ConsolidationWarningCode
  titleId: string
  message: string
}

export type ConsolidationMove = { label: string; rows: number }

export type ConsolidationPlan = {
  survivor: ConsolidationTitle
  absorbed: ConsolidationTitle[]
  episodes: ConsolidationEpisode[]
  moves: ConsolidationMove[]
  merged: ConsolidationMove[]
  conflicts: ConsolidationConflict[]
  warnings: ConsolidationWarning[]
  digest: string
  canConfirm: boolean
}

export type ConsolidationRequest = {
  survivorId: string
  absorbedIds: string[]
}

export type ConsolidationConfirm = ConsolidationRequest & {
  digest: string
  acknowledge?: boolean
}

export type ConsolidationReceipt = {
  id: string
  survivorId: string
  absorbedIds: string[]
  episodes: number
  files: number
  moves: ConsolidationMove[]
  merged: ConsolidationMove[]
  appliedAt: number
  alreadyApplied: boolean
}

export type ConsolidationRecord = {
  id: string
  survivorId: string
  survivorName: string
  absorbed: { id: string; name: string; year: number }[]
  episodes: number
  files: number
  actorName: string
  appliedAt: number
}
