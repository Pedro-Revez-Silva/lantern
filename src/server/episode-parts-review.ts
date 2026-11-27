/**
 * Review and confirmation of reviewed multipart episodes (docs/episode-parts.md).
 *
 * An unrestricted native administrator chooses one existing native episode
 * and two to eight of its catalogued whole files, in an explicit order, plus
 * an explicit audio and caption mapping. Nothing is inferred from a filename,
 * running time, season number or track index, and nothing is preselected.
 *
 * Eligibility (refusals are aggregate and name no profile or position):
 *  - each member: a present ordinary `library` record of a configured, online
 *    series/mixed library, bound to exactly this episode, with no binding
 *    correction; a canonical regular non-symlink file with one link; the
 *    catalogue observation and ok scan record of these exact bytes; no other
 *    record, observation, scan record or correction of the same physical file
 *    and no earlier identity (moved/replaced); not a reviewed range source and
 *    not already part of a joined episode;
 *  - NO viewing state of the episode or of any member in ANY profile (disabled
 *    profiles, manual/reset/imported rows, per-version, range, multipart and
 *    playback-metric history included); no open or still-starting playback;
 *    no positive media owner of any member or its library (other processes
 *    included); no download or reviewed upgrade still pending for it.
 *
 * Every member is held (a `conversion` claim on its id, library and
 * device/inode) from before its first probe until the review row is written,
 * and again around confirmation. Confirmation re-establishes the full snapshot
 * inside one write transaction after the hold and the write lock, writes the
 * immutable set and members and marks the review confirmed, at most once. A
 * repeated confirmation returns the original outcome with current availability.
 * Nothing is deleted or rebound to create eligibility.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  PARTS_CONTRACT,
  PARTS_LIMITS,
  type PartsCandidates,
  type PartsMemberFacts,
  type PartsReceipt,
  type PartsRegistration,
  type PartsReview,
  type PartsReviewState,
  type PartsReviewTrack,
} from '../lib/episode-parts.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { requireManager, visible } from './domain.ts'
import { mediaPath, readableMedia } from './media-paths.ts'
import {
  acquireMediaClaim,
  mediaClaimPhysicalKey,
  type MediaClaim,
  type MediaClaimResource,
} from './media-claims.ts'
import { LOST_SOURCE } from './source-claims.ts'
import { playbackInternals as internals, playbackInvolves } from './playback.ts'
import {
  finishAfterPlaybackCheck,
  nativeVodSelected,
  recheckNativePlayback,
} from './vod-involvement.ts'
import { claimByFile, claimFor } from './episode-segments.ts'
import { episodePartsClock, EPISODE_PARTS_CLOCK_VERSION } from './episode-parts-clock.ts'
import {
  PARTS_STORAGE_CONTRACT,
  ensurePartsSchema,
  partsIdentityOf,
  partsLibraryDigest,
  partsLibraryFor,
  partsMemberFor,
  partsMembers,
  partsSetById,
  partsSetValid,
  partsTable,
  samePartsIdentity,
  type PartsIdentity,
} from './episode-parts-store.ts'
import {
  clockInputs,
  memberFacts,
  partsNormalization,
  partsOutput,
  type PartsMapping,
  type PartsMemberFact,
  type PartsTimeline,
} from './episode-parts-playback.ts'

const REVIEW_MS = PARTS_LIMITS.reviewMinutes * 60000
const REPLAY_MS = PARTS_LIMITS.replayHours * 3600000
const ID = /^[a-f0-9]{32}$/

export const PARTS_REFUSALS = {
  admin: 'Joining files into one episode needs an unrestricted native administrator.',
  episode: 'Choose an episode of a series available to this profile.',
  count: `Choose ${PARTS_LIMITS.minMembers}–${PARTS_LIMITS.maxMembers} different files of this episode, in order.`,
  record:
    'Only present files catalogued by an ordinary scan of a configured series library, bound to this episode and never corrected, can be joined.',
  library: 'A chosen file’s library is offline, changed or not a series library.',
  changed: 'A chosen file changed since it was catalogued. Scan the library again and retry.',
  linked:
    'A chosen file is a symbolic link, has other hard links or is not a regular file, so Lantern cannot join it unambiguously.',
  scanned:
    'A chosen file has no ordinary scan record of these exact bytes. Scan the library again and retry.',
  alias:
    'Another catalogue record, scan record or correction refers to a chosen file’s bytes, or the file once had other bytes or another location (moved, replaced or linked). Nothing was changed.',
  registered:
    'A chosen file is already a reviewed episode range source or part of a joined episode.',
  history:
    'This episode or one of these files already has viewing history, progress or imported history on this server. Joining is only for items no profile has watched, so no history is ever moved; nothing was changed.',
  playing: 'This episode or one of these files is being played now. Try again after playback ends.',
  owners:
    'A chosen file or its library has another media operation in progress (on this server or another process). Try again after it finishes.',
  jobs: 'A download or reviewed upgrade for this series is still pending. Try again after it finishes.',
  provenance: 'A chosen file or this episode changed since the review. Review again.',
  mismatch: 'This review does not match. Review again.',
  unavailable: 'This review is unavailable. Review again.',
  expired: 'This review expired. Review again.',
  cancelled: 'This review was cancelled. Review again.',
  pending: 'Too many joined-episode reviews are pending for this profile. Cancel one or wait.',
  timeline:
    'These files have no usable joined timeline (each file needs a picture in its first eight seconds and the episode at most two days).',
} as const

export function requirePartsAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household') fail(403, PARTS_REFUSALS.admin)
  if (profile.ageLimit != null) fail(403, PARTS_REFUSALS.admin)
  requireManager(store, profile, true)
}

// --------------------------------------------------------------- provenance

const tableExists = (store: Store, name: string) => partsTable(store, name)
function provenanceOf(store: Store, fileId: string, path: string) {
  const optional = (table: string, sql: string) =>
    tableExists(store, table) ? store.all(sql, fileId) : []
  return {
    file: store.one('SELECT rowid AS file_rowid,* FROM files WHERE id=?', fileId) ?? null,
    binding: tableExists(store, 'file_binding_current')
      ? (store.one('SELECT * FROM file_binding_current WHERE file_id=?', fileId) ?? null)
      : null,
    corrections: optional(
      'file_binding_corrections',
      'SELECT * FROM file_binding_corrections WHERE file_id=? ORDER BY rowid',
    ),
    observations: optional(
      'catalogued_file_identities',
      'SELECT * FROM catalogued_file_identities WHERE file_id=? ORDER BY rowid',
    ),
    probe: store.one('SELECT * FROM library_probes WHERE path=?', path) ?? null,
    sources: store.all('SELECT * FROM file_episode_sources WHERE file_id=? ORDER BY rowid', fileId),
    coordinates: optional(
      'file_episode_coordinates',
      'SELECT * FROM file_episode_coordinates WHERE file_id=? ORDER BY rowid',
    ),
    label:
      optional('media_version_labels', 'SELECT * FROM media_version_labels WHERE file_id=?')[0] ??
      null,
    labelEvents: optional(
      'media_version_events',
      'SELECT * FROM media_version_events WHERE file_id=? ORDER BY rowid',
    ),
    subtitles: store.all(
      'SELECT id,file_id,path,language,label FROM subtitles WHERE file_id=? ORDER BY id',
      fileId,
    ),
    downloads: optional(
      'download_files',
      'SELECT * FROM download_files WHERE file_id=? ORDER BY job_id,file_index',
    ),
  }
}
type Provenance = ReturnType<typeof provenanceOf>
const provenanceDigest = (p: Provenance) =>
  digest(JSON.stringify(['episode-parts-provenance-v1', p]))

type MemberSource = {
  file: Row
  identity: PartsIdentity
  libraryDigest: string
  provenance: Provenance
  digest: string
}

/**
 * Synchronous eligibility of one chosen file (metadata only; no media bytes).
 * Run before the hold, after every await and inside the confirming transaction.
 */
function memberSource(
  store: Store,
  titleId: string,
  episodeId: string,
  fileId: string,
): MemberSource {
  const file = store.one('SELECT rowid AS file_rowid,* FROM files WHERE id=?', fileId)
  if (
    !file ||
    file.present !== 1 ||
    file.source !== 'library' ||
    file.title_id !== titleId ||
    file.episode_id !== episodeId ||
    !file.library_id
  )
    return fail(409, PARTS_REFUSALS.record)
  if (
    tableExists(store, 'file_binding_corrections') &&
    store.one('SELECT 1 FROM file_binding_corrections WHERE file_id=? LIMIT 1', fileId)
  )
    fail(409, PARTS_REFUSALS.record)
  const library = partsLibraryFor(store, file.library_id, file.path)
  if (!library) fail(409, PARTS_REFUSALS.library)
  let now: ReturnType<typeof partsIdentityOf>, canonical: boolean, readable: boolean
  try {
    canonical = lstatSync(file.path).isFile() && realpathSync(file.path) === file.path
    mediaPath(store, file.path)
    readable = readableMedia(store, file.path)
    now = partsIdentityOf(file.path)
  } catch {
    return fail(409, PARTS_REFUSALS.changed)
  }
  if (!canonical || !now.regular || now.nlink !== 1) fail(409, PARTS_REFUSALS.linked)
  if (!readable) fail(409, PARTS_REFUSALS.changed)
  const { device, inode, size, mtime } = now.identity
  if (
    claimByFile(store, fileId) ||
    claimFor(store, file.path, { device, inode }) ||
    partsMemberFor(store, file.path, { device, inode }) ||
    (tableExists(store, 'episode_part_members') &&
      store.one('SELECT 1 FROM episode_part_members WHERE file_id=?', fileId))
  )
    fail(409, PARTS_REFUSALS.registered)
  if (
    !tableExists(store, 'catalogued_file_identities') ||
    !store.one(
      'SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND path=? AND device=? AND inode=? AND size=? AND mtime=?',
      fileId,
      file.path,
      device,
      inode,
      size,
      mtime,
    ) ||
    !store.one(
      'SELECT 1 FROM library_probes WHERE path=? AND library_id=? AND device=? AND inode=? AND size=? AND mtime=? AND ok=1',
      file.path,
      file.library_id,
      device,
      inode,
      size,
      mtime,
    )
  )
    fail(409, PARTS_REFUSALS.scanned)
  if (
    store.one(
      'SELECT 1 FROM catalogued_file_identities WHERE file_id<>? AND (path=? OR (device=? AND inode=?)) LIMIT 1',
      fileId,
      file.path,
      device,
      inode,
    ) ||
    store.one(
      'SELECT 1 FROM library_probes WHERE path<>? AND device=? AND inode=? LIMIT 1',
      file.path,
      device,
      inode,
    ) ||
    store.one('SELECT 1 FROM files WHERE id<>? AND path=? LIMIT 1', fileId, file.path) ||
    (tableExists(store, 'file_binding_corrections') &&
      store.one(
        'SELECT 1 FROM file_binding_corrections WHERE device=? AND inode=? LIMIT 1',
        device,
        inode,
      )) ||
    store.one(
      'SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND NOT (path=? AND device=? AND inode=? AND size=? AND mtime=?) LIMIT 1',
      fileId,
      file.path,
      device,
      inode,
      size,
      mtime,
    )
  )
    fail(409, PARTS_REFUSALS.alias)
  const provenance = provenanceOf(store, fileId, file.path)
  return {
    file,
    identity: now.identity,
    libraryDigest: partsLibraryDigest(library!),
    provenance,
    digest: provenanceDigest(provenance),
  }
}

const memberScope = (m: MemberSource): MediaClaimResource => ({
  kind: 'file',
  id: m.file.id,
  libraryId: m.file.library_id,
  device: m.identity.device,
  inode: m.identity.inode,
})

/**
 * Any other media claim on a member (id, sidecars, device/inode) or on its
 * library, from this or any other process; expired rows stay positive.
 */
function positiveOwners(store: Store, members: MemberSource[], ownId: string[]) {
  if (!tableExists(store, 'media_claims')) return false
  for (const m of members) {
    const physical = mediaClaimPhysicalKey(m.identity.device, m.identity.inode)
    const sidecars = m.provenance.subtitles.map((s) => `subtitle:${s.id}`)
    const targets = [m.file.id, ...sidecars]
    const rows = store.all(
      `SELECT DISTINCT c.id FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id
       WHERE (r.scope='file' AND r.target_id IN (${targets.map(() => '?').join(',')}))
          OR (r.device=? AND r.inode=?)
          OR (r.scope='library' AND r.target_id=?)`,
      ...targets,
      physical.device,
      physical.inode,
      m.file.library_id,
    )
    if (rows.some((r) => !ownId.includes(r.id as string))) return true
  }
  return false
}

/** Aggregate history/playback/owner/job refusal for the episode and its chosen files. */
function episodeEligible(
  store: Store,
  titleId: string,
  episodeId: string,
  members: MemberSource[],
  ownClaims: string[] = [],
  nativePlayback?: 'pending' | 'involved',
) {
  const ids = members.map((m) => m.file.id as string),
    marks = ids.map(() => '?').join(',')
  const checks: [string, unknown[]][] = [
    ['SELECT 1 FROM progress WHERE item_id=?', [episodeId]],
    ['SELECT 1 FROM viewing_sessions WHERE item_id=?', [episodeId]],
    [`SELECT 1 FROM playback_metrics WHERE file_id IN (${marks})`, ids],
  ]
  const optional: [string, string, unknown[]][] = [
    [
      'media_version_progress',
      `SELECT 1 FROM media_version_progress WHERE item_id=? OR file_id IN (${marks})`,
      [episodeId, ...ids],
    ],
    [
      'episode_segment_progress',
      'SELECT 1 FROM episode_segment_progress WHERE item_id=?',
      [episodeId],
    ],
    [
      'episode_segment_viewings',
      'SELECT 1 FROM episode_segment_viewings WHERE item_id=?',
      [episodeId],
    ],
    ['episode_part_progress', 'SELECT 1 FROM episode_part_progress WHERE item_id=?', [episodeId]],
    ['episode_part_viewings', 'SELECT 1 FROM episode_part_viewings WHERE item_id=?', [episodeId]],
    ['history_import_entries', 'SELECT 1 FROM history_import_entries WHERE item_id=?', [episodeId]],
    [
      'history_import_mappings',
      'SELECT 1 FROM history_import_mappings WHERE episode_id=?',
      [episodeId],
    ],
  ]
  for (const [table, sql, values] of optional)
    if (tableExists(store, table)) checks.push([sql, values])
  for (const [sql, values] of checks)
    if (store.one(`${sql} LIMIT 1`, ...(values as string[]))) fail(409, PARTS_REFUSALS.history)
  const paths = members.map((m) => m.file.path as string)
  if (
    nativePlayback === 'involved' ||
    playbackInvolves(
      store,
      (t) => ids.includes(t.fileId) || paths.includes(t.path) || t.episodeId === episodeId,
    )
  )
    fail(409, PARTS_REFUSALS.playing)
  if (nativePlayback === 'pending') return
  if (positiveOwners(store, members, ownClaims)) fail(409, PARTS_REFUSALS.owners)
  if (
    store.one(
      "SELECT 1 FROM download_jobs WHERE title_id=? AND state IN ('submitting','downloading','validating','unknown') LIMIT 1",
      titleId,
    ) ||
    (tableExists(store, 'acquisition_upgrade_policies') &&
      store.one(
        "SELECT 1 FROM acquisition_upgrade_policies WHERE title_id=? AND item_id=? AND state IN ('active','paused') LIMIT 1",
        titleId,
        episodeId,
      )) ||
    // A reviewed upgrade already chose this item's default source.
    (tableExists(store, 'media_default_promotions') &&
      store.one(
        'SELECT 1 FROM media_default_promotions WHERE title_id=? AND item_id=? LIMIT 1',
        titleId,
        episodeId,
      ))
  )
    fail(409, PARTS_REFUSALS.jobs)
}

type Snapshot = { id: string; title_id: string; season: number; number: number; name: string }
function target(store: Store, profile: Profile, titleId: string, episodeId: string) {
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  const episode = store.one<Snapshot>(
    'SELECT id,title_id,season,number,name FROM episodes WHERE id=? AND title_id=?',
    episodeId,
    titleId,
  )
  if (!title || title.kind !== 'series' || title.sample || !visible(profile, title) || !episode)
    fail(404, PARTS_REFUSALS.episode)
  return { title: title!, episode: episode! }
}

// ------------------------------------------------------------------ inputs

const fileIdSchema = z.string().min(1).max(100)
const captionRef = z.union([
  z.object({ kind: z.literal('text'), index: z.number().int().min(0).max(127) }).strict(),
  z.object({ kind: z.literal('sidecar'), id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/) }).strict(),
  z.object({ kind: z.literal('bitmap'), index: z.number().int().min(0).max(127) }).strict(),
])
export const partsReviewSchema = z
  .object({
    titleId: z.string().min(1).max(100),
    episodeId: z.string().min(1).max(100),
    fileIds: z.array(fileIdSchema).min(PARTS_LIMITS.minMembers).max(PARTS_LIMITS.maxMembers),
    audio: z
      .array(
        z
          .object({
            members: z
              .array(z.number().int().min(0).max(127).nullable())
              .max(PARTS_LIMITS.maxMembers),
          })
          .strict(),
      )
      .max(PARTS_LIMITS.maxAudio),
    captions: z
      .array(
        z.object({ members: z.array(captionRef.nullable()).max(PARTS_LIMITS.maxMembers) }).strict(),
      )
      .max(PARTS_LIMITS.maxCaptions),
  })
  .strict()
export const partsInspectSchema = z
  .object({
    titleId: z.string().min(1).max(100),
    episodeId: z.string().min(1).max(100),
    fileIds: z.array(fileIdSchema).min(PARTS_LIMITS.minMembers).max(PARTS_LIMITS.maxMembers),
  })
  .strict()
export const partsConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledged: z.literal(true) })
  .strict()

// ----------------------------------------------------------------- facts DTO

const CONTAINERS: Record<string, string> = {
  'video/mp4': 'MP4',
  'video/x-matroska': 'Matroska',
  'video/webm': 'WebM',
  'video/quicktime': 'QuickTime',
}
function libraryName(store: Store, libraryId: string | null) {
  if (!libraryId) return null
  return (
    (store.one('SELECT name FROM library_sources WHERE id=?', libraryId)?.name as string) ?? null
  )
}
function factsDto(
  store: Store,
  source: MemberSource,
  fact: PartsMemberFact,
  catalogueOrder: number,
): PartsMemberFacts {
  const p = source.provenance
  let sizeBytes: number | null = null
  try {
    sizeBytes = statSync(source.file.path).size
  } catch {}
  return {
    fileId: source.file.id,
    catalogueOrder,
    label: (p.label?.label as string | null | undefined) ?? null,
    libraryName: libraryName(store, source.file.library_id),
    container: CONTAINERS[source.file.mime] ?? 'Video file',
    sizeBytes,
    duration: (fact.clock.end - Math.min(0, fact.clock.phase)) / 90000,
    width: fact.display.width,
    height: fact.display.height,
    frameRate: `${fact.fpsNum}/${fact.fpsDen}`,
    codec: fact.video.codec,
    audio: fact.audio.map((a) => ({
      index: a.index,
      kind: 'audio' as const,
      codec: a.codec,
      language: a.language,
      label: a.label,
      channels: a.channels,
      unavailable: null,
    })),
    captions: [
      ...fact.text.map((t) => ({
        index: t.index,
        kind: 'text' as const,
        codec: t.codec,
        language: t.language,
        label: t.label,
        format: null,
        unavailable: null,
      })),
      ...fact.bitmap.map((b) => ({
        index: b.index,
        kind: 'bitmap' as const,
        codec: b.codec,
        language: b.language,
        label: b.label,
        format: b.format,
        unavailable: b.unavailable ?? null,
      })),
    ].sort((a, b) => a.index - b.index),
    sidecars: fact.sidecars,
    retained: {
      observations: p.observations.length,
      scanned: !!p.probe,
      numbering: p.sources.length + p.coordinates.length,
      downloads: p.downloads.length,
      label: (p.label?.label as string | null | undefined) ?? null,
      labelEvents: p.labelEvents.length,
    },
  }
}
const catalogueOrders = (store: Store, titleId: string, episodeId: string) =>
  new Map(
    store
      .all(
        'SELECT id FROM files WHERE title_id=? AND episode_id=? ORDER BY rowid',
        titleId,
        episodeId,
      )
      .map((f, i) => [f.id as string, i + 1]),
  )

// --------------------------------------------------------------- candidates

/** The episode's catalogued files with an aggregate refusal each; no probe, no write. */
export function partsCandidates(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  episodeId: string,
): PartsCandidates {
  return candidateState(store, fresh, titleId, episodeId).body
}

function candidateState(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  episodeId: string,
  nativePlayback?: 'pending' | 'involved',
): { body: PartsCandidates; sources: MemberSource[] } {
  ensurePartsSchema(store)
  const profile = fresh()
  requirePartsAdmin(store, profile)
  const { title, episode } = target(store, profile, titleId, episodeId)
  const files = store.all(
    'SELECT * FROM files WHERE title_id=? AND episode_id=? ORDER BY rowid',
    titleId,
    episodeId,
  )
  const sources: MemberSource[] = []
  const candidates = files.map((f, i) => {
    let refusal: string | null = null
    try {
      sources.push(memberSource(store, titleId, episodeId, f.id))
    } catch (error) {
      refusal = (error as Error).message
    }
    return {
      fileId: f.id as string,
      catalogueOrder: i + 1,
      label:
        (tableExists(store, 'media_version_labels')
          ? (store.one('SELECT label FROM media_version_labels WHERE file_id=?', f.id)
              ?.label as string)
          : null) ?? null,
      duration: Number(f.duration) || 0,
      resolution: f.resolution ?? null,
      container: CONTAINERS[f.mime] ?? 'Video file',
      refusal,
    }
  })
  let refusal: string | null = null
  try {
    episodeEligible(store, titleId, episodeId, sources, [], nativePlayback)
  } catch (error) {
    refusal = (error as Error).message
  }
  const registered = registrationOf(store, profile, episodeId)
  return {
    sources,
    body: {
      titleId,
      titleName: title.name,
      episodeId,
      episodeName: episode.name,
      season: episode.season,
      number: episode.number,
      candidates,
      refusal,
      registered,
    },
  }
}

async function nativePartsCandidates(
  store: Store,
  fresh: () => Profile,
  titleId: string,
  episodeId: string,
) {
  const { body, sources } = candidateState(store, fresh, titleId, episodeId, 'pending')
  if (body.refusal) return body
  const involved = await recheckPartsPlayback(
    episodeId,
    sources.map((s) => ({ fileId: s.file.id, path: s.file.path })),
  )?.then(
    () => false,
    () => true,
  )
  const after = candidateState(store, fresh, titleId, episodeId, involved ? 'involved' : undefined)
  if (!after.body.refusal && !sameSources(sources, after.sources))
    after.body.refusal = PARTS_REFUSALS.provenance
  return after.body
}

function registrationOf(
  store: Store,
  profile: Profile,
  episodeId: string,
): PartsRegistration | null {
  if (!tableExists(store, 'episode_part_sets')) return null
  const set = store.one(
    'SELECT * FROM episode_part_sets WHERE episode_id=? ORDER BY at DESC,rowid DESC LIMIT 1',
    episodeId,
  )
  return set ? registration(store, profile, set) : null
}
function registration(store: Store, profile: Profile, set: Row): PartsRegistration {
  void profile
  const members = partsMembers(store, set.id)
  return {
    partsId: set.id,
    at: set.at,
    count: members.length,
    duration: Number((JSON.parse(set.timeline) as PartsTimeline).duration),
    available: partsSetValid(store, set),
    members: members.map((m) => ({
      ordinal: m.ordinal,
      fileId: m.file_id,
      label:
        (tableExists(store, 'media_version_labels')
          ? (store.one('SELECT label FROM media_version_labels WHERE file_id=?', m.file_id)
              ?.label as string)
          : null) ?? null,
    })),
  }
}

// ---------------------------------------------------------------- inspection

type Checked = {
  profile: Profile
  title: Row
  episode: Snapshot
  sources: MemberSource[]
}
function checkAll(
  store: Store,
  fresh: () => Profile,
  input: { titleId: string; episodeId: string; fileIds: string[] },
  ownClaims: string[] = [],
  nativePlayback?: 'pending' | 'involved',
): Checked {
  const profile = fresh()
  requirePartsAdmin(store, profile)
  const { title, episode } = target(store, profile, input.titleId, input.episodeId)
  if (
    input.fileIds.length < PARTS_LIMITS.minMembers ||
    input.fileIds.length > PARTS_LIMITS.maxMembers ||
    new Set(input.fileIds).size !== input.fileIds.length
  )
    fail(400, PARTS_REFUSALS.count)
  const sources = input.fileIds.map((f) => memberSource(store, input.titleId, input.episodeId, f))
  episodeEligible(store, input.titleId, input.episodeId, sources, ownClaims, nativePlayback)
  return { profile, title, episode, sources }
}
const sameSources = (a: MemberSource[], b: MemberSource[]) =>
  a.length === b.length &&
  a.every((m, i) => m.digest === b[i].digest && samePartsIdentity(m.identity, b[i].identity))

function recheckPartsPlayback(episodeId: string, sources: { fileId: string; path: string }[]) {
  return recheckNativePlayback(
    {
      fileIds: sources.map((s) => s.fileId),
      paths: sources.map((s) => s.path),
      episodeIds: [episodeId],
    },
    PARTS_REFUSALS.playing,
  )
}

async function checkNativeParts(
  store: Store,
  fresh: () => Profile,
  input: { titleId: string; episodeId: string; fileIds: string[] },
  own: string[],
) {
  const before = checkAll(store, fresh, input, own, 'pending')
  const involved = await recheckPartsPlayback(
    input.episodeId,
    before.sources.map((s) => ({ fileId: s.file.id, path: s.file.path })),
  )?.then(
    () => false,
    () => true,
  )
  const after = checkAll(store, fresh, input, own, involved ? 'involved' : undefined)
  if (!sameSources(before.sources, after.sources)) fail(409, PARTS_REFUSALS.provenance)
  return after
}

/**
 * Probes every chosen file under one hold claim (acquired before the first
 * probe, released after the last one closed). Checks are repeated after the
 * hold and after every probe; a change refuses.
 */
async function inspect(
  store: Store,
  fresh: () => Profile,
  input: { titleId: string; episodeId: string; fileIds: string[] },
  after?: (state: Checked, facts: PartsMemberFact[], claim: MediaClaim) => unknown,
) {
  ensurePartsSchema(store)
  const native = nativeVodSelected()
  const initial = native
    ? await checkNativeParts(store, fresh, input, [])
    : checkAll(store, fresh, input)
  const own: string[] = []
  const claim = acquireMediaClaim(store, 'conversion', initial.sources.map(memberScope), 30000, {
    acquired: (reference) => {
      own.push(reference.id)
    },
  })
  try {
    let state = native
      ? await checkNativeParts(store, fresh, input, own)
      : checkAll(store, fresh, input, own)
    if (!sameSources(state.sources, initial.sources)) fail(409, PARTS_REFUSALS.provenance)
    if (native) claim.check()
    const facts: PartsMemberFact[] = []
    const problems: string[] = []
    for (const [i, source] of state.sources.entries()) {
      const ref = internals.memberRef(source.file, source.file.path, null)
      const key = digest(
        [
          'episode-parts-review-probe-v1',
          source.file.id,
          source.identity.device,
          source.identity.inode,
          source.identity.size,
          source.identity.mtime,
        ].join('|'),
      )
      const measured = await memberFacts(store, ref, key, source.file, i + 1)
      claim.check()
      for (const p of measured.problems) problems.push(`File ${i + 1}: ${p}`)
      facts.push(measured.fact)
    }
    state = native
      ? await checkNativeParts(store, fresh, input, own)
      : checkAll(store, fresh, input, own)
    if (!sameSources(state.sources, initial.sources)) fail(409, PARTS_REFUSALS.provenance)
    if (problems.length) fail(409, problems.join(' '))
    return { state, facts, result: after ? await after(state, facts, claim) : undefined }
  } finally {
    claim.release()
  }
}

/** Timeline of the facts in reviewed order, or an explicit refusal. */
function buildTimeline(facts: PartsMemberFact[]): PartsTimeline {
  let plan
  try {
    plan = episodePartsClock(clockInputs({ members: facts } as PartsTimeline))
  } catch {
    return fail(409, PARTS_REFUSALS.timeline)
  }
  // An all-audio first cut (a lead longer than one cut) is refused here, not later.
  for (const p of plan.parts)
    if (!plan.chunk(p.firstChunk).frameTicks.length) fail(409, PARTS_REFUSALS.timeline)
  const { output, maxFps } = partsOutput(facts)
  return {
    version: 1,
    clock: EPISODE_PARTS_CLOCK_VERSION,
    duration: plan.duration,
    durationTicks: plan.durationTicks,
    members: facts,
    output,
    maxFps,
  }
}

export async function inspectParts(store: Store, fresh: () => Profile, input: unknown) {
  const parsed = partsInspectSchema.safeParse(input)
  if (!parsed.success) fail(400, PARTS_REFUSALS.count)
  const { state, facts } = await inspect(store, fresh, parsed.data!)
  const orders = catalogueOrders(store, parsed.data!.titleId, parsed.data!.episodeId)
  let timeline: PartsTimeline | null = null,
    refusal: string | null = null
  try {
    timeline = buildTimeline(facts)
  } catch (error) {
    refusal = (error as Error).message
  }
  return {
    members: state.sources.map((s, i) => factsDto(store, s, facts[i], orders.get(s.file.id) ?? 0)),
    duration: timeline?.duration ?? null,
    normalization: timeline ? partsNormalization(timeline) : [],
    refusal,
  }
}

// ------------------------------------------------------------------ mapping

function describe(fact: PartsMemberFact, index: number | null, kind: 'audio' | 'text' | 'bitmap') {
  if (index === null) return kind === 'audio' ? 'Silence' : 'Nothing'
  const t =
    kind === 'audio'
      ? fact.audio.find((a) => a.index === index)
      : kind === 'text'
        ? fact.text.find((a) => a.index === index)
        : fact.bitmap.find((a) => a.index === index)
  return t ? `Track ${index} · ${t.label}` : 'Unavailable'
}
function validateMapping(
  input: z.infer<typeof partsReviewSchema>,
  facts: PartsMemberFact[],
): PartsMapping {
  const n = facts.length
  const audio: PartsMapping['audio'] = []
  const seen = new Set<string>()
  for (const a of input.audio) {
    if (a.members.length !== n || a.members.every((m) => m === null))
      fail(
        400,
        'Each audio choice needs one track or Silence for every file, and at least one track.',
      )
    a.members.forEach((index, p) => {
      if (index !== null && !facts[p].audio.some((t) => t.index === index))
        fail(400, `File ${p + 1} has no such audio track.`)
    })
    const key = JSON.stringify(a.members)
    if (seen.has(key)) fail(400, 'The same audio choice is listed twice.')
    seen.add(key)
    const first = a.members.findIndex((m) => m !== null)
    const track = facts[first].audio.find((t) => t.index === a.members[first])!
    audio.push({ label: track.label, language: track.language, members: [...a.members] })
  }
  const captions: PartsMapping['captions'] = []
  const seenCaptions = new Set<string>()
  for (const c of input.captions) {
    if (c.members.length !== n || c.members.every((m) => m === null))
      fail(
        400,
        'Each caption choice needs one caption or Nothing for every file, and at least one caption.',
      )
    const kinds = new Set(
      c.members.filter(Boolean).map((r) => (r!.kind === 'bitmap' ? 'bitmap' : 'text')),
    )
    if (kinds.size !== 1)
      fail(
        400,
        'One caption choice cannot mix burned-in and text captions: its mode would change at a join.',
      )
    let label = '',
      language = 'und'
    c.members.forEach((ref, p) => {
      if (!ref) return
      const fact = facts[p]
      if (ref.kind === 'text') {
        const t =
          fact.text.find((x) => x.index === ref.index) ??
          fail(400, `File ${p + 1} has no such text caption.`)
        if (!label) [label, language] = [t.label, t.language]
      } else if (ref.kind === 'sidecar') {
        const t =
          fact.sidecars.find((x) => x.id === ref.id) ??
          fail(400, `File ${p + 1} has no such caption file.`)
        if (!label) [label, language] = [t.label || t.language, t.language]
      } else {
        const t =
          fact.bitmap.find((x) => x.index === ref.index) ??
          fail(400, `File ${p + 1} has no such burned-in caption.`)
        if (t.unavailable) fail(409, `File ${p + 1}: ${t.unavailable}`)
        if (!label) [label, language] = [t.label, t.language]
      }
    })
    const key = JSON.stringify(c.members)
    if (seenCaptions.has(key)) fail(400, 'The same caption choice is listed twice.')
    seenCaptions.add(key)
    captions.push({
      kind: [...kinds][0] as 'text' | 'bitmap',
      label,
      language,
      members: c.members.map((m) =>
        m ? { ...m } : null,
      ) as PartsMapping['captions'][number]['members'],
    })
  }
  return { audio, captions }
}
function reviewTracks(mapping: PartsMapping, facts: PartsMemberFact[]) {
  const audio: PartsReviewTrack[] = mapping.audio.map((a, n) => ({
    ordinal: n + 1,
    label: a.label,
    language: a.language,
    kind: 'audio',
    members: a.members.map((index, p) => describe(facts[p], index, 'audio')),
  }))
  const captions: PartsReviewTrack[] = mapping.captions.map((c, n) => ({
    ordinal: n + 1,
    label: c.label,
    language: c.language,
    kind: c.kind,
    members: c.members.map((ref, p) =>
      !ref
        ? 'Nothing'
        : ref.kind === 'sidecar'
          ? `Caption file · ${facts[p].sidecars.find((s) => s.id === ref.id)?.label || 'unnamed'}`
          : describe(facts[p], ref.index, ref.kind),
    ),
  }))
  return { audio, captions }
}

// -------------------------------------------------------------------- review

type ReviewData = {
  contract: number
  titleId: string
  episodeId: string
  episode: Snapshot
  members: {
    fileId: string
    fileRowid: number
    path: string
    libraryId: string
    libraryDigest: string
    identity: PartsIdentity
    provenanceDigest: string
  }[]
  timeline: PartsTimeline
  timelineDigest: string
  mapping: PartsMapping
}
const timelineDigestOf = (
  t: PartsTimeline,
  mapping: PartsMapping,
  members: ReviewData['members'],
) =>
  digest(
    JSON.stringify([
      'episode-parts-timeline-v1',
      PARTS_STORAGE_CONTRACT,
      t,
      mapping,
      members.map((m) => [m.fileId, m.fileRowid, m.path, m.identity, m.libraryDigest]),
    ]),
  )

function reviewDto(store: Store, row: Row, data: ReviewData, title: Row): PartsReview {
  const t = data.timeline
  const plan = episodePartsClock(clockInputs(t))
  const orders = catalogueOrders(store, data.titleId, data.episodeId)
  const tracks = reviewTracks(data.mapping, t.members)
  return {
    id: row.id,
    digest: row.digest,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    title: { id: title.id, name: title.name },
    episode: {
      id: data.episode.id,
      season: data.episode.season,
      number: data.episode.number,
      name: data.episode.name,
    },
    members: data.members.map((m, i) => {
      const source = {
        file: store.one('SELECT * FROM files WHERE id=?', m.fileId)!,
        provenance: provenanceOf(store, m.fileId, m.path),
      } as MemberSource
      return {
        ...factsDto(store, source, t.members[i], orders.get(m.fileId) ?? 0),
        ordinal: i + 1,
        start: plan.parts[i].start,
        end: plan.parts[i].start + plan.parts[i].duration,
      }
    }),
    duration: plan.duration,
    joins: plan.parts.slice(1).map((p) => p.start),
    audio: tracks.audio,
    captions: tracks.captions,
    normalization: partsNormalization(t),
    retained: [
      'Every file keeps its catalogue record, path, bytes, scan record, labels and provenance exactly as they are.',
      'Other versions of this episode stay separate, with their own progress.',
    ],
    consequences: [
      'These files then play only together, as this one episode, in Auto. None of them opens alone or as a raw file.',
      'Progress, Continue Watching and history are saved for the whole joined episode.',
      'Lantern cannot undo this. A changed, moved or offline file makes the whole episode unavailable until it is restored exactly.',
      ...(data.mapping.audio.length ? [] : ['This episode plays without audio.']),
    ],
  }
}

/**
 * Writes one expiring review (no other state). Every check repeats after the
 * hold and after every probe; the review digest binds actor, account, every
 * member's id/rowid/path/identity/provenance, the timeline and the mapping.
 */
export async function reviewParts(
  store: Store,
  fresh: () => Profile,
  input: unknown,
  now = Date.now(),
) {
  const parsed = partsReviewSchema.safeParse(input)
  if (!parsed.success)
    fail(400, `${PARTS_REFUSALS.count} Choose each audio and caption track explicitly.`)
  const proposal = parsed.data!
  const { result } = await inspect(store, fresh, proposal, (state, facts, claim) => {
    const timeline = buildTimeline(facts)
    const mapping = validateMapping(proposal, facts)
    const members: ReviewData['members'] = state.sources.map((s) => ({
      fileId: s.file.id,
      fileRowid: Number(s.file.file_rowid),
      path: s.file.path,
      libraryId: s.file.library_id,
      libraryDigest: s.libraryDigest,
      identity: s.identity,
      provenanceDigest: s.digest,
    }))
    const data: ReviewData = {
      contract: PARTS_CONTRACT,
      titleId: proposal.titleId,
      episodeId: proposal.episodeId,
      episode: state.episode,
      members,
      timeline,
      timelineDigest: timelineDigestOf(timeline, mapping, members),
      mapping,
    }
    const reviewId = id()
    const reviewDigest = digest(
      JSON.stringify([
        'episode-parts-review-v1',
        reviewId,
        state.profile.id,
        state.profile.accountId,
        data,
      ]),
    )
    store.transaction(() => {
      claim.check()
      store.run('DELETE FROM episode_part_reviews WHERE confirmed_at IS NULL AND expires_at<?', now)
      store.run(
        'DELETE FROM episode_part_reviews WHERE confirmed_at IS NOT NULL AND confirmed_at<?',
        now - REPLAY_MS,
      )
      const pending = Number(
        store.one(
          'SELECT COUNT(*) n FROM episode_part_reviews WHERE profile_id=? AND confirmed_at IS NULL AND cancelled_at IS NULL',
          state.profile.id,
        )!.n,
      )
      if (pending >= PARTS_LIMITS.pendingPerProfile) fail(409, PARTS_REFUSALS.pending)
      store.run(
        'INSERT INTO episode_part_reviews (id,profile_id,account_id,title_id,episode_id,data,digest,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
        reviewId,
        state.profile.id,
        state.profile.accountId,
        proposal.titleId,
        proposal.episodeId,
        JSON.stringify(data),
        reviewDigest,
        now,
        now + REVIEW_MS,
      )
    })
    return reviewDto(
      store,
      store.one('SELECT * FROM episode_part_reviews WHERE id=?', reviewId)!,
      data,
      state.title,
    )
  })
  return result as PartsReview
}

function ownedReview(store: Store, profile: Profile, reviewId: string) {
  if (!ID.test(reviewId)) fail(404, PARTS_REFUSALS.unavailable)
  return (
    store.one(
      'SELECT * FROM episode_part_reviews WHERE id=? AND profile_id=? AND account_id=?',
      reviewId,
      profile.id,
      profile.accountId,
    ) ?? fail(404, PARTS_REFUSALS.unavailable)
  )
}
function receipt(store: Store, profile: Profile, review: Row, replayed: boolean): PartsReceipt {
  const set = partsSetById(store, review.set_id) ?? fail(404, PARTS_REFUSALS.unavailable)
  return { ...registration(store, profile, set!), replayed, reviewId: review.id }
}

/**
 * Confirms one review at most once. The hold is acquired (possibly waiting
 * for another process) before the write transaction; inside it everything is
 * re-established from current state and compared with the review.
 */
export function confirmParts(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  input: unknown,
  now?: number,
): PartsReceipt
export function confirmParts(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  input: unknown,
  now: number,
  checkPlayback: true,
): PartsReceipt | Promise<PartsReceipt>
export function confirmParts(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  input: unknown,
  now = Date.now(),
  checkPlayback = false,
): PartsReceipt | Promise<PartsReceipt> {
  ensurePartsSchema(store)
  const confirmation = partsConfirmSchema.safeParse(input)
  if (!confirmation.success)
    fail(
      400,
      'Confirm that these files, this order, these tracks and the consequences are correct.',
    )
  // Read outside the write transaction only to name what to hold; a replay,
  // expiry or mismatch needs no ownership.
  const pending = (() => {
    const profile = fresh()
    requirePartsAdmin(store, profile)
    const row = ownedReview(store, profile, reviewId)
    if (row.confirmed_at !== null || row.cancelled_at !== null || row.expires_at <= now) return null
    if (row.digest !== confirmation.data!.digest) return null
    const data = JSON.parse(row.data) as ReviewData
    const resources = data.members.map((m): MediaClaimResource => ({
      kind: 'file',
      id: m.fileId,
      libraryId: m.libraryId,
      device: m.identity.device,
      inode: m.identity.inode,
    }))
    return { resources, episodeId: data.episodeId, members: data.members }
  })()
  // Its own hold is never a conflicting owner; every other claim is.
  const own: string[] = []
  const claim = pending
    ? acquireMediaClaim(store, 'conversion', pending.resources, 30000, {
        acquired: (reference) => {
          own.push(reference.id)
        },
      })
    : null
  const commit = (involved: boolean) =>
    store.transaction(() => {
      const profile = fresh()
      requirePartsAdmin(store, profile)
      const row = ownedReview(store, profile, reviewId)
      if (row.digest !== confirmation.data!.digest) fail(409, PARTS_REFUSALS.mismatch)
      if (row.confirmed_at !== null) {
        const title = store.one('SELECT * FROM titles WHERE id=?', row.title_id)
        if (!title || !visible(profile, title)) fail(404, PARTS_REFUSALS.unavailable)
        return receipt(store, profile, row, true)
      }
      if (row.cancelled_at !== null) fail(409, PARTS_REFUSALS.cancelled)
      if (row.expires_at <= Math.max(now, Date.now())) fail(409, PARTS_REFUSALS.expired)
      const data = JSON.parse(row.data) as ReviewData
      const { episode } = target(store, profile, data.titleId, data.episodeId)
      if (JSON.stringify(episode) !== JSON.stringify(data.episode))
        fail(409, PARTS_REFUSALS.provenance)
      const sources = data.members.map((m) =>
        memberSource(store, data.titleId, data.episodeId, m.fileId),
      )
      sources.forEach((s, i) => {
        const m = data.members[i]
        if (
          Number(s.file.file_rowid) !== m.fileRowid ||
          s.file.path !== m.path ||
          s.file.library_id !== m.libraryId ||
          s.libraryDigest !== m.libraryDigest ||
          !samePartsIdentity(s.identity, m.identity) ||
          s.digest !== m.provenanceDigest
        )
          fail(409, PARTS_REFUSALS.provenance)
      })
      episodeEligible(
        store,
        data.titleId,
        data.episodeId,
        sources,
        own,
        involved ? 'involved' : undefined,
      )
      if (timelineDigestOf(data.timeline, data.mapping, data.members) !== data.timelineDigest)
        fail(409, PARTS_REFUSALS.mismatch)
      // The hold of every member, rechecked under this write transaction's lock.
      if (!claim) fail(409, LOST_SOURCE)
      claim!.check()
      // Ownership and the database lock may both have waited. Metadata checks
      // also take time; only a review still valid at this first write can apply.
      const at = Math.max(now, Date.now())
      if (row.expires_at <= at) fail(409, PARTS_REFUSALS.expired)
      const setId = id()
      store.run(
        `INSERT INTO episode_part_sets (id,title_id,episode_id,count,timeline,timeline_digest,mapping,episode_snapshot,contract,actor_id,actor_account_id,review_id,review_digest,at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        setId,
        data.titleId,
        data.episodeId,
        data.members.length,
        JSON.stringify(data.timeline),
        data.timelineDigest,
        JSON.stringify(data.mapping),
        JSON.stringify(data.episode),
        PARTS_STORAGE_CONTRACT,
        profile.id,
        profile.accountId,
        row.id,
        row.digest,
        at,
      )
      data.members.forEach((m, i) =>
        store.run(
          `INSERT INTO episode_part_members (set_id,ordinal,file_id,file_rowid,library_id,library_digest,path,device,inode,size,mtime,provenance_digest,facts)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          setId,
          i + 1,
          m.fileId,
          m.fileRowid,
          m.libraryId,
          m.libraryDigest,
          m.path,
          m.identity.device,
          m.identity.inode,
          m.identity.size,
          m.identity.mtime,
          m.provenanceDigest,
          JSON.stringify(data.timeline.members[i]),
        ),
      )
      // Overlay only: every member's provenance is still exactly the reviewed one.
      for (const [i, m] of data.members.entries())
        if (provenanceDigest(provenanceOf(store, m.fileId, m.path)) !== sources[i].digest)
          fail(409, PARTS_REFUSALS.provenance)
      const changed = store.run(
        'UPDATE episode_part_reviews SET confirmed_at=?,set_id=? WHERE id=? AND confirmed_at IS NULL AND cancelled_at IS NULL',
        at,
        setId,
        row.id,
      ).changes
      if (Number(changed) !== 1) fail(409, PARTS_REFUSALS.unavailable)
      return receipt(store, profile, { ...row, set_id: setId }, false)
    })
  const check =
    checkPlayback && pending ? recheckPartsPlayback(pending.episodeId, pending.members) : undefined
  return finishAfterPlaybackCheck(check, commit, () => {
    claim?.release()
  })
}

export function cancelParts(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  now = Date.now(),
) {
  ensurePartsSchema(store)
  const profile = fresh()
  requirePartsAdmin(store, profile)
  return store.transaction(() => {
    const row = ownedReview(store, profile, reviewId)
    if (row.confirmed_at !== null) fail(409, 'This review was already confirmed.')
    if (row.cancelled_at === null)
      store.run('UPDATE episode_part_reviews SET cancelled_at=? WHERE id=?', now, row.id)
    return { ok: true as const }
  })
}

/** Current state of one review, for an explicit check after an unknown outcome. */
export function partsReviewState(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  now = Date.now(),
): PartsReviewState {
  ensurePartsSchema(store)
  const profile = fresh()
  requirePartsAdmin(store, profile)
  const row = ownedReview(store, profile, reviewId)
  if (row.confirmed_at !== null)
    return { state: 'confirmed', receipt: receipt(store, profile, row, true) }
  if (row.cancelled_at !== null) return { state: 'cancelled' }
  if (row.expires_at <= now) return { state: 'expired' }
  const data = JSON.parse(row.data) as ReviewData
  const title = store.one('SELECT * FROM titles WHERE id=?', data.titleId)
  if (!title || !visible(profile, title)) fail(404, PARTS_REFUSALS.unavailable)
  return { state: 'pending', review: reviewDto(store, row, data, title!) }
}

// --------------------------------------------------------------------- route

/**
 * HTTP adapter (`path` without `/api/`). Returns null outside `manage/episode-parts`.
 *
 *   GET  manage/episode-parts?title=:t&episode=:e      -> PartsCandidates
 *   POST manage/episode-parts/inspect                    -> member facts (no write)
 *   POST manage/episode-parts/reviews                    -> PartsReview
 *   GET  manage/episode-parts/reviews/:id                -> PartsReviewState
 *   POST manage/episode-parts/reviews/:id/confirm        -> PartsReceipt
 *   POST manage/episode-parts/reviews/:id/cancel         -> { ok: true }
 */
export async function routeEpisodeParts(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, parse } = context
  if (path !== 'manage/episode-parts' && !path.startsWith('manage/episode-parts/')) return null
  const rest = path.slice('manage/episode-parts'.length).split('/').filter(Boolean)
  const loose = z.unknown()
  if (!rest.length && method === 'GET') {
    const title = query.get('title'),
      episode = query.get('episode')
    if (!title || !episode || title.length > 100 || episode.length > 100)
      fail(400, PARTS_REFUSALS.episode)
    return {
      status: 200,
      body: nativeVodSelected()
        ? await nativePartsCandidates(store, fresh, title!, episode!)
        : partsCandidates(store, fresh, title!, episode!),
    }
  }
  if (rest.length === 1 && rest[0] === 'inspect' && method === 'POST')
    return { status: 200, body: await inspectParts(store, fresh, await parse(loose)) }
  if (rest.length === 1 && rest[0] === 'reviews' && method === 'POST')
    return { status: 200, body: await reviewParts(store, fresh, await parse(loose)) }
  if (rest[0] === 'reviews' && rest.length === 2 && method === 'GET')
    return { status: 200, body: partsReviewState(store, fresh, rest[1]) }
  if (rest[0] === 'reviews' && rest.length === 3 && rest[2] === 'confirm' && method === 'POST')
    return {
      status: 200,
      body: await confirmParts(store, fresh, rest[1], await parse(loose), Date.now(), true),
    }
  if (rest[0] === 'reviews' && rest.length === 3 && rest[2] === 'cancel' && method === 'POST') {
    await parse(z.object({}).strict())
    return { status: 200, body: cancelParts(store, fresh, rest[1]) }
  }
  return fail(404, 'Unknown joined-episode endpoint.')
}
