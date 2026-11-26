/**
 * Private administrator DTOs for reviewed permanent removal of already staged
 * recording orphan media (docs/recording-orphan-purge.md). Separate from orphan
 * staging/recovery, recording hide/recovery, recording permanent removal and
 * library lifecycle. Asset ids are exact content ids of private items of one
 * known staging operation; paths, devices, inodes, claim owners, journals and
 * helper details never appear here.
 */

export const RECORDING_ORPHAN_PURGE_PATH = 'manage/recording-orphan-purge'
export const RECORDING_ORPHAN_PURGE_REVIEW_MS = 10 * 60 * 1000
export const RECORDING_ORPHAN_PURGE_LIMITS = {
  /** Exact private items of one staging operation per removal review. */
  assets: 8,
  previewsPerProfile: 20,
  note: 1000,
  body: 16384,
  /** Most recent removal operations listed; older ones are read by id. */
  operations: 20,
  /** Most recent staging operations with private items offered for selection. */
  candidates: 20,
  /** Operations examined by one reconciliation review; the rest need another. */
  reconcile: 32,
  /** Journal names one reconciliation scan examines before reporting more work. */
  journalScan: 4096,
  /** Recovery window: minimum whole days an item stays recoverable after staging. */
  windowDays: { minimum: 1, maximum: 365, default: 7 },
} as const

export type RecordingOrphanPurgePolicyState = 'off' | 'active' | 'paused'
export type RecordingOrphanPurgePolicy = {
  state: RecordingOrphanPurgePolicyState
  revision: number
  /** Recovery window of the current (or last reviewed) setting. */
  windowDays: number
  changedAt: number | null
  reason: string | null
}
/** Refusals that apply to every removal review. */
export type RecordingOrphanPurgeReason =
  | 'policy-off'
  | 'policy-paused'
  | 'staging-off'
  | 'lifecycle-off'
  | 'server-draining'
  | 'storage-unconfigured'
  | 'orphan-reconcile-required'
  | 'reconcile-required'
  | 'removal-reconcile-required'
/** Per-item findings of a removal review; no other owner, path or recording is named. */
export type RecordingOrphanPurgeItemReason =
  | 'not-staged'
  | 'not-private'
  | 'window'
  | 'clock-unknown'
  | 'changed'
  | 'content-mismatch'
  | 'oversized'
  | 'referenced'
  | 'purged-reference'
  | 'reference-unknown'
  | 'indexes-unavailable'
  | 'claim-unknown'
  | 'claim-budget'
  | 'owned'
  | 'publication-pending'
  | 'claim-age'
  | 'restore-required'
  | 'managed-lifecycle'
  | 'orphan-pending'
  | 'purge-pending'
export type RecordingOrphanPurgeReconcileReason =
  'restored' | 'interrupted' | 'unverified' | 'owners'
export type RecordingOrphanPurgeStatus = {
  policy: RecordingOrphanPurgePolicy
  /** Orphan staging is on (and not paused). */
  stagingActive: boolean
  /** Reviewed hide/recovery is on with strict viewer admission complete here. */
  lifecycleActive: boolean
  configured: boolean
  /** Removal reviews need these to be clear. */
  reasons: RecordingOrphanPurgeReason[]
  reconcile: { required: boolean; reasons: RecordingOrphanPurgeReconcileReason[] }
  enableExplanation: string
  disableExplanation: string
}
/** Advisory database facts only; a review re-establishes everything from the archive. */
export type RecordingOrphanPurgeCandidate = {
  operationId: string
  createdAt: number
  items: {
    hash: string
    bytes: number
    stagedAt: number
    /** First moment the recovery window allows a removal review (current setting). */
    eligibleAt: number | null
  }[]
}
export type RecordingOrphanPurgeCandidates = {
  stagings: RecordingOrphanPurgeCandidate[]
  /** Older staging operations exist; this list is not complete. */
  more: boolean
}
export type RecordingOrphanPurgeOutcome = 'pending' | 'removed' | 'retained' | 'unknown'
export type RecordingOrphanPurgeOperationState =
  'running' | 'complete' | 'partial' | 'not-removed' | 'unknown' | 'interrupted'
export type RecordingOrphanPurgeItem = {
  hash: string
  bytes: number
  outcome: RecordingOrphanPurgeOutcome
  /** Still private and its staging can review returning it now. */
  recoverable: boolean
}
export type RecordingOrphanPurgeCounts = {
  items: number
  removed: number
  retained: number
  unknown: number
  /** Bytes verified as removed. */
  removedBytes: number
  /** Bytes of items this operation kept or could not confirm (still charged). */
  keptBytes: number
}
export type RecordingOrphanPurgeOperation = {
  id: string
  /** The staging operation whose private items this removal reviewed. */
  stageOperationId: string
  /** Recorded from an archive journal this database did not know. */
  adopted: boolean
  createdAt: number
  note: string
  state: RecordingOrphanPurgeOperationState
  /** Effects are running in this server process right now. */
  active: boolean
  items: RecordingOrphanPurgeItem[]
  counts: RecordingOrphanPurgeCounts
  /** Kept private items can be returned through their staging's reviewed recovery. */
  canRecover: boolean
}
export type RecordingOrphanPurgeOperations = {
  operations: RecordingOrphanPurgeOperation[]
  more: boolean
}
export type RecordingOrphanPurgePolicyReview = {
  id: string
  action: 'enable' | 'disable'
  revision: number
  windowDays: number
  digest: string
  expiresAt: number
  explanation: string
}
export type RecordingOrphanPurgePolicyReceipt = {
  action: 'enable' | 'disable'
  appliedRevision: number
  replayed: boolean
  superseded: boolean
  policy: RecordingOrphanPurgePolicy
}
export type RecordingOrphanPurgeSkipped = {
  hash: string
  reason: RecordingOrphanPurgeItemReason
}
export type RecordingOrphanPurgeReview = {
  id: string
  action: 'purge' | 'reconcile'
  /** Removal: the staging operation whose private items are reviewed. */
  operationId: string | null
  digest: string
  expiresAt: number
  /** Exactly what a confirmation permanently removes. */
  items: {
    hash: string
    bytes: number
    stagedAt: number
    /** Identical bytes are published again; that published file is never touched. */
    publishedCopy: boolean
  }[]
  skipped: RecordingOrphanPurgeSkipped[]
  totalBytes: number
  windowDays: number
  /** Reconciliation only: safe summaries of what will be recorded. */
  findings: string[]
  /** Reconciliation only: more operations remain for a later review. */
  more: boolean
  note: string
  explanation: string
}
export type RecordingOrphanPurgeReceipt = {
  operation: RecordingOrphanPurgeOperation | null
  /** Reconciliation: earlier operations adopted, settled or verified. */
  reconciled: number | null
  replayed: boolean
}

export const RECORDING_ORPHAN_PURGE_ENABLE_EXPLANATION =
  'Turning on permanent removal lets an unrestricted native administrator review deleting exact private files that orphan staging already moved out of the archive, once they have stayed recoverable for the whole recovery window. Each removal is its own review. Removed files cannot be recovered by Lantern, recovery or a backup restore. Nothing runs automatically, and orphan staging, recording hide and other automation stay as they are. Stop every older Lantern server process using this archive first.'
export const RECORDING_ORPHAN_PURGE_DISABLE_EXPLANATION =
  'Turning off permanent removal stops new removal reviews and any removal not yet permitted. Private files stay in private storage and can still be returned through their staging’s reviewed recovery. Nothing already removed comes back.'
export const RECORDING_ORPHAN_PURGE_PAUSED_EXPLANATION =
  'Permanent removal is paused because its administrator, the archive, orphan staging or recording media actions changed. It never resumes on its own; review turning it on again.'
export const RECORDING_ORPHAN_PURGE_EXPLANATION =
  'These exact private files were staged out of the archive by a reviewed orphan staging, are still unused by every recording (including hidden and removed ones) and are owned by no worker. Removal deletes each one permanently with the native helper. This cannot be undone: removed files cannot be recovered by Lantern, a recovery or a backup restore. A published file with the same contents is never touched.'
export const RECORDING_ORPHAN_PURGE_RECONCILE_EXPLANATION =
  'Reconciliation records what the archive shows after a restart, crash or restore. It deletes, moves and retries nothing. Unconfirmed removals stay unconfirmed, and protection records of stopped work are released only when no helper can still be running.'

export const recordingOrphanPurgeReasonText: Record<RecordingOrphanPurgeReason, string> = {
  'policy-off': 'Permanent removal of staged orphan media is off.',
  'policy-paused': RECORDING_ORPHAN_PURGE_PAUSED_EXPLANATION,
  'staging-off': 'Orphan staging must be on first.',
  'lifecycle-off': 'Recording media actions (hide and recovery) must be on first.',
  'server-draining': 'This server is still closing older recording players. Try again shortly.',
  'storage-unconfigured': 'No recording archive is configured.',
  'orphan-reconcile-required': 'The archive needs an orphan reconciliation first.',
  'reconcile-required': 'Permanent removal of staged orphan media needs reconciliation first.',
  'removal-reconcile-required':
    'The recording archive needs reconciliation in recording permanent removal first.',
}
export const recordingOrphanPurgeItemReasonText: Record<RecordingOrphanPurgeItemReason, string> = {
  'not-staged': 'This staging did not confirm moving this file into private storage.',
  'not-private': 'The exact staged file is no longer in its private place.',
  window: 'The recovery window has not passed for this file yet.',
  'clock-unknown': 'The file’s timestamps are unavailable or in the future.',
  changed: 'The private file changed while it was checked.',
  'content-mismatch': 'The private file’s contents do not match its id.',
  oversized: 'The file is larger than the supported 24 MB.',
  referenced: 'A recording uses this media.',
  'purged-reference': 'A permanently removed recording still refers to this media.',
  'reference-unknown': 'Recording references could not be checked completely.',
  'indexes-unavailable': 'Recording reference indexes are unavailable.',
  'claim-unknown': 'Worker protection records could not be checked completely.',
  'claim-budget': 'There are more protection records than one check supports.',
  owned: 'A worker, reader or publisher protects this media.',
  'publication-pending': 'A recording or trim may still publish media.',
  'claim-age': 'A worker started before this file last changed.',
  'restore-required': 'The archive needs reconciliation after a restore.',
  'managed-lifecycle': 'Recording removal evidence includes this media.',
  'orphan-pending': 'Another orphan staging or recovery of this media is unsettled.',
  'purge-pending': 'An earlier removal of this file is running, unconfirmed or already done.',
}
export const recordingOrphanPurgeReconcileText: Record<
  RecordingOrphanPurgeReconcileReason,
  string
> = {
  restored: 'This database was restored from a backup.',
  interrupted: 'A permanent removal of staged orphan media was interrupted.',
  unverified: 'Removal results have not been checked against the archive since a restore.',
  owners: 'Protection records of stopped removals remain.',
}
export const recordingOrphanPurgeStateText: Record<RecordingOrphanPurgeOperationState, string> = {
  running: 'In progress.',
  complete: 'Every reviewed file was permanently removed.',
  partial: 'Partly completed; every file not confirmed removed was preserved.',
  'not-removed': 'Nothing was removed.',
  unknown: 'Some results could not be confirmed; they are preserved and never retried.',
  interrupted: 'Interrupted; reconcile the archive to record what happened.',
}
