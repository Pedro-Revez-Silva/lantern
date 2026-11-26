/**
 * Private administrator DTOs for the reviewed return of staged recording media
 * (docs/recording-purge-return.md). Counts and safe states only: paths, asset
 * hashes, journal facts and claim owners never appear here.
 */
export const RECORDING_PURGE_RETURN_REVIEW_MS = 10 * 60 * 1000
export type RecordingPurgeReturnReason =
  | 'storage-unconfigured'
  | 'reconcile-required'
  | 'not-purged'
  | 'running'
  | 'removed'
  | 'unconfirmed'
  | 'incomplete'
  | 'conflict'
  | 'no-prior-hide'
  | 'not-finished'
  | 'trim-pending'
  | 'in-use'
export type RecordingPurgeReturnState =
  'running' | 'returned' | 'not-returned' | 'unknown' | 'interrupted'
export type RecordingPurgeReturnCounts = {
  /** Private items this return planned. */
  items: number
  /** Exact bytes put back under their published name. */
  returned: number
  /** Equal bytes were already published; the private copy stays. */
  matching: number
  /** Already published under its name (never moved, or returned earlier). */
  inPlace: number
  /** Still private: not attempted or stopped before any effect. */
  staged: number
  /** Another owner held the asset; nothing was done. */
  inUse: number
  /** A different file occupies the published name; everything was preserved. */
  conflict: number
  /** The result could not be confirmed; preserved and never retried. */
  unknown: number
  /** Items whose bytes still sit in private removal storage. */
  stillPrivate: number
  /** Bytes still in private removal storage for this return's items. */
  privateBytes: number
}
export type RecordingPurgeReturn = {
  id: string
  /** The removal chain root whose staged media this returns. */
  operationId: string
  createdAt: number
  note: string
  state: RecordingPurgeReturnState
  /** Effects are running in this server process right now. */
  active: boolean
  recordings: { recordingId: string; title: string; current: 'available' | 'hidden' | 'purged' }[]
  counts: RecordingPurgeReturnCounts
}
/** Advisory offer from database facts; the review re-establishes everything. */
export type RecordingPurgeReturnAvailability = {
  canReview: boolean
  reasons: RecordingPurgeReturnReason[]
  latest: RecordingPurgeReturn | null
}
export type RecordingPurgeReturnReview = {
  id: string
  operationId: string
  digest: string
  expiresAt: number
  items: { recordingId: string; title: string }[]
  counts: {
    /** Private items that will be moved back to their published name. */
    move: number
    /** An identical copy will be published; this private copy stays private. */
    matching: number
    /** Already published under its name (never moved, or returned earlier). */
    inPlace: number
    /** Every required media item of these recordings. */
    required: number
  }
  note: string
  explanation: string
}
export type RecordingPurgeReturnReceipt = {
  return: RecordingPurgeReturn
  replayed: boolean
}
export const RECORDING_PURGE_RETURN_EXPLANATION =
  'Put the media that an incomplete removal moved into private storage back where it was, unchanged. Nothing is deleted, copied or overwritten, and nothing comes back if any required media was removed. The recordings return to their earlier hidden state; recover them separately to play them again. Removal stays as it is set.'
export const recordingPurgeReturnReasonText: Record<RecordingPurgeReturnReason, string> = {
  'storage-unconfigured': 'Recording storage is not configured.',
  'reconcile-required': 'The recording archive must be reconciled first.',
  'not-purged': 'This recording is not held by an incomplete removal.',
  running: 'A removal or return of this media is still running.',
  removed: 'Some of this media was already permanently removed, so it cannot be returned.',
  unconfirmed:
    'Some of this media could not be confirmed or was missing, so it cannot be returned.',
  incomplete: 'Not every media item these recordings need is still present.',
  conflict:
    'A different file already uses the place of a kept media item. Everything was preserved.',
  'no-prior-hide': 'The earlier hidden state of this recording is unknown.',
  'not-finished': 'The recording is scheduled, capturing or still owned by a capture.',
  'trim-pending': 'A trim of this recording is waiting or running.',
  'in-use': 'A player, capture, trim or unresolved media owner is using this recording.',
}
export const recordingPurgeReturnStateText: Record<RecordingPurgeReturnState, string> = {
  running: 'Returning kept media.',
  returned: 'The kept media was returned. The recording is hidden again and can be recovered.',
  'not-returned': 'The kept media was not fully returned. The recording stays unavailable.',
  unknown: 'Part of the return could not be confirmed. Unconfirmed media stays preserved.',
  interrupted: 'This return was interrupted. Reconcile the archive to record what happened.',
}
