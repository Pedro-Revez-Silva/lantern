/**
 * Private administrator DTOs for reviewed recording media hide and recovery
 * (docs/recording-lifecycle.md). Hide is metadata only: no recording asset,
 * native recording history, progress or catalogue row is moved, rewritten or
 * removed. Paths, asset hashes, claim owners and other profiles' history never
 * appear in these shapes; every id is server-issued.
 */
export const RECORDING_LIFECYCLE_PATH = 'manage/recording-lifecycle'
export const RECORDING_LIFECYCLE_REVIEW_MS = 10 * 60 * 1000
export const RECORDING_LIFECYCLE_LIMITS = {
  /** Exact recordings per hide or recovery review. */
  recordings: 8,
  previewsPerProfile: 20,
  note: 1000,
  body: 16384,
}
export type RecordingLifecyclePolicyState = 'off' | 'draining' | 'active' | 'paused'
export type RecordingLifecyclePolicy = {
  state: RecordingLifecyclePolicyState
  revision: number
  changedAt: number | null
  /** Safe reason for the latest change or a pause. */
  reason: string | null
  /** This server process: not started, stopping older recording players, or complete. */
  localCutover: 'none' | 'draining' | 'complete'
  /** Older/untracked recording players stay refused by this process until it restarts. */
  strictAdmission: boolean
}
export type RecordingMediaManagementState = 'available' | 'hidden' | 'purged'
/** Safe refusal categories; never names, counts, paths or owners. */
export type RecordingLifecycleReason =
  | 'policy-off'
  | 'policy-paused'
  | 'policy-draining'
  | 'server-draining'
  | 'storage-unconfigured'
  | 'not-finished'
  | 'window-open'
  | 'no-media'
  | 'kept'
  | 'in-use'
  | 'trim-pending'
  | 'already-hidden'
  | 'not-hidden'
  | 'purged'
  | 'other-operation'
  | 'reconcile-required'
export type RecordingLifecycleRecording = {
  recordingId: string
  title: string
  state: RecordingMediaManagementState
  /** Media-state revision; 0 when no lifecycle decision was ever recorded. */
  revision: number
  /** The operation that set the current state (the hide while hidden). */
  operationId: string | null
  changedAt: number | null
  /** A permanent keep applies (directly, through trim ancestry or a native title/episode keep). */
  kept: boolean
  canHide: boolean
  hideReasons: RecordingLifecycleReason[]
  canRecover: boolean
  recoverReasons: RecordingLifecycleReason[]
}
export type RecordingLifecycleStatus = {
  policy: RecordingLifecyclePolicy
  /** Recording storage is configured on this server. */
  configured: boolean
  enableExplanation: string
  disableExplanation: string
}
export type RecordingLifecyclePolicyReview = {
  id: string
  action: 'enable' | 'disable'
  revision: number
  digest: string
  expiresAt: number
  explanation: string
}
export type RecordingLifecyclePolicyReceipt = {
  /** Exact review that committed this decision; checked before settling an unknown outcome. */
  reviewId: string
  digest: string
  action: 'enable' | 'disable'
  appliedRevision: number
  replayed: boolean
  /** A newer decision replaced this one; it was not applied again. */
  superseded: boolean
  policy: RecordingLifecyclePolicy
}
export type RecordingLifecycleItem = {
  recordingId: string
  title: string
  /** Media-state revision this review was prepared against. */
  revision: number
}
export type RecordingLifecycleReview = {
  id: string
  action: 'hide' | 'recover'
  /** The hide operation a recovery returns; null for a hide. */
  operationId: string | null
  digest: string
  expiresAt: number
  items: RecordingLifecycleItem[]
  note: string
  explanation: string
}
export type RecordingLifecycleOperationItem = {
  recordingId: string
  title: string
  /** State this operation recorded. */
  applied: RecordingMediaManagementState
  /** Current actual state now. */
  current: RecordingMediaManagementState
  /** A later hide, recovery or other decision replaced this operation's projection. */
  superseded: boolean
}
export type RecordingLifecycleOperation = {
  id: string
  action: 'hide' | 'recover'
  fromOperationId: string | null
  createdAt: number
  note: string
  items: RecordingLifecycleOperationItem[]
  superseded: boolean
}
export type RecordingLifecycleReceipt = {
  /** Exact review that committed this operation. */
  reviewId: string
  digest: string
  operation: RecordingLifecycleOperation
  /** True when this exact confirmation was already applied; nothing was applied again. */
  replayed: boolean
}
export const RECORDING_HIDE_EXPLANATION =
  'Hide only the media of these reviewed recordings. Everyone is refused playback, trims and retries for them until a separately reviewed recovery returns them. This is metadata only: no recording file moves or is deleted, shared media stays in place for other recordings, and recording history, progress, viewing history and native episode links stay exactly as they are. A permanent keep blocks hiding; it never permits removal.'
export const RECORDING_RECOVER_EXPLANATION =
  'Make the media of these hidden recordings available again, exactly as before. Saved positions, history and every recording file are unchanged. Captures and trims are not restarted.'
export const RECORDING_LIFECYCLE_ENABLE_EXPLANATION =
  'Turning on recording media actions lets an unrestricted native administrator hide exactly reviewed, finished recordings. Older or untracked recording players on this server are stopped and then refused, so update every app first. Hidden media stays on disk and returns only through a separate reviewed recovery. Nothing is deleted, purged or retained automatically, and permanent keeps are respected.'
export const RECORDING_LIFECYCLE_DISABLE_EXPLANATION =
  'Turning off recording media actions stops new hides. Hidden recordings stay hidden and can still be recovered through a review. Older recording players remain refused by this server until it restarts.'
export const RECORDING_LIFECYCLE_PAUSED_EXPLANATION =
  'Recording media actions are paused because the administrator who turned them on lost that authority. They stay paused until an administrator reviews turning them on again. Recovery stays available.'
export const RECORDING_LIFECYCLE_STRICT_NOTE =
  'Older recording players stay refused by this server until it restarts, even while these actions are off or paused.'
export const recordingLifecycleReasonText: Record<RecordingLifecycleReason, string> = {
  'policy-off': 'Recording media actions are off.',
  'policy-paused': 'Recording media actions are paused.',
  'policy-draining': 'Recording media actions are still stopping older players.',
  'server-draining': 'This server is still stopping older recording players.',
  'storage-unconfigured': 'Recording storage is not configured.',
  'not-finished': 'The recording is scheduled, capturing or still owned by a capture.',
  'window-open': 'The recording window has not ended yet.',
  'no-media': 'The recording has no captured media.',
  kept: 'A permanent keep protects this recording.',
  'in-use': 'A player, capture, trim or unresolved media owner is using this recording.',
  'trim-pending': 'A trim of this recording is waiting or running.',
  'already-hidden': 'The media is already hidden.',
  'not-hidden': 'The media is not hidden.',
  purged: 'The media was permanently removed.',
  'other-operation': 'A later decision changed this recording.',
  'reconcile-required':
    'This database was restored; reconcile the recording archive before recovering media.',
}
