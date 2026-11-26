/**
 * Private administrator DTOs for reviewed staging and recovery of unreferenced
 * recording archive assets (docs/recording-orphan-workflow.md). Separate from
 * recording hide/recovery, permanent removal and library lifecycle. Asset ids
 * are the exact content ids an administrator selected; paths, devices, inodes,
 * claim owners, journals and provider details never appear here.
 */

export const RECORDING_ORPHAN_PATH = 'manage/recording-orphans'
export const RECORDING_ORPHAN_REVIEW_MS = 10 * 60 * 1000
export const RECORDING_ORPHAN_LIMITS = {
  /** Exact assets per staging or recovery review. */
  assets: 8,
  previewsPerProfile: 20,
  note: 1000,
  body: 16384,
  /** Most recent operations listed by `operations`; older ones are read by id. */
  operations: 20,
  /** Operations examined by one reconciliation review; the rest need another. */
  reconcile: 32,
  /** Journal names one reconciliation scan examines before refusing as incomplete. */
  journalScan: 4096,
  minimumAgeHours: 24,
} as const

export type RecordingOrphanPolicyState = 'off' | 'active' | 'paused'
export type RecordingOrphanPolicy = {
  state: RecordingOrphanPolicyState
  revision: number
  changedAt: number | null
  reason: string | null
}
/** Safe refusals that apply to every staging review. */
export type RecordingOrphanReason =
  | 'policy-off'
  | 'policy-paused'
  | 'lifecycle-off'
  | 'server-draining'
  | 'storage-unconfigured'
  | 'reconcile-required'
  | 'removal-reconcile-required'
/** Per-asset findings; no other owner, path or recording is named. */
export type RecordingOrphanAssetReason =
  | 'missing'
  | 'foreign-entry'
  | 'changed'
  | 'oversized'
  | 'content-mismatch'
  | 'recent'
  | 'clock-unknown'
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
  | 'orphan-pending'
  | 'managed-lifecycle'
  | 'occupied'
export type RecordingOrphanReconcileReason = 'restored' | 'interrupted' | 'unverified' | 'owners'
export type RecordingOrphanStatus = {
  policy: RecordingOrphanPolicy
  /** Reviewed recording hide/recovery is on with strict viewer admission complete here. */
  lifecycleActive: boolean
  configured: boolean
  /** Staging needs these to be clear; recovery needs only reconciliation. */
  reasons: RecordingOrphanReason[]
  reconcile: { required: boolean; reasons: RecordingOrphanReconcileReason[] }
  enableExplanation: string
  disableExplanation: string
}
export type RecordingOrphanOperationState =
  'running' | 'complete' | 'partial' | 'not-moved' | 'unknown' | 'interrupted'
export type RecordingOrphanOutcome =
  'pending' | 'staged' | 'returned' | 'matching' | 'not-moved' | 'conflict' | 'unknown' | 'missing'
/** Last metadata observation of the exact reviewed file, never a content claim. */
export type RecordingOrphanLocation = 'published' | 'private' | 'both' | 'missing' | 'unknown'
export type RecordingOrphanItem = {
  hash: string
  bytes: number
  outcome: RecordingOrphanOutcome
  location: RecordingOrphanLocation
  /** Stage operations: this private file can be reviewed for return now. */
  recoverable: boolean
  /** Stage operations: a reviewed permanent removal verified deleting this private file. */
  removed: boolean
}
export type RecordingOrphanCounts = {
  items: number
  staged: number
  returned: number
  matching: number
  notMoved: number
  conflict: number
  unknown: number
  missing: number
  /** Private files a reviewed permanent removal verified deleting. */
  removed: number
  /** Bytes this operation's items still keep in private storage (still charged). */
  privateBytes: number
}
export type RecordingOrphanOperation = {
  id: string
  action: 'stage' | 'recover'
  /** Recorded from an archive journal this database did not know. */
  adopted: boolean
  fromOperationId: string | null
  createdAt: number
  note: string
  state: RecordingOrphanOperationState
  /** Effects are running in this server process right now. */
  active: boolean
  items: RecordingOrphanItem[]
  counts: RecordingOrphanCounts
  canRecover: boolean
}
export type RecordingOrphanOperations = {
  operations: RecordingOrphanOperation[]
  /** Older operations exist; this list is not a complete history. */
  more: boolean
}
export type RecordingOrphanPolicyReview = {
  id: string
  action: 'enable' | 'disable'
  revision: number
  digest: string
  expiresAt: number
  explanation: string
}
export type RecordingOrphanPolicyReceipt = {
  action: 'enable' | 'disable'
  appliedRevision: number
  replayed: boolean
  superseded: boolean
  policy: RecordingOrphanPolicy
}
export type RecordingOrphanSkipped = {
  hash: string
  state: 'referenced' | 'protected' | 'unresolved'
  reason: RecordingOrphanAssetReason
}
export type RecordingOrphanReview = {
  id: string
  action: 'stage' | 'recover' | 'reconcile'
  operationId: string | null
  digest: string
  expiresAt: number
  /** Exactly what a confirmation acts on. */
  items: {
    hash: string
    bytes: number
    destination: 'free' | 'matching' | null
  }[]
  /** Selected assets this review leaves alone, with the reason. */
  skipped: RecordingOrphanSkipped[]
  /** Reconciliation only: safe summaries of what will be recorded. */
  findings: string[]
  /** Reconciliation only: more operations remain for a later review. */
  more: boolean
  note: string
  explanation: string
}
export type RecordingOrphanReceipt = {
  operation: RecordingOrphanOperation | null
  /** Reconciliation: earlier operations adopted, settled or verified. */
  reconciled: number | null
  replayed: boolean
}

export const RECORDING_ORPHAN_ENABLE_EXPLANATION =
  'Turning on orphan staging lets an unrestricted native administrator review moving exact unreferenced recording media (at least 24 hours old, owned by no recording or worker) into private archive storage. Each move is its own review and can be returned. Nothing is deleted, nothing runs automatically, and recording hide, permanent removal and other automation stay as they are. Stop every older Lantern server process using this archive first: older versions do not understand this storage.'
export const RECORDING_ORPHAN_DISABLE_EXPLANATION =
  'Turning off orphan staging stops new staging reviews. Staged media stays in private storage and can still be returned through a reviewed recovery.'
export const RECORDING_ORPHAN_PAUSED_EXPLANATION =
  'Orphan staging is paused because its administrator, the archive or recording media actions changed. It never resumes on its own; review turning it on again.'
export const RECORDING_ORPHAN_STAGE_EXPLANATION =
  'These exact media files are not used by any recording, have not changed for at least 24 hours and are owned by no worker. Staging moves each one unchanged into private archive storage with the native no-clobber helper. Nothing is deleted; each file can be returned through a reviewed recovery. The disk space stays in use.'
export const RECORDING_ORPHAN_RECOVER_EXPLANATION =
  'Recovery moves these exact private files back to their original published names unchanged. A different file already at a name is never overwritten. When an identical file is already published, the private copy stays in private storage and keeps using disk space.'
export const RECORDING_ORPHAN_RECONCILE_EXPLANATION =
  'Reconciliation records what the archive shows after a restart, crash or restore. It moves, deletes and retries nothing. Unconfirmed results stay unconfirmed, and protection records of stopped work are released only when no helper can still be running.'

export const recordingOrphanReasonText: Record<RecordingOrphanReason, string> = {
  'policy-off': 'Orphan staging is off.',
  'policy-paused': RECORDING_ORPHAN_PAUSED_EXPLANATION,
  'lifecycle-off': 'Recording media actions (hide and recovery) must be on first.',
  'server-draining': 'This server is still closing older recording players. Try again shortly.',
  'storage-unconfigured': 'No recording archive is configured.',
  'reconcile-required': 'The archive needs an orphan reconciliation first.',
  'removal-reconcile-required':
    'The recording archive needs reconciliation in recording permanent removal first.',
}
export const recordingOrphanAssetReasonText: Record<RecordingOrphanAssetReason, string> = {
  missing: 'No published file has this id.',
  'foreign-entry': 'The file is not a single ordinary archive file.',
  changed: 'The file changed while it was checked.',
  oversized: 'The file is larger than the supported 24 MB.',
  'content-mismatch': 'The file contents do not match its id.',
  recent: 'The file changed within the last 24 hours.',
  'clock-unknown': 'The file’s timestamps are unavailable or in the future.',
  referenced: 'A recording uses this media.',
  'purged-reference': 'A permanently removed recording still refers to this media.',
  'reference-unknown': 'Recording references could not be checked completely.',
  'indexes-unavailable': 'Recording reference indexes are unavailable.',
  'claim-unknown': 'Worker protection records could not be checked completely.',
  'claim-budget': 'There are more protection records than one check supports.',
  owned: 'A worker or reader protects this media.',
  'publication-pending': 'A recording or trim may still publish media.',
  'claim-age': 'A worker started before this file last changed.',
  'restore-required': 'The archive needs reconciliation after a restore.',
  'orphan-pending': 'Private orphan storage already holds, or may hold, a copy of this media.',
  'managed-lifecycle': 'Recording removal evidence includes this media.',
  occupied: 'A different file already uses this name; it is never overwritten.',
}
export const recordingOrphanReconcileText: Record<RecordingOrphanReconcileReason, string> = {
  restored: 'This database was restored from a backup.',
  interrupted: 'An orphan staging or recovery was interrupted.',
  unverified: 'Private orphan storage has not been checked since a restore.',
  owners: 'Protection records of stopped orphan work remain.',
}
export const recordingOrphanStateText: Record<RecordingOrphanOperationState, string> = {
  running: 'In progress.',
  complete: 'Completed.',
  partial: 'Partly completed; everything not confirmed was preserved.',
  'not-moved': 'Nothing was moved.',
  unknown: 'Some results could not be confirmed; they are preserved and never retried.',
  interrupted: 'Interrupted; reconcile the archive to record what happened.',
}
