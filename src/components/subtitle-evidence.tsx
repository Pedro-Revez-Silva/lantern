import { useQuery } from '@tanstack/react-query'
import { Info } from 'lucide-react'
import { useApp } from '../lib/client'
import {
  SUBTITLE_EVIDENCE_BADGES,
  parseSubtitleEvidence,
  subtitleEvidencePath,
  subtitleEvidenceText,
  type SubtitleEvidence,
} from '../lib/subtitle-evidence'

const EMPTY = new Map<string, SubtitleEvidence>()

/**
 * Evidence for the sidecar captions of the file that is actually playing.
 * Advisory only: failures, a disabled catalogue or a missing file yield an
 * empty map, and nothing here changes caption selection or playback.
 */
export function useSubtitleEvidence(
  titleId: string,
  episodeId: string | null,
  fileId: string | null | undefined,
): Map<string, SubtitleEvidence> {
  const app = useApp()
  const path = fileId ? subtitleEvidencePath(titleId, episodeId, fileId) : null
  const query = useQuery({
    queryKey: ['subtitle-evidence', app.profile?.id, path],
    queryFn: async () => parseSubtitleEvidence(await app.request<unknown>(path!)),
    enabled: !!path && !!app.profile && !app.needsPicker,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  })
  return query.data ?? EMPTY
}

/**
 * Plain-language note for the selected caption, shown beside the subtitle
 * choice. Renders nothing for "off", embedded tracks or absent evidence.
 */
export function SubtitleEvidenceNote({
  evidence,
  captionId,
  language,
}: {
  evidence: Map<string, SubtitleEvidence>
  captionId: string | null | undefined
  language: string
}) {
  const entry = captionId ? evidence.get(captionId) : undefined
  if (!entry) return null
  return (
    <p className="field-hint" role="note" data-evidence={entry.status}>
      <Info size={14} aria-hidden="true" />{' '}
      <strong>{SUBTITLE_EVIDENCE_BADGES[entry.status]}</strong>
      {' · '}
      {subtitleEvidenceText(entry, language)}
    </p>
  )
}
