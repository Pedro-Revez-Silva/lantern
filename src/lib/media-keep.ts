/** Permanent protection metadata. This does not schedule or delete media. */
export const MEDIA_KEEP_SCOPES = ['title', 'episode', 'file', 'recording'] as const
export type MediaKeepKind = (typeof MEDIA_KEEP_SCOPES)[number]
export type MediaKeepScope = { kind: MediaKeepKind; id: string }
export const MEDIA_KEEP_LIMITS = Object.freeze({ previewMs: 600000, note: 1000 })

export type MediaKeepTarget = MediaKeepScope & {
  name: string
  titleId: string | null
  episodeId: string | null
  episodeName: string | null
  season: number | null
  number: number | null
  /** Reviewed label only, never a filename. */
  versionLabel: string | null
  /** A file protection covers its whole source, including every reviewed range. */
  combined: boolean
}
export type MediaKeepStatus = {
  target: MediaKeepTarget
  kept: boolean
  effectiveKept: boolean
  protectedByAnotherScope: boolean
  revision: number
  changedAt: number | null
  changedByYou: boolean
}
export type MediaKeepReleasePreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  baseRevision: number
  status: MediaKeepStatus
  explanation: string
}
export type MediaKeepReceipt = {
  status: MediaKeepStatus
  changeId: string
  appliedRevision: number
  replayed: boolean
  superseded: boolean
}

export const MEDIA_KEEP_RELEASE_EXPLANATION =
  'Removing this protection does not remove media or viewing history. It may let a future, separately reviewed cleanup act on this scope and its recorded physical aliases. Other keep protections still apply. Unknown viewing history never proves inactivity.'
