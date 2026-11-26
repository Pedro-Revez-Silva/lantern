/**
 * Shared types and limits for metadata sources management
 * (docs/metadata-sources.md): the existing direct TMDB connection and a
 * separate, read-only Jellyfin metadata/artwork import. Nothing here carries a
 * credential, a configured URL or a filesystem path.
 */
export const METADATA_SOURCES_PATH = 'manage/metadata-sources'

export const METADATA_SOURCES_LIMITS = {
  /** Jellyfin items per movie review batch. */
  movieBatch: 50,
  /** Jellyfin series per review batch (each needs its episode files). */
  seriesBatch: 20,
  /** Jellyfin episodes read per series to attest its native series. */
  seriesEpisodes: 2000,
  /** Matching native episode files whose identity is re-verified per series. */
  verifiedEpisodeFiles: 8,
  /** Review lifetime. */
  reviewMinutes: 15,
  /** One downloaded image. */
  imageBytes: 4 * 1048576,
  /** Image dimension bounds (each side) and area. */
  imageMinSide: 16,
  imageMaxSide: 8192,
  imageMaxPixels: 40_000_000,
  /** All imported artwork kept by Lantern. */
  storeBytes: 2 * 1024 * 1048576,
} as const

export type MetadataSourceKind = 'movie' | 'series'
export type MetadataSourceField = 'artwork' | 'details' | 'identity'
export type ArtworkSlot = 'poster' | 'backdrop'

export type SourceCheck = {
  ok: boolean
  at: number
  message: string
  /** Jellyfin only: the server's own display name and version. */
  server?: { name: string; version: string } | null
}

export type MetadataSourceLibrary = {
  id: string
  name: string
  kind: 'movies' | 'series' | 'mixed'
  online: boolean
  /** Confirmed batches under the current configuration, newest first. */
  batches: {
    kind: MetadataSourceKind
    start: number
    count: number
    total: number
    applied: number
    at: number
  }[]
}

export type MetadataSourcesStatus = {
  tmdb: {
    configured: boolean
    language: string
    country: string
    check: SourceCheck | null
  }
  jellyfin: {
    configured: boolean
    /** A safe configuration problem; the import is unavailable while set. */
    problem: string | null
    check: SourceCheck | null
    libraries: MetadataSourceLibrary[]
  }
  /** This profile's review that may still be confirmed. */
  pending: { id: string; digest: string; expiresAt: number } | null
  recent: {
    id: string
    at: number
    titleId: string
    titleName: string
    fields: string[]
  }[]
}

export type BrowseItem = {
  ref: string
  name: string
  year: number | null
  hasPoster: boolean
  hasBackdrop: boolean
  /** `catalogued`: its file maps to a present Lantern file; else why not. */
  match: 'catalogued' | 'not-catalogued' | 'outside' | 'no-path'
  titleName: string | null
}
export type BrowsePage = {
  library: string
  kind: MetadataSourceKind
  start: number
  total: number
  items: BrowseItem[]
}

export type ItemState = 'ready' | 'current' | 'unmatched' | 'changed' | 'conflict' | 'unavailable'
export const ITEM_STATES: readonly ItemState[] = [
  'ready',
  'current',
  'unmatched',
  'changed',
  'conflict',
  'unavailable',
]
export type ArtState = 'new' | 'same' | 'none' | 'unavailable' | 'skipped'
export const ART_STATES: readonly ArtState[] = ['new', 'same', 'none', 'unavailable', 'skipped']
export type IdentityState = 'new' | 'recorded' | 'linked' | 'missing'
export type ReviewIdentity = {
  kind: MetadataSourceKind
  provider: 'tmdb'
  providerId: number | null
  state: IdentityState
}
export const identityStateText: Record<IdentityState, string> = {
  new: 'Will be recorded as this title’s TMDB identity',
  recorded: 'Already recorded from this Jellyfin item',
  linked: 'Already linked to this TMDB title in Lantern',
  missing: 'Jellyfin reports no TMDB id; nothing is recorded',
}
export type FieldChange = {
  field: 'name' | 'year' | 'overview' | 'genres'
  before: string
  after: string
}
export type ReviewItem = {
  ref: string
  sourceName: string
  sourceYear: number | null
  state: ItemState
  reason: string | null
  title: { id: string; name: string; year: number } | null
  changes: FieldChange[]
  /** Fields deliberately kept, with the reason shown to the administrator. */
  kept: string[]
  /** Native files that attest this match (series: episode files). */
  files: number
  /** Series: Jellyfin episodes without a catalogued Lantern file. */
  otherEpisodes: number
  artwork: Record<ArtworkSlot, { state: ArtState; preview: string | null; current: string }>
  identity: ReviewIdentity | null
}
export type ReviewState =
  'pending' | 'confirmed' | 'expired' | 'discarded' | 'superseded' | 'restored'
export const REVIEW_STATES: readonly ReviewState[] = [
  'pending',
  'confirmed',
  'expired',
  'discarded',
  'superseded',
  'restored',
]
export type ImportReceipt = {
  reviewId: string
  digest: string
  at: number
  titles: number
  posters: number
  backdrops: number
  details: number
  identities?: number
  /** True when this answer replays an earlier confirmation. */
  duplicate: boolean
}
export type MetadataSourceReview = {
  id: string
  digest: string
  state: ReviewState
  library: { id: string; name: string }
  kind: MetadataSourceKind
  start: number
  total: number
  fields: Record<MetadataSourceField, boolean>
  server: { name: string; version: string }
  createdAt: number
  expiresAt: number
  counts: { ready: number; current: number; refused: number }
  items: ReviewItem[]
  receipt: ImportReceipt | null
  canConfirm: boolean
}

export const artStateText: Record<ArtState, string> = {
  new: 'Will be imported',
  same: 'Already current',
  none: 'Jellyfin has none; current kept',
  unavailable: 'Could not be read from Jellyfin; current kept',
  skipped: 'Not part of this review',
}
export const itemStateText: Record<ItemState, string> = {
  ready: 'Ready',
  current: 'Already current',
  unmatched: 'No matching Lantern file',
  changed: 'Lantern file changed since the last scan',
  conflict: 'Conflicting match',
  unavailable: 'Unavailable',
}
