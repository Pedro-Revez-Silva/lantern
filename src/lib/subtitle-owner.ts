/**
 * Browser-safe contract for reviewed subtitle owner requests
 * (docs/subtitle-owner.md). No path, hash, owner identifier, command or
 * credential is part of any type here: captions are Lantern caption ids.
 */

export const SUBTITLE_OWNER_PATH = 'manage/subtitle-owner'

export const SUBTITLE_OWNER_ACTIONS = ['generate', 'repair', 'report'] as const
export type SubtitleOwnerAction = (typeof SUBTITLE_OWNER_ACTIONS)[number]
export const SUBTITLE_OWNER_REASONS = [
  'out_of_sync',
  'wrong_text',
  'wrong_language',
  'missing',
] as const
export type SubtitleOwnerReason = (typeof SUBTITLE_OWNER_REASONS)[number]
export const SUBTITLE_OWNER_METHODS = [
  'existing',
  'providers',
  'local_transcription',
  'paid_translation',
  'paid_transcription',
] as const
export type SubtitleOwnerMethod = (typeof SUBTITLE_OWNER_METHODS)[number]
export const SUBTITLE_OWNER_STATES = [
  'reviewed',
  'running',
  'completed',
  'failed',
  'refused',
  'cancelled',
  'interrupted',
  'unknown',
  'expired',
] as const
export type SubtitleOwnerState = (typeof SUBTITLE_OWNER_STATES)[number]
export const SUBTITLE_OWNER_EVIDENCE = [
  'sampled',
  'timing_only',
  'translated_unverified',
  'unverified',
] as const
export type SubtitleOwnerEvidence = (typeof SUBTITLE_OWNER_EVIDENCE)[number]

/** Decimal string of whole micro-US-dollars (never a float). */
export type Microusd = string

export type SubtitleOwnerStatus = {
  /** An operator configured the owner executable and its configuration. */
  configured: boolean
  /** The owner answered with the supported interface. */
  available: boolean
  /** Stable reason code when not available. */
  reason: string | null
  policy: { state: 'off' | 'on'; revision: number; ownerChanged: boolean }
  languages: string[]
  methods: SubtitleOwnerMethod[]
  paid: { available: boolean; requestCeilingMaxMicrousd: Microusd }
}

export type SubtitleOwnerCaptionChoice = {
  captionId: string
  label: string
}

export type SubtitleOwnerFileChoices = {
  titleId: string
  episodeId: string | null
  fileId: string
  /** null when the file can use the owner; otherwise a stable reason code. */
  blocked: string | null
  languages: { language: string; captions: SubtitleOwnerCaptionChoice[] }[]
}

export type SubtitleOwnerReviewInput = {
  requestId: string
  titleId: string
  episodeId: string | null
  fileId: string
  action: SubtitleOwnerAction
  language: string
  captionId: string | null
  reason: SubtitleOwnerReason
  methods: SubtitleOwnerMethod[]
  paid: { allowed: boolean; ceilingMicrousd: Microusd }
}

export type SubtitleOwnerAffected = {
  /** Lantern caption id, or null for a caption Lantern has not catalogued. */
  captionId: string | null
  language: string
  effect: 'publish_new' | 'replace' | 'withdraw' | 'unchanged'
}

export type SubtitleOwnerRequest = {
  id: string
  digest: string
  state: SubtitleOwnerState
  action: SubtitleOwnerAction
  language: string
  reason: SubtitleOwnerReason
  captionId: string | null
  methods: SubtitleOwnerMethod[]
  paid: { allowed: boolean; ceilingMicrousd: Microusd }
  /** The reviewed caption and every dependent caption, with its effect. */
  affected: SubtitleOwnerAffected[]
  effects: string[]
  expiresAt: number
  createdAt: number
  updatedAt: number
  /** Stable outcome code once known. */
  outcome: string | null
  published: { language: string; evidence: SubtitleOwnerEvidence } | null
  paidMicrousd: Microusd
  previousRetained: boolean | null
  /** I/O may still be running or its end is unproven: the source stays fenced. */
  held: boolean
  canConfirm: boolean
  canCancel: boolean
  canReconcile: boolean
}

export type SubtitleOwnerRequestPage = {
  requests: SubtitleOwnerRequest[]
  /** Opaque cursor for older requests, or null. */
  next: string | null
}

const STATE_TEXT: Record<SubtitleOwnerState, string> = {
  reviewed: 'Waiting for your confirmation',
  running: 'Running in the subtitle owner',
  completed: 'Completed',
  failed: 'Finished without a verified caption',
  refused: 'Refused before any change',
  cancelled: 'Cancelled before any change',
  interrupted: 'Stopped before any change',
  unknown: 'Outcome unknown — nothing will be retried automatically',
  expired: 'Review expired before confirmation',
}
export const subtitleOwnerStateText = (state: SubtitleOwnerState) => STATE_TEXT[state]

const EVIDENCE_TEXT: Record<SubtitleOwnerEvidence, string> = {
  sampled:
    'Sampled check: words and timing matched the audio in a few short samples. Not every line was checked.',
  timing_only: 'Timing only: timing was aligned; the words were not compared with the audio.',
  translated_unverified:
    'Translation not checked: translated words were not compared with the audio.',
  unverified: 'Not checked: the owner recorded no supported check for these words.',
}
export const subtitleOwnerEvidenceText = (evidence: SubtitleOwnerEvidence) =>
  EVIDENCE_TEXT[evidence]

/** Regional variants are never proved by the owner's base-language checks. */
export const subtitleOwnerRegionalNote = (language: string) =>
  language.includes('-')
    ? `Regional spelling and vocabulary for ${language} were not checked; the owner compares the base language only.`
    : null

const METHOD_TEXT: Record<SubtitleOwnerMethod, string> = {
  existing: 'Existing subtitles in this file or folder',
  providers: 'Configured subtitle providers',
  local_transcription: 'Local transcription on this server',
  paid_translation: 'Paid translation of an accepted subtitle',
  paid_transcription: 'Paid transcription of the audio',
}
export const subtitleOwnerMethodText = (method: SubtitleOwnerMethod) => METHOD_TEXT[method]

const REASON_TEXT: Record<SubtitleOwnerReason, string> = {
  out_of_sync: 'Out of sync',
  wrong_text: 'Wrong words',
  wrong_language: 'Wrong language',
  missing: 'Missing',
}
export const subtitleOwnerReasonText = (reason: SubtitleOwnerReason) => REASON_TEXT[reason]

const EFFECT_TEXT: Record<SubtitleOwnerAffected['effect'], string> = {
  publish_new: 'A new subtitle may be added',
  replace: 'May be replaced; the previous file is kept in the owner archive',
  withdraw: 'Will be withdrawn; the file is kept in the owner archive',
  unchanged: 'Not changed (it was translated from the reviewed subtitle)',
}
export const subtitleOwnerEffectText = (effect: SubtitleOwnerAffected['effect']) =>
  EFFECT_TEXT[effect]

/** micro-USD decimal string → "$0.25". Never parses through a float for whole cents. */
export function formatMicrousd(value: Microusd) {
  if (!/^(0|[1-9][0-9]{0,12})$/.test(value)) return '—'
  const padded = value.padStart(7, '0')
  const dollars = padded.slice(0, -6).replace(/^0+(?=\d)/, '')
  const cents = padded.slice(-6, -4)
  const rest = padded.slice(-4).replace(/0+$/, '')
  return `$${dollars}.${cents}${rest}`
}

/** "0.25" (dollars) → micro-USD decimal string, or null when not a valid amount. */
export function parseDollars(input: string): Microusd | null {
  const match = /^\s*\$?(\d{1,6})(?:\.(\d{1,6}))?\s*$/.exec(input)
  if (!match) return null
  const value = BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? '').padEnd(6, '0') || '0')
  return value.toString()
}

const OUTCOME_TEXT: Record<string, string> = {
  published: 'A verified subtitle was published by the owner.',
  reported: 'The owner withdrew the subtitle and will look for another on its next pass.',
  no_verified_caption: 'No candidate passed the owner’s checks. Nothing was published.',
  review_expired: 'The review expired before the owner started. Nothing was changed.',
  review_stale:
    'The file, subtitle or owner configuration changed since the review. Nothing was changed.',
  owner_busy: 'The owner was busy with this file. Nothing was changed.',
  cancelled_before_start: 'Cancelled before the owner started.',
  cancelled_before_publication: 'Cancelled before anything was published.',
  interrupted_before_publication: 'The owner stopped before anything was published.',
  publication_outcome_unknown:
    'The owner stopped while publishing. Whether the subtitle changed is unknown.',
  paid_outcome_unknown:
    'The owner stopped after reserving paid work. Whether it was charged is unknown.',
  report_outcome_unknown:
    'The owner stopped while withdrawing the subtitle. The outcome is unknown.',
  cancelled_outcome_unknown: 'Cancelled while publishing. Whether the subtitle changed is unknown.',
  restored_outcome_unknown: 'Restored from a backup while running. The outcome is unknown.',
  owner_reply_lost: 'Lantern lost the owner’s answer. The outcome is unknown until reconciled.',
  owner_status_unavailable:
    'The owner could not report what happened to this request. It stays unknown; check again later.',
  owner_identity_mismatch:
    'The owner’s answer did not name exactly this request. The outcome is unknown until reconciled.',
  scoped_target_changed:
    'The subtitle file changed or was replaced while the owner worked. Nothing was published.',
  publication_reverted:
    'Another file replaced the subtitle at the last moment; the owner put it back. Nothing was published.',
  atomic_publication_unsupported:
    'The subtitle folder does not support a safe atomic replacement. Nothing was published.',
}
export const subtitleOwnerOutcomeText = (outcome: string | null) =>
  outcome
    ? (OUTCOME_TEXT[outcome] ?? 'The owner refused or stopped this request. Nothing was published.')
    : null
