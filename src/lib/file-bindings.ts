/**
 * Shared contract for reviewed single-file binding correction.
 *
 * A native server administrator rebinds ONE present, authorized physical file
 * to an existing catalogue title and, for a series, one exact existing episode
 * of that title. Only the file's catalogue binding changes: bytes, file id,
 * sidecars, library, labels, progress, history, requests and acquisition proof
 * stay as they are. See docs/file-bindings.md.
 */
import type { MediaEdition } from './media-versions'

export const FILE_BINDING_LIMITS = {
  /** How long a review stays confirmable. */
  previewMinutes: 10,
  /** How long a confirmed review answers a repeated confirmation. */
  replayHours: 24,
  noteLength: 200,
  searchLength: 100,
  searchResults: 20,
  historyEntries: 20,
} as const

export type FileBindingKind = 'movie' | 'series'

/** One catalogue item: a movie, or one episode of a series. */
export type FileBindingItem = {
  titleId: string
  titleName: string
  kind: FileBindingKind
  episodeId: string | null
  season: number | null
  number: number | null
  episodeName: string | null
}

/** Why a file of this title cannot be corrected now. Never a path. */
export type FileBindingUnavailable =
  | 'missing'
  | 'outside-library'
  | 'library-offline'
  | 'not-regular'
  | 'origin'
  | 'duplicate'
  /** A registered combined episode source or a link to one (never corrected as one file). */
  | 'combined'
  /** One reviewed part of a joined episode or a link to one (docs/episode-parts.md). */
  | 'parts'

export type FileBindingHistoryEntry = {
  id: string
  action: 'correct' | 'carry'
  revision: number
  at: number
  /** The confirming administrator's profile name; null when that profile is gone. */
  actorName: string | null
  /** Null when the item is not visible to this profile or no longer exists. */
  from: FileBindingItem | null
  to: FileBindingItem | null
  note: string | null
}

export type FileBindingFile = {
  fileId: string
  available: boolean
  unavailable: FileBindingUnavailable | null
  current: FileBindingItem
  /** 0 until the first reviewed correction. */
  revision: number
  displayName: string
  label: string | null
  edition: MediaEdition | null
  duration: number
  resolution: string | null
  container: string
  sizeBytes: number | null
  origin: 'library' | 'download' | 'demo' | 'other'
  libraryName: string | null
  sidecarSubtitles: number
  history: FileBindingHistoryEntry[]
}

export type FileBindingSources = {
  titleId: string
  titleName: string
  kind: FileBindingKind
  files: FileBindingFile[]
}

export type FileBindingTargetTitle = {
  id: string
  name: string
  kind: FileBindingKind
  year: number
  knownEpisodes: number
}

export type FileBindingTargetEpisode = {
  id: string
  season: number
  number: number
  name: string
  /** Present, readable versions already bound to this episode. */
  versions: number
}
export type FileBindingTargetSeason = {
  number: number
  name: string
  /** Episodes the provider says exist; may exceed the known list until loaded. */
  episodeCount: number
  loaded: boolean
  episodes: FileBindingTargetEpisode[]
}
export type FileBindingTarget = {
  title: FileBindingTargetTitle
  /** Movie: the single item. Series: every known episode, by season. */
  versions: number
  seasons: FileBindingTargetSeason[]
}

export type FileBindingChange =
  'same-title-episode' | 'cross-title' | 'movie-to-series' | 'series-to-movie'

export type FileBindingEffects = {
  source: {
    /** Present, readable versions of the current item before and after. */
    versionsBefore: number
    versionsAfter: number
    itemUnavailableAfter: boolean
    titleUnavailableAfter: boolean
    /** Another remaining file becomes the item's default version. */
    defaultChanges: boolean
    activeRequests: number
  }
  target: {
    versionsBefore: number
    versionsAfter: number
    itemAvailableAfter: boolean
    /** The corrected file sorts first and becomes the target's default version. */
    becomesDefault: boolean
    activeRequests: number
  }
  retained: {
    /** The reviewed version label stays on the physical file. */
    label: string | null
    labelRevision: number
    sidecarSubtitles: number
    /** The original numbering/source snapshot is kept unchanged as history. */
    episodeSourceEvidence: boolean
    /** Original download import proof rows kept unchanged. */
    downloadImports: number
  }
}

export type FileBindingPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  fileId: string
  baseRevision: number
  change: FileBindingChange
  file: Pick<
    FileBindingFile,
    'displayName' | 'duration' | 'resolution' | 'container' | 'sizeBytes' | 'origin' | 'libraryName'
  >
  from: FileBindingItem
  to: FileBindingItem
  note: string | null
  effects: FileBindingEffects
}

export type FileBindingReceipt = {
  correctionId: string
  fileId: string
  /** The revision this review produced. */
  revision: number
  /** True when this review had already been confirmed; nothing changed now. */
  replayed: boolean
  at: number
  from: FileBindingItem | null
  to: FileBindingItem | null
  /** The file's binding now, which may differ if a later correction followed. */
  current: {
    revision: number
    /** Null when the current item is not visible to this profile. */
    item: FileBindingItem | null
    superseded: boolean
  }
}

export type FileBindingPreviewInput = {
  fileId: string
  expectedRevision: number
  targetTitleId: string
  targetEpisodeId: string | null
  note?: string | null
}

export function bindingItemLabel(item: FileBindingItem | null) {
  if (!item) return 'An item not available to this profile'
  if (item.kind === 'movie' || !item.episodeId) return item.titleName
  return `${item.titleName} · S${item.season} · E${item.number}${item.episodeName ? ` — ${item.episodeName}` : ''}`
}
