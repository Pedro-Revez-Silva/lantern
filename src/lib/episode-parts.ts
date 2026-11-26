/**
 * Reviewed multipart episodes (docs/episode-parts.md).
 *
 * Two to eight existing, ordinarily scanned whole files that are all bound to
 * ONE native episode are explicitly ordered by a native administrator and
 * registered as one immutable `parts` source. The member files keep every
 * catalogue row, path, byte, observation and label; membership is an overlay.
 * After registration a member is never a whole-file version, raw stream or
 * sidecar of its own: the complete episode plays only as one bounded Auto
 * session on one episode clock with one source-specific progress grant.
 *
 * Lantern never infers the order, the episode or the track mapping from a
 * filename, a running time or a track index. No DTO here carries a path.
 */

/** Wire contract of a multipart source. Clients send it on every start. */
export const PARTS_CONTRACT = 1 as const
/** Timeline marker a multipart session echoes; never `episode-relative`. */
export const PARTS_TIMELINE = 'episode-parts' as const

export const PARTS_LIMITS = {
  minMembers: 2,
  maxMembers: 8,
  /** A review stays confirmable this long. */
  reviewMinutes: 10,
  /** A confirmed review answers repeated confirmation requests this long. */
  replayHours: 24,
  /** Pending reviews per administrator profile. */
  pendingPerProfile: 8,
  /** Logical audio tracks and captions of one multipart episode. */
  maxAudio: 8,
  maxCaptions: 16,
} as const

export const partsVersionKey = (partsId: string) => `parts:${partsId}`

/** Shown on web and TV; also enforced by the server. */
export const PARTS_MODE_REASON =
  'This episode is joined from separate files and plays in Auto only: Original and Remux would open just one file.'
export const PARTS_UNSUPPORTED_CLIENT =
  'This episode is joined from separate files, which this server or app version cannot play as one episode.'
export const PARTS_DIRECT_KEEP_NOTICE =
  'Keeping this file protects only this file. To keep the whole joined episode, keep the episode or the series.'

/** Path-free qualifier shown beside a multipart version name. */
export function partsLabel(count: number) {
  return `One episode joined from ${count} files`
}

/** One reviewed member of a multipart session or version, on the episode clock. */
export type PartsMemberClock = {
  ordinal: number
  /** Episode-clock start and length (seconds). A join belongs to the next member. */
  start: number
  duration: number
}
/** Version DTO facts of a multipart source (MediaVersion.parts). */
export type PartsVersionFacts = {
  contract: typeof PARTS_CONTRACT
  count: number
  /** Opaque digest of the immutable membership and timeline. */
  digest: string
}
/** Session DTO facts (PlaybackSession.parts); clients check them before opening media. */
export type PartsSessionFacts = PartsVersionFacts & { members: PartsMemberClock[] }

// --------------------------------------------------------- administration

export type PartsTrackFact = {
  /** Stream index inside this member file (for the explicit mapping). */
  index: number
  kind: 'audio' | 'text' | 'bitmap'
  codec: string
  language: string
  label: string
  channels?: number | null
  /** Bitmap format, or null for audio/text. */
  format?: 'pgs' | 'dvd' | 'dvb' | null
  /** Why this track cannot be mapped, or null. */
  unavailable: string | null
}
export type PartsSidecarFact = { id: string; language: string; label: string }

/** Measured facts of one candidate member (no path, no physical identity). */
export type PartsMemberFacts = {
  fileId: string
  /** 1-based catalogue order among this episode's files (stable rowid order). */
  catalogueOrder: number
  label: string | null
  libraryName: string | null
  container: string
  sizeBytes: number | null
  /** Exact whole-file Auto duration, including a retained audio lead/tail. */
  duration: number
  width: number
  height: number
  frameRate: string
  codec: string
  audio: PartsTrackFact[]
  captions: PartsTrackFact[]
  sidecars: PartsSidecarFact[]
  retained: {
    observations: number
    scanned: boolean
    numbering: number
    downloads: number
    label: string | null
    labelEvents: number
  }
}

export type PartsCandidate = {
  fileId: string
  catalogueOrder: number
  label: string | null
  duration: number
  resolution: string | null
  container: string
  /** Null when eligible; otherwise one aggregate, profile-free reason. */
  refusal: string | null
}
export type PartsCandidates = {
  titleId: string
  titleName: string
  episodeId: string
  episodeName: string
  season: number
  number: number
  candidates: PartsCandidate[]
  /** Episode-level refusal (history, playback, owners, registration), or null. */
  refusal: string | null
  registered: PartsRegistration | null
}

/** Explicit audio choice for one logical track: one stream per member, or null for silence. */
export type PartsAudioMapping = { members: (number | null)[] }
export type PartsCaptionRef =
  | { kind: 'text'; index: number }
  | { kind: 'sidecar'; id: string }
  | { kind: 'bitmap'; index: number }
/** Explicit caption choice: one reference per member, or null where this caption has nothing. */
export type PartsCaptionMapping = { members: (PartsCaptionRef | null)[] }

export type PartsReviewInput = {
  titleId: string
  episodeId: string
  fileIds: string[]
  audio: PartsAudioMapping[]
  captions: PartsCaptionMapping[]
}

export type PartsReviewTrack = {
  ordinal: number
  label: string
  language: string
  /** Per member: what plays (`Track 2 · ENG · aac`), or `Silence`/`Nothing`. */
  members: string[]
  kind: 'audio' | 'text' | 'bitmap'
}
export type PartsReview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  title: { id: string; name: string }
  episode: { id: string; season: number; number: number; name: string }
  members: (PartsMemberFacts & { ordinal: number; start: number; end: number })[]
  /** Episode clock: total and the join instants (each belongs to the next file). */
  duration: number
  joins: number[]
  audio: PartsReviewTrack[]
  captions: PartsReviewTrack[]
  /** Exact output normalisation (geometry, cadence) or an empty list when none. */
  normalization: string[]
  /** What stays exactly as it is. */
  retained: string[]
  consequences: string[]
}

export type PartsRegistration = {
  partsId: string
  at: number
  count: number
  duration: number
  available: boolean
  members: { ordinal: number; fileId: string; label: string | null }[]
}
export type PartsReceipt = PartsRegistration & { replayed: boolean; reviewId: string }
export type PartsReviewState =
  | { state: 'pending'; review: PartsReview }
  | { state: 'confirmed'; receipt: PartsReceipt }
  | { state: 'expired' | 'cancelled' }

// ------------------------------------------------------------- clients

/** Start fields of a joined episode: the contract is always sent explicitly. */
export const partsStartRequest = (partsId: string) => ({ partsId, partsContract: PARTS_CONTRACT })

/**
 * Why a version's joined-episode offer cannot be opened (null when it can).
 * An omitted, unknown or malformed offer is never treated as a whole file.
 */
export function partsOfferProblem(version: {
  sourceKind?: string
  partsId?: string | null
  versionKey?: string
  parts?: Partial<PartsVersionFacts> | null
  allowedModes?: string[]
}) {
  const p = version.parts
  if (
    version.sourceKind !== 'parts' ||
    typeof version.partsId !== 'string' ||
    !/^[a-f0-9]{32}$/.test(version.partsId) ||
    version.versionKey !== partsVersionKey(version.partsId) ||
    !p ||
    p.contract !== PARTS_CONTRACT ||
    !Number.isInteger(p.count) ||
    p.count! < PARTS_LIMITS.minMembers ||
    p.count! > PARTS_LIMITS.maxMembers ||
    typeof p.digest !== 'string' ||
    !/^[a-f0-9]{8,64}$/.test(p.digest) ||
    JSON.stringify(version.allowedModes) !== JSON.stringify(['auto'])
  )
    return PARTS_UNSUPPORTED_CLIENT
  return null
}

/**
 * Whether a started session is exactly the requested joined episode (or,
 * when none was requested, exactly not one). Checked before ownership,
 * capability checks, caption tracks or any media URL are used.
 */
export function partsEchoProblem(
  requested: { partsId: string; versionKey: string; count: number; digest: string } | null,
  data: {
    sourceKind?: string
    partsId?: string
    versionKey?: string
    timeline?: string
    mode: string
    startTime: number
    duration: number
    progressGrant?: string
    allowedModes?: string[]
    parts?: Partial<PartsSessionFacts> | null
  },
) {
  const refused = 'The server did not open this exact joined episode. Reopen playback.'
  if (!requested)
    return data.partsId == null &&
      data.sourceKind !== 'parts' &&
      data.timeline !== PARTS_TIMELINE &&
      data.parts == null
      ? null
      : refused
  const p = data.parts
  if (
    data.sourceKind !== 'parts' ||
    data.partsId !== requested.partsId ||
    data.versionKey !== requested.versionKey ||
    data.timeline !== PARTS_TIMELINE ||
    data.mode !== 'adaptive' ||
    data.startTime !== 0 ||
    JSON.stringify(data.allowedModes) !== JSON.stringify(['auto']) ||
    !Number.isFinite(data.duration) ||
    data.duration <= 0 ||
    !/^[a-f0-9]{48}$/.test(data.progressGrant ?? '') ||
    !p ||
    p.contract !== PARTS_CONTRACT ||
    p.count !== requested.count ||
    p.digest !== requested.digest ||
    !Array.isArray(p.members) ||
    p.members.length !== requested.count
  )
    return refused
  let at = 0
  for (const [i, m] of p.members.entries()) {
    if (
      !m ||
      m.ordinal !== i + 1 ||
      !Number.isFinite(m.start) ||
      !Number.isFinite(m.duration) ||
      m.duration <= 0 ||
      Math.abs(m.start - at) > 0.001
    )
      return refused
    at = m.start + m.duration
  }
  return Math.abs(at - data.duration) > 0.001 ? refused : null
}
/** Whole-file caption checks never describe a joined episode's tracks. */
export const PARTS_EVIDENCE_NOTICE =
  'Caption checks are not available for episodes joined from separate files. Each file’s own checks do not describe the joined captions.'
