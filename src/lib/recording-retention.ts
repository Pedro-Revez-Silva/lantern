/**
 * Private administrator DTOs for reviewed recording retention
 * (docs/recording-retention.md). Retention only proposes recordings, or —
 * with the completion basis and an explicit acknowledgement — hides them
 * through the existing metadata-only reviewed hide. It never deletes, purges,
 * moves or unlinks media and never changes recording history or progress.
 * Paths, hashes, claim owners and other profiles' history never appear here.
 */
import type { RecordingLifecycleOperation } from './recording-lifecycle.ts'

export const RECORDING_RETENTION_PATH = 'manage/recording-retention'
export const RECORDING_RETENTION_REVIEW_MS = 10 * 60 * 1000
export const RECORDING_RETENTION_DAY_MS = 86400000
export const RECORDING_RETENTION_LIMITS = {
  days: { min: 7, max: 3650 },
  /** Exact recording-owner profiles per policy. */
  owners: 32,
  /** Owner choices per page. */
  ownerPage: 50,
  /** Recordings per hide attempt or manual review (same bound as a reviewed hide). */
  batch: 8,
  /** Recording rows read between yields to the event loop. */
  chunkRows: 64,
  /** Recording rows examined per pass. */
  passRows: 512,
  /** Automatic hides per pass. */
  passHides: 64,
  /** Exact recordings per proposal. */
  proposalItems: 64,
  /** Undecided proposed recordings across the current policy revision. */
  pendingItems: 256,
  proposalPage: 10,
  itemPage: 20,
  dismissItems: 64,
  previewsPerProfile: 20,
  /** Any profile's recording progress within this window blocks a candidate. */
  activityMs: 24 * 60 * 60 * 1000,
  body: 16384,
}
export type RecordingRetentionBasis = 'completion' | 'age'
export type RecordingRetentionMode = 'propose' | 'hide'
export type RecordingRetentionState = 'off' | 'active' | 'paused'
/** Safe reasons a policy paused or changed; never names or counts. */
export type RecordingRetentionPolicyReason =
  | 'configured'
  | 'disabled'
  | 'administrator-changed'
  | 'owners-changed'
  | 'hide-policy-changed'
  | 'storage-changed'
  | 'restored'
/** Prerequisites for configuring retention or running a pass. */
export type RecordingRetentionPrerequisite =
  'storage-unconfigured' | 'hide-policy-off' | 'cutover-incomplete' | 'reconcile-required'
export type RecordingRetentionOwner = { id: string; name: string; accountName: string }
export type RecordingRetentionOwnerPage = {
  owners: RecordingRetentionOwner[]
  /** Opaque continuation; null when this was the last page. */
  nextCursor: string | null
}
export type RecordingRetentionPolicy = {
  state: RecordingRetentionState
  revision: number
  basis: RecordingRetentionBasis | null
  days: number | null
  mode: RecordingRetentionMode | null
  owners: RecordingRetentionOwner[]
  changedAt: number | null
  reason: RecordingRetentionPolicyReason | null
}
export type RecordingRetentionPassOutcome =
  /** Every selected owner's recordings were examined in this cycle. */
  | 'complete'
  /** The pass stopped at its row/hide bound; a backlog continues soon. */
  | 'more'
  /** The pending-proposal cap was reached; undispatched recordings wait. */
  | 'capped'
  /** A prerequisite is missing; nothing was examined. */
  | 'waiting'
  | 'paused'
  | 'off'
  | 'superseded'
  | 'failed'
export type RecordingRetentionPass = {
  at: number
  outcome: RecordingRetentionPassOutcome
  /** Recording rows examined in this pass (bounded; never an archive total). */
  examined: number
  proposed: number
  hidden: number
  /** Candidates refused when rechecked at commit. */
  refused: number
}
export type RecordingRetentionStatus = {
  policy: RecordingRetentionPolicy
  prerequisites: RecordingRetentionPrerequisite[]
  lastPass: RecordingRetentionPass | null
  nextPassAt: number | null
  pending: { proposals: number; items: number; capped: boolean }
  explanation: string
}
export type RecordingRetentionPolicyReview = {
  id: string
  action: 'configure' | 'disable'
  /** Policy revision this review was prepared against. */
  revision: number
  digest: string
  expiresAt: number
  basis: RecordingRetentionBasis | null
  days: number | null
  mode: RecordingRetentionMode | null
  owners: RecordingRetentionOwner[]
  /** Confirming requires these separate acknowledgements. */
  requires: { unwatched: boolean; automaticHide: boolean }
  lines: string[]
}
export type RecordingRetentionPolicyReviewState = {
  review: RecordingRetentionPolicyReview
  confirmed: boolean
  appliedRevision: number | null
  /** Expired without confirmation: it can never apply. */
  expired: boolean
}
export type RecordingRetentionPolicyReceipt = {
  action: 'configure' | 'disable'
  appliedRevision: number
  replayed: boolean
  /** A newer settings decision replaced this one; it was not applied again. */
  superseded: boolean
  policy: RecordingRetentionPolicy
}
export type RecordingRetentionProposalState = 'pending' | 'closed' | 'dismissed' | 'restored'
export type RecordingRetentionProposal = {
  id: string
  policyRevision: number
  basis: RecordingRetentionBasis
  createdAt: number
  state: RecordingRetentionProposalState
  items: number
  undecided: number
  /** The policy changed since; this proposal can no longer be reviewed. */
  superseded: boolean
}
export type RecordingRetentionProposalPage = {
  proposals: RecordingRetentionProposal[]
  nextCursor: string | null
}
export type RecordingRetentionItemState = 'pending' | 'dismissed' | 'hidden' | 'restored'
export type RecordingRetentionReason =
  | 'policy-changed'
  | 'not-in-scope'
  | 'owner-inactive'
  | 'not-finished'
  | 'window-open'
  | 'no-media'
  | 'not-available'
  | 'kept'
  | 'protection-unknown'
  | 'trim-pending'
  | 'in-use'
  | 'recent-activity'
  | 'activity-unreadable'
  | 'not-completed'
  | 'too-recent'
  | 'decided'
  | 'storage-unconfigured'
  | 'reconcile-required'
export type RecordingRetentionItem = {
  recordingId: string
  title: string
  ownerName: string
  state: RecordingRetentionItemState
  media: 'available' | 'hidden' | 'purged'
  /** Media-state revision now; a review binds it. */
  revision: number
  /** Current exact eligibility under the proposal's policy revision. */
  eligible: boolean
  reasons: RecordingRetentionReason[]
}
export type RecordingRetentionProposalDetail = {
  proposal: RecordingRetentionProposal
  items: RecordingRetentionItem[]
  nextCursor: string | null
}
export type RecordingRetentionReviewItem = {
  recordingId: string
  title: string
  ownerName: string
  revision: number
  basis: RecordingRetentionBasis
  /** Owner completion time (completion) or the recording's end (age). */
  basisAt: number
}
export type RecordingRetentionReview = {
  id: string
  proposalId: string
  policyRevision: number
  digest: string
  expiresAt: number
  items: RecordingRetentionReviewItem[]
  explanation: string
}
export type RecordingRetentionReceipt = {
  reviewId: string
  proposalId: string | null
  operation: RecordingLifecycleOperation
  /** This exact confirmation was already applied; nothing was applied again. */
  replayed: boolean
}
export type RecordingRetentionReviewState = {
  review: RecordingRetentionReview
  confirmed: boolean
  expired: boolean
  receipt: RecordingRetentionReceipt | null
}
export type RecordingRetentionDismissal = {
  proposal: RecordingRetentionProposal
  dismissed: number
  /** Every named recording was already decided; nothing changed. */
  replayed: boolean
}

export const RECORDING_RETENTION_EXPLANATION =
  'Recording retention is off unless an unrestricted native administrator confirms a policy. It only proposes recordings, or hides completed ones when that is explicitly acknowledged. Hiding is metadata only: media stays on disk, history and saved positions are kept, and recovery is a separate review. Retention never deletes or permanently removes media.'
export const RECORDING_RETENTION_HIDE_EXPLANATION =
  'Hide only the media of these reviewed recordings, exactly like a reviewed hide. Nothing is deleted: media stays on disk, recording history, progress and viewing history stay exactly as they are, and recovery is a separate reviewed action on each recording.'
export const RECORDING_RETENTION_DISABLE_EXPLANATION =
  'Turning recording retention off stops new proposals and automatic hiding. Hidden recordings stay hidden and can be recovered with a separate review. Existing proposals can no longer be reviewed.'
export const recordingRetentionReasonText: Record<RecordingRetentionReason, string> = {
  'policy-changed': 'The retention policy changed after this proposal.',
  'not-in-scope': 'The recording owner is not selected in the policy.',
  'owner-inactive': 'The recording owner is disabled or unavailable.',
  'not-finished': 'The recording is scheduled, capturing or still owned by a capture.',
  'window-open': 'The recording window has not ended yet.',
  'no-media': 'The recording has no captured media.',
  'not-available': 'The media is not currently available.',
  kept: 'A permanent keep protects this recording.',
  'protection-unknown': 'Lantern could not confirm this recording’s protection.',
  'trim-pending': 'A trim of this recording is waiting or running.',
  'in-use': 'A player, capture, trim or unresolved media owner is using this recording.',
  'recent-activity': 'Someone saved progress on this recording in the last 24 hours.',
  'activity-unreadable': 'Saved progress on this recording is unreadable or in the future.',
  'not-completed': 'Its owner has not completed it (no valid completed progress).',
  'too-recent': 'It is newer than the retention period.',
  decided: 'It was already decided under this policy revision.',
  'storage-unconfigured': 'Recording storage is not configured.',
  'reconcile-required': 'The recording archive needs reconciliation first.',
}
export const recordingRetentionPrerequisiteText: Record<RecordingRetentionPrerequisite, string> = {
  'storage-unconfigured': 'Recording storage is not configured on this server.',
  'hide-policy-off': 'Reviewed recording media actions (hide and recovery) are not on.',
  'cutover-incomplete': 'This server is still stopping older recording players.',
  'reconcile-required':
    'The recording archive was restored or has interrupted work; reconcile it first.',
}
export const recordingRetentionPolicyReasonText: Record<RecordingRetentionPolicyReason, string> = {
  configured: 'Confirmed by an administrator.',
  disabled: 'Turned off by an administrator.',
  'administrator-changed':
    'Paused: the administrator who confirmed it lost unrestricted server administration.',
  'owners-changed': 'Paused: a selected recording owner was disabled or changed.',
  'hide-policy-changed': 'Paused: reviewed recording media actions were turned off or changed.',
  'storage-changed': 'Paused: recording storage changed.',
  restored: 'Turned off because this database was restored from a backup.',
}
