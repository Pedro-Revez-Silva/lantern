/**
 * Reviewed automatic quality and edition upgrades for exact native films and
 * episodes. See docs/acquisition-upgrades.md.
 *
 * Nothing here deletes, moves, renames, overwrites, unbinds or hides former
 * media, and nothing removes a payload from a downloader. An upgrade adds one
 * new full-hash-tracked download into a server-owned child destination bound
 * before the add, validates the actual incoming bytes against the reviewed
 * intent, imports it through the ordinary import path and, in that same
 * transaction, records a promotion that makes it the default for future
 * starts. Ordinary request automation is unchanged: approved available titles
 * still complete before any provider call, and no policy exists until a
 * native acquisition administrator confirms an exact review.
 */
import { constants } from 'node:fs'
import { mkdir, lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { join, basename, extname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Profile, ReleaseCandidate } from '../lib/types.ts'
import { EDITION_NAMES, versionDisplayName, type MediaEdition } from '../lib/media-versions.ts'
import { fileVersionKey, segmentVersionKey } from '../lib/combined-episodes.ts'
import {
  UPGRADE_EDITIONS,
  UPGRADE_HEIGHTS,
  UPGRADE_LIMITS,
  UPGRADE_SOURCES,
  channelLabel,
  heightLabel,
  type UpgradeAttempt,
  type UpgradeIntent,
  type UpgradeItem,
  type UpgradeMediaFacts,
  type UpgradePolicy,
  type UpgradePromotion,
  type UpgradeReceipt,
  type UpgradeReview,
  type UpgradeSourceSummary,
  type UpgradeStatus,
} from '../lib/acquisition-upgrades.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { profileDto, titleRow } from './domain.ts'
import {
  acquisitionConfiguration,
  downloadDetails,
  importDownload,
  refreshJob,
  releaseCandidate,
  requireAcquisitionAdmin,
  retainReleaseCandidate,
  searchReleases,
} from './acquisition.ts'
import { acquisitionPolicy, assessRelease, normalName } from './acquisition-policy.ts'
import { downloadArtifact, prowlarr } from './acquisition-connectors.ts'
import type { AcquisitionOptions } from './acquisition-config.ts'
import {
  NotSubmitted,
  bindJob,
  currentDownloader,
  downloader,
  downloaderStatus,
  ensureDownloaderBindingSchema,
  jobDownloader,
  requireSameDownloader,
} from './downloaders.ts'
import {
  ensureTorrentIdentitySchema,
  jobsByIdentity,
  primaryKey,
  saveIdentity,
} from './torrent-identity.ts'
import { checkpoint, linkDownload } from './execution.ts'
import { SERIES_WARNING, seriesReleaseMatch, sourceQueries } from './series-matching.ts'
import { defaultVersionEntry, ensureMediaVersionsSchema } from './media-versions.ts'
import { partsManaged } from './episode-parts-store.ts'
import { catalogueIdentity } from './catalogue-identities.ts'
import { acquireMediaClaim, ensureMediaClaimSchema, type MediaClaim } from './media-claims.ts'
import { LOST_SOURCE, sourceScope, withSourceClaimSync } from './source-claims.ts'
import { inspectImportedMedia } from './import-inspection.ts'
import { resolutionHeight } from './media-quality.ts'
import { readableMedia } from './media-paths.ts'
import {
  UPGRADE_DEFAULTS_SCHEMA,
  UPGRADE_DESTINATION_SCHEMA,
  ensureUpgradeDefaultsSchema,
  promotionsFor,
  upgradeDestination,
} from './acquisition-upgrade-defaults.ts'
import type { JobOutcome } from './automatic-acquisition.ts'
import { assertNativeScope } from './arr-fence.ts'

const REVIEW_MS = UPGRADE_LIMITS.reviewMinutes * 60000
const REPLAY_MS = 24 * 3600000
const ID = /^[a-f0-9]{32}$/

// ------------------------------------------------------------------ schema

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_reviews (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT, item_id TEXT NOT NULL, body TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER,
    policy_id TEXT, policy_revision INTEGER
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_reviews_profile ON acquisition_upgrade_reviews(profile_id,created_at);
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_policies (
    id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES titles(id), episode_id TEXT, item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','paused','disabled','satisfied')),
    reason TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL, review_id TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
    intent TEXT NOT NULL, binding TEXT NOT NULL, signature TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(title_id,item_id)
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_policies_state ON acquisition_upgrade_policies(state,id);
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_events (
    id TEXT PRIMARY KEY, policy_id TEXT NOT NULL REFERENCES acquisition_upgrade_policies(id),
    revision INTEGER NOT NULL, action TEXT NOT NULL, actor_id TEXT, details TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_events_policy ON acquisition_upgrade_events(policy_id,at);
  CREATE TABLE IF NOT EXISTS acquisition_upgrade_attempts (
    id TEXT PRIMARY KEY, policy_id TEXT NOT NULL REFERENCES acquisition_upgrade_policies(id),
    policy_revision INTEGER NOT NULL, title_id TEXT NOT NULL, episode_id TEXT, item_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('searching','dispatching','tracking','promoted','refused','failed','superseded')),
    job_id TEXT REFERENCES download_jobs(id), release TEXT, candidate_height INTEGER, provider_edition TEXT,
    incoming TEXT, excluded TEXT NOT NULL DEFAULT '[]', message TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(policy_id,policy_revision)
  );
  CREATE INDEX IF NOT EXISTS acquisition_upgrade_attempts_job ON acquisition_upgrade_attempts(job_id);
`
const ready = new WeakSet<Store>()
/** Idempotent; initialize outside a caller transaction (never memoizes a rollback). */
export function ensureAcquisitionUpgradeSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Reviewed upgrades must be initialized before this transaction.')
  ensureMediaVersionsSchema(store)
  ensureTorrentIdentitySchema(store)
  ensureDownloaderBindingSchema(store)
  ensureMediaClaimSchema(store)
  store.db.exec(SCHEMA)
  store.db.exec(UPGRADE_DESTINATION_SCHEMA)
  ensureUpgradeDefaultsSchema(store)
  ready.add(store)
}
export const ACQUISITION_UPGRADE_SCHEMA = [
  SCHEMA,
  UPGRADE_DESTINATION_SCHEMA,
  UPGRADE_DEFAULTS_SCHEMA,
]

/**
 * Restore contract (the operations CLI repeats these statements inline):
 * policies come back paused and unconfirmed reviews are removed. Attempts,
 * download jobs (including unknown dispatch outcomes), destinations,
 * promotions, resume associations and audit are kept unchanged.
 */
export const ACQUISITION_UPGRADE_RESTORE_SQL = [
  'DELETE FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL',
  "INSERT INTO acquisition_upgrade_events (id,policy_id,revision,action,actor_id,details,at) SELECT lower(hex(randomblob(16))),id,revision,'restored',NULL,'{}',CAST(strftime('%s','now') AS INTEGER)*1000 FROM acquisition_upgrade_policies WHERE state='active'",
  "UPDATE acquisition_upgrade_policies SET state='paused',reason='restored',message='Restored from backup. Review this upgrade again before any new work.',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='active'",
]
export function disableRestoredAcquisitionUpgrades(db: DatabaseSync) {
  if (
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='acquisition_upgrade_policies'",
      )
      .get()
  )
    for (const sql of ACQUISITION_UPGRADE_RESTORE_SQL) db.prepare(sql).run()
}

// ------------------------------------------------------------------ input

const key = z.string().min(1).max(100)
const height = z.union(UPGRADE_HEIGHTS.map((h) => z.literal(h)) as [z.ZodLiteral<480>])
export const upgradeIntentSchema = z
  .object({
    goal: z.enum(['quality', 'edition']),
    minHeight: height,
    maxHeight: height.nullable(),
    dynamicRange: z.enum(['sdr', 'hdr', 'either']),
    minAudioChannels: z.union([z.literal(1), z.literal(2), z.literal(6), z.literal(8)]),
    sources: z.array(z.enum(UPGRADE_SOURCES)).max(UPGRADE_LIMITS.sources),
    targetEdition: z.enum(UPGRADE_EDITIONS).nullable(),
    acceptProviderEdition: z.boolean(),
  })
  .strict()
export const upgradeReviewSchema = z
  .object({ titleId: key, episodeId: key.nullable(), intent: upgradeIntentSchema })
  .strict()
export const upgradeConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
export const upgradePolicyChangeSchema = z
  .object({ expectedRevision: z.number().int().min(1).max(1e9) })
  .strict()
function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input)
  return result.success ? result.data : fail(400, message)
}

// ------------------------------------------------------------------ authority

function requireUpgradeAdmin(store: Store, profile: Profile) {
  // Demo stays disconnected even in fixtures that allow demo acquisition.
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot manage upgrades. Use a native administrator account.')
  requireAcquisitionAdmin(store, profile)
}
/** The administrator a policy was reviewed by, read fresh with account state. */
function policyActor(store: Store, policy: Row): Profile {
  const row =
    store.one(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=? AND p.account_id=? AND p.disabled=0 AND a.disabled=0`,
      policy.actor_id,
      policy.actor_account_id,
    ) ?? fail(403, 'The reviewing administrator is no longer available.')
  const actor = profileDto(row)
  requireUpgradeAdmin(store, actor)
  titleRow(store, actor, policy.title_id)
  return actor
}
function automationOn(store: Store) {
  try {
    const raw = store.one("SELECT value FROM settings WHERE key='automation'")
    return !!raw && JSON.parse(raw.value).acquisition === true
  } catch {
    return false
  }
}

// ------------------------------------------------------------------ facts

const HDR_TRANSFERS = new Set(['smpte2084', 'arib-std-b67'])
/** Facts of the actual bytes from FFprobe JSON. Names are never consulted. */
export function mediaFacts(media: Row): UpgradeMediaFacts {
  const streams: Row[] = Array.isArray(media?.streams) ? media.streams : []
  const video =
    streams.find((s) => s?.codec_type === 'video' && !s.disposition?.attached_pic) ??
    fail(409, 'A valid video stream is required.')
  const width = Number(video.width),
    height = Number(video.height)
  if (!(width > 0) || !(height > 0) || width > 20000 || height > 20000)
    fail(409, 'Valid video dimensions are required.')
  const transfer =
    typeof video.color_transfer === 'string' && /^[a-z0-9-]{1,32}$/.test(video.color_transfer)
      ? (video.color_transfer as string)
      : null
  const dovi =
    Array.isArray(video.side_data_list) &&
    video.side_data_list.some((d: Row) => /dovi|dolby vision/i.test(String(d?.side_data_type)))
  const audio = streams.filter((s) => s?.codec_type === 'audio')
  const channels = Math.max(
    0,
    ...audio.map((s) => (Number.isInteger(s.channels) && s.channels > 0 ? s.channels : 0)),
  )
  const languages = [
    ...new Set(
      audio
        .map((s) => String(s.tags?.language ?? '').toLowerCase())
        .filter((l) => /^[a-z]{2,3}(?:[-_][a-z]{2,4})?$/.test(l)),
    ),
  ].slice(0, 8)
  const duration = Number(media.format?.duration) || Number(video.duration) || 0
  return {
    width,
    height,
    nominalHeight: resolutionHeight(width, height),
    // HDR10/PQ and HLG always signal their transfer; no transfer is SDR video.
    dynamicRange: dovi || (transfer && HDR_TRANSFERS.has(transfer)) ? 'hdr' : 'sdr',
    transfer,
    videoCodec: String(video.codec_name ?? 'video')
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 20),
    audioChannels: channels,
    audioLanguages: languages,
    duration: duration > 0 && duration < 1e6 ? Math.round(duration * 1000) / 1000 : 0,
  }
}

// ------------------------------------------------------------------ editions

const EDITION_PATTERNS: [MediaEdition, RegExp][] = [
  ['directors-cut', /\bdirector'?s?[\s._-]*cut\b/i],
  ['extended', /\bextended(?:[\s._-]*(?:cut|edition|version))?\b/i],
  ['theatrical', /\btheatrical(?:[\s._-]*(?:cut|edition|version))?\b/i],
  ['unrated', /\bunrated\b/i],
  ['remastered', /\bremaster(?:ed)?\b/i],
  ['special', /\bspecial[\s._-]*edition\b/i],
]
/** Edition words Lantern cannot map to one reviewed edition: never eligible. */
const UNKNOWN_EDITION =
  /\b(?:uncut|imax|final[\s._-]*cut|ultimate[\s._-]*(?:cut|edition)|criterion|alternate[\s._-]*(?:cut|ending)|recut|redux|despecialized|fan[\s._-]*edit|open[\s._-]*matte|collector'?s?[\s._-]*edition|anniversary[\s._-]*edition|limited[\s._-]*edition|\d+(?:st|nd|rd|th)[\s._-]*anniversary)\b/i
/** Provider-declared edition words in text that is already outside identity text. */
export function editionClaims(text: string): { claims: MediaEdition[]; unknown: boolean } {
  const bounded = text.slice(0, 500)
  return {
    claims: EDITION_PATTERNS.filter(([, re]) => re.test(bounded)).map(([edition]) => edition),
    unknown: UNKNOWN_EDITION.test(bounded),
  }
}
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/**
 * Release text after the exact title (and year) identity, with the native
 * episode's own name removed, or null when the identity cannot be bounded.
 */
export function labelOutsideIdentity(
  title: Row,
  originalName: string,
  name: string,
  episodeName?: string | null,
) {
  const names = [title.name, originalName].filter(Boolean).map(normalName)
  let rest: string | null = null
  for (const match of name.matchAll(/(?:^|[\s._(\[-])((?:19|20)\d{2})(?=$|[\s._)\]-])/g))
    if (Number(match[1]) === title.year && names.includes(normalName(name.slice(0, match.index)))) {
      rest = name.slice(match.index! + match[0].length)
      break
    }
  if (rest == null)
    for (let end = 1; end <= name.length; end++)
      if (names.includes(normalName(name.slice(0, end)))) {
        rest = name.slice(end)
        break
      }
  if (rest == null) return null
  const words = (episodeName ?? '').split(/[^\p{L}\p{N}']+/u).filter(Boolean)
  if (words.length)
    rest = rest.replace(new RegExp(words.map(escape).join("[\\s._'-]+"), 'giu'), ' ')
  return rest
}

// ------------------------------------------------------------------ sources

const CONTAINERS: Record<string, string> = {
  'video/mp4': 'MP4',
  'video/x-matroska': 'Matroska',
  'video/webm': 'WebM',
  'video/quicktime': 'QuickTime',
}
const originOf = (value: string): UpgradeSourceSummary['origin'] =>
  value === 'library' || value === 'download' || value === 'demo' ? value : 'other'
const edition = (value: unknown): MediaEdition | null =>
  typeof value === 'string' && value in EDITION_NAMES ? (value as MediaEdition) : null
function tableExists(store: Store, name: string) {
  return !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
}
function labelOf(store: Store, fileId: string) {
  return tableExists(store, 'media_version_labels')
    ? store.one('SELECT label,edition,revision FROM media_version_labels WHERE file_id=?', fileId)
    : undefined
}
function bindingRevision(store: Store, fileId: string) {
  return tableExists(store, 'file_binding_current')
    ? Number(
        store.one('SELECT revision FROM file_binding_current WHERE file_id=?', fileId)?.revision ??
          0,
      )
    : 0
}
/** A joined episode (docs/episode-parts.md) is never an upgrade source; see itemCondition. */
type Entry = Exclude<NonNullable<ReturnType<typeof defaultVersionEntry>>, { kind: 'parts' }>
function summary(
  store: Store,
  entry: Entry,
  ordinal: number,
  titleId: string,
): UpgradeSourceSummary {
  const label = labelOf(store, entry.file.id)
  const labelText = (label?.label as string | null) ?? null,
    editionValue = edition(label?.edition)
  const latest = promotionsFor(store, titleId).find(
    (p) => (p.episode_id ?? null) === (entry.file.episode_id ?? null),
  )
  return {
    versionKey: entry.key,
    sourceKind: entry.kind,
    displayName: versionDisplayName(labelText, editionValue, ordinal),
    resolution: entry.file.resolution ?? null,
    duration: entry.kind === 'segment' ? entry.segment.duration : Number(entry.file.duration) || 0,
    container: CONTAINERS[entry.file.mime] ?? 'Video file',
    origin: originOf(entry.file.source),
    label: labelText,
    edition: editionValue,
    fromUpgrade: latest?.to_file_id === entry.file.id && entry.kind === 'file',
  }
}
/** Why no upgrade can be reviewed for an item now, or null. Metadata only, no probe. */
function itemCondition(store: Store, titleId: string, episodeId: string | null) {
  // A reviewed multipart episode keeps its exact membership: no upgrade may
  // replace or reorder its files, and none is offered for it yet.
  if (episodeId && partsManaged(store, episodeId))
    return {
      blocked:
        'This episode is joined from reviewed files. Reviewed upgrades are not available for joined episodes; nothing is changed.',
    }
  const entry = defaultVersionEntry(store, titleId, episodeId)
  if (entry?.kind === 'parts')
    return {
      blocked:
        'This episode is joined from reviewed files. Reviewed upgrades are not available for joined episodes; nothing is changed.',
    }
  if (!entry)
    return {
      blocked:
        'No playable version is available for this item. Missing, unreadable or held media is a review condition, never evidence that it may be replaced.',
    }
  if (entry.file.source === 'demo') return { blocked: 'Preview samples cannot be upgraded.' }
  const unavailable = store
    .all('SELECT path,present FROM files WHERE title_id=? AND episode_id IS ?', titleId, episodeId)
    .filter((f) => !f.present || !readableMedia(store, f.path)).length
  if (unavailable)
    return {
      entry,
      blocked: `${unavailable === 1 ? 'One version' : `${unavailable} versions`} of this item ${unavailable === 1 ? 'is' : 'are'} missing, unreadable or held for review. Resolve that first; unavailable media is never treated as replaceable.`,
    }
  return { entry, blocked: null as string | null }
}

type Binding = {
  titleId: string
  episodeId: string | null
  itemId: string
  source: {
    key: string
    kind: 'file' | 'segment'
    fileId: string
    segmentId: string | null
    libraryId: string | null
    device: string
    inode: string
    size: string
    mtime: string
    labelRevision: number
    edition: MediaEdition | null
    bindingRevision: number
  }
  policySignature: string
  settings: string
  downloader: { kind: string; endpoint: string } | null
  promotion: string | null
}
function settingsSignature(store: Store) {
  const o = store.options as AcquisitionOptions
  const d = currentDownloader(store)
  return digest(
    JSON.stringify([
      'upgrade-settings-v1',
      d?.kind ?? null,
      d?.endpoint ?? null,
      o.downloadRoot ?? null,
      o.downloadClientPath ?? null,
      o.prowlarrUrl ?? null,
      o.ptPtIndexerId ?? null,
      ...(o.ptPtIndexerName?.trim() ? [normalName(o.ptPtIndexerName)] : []),
    ]),
  )
}
/** Metadata-only database facts of a bound source (safe inside a transaction). */
function dbFacts(
  store: Store,
  titleId: string,
  episodeId: string | null,
  fileId: string,
  segmentId: string | null = null,
) {
  const file = store.one('SELECT * FROM files WHERE id=?', fileId)
  const label = labelOf(store, fileId)
  const latest = promotionsFor(store, titleId).find((p) => (p.episode_id ?? null) === episodeId)
  const d = currentDownloader(store)
  // A reviewed range belongs to its episode through its segment row, not the container.
  const segment = segmentId
    ? store.one(
        'SELECT s.episode_id,c.file_id FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id WHERE s.id=?',
        segmentId,
      )
    : null
  return {
    present:
      !!file &&
      !!file.present &&
      file.title_id === titleId &&
      (segmentId
        ? !!segment && segment.file_id === fileId && segment.episode_id === episodeId
        : (file.episode_id ?? null) === episodeId),
    labelRevision: Number(label?.revision ?? 0),
    edition: edition(label?.edition),
    bindingRevision: bindingRevision(store, fileId),
    settings: settingsSignature(store),
    downloader: d ? { kind: d.kind, endpoint: d.endpoint } : null,
    promotion: latest?.id ?? null,
  }
}
/** Full live binding: catalogue default (readability is filesystem metadata) and physical identity. */
function liveBinding(store: Store, title: Row, episodeId: string | null): Binding {
  const condition = itemCondition(store, title.id, episodeId)
  if (condition.blocked || !condition.entry) fail(409, condition.blocked!)
  const entry = condition.entry!
  let identity: ReturnType<typeof catalogueIdentity>
  try {
    identity = catalogueIdentity(entry.file.path)
  } catch {
    return fail(409, 'The current version is no longer readable. Nothing was changed.')
  }
  const facts = dbFacts(
    store,
    title.id,
    episodeId,
    entry.file.id,
    entry.kind === 'segment' ? entry.segment.row.id : null,
  )
  return {
    titleId: title.id,
    episodeId,
    itemId: episodeId ?? title.id,
    source: {
      key: entry.key,
      kind: entry.kind,
      fileId: entry.file.id,
      segmentId: entry.kind === 'segment' ? entry.segment.row.id : null,
      libraryId: entry.file.library_id ?? null,
      device: identity.device,
      inode: identity.inode,
      size: identity.size,
      mtime: identity.mtime,
      labelRevision: facts.labelRevision,
      edition: facts.edition,
      bindingRevision: facts.bindingRevision,
    },
    policySignature: acquisitionPolicy(store, title).signature,
    settings: facts.settings,
    downloader: facts.downloader,
    promotion: facts.promotion,
  }
}
/** First difference between a bound and a current binding, as a pause reason. */
function bindingChange(bound: Binding, now: Binding) {
  if (JSON.stringify(bound.source) !== JSON.stringify(now.source))
    return bound.source.fileId === now.source.fileId && bound.source.key === now.source.key
      ? bound.source.labelRevision !== now.source.labelRevision
        ? 'The current version’s reviewed label changed.'
        : bound.source.bindingRevision !== now.source.bindingRevision
          ? 'The current version’s catalogue binding changed.'
          : 'The current version changed on disk.'
      : 'The default version of this item changed.'
  if (bound.policySignature !== now.policySignature)
    return 'The title’s acquisition, language or source-numbering policy changed.'
  if (
    bound.settings !== now.settings ||
    JSON.stringify(bound.downloader) !== JSON.stringify(now.downloader)
  )
    return 'The downloader, download folders or indexer configuration changed.'
  if (bound.promotion !== now.promotion) return 'Another upgrade changed this item’s default.'
  return null
}
/** Database-only binding recheck, for use inside write transactions. */
function bindingChangeInDb(store: Store, title: Row, bound: Binding) {
  const facts = dbFacts(
    store,
    bound.titleId,
    bound.episodeId,
    bound.source.fileId,
    bound.source.segmentId,
  )
  if (!facts.present) return 'The current version is no longer catalogued for this item.'
  if (facts.labelRevision !== bound.source.labelRevision)
    return 'The current version’s reviewed label changed.'
  if (facts.bindingRevision !== bound.source.bindingRevision)
    return 'The current version’s catalogue binding changed.'
  if (acquisitionPolicy(store, title).signature !== bound.policySignature)
    return 'The title’s acquisition, language or source-numbering policy changed.'
  if (
    facts.settings !== bound.settings ||
    JSON.stringify(facts.downloader) !== JSON.stringify(bound.downloader)
  )
    return 'The downloader, download folders or indexer configuration changed.'
  if (facts.promotion !== bound.promotion) return 'Another upgrade changed this item’s default.'
  return null
}
const claimedOf = (b: Binding) => ({
  fileId: b.source.fileId,
  libraryId: b.source.libraryId,
  device: b.source.device,
  inode: b.source.inode,
})

// ------------------------------------------------------------------ intent rules

type Context = {
  title: Row
  originalName: string
  episode: Row | null
  intent: UpgradeIntent
  facts: UpgradeMediaFacts
  currentEdition: MediaEdition | null
}
/** Refusals of an intent against the current facts and title policy (review time). */
function intentProblems(context: Context, acquisition: ReturnType<typeof acquisitionPolicy>) {
  const { intent, facts, currentEdition } = context
  const problems: string[] = []
  if (acquisition.audio === 'blocked') problems.push(...acquisition.reasons)
  if (intent.maxHeight != null && intent.maxHeight < intent.minHeight)
    problems.push('The maximum resolution must not be below the minimum.')
  if (new Set(intent.sources).size !== intent.sources.length)
    problems.push('Choose each source type once.')
  if (intent.goal === 'quality') {
    if (intent.targetEdition)
      problems.push('A quality upgrade keeps the current cut; choose “Switch edition” instead.')
    if (intent.minHeight <= facts.nominalHeight)
      problems.push(
        `The current version is already ${facts.nominalHeight}p. Choose a minimum above it.`,
      )
    if (currentEdition && !intent.acceptProviderEdition)
      problems.push(
        `The current version is reviewed as ${EDITION_NAMES[currentEdition]}. A quality upgrade must keep that cut, which only a provider edition assertion can indicate. Accept provider edition assertions, or review the label first.`,
      )
  } else {
    if (!intent.targetEdition) problems.push('Choose the edition to switch to.')
    else if (currentEdition === intent.targetEdition)
      problems.push(`The current version is already reviewed as ${EDITION_NAMES[currentEdition]}.`)
    if (!intent.acceptProviderEdition)
      problems.push(
        'An edition switch can only be found from provider-declared edition evidence. Accept provider edition assertions to continue.',
      )
    if (intent.minHeight < facts.nominalHeight)
      problems.push(
        `An upgrade never lowers quality: the current version is ${facts.nominalHeight}p.`,
      )
  }
  if (acquisition.maxHeight != null && intent.minHeight > acquisition.maxHeight)
    problems.push(
      `The title’s acquisition policy caps resolution at ${acquisition.maxHeight}p. Change that policy first.`,
    )
  return problems
}
const HDR_NAME = /\b(?:hdr(?:10\+?)?|dv|dovi|dolby[\s._-]*vision|hlg)\b/i
const SOURCE_NAMES: Record<string, RegExp> = {
  remux: /\bremux\b/i,
  bluray: /\b(?:blu[\s._-]*ray|bdrip|brrip|bd(?:25|50|remux)?)\b/i,
  web: /\bweb(?:[\s._-]*(?:dl|rip))?\b/i,
  hdtv: /\bhdtv\b/i,
  dvd: /\bdvd(?:rip|5|9|r)?\b/i,
}
type Verdict =
  { ok: true; providerEdition: MediaEdition | null; height: number } | { ok: false; reason: string }
/**
 * Whether one search candidate may be dispatched automatically. Every
 * ordinary identity/indexer/audio/camera/resolution rule stays in force
 * (`rejected`/`warnings`); names are candidate evidence only.
 */
function verdict(
  store: Store,
  context: Context,
  candidate: ReleaseCandidate,
  release: Row,
): Verdict {
  const { title, intent, facts, episode, currentEdition } = context
  let warnings = candidate.warnings
  if (title.kind === 'series') {
    // The reviewed native scope is the one episode, never a request's seasons.
    const match = seriesReleaseMatch(store, title.id, release, [episode!.season])
    warnings = warnings.filter((w) => w !== SERIES_WARNING && w !== candidate.series?.message)
    if (!match.automatic) return { ok: false, reason: match.message }
    if (match.episodeIds.length !== 1 || match.episodeIds[0] !== episode!.id)
      return {
        ok: false,
        reason: 'Upgrades only take a release of exactly this one native episode.',
      }
  }
  if (candidate.rejected.length) return { ok: false, reason: candidate.rejected.join(' ') }
  if (warnings.length) return { ok: false, reason: warnings.join(' ') }
  if (!((candidate.seeders ?? 0) > 0)) return { ok: false, reason: 'No seeders.' }
  const h = candidate.height
  if (h == null) return { ok: false, reason: 'The release does not declare its resolution.' }
  if (h < intent.minHeight || (intent.maxHeight != null && h > intent.maxHeight))
    return { ok: false, reason: 'Outside the reviewed resolution range.' }
  if (intent.goal === 'quality' ? h <= facts.nominalHeight : h < facts.nominalHeight)
    return { ok: false, reason: 'Not above the current version’s actual resolution.' }
  const label = labelOutsideIdentity(
    title,
    context.originalName,
    String(release.title ?? candidate.name),
    episode?.name,
  )
  if (label == null)
    return { ok: false, reason: 'The release name does not bound its title identity.' }
  const hdr = HDR_NAME.test(label)
  if (intent.dynamicRange === 'sdr' && hdr)
    return { ok: false, reason: 'The release declares HDR; the review requires SDR.' }
  if (intent.dynamicRange === 'hdr' && !hdr)
    return { ok: false, reason: 'The release does not declare HDR.' }
  if (intent.sources.length && !intent.sources.some((s) => SOURCE_NAMES[s].test(label)))
    return { ok: false, reason: 'The release does not declare a reviewed source type.' }
  const claimed = editionClaims(label)
  if (claimed.unknown || claimed.claims.length > 1)
    return { ok: false, reason: 'Conflicting or unrecognised edition claims.' }
  const claim = claimed.claims[0] ?? null
  const wanted = intent.goal === 'edition' ? intent.targetEdition : currentEdition
  if (claim !== wanted)
    return {
      ok: false,
      reason: wanted
        ? `The release does not declare ${EDITION_NAMES[wanted]} unambiguously.`
        : 'The release declares an edition while the current cut is unknown.',
    }
  if (claim && !intent.acceptProviderEdition)
    return { ok: false, reason: 'Provider edition assertions are not accepted.' }
  return { ok: true, providerEdition: claim, height: h }
}
class UpgradeRefusal extends HttpError {}
/** Actual incoming facts against the reviewed intent and the current facts. */
function verifyIncoming(context: Context, incoming: UpgradeMediaFacts, advertised: number | null) {
  const { intent, facts } = context
  const refuse = (message: string) => {
    throw new UpgradeRefusal(409, `${message} The download was kept; nothing was imported.`)
  }
  if (advertised != null && incoming.nominalHeight < advertised)
    refuse(
      `The actual video is ${incoming.nominalHeight}p, below the release’s ${advertised}p label.`,
    )
  if (
    incoming.nominalHeight < intent.minHeight ||
    (intent.maxHeight != null && incoming.nominalHeight > intent.maxHeight)
  )
    refuse(`The actual video is ${incoming.nominalHeight}p, outside the reviewed range.`)
  if (
    intent.goal === 'quality'
      ? incoming.nominalHeight <= facts.nominalHeight
      : incoming.nominalHeight < facts.nominalHeight
  )
    refuse(
      `The actual video is ${incoming.nominalHeight}p, not above the current ${facts.nominalHeight}p.`,
    )
  if (intent.dynamicRange !== 'either' && incoming.dynamicRange !== intent.dynamicRange)
    refuse(
      `The actual video is ${incoming.dynamicRange.toUpperCase()}; the review requires ${intent.dynamicRange.toUpperCase()}.`,
    )
  if (incoming.audioChannels < intent.minAudioChannels)
    refuse(
      `The actual audio is ${channelLabel(incoming.audioChannels)}; the review requires at least ${channelLabel(intent.minAudioChannels)}.`,
    )
}

// ------------------------------------------------------------------ rows and DTOs

function policyFor(store: Store, titleId: string, itemId: string) {
  return store.one(
    'SELECT * FROM acquisition_upgrade_policies WHERE title_id=? AND item_id=?',
    titleId,
    itemId,
  )
}
function policyDto(store: Store, row: Row): UpgradePolicy {
  return {
    id: row.id,
    revision: row.revision,
    state: row.state,
    message:
      row.state === 'satisfied' && row.reason === 'completed'
        ? 'Completed: this policy promoted its upgrade. It will not upgrade again on its own.'
        : row.message,
    intent: JSON.parse(row.intent),
    actorName: store.one('SELECT name FROM profiles WHERE id=?', row.actor_id)?.name ?? null,
    updatedAt: row.updated_at,
  }
}
function attemptDto(store: Store, row: Row): UpgradeAttempt {
  const job = row.job_id ? store.one('SELECT * FROM download_jobs WHERE id=?', row.job_id) : null
  return {
    id: row.id,
    revision: row.policy_revision,
    state: row.state,
    message: row.message,
    release: row.release ?? null,
    candidateHeight: row.candidate_height ?? null,
    providerEdition: edition(row.provider_edition),
    job: job
      ? {
          state: job.state,
          progress: Math.round(Number(job.progress) * 100),
          message: job.message,
          downloader: jobDownloader(store, job).label,
        }
      : null,
    incoming: row.incoming ? JSON.parse(row.incoming) : null,
    updatedAt: row.updated_at,
  }
}
function latestAttempt(store: Store, policyId: string) {
  return store.one(
    'SELECT * FROM acquisition_upgrade_attempts WHERE policy_id=? ORDER BY policy_revision DESC LIMIT 1',
    policyId,
  )
}
/** Profiles whose saved place on `key` (unfinished) keeps them on it. Count only. */
function continuingProfiles(
  store: Store,
  titleId: string,
  itemId: string,
  key: string,
  fileId: string | null,
) {
  const profiles = new Set<string>()
  for (const p of store.all(
    'SELECT profile_id,position,completed,activity_order FROM progress WHERE title_id=? AND item_id=?',
    titleId,
    itemId,
  )) {
    const rows: Row[] = [
      ...store
        .all(
          'SELECT file_id,position,completed,progress_order FROM media_version_progress WHERE profile_id=? AND title_id=? AND item_id=?',
          p.profile_id,
          titleId,
          itemId,
        )
        .map((r) => ({ ...r, key: fileVersionKey(r.file_id) })),
      ...(tableExists(store, 'episode_segment_progress')
        ? store
            .all(
              'SELECT segment_id,position,completed,progress_order FROM episode_segment_progress WHERE profile_id=? AND title_id=? AND item_id=?',
              p.profile_id,
              titleId,
              itemId,
            )
            .map((r) => ({ ...r, key: segmentVersionKey(r.segment_id) }))
        : []),
    ].sort((a: Row, b: Row) => b.progress_order - a.progress_order)
    const latest = rows[0]
    const legacy = !latest || Number(p.activity_order) > latest.progress_order
    if (legacy) {
      const association = store.one(
        'SELECT file_id FROM media_default_resume_associations WHERE profile_id=? AND title_id=? AND item_id=? AND activity_order=? LIMIT 1',
        p.profile_id,
        titleId,
        itemId,
        Number(p.activity_order),
      )
      const owner = association
        ? fileVersionKey(association.file_id)
        : fileId
          ? fileVersionKey(fileId)
          : null
      if (owner === key && !p.completed && Number(p.position) > 0) profiles.add(p.profile_id)
    } else if (latest.key === key && !latest.completed && latest.position > 0)
      profiles.add(p.profile_id)
  }
  return profiles.size
}
function promotionDtos(
  store: Store,
  titleId: string,
  episodeId: string | null,
): UpgradePromotion[] {
  return promotionsFor(store, titleId)
    .filter((p) => (p.episode_id ?? null) === episodeId)
    .slice(0, 5)
    .map((p) => {
      const name = (fileId: string | null, fallback: string) => {
        if (!fileId) return fallback
        const label = labelOf(store, fileId)
        return (
          label?.label ||
          (edition(label?.edition) ? EDITION_NAMES[edition(label?.edition)!] : fallback)
        )
      }
      const to = store.one('SELECT resolution FROM files WHERE id=?', p.to_file_id)
      return {
        id: p.id,
        at: p.at,
        from: p.from_version_key
          ? {
              versionKey: p.from_version_key,
              displayName: name(
                p.from_file_id,
                p.from_file_id ? 'Former default' : 'Former episode range',
              ),
            }
          : null,
        to: {
          versionKey: fileVersionKey(p.to_file_id),
          displayName: name(p.to_file_id, 'Upgraded version'),
          resolution: to?.resolution ?? null,
        },
        providerEdition: edition(p.provider_edition),
        continuingProfiles: p.from_version_key
          ? continuingProfiles(store, titleId, p.item_id, p.from_version_key, null)
          : 0,
      }
    })
}

// ------------------------------------------------------------------ status

function itemRows(store: Store, title: Row, query: URLSearchParams) {
  if (title.kind !== 'series') {
    if (query.has('cursor')) fail(400, 'A film has one item.')
    return { items: [{ episode: null as Row | null }], next: null as string | null }
  }
  const limit = query.has('limit') ? Number(query.get('limit')) : UPGRADE_LIMITS.pageSize
  if (!Number.isInteger(limit) || limit < 1 || limit > UPGRADE_LIMITS.maxPageSize)
    fail(400, `Choose a page size between one and ${UPGRADE_LIMITS.maxPageSize}.`)
  let after: { season: number; number: number; id: string } | null = null
  const raw = query.get('cursor')
  if (raw) {
    try {
      if (raw.length > 300 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error()
      const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString())
      if (
        Object.keys(parsed).sort().join() !== 'id,number,season,title' ||
        parsed.title !== title.id ||
        !Number.isInteger(parsed.season) ||
        !Number.isInteger(parsed.number) ||
        typeof parsed.id !== 'string' ||
        parsed.id.length > 100
      )
        throw new Error()
      after = parsed
    } catch {
      fail(400, 'This page cursor is invalid for this title.')
    }
  }
  // Only native episodes with catalogued media; no episode identity is inferred.
  const rows = store.all(
    `SELECT e.* FROM episodes e WHERE e.title_id=? AND (EXISTS (SELECT 1 FROM files f WHERE f.title_id=e.title_id AND f.episode_id=e.id)
       OR EXISTS (SELECT 1 FROM episode_file_segments s WHERE s.episode_id=e.id))
     AND (? IS NULL OR e.season>? OR (e.season=? AND (e.number>? OR (e.number=? AND e.id>?))))
     ORDER BY e.season,e.number,e.id LIMIT ?`,
    title.id,
    after?.season ?? null,
    after?.season ?? 0,
    after?.season ?? 0,
    after?.number ?? 0,
    after?.number ?? 0,
    after?.id ?? '',
    limit + 1,
  )
  const page = rows.slice(0, limit),
    last = page.at(-1)
  return {
    items: page.map((episode) => ({ episode })),
    next:
      rows.length > limit && last
        ? Buffer.from(
            JSON.stringify({
              title: title.id,
              season: last.season,
              number: last.number,
              id: last.id,
            }),
          ).toString('base64url')
        : null,
  }
}
function itemDto(store: Store, title: Row, episode: Row | null): UpgradeItem {
  const episodeId = episode?.id ?? null,
    itemId = episodeId ?? title.id
  const condition = itemCondition(store, title.id, episodeId)
  const policy = policyFor(store, title.id, itemId)
  const attempt = policy ? latestAttempt(store, policy.id) : undefined
  return {
    episodeId,
    season: episode?.season ?? null,
    number: episode?.number ?? null,
    name: episode?.name ?? title.name,
    current: condition.entry ? summary(store, condition.entry, 1, title.id) : null,
    blocked: condition.blocked,
    versions:
      Number(
        store.one(
          'SELECT COUNT(*) n FROM files WHERE title_id=? AND episode_id IS ? AND present=1',
          title.id,
          episodeId,
        )!.n,
      ) +
      (episodeId
        ? Number(
            store.one('SELECT COUNT(*) n FROM episode_file_segments WHERE episode_id=?', episodeId)!
              .n,
          )
        : 0),
    policy: policy ? policyDto(store, policy) : null,
    attempt: attempt ? attemptDto(store, attempt) : null,
    promotions: promotionDtos(store, title.id, episodeId),
  }
}
export function upgradeStatus(
  store: Store,
  profile: Profile,
  titleId: string,
  query = new URLSearchParams(),
): UpgradeStatus {
  ensureAcquisitionUpgradeSchema(store)
  requireUpgradeAdmin(store, profile)
  const title = titleRow(store, profile, titleId)
  const acquisition = acquisitionPolicy(store, title)
  const status = downloaderStatus(store)
  const { items, next } = itemRows(store, title, query)
  return {
    titleId: title.id,
    titleName: title.name,
    kind: title.kind,
    automation: automationOn(store),
    configured: !acquisitionConfiguration(store).length,
    downloader: { label: status.label, ready: status.ready },
    acquisition: {
      audio: acquisition.audio,
      originalLanguage: acquisition.originalLanguage,
      minHeight: acquisition.minHeight,
      maxHeight: acquisition.maxHeight,
    },
    items: items.map((i) => itemDto(store, title, i.episode)),
    nextCursor: next,
  }
}

// ------------------------------------------------------------------ review

function targetItem(store: Store, title: Row, episodeId: string | null) {
  if (title.kind === 'series') {
    if (!episodeId) fail(400, 'Choose the exact episode to upgrade.')
    return (
      store.one('SELECT * FROM episodes WHERE id=? AND title_id=?', episodeId, title.id) ??
      fail(404, 'This episode is not part of this series.')
    )
  }
  if (episodeId) fail(400, 'A film has no episodes. Choose the film itself.')
  return null
}
function originalName(store: Store, titleId: string) {
  const metadata = store.one('SELECT details FROM title_metadata WHERE title_id=?', titleId)
  try {
    return metadata ? String(JSON.parse(metadata.details).originalName ?? '') : ''
  } catch {
    return ''
  }
}
/** Unfinished upgrade download of an earlier revision that a new review keeps tracking. */
function continuingJob(store: Store, policy: Row | undefined) {
  if (!policy) return null
  const attempt = latestAttempt(store, policy.id)
  if (!attempt?.job_id || !['tracking', 'dispatching'].includes(attempt.state)) return null
  const job = store.one('SELECT * FROM download_jobs WHERE id=?', attempt.job_id)
  if (!job || ['failed', 'imported'].includes(job.state)) return null
  return { attempt, job }
}
type ReviewBody = {
  titleId: string
  episodeId: string | null
  itemId: string
  intent: UpgradeIntent
  binding: Binding
  facts: UpgradeMediaFacts
  revision: number
  continues: string | null
}

/**
 * Reviews one upgrade. Probes the current source under a held source claim
 * and writes only an expiring review row; no policy, label, job or provider
 * request is created. Confirmation needs this exact review within ten minutes.
 */
export async function reviewUpgrade(
  store: Store,
  fresh: () => Profile,
  input: unknown,
  now = Date.now(),
): Promise<UpgradeReview> {
  ensureAcquisitionUpgradeSchema(store)
  const proposal = valid(upgradeReviewSchema, input, 'Check the upgrade choices and try again.')
  let profile = fresh()
  requireUpgradeAdmin(store, profile)
  let title = titleRow(store, profile, proposal.titleId)
  assertNativeScope(store, title.id)
  const episode = targetItem(store, title, proposal.episodeId)
  const episodeId = episode?.id ?? null
  const first = liveBinding(store, title, episodeId)
  const condition = itemCondition(store, title.id, episodeId)
  const entry = condition.entry!
  // The review holds the current source from before FFprobe until it closes.
  const claim = acquireMediaClaim(store, 'conversion', sourceScope(claimedOf(first)))
  try {
    profile = fresh()
    requireUpgradeAdmin(store, profile)
    title = titleRow(store, profile, title.id)
    if (bindingChange(first, liveBinding(store, title, episodeId)))
      fail(409, 'This item changed while the review was prepared. Review it again.')
    const media = await inspectImportedMedia(store, entry.file.path, claim)
    const facts = mediaFacts(media)
    // Fresh authority and source after the probe wait.
    profile = fresh()
    requireUpgradeAdmin(store, profile)
    title = titleRow(store, profile, title.id)
    const binding = liveBinding(store, title, episodeId)
    if (bindingChange(first, binding))
      fail(409, 'This item changed while the review was prepared. Review it again.')
    claim.check()
    const intent = proposal.intent
    const acquisition = acquisitionPolicy(store, title)
    const context: Context = {
      title,
      originalName: originalName(store, title.id),
      episode,
      intent,
      facts,
      currentEdition: binding.source.edition,
    }
    const problems = intentProblems(context, acquisition)
    if (problems.length) fail(409, problems.join(' '))
    const policy = policyFor(store, title.id, binding.itemId)
    const continues = continuingJob(store, policy)
    const revision = (policy?.revision ?? 0) + 1
    const reviewId = id(),
      expiresAt = now + REVIEW_MS
    const body: ReviewBody = {
      titleId: title.id,
      episodeId,
      itemId: binding.itemId,
      intent,
      binding,
      facts,
      revision,
      continues: continues?.job.id ?? null,
    }
    const reviewDigest = digest(
      JSON.stringify([
        'acquisition-upgrade-v1',
        reviewId,
        profile.id,
        profile.accountId,
        body,
        expiresAt,
      ]),
    )
    const current = { ...summary(store, entry, 1, title.id), facts }
    const labelName = current.label ?? (current.edition ? EDITION_NAMES[current.edition] : null)
    const conditions: string[] = []
    if (intent.goal === 'edition')
      conditions.push(
        `The switch to ${EDITION_NAMES[intent.targetEdition!]} relies on the provider’s declared edition. Lantern does not verify which cut the new bytes are; the claim must be unambiguous and outside the title${episode ? ' and episode' : ''} name.`,
      )
    else if (current.edition)
      conditions.push(
        `The quality upgrade keeps ${EDITION_NAMES[current.edition]} only as a provider assertion: the release must declare exactly that edition.`,
      )
    else
      conditions.push(
        'The current cut is unknown and stays unknown: releases declaring any edition are refused, and Lantern does not claim the new file is the same cut.',
      )
    if (intent.dynamicRange !== 'either' && intent.dynamicRange !== facts.dynamicRange)
      conditions.push(
        `Dynamic range changes explicitly from ${facts.dynamicRange.toUpperCase()} to ${intent.dynamicRange.toUpperCase()}.`,
      )
    if (intent.minAudioChannels < facts.audioChannels)
      conditions.push(
        `Audio may drop from ${channelLabel(facts.audioChannels)} to ${channelLabel(intent.minAudioChannels)}.`,
      )
    if (!automationOn(store))
      conditions.push(
        'Acquisition automation is off. This policy waits until an administrator turns automation on; confirming does not turn it on.',
      )
    const continuing = continuingProfiles(
      store,
      title.id,
      binding.itemId,
      binding.source.key,
      entry.kind === 'file' ? entry.file.id : null,
    )
    const review: UpgradeReview = {
      id: reviewId,
      digest: reviewDigest,
      createdAt: now,
      expiresAt,
      titleId: title.id,
      episodeId,
      itemName: episode ? `S${episode.season}E${episode.number} · ${episode.name}` : title.name,
      current,
      intent,
      acquisition: {
        audio: acquisition.audio,
        originalLanguage: acquisition.originalLanguage,
        minHeight: acquisition.minHeight,
        maxHeight: acquisition.maxHeight,
      },
      downloader: downloaderStatus(store).label,
      completion:
        intent.goal === 'quality'
          ? `Completes after one release of ${heightLabel(intent.minHeight)}${intent.maxHeight ? ` to ${heightLabel(intent.maxHeight)}` : ' or higher'} is probed, imported and made the default. It then stops; it never upgrades again on its own.`
          : `Completes after one provider-declared ${EDITION_NAMES[intent.targetEdition!]} release of at least ${heightLabel(intent.minHeight)} is probed, imported and made the default. It then stops.`,
      conditions,
      effects: {
        retained:
          'The current version stays: its file, bytes, links, location, label, catalogue binding, import record, downloader seeding, subtitles, and every profile’s positions and history. Nothing is deleted, moved, renamed or removed from the downloader.',
        defaultChange: `The upgraded file becomes the default for future starts of this ${episode ? 'episode' : 'film'} and is listed first. Open players keep playing what they opened.`,
        continuingProfiles: continuing,
        olderApps:
          'Positions are never moved between versions. Apps that predate version support cannot save progress for this item after the upgrade and are asked to update.',
        labels: labelName
          ? `The current version keeps its reviewed label “${labelName}”. The new file is not labelled; review its label afterwards.`
          : 'Neither version gets a label. Review labels separately; a provider-declared edition is shown as a provider assertion only.',
      },
      continuesDownload: continues
        ? { state: continues.job.state, release: continues.job.release_title }
        : null,
      revision,
    }
    store.transaction(() => {
      claim.check()
      store.run(
        'DELETE FROM acquisition_upgrade_reviews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
        now,
        now - REPLAY_MS,
      )
      store.run(
        'DELETE FROM acquisition_upgrade_reviews WHERE profile_id=? AND confirmed_at IS NULL',
        profile.id,
      )
      store.run(
        'DELETE FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM acquisition_upgrade_reviews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)',
      )
      store.run(
        'INSERT INTO acquisition_upgrade_reviews (id,digest,profile_id,account_id,title_id,episode_id,item_id,body,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        reviewId,
        reviewDigest,
        profile.id,
        profile.accountId,
        title.id,
        episodeId,
        binding.itemId,
        JSON.stringify({ body, review }),
        now,
        expiresAt,
      )
    })
    return review
  } finally {
    // inspectImportedMedia settles only after the probe and inherited output close.
    claim.release()
  }
}

/** “Keep current”: forget this pending review. Nothing else is written. */
export function cancelUpgradeReview(store: Store, fresh: () => Profile, reviewId: string) {
  ensureAcquisitionUpgradeSchema(store)
  if (!ID.test(reviewId)) fail(404, 'This review is unavailable.')
  const profile = fresh()
  requireUpgradeAdmin(store, profile)
  const removed = store.run(
    'DELETE FROM acquisition_upgrade_reviews WHERE id=? AND profile_id=? AND account_id=? AND confirmed_at IS NULL',
    reviewId,
    profile.id,
    profile.accountId,
  )
  return { cancelled: Number(removed.changes) > 0 }
}

// ------------------------------------------------------------------ confirm

function event(
  store: Store,
  policyId: string,
  revision: number,
  action: string,
  actorId: string | null,
  details: Row,
  at = Date.now(),
) {
  store.run(
    'INSERT INTO acquisition_upgrade_events (id,policy_id,revision,action,actor_id,details,at) VALUES (?,?,?,?,?,?,?)',
    id(),
    policyId,
    revision,
    action,
    actorId,
    JSON.stringify(details),
    at,
  )
}
/**
 * Confirms one exact review. The current source is claimed in its own short
 * transaction, then the actor, source identity (metadata) and every bound
 * fact are rechecked; the policy is written in one transaction. Confirming
 * the same review again replays its receipt. No provider is contacted.
 */
export function confirmUpgrade(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  input: unknown,
  now = Date.now(),
): UpgradeReceipt {
  ensureAcquisitionUpgradeSchema(store)
  if (!ID.test(reviewId)) fail(404, 'This review is unavailable. Review the upgrade again.')
  const confirmation = valid(
    upgradeConfirmSchema,
    input,
    'Acknowledge the upgrade review before confirming it.',
  )
  const pending = (() => {
    const profile = fresh()
    requireUpgradeAdmin(store, profile)
    const row = store.one(
      'SELECT body FROM acquisition_upgrade_reviews WHERE id=? AND profile_id=? AND account_id=? AND digest=? AND confirmed_at IS NULL AND expires_at>?',
      reviewId,
      profile.id,
      profile.accountId,
      confirmation.digest,
      now,
    )
    return row ? (JSON.parse(row.body).body as ReviewBody) : null
  })()
  return withSourceClaimSync(store, pending ? claimedOf(pending.binding) : null, (owner) => {
    // Fresh after the claim, which may have waited for another writer.
    const profile = fresh()
    requireUpgradeAdmin(store, profile)
    if (pending) assertNativeScope(store, pending.titleId)
    if (pending && owner) {
      const title = titleRow(store, profile, pending.titleId)
      const change = bindingChange(pending.binding, liveBinding(store, title, pending.episodeId))
      if (change) fail(409, `${change} Review the upgrade again.`)
    }
    return store.transaction(() =>
      commitConfirm(store, fresh, reviewId, confirmation.digest, owner?.claim ?? null, now),
    )
  })
}
function receipt(
  store: Store,
  policyId: string,
  replayed: boolean,
  confirmedAt: number,
): UpgradeReceipt {
  return {
    policy: policyDto(
      store,
      store.one('SELECT * FROM acquisition_upgrade_policies WHERE id=?', policyId)!,
    ),
    replayed,
    confirmedAt,
  }
}
function commitConfirm(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  reviewDigest: string,
  claim: MediaClaim | null,
  now: number,
): UpgradeReceipt {
  const profile = fresh()
  requireUpgradeAdmin(store, profile)
  const row =
    store.one(
      'SELECT * FROM acquisition_upgrade_reviews WHERE id=? AND profile_id=? AND account_id=?',
      reviewId,
      profile.id,
      profile.accountId,
    ) ?? fail(404, 'This review is unavailable. Review the upgrade again.')
  if (row.digest !== reviewDigest)
    fail(409, 'This review does not match. Review the upgrade again.')
  if (row.confirmed_at !== null) {
    // Replay: the original decision, with the policy as it is now.
    titleRow(store, profile, row.title_id)
    return receipt(store, row.policy_id, true, row.confirmed_at)
  }
  if (row.expires_at <= now) fail(409, 'This review expired. Review the upgrade again.')
  if (!claim) fail(409, LOST_SOURCE)
  claim!.check()
  const body = JSON.parse(row.body).body as ReviewBody
  const title = titleRow(store, profile, body.titleId)
  const change = bindingChangeInDb(store, title, body.binding)
  if (change) fail(409, `${change} Review the upgrade again.`)
  const existing = policyFor(store, body.titleId, body.itemId)
  if ((existing?.revision ?? 0) !== body.revision - 1)
    fail(409, 'This upgrade policy changed since this review. Review it again.')
  const continues = continuingJob(store, existing)
  if ((continues?.job.id ?? null) !== body.continues)
    fail(409, 'The earlier upgrade download changed since this review. Review it again.')
  if (continues?.attempt.state === 'dispatching')
    fail(409, 'An upgrade download is being submitted right now. Review again in a moment.')
  const policyId = existing?.id ?? id()
  const signature = digest(JSON.stringify([policyId, body.revision, body.intent, body.binding]))
  if (existing)
    store.run(
      "UPDATE acquisition_upgrade_policies SET state='active',reason='',message='',revision=?,review_id=?,actor_id=?,actor_account_id=?,intent=?,binding=?,signature=?,updated_at=? WHERE id=? AND revision=?",
      body.revision,
      reviewId,
      profile.id,
      profile.accountId,
      JSON.stringify(body.intent),
      JSON.stringify({ ...body.binding, facts: body.facts }),
      signature,
      now,
      policyId,
      existing.revision,
    )
  else
    store.run(
      "INSERT INTO acquisition_upgrade_policies (id,title_id,episode_id,item_id,state,revision,review_id,actor_id,actor_account_id,intent,binding,signature,created_at,updated_at) VALUES (?,?,?,?,'active',?,?,?,?,?,?,?,?,?)",
      policyId,
      body.titleId,
      body.episodeId,
      body.itemId,
      body.revision,
      reviewId,
      profile.id,
      profile.accountId,
      JSON.stringify(body.intent),
      JSON.stringify({ ...body.binding, facts: body.facts }),
      signature,
      now,
      now,
    )
  // Earlier attempts end; an unfinished download continues under this revision
  // without any new submission.
  store.run(
    "UPDATE acquisition_upgrade_attempts SET state='superseded',message='Replaced by a newer review.',updated_at=? WHERE policy_id=? AND state IN ('searching','tracking')",
    now,
    policyId,
  )
  store.run(
    `INSERT INTO acquisition_upgrade_attempts (id,policy_id,policy_revision,title_id,episode_id,item_id,state,job_id,release,candidate_height,provider_edition,message,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id(),
    policyId,
    body.revision,
    body.titleId,
    body.episodeId,
    body.itemId,
    continues ? 'tracking' : 'searching',
    continues?.job.id ?? null,
    continues?.attempt.release ?? null,
    continues?.attempt.candidate_height ?? null,
    continues?.attempt.provider_edition ?? null,
    continues
      ? 'Continuing to track the earlier upgrade download; nothing new was submitted.'
      : 'Waiting for automation to look for a matching release.',
    now,
    now,
  )
  event(
    store,
    policyId,
    body.revision,
    'confirmed',
    profile.id,
    {
      review: reviewId,
      intent: body.intent,
      facts: body.facts,
      continues: body.continues,
    },
    now,
  )
  store.run(
    'UPDATE acquisition_upgrade_reviews SET confirmed_at=?,policy_id=?,policy_revision=? WHERE id=?',
    now,
    policyId,
    body.revision,
    reviewId,
  )
  return receipt(store, policyId, false, now)
}

// ------------------------------------------------------------------ pause / disable

export function changeUpgradePolicy(
  store: Store,
  fresh: () => Profile,
  policyId: string,
  action: 'pause' | 'disable',
  input: unknown,
  now = Date.now(),
): UpgradePolicy {
  ensureAcquisitionUpgradeSchema(store)
  if (!ID.test(policyId)) fail(404, 'This upgrade policy is unavailable.')
  const change = valid(upgradePolicyChangeSchema, input, 'Reload the upgrade status and try again.')
  return store.transaction(() => {
    const profile = fresh()
    requireUpgradeAdmin(store, profile)
    const row =
      store.one('SELECT * FROM acquisition_upgrade_policies WHERE id=?', policyId) ??
      fail(404, 'This upgrade policy is unavailable.')
    titleRow(store, profile, row.title_id)
    if (row.revision !== change.expectedRevision)
      fail(409, 'This upgrade policy changed. Reload and review it again.')
    const state = action === 'pause' ? 'paused' : 'disabled'
    if (row.state === state || (action === 'pause' && row.state !== 'active'))
      return policyDto(store, row)
    store.run(
      "UPDATE acquisition_upgrade_policies SET state=?,reason='operator',message=?,updated_at=? WHERE id=? AND revision=?",
      state,
      action === 'pause'
        ? 'Paused by an administrator. Review the upgrade again to resume.'
        : 'Turned off by an administrator. Downloads already made are kept.',
      now,
      policyId,
      row.revision,
    )
    event(store, policyId, row.revision, action, profile.id, {}, now)
    return policyDto(
      store,
      store.one('SELECT * FROM acquisition_upgrade_policies WHERE id=?', policyId)!,
    )
  })
}

/** Exact recovery: reconcile an upgrade's own download at its bound backend by full identity. */
export async function reconcileUpgradeAttempt(
  store: Store,
  fresh: () => Profile,
  attemptId: string,
) {
  ensureAcquisitionUpgradeSchema(store)
  if (!ID.test(attemptId)) fail(404, 'This upgrade attempt is unavailable.')
  let profile = fresh()
  requireUpgradeAdmin(store, profile)
  const attempt =
    store.one('SELECT * FROM acquisition_upgrade_attempts WHERE id=?', attemptId) ??
    fail(404, 'This upgrade attempt is unavailable.')
  titleRow(store, profile, attempt.title_id)
  if (!attempt.job_id) fail(409, 'This upgrade has not sent anything to a downloader.')
  // Locate only: never resubmits and never adopts another backend.
  await refreshJob(store, profile, attempt.job_id)
  profile = fresh()
  requireUpgradeAdmin(store, profile)
  titleRow(store, profile, attempt.title_id)
  return attemptDto(
    store,
    store.one('SELECT * FROM acquisition_upgrade_attempts WHERE id=?', attemptId)!,
  )
}

// ------------------------------------------------------------------ worker

/** Bounded pages of policies the background worker must schedule or cancel. */
export function upgradeWorkTargets(store: Store, cursor: string) {
  if (!tableExists(store, 'acquisition_upgrade_policies')) return { targets: [], next: '' }
  const rows = store.all(
    `SELECT id,title_id,state,signature,revision FROM acquisition_upgrade_policies WHERE id>? AND
     (state='active' OR id IN (SELECT target FROM background_jobs WHERE kind='upgrade' AND state<>'cancelled'))
     ORDER BY id LIMIT 200`,
    cursor,
  )
  return {
    targets: rows.map((r) => ({
      id: r.id as string,
      titleId: r.title_id as string,
      signature: `${r.signature}:${r.revision}`,
      active: r.state === 'active',
    })),
    next: rows.length === 200 ? (rows.at(-1)!.id as string) : '',
  }
}
/**
 * Worker checkpoint: database-only, after every wait. Lost reviewer rights
 * pause the policy (recorded outside transactions), so regaining them later
 * never resumes work without a new review.
 */
export function requireUpgradeWork(store: Store, policyId: string) {
  const row = tableExists(store, 'acquisition_upgrade_policies')
    ? store.one('SELECT * FROM acquisition_upgrade_policies WHERE id=?', policyId)
    : undefined
  if (row?.state !== 'active') fail(409, 'This upgrade policy is no longer active.')
  assertNativeScope(store, row!.title_id)
  try {
    policyActor(store, row!)
  } catch {
    const message =
      'The reviewing administrator no longer has acquisition rights or access to this title.'
    if (!store.db.isTransaction) pause(store, row!, 'actor', message)
    fail(409, `${message} New upgrade work is paused.`)
  }
}
function pause(store: Store, policy: Row, reason: string, message: string) {
  const now = Date.now()
  store.transaction(() => {
    const changed = store.run(
      "UPDATE acquisition_upgrade_policies SET state='paused',reason=?,message=?,updated_at=? WHERE id=? AND revision=? AND state='active'",
      reason,
      `${message} New upgrade work is paused; review the upgrade again to resume.`,
      now,
      policy.id,
      policy.revision,
    )
    if (changed.changes)
      event(store, policy.id, policy.revision, 'paused', null, { reason, message }, now)
  })
  return {
    state: 'review' as const,
    message: `${message} New upgrade work is paused; existing media and downloads were left intact.`,
  }
}
function setAttempt(store: Store, attemptId: string, fields: Row, from?: string[]) {
  const keys = Object.keys(fields)
  const result = store.run(
    `UPDATE acquisition_upgrade_attempts SET ${keys.map((k) => `${k}=?`).join(',')},updated_at=? WHERE id=?${from ? ` AND state IN (${from.map(() => '?').join(',')})` : ''}`,
    ...keys.map((k) => fields[k]),
    Date.now(),
    attemptId,
    ...(from ?? []),
  )
  return Number(result.changes) > 0
}
function attemptRow(store: Store, attemptId: string) {
  return store.one('SELECT * FROM acquisition_upgrade_attempts WHERE id=?', attemptId)!
}
/** Definitive validation failure: retire local tracking, never remove/resubmit payloads. */
function refuseUpgrade(
  run: Run,
  attempt: Row,
  message: string,
  incoming?: UpgradeMediaFacts | null,
): JobOutcome {
  const { store } = run
  store.transaction(() => {
    run.fresh()
    const job = store.one('SELECT state FROM download_jobs WHERE id=?', attempt.job_id)
    if (!job || !['downloading', 'validating', 'failed'].includes(job.state))
      fail(409, 'This upgrade download changed. Review its current outcome.')
    if (
      !setAttempt(
        store,
        attempt.id,
        {
          state: 'refused',
          message,
          ...(incoming === undefined
            ? {}
            : { incoming: incoming ? JSON.stringify(incoming) : null }),
        },
        ['tracking'],
      )
    )
      fail(409, 'This upgrade attempt changed. Review its current outcome.')
    store.run(
      "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      message,
      attempt.job_id,
    )
  })
  return { state: 'review', message }
}
type Run = {
  store: Store
  policy: Row
  binding: Binding & { facts: UpgradeMediaFacts }
  intent: UpgradeIntent
  actor: Profile
  title: Row
  episode: Row | null
  context: Context
  /** Fresh authority, policy revision and database binding; after every wait. */
  fresh: () => void
}
function runFor(store: Store, policy: Row, actor: Profile): Run {
  const binding = JSON.parse(policy.binding) as Run['binding']
  const intent = JSON.parse(policy.intent) as UpgradeIntent
  const title = titleRow(store, actor, policy.title_id)
  const episode = policy.episode_id
    ? (store.one('SELECT * FROM episodes WHERE id=? AND title_id=?', policy.episode_id, title.id) ??
      fail(409, 'This episode is no longer part of the series.'))
    : null
  const context: Context = {
    title,
    originalName: originalName(store, title.id),
    episode,
    intent,
    facts: binding.facts,
    currentEdition: binding.source.edition,
  }
  const run: Run = {
    store,
    policy,
    binding,
    intent,
    actor,
    title,
    episode,
    context,
    fresh: () => {
      checkpoint(store)
      const now =
        store.one('SELECT * FROM acquisition_upgrade_policies WHERE id=?', policy.id) ??
        fail(409, 'This upgrade policy is no longer available.')
      if (now.state !== 'active' || now.revision !== policy.revision)
        fail(409, 'This upgrade policy changed or was paused. Nothing further was submitted.')
      run.actor = policyActor(store, now)
      const change = bindingChangeInDb(store, titleRow(store, run.actor, title.id), binding)
      if (change) fail(409, `${change} Nothing further was submitted.`)
    },
  }
  return run
}

/**
 * One bounded step of one policy, under the existing worker lease. Never a
 * library-wide pass: one item, one attempt, awaited provider calls.
 */
export async function automaticUpgrade(
  store: Store,
  _automationActor: Profile,
  policyId: string,
  _data: Row,
): Promise<JobOutcome> {
  ensureAcquisitionUpgradeSchema(store)
  checkpoint(store)
  const policy = store.one('SELECT * FROM acquisition_upgrade_policies WHERE id=?', policyId)
  if (!policy || policy.state !== 'active')
    return {
      state: 'cancelled',
      message: 'This upgrade policy is not active. Existing media and downloads were left intact.',
    }
  let actor: Profile
  try {
    actor = policyActor(store, policy)
  } catch {
    // Losing rights pauses; regaining them never resumes on its own.
    return pause(
      store,
      policy,
      'actor',
      'The reviewing administrator no longer has acquisition rights or access to this title.',
    )
  }
  const run = runFor(store, policy, actor)
  let change: string | null
  try {
    change = bindingChange(
      run.binding,
      liveBinding(store, run.title, run.policy.episode_id ?? null),
    )
  } catch (error) {
    change = error instanceof HttpError ? error.message : 'The current version is unavailable.'
  }
  if (change) return pause(store, policy, 'changed', change)
  store.run(
    `INSERT OR IGNORE INTO acquisition_upgrade_attempts (id,policy_id,policy_revision,title_id,episode_id,item_id,state,message,created_at,updated_at)
     VALUES (?,?,?,?,?,?,'searching','Looking for a matching release.',?,?)`,
    id(),
    policy.id,
    policy.revision,
    policy.title_id,
    policy.episode_id ?? null,
    policy.item_id,
    Date.now(),
    Date.now(),
  )
  let attempt = store.one(
    'SELECT * FROM acquisition_upgrade_attempts WHERE policy_id=? AND policy_revision=?',
    policy.id,
    policy.revision,
  )!
  if (attempt.state === 'dispatching') {
    // An interrupted submission: its outcome is reconciled, never resubmitted.
    setAttempt(
      store,
      attempt.id,
      { state: 'tracking', message: 'Reconciling an interrupted submission by its full hash.' },
      ['dispatching'],
    )
    attempt = attemptRow(store, attempt.id)
  }
  if (attempt.state === 'promoted')
    return { state: 'completed', message: 'This upgrade is complete.' }
  if (['refused', 'failed', 'superseded'].includes(attempt.state))
    return {
      state: 'review',
      message: `${attempt.message} Review the upgrade again to try another release.`,
    }
  if (attempt.state === 'tracking') return track(run, attempt)
  return search(run, attempt)
}

const exclusionKey = (release: Row) =>
  digest(
    JSON.stringify([release.indexerId, String(release.title ?? ''), release.size ?? null]),
  ).slice(0, 32)
async function search(run: Run, attempt: Row): Promise<JobOutcome> {
  const { store } = run
  const missing = acquisitionConfiguration(store)
  if (missing.length)
    return { state: 'review', message: `Acquisition configuration needs: ${missing.join(', ')}.` }
  if (
    store.one(
      "SELECT id FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported') LIMIT 1",
      run.title.id,
    )
  ) {
    setAttempt(store, attempt.id, {
      message: 'Another download for this title is in progress. The upgrade waits for it.',
    })
    return { state: 'waiting', message: 'Another download for this title is in progress.' }
  }
  const queries = run.episode
    ? sourceQueries(store, { ...run.title, original_name: run.context.originalName }, [
        run.episode as { id: string; season: number; number: number },
      ]).slice(0, 3)
    : [{ query: undefined as string | undefined, indexerId: undefined as number | undefined }]
  if (!queries.length)
    return {
      state: 'review',
      message: 'Review the source numbering for this episode before an automatic upgrade search.',
    }
  const excluded = new Set<string>(JSON.parse(attempt.excluded))
  let best: { candidate: ReleaseCandidate; verdict: Extract<Verdict, { ok: true }> } | undefined
  const reasons = new Map<string, number>()
  for (const query of queries) {
    const response = await searchReleases(
      store,
      run.actor,
      run.title.id,
      query.query,
      query.indexerId,
    )
    run.fresh()
    for (const candidate of response.results) {
      const cached = releaseCandidate(store, candidate.id)
      if (!cached) continue
      if (excluded.has(exclusionKey(cached.release))) {
        const reason =
          'Already tracked for this title or held by the downloader outside an upgrade destination; it is not adopted.'
        reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
        continue
      }
      const result = verdict(store, run.context, candidate, cached.release)
      if (!result.ok) {
        reasons.set(result.reason, (reasons.get(result.reason) ?? 0) + 1)
        continue
      }
      if (
        !best ||
        result.height > best.verdict.height ||
        (result.height === best.verdict.height &&
          (candidate.seeders ?? 0) > (best.candidate.seeders ?? 0))
      )
        best = { candidate, verdict: result }
    }
  }
  if (!best) {
    const common = [...reasons].sort((a, b) => b[1] - a[1])[0]?.[0]
    const message = `No seeded release currently satisfies the reviewed upgrade${common ? ` (most common reason: ${common})` : ''}.`
    setAttempt(store, attempt.id, { message: message.slice(0, 500) })
    return { state: 'waiting', message }
  }
  retainReleaseCandidate(store, best.candidate.id)
  return dispatchUpgrade(run, attempt, best.candidate, best.verdict)
}

/** Collision-free server-owned child folder, created before the add. */
async function planDestination(store: Store, attempt: Row) {
  const options = store.options as AcquisitionOptions
  const root = await realpath(options.downloadRoot!).catch(() =>
    fail(409, 'The local download root is unavailable. Nothing was submitted.'),
  )
  const rootInfo = await stat(root, { bigint: true }).catch(() =>
    fail(409, 'The local download root is unavailable. Nothing was submitted.'),
  )
  if (!rootInfo.isDirectory()) fail(409, 'The download root must be a directory.')
  const parent = join(root, 'lantern-upgrades')
  await mkdir(parent, { recursive: true })
  const parentInfo = await lstat(parent)
  if (
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    (await realpath(parent)) !== parent
  )
    fail(409, 'The upgrade download folder is not a plain directory. Nothing was submitted.')
  const name = `${attempt.id.slice(0, 16)}-${id().slice(0, 16)}`
  const child = join(parent, name)
  // Exclusive creation: an existing name is a collision, never reused.
  await mkdir(child).catch(() =>
    fail(409, 'The upgrade destination already exists. Nothing was submitted.'),
  )
  const info = await lstat(child, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(child)) !== child)
    fail(409, 'The upgrade destination is not a plain directory. Nothing was submitted.')
  const clientRoot = (options.downloadClientPath || options.downloadRoot!)
    .replaceAll('\\', '/')
    .replace(/\/+$/, '')
  return {
    root,
    rootDevice: String(rootInfo.dev),
    rootInode: String(rootInfo.ino),
    relative: `lantern-upgrades/${name}`,
    localPath: child,
    clientPath: `${clientRoot}/lantern-upgrades/${name}`,
    device: String(info.dev),
    inode: String(info.ino),
  }
}
async function dispatchUpgrade(
  run: Run,
  attempt: Row,
  candidate: ReleaseCandidate,
  chosen: Extract<Verdict, { ok: true }>,
): Promise<JobOutcome> {
  const { store } = run
  const cached =
    releaseCandidate(store, candidate.id) ??
    fail(409, 'The search result expired. Searching again.')
  const release = cached.release
  const client = downloader(store)
  run.fresh()
  // Ordinary rules again with fresh indexer state, then this upgrade's rules.
  const indexers = await prowlarr(store, 'api/v1/indexer')
  run.fresh()
  const acquisition = acquisitionPolicy(store, run.title)
  const assessed = assessRelease(
    { ...run.title, original_name: run.context.originalName },
    acquisition,
    release,
    Array.isArray(indexers) ? indexers.find((i) => i.id === release.indexerId) : undefined,
    store.options,
  )
  const again = verdict(
    store,
    run.context,
    { ...candidate, ...assessed, id: candidate.id },
    release,
  )
  if (!again.ok)
    return { state: 'waiting', message: `The chosen release no longer qualifies: ${again.reason}` }
  const artifact = await downloadArtifact(store, release)
  run.fresh()
  await client.preflight(artifact.identity)
  run.fresh()
  const exclude = (message: string): JobOutcome => {
    const list: string[] = JSON.parse(attemptRow(store, attempt.id).excluded)
    setAttempt(store, attempt.id, {
      excluded: JSON.stringify([...new Set([...list, exclusionKey(release)])].slice(-50)),
      message,
    })
    return { state: 'waiting', message, delay: 1000 }
  }
  // An upgrade is always a new payload: never adopt the current version's own
  // torrent, another job's payload, or anything the downloader already holds.
  if (jobsByIdentity(store, run.title.id, artifact.identity).length)
    return exclude(
      'That release is already tracked for this title. Nothing was submitted; another release will be considered.',
    )
  const located = await client.locate(artifact.identity, { scan: 'always' })
  run.fresh()
  requireSameDownloader(store, client)
  if (located.status !== 'absent')
    return exclude(
      'The downloader already holds that release outside a reviewed upgrade destination. It was not adopted; another release will be considered.',
    )
  const options = store.options as AcquisitionOptions
  const rootOption = options.downloadRoot,
    clientOption = options.downloadClientPath
  const plan = await planDestination(store, attempt)
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  await using rootHandle = await open(plan.root, flags).catch(() =>
    fail(409, 'The local download root is unavailable. Nothing was submitted.'),
  )
  await using childHandle = await open(plan.localPath, flags).catch(() =>
    fail(409, 'The upgrade destination is not a plain directory. Nothing was submitted.'),
  )
  const rootIdentity = await rootHandle
    .stat({ bigint: true })
    .catch(() => fail(409, 'The local download root is unavailable. Nothing was submitted.'))
  const childIdentity = await childHandle
    .stat({ bigint: true })
    .catch(() => fail(409, 'The upgrade destination disappeared. Nothing was submitted.'))
  if (
    String(rootIdentity.dev) !== plan.rootDevice ||
    String(rootIdentity.ino) !== plan.rootInode ||
    String(childIdentity.dev) !== plan.device ||
    String(childIdentity.ino) !== plan.inode
  )
    fail(409, 'The upgrade destination changed. Nothing was submitted.')
  const beforeMutation = async () => {
    const current = store.options as AcquisitionOptions
    if (current.downloadRoot !== rootOption || current.downloadClientPath !== clientOption)
      fail(409, 'The download mapping changed. Nothing was submitted.')
    const root = await realpath(rootOption!).catch(() =>
      fail(409, 'The download root is unavailable.'),
    )
    const rootInfo = await stat(root, { bigint: true }).catch(() =>
      fail(409, 'The download root is unavailable.'),
    )
    const childInfo = await lstat(plan.localPath, { bigint: true }).catch(() =>
      fail(409, 'The upgrade destination disappeared. Nothing was submitted.'),
    )
    const childPath = await realpath(plan.localPath).catch(() =>
      fail(409, 'The upgrade destination disappeared. Nothing was submitted.'),
    )
    if (
      root !== plan.root ||
      childPath !== plan.localPath ||
      String(rootInfo.dev) !== plan.rootDevice ||
      String(rootInfo.ino) !== plan.rootInode ||
      !childInfo.isDirectory() ||
      childInfo.isSymbolicLink() ||
      String(childInfo.dev) !== plan.device ||
      String(childInfo.ino) !== plan.inode
    )
      fail(409, 'The upgrade destination changed. Nothing was submitted.')
    // Nothing may already be inside: no existing payload can be overwritten.
    if ((await readdir(plan.localPath)).length)
      fail(409, 'The upgrade destination is not empty. Nothing was submitted.')
    run.fresh()
    requireSameDownloader(store, client)
    const now = attemptRow(store, attempt.id)
    if (now.state !== 'dispatching' || now.job_id !== jobId)
      fail(409, 'This upgrade attempt changed. Nothing was submitted.')
  }
  const jobId = id()
  const identity = artifact.identity
  const snapshot = {
    ...acquisition,
    release: {
      title: release.title,
      indexerId: release.indexerId,
      protocol: release.protocol,
      tmdbId: release.tmdbId,
      size: release.size,
      seeders: release.seeders,
    },
    note: acquisition.note,
    upgrade: {
      policyId: run.policy.id,
      revision: run.policy.revision,
      attemptId: attempt.id,
      providerEdition: chosen.providerEdition,
    },
  }
  store.transaction(() => {
    run.fresh()
    requireSameDownloader(store, client)
    if (
      store.one(
        "SELECT id FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported') LIMIT 1",
        run.title.id,
      )
    )
      fail(409, 'Another download for this title started. Nothing was submitted.')
    if (jobsByIdentity(store, run.title.id, identity).length)
      fail(409, 'That release became tracked by another download. Nothing was submitted.')
    store.run(
      'INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
      jobId,
      run.title.id,
      primaryKey(identity),
      assessed.name,
      release.indexerId,
      assessed.indexer,
      JSON.stringify(snapshot),
      JSON.stringify(run.episode ? [run.episode.season] : null),
      'submitting',
      run.actor.id,
    )
    // One tracked attempt (after the job row it references): only the attempt that is still searching may dispatch.
    if (
      !setAttempt(
        store,
        attempt.id,
        {
          state: 'dispatching',
          job_id: jobId,
          release: String(assessed.name).slice(0, 300),
          candidate_height: chosen.height,
          provider_edition: chosen.providerEdition,
          message: 'Sending the reviewed release to its own upgrade destination.',
        },
        ['searching'],
      )
    )
      fail(409, 'Another worker already handled this upgrade attempt. Nothing was submitted.')
    store.run(
      'INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)',
      id(),
      jobId,
      run.actor.id,
      'upgrade-dispatch',
      JSON.stringify({
        policy: run.policy.id,
        revision: run.policy.revision,
        attempt: attempt.id,
        intent: run.intent,
        infoHash: primaryKey(identity),
        identity: { v1: identity.v1, v2: identity.v2, complete: identity.complete },
        destination: plan.relative,
        providerEdition: chosen.providerEdition,
      }),
    )
    saveIdentity(store, jobId, run.title.id, identity, artifact.evidence)
    bindJob(store, jobId, client)
    store.run(
      'INSERT INTO acquisition_upgrade_destinations (job_id,attempt_id,relative,client_path,local_path,device,inode,created_at) VALUES (?,?,?,?,?,?,?,?)',
      jobId,
      attempt.id,
      plan.relative,
      plan.clientPath,
      plan.localPath,
      plan.device,
      plan.inode,
      Date.now(),
    )
    event(store, run.policy.id, run.policy.revision, 'dispatch', run.actor.id, {
      attempt: attempt.id,
      job: jobId,
      release: assessed.name,
      height: chosen.height,
      providerEdition: chosen.providerEdition,
    })
  })
  linkDownload(jobId)
  const jobState = (state: string, message: string) =>
    store.run(
      'UPDATE download_jobs SET state=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      state,
      message,
      jobId,
    )
  let blocked: unknown
  let outcome: Awaited<ReturnType<typeof client.add>>
  try {
    outcome = await client.add(
      { ...artifact, identity },
      `lantern-${jobId}`,
      async () => {
        try {
          await beforeMutation()
        } catch (error) {
          blocked = error
          throw error
        }
      },
      { savePath: plan.clientPath },
    )
  } catch (error) {
    if (blocked || error instanceof NotSubmitted) {
      const message = `Submission stopped before the downloader accepted it: ${(blocked ?? error) instanceof HttpError ? ((blocked ?? error) as HttpError).message : 'it could not be prepared.'}`
      jobState('failed', message)
      setAttempt(store, attempt.id, { state: 'failed', message }, ['dispatching'])
      return { state: 'review', message }
    }
    // Lost replies leave the outcome unknown; never resubmitted blindly.
    outcome = 'uncertain'
  }
  if (typeof outcome === 'object') {
    jobState('failed', outcome.conflict)
    setAttempt(store, attempt.id, { state: 'failed', message: outcome.conflict }, ['dispatching'])
    return { state: 'review', message: outcome.conflict }
  }
  if (outcome === 'rejected' || outcome === 'duplicate') {
    const recheck = await client.locate(identity, { scan: 'always' }).catch(() => undefined)
    if (recheck?.status === 'verified' && sameDir(recheck.torrent.savePath, plan.clientPath))
      outcome = 'accepted'
    else if (recheck) {
      const message =
        'The downloader refused this upgrade or already held it elsewhere. Nothing was imported or adopted.'
      jobState('failed', message)
      setAttempt(store, attempt.id, { state: 'failed', message }, ['dispatching'])
      return { state: 'review', message }
    } else outcome = 'uncertain'
  }
  if (outcome === 'uncertain') {
    const message =
      'Dispatch outcome is unknown. It is reconciled by its full hash at this downloader; nothing will be submitted again.'
    jobState('unknown', message)
    setAttempt(store, attempt.id, { state: 'tracking', message }, ['dispatching'])
    return { state: 'waiting', message, delay: 60000 }
  }
  jobState('downloading', 'Sent to the downloader in its own upgrade destination. Awaiting status.')
  setAttempt(
    store,
    attempt.id,
    { state: 'tracking', message: 'Downloading the reviewed release.' },
    ['dispatching'],
  )
  return { state: 'waiting', message: 'Upgrade download sent.', delay: 15000 }
}
const sameDir = (a: string, b: string) =>
  a.replaceAll('\\', '/').replace(/\/+$/, '') === b.replaceAll('\\', '/').replace(/\/+$/, '')

async function track(run: Run, attempt: Row): Promise<JobOutcome> {
  const { store } = run
  const before = store.one('SELECT * FROM download_jobs WHERE id=?', attempt.job_id)
  if (!before) return { state: 'review', message: 'The upgrade download record is unavailable.' }
  linkDownload(before.id)
  const job = await refreshJob(store, run.actor, before.id)
  run.fresh()
  if (job.downloader && job.downloader.binding !== 'current')
    return { state: 'review', message: job.message }
  if (job.state === 'unknown' || job.state === 'submitting')
    return {
      state: 'waiting',
      message: 'Reconciling an uncertain submission by its full hash; nothing is submitted again.',
      delay: 60000,
    }
  if (job.state === 'failed') {
    setAttempt(store, attempt.id, { state: 'failed', message: job.message }, ['tracking'])
    return { state: 'review', message: job.message }
  }
  if (job.state === 'imported')
    return { state: 'review', message: 'This download was imported outside its upgrade review.' }
  if (job.state !== 'validating') {
    // Detect early when a backend ignored the reviewed destination.
    try {
      await downloadDetails(store, run.actor, job.id)
    } catch (error) {
      if (error instanceof HttpError && /reviewed destination/.test(error.message)) {
        return refuseUpgrade(run, attempt, error.message)
      }
    }
    run.fresh()
    setAttempt(store, attempt.id, { message: `Downloading: ${job.progress}%.` })
    return { state: 'waiting', message: 'Tracking the upgrade download.', delay: 15000 }
  }
  return promote(run, attempt, job.id)
}

async function promote(run: Run, attempt: Row, jobId: string): Promise<JobOutcome> {
  const { store, binding, context } = run
  let details: Awaited<ReturnType<typeof downloadDetails>>
  try {
    details = await downloadDetails(store, run.actor, jobId)
  } catch (error) {
    if (error instanceof HttpError && /reviewed destination/.test(error.message)) {
      return refuseUpgrade(run, attempt, error.message)
    }
    throw error
  }
  run.fresh()
  const refuse = (message: string): JobOutcome => refuseUpgrade(run, attempt, message)
  const files = details.files.filter((f) => f.complete && f.selected)
  if (files.length !== 1)
    return refuse(
      'The upgrade download must contain exactly one complete video file. Nothing was imported; the download was kept.',
    )
  const file = files[0] as (typeof files)[number] & { suggestedEpisodeId?: string | null }
  if (run.episode && file.suggestedEpisodeId !== run.episode.id)
    return refuse(
      'The downloaded file is not mapped by reviewed source numbering to exactly this episode. Combined or other-episode files are never imported by an upgrade.',
    )
  // The file name must not contradict the reviewed edition decision either.
  const name = basename(file.name.replaceAll('\\', '/'), extname(file.name))
  const label = labelOutsideIdentity(context.title, context.originalName, name, run.episode?.name)
  const expected = (attempt.provider_edition ?? null) as MediaEdition | null
  if (label != null) {
    const claimed = editionClaims(label)
    if (claimed.unknown || claimed.claims.some((c) => c !== expected))
      return refuse(
        'The downloaded file name declares a conflicting edition. Nothing was imported.',
      )
  }
  const advertised = attempt.candidate_height ?? null
  // Hold the former source too: a lifecycle operation cannot start on it while
  // the promotion depends on its identity, and a held source blocks before I/O.
  let oldClaim: MediaClaim
  try {
    oldClaim = acquireMediaClaim(store, 'import', sourceScope(claimedOf(binding)))
  } catch (error) {
    if (error instanceof HttpError && error.status === 409)
      return {
        state: 'waiting',
        message: 'The current version is held by another operation. The upgrade waits.',
      }
    throw error
  }
  let incoming: UpgradeMediaFacts | null = null
  try {
    run.fresh()
    const change = bindingChange(binding, liveBinding(store, run.title, binding.episodeId))
    if (change) return pause(store, run.policy, 'changed', change)
    oldClaim.check()
    const result = await importDownload(
      store,
      run.actor,
      jobId,
      [
        {
          index: file.index,
          ...(run.episode ? { episodeId: run.episode.id } : {}),
          audioEvidence: '',
        },
      ],
      undefined,
      {
        inspect: (media) => {
          incoming = mediaFacts(media)
          verifyIncoming(context, incoming, advertised)
        },
        commit: (prepared) => commitPromotion(run, attempt, jobId, prepared, incoming!, oldClaim),
      },
    )
    return {
      state: 'completed',
      message:
        result.state === 'imported'
          ? 'Upgrade validated, imported and made the default for new starts. The former version was kept.'
          : 'Upgrade imported.',
    }
  } catch (error) {
    if (error instanceof UpgradeRefusal) {
      return refuseUpgrade(run, attempt, error.message, incoming)
    }
    throw error
  } finally {
    oldClaim.release()
  }
}
function commitPromotion(
  run: Run,
  attempt: Row,
  jobId: string,
  prepared: { fileId: string; episodeId: string | null; height: number; duration: number }[],
  incoming: UpgradeMediaFacts,
  oldClaim: MediaClaim,
) {
  const { store, binding } = run
  run.fresh()
  oldClaim.check()
  if (prepared.length !== 1) fail(409, 'An upgrade imports exactly one file.')
  const now = attemptRow(store, attempt.id)
  if (
    now.state !== 'tracking' ||
    now.job_id !== jobId ||
    now.policy_revision !== run.policy.revision
  )
    fail(409, 'This upgrade attempt changed. Nothing was imported.')
  const target = prepared[0]
  if (target.fileId === binding.source.fileId || (target.episodeId ?? null) !== binding.episodeId)
    fail(409, 'The upgrade would not add a new version of this item.')
  const at = Date.now()
  const boundary = Number(store.one('SELECT COALESCE(MAX(activity_order),0) n FROM progress')!.n)
  const promotionId = id()
  store.run(
    `INSERT INTO media_default_promotions (id,title_id,episode_id,item_id,from_version_key,from_file_id,to_file_id,attempt_id,policy_id,policy_revision,boundary_order,provider_edition,actor_id,at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    promotionId,
    binding.titleId,
    binding.episodeId,
    binding.itemId,
    binding.source.key,
    binding.source.kind === 'file' ? binding.source.fileId : null,
    target.fileId,
    attempt.id,
    run.policy.id,
    run.policy.revision,
    boundary,
    attempt.provider_edition ?? null,
    run.actor.id,
    at,
  )
  // Record, without copying any position, which file each existing
  // version-unaware position belonged to: the former whole-file default.
  if (binding.source.kind === 'file')
    for (const p of store.all(
      'SELECT profile_id,activity_order FROM progress WHERE title_id=? AND item_id=?',
      binding.titleId,
      binding.itemId,
    )) {
      const newest = Math.max(
        Number(
          store.one(
            'SELECT MAX(progress_order) n FROM media_version_progress WHERE profile_id=? AND title_id=? AND item_id=?',
            p.profile_id,
            binding.titleId,
            binding.itemId,
          )?.n ?? -1,
        ),
        tableExists(store, 'episode_segment_progress')
          ? Number(
              store.one(
                'SELECT MAX(progress_order) n FROM episode_segment_progress WHERE profile_id=? AND title_id=? AND item_id=?',
                p.profile_id,
                binding.titleId,
                binding.itemId,
              )?.n ?? -1,
            )
          : -1,
      )
      if (Number(p.activity_order) <= newest) continue
      if (
        store.one(
          'SELECT 1 FROM media_default_resume_associations WHERE profile_id=? AND title_id=? AND item_id=? AND activity_order=?',
          p.profile_id,
          binding.titleId,
          binding.itemId,
          Number(p.activity_order),
        )
      )
        continue
      store.run(
        'INSERT INTO media_default_resume_associations (promotion_id,profile_id,title_id,item_id,file_id,activity_order) VALUES (?,?,?,?,?,?)',
        promotionId,
        p.profile_id,
        binding.titleId,
        binding.itemId,
        binding.source.fileId,
        Number(p.activity_order),
      )
    }
  setAttempt(
    store,
    attempt.id,
    {
      state: 'promoted',
      incoming: JSON.stringify(incoming),
      message: `Upgraded to ${incoming.nominalHeight}p; it is now the default for new starts. The former version was kept.`,
    },
    ['tracking'],
  )
  store.run(
    "UPDATE acquisition_upgrade_policies SET state='satisfied',reason='completed',message=?,updated_at=? WHERE id=? AND revision=? AND state='active'",
    'Completed: this policy promoted its upgrade. It will not upgrade again on its own.',
    at,
    run.policy.id,
    run.policy.revision,
  )
  event(
    store,
    run.policy.id,
    run.policy.revision,
    'promoted',
    run.actor.id,
    {
      attempt: attempt.id,
      job: jobId,
      promotion: promotionId,
      from: binding.source.key,
      to: target.fileId,
      incoming,
      providerEdition: attempt.provider_edition ?? null,
    },
    at,
  )
  store.run(
    'INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)',
    id(),
    jobId,
    run.actor.id,
    'upgrade-promote',
    JSON.stringify({
      promotion: promotionId,
      from: binding.source.key,
      to: target.fileId,
      incoming,
    }),
  )
}

// ------------------------------------------------------------------ route

async function readBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const declared = request.headers.get('content-length')
  if (declared != null && !(Number(declared) <= UPGRADE_LIMITS.bodyBytes))
    fail(413, 'Request too large.')
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength > UPGRADE_LIMITS.bodyBytes) fail(413, 'Request too large.')
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return fail(400, 'Send the request as UTF-8 JSON.')
  }
  let value: unknown
  try {
    value = JSON.parse(text || '{}')
  } catch {
    return fail(400, 'Check the fields and try again.')
  }
  return valid(schema, value, 'Check the fields and try again.')
}
/**
 * HTTP adapter (mounted in http.ts). `path` excludes `/api/`. Every action
 * requires a native acquisition administrator of the captured profile.
 *
 *   GET  manage/acquisition-upgrades/titles/:titleId[?cursor&limit]  -> UpgradeStatus
 *   POST manage/acquisition-upgrades/reviews                         -> UpgradeReview (201)
 *   POST manage/acquisition-upgrades/reviews/:id/confirm             -> UpgradeReceipt
 *   POST manage/acquisition-upgrades/reviews/:id/cancel              -> { cancelled }
 *   POST manage/acquisition-upgrades/policies/:id/pause|disable      -> UpgradePolicy
 *   POST manage/acquisition-upgrades/attempts/:id/reconcile          -> UpgradeAttempt
 */
export async function routeAcquisitionUpgrades(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  request: Request
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, request } = context
  const base = 'manage/acquisition-upgrades'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  let parts: string[]
  try {
    parts = path.slice(base.length).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return fail(404, 'Unknown upgrade endpoint.')
  }
  if (parts.some((p) => p.length > 100 || /[\u0000-\u001f]/.test(p)))
    fail(404, 'Unknown upgrade endpoint.')
  if (query.toString().length > UPGRADE_LIMITS.queryLength) fail(400, 'The query is too long.')
  const allowed =
    method === 'GET' && parts[0] === 'titles' ? ['cursor', 'limit', 'profile'] : ['profile']
  for (const name of query.keys()) if (!allowed.includes(name)) fail(400, 'Unknown query field.')
  const profile = fresh()
  requireUpgradeAdmin(store, profile)
  if (method === 'GET' && parts.length === 2 && parts[0] === 'titles')
    return { status: 200, body: upgradeStatus(store, profile, parts[1], query) }
  if (method === 'POST') {
    if (parts.length === 1 && parts[0] === 'reviews') {
      const input = await readBody(request, upgradeReviewSchema)
      return { status: 201, body: await reviewUpgrade(store, fresh, input) }
    }
    if (parts.length === 3 && parts[0] === 'reviews' && ID.test(parts[1])) {
      if (parts[2] === 'confirm') {
        const input = await readBody(request, upgradeConfirmSchema)
        return { status: 200, body: confirmUpgrade(store, fresh, parts[1], input) }
      }
      if (parts[2] === 'cancel') {
        await readBody(request, z.object({}).strict())
        return { status: 200, body: cancelUpgradeReview(store, fresh, parts[1]) }
      }
    }
    if (parts.length === 3 && parts[0] === 'policies' && ID.test(parts[1])) {
      if (parts[2] === 'pause' || parts[2] === 'disable') {
        const input = await readBody(request, upgradePolicyChangeSchema)
        return { status: 200, body: changeUpgradePolicy(store, fresh, parts[1], parts[2], input) }
      }
    }
    if (
      parts.length === 3 &&
      parts[0] === 'attempts' &&
      ID.test(parts[1]) &&
      parts[2] === 'reconcile'
    ) {
      await readBody(request, z.object({}).strict())
      return { status: 200, body: await reconcileUpgradeAttempt(store, fresh, parts[1]) }
    }
  }
  return fail(404, 'Unknown upgrade endpoint.')
}
