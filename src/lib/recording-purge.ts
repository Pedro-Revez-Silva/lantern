/**
 * Private administrator DTOs for reviewed permanent removal of hidden
 * recordings' generated media (docs/recording-purge.md). Separate from
 * metadata-only hide/recovery and from library purge. Counts and safe states
 * only: paths, asset hashes, journal facts and claim owners never appear here.
 */
import type { RecordingPurgeReturnAvailability } from './recording-purge-return.ts'

export const RECORDING_PURGE_PATH = 'manage/recording-purge'
export const RECORDING_PURGE_REVIEW_MS = 10 * 60 * 1000
export const RECORDING_PURGE_LIMITS = {
  /** Exact recordings per removal review. */
  recordings: 8,
  previewsPerProfile: 20,
  note: 1000,
  body: 16384,
  dwellDays: { minimum: 1, maximum: 365, default: 7 },
}
export type RecordingPurgePolicyState = 'off' | 'active' | 'paused'
export type RecordingPurgePolicy = {
  state: RecordingPurgePolicyState
  revision: number
  /** Minimum whole days a recording must stay hidden before removal can be reviewed. */
  dwellDays: number
  changedAt: number | null
  reason: string | null
}
/** Safe refusal categories; never names of other owners, paths or hashes. */
export type RecordingPurgeReason =
  | 'policy-off'
  | 'policy-paused'
  | 'lifecycle-off'
  | 'storage-unconfigured'
  | 'reconcile-required'
  | 'not-hidden'
  | 'other-operation'
  | 'dwell'
  | 'not-finished'
  | 'window-open'
  | 'kept'
  | 'trim-pending'
  | 'in-use'
  | 'purged'
  | 'unreadable'
export type RecordingPurgeReconcileReason = 'restored' | 'interrupted' | 'journal-ahead' | 'owners'
export type RecordingPurgeStatus = {
  policy: RecordingPurgePolicy
  /** Reviewed hide/recovery actions are on with strict viewer admission (required to turn this on). */
  lifecycleActive: boolean
  configured: boolean
  /** A restored database or an interrupted removal must be reconciled before further removal. */
  reconcile: { required: boolean; reasons: RecordingPurgeReconcileReason[] }
  enableExplanation: string
  disableExplanation: string
}
export type RecordingPurgeOperationState =
  'running' | 'purged' | 'partial' | 'not-moved' | 'unknown' | 'interrupted'
export type RecordingPurgeCounts = {
  /** Generated media items used only by these recordings when reviewed. */
  candidates: number
  removed: number
  /** Still used by another recording (or became used again); kept. */
  shared: number
  /** Another owner held it; kept, removable by a later reviewed continuation. */
  inUse: number
  /** Not attempted (stopped or refused before any effect); kept. */
  retained: number
  /** Moved into private removal storage but not removed yet; still charged. */
  staged: number
  /** Could not be confirmed, or something unexpected was preserved; never retried. */
  unknown: number
  /** Already absent before this removal touched it. */
  missing: number
  removedBytes: number
  /** Bytes this operation still keeps on disk (retained, in use, staged or unknown). */
  chargedBytes: number
}
export type RecordingPurgeOperation = {
  id: string
  action: 'purge' | 'continue' | 'adopted'
  fromOperationId: string | null
  createdAt: number
  note: string
  state: RecordingPurgeOperationState
  /** Effects are running in this server process right now. */
  active: boolean
  items: { recordingId: string; title: string; current: 'available' | 'hidden' | 'purged' }[]
  counts: RecordingPurgeCounts
  /**
   * What remains (retained, in use or staged) can be removed through a new
   * reviewed continuation. False once a keep protects a recording, a return
   * touched the chain or the recordings are no longer purged by its root.
   */
  canContinue: boolean
}
export type RecordingPurgeRecording = {
  recordingId: string
  title: string
  state: 'available' | 'hidden' | 'purged'
  revision: number
  operationId: string | null
  hiddenAt: number | null
  /** When the minimum hidden time passes (advisory; the review re-establishes every fact). */
  eligibleAt: number | null
  kept: boolean
  canPurge: boolean
  reasons: RecordingPurgeReason[]
  /** The removal operation that owns this recording's purged state, when any. */
  purge: RecordingPurgeOperation | null
  /** Reviewed return of staged media (recording-purge-return.ts); null before removal existed. */
  return: RecordingPurgeReturnAvailability | null
}
export type RecordingPurgePolicyReview = {
  id: string
  action: 'enable' | 'disable'
  revision: number
  dwellDays: number
  digest: string
  expiresAt: number
  explanation: string
}
export type RecordingPurgePolicyReceipt = {
  action: 'enable' | 'disable'
  appliedRevision: number
  replayed: boolean
  superseded: boolean
  policy: RecordingPurgePolicy
}
export type RecordingPurgeReview = {
  id: string
  action: 'purge' | 'continue' | 'reconcile'
  operationId: string | null
  digest: string
  expiresAt: number
  items: { recordingId: string; title: string; revision: number }[]
  /** Upper bounds: shared media is kept and freed space is never promised. */
  counts: { removable: number; shared: number; bytes: number }
  /** Reconciliation only: safe summaries of what will be recorded. */
  findings: string[]
  note: string
  explanation: string
}
export type RecordingPurgeReceipt = {
  operation: RecordingPurgeOperation | null
  /** Reconciliation: how many earlier operations were adopted or settled. */
  reconciled: number | null
  replayed: boolean
}
export const RECORDING_PURGE_ENABLE_EXPLANATION =
  'Turning on permanent removal lets an unrestricted native administrator review deleting the generated media of recordings that have stayed hidden for at least the minimum time. Each removal is its own review. Nothing is removed automatically, permanent keeps always block removal, and media shared with any other recording is kept. Recording history, positions and episode links stay.'
export const RECORDING_PURGE_DISABLE_EXPLANATION =
  'Turning off permanent removal stops new removals and continuations. Hidden recordings stay hidden and can still be recovered. Removals that already happened are not undone.'
export const RECORDING_PURGE_EXPLANATION =
  'Permanently delete the media used only by these hidden recordings. This cannot be undone: neither recovery nor a backup restore brings the deleted media back. Media shared with any other recording, trim or capture is kept. Recording details, history, saved positions and episode links stay and are marked as removed. Freed space is not promised.'
export const RECORDING_PURGE_CONTINUE_EXPLANATION =
  'Remove what an earlier, incomplete removal kept: media that was in use, not yet attempted or moved to private removal storage. Anything whose result could not be confirmed stays preserved and is never retried. This cannot be undone.'
export const RECORDING_PURGE_RECONCILE_EXPLANATION =
  'Compare the recording archive with this database and record what actually happened to earlier removals. This never deletes, moves or restores media and cannot bring deleted media back. Interrupted removals are settled from what is observed; unconfirmed results stay unknown.'
export const RECORDING_PURGE_PAUSED_EXPLANATION =
  'Permanent removal is paused because the administrator who turned it on lost that authority. It stays paused until an administrator reviews turning it on again.'
export const recordingPurgeReasonText: Record<RecordingPurgeReason, string> = {
  'policy-off': 'Permanent removal is off.',
  'policy-paused': 'Permanent removal is paused.',
  'lifecycle-off': 'Recording media actions must be on first.',
  'storage-unconfigured': 'Recording storage is not configured.',
  'reconcile-required': 'The recording archive must be reconciled first.',
  'not-hidden': 'Only hidden media can be removed.',
  'other-operation': 'A later decision changed this recording.',
  dwell: 'The media has not been hidden for the minimum time yet.',
  'not-finished': 'The recording is scheduled, capturing or still owned by a capture.',
  'window-open': 'The recording window has not ended yet.',
  kept: 'A permanent keep protects this recording.',
  'trim-pending': 'A trim of this recording is waiting or running.',
  'in-use': 'A player, capture, trim or unresolved media owner is using this recording.',
  purged: 'The media was already permanently removed.',
  unreadable: 'Lantern could not read this recording’s media evidence.',
}
export const recordingPurgeReconcileText: Record<RecordingPurgeReconcileReason, string> = {
  restored: 'This database was restored from a backup.',
  interrupted: 'A removal was interrupted or is running in another server process.',
  'journal-ahead': 'The archive records removals this database does not know.',
  owners: 'A stopped removal left media protection behind.',
}
export const recordingPurgeStateText: Record<RecordingPurgeOperationState, string> = {
  running: 'Removing media.',
  purged: 'Every media item used only by these recordings was removed.',
  partial: 'Part of the media was removed; the rest was kept.',
  'not-moved': 'Nothing was removed.',
  unknown: 'Part of the result could not be confirmed. Unconfirmed media stays preserved.',
  interrupted: 'This removal was interrupted. Reconcile the archive to record what happened.',
}
