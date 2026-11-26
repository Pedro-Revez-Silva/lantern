/**
 * Private administrator DTOs for reviewed library retention
 * (docs/library-retention.md). Library retention only PROPOSES external
 * library files that every enabled native profile able to see them positively
 * completed long enough ago. Each batch is explicitly reviewed by an
 * administrator and then moved to private recovery storage through the
 * existing reviewed library quarantine. Retention never purges, never moves
 * anything by itself and never enables library recovery, purge or automation.
 * Paths, devices, inodes, claim owners and other profiles' names or progress
 * never appear here; only bounded counts and safe reason categories.
 */
import type { QuarantineReceipt, QuarantineReview } from './media-quarantine.ts'

export const LIBRARY_RETENTION_PATH = 'manage/library-retention'
export const LIBRARY_RETENTION_REVIEW_MS = 10 * 60 * 1000
export const LIBRARY_RETENTION_DAY_MS = 86400000
/** The only basis: positive completion by every enabled native profile that can see the media. */
export const LIBRARY_RETENTION_BASIS = 'all-visible-profiles-completed'
export const LIBRARY_RETENTION_LIMITS = {
  days: { min: 7, max: 3650, draft: 30 },
  /** Exact configured libraries per policy. */
  libraries: 32,
  libraryPage: 40,
  /** Enabled native profiles the policy can evaluate; more refuses (never silently omitted). */
  participants: 64,
  /** Proposed file groups per reviewed quarantine batch. */
  batch: 8,
  /** Catalogue files (aliases included) per batch: the reviewed quarantine bound. */
  batchFiles: 8,
  /** Catalogue file rows read between yields to the event loop. */
  chunkRows: 64,
  /** Catalogue file rows examined per pass. */
  passRows: 512,
  /** Exact file groups per proposal. */
  proposalItems: 64,
  /** Undecided proposed groups across the current policy revision. */
  pendingItems: 256,
  proposalPage: 10,
  itemPage: 20,
  dismissItems: 64,
  previewsPerProfile: 20,
  /** Any profile's viewing of the media within this window blocks it. */
  activityMs: 24 * 60 * 60 * 1000,
  body: 16384,
}
export type LibraryRetentionState = 'off' | 'active' | 'paused'
export type LibraryRetentionPolicyReason =
  | 'configured'
  | 'disabled'
  | 'administrator-changed'
  | 'participants-changed'
  | 'libraries-changed'
  | 'lifecycle-changed'
  | 'restored'
export type LibraryRetentionPrerequisite =
  | 'lifecycle-off'
  | 'cutover-incomplete'
  | 'recovery-unconfigured'
  | 'library-unavailable'
  | 'reconcile-required'
  | 'no-participants'
  | 'participants-overflow'
export type LibraryRetentionLibrary = {
  id: string
  name: string
  kind: string
  /** The operator configured private recovery storage for it. */
  recovery: boolean
  online: boolean
}
export type LibraryRetentionLibraryPage = {
  libraries: LibraryRetentionLibrary[]
  nextCursor: string | null
}
/** The current participant scope: counts only, never names. */
export type LibraryRetentionScope = {
  profiles: number
  households: number
  overflow: boolean
}
export type LibraryRetentionPolicy = {
  state: LibraryRetentionState
  revision: number
  basis: typeof LIBRARY_RETENTION_BASIS | null
  days: number | null
  mode: 'propose' | null
  libraries: { id: string; name: string }[]
  /** Participant scope bound when the policy was confirmed. */
  scope: LibraryRetentionScope | null
  changedAt: number | null
  reason: LibraryRetentionPolicyReason | null
}
export type LibraryRetentionPassOutcome =
  'complete' | 'more' | 'capped' | 'waiting' | 'paused' | 'off' | 'superseded' | 'failed'
export type LibraryRetentionPass = {
  at: number
  outcome: LibraryRetentionPassOutcome
  /** Catalogue rows examined in this pass (bounded; never a library total). */
  examined: number
  proposed: number
  /** Candidates refused when rechecked before publishing. */
  refused: number
}
export type LibraryRetentionStatus = {
  policy: LibraryRetentionPolicy
  prerequisites: LibraryRetentionPrerequisite[]
  scope: LibraryRetentionScope
  lastPass: LibraryRetentionPass | null
  nextPassAt: number | null
  pending: { proposals: number; items: number; capped: boolean }
  explanation: string
}
export type LibraryRetentionPolicyReview = {
  id: string
  action: 'configure' | 'disable'
  revision: number
  digest: string
  expiresAt: number
  basis: typeof LIBRARY_RETENTION_BASIS | null
  days: number | null
  mode: 'propose' | null
  libraries: { id: string; name: string }[]
  scope: LibraryRetentionScope | null
  lines: string[]
}
export type LibraryRetentionPolicyReviewState = {
  review: LibraryRetentionPolicyReview
  confirmed: boolean
  appliedRevision: number | null
  expired: boolean
}
export type LibraryRetentionPolicyReceipt = {
  reviewId: string
  reviewDigest: string
  action: 'configure' | 'disable'
  appliedRevision: number
  replayed: boolean
  /** A newer settings decision replaced this one; it was not applied again. */
  superseded: boolean
  policy: LibraryRetentionPolicy
}
export type LibraryRetentionProposalState = 'pending' | 'closed' | 'dismissed' | 'restored'
export type LibraryRetentionProposal = {
  id: string
  policyRevision: number
  libraryId: string
  libraryName: string
  createdAt: number
  state: LibraryRetentionProposalState
  items: number
  undecided: number
  superseded: boolean
}
export type LibraryRetentionProposalPage = {
  proposals: LibraryRetentionProposal[]
  nextCursor: string | null
}
export type LibraryRetentionItemState = 'pending' | 'dismissed' | 'quarantined' | 'restored'
export type LibraryRetentionReason =
  | 'policy-changed'
  | 'not-in-scope'
  | 'not-available'
  | 'sample'
  | 'download-owned'
  | 'shared-identity'
  | 'identity-unverified'
  | 'unknown-links'
  | 'group-too-large'
  | 'joined-part'
  | 'range-unsupported'
  | 'pending-work'
  | 'reconcile-required'
  | 'kept'
  | 'protection-unknown'
  | 'in-use'
  | 'recent-activity'
  | 'activity-unreadable'
  | 'wanted'
  | 'no-participants'
  | 'scope-overflow'
  | 'not-completed'
  | 'history-ambiguous'
  | 'too-recent'
  | 'decided'
export type LibraryRetentionItem = {
  /** The group's first catalogue file id (opaque). */
  groupId: string
  /** Every catalogue file of this physical group (aliases included). */
  fileIds: string[]
  titles: string[]
  state: LibraryRetentionItemState
  /** Current evidence digest; a review binds it. */
  evidence: string
  /** Relevant profiles now (counts only). */
  profiles: number
  eligible: boolean
  reasons: LibraryRetentionReason[]
  /** Linked receipt when this group was moved through a retention review. */
  operationId: string | null
}
export type LibraryRetentionProposalDetail = {
  proposal: LibraryRetentionProposal
  items: LibraryRetentionItem[]
  nextCursor: string | null
}
export type LibraryRetentionReviewGroup = {
  groupId: string
  fileIds: string[]
  titles: string[]
  /** Profiles who can see every item and each completed it. */
  profiles: number
}
export type LibraryRetentionReview = {
  id: string
  proposalId: string
  policyRevision: number
  days: number
  digest: string
  expiresAt: number
  groups: LibraryRetentionReviewGroup[]
  /** The full existing reviewed quarantine (files, aliases, captions, bytes, consequences). */
  quarantine: QuarantineReview
  basis: string[]
  explanation: string
}
export type LibraryRetentionReviewStateName =
  'ready' | 'attempting' | 'applied' | 'refused' | 'abandoned'
export type LibraryRetentionReceipt = {
  reviewId: string
  reviewDigest: string
  quarantineReviewId: string
  quarantineReviewDigest: string
  proposalId: string
  /** The existing quarantine receipt with the CURRENT operation state. */
  quarantine: QuarantineReceipt
  replayed: boolean
}
export type LibraryRetentionReviewState = {
  review: LibraryRetentionReview
  state: LibraryRetentionReviewStateName
  confirmed: boolean
  expired: boolean
  /** Set when the review can never apply. */
  refusal: string | null
  receipt: LibraryRetentionReceipt | null
}
export type LibraryRetentionDismissal = {
  proposal: LibraryRetentionProposal
  dismissed: number
  /** Every named group was already decided; nothing changed. */
  replayed: boolean
}

export const LIBRARY_RETENTION_EXPLANATION =
  'Library retention is off unless an unrestricted native administrator confirms a policy. It only proposes library files that every enabled profile able to see them has completed, longer ago than the chosen period. Nothing moves until you review a batch, and moving keeps every file in private recovery storage with exact recovery. Retention never deletes or permanently removes media.'
export const LIBRARY_RETENTION_DISABLE_EXPLANATION =
  'Turning library retention off stops new proposals. Files already moved stay in recovery storage until a separate recovery review. Existing proposals can no longer be reviewed.'
export const LIBRARY_RETENTION_MOVE_EXPLANATION =
  'Move only these reviewed library files to private recovery storage, exactly like a reviewed library recovery move. Nothing is deleted: catalogue rows, history, progress, version labels and provenance are kept, and recovery to the exact original location is a separate review. Everyone loses playback of these files until then.'
export const libraryRetentionReasonText: Record<LibraryRetentionReason, string> = {
  'policy-changed': 'The retention policy changed after this proposal.',
  'not-in-scope': 'Its library is not selected in the policy.',
  'not-available': 'The file is not currently available in its library.',
  sample: 'Sample media is never eligible.',
  'download-owned': 'A download client owns this payload or a link to it.',
  'shared-identity': 'Its bytes are shared with media outside this library or outside the library.',
  'identity-unverified': 'Lantern could not verify this file’s physical identity.',
  'unknown-links': 'The file has links Lantern has not catalogued.',
  'group-too-large': 'Its linked catalogue files exceed one reviewed batch.',
  'joined-part': 'It is a reviewed part of a joined episode; single parts never move.',
  'range-unsupported': 'Its reviewed episode ranges could not be verified.',
  'pending-work': 'A download, import, upgrade, binding, range or parts review is pending.',
  'reconcile-required': 'Its recovery storage needs reconciliation first.',
  kept: 'A permanent keep protects it.',
  'protection-unknown': 'Lantern could not confirm its protection.',
  'in-use': 'A player, scan, import, conversion or unresolved owner is using it.',
  'recent-activity': 'Someone watched it in the last 24 hours.',
  'activity-unreadable': 'Viewing activity for it is unreadable or in the future.',
  wanted: 'A profile has it on a watchlist or favourites.',
  'no-participants': 'No enabled profile can see it, so completion cannot be established.',
  'scope-overflow': 'There are more enabled profiles than retention can evaluate.',
  'not-completed': 'Not every profile who can see it completed it (no valid completed history).',
  'history-ambiguous': 'Some history cannot be attributed to this exact file or was imported.',
  'too-recent': 'A completion is newer than the retention period.',
  decided: 'It was already decided under this policy revision.',
}
export const libraryRetentionPrerequisiteText: Record<LibraryRetentionPrerequisite, string> = {
  'lifecycle-off': 'Reviewed library recovery actions are not on.',
  'cutover-incomplete': 'This server is still stopping older players.',
  'recovery-unconfigured': 'A selected library has no private recovery storage configured.',
  'library-unavailable': 'A selected library is offline or misconfigured.',
  'reconcile-required': 'A selected library’s recovery storage needs reconciliation.',
  'no-participants': 'There is no enabled native profile to establish completion.',
  'participants-overflow': `There are more than ${LIBRARY_RETENTION_LIMITS.participants} enabled profiles; retention cannot evaluate them all.`,
}
export const libraryRetentionPolicyReasonText: Record<LibraryRetentionPolicyReason, string> = {
  configured: 'Confirmed by an administrator.',
  disabled: 'Turned off by an administrator.',
  'administrator-changed':
    'Paused: the administrator who confirmed it lost unrestricted server administration.',
  'participants-changed':
    'Paused: an enabled profile was added, removed, disabled or had its content limit changed.',
  'libraries-changed': 'Paused: a selected library or its recovery storage configuration changed.',
  'lifecycle-changed': 'Paused: reviewed library recovery actions were turned off or changed.',
  restored: 'Turned off because this database was restored from a backup.',
}
