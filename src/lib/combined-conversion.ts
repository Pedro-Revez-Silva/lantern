/**
 * Reviewed conversion of an ALREADY CATALOGUED whole episode file into two to
 * eight immutable reviewed episode ranges (docs/existing-file-range-conversion.md).
 *
 * The file keeps its catalogue id, row, bytes, path, sidecars, version label
 * and every recorded provenance (catalogue observations, scan record, import
 * and numbering proof, file-binding corrections). Only its binding changes:
 * from one whole episode to the series container of the reviewed ranges, and
 * that change is recorded as an immutable before/after conversion record.
 * Conversion is offered only when neither the former episode nor any chosen
 * episode has history of any kind in any profile, so no existing history is
 * ever reassociated with a range.
 *
 * Shapes reuse the range registration DTOs (combined-episodes.ts); no DTO
 * carries a filesystem path.
 */
import type {
  CombinedCandidateFacts,
  CombinedPreview,
  CombinedReceipt,
} from './combined-episodes.ts'

/** The current whole-episode binding of the catalogue file being converted. */
export type CombinedConversionBinding = {
  titleId: string
  titleName: string
  episodeId: string
  season: number
  number: number
  episodeName: string
}
/** Retained provenance of the file, shown before and recorded by a conversion. */
export type CombinedConversionRetained = {
  /** Immutable catalogue identity observations of this file. */
  observations: number
  /** Whether the ordinary library scan record of this exact file exists. */
  scanned: boolean
  /** File-binding corrections recorded for this file (append-only audit). */
  corrections: number
  /** Import/numbering proof rows (`file_episode_sources`, coordinates). */
  numbering: number
  /** Download import records of this file. */
  downloads: number
  /** Sidecar caption rows of this file. */
  sidecars: number
  /** The file's version label, if any (kept and shown on every range). */
  label: string | null
}
export type CombinedConversionFacts = CombinedCandidateFacts & {
  fileId: string
  binding: CombinedConversionBinding
  retained: CombinedConversionRetained
}
export type CombinedConversionPreview = Omit<CombinedPreview, 'candidate'> & {
  candidate: CombinedConversionFacts
  conversion: {
    fileId: string
    before: CombinedConversionBinding
    /** The series container the file is bound to after confirmation (no episode). */
    after: { titleId: string; titleName: string }
    /** True when the former episode is one of the chosen episodes. */
    formerChosen: boolean
    retained: CombinedConversionRetained
  }
}
export type CombinedConversionReceipt = CombinedReceipt & {
  conversionId: string
  /** Null when the former title/episode is unavailable under current access. */
  before: CombinedConversionBinding | null
}
/** Read-only summary on a registration listing (`CombinedRegistration.conversion`). */
export type CombinedConversionSummary = {
  conversionId: string
  at: number
  from: { titleName: string; season: number | null; number: number | null; name: string | null }
}

/** Wording shared by the web panel and tests. */
export const CONVERSION_TEXT = {
  consequences: [
    'The file keeps its catalogue entry, bytes, location, sidecars and version label. It is not moved, copied, renamed, probed again or rescanned.',
    'It stops being a whole-episode version: it will only ever play as the reviewed ranges, in Auto. Original and Remux would expose the whole file and stay refused.',
    'Its catalogue observations, scan record, import and numbering proof and binding corrections are kept unchanged. The conversion is recorded permanently next to them; it cannot be edited or undone.',
    'Nobody has watched the former episode or any chosen episode, so no history, position or import is moved to a range. Each range starts with its own empty history.',
    'If the former episode has no other file it becomes unavailable. Automatic acquisition, if enabled, may react to that under its existing rules.',
  ],
} as const
