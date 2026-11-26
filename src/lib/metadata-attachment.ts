/**
 * Shared, browser-safe contract for the reviewed attachment of TMDB series
 * identity and episode metadata to ONE previously local series.
 * See docs/metadata-attachment.md.
 *
 * Native episode ids, seasons, numbers, files and personal state never change.
 * Each provider episode is explicitly linked to one exact existing native
 * episode or deliberately left unlinked; nothing is guessed or preselected,
 * provider numbering never renumbers or creates native episodes, and an
 * unlinked provider episode never means "the native episode with the same
 * numbers".
 */

export const METADATA_ATTACHMENT_LIMITS = {
  /** How long a reviewed attachment stays confirmable. */
  previewMinutes: 10,
  /** How long a confirmed review answers a repeated confirmation. */
  replayHours: 24,
  /** Provider seasons (including specials) one review may cover. */
  seasons: 40,
  /** Provider episodes per season. */
  episodesPerSeason: 300,
  /** Provider episodes in one review. */
  providerEpisodes: 1500,
  /** Native episodes of the local series. */
  nativeEpisodes: 1500,
  evidenceMin: 5,
  evidenceMax: 2000,
  /** Largest preview request body, in bytes. */
  bodyBytes: 196608,
  /** Extension generations listed in a summary (newest kept; the total is always reported). */
  generationHistory: 20,
} as const

export type ProviderEpisodeFact = { number: number; name: string; airDate: string | null }
export type ProviderSeasonFact = {
  number: number
  name: string
  episodes: ProviderEpisodeFact[]
}
/** Bounded, read-only provider facts. Fetching them writes nothing. */
export type ProviderSeriesFacts = {
  providerId: number
  /** Binds a later review to exactly these facts. */
  providerDigest: string
  name: string
  originalName: string
  year: number
  originalLanguage: string
  certification: { label: string | null; country: string }
  overview: string
  genres: string[]
  seasons: ProviderSeasonFact[]
  episodeCount: number
}

export type NativeEpisodeFact = {
  id: string
  season: number
  number: number
  name: string
  hasFile: boolean
}
export type AttachmentLink = {
  providerSeason: number
  providerEpisode: number
  providerName: string
  /** Null: deliberately left unlinked. */
  episodeId: string | null
}
/** A decision made by a later reviewed extension (generation 1 and later). */
export type AttachmentExtensionLink = AttachmentLink & { generation: number }
export type AttachmentGeneration = {
  generation: number
  changeId: string
  at: number
  actorName: string | null
  evidence: string
  linked: number
  unlinked: number
  /** Newly linked native episodes whose name changed to the reviewed provider name. */
  renamed: number
  /** This extension recorded the reviewed provider-id baseline of the original decisions. */
  baselined: boolean
}
/**
 * The original attachment combined with every later reviewed extension. The
 * record's own `linked`, `unlinked` and `links` keep describing the original
 * attachment only.
 */
export type AttachmentEffective = {
  /** Binds an extension review to exactly this chain of reviewed generations. */
  revision: string
  /** Latest generation; 0 = the original attachment only. */
  generation: number
  generationCount: number
  /** Cumulative across every generation. */
  linked: number
  unlinked: number
  /** Native episodes linked by any generation; they cannot be chosen again. */
  usedEpisodeIds: string[]
  /** Decisions of extension generations only (the original ones are `links`). */
  extensionLinks: AttachmentExtensionLink[]
  /** Newest `generationHistory` generations, oldest first. */
  generations: AttachmentGeneration[]
  /** The original decisions have no recorded provider episode ids and no reviewed baseline yet. */
  baselineRequired: boolean
  /** Whether new provider episodes can be reviewed now (no provider contact needed to know). */
  extendable: boolean
  reason: string | null
}
export type AttachmentRecord = {
  changeId: string
  providerId: number
  providerName: string
  at: number
  actorName: string | null
  evidence: string
  linked: number
  unlinked: number
  links: AttachmentLink[]
  /** Present whenever the title is attached. */
  effective?: AttachmentEffective
}
export type AttachmentContext = {
  titleId: string
  titleName: string
  configured: boolean
  /** Whether a reviewed attachment can be prepared now. */
  eligible: boolean
  reason: string | null
  /** Binds a review to the native episode list as shown. */
  nativeRevision: string
  episodes: NativeEpisodeFact[]
  attachment: AttachmentRecord | null
}

export type AttachmentPreviewRequest = {
  providerId: number
  providerDigest: string
  nativeRevision: string
  links: { season: number; episode: number; episodeId: string }[]
  unlinked: { season: number; episode: number }[]
  evidence: string
}

export type AttachmentArtwork = {
  /** Opaque reference identity (not an image checksum), including private/unsupported addresses. */
  identity: string
  /** Public image only: never a private filesystem or provider API address. */
  previewUrl: string | null
}
type TitleFacts = {
  providerId: number | null
  name: string
  year: number
  overview: string
  genres: string[]
  ageRating: number | null
  artwork: boolean
  poster: AttachmentArtwork | null
  backdrop: AttachmentArtwork | null
  imdb: string | null
  originalLanguage: string
}
export type AttachmentPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  titleId: string
  provider: {
    id: number
    name: string
    originalName: string
    year: number
    certification: { label: string | null; country: string }
  }
  before: TitleFacts
  after: TitleFacts
  links: {
    providerSeason: number
    providerEpisode: number
    providerName: string
    episode: { id: string; season: number; number: number; nameBefore: string; nameAfter: string }
  }[]
  unlinked: { providerSeason: number; providerEpisode: number; providerName: string }[]
  nativeOnly: { id: string; season: number; number: number; name: string }[]
  effects: {
    /** Provider season loading and summaries stay off for this series. */
    seasonLoadingPaused: true
    /** New files for unknown episodes need a reviewed library numbering rule. */
    libraryRuleNeeded: boolean
    pendingDownloads: number
    activeRequests: number
    filesKept: number
  }
  evidence: string
}
export type AttachmentReceipt = {
  changeId: string
  replayed: boolean
  at: number
  titleId: string
  providerId: number
  providerName: string
  linked: number
  unlinked: number
  current: {
    /** The provider identity stored for this title now, if any. */
    providerId: number | null
    attached: boolean
    superseded: boolean
    /** Reviewed extensions confirmed after this attachment (never rewrites the counts above). */
    extensions?: number
    /** Cumulative decisions stored now, across every generation. */
    linked?: number
    unlinked?: number
  }
}

// ------------------------------------------------------------------ extensions
// docs/metadata-attachment-extensions.md

/** An earlier decision (any generation) shown next to the provider's current listing. */
export type ExtensionPriorFact = {
  season: number
  episode: number
  generation: number
  /** Provider name as reviewed then. */
  savedName: string
  /** Null: deliberately left unlinked; immutable either way. */
  episodeId: string | null
  /** Stable id recorded with the decision or by the reviewed baseline; null = not recorded yet. */
  recordedId: number | null
  current: { providerEpisodeId: number; name: string; airDate: string | null }
  /** This decision is part of the explicit baseline recheck of this review. */
  needsBaseline: boolean
}
export type ExtensionCandidateFact = {
  season: number
  episode: number
  providerEpisodeId: number
  name: string
  airDate: string | null
}
/** Current provider facts for the attached identity. Fetching them writes nothing. */
export type ExtensionFacts = {
  providerId: number
  providerDigest: string
  /** The effective revision these facts were compared with. */
  revision: string
  name: string
  episodeCount: number
  baselineRequired: boolean
  prior: ExtensionPriorFact[]
  /** Provider coordinates without any earlier decision. */
  candidates: ExtensionCandidateFact[]
}
export type ExtensionPreviewRequest = {
  providerDigest: string
  nativeRevision: string
  revision: string
  baselineChecked: boolean
  links: { season: number; episode: number; providerEpisodeId: number; episodeId: string }[]
  unlinked: { season: number; episode: number; providerEpisodeId: number }[]
  evidence: string
}
export type ExtensionPreview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  titleId: string
  /** The generation this review would create. */
  generation: number
  revision: string
  provider: { id: number; name: string }
  baseline: {
    required: boolean
    count: number
    linked: number
    unlinked: number
  }
  links: {
    providerSeason: number
    providerEpisode: number
    providerEpisodeId: number
    providerName: string
    episode: { id: string; season: number; number: number; nameBefore: string; nameAfter: string }
  }[]
  unlinked: {
    providerSeason: number
    providerEpisode: number
    providerEpisodeId: number
    providerName: string
  }[]
  /** Provider coordinates neither linked nor unlinked now; they stay unreviewed. */
  deferred: number
  /** Earlier decisions, kept unchanged. */
  kept: { linked: number; unlinked: number }
  /** After confirmation, across every generation. */
  cumulative: { linked: number; unlinked: number }
  effects: { filesKept: number; activeRequests: number }
  evidence: string
}
export type ExtensionReceipt = {
  changeId: string
  replayed: boolean
  at: number
  titleId: string
  providerId: number
  generation: number
  linked: number
  unlinked: number
  renamed: number
  baselined: boolean
  current: {
    revision: string
    generation: number
    linked: number
    unlinked: number
    attached: boolean
    /** A later generation or identity change followed this extension. */
    superseded: boolean
  }
}

/** Case/width-insensitive search key. */
export const searchText = (value: string) =>
  value.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
/** One bounded page of a list; out-of-range pages clamp to the last page. */
export function pageOf<T>(values: T[], requested: number, size: number) {
  const pages = Math.max(1, Math.ceil(values.length / size))
  const index = Math.min(Math.max(0, requested), pages - 1)
  return { rows: values.slice(index * size, (index + 1) * size), index, pages }
}

export function providerEpisodeLabel(season: number, episode: number) {
  return season === 0 ? `Special ${episode}` : `S${season} E${episode}`
}
