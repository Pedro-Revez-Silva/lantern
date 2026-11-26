/**
 * Private administrator DTOs for reviewed library quarantine and recovery
 * (docs/library-quarantine.md). Coordinates, physical identities, helper and
 * journal facts and other profiles' details never appear in these shapes.
 */
export const LIFECYCLE_PATH = 'manage/media-lifecycle'
export const QUARANTINE_REVIEW_MS = 10 * 60 * 1000
export const QUARANTINE_ACTIVITY_MS = 6 * 60 * 60 * 1000
export const QUARANTINE_LIMITS = {
  files: 8,
  entries: 32,
  page: 40,
  previewsPerProfile: 20,
  operations: 10000,
  reconcileItems: 40,
  note: 1000,
}
export type QuarantineAction = 'quarantine' | 'recover' | 'reconcile' | 'purge'
export type QuarantineState =
  | 'claimed'
  | 'moving'
  | 'quarantined'
  | 'recovered'
  /** Purge only: every reviewed retained entry was irreversibly removed. */
  | 'purged'
  | 'not-moved'
  | 'partial'
  | 'conflict'
  | 'unknown'
  | 'interrupted'
/** Settled observations; anything else is still owned by a running or crashed effect. */
export const QUARANTINE_TERMINAL: readonly QuarantineState[] = [
  'quarantined',
  'recovered',
  'purged',
  'not-moved',
  'partial',
  'conflict',
  'unknown',
]
export type QuarantineFile = {
  id: string
  titleId: string
  title: string
  episode: string | null
  libraryId: string
  bytes: number
  aliases: number
  captions: number
}
export type QuarantineFileState =
  | 'available'
  | 'quarantined'
  | 'partial'
  | 'unknown'
  | 'pending'
  /** Every retained entry of this file was irreversibly removed (a tombstone). */
  | 'purged'
  /** Some entries were irreversibly removed; the rest stay retained and protected. */
  | 'partially-purged'
export type QuarantineReview = {
  id: string
  action: 'quarantine' | 'recover'
  libraryId: string
  /** The quarantine operation a recovery returns; null for a new quarantine. */
  operationId: string | null
  digest: string
  expiresAt: number
  files: QuarantineFile[]
  entries: number
  aliases: number
  captions: number
  bytes: number
  note: string
  explanation: string
}
export type QuarantineOperation = {
  id: string
  action: 'quarantine' | 'recover' | 'purge'
  libraryId: string
  state: QuarantineState
  /** Per-file availability now, from the operation's own observed projection. */
  files: (QuarantineFile & { state: QuarantineFileState })[]
  /** Entry counts by observed location; partial results are never rounded up. */
  entries: {
    total: number
    moved: number
    original: number
    unknown: number
    /** Purge only: entries irreversibly removed, and entries still retained. */
    removed?: number
    retained?: number
  }
  fromOperationId: string | null
  message: string
  createdAt: number
  updatedAt: number
  /** True while this server process still owns the running effect. */
  inProgress: boolean
  /** A separately reviewed recovery may be prepared for this quarantine. */
  recoverable: boolean
  /** Created by reconciliation for journal evidence the database could not map. */
  unmapped: boolean
  /** Quarantine only: a separately reviewed permanent removal may be prepared now. */
  purgeable?: boolean
  /** Quarantine only: when the recovery window ends (never evidence of inactivity). */
  purgeEligibleAt?: number | null
}
export type QuarantineReceipt = {
  operation: QuarantineOperation
  replayed: boolean
  currentState: QuarantineState
}
export type QuarantineCandidate = {
  id: string
  titleId: string
  title: string
  episode: string | null
  bytes: number | null
  aliases: number
  captions: number
  kept: boolean
}
export type QuarantineCandidatePage = {
  libraryId: string
  items: QuarantineCandidate[]
  nextCursor: string | null
}
export type QuarantineOperationPage = {
  libraryId: string
  items: QuarantineOperation[]
  nextCursor: string | null
}
export type LifecyclePolicyState = 'off' | 'draining' | 'active' | 'paused'
export type LifecyclePolicy = {
  state: LifecyclePolicyState
  revision: number
  changedAt: number | null
  /** Safe reason for a pause or the latest change. */
  reason: string | null
  /** This server process: not started, draining older players, or complete. */
  localCutover: 'none' | 'draining' | 'complete'
  /** Older/untracked players stay refused by this process until it restarts. */
  strictAdmission: boolean
}
export type LifecycleLibraryState = 'ready' | 'read-only' | 'unavailable' | 'reconcile' | 'busy'
export type LifecycleLibrary = {
  id: string
  name: string
  state: LifecycleLibraryState
  message: string
  /** Catalogue files of this library that are currently not available. */
  retained: number
}
export type LifecycleStatus = {
  policy: LifecyclePolicy
  libraries: LifecycleLibrary[]
  enableExplanation: string
  disableExplanation: string
  /** Reviewed permanent removal; absent from older servers (treated as off). */
  purge?: PurgePolicy
}
export type LifecyclePolicyReview = {
  id: string
  action: 'enable' | 'disable'
  revision: number
  digest: string
  expiresAt: number
  explanation: string
}
export type LifecyclePolicyReceipt = {
  action: 'enable' | 'disable'
  appliedRevision: number
  replayed: boolean
  /** A newer decision replaced this one; it was not applied again. */
  superseded: boolean
  policy: LifecyclePolicy
}
export type ReconciliationItem = {
  operationId: string
  action: 'quarantine' | 'recover' | 'purge'
  /** Database state before this review; null when the database has no record. */
  recorded: QuarantineState | null
  observed: QuarantineState
  files: QuarantineFile[]
  mapped: boolean
  /** An old, expired lifecycle owner of exactly this operation is retired. */
  retiresOwner: boolean
}
export type ReconciliationReason =
  | 'journal-ahead'
  | 'restored-database'
  | 'configuration-changed'
  | 'unfinished-operation'
  | 'unknown-operation'
export type ReconciliationReview = {
  id: string
  libraryId: string
  digest: string
  expiresAt: number
  reasons: ReconciliationReason[]
  items: ReconciliationItem[]
  explanation: string
}
export type ReconciliationReceipt = {
  libraryId: string
  replayed: boolean
  items: { operationId: string; state: QuarantineState }[]
}
export const QUARANTINE_EXPLANATION =
  'Move only these reviewed library files and their listed caption files into private recovery storage. They become unavailable to everyone until recovered. Catalogue identities and viewing history stay intact. Watched status does not select these files. Nothing is permanently deleted.'
export const RECOVERY_EXPLANATION =
  'Return the retained files to their exact original library locations. Existing occupants are never replaced. Catalogue identities, reviewed ranges and viewing history stay intact.'
export const RECONCILIATION_EXPLANATION =
  'Record what is actually on disk for this library after an interrupted or restored operation. Nothing is moved, replayed or deleted. Retained files stay unavailable until a separate recovery review returns them.'
export const ENABLE_EXPLANATION =
  'Turning on library recovery actions lets an unrestricted native administrator move exactly reviewed library files into private recovery storage. Older or untracked players on this server are stopped and then refused, so update every app first. Moved files are unavailable to everyone until a separate recovery returns them to their exact original locations. Nothing is permanently deleted, and viewing history, catalogue identities and permanent keeps are preserved. These controls are available on the web only.'
export const DISABLE_EXPLANATION =
  'Turning off library recovery actions stops new moves. Recovery and reconciliation of files already retained stay available. Older players remain refused by this server until it restarts.'

// ---------------------------------------------------------------------------
// Reviewed permanent removal (docs/library-purge.md). Off by default.

export const PURGE_DEFAULT_DWELL_DAYS = 7
export const PURGE_DWELL_DAYS = { min: 1, max: 365 }
export const DAY_MS = 24 * 60 * 60 * 1000
export type PurgePolicyState = 'off' | 'active' | 'paused'
export type PurgePolicy = {
  state: PurgePolicyState
  revision: number
  /** Minimum time retained files spend in recovery storage before review. */
  dwellDays: number
  changedAt: number | null
  reason: string | null
}
export type PurgePolicyReview = {
  id: string
  action: 'enable' | 'disable'
  revision: number
  dwellDays: number
  digest: string
  expiresAt: number
  explanation: string
}
export type PurgePolicyReceipt = {
  action: 'enable' | 'disable'
  appliedRevision: number
  replayed: boolean
  superseded: boolean
  purge: PurgePolicy
}
export type PurgeReview = {
  id: string
  action: 'purge'
  libraryId: string
  /** The retained quarantine operation whose entries are removed. */
  operationId: string
  digest: string
  expiresAt: number
  files: QuarantineFile[]
  /** Entries removed by this review: media, linked names and caption files. */
  entries: number
  media: number
  aliases: number
  captions: number
  /** Entries an earlier partial purge of this operation already removed. */
  alreadyRemoved: number
  /** Upper bound of bytes whose last name is removed; never a promise of reclaimed space. */
  bytes: number
  retainedSince: number
  eligibleAt: number
  dwellDays: number
  note: string
  explanation: string
}
export const PURGE_EXPLANATION =
  'Permanently delete exactly these retained files, their linked names and their caption files from private recovery storage. This cannot be undone: deleted files cannot be recovered by Lantern, a restore or a reconciliation. Catalogue records, viewing history, versions, reviewed ranges and provenance are kept and marked as deleted, and every route refuses them. Space is freed only when nothing else, such as another copy or an open file, still uses the bytes.'
export const PURGE_ENABLE_EXPLANATION =
  'Turning on reviewed permanent removal lets an unrestricted native administrator permanently delete files that have stayed in private recovery storage for at least the recovery window. Each removal needs its own review. Nothing is removed automatically, by watched status, by a missing keep, or when this setting changes. The recovery window is not evidence that nobody wants the files.'
export const PURGE_DISABLE_EXPLANATION =
  'Turning off reviewed permanent removal stops new removals. Retained files stay in recovery storage and can still be recovered. Files already deleted stay deleted.'
