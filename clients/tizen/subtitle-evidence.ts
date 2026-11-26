/**
 * Samsung/Tizen display helper for read-only subtitle evidence. Browser-safe.
 *
 * Advisory only: it never selects, hides or reorders a caption, never changes
 * exact-language matching, version resume or AVPlay track state, and every
 * failure (disabled catalogue, network, timeout, malformed response) yields an
 * empty map so playback continues exactly as before.
 */
import {
  parseSubtitleEvidence,
  subtitleChoiceLabel,
  subtitleEvidencePath,
  subtitleEvidenceText,
  SUBTITLE_EVIDENCE_BADGES,
  type SubtitleEvidence,
} from '../../src/lib/subtitle-evidence.ts'

export type SubtitleEvidenceMap = Map<string, SubtitleEvidence>

/**
 * Fetches evidence for the explicit playing file through the app's
 * authenticated `request` (device token + profile header). Resolves an empty
 * map on any failure or after `timeoutMs`.
 */
export async function loadTvSubtitleEvidence(
  request: (path: string) => Promise<unknown>,
  item: { titleId: string; episodeId: string | null; fileId: string | null | undefined },
  timeoutMs = 5000,
): Promise<SubtitleEvidenceMap> {
  if (!item.fileId) return new Map()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await Promise.race([
      request(subtitleEvidencePath(item.titleId, item.episodeId, item.fileId)),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
    return parseSubtitleEvidence(response)
  } catch {
    return new Map()
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Subtitle menu choices with a short evidence suffix. Ids and order are
 * preserved, so the existing selection by id and language is unaffected.
 */
export function tvSubtitleChoices(
  tracks: readonly { id: string; label: string }[],
  evidence: SubtitleEvidenceMap,
): { id: string; label: string }[] {
  return tracks.map((track) => ({
    id: track.id,
    label: subtitleChoiceLabel(track.label, evidence.get(track.id)),
  }))
}

/** One-line notice for the selected caption, or null (off/embedded/none). */
export function tvSubtitleEvidenceNotice(
  evidence: SubtitleEvidenceMap,
  captionId: string | null | undefined,
  language: string,
): string | null {
  const entry = captionId ? evidence.get(captionId) : undefined
  return entry
    ? `${SUBTITLE_EVIDENCE_BADGES[entry.status]}: ${subtitleEvidenceText(entry, language)}`
    : null
}
