/**
 * Reviewed import of one completed combined-episode download file
 * (docs/combined-download-review.md). DTOs and shared wording only.
 *
 * A native server administrator reviews ONE exact completed file of ONE
 * tracked ordinary series download: two to eight explicitly chosen native
 * episodes of that download's title and season scope, each with source-clock
 * cuts. Confirmation imports exactly that file as immutable reviewed episode
 * ranges (docs/combined-episode-segments.md). A review never applies to
 * another file or download, and nothing is inferred from filenames, chapters
 * or running time. No DTO carries a filesystem path, device or inode.
 */
import type {
  CombinedAudioTrack,
  CombinedEpisodeRef,
  CombinedExcludedPart,
  CombinedReceipt,
  CombinedReviewedRange,
} from './combined-episodes.ts'

export const COMBINED_DOWNLOAD_PATH = 'manage/combined-downloads'
export const COMBINED_DOWNLOAD_LIMITS = {
  /** A candidate token and a review stay usable this long. */
  reviewMinutes: 10,
  minEvidence: 8,
  evidenceLength: 500,
} as const

export type CompletedDownloadJob = {
  id: string
  name: string
  files: { index: number; name: string; size: number }[]
}

export type CombinedDownloadFacts = {
  candidateId: string
  jobId: string
  fileIndex: number
  title: { id: string; name: string }
  /** The downloader's payload-relative name of this file (never a server path). */
  name: string
  sizeBytes: number
  /** Other files of the same payload; they are never changed by this import. */
  otherFiles: number
  duration: number
  frameRate: string
  frames: number
  width: number
  height: number
  videoCodec: string
  audio: CombinedAudioTrack[]
  /** `tags`: a stream language tag matches the acquisition policy; else evidence is required. */
  audioProof: 'tags' | 'evidence'
  textCaptions: number
  bitmapCaptions: number
  /** The download's reviewed native season scope (null: every season). */
  seasons: number[] | null
  /** Native episodes of this title inside that scope, in native order. */
  episodes: CombinedEpisodeRef[]
  torrent: { version: string; downloader: string }
  expiresAt: number
}
export type CombinedDownloadRangeInput = { episodeId: string; start: number; end: number }
export type CombinedDownloadReview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  jobId: string
  fileIndex: number
  title: { id: string; name: string }
  candidate: CombinedDownloadFacts
  ranges: CombinedReviewedRange[]
  excluded: CombinedExcludedPart[]
  captions: { text: number; bitmap: number }
  evidence: string
}
export type CombinedDownloadReceipt = CombinedReceipt & {
  importId: string
  /** Immutable receipt binding, retained after the staging review is pruned. */
  reviewId: string
  reviewDigest: string
  jobId: string
  fileIndex: number
  /** Current tracked download state after this import. */
  jobState: string | null
}
/**
 * Exact state of one review for the profile that created it. `pending` may
 * still be applied by an earlier confirmation; `confirmed` carries its receipt;
 * `expired` and `absent` were never applied and can no longer be.
 */
export type CombinedDownloadStatus = {
  id: string
  state: 'pending' | 'confirmed' | 'expired' | 'absent'
  receipt: CombinedDownloadReceipt | null
}

export const COMBINED_DOWNLOAD_TEXT = {
  consequences: [
    'Only this downloaded file is imported, and only as these reviewed ranges. The rest of the download is unchanged and still needs its own review.',
    'The downloaded file stays exactly where the downloader keeps it: it is not moved, copied, renamed or changed, and seeding continues under the downloader’s own rules.',
    'Each episode plays only its own range, with its own resume and history. Nothing before the first range, between ranges or after the last range is ever played.',
    'This cannot be edited or undone later, and no other download or file is mapped by it.',
  ],
  evidenceHint:
    'Describe how you identified these episodes, their audio and their boundaries (for example, an external player). Lantern checks exact frames, not what the content is.',
  captionNotice:
    'Embedded text captions are clipped to each episode. Their language and timing are not checked by Lantern.',
} as const
