import type { Playable } from './combined-episodes.ts'
import type { LibrarySource } from './library-sources.ts'
import type { GuideEpisodeLabel } from './guide-evidence.ts'
import type { RequestImportHold } from './seerr-migration.ts'
export type Profile = {
  id: string
  accountId: string
  accountName: string
  name: string
  avatar: string
  ageLimit: number | null
  canRequest: boolean
  canRecord: boolean
  locked: boolean
  isManager: boolean
}
export type Episode = {
  id: string
  name: string
  season: number
  number: number
  fileId: string | null
  /** Default valid playable (whole file or reviewed range); null when none. */
  playable?: Playable | null
  duration: number
  position: number
  completed: boolean
  subtitles: Title['subtitles']
}
export type Account = {
  id: string
  name: string
  username: string
  isAdmin: boolean
  canRequest: boolean
  canRecord: boolean
  ageLimit: number | null
}
export type ManagedProfile = Profile & {
  configuredAgeLimit: number | null
  configuredCanRequest: boolean
  configuredCanRecord: boolean
  disabled: boolean
}
export type DeviceSignIn = {
  id: string
  label: string
  current: boolean
  createdAt: number | null
  lastSeenAt: number | null
  expiresAt: number
}
export type HouseholdAccess = {
  account: Account
  profiles: ManagedProfile[]
  devices: DeviceSignIn[]
  events: {
    id: string
    kind: string
    subjectId: string | null
    at: number
    detail: Record<string, unknown>
  }[]
}
export type ManagedAccount = Account & {
  disabled: boolean
  requestLimit: number
  requiresApproval: boolean
  profiles: number
}
export type Season = { number: number; name: string; episodeCount: number; loaded: boolean }
export type TitleMetadata = {
  providerId: number
  originalName: string
  originalLanguage: string
  certification: string | null
  certificationCountry: string
  tagline: string
  status: string
  cast: { name: string; character: string }[]
  directors: string[]
  trailer: string | null
  refreshedAt: string
}
export type LibraryState = 'none' | 'partial' | 'complete'
export type DiscoveryItem = {
  providerId: number
  kind: 'movie' | 'series'
  name: string
  year: number
  overview: string
  poster: string
  titleId: string | null
  library?: LibraryState | null
  requested?: boolean
  backdrop?: string
}
export type PresentationPerson = { name: string; role: string; image: string }
export type PresentationSource = 'tmdb' | 'jellyfin'
export type TitlePresentation = {
  state: 'ready' | 'unidentified' | 'unavailable'
  source?: PresentationSource
  identity: {
    provider: 'tmdb'
    kind: 'movie' | 'series'
    providerId: number
    source: 'linked' | 'reviewed'
  } | null
  message: string
  facts: {
    overview: string
    tagline: string
    genres: string[]
    released: string
    lastAired: string
    runtime: number | null
    seasons: number | null
    episodes: number | null
    status: string
    originalName: string
    originalLanguage: string
    languages: string[]
    countries: string[]
    studios: string[]
    networks: string[]
    certification: string | null
    certificationCountry: string
    backdrop?: string
  } | null
  cast: PresentationPerson[]
  crew: PresentationPerson[]
  related: DiscoveryItem[]
}
export type SeasonPresentation = {
  state: 'ready' | 'unmapped' | 'unidentified' | 'unavailable'
  source?: PresentationSource
  episodes: {
    episodeId: string
    name: string
    overview: string
    still: string
    runtime: number | null
  }[]
}
export type Discovery = {
  configured: boolean
  page: number
  pages: number
  results: DiscoveryItem[]
  restricted: boolean
  unlinkedLibrary?: number
}
export type Title = {
  id: string
  name: string
  kind: 'movie' | 'series'
  year: number
  overview: string
  genres: string[]
  ageRating: number | null
  duration: number
  poster: string
  backdrop: string
  available: boolean
  fileId: string | null
  /** Default playable of the film or of `playEpisodeId`; null when none. */
  playable?: Playable | null
  resolution: string | null
  requested: boolean
  requestAvailability: 'ready' | 'partial' | 'unavailable' | null
  requestCompleted: boolean | null
  requestEpisodeId: string | null
  playEpisodeId: string | null
  playSeason: number | null
  playbackAction: 'start' | 'resume' | 'next' | 'replay' | 'choose'
  inList: boolean
  favorite: boolean
  liked: boolean
  recommendationSignal: 'like' | 'dislike' | 'hide' | null
  progress: number
  position: number
  completed: boolean
  reason?: string
  subtitles: { id: string; language: string; label: string }[]
  sample: boolean
  episodes: Episode[]
  seasons: Season[]
  metadata: TitleMetadata | null
  library?: LibraryState
}
export type CatalogueCard = Pick<
  Title,
  | 'id'
  | 'name'
  | 'kind'
  | 'year'
  | 'genres'
  | 'poster'
  | 'backdrop'
  | 'available'
  | 'requested'
  | 'reason'
> & { resumeProgress: number | null; library?: LibraryState }
export type CataloguePage = {
  items: CatalogueCard[]
  total: number
  offset: number
  limit: number
}
export type RequestStatus =
  | 'requested'
  | 'searching'
  | 'downloading'
  | 'validating'
  | 'failed'
  | 'ready'
  | 'withdrawn'
  | 'pending-approval'
  | 'declined'
  | 'partial'
export type RequestEvent = {
  id: string
  kind: RequestStatus | 'retry' | 'approved' | 'scope-updated'
  at: string
  simulated: boolean
}
export type RequestAllowance = {
  limit: number
  used: number
  remaining: number
  resetsAt: string | null
}
export type RequestContext = {
  requiresApproval: boolean
  allowance: RequestAllowance
  countsAgainstAllowance: boolean
  canRequest: boolean
  reason: string | null
  existing: RequestItem | null
  alsoWanted: number
}
export type RequestItem = {
  id: string
  title: Title
  requestedAt: string
  status: RequestStatus
  alsoWanted: number
  progress: number | null
  simulated: boolean
  acquisition: { message: string; connected: boolean } | null
  canSimulate: boolean
  events: RequestEvent[]
  seasons: number[] | null
  availability: 'unavailable' | 'partial' | 'ready'
  review: { state: 'pending' | 'approved' | 'declined'; note: string }
  automation?: { state: string; message: string; nextAt: number }
  importHold?: RequestImportHold
}
export type AutomationSettings = {
  acquisition: boolean
  library: boolean
  iptv: boolean
  searchMinutes: number
  libraryMinutes: number
  iptvMinutes: number
}
export type BackgroundJob = {
  id: string
  kind: 'acquire' | 'library' | 'iptv' | 'upgrade'
  titleId: string | null
  titleName: string | null
  state: string
  attempts: number
  nextAt: number
  message: string
  updatedAt: number
  events: { kind: string; message: string; at: number }[]
}
export type AutomationStatus = {
  settings: AutomationSettings
  jobs: BackgroundJob[]
  nextCursor: string | null
}
export type ManagedRequest = RequestItem & { requestedBy: { name: string; accountName: string } }
export type RequestHousehold = { id: string; name: string; requiresApproval: boolean }
export type MediaIssue = {
  id: string
  titleId: string
  titleName: string
  episodeId: string | null
  episodeName: string | null
  category: 'playback' | 'audio' | 'subtitles' | 'quality' | 'missing' | 'other'
  state: 'open' | 'in-progress' | 'resolved' | 'closed'
  description: string
  createdAt: string
  updatedAt: string
  reportedBy: string
  own: boolean
  comments: { id: string; author: string; message: string; state: string; at: string }[]
}
export type Inbox = {
  unread: number
  items: {
    id: string
    titleId: string
    titleName: string
    kind: string
    message: string
    issueId: string | null
    read: boolean
    at: string
  }[]
}
export type ViewingSession = {
  id: string
  titleId: string
  titleName: string
  episodeName: string | null
  season: number | null
  episode: number | null
  source: 'playback' | 'manual'
  position: number
  duration: number
  completed: boolean
  startedAt: string
  updatedAt: string
}
export type Bootstrap = {
  accounts: Account[]
  profiles: Profile[]
  activeProfile: Profile | null
  demo: boolean
  acquisition: boolean
  jellyfinMigration: boolean
  recordingsConfigured: boolean
  allowSignup: boolean
  identityProvider?: import('./identity-provider').IdentityProviderBootstrap | null
  jellyfinQuickConnect?: boolean
  capabilities?: import('./server-capabilities').ServerCapabilities
}
export type Feed = {
  featured: Title | null
  continuing: Title[]
  nextUp: Title[]
  ready: Title[]
  recommended: Title[]
  family: Title[]
  recent: Title[]
  watchLater?: Title[]
}

export type TvProgramme = {
  id: string
  title: string
  description: string
  start: string
  end: string | null
  category: string
  ratings: { system: string; value: string }[]
  ageRating: number | null
  restricted: boolean
  /**
   * Safe guide episode/repeat labels: the guide's assertions, not verified
   * identity. Present only when the guide supplied some and the programme is
   * not restricted for the viewer. Provider identifiers are never included.
   */
  guideEpisode?: GuideEpisodeLabel
}
export type TvChannel = {
  id: string
  name: string
  number: number
  group: string
  ageRating: number | null
  /** Opaque source reviewed by a native admin; absent for viewers/older servers. */
  classificationRevision?: string
  favorite: boolean
  sample: boolean
  available: boolean
  playbackAllowed: boolean
  accessChangeAt: string | null
  serverTime: string
  guideStatus: 'matched' | 'unmapped' | 'disabled' | 'unavailable' | 'demo'
  now: TvProgramme | null
  format: 'hls' | 'file' | 'transport'
  next: TvProgramme | null
  programmes: TvProgramme[]
}
export type TvManagement = {
  tuners: TvTuners
  sourceRevision: string
  configured: boolean
  guideConfigured: boolean
  guideCurrent: boolean
  channels: {
    id: string
    name: string
    providerGuideId: string
    mode: 'auto' | 'manual' | 'none'
    guideId: string | null
    guideName: string | null
    programmes: number
    ageRating: number | null
    classificationStale: boolean
    /** A selected programme has no guide mapping reviewed for it yet. Optional for older servers. */
    guideReviewRequired?: boolean
    /** MPEG-TS programme selection facts for this channel. Optional for older servers. */
    programmeSource?: TvProgrammeSource
  }[]
  total: number
  /** LANTERN_IPTV_PROGRAM_SELECTIONS status. Optional for older servers. */
  programmeSelection?: TvProgrammeSelectionStatus
  guides: { id: string; name: string; programmes: number }[]
  guideTotal: number
  ratings: {
    system: string
    value: string
    age: number | null
    custom: boolean
    programmes: number
  }[]
  ratingTotal: number
  events: { id: string; kind: string; detail: Record<string, unknown>; at: number }[]
}
export type TvGuide = {
  channels: TvChannel[]
  groups: string[]
  total: number
  more: boolean
  source: 'demo' | 'configured' | 'not-configured'
  updatedAt: string | null
  warning: string | null
}
export type TvPlayback = {
  id: string
  channelId: string
  streamUrl: string
  leaseSeconds: number
  /** Pause/rewind capability of this lease. Optional for older servers. */
  timeshift?: TvTimeshift
}
/** Why pause/rewind is unavailable for one live lease. See docs/live-timeshift.md. */
export type TvTimeshiftReason =
  | 'off'
  | 'invalid'
  | 'restricted'
  | 'provider'
  | 'starting'
  | 'capacity'
  | 'restart'
  | 'interrupted'
  | 'stopped'
  /** The buffer needs a newer snapshot clock than this client advertised. */
  | 'update'
/**
 * Positions are seconds on this channel pipeline's playback clock: encoded
 * media time since its pause buffer began. Not wall, broadcast or guide time.
 */
export type TvTimeshift = {
  available: boolean
  reason: TvTimeshiftReason | null
  /** Viewer-facing explanation when unavailable. */
  message: string | null
  /** Configured maximum window in seconds (0 when off or invalid). */
  maximumSeconds: number
  /** Retained range now, when available. */
  window: { oldest: number; live: number } | null
  /** This lease's current snapshot, if any. */
  view: { id: string; start: number; end: number } | null
}
/** One immutable VOD snapshot of the retained window. */
export type TvTimeshiftView = {
  id: string
  streamUrl: string
  /** Snapshot range; player time 0 is `start`. */
  start: number
  end: number
  /** Segment-aligned start point (a keyframe), at or before the requested point. */
  position: number
  /** True when the request was moved back from the live edge. */
  clamped: boolean
  oldest: number
  live: number
  leaseSeconds: number
  /**
   * Snapshot clock contract 1 (docs/provider-bframes.md): seconds by which
   * every segment's first picture is presented after its first decode
   * timestamp; 0 without reordered video. Absent from older servers, which
   * never serve reordered snapshots. A player that anchors playlist time at
   * the first loaded segment's earliest decode timestamp (hls.js) shows
   * pipeline point P at player time P - start + presentationDelay.
   */
  presentationDelay?: number
}
/**
 * Administrator-only programme selection facts (docs/tv-program-selection.md).
 * Never addresses, credentials, provider service names or raw setting values.
 */
export type TvProgrammeSource = {
  /** Opaque revision of the channel's original configured source; null until loaded. */
  revision: string | null
  /** Configured MPEG programme_number, when a selection names this channel. */
  programme: number | null
  /** unselected: none configured; active: bound to the current revision; stale: revision differs; invalid: setting unusable. */
  state: 'unselected' | 'active' | 'stale' | 'invalid'
}
export type TvProgrammeSelectionStatus = {
  state: 'not-configured' | 'configured' | 'invalid'
  /** Safe parser error naming a position and rule only. */
  error: string | null
  selections: number
  /** Selections that name a channel absent from the current playlist. */
  unknownChannels: number
  /** Selections whose revision no longer matches their channel's source. */
  staleChannels: number
}
export type TvTuners = {
  limit: number
  used: number
  viewers: number
  cacheBytes: number
  cacheLimit: number
  videoMode: 'adaptive' | 'copy' | 'invalid'
  videoModeError: string | null
  channels: {
    id: string
    name: string
    viewers: number
    mode: 'native' | 'provider'
    videoMode: 'adaptive' | 'copy' | null
    state: string
    /** Provider tuner-group id of this channel's slot; null when unmatched or unconfigured. */
    tunerGroup?: string | null
    /** Selected MPEG programme_number of a native pipeline; null when unselected. Optional for older servers. */
    programme?: number | null
    /** Pause-buffer facts of a native pipeline; null for provider channels. Optional for older servers. */
    timeshift?: {
      state: 'off' | 'capacity' | 'recording' | 'interrupted'
      reservedSeconds: number
      retainedSeconds: number
      retainedBytes: number
    } | null
  }[]
  /** Configured pause/rewind window. Optional for older servers. */
  timeshift?: { maximumSeconds: number; error: string | null }
  /** Provider tuner-group budgets. Optional for older servers. */
  tunerGroups?: TvTunerGroups
  /**
   * Process-local aggregate of in-flight provider-HLS read sharing. Null until
   * the first eligible provider read; optional for older servers.
   */
  providerHls?: TvProviderHlsPool | null
}
/**
 * Counts and limits only: never channels, profiles, URLs, resource ids, source
 * keys or provider diagnostics. Entries are upstream reads, not tuner slots,
 * and the pool does not cap all upstream HTTP/TCP work. See
 * docs/provider-hls-pooling.md.
 */
export type TvProviderHlsPool = {
  /** Shared upstream reads still held, including ones cancelling or draining. */
  entries: number
  /** Reads still joinable by an overlapping identical request. */
  inFlight: number
  waiting: number
  readers: number
  /** Replay pulls waiting for upstream progress; absent on older servers. */
  pendingPulls?: number
  reservedBytes: number
  limits: {
    entries: number
    subscribers: number
    perEntry: number
    bytes: number
    resourceBytes: number
    manifestBytes: number
  }
  /** Since this server process started. */
  started: number
  /** Followers that fully consumed a shared upstream response. */
  shared: number
  /** Responses that could not be shared and were handed back unchanged. */
  declined: number
  /** Requests sent directly because the pool was full. */
  bypassed: number
}
/**
 * Safe read-only status of LANTERN_IPTV_TUNER_GROUPS. Never includes origins,
 * provider addresses, source keys or the raw setting. Units are logical
 * channel slots, not HTTP/TCP connections.
 */
export type TvTunerGroups = {
  state: 'not-configured' | 'configured' | 'invalid'
  error: string | null
  groups: { id: string; name: string; used: number; limit: number }[]
  /** Slots outside any configured group (governed by the global limit only). */
  fallbackUsed: number
}
export type LibraryStatus = {
  mediaRootConfigured: boolean
  files: number
  titles: number
  lastScan: string | null
  demoMediaReady: boolean
  acquisition: 'configured' | 'not-configured'
  playback: 'direct'
  subtitleLanguages: string[]
  libraries: LibrarySource[]
  configurationError: string | null
  unassignedFiles: number
}

export type AcquisitionPolicy = {
  mode: 'auto' | 'pt-PT'
  audio: 'pt-PT' | 'original' | 'blocked'
  originalLanguage: string
  minHeight: number
  maxHeight: number | null
  reasons: string[]
  signature: string
  note: string
  matchingSignature?: string
}
export type SeriesSource = {
  id: string
  kind: 'library' | 'prowlarr'
  indexerId: number
  group: string
  name: string
  mode: 'review' | 'native' | 'aliases'
  evidence: string
  revision: string
  aliases: { season: number; number: number; episodeId: string | null; evidence: string }[]
  seasons: { season: number; episodeCount: number; evidence: string }[]
  /** Reviewed absolute/date aliases (docs/source-coordinate-aliases.md); absent on older servers. */
  coordinates?: import('./source-coordinates').CoordinateAlias[]
}
export type SeriesMatch = {
  sourceId: string | null
  revision: string | null
  sourceName: string
  automatic: boolean
  message: string
  nativeSeasons: number[]
  episodeIds: string[]
  sourceSeasons: number[]
  /** The single absolute/date coordinate this release was matched by, if any. */
  sourceCoordinate?: import('./source-coordinates').SourceCoordinate
}
export type SeriesMatching = {
  sources: SeriesSource[]
  audit: { action: string; details: string; createdAt: string }[]
  /** Append-only absolute/date alias changes, newest first; absent on older servers. */
  coordinateHistory?: import('./source-coordinates').CoordinateHistoryEntry[]
}
export type ReleaseCandidate = {
  id: string
  name: string
  indexer: string
  indexerId?: number
  size: number
  seeders: number | null
  height: number | null
  rejected: string[]
  warnings: string[]
  evidence: string[]
  series?: SeriesMatch
}
export type DownloadJob = {
  downloader?: import('./downloader').JobDownloader
  torrent?: import('./torrent').TorrentIdentitySummary
  id: string
  titleId: string
  titleName: string
  name: string
  indexer: string
  state: 'submitting' | 'unknown' | 'downloading' | 'validating' | 'imported' | 'failed'
  progress: number
  message: string
  updatedAt: string
  policy: AcquisitionPolicy
  files?: {
    index: number
    name: string
    size: number
    complete: boolean
    imported: boolean
    selected?: boolean
    suggestedEpisodeId?: string | null
    matchingMessage?: string
  }[]
}
export type AcquisitionContext = {
  downloader?: import('./downloader').DownloaderStatus
  configured: boolean
  missing: string[]
  policy: AcquisitionPolicy
  approvedInterest: boolean
  requestedSeasons: number[] | null
  jobs: DownloadJob[]
}

export type PlaybackTrack = {
  id: string
  index: number
  language: string
  label: string
  role: 'main' | 'commentary' | 'description'
  codec: string
  supported: boolean
}
export type PlaybackLevel = {
  id: string
  height: number
  width: number
  videoHeight: number
  bitrate: number
}
export type PlaybackSession = {
  id: string
  fileId: string
  startTime: number
  frameRate: number
  mode: 'direct' | 'remux' | 'adaptive'
  url: string
  duration: number
  width: number
  height: number
  audio: PlaybackTrack[]
  selectedAudio: number | null
  /**
   * `supported`/`url` describe the text (WebVTT) renderer only. `burnIn` is
   * present for embedded bitmap tracks: whether the server can render the
   * track into Auto video for this source, or why not. Text tracks have none.
   */
  subtitles: (PlaybackTrack & { url: string | null; burnIn?: PlaybackBurnIn | null })[]
  /** Embedded track currently rendered into this session's video, or null. */
  burnInSubtitleTrack?: number | null
  /**
   * Which of that track's captions are drawn: `all`, or only composition objects
   * the track marks as forced. Null without burn-in. Absent from older servers,
   * which can only draw all; clients refuse a missing or different forced echo.
   */
  burnInSubtitleMode?: BurnInSubtitleMode | null
  levels: PlaybackLevel[]
  sourceCodec: string
  hdr: boolean
  expiresAt: number
  /**
   * Reviewed episode range sessions only (docs/combined-episode-segments.md).
   * `duration`, positions and caption times are episode-relative; `startTime`
   * is zero. Clients must verify `segmentId`/`versionKey` before opening media.
   */
  segmentId?: string
  versionKey?: string
  /**
   * `episode-relative`: a reviewed range. `episode-parts`: a reviewed multipart
   * episode (docs/episode-parts.md), whose clients also check `sourceKind`,
   * `partsId` and `parts` before opening media.
   */
  timeline?: 'episode-relative' | 'episode-parts'
  /** `parts` only for a reviewed multipart episode; absent from every other session. */
  sourceKind?: 'parts'
  partsId?: string
  /** Contract, membership count/digest and each member's exact episode-clock span. */
  parts?: import('./episode-parts').PartsSessionFacts
  /** Encoded AAC priming before episode zero on the shared media clock. */
  mediaTimeOffset?: number
  allowedModes?: ('auto' | 'direct' | 'remux')[]
  /** Reviewed source-clock bounds, for display only. */
  sourceRange?: { start: number; end: number }
  /** Session-scoped, clipped sidecar captions of the combined file. */
  sidecars?: { id: string; language: string; label: string; url: string }[]
  /** Bounded, source-bound grant for this range's progress saves. */
  progressGrant?: string
  /**
   * Device-capability contract (docs/playback-capabilities.md). Absent from
   * older servers, which never negotiate. Auto offers the exact ladder facts;
   * after evidence the server echoes its decision and `levels` is the subset.
   */
  capabilities?: import('./playback-capabilities').PlaybackCapabilities
  /**
   * Source-lifetime ownership offer (docs/playback-ownership.md). Older
   * servers omit it. `offered`: a current client confirms it before opening
   * any media; `tracked`: renew every `heartbeatSeconds` while playing or
   * paused. `expiresAt` is server-clock data, never compared with a client clock.
   */
  mediaOwnership?: PlaybackMediaOwnership
}
export type PlaybackMediaOwnership = {
  protocol: 1
  state: 'offered' | 'tracked'
  heartbeatSeconds: 15
}
export type PlaybackBurnIn = { available: boolean; reason: string | null }
/** Explicit viewer choice for a burned-in bitmap track; never automatic. */
export type BurnInSubtitleMode = 'all' | 'forced-only'
export type PlaybackPreferences = {
  subtitleLanguage: string
  audioLanguage: string
  audioRole?: 'main' | 'commentary' | 'description'
  qualityCap?: number | null
  liveQualityCap?: number | null
  recordingQualityCap?: number | null
}

export type Recording = {
  /** Server supports explicit paused-viewer lifetime grants; older servers omit this. */
  viewerProtocol?: 1
  id: string
  title: string
  description: string
  metadataRevision: string
  channelId: string
  channelName: string
  ownerId: string
  ownerName: string
  own: boolean
  canManage: boolean
  restricted: boolean
  startsAt: number
  endsAt: number
  paddingBeforeSeconds: number
  paddingAfterSeconds: number
  priority: number
  state: string
  message: string
  ageRating: number | null
  duration: number
  position: number
  completed: boolean
  available: boolean
  events: { kind: string; message: string; at: number }[]
}
export type Recordings = {
  configured: boolean
  items: Recording[]
  more: boolean
  nextCursor: string | null
  usedBytes: number | null
  maximumBytes: number | null
}
/**
 * Cross-channel upcoming programme search (docs/programme-search.md). Only the
 * viewer's visible, guide-matched channels; restricted programmes are excluded
 * before matching and paging. No provider URL, guide ID or source key is sent.
 */
export type TvProgrammeChannel = {
  id: string
  name: string
  number: number
  group: string
  ageRating: number | null
}
export type TvProgrammeSearchResult = { channel: TvProgrammeChannel; programme: TvProgramme }
export type TvProgrammeSearch = {
  /**
   * `ok`: the search ran (results may be truly empty). `not-configured`: no
   * IPTV playlist. `no-guide`: no current matched guide for any visible
   * channel. `unavailable`: the source or live configuration cannot be trusted.
   */
  state: 'ok' | 'not-configured' | 'no-guide' | 'unavailable'
  message: string | null
  query: string
  serverTime: string
  /** Latest start included: programmes starting after serverTime and up to this time. */
  horizonEnd: string
  updatedAt: string | null
  warning: string | null
  results: TvProgrammeSearchResult[]
  /** Opaque; bound to the query, profile access and guide revision. */
  nextCursor: string | null
}
/** One exact future airing, reviewed before recording. */
export type TvProgrammeReview = {
  channel: TvProgrammeChannel
  programme: TvProgramme & { end: string }
  serverTime: string
  updatedAt: string | null
  warning: string | null
  /**
   * Server-issued reviewed-airing evidence. Send it with the schedule request;
   * the server refuses it if the airing, channel, source or access changed.
   */
  review: string
  recording: { allowed: boolean; reason: string | null }
}
/** A reviewed schedule: `existing` when a retry found this confirmation's recording. */
export type TvReviewedRecording = Recording & { reviewOutcome: 'created' | 'existing' }
// ------------------------------------------------ provider catch-up (docs/provider-catchup.md)
/** Why past programmes of a channel cannot be played now; never an address. */
export type TvCatchupReason =
  'off' | 'invalid' | 'unsupported' | 'unreviewed' | 'paused' | 'stale' | 'guide' | 'source'
/** Viewer-facing channel catch-up state. Protocol 1; absent route = older server. */
export type TvCatchupStatus = {
  protocol: 1
  available: boolean
  reason: TvCatchupReason | null
  message: string | null
  /** Reviewed window in whole hours (0 while unavailable). */
  windowHours: number
}
/** One finished airing. Restricted entries are masked exactly like the live guide. */
export type TvCatchupProgramme = TvProgramme & {
  end: string
  playable: boolean
  /** Fixed, address-free reason when not playable. */
  message: string | null
}
export type TvCatchupPage = {
  protocol: 1
  channelId: string
  status: TvCatchupStatus
  programmes: TvCatchupProgramme[]
  /** Opaque continuation for older airings, or null. */
  next: string | null
  serverTime: string
}
/** One finite catch-up viewer lease. No address, template or provider data. */
export type TvCatchupLease = {
  protocol: 1
  id: string
  channelId: string
  programmeId: string
  profileId: string
  start: string
  end: string
  /** Playable media seconds the lease serves (sum of accepted segments). */
  duration: number
  streamUrl: string
  leaseSeconds: 45
  heartbeatSeconds: 15
  /** `verified`: media times proven inside the airing; `provider`: as declared, unverified. */
  alignment: 'verified' | 'provider'
  qualityCap: number | null
}
export type TvCatchupDecisionState = 'active' | 'paused' | 'disabled'
/** Native-administrator view of one channel's catch-up declaration and decision. */
export type TvCatchupChannelStatus = {
  channelId: string
  name: string
  number: number
  /** Opaque revision of the exact current declaration/source/guide binding. */
  revision: string | null
  declaration:
    | { state: 'none' }
    | { state: 'unsupported'; reason: string }
    | {
        state: 'candidate'
        mode: 'default' | 'append'
        declaredDays: number
        substitutions: string[]
        originAllowed: boolean
      }
  decision: {
    id: string
    state: TvCatchupDecisionState | 'stale'
    reason: string | null
    windowHours: number
    confirmedAt: number
    confirmedBy: string
  } | null
  guideMatched: boolean
}
export type TvCatchupManagement = {
  protocol: 1
  setting: { state: 'off' | 'reviewed' | 'invalid'; error: string | null }
  loaded: boolean
  total: number
  channels: TvCatchupChannelStatus[]
  activeLeases: number
  events: {
    id: string
    kind: string
    channelId: string | null
    at: number
    detail: Record<string, unknown>
  }[]
}
export type TvCatchupReview = {
  id: string
  channelId: string
  revision: string
  windowHours: number
  expiresAt: number
  state: 'pending' | 'confirmed' | 'cancelled' | 'expired'
  facts: string[]
  decisionId: string | null
}
