/**
 * Read-only subtitle evidence imported from an existing Subtitler ownership
 * catalogue, projected into a small viewer-safe contract.
 *
 * Nothing here proves a subtitle is correct. The strongest state, `sampled`,
 * means the owner compared words and timing with the audio in a few short
 * samples; it is never a check of every line and never proof of a regional
 * variant such as Portugal Portuguese. Translated text is always unverified,
 * and timing copied from another subtitle is never evidence about the words.
 *
 * No DTO carries a path, filename, source/provider identifier, hash or raw
 * owner diagnostics. Browser-safe: no Node imports.
 */

export const SUBTITLE_EVIDENCE_STATUSES = [
  'sampled',
  'timing_only',
  'translated_unverified',
  'unverified',
  'unavailable',
] as const
/**
 * - `sampled`: words and timing matched the audio in sampled windows only.
 * - `timing_only`: timing was aligned to the audio; words were not compared.
 * - `translated_unverified`: translated words were not compared with the audio.
 * - `unverified`: an owner record exists but makes no supported check claim.
 * - `unavailable`: no current owner evidence (see `reason`).
 */
export type SubtitleEvidenceStatus = (typeof SUBTITLE_EVIDENCE_STATUSES)[number]

export const SUBTITLE_EVIDENCE_TIMINGS = [
  'sampled',
  'speech_aligned',
  'reference_aligned',
  'inherited',
  'unknown',
] as const
/**
 * - `sampled`: timing confirmed from matched words in sampled windows.
 * - `speech_aligned`: aligned to speech/silence patterns (not words).
 * - `reference_aligned`: aligned against another accepted subtitle.
 * - `inherited`: copied from another accepted subtitle; never content proof.
 * - `unknown`: no supported timing claim.
 */
export type SubtitleEvidenceTiming = (typeof SUBTITLE_EVIDENCE_TIMINGS)[number]

export const SUBTITLE_EVIDENCE_REASONS = [
  'no_record',
  'changed',
  'reported',
  'catalogue_unavailable',
  'caption_unreadable',
] as const
/** Why evidence is unavailable. Coarse on purpose: no diagnostics leak. */
export type SubtitleEvidenceReason = (typeof SUBTITLE_EVIDENCE_REASONS)[number]

export type SubtitleEvidence = {
  /** Lantern sidecar caption id (`subtitles.id`), as listed for the playing file. */
  captionId: string
  status: SubtitleEvidenceStatus
  timing: SubtitleEvidenceTiming
  /** Only when `status` is `unavailable`. */
  reason: SubtitleEvidenceReason | null
}

export type SubtitleEvidenceList = {
  /** False when the operator has not configured a catalogue. Show nothing. */
  enabled: boolean
  titleId: string
  episodeId: string | null
  fileId: string
  captions: SubtitleEvidence[]
}

/** API path (without `/api/`) for the evidence of one explicit file. */
export function subtitleEvidencePath(titleId: string, episodeId: string | null, fileId: string) {
  const query = new URLSearchParams({ file: fileId })
  if (episodeId) query.set('episode', episodeId)
  return `subtitle-evidence/${encodeURIComponent(titleId)}?${query.toString()}`
}

/** Short badge text. Deliberately never says "verified". */
export const SUBTITLE_EVIDENCE_BADGES: Record<SubtitleEvidenceStatus, string> = {
  sampled: 'Sampled check',
  timing_only: 'Timing only',
  translated_unverified: 'Translation not checked',
  unverified: 'Not checked',
  unavailable: 'No check record',
}

const TIMING_TEXT: Record<SubtitleEvidenceTiming, string> = {
  sampled: 'Timing matched the audio in the same samples.',
  speech_aligned: 'Timing was aligned to speech patterns, which does not check the words.',
  reference_aligned: 'Timing was aligned to another subtitle, which does not check the words.',
  inherited: 'Timing was copied from another subtitle, which does not check these words.',
  unknown: 'No timing check is recorded.',
}

const REASON_TEXT: Record<SubtitleEvidenceReason, string> = {
  no_record: 'The subtitle manager has no record for this exact subtitle file.',
  changed: 'The video or subtitle changed after it was checked.',
  reported: 'A problem was reported for this subtitle and it awaits a new check.',
  catalogue_unavailable: 'Subtitle check records are unavailable right now.',
  caption_unreadable: 'This subtitle file could not be checked right now.',
}

/** True for tags such as `pt-PT` whose region the audio comparison cannot establish. */
const regional = (language: string) => /^[a-z]{2,3}-/i.test(language)

/**
 * Viewer-facing explanation. Plain language, no implementation details, and
 * never a claim of full or regional verification.
 */
export function subtitleEvidenceText(evidence: SubtitleEvidence, language: string) {
  const parts: string[] = []
  switch (evidence.status) {
    case 'sampled':
      parts.push(
        'Words and timing matched the audio in a few short samples. Not every line was checked.',
      )
      break
    case 'timing_only':
      parts.push('Only the timing was checked; the words were not compared with the audio.')
      parts.push(TIMING_TEXT[evidence.timing])
      break
    case 'translated_unverified':
      parts.push('This is a translation. Its words were not checked against the audio.')
      if (evidence.timing !== 'unknown') parts.push(TIMING_TEXT[evidence.timing])
      break
    case 'unverified':
      parts.push('No word or timing check is recorded for this subtitle.')
      break
    case 'unavailable':
      parts.push(REASON_TEXT[evidence.reason ?? 'no_record'])
      break
  }
  if (evidence.status !== 'unavailable' && regional(language))
    parts.push('Regional spelling and vocabulary were not checked.')
  return parts.join(' ')
}

/** Strict parser for untrusted responses. Invalid entries are dropped. */
export function parseSubtitleEvidence(value: unknown): Map<string, SubtitleEvidence> {
  const result = new Map<string, SubtitleEvidence>()
  if (!value || typeof value !== 'object') return result
  const list = value as Partial<SubtitleEvidenceList>
  if (list.enabled !== true || !Array.isArray(list.captions)) return result
  for (const entry of list.captions.slice(0, 64)) {
    if (!entry || typeof entry !== 'object') continue
    const { captionId, status, timing, reason } = entry as SubtitleEvidence
    if (typeof captionId !== 'string' || !captionId || captionId.length > 100) continue
    if (!SUBTITLE_EVIDENCE_STATUSES.includes(status)) continue
    if (!SUBTITLE_EVIDENCE_TIMINGS.includes(timing)) continue
    if (status === 'unavailable' ? !SUBTITLE_EVIDENCE_REASONS.includes(reason!) : reason !== null)
      continue
    result.set(captionId, { captionId, status, timing, reason: reason ?? null })
  }
  return result
}

/** Option label with a short evidence suffix; unchanged without evidence. */
export function subtitleChoiceLabel(label: string, evidence: SubtitleEvidence | undefined) {
  return evidence ? `${label} · ${SUBTITLE_EVIDENCE_BADGES[evidence.status]}` : label
}
