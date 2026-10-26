export type Profile = {
  id: string
  accountId: string
  accountName: string
  name: string
  avatar: string
  ageLimit: number | null
  canRequest: boolean
  locked: boolean
  isManager: boolean
}
export type Episode = {
  id: string
  name: string
  season: number
  number: number
  fileId: string | null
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
  ageLimit: number | null
}
export type ManagedProfile = Profile & {
  configuredAgeLimit: number | null
  configuredCanRequest: boolean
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
export type DiscoveryItem = {
  providerId: number
  kind: 'movie' | 'series'
  name: string
  year: number
  overview: string
  poster: string
  titleId: string | null
}
export type Discovery = {
  configured: boolean
  page: number
  pages: number
  results: DiscoveryItem[]
  restricted: boolean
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
  progress: number
  position: number
  completed: boolean
  reason?: string
  subtitles: { id: string; language: string; label: string }[]
  sample: boolean
  episodes: Episode[]
  seasons: Season[]
  metadata: TitleMetadata | null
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
  kind: 'acquire' | 'library' | 'iptv'
  titleId: string | null
  titleName: string | null
  state: string
  attempts: number
  nextAt: number
  message: string
  updatedAt: number
  events: { kind: string; message: string; at: number }[]
}
export type AutomationStatus = { settings: AutomationSettings; jobs: BackgroundJob[] }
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
}
export type Feed = {
  featured: Title | null
  continuing: Title[]
  nextUp: Title[]
  ready: Title[]
  recommended: Title[]
  family: Title[]
  recent: Title[]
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
}
export type TvChannel = {
  id: string
  name: string
  number: number
  group: string
  ageRating: number | null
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
  }[]
  total: number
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
export type TvPlayback = { id: string; channelId: string; streamUrl: string; leaseSeconds: number }
export type TvTuners = {
  limit: number
  used: number
  viewers: number
  cacheBytes: number
  cacheLimit: number
  channels: {
    id: string
    name: string
    viewers: number
    mode: 'native' | 'provider'
    state: string
  }[]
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
}
export type SeriesMatching = {
  sources: SeriesSource[]
  audit: { action: string; details: string; createdAt: string }[]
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
  subtitles: (PlaybackTrack & { url: string | null })[]
  levels: PlaybackLevel[]
  sourceCodec: string
  hdr: boolean
  expiresAt: number
}
export type PlaybackPreferences = {
  subtitleLanguage: string
  audioLanguage: string
  audioRole?: 'main' | 'commentary' | 'description'
  qualityCap?: number | null
}

export type Recording = {
  id: string
  title: string
  description: string
  channelId: string
  channelName: string
  ownerId: string
  ownerName: string
  own: boolean
  canManage: boolean
  restricted: boolean
  startsAt: number
  endsAt: number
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
  usedBytes: number | null
  maximumBytes: number | null
}
