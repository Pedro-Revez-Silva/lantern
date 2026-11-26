/**
 * Shared contract for reviewed automatic quality and edition upgrades
 * (src/server/acquisition-upgrades.ts, docs/acquisition-upgrades.md).
 *
 * No DTO here carries a filesystem path, provider URL, credential, device or
 * inode key, or another profile's history. Resume effects are aggregate counts.
 */
import type { MediaEdition } from './media-versions'

export const UPGRADE_LIMITS = {
  /** A review is confirmable for ten minutes. */
  reviewMinutes: 10,
  /** Episodes listed per status page; never the whole series at once. */
  pageSize: 20,
  maxPageSize: 50,
  /** Largest accepted JSON body and query string. */
  bodyBytes: 8192,
  queryLength: 512,
  sources: 5,
} as const
export const UPGRADE_HEIGHTS = [480, 576, 720, 1080, 1440, 2160] as const
export type UpgradeHeight = (typeof UPGRADE_HEIGHTS)[number]
export const UPGRADE_SOURCES = ['remux', 'bluray', 'web', 'hdtv', 'dvd'] as const
export type UpgradeSource = (typeof UPGRADE_SOURCES)[number]
/** Editions an upgrade may target. `other` is never a target: it names no cut. */
export const UPGRADE_EDITIONS = [
  'theatrical',
  'extended',
  'directors-cut',
  'unrated',
  'remastered',
  'special',
] as const satisfies readonly MediaEdition[]
export type UpgradeEdition = (typeof UPGRADE_EDITIONS)[number]

/**
 * The operator's explicit intent. `quality`: a better encode of the same
 * (reviewed or unknown) cut. `edition`: a reviewed transition to one target
 * edition, which is necessarily a provider assertion until a person labels it.
 */
export type UpgradeIntent = {
  goal: 'quality' | 'edition'
  minHeight: UpgradeHeight
  maxHeight: UpgradeHeight | null
  dynamicRange: 'sdr' | 'hdr' | 'either'
  minAudioChannels: 1 | 2 | 6 | 8
  /** Release-name source words accepted as candidate evidence; empty accepts any non-camera source. */
  sources: UpgradeSource[]
  /** Target edition for `edition`; must be null for `quality`. */
  targetEdition: UpgradeEdition | null
  /** Accept a provider's declared edition as evidence (never as a reviewed label). */
  acceptProviderEdition: boolean
}

/** Facts probed from the actual bytes (FFprobe), never from names. */
export type UpgradeMediaFacts = {
  width: number
  height: number
  /** Nominal class (`resolutionHeight`), e.g. 1080 for a cropped 1920x800 film. */
  nominalHeight: number
  dynamicRange: 'sdr' | 'hdr'
  /** FFprobe colour transfer, or null when the stream declares none (treated as SDR). */
  transfer: string | null
  videoCodec: string
  audioChannels: number
  audioLanguages: string[]
  duration: number
}

export type UpgradeSourceSummary = {
  versionKey: string
  sourceKind: 'file' | 'segment'
  displayName: string
  resolution: string | null
  duration: number
  container: string
  origin: 'library' | 'download' | 'demo' | 'other'
  /** Operator-reviewed label and edition of this exact file; never inferred. */
  label: string | null
  edition: MediaEdition | null
  /** This source became the default through a confirmed upgrade. */
  fromUpgrade: boolean
}

export type UpgradePolicyState = 'active' | 'paused' | 'disabled' | 'satisfied'
export type UpgradePolicy = {
  id: string
  revision: number
  state: UpgradePolicyState
  /** Why the policy is paused/disabled/satisfied; plain text. */
  message: string
  intent: UpgradeIntent
  actorName: string | null
  updatedAt: number
}
export type UpgradeAttemptState =
  'searching' | 'dispatching' | 'tracking' | 'promoted' | 'refused' | 'failed' | 'superseded'
export type UpgradeAttempt = {
  id: string
  revision: number
  state: UpgradeAttemptState
  message: string
  /** The reviewed release name once dispatched (provider metadata, no URL). */
  release: string | null
  candidateHeight: number | null
  /** Provider-declared edition evidence for this release, if any. */
  providerEdition: MediaEdition | null
  job: {
    state: string
    progress: number
    message: string
    downloader: string
  } | null
  /** Probed facts of the incoming file, once validated. */
  incoming: UpgradeMediaFacts | null
  updatedAt: number
}
export type UpgradePromotion = {
  id: string
  at: number
  from: { versionKey: string; displayName: string } | null
  to: { versionKey: string; displayName: string; resolution: string | null }
  /** Provider assertion recorded with the upgrade; the new file is not labelled. */
  providerEdition: MediaEdition | null
  /** Profiles whose saved place on the former source keeps them there (count only). */
  continuingProfiles: number
}
export type UpgradeItem = {
  episodeId: string | null
  season: number | null
  number: number | null
  name: string
  current: UpgradeSourceSummary | null
  /** Why no upgrade can be reviewed for this item now. */
  blocked: string | null
  versions: number
  policy: UpgradePolicy | null
  attempt: UpgradeAttempt | null
  promotions: UpgradePromotion[]
}
export type UpgradeStatus = {
  titleId: string
  titleName: string
  kind: 'movie' | 'series'
  /** Global acquisition automation; an active policy runs only while this is on. */
  automation: boolean
  configured: boolean
  downloader: { label: string; ready: boolean }
  acquisition: {
    audio: 'pt-PT' | 'original' | 'blocked'
    originalLanguage: string
    minHeight: number
    maxHeight: number | null
  }
  items: UpgradeItem[]
  nextCursor: string | null
}
export type UpgradeReview = {
  id: string
  digest: string
  createdAt: number
  expiresAt: number
  titleId: string
  episodeId: string | null
  itemName: string
  current: UpgradeSourceSummary & { facts: UpgradeMediaFacts }
  intent: UpgradeIntent
  acquisition: UpgradeStatus['acquisition']
  downloader: string
  /** When the policy is satisfied and stops. */
  completion: string
  /** Explicit conditions the operator accepts by confirming. */
  conditions: string[]
  effects: {
    retained: string
    defaultChange: string
    /** Aggregate: profiles part-way through the current source stay on it. */
    continuingProfiles: number
    olderApps: string
    labels: string
  }
  /** An unfinished earlier upgrade download that this revision keeps tracking. */
  continuesDownload: { state: string; release: string } | null
  revision: number
}
export type UpgradeReceipt = {
  policy: UpgradePolicy
  replayed: boolean
  confirmedAt: number
}

export const UPGRADE_STATE_LABELS: Record<UpgradePolicyState, string> = {
  active: 'Active',
  paused: 'Paused',
  disabled: 'Turned off',
  satisfied: 'Completed',
}
export const UPGRADE_ATTEMPT_LABELS: Record<UpgradeAttemptState, string> = {
  searching: 'Looking for a matching release',
  dispatching: 'Sending to the downloader',
  tracking: 'Tracking the download',
  promoted: 'Upgraded',
  refused: 'Refused',
  failed: 'Failed',
  superseded: 'Replaced by a newer review',
}
export const heightLabel = (h: number | null) => (h == null ? 'No limit' : `${h}p`)
export const channelLabel = (n: number) =>
  n >= 8 ? '7.1' : n >= 6 ? '5.1' : n === 2 ? 'Stereo' : n === 1 ? 'Mono' : `${n} channels`
export const factsLabel = (f: UpgradeMediaFacts) =>
  [
    `${f.nominalHeight}p (${f.width}×${f.height})`,
    f.dynamicRange === 'hdr' ? `HDR${f.transfer ? ` (${f.transfer})` : ''}` : 'SDR',
    f.videoCodec,
    `${channelLabel(f.audioChannels)} audio${f.audioLanguages.length ? ` (${f.audioLanguages.join(', ')})` : ''}`,
  ].join(' · ')
