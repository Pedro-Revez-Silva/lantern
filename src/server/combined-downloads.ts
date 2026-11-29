/**
 * Reviewed import of one completed combined-episode download file
 * (docs/combined-download-review.md).
 *
 * Product decision (2026-11-10): review EACH completed file's episode
 * boundaries. A native server administrator with acquisition authority opens
 * one exact completed file of one tracked ORDINARY series download, explicitly
 * chooses two to eight native episodes of that download's title and reviewed
 * season scope and enters source-clock cuts for each. Lantern proves the cuts
 * are exact decoded frames (the same bounded probes and media limits as range
 * registration, combined-episodes.ts) and that the file is the one the
 * downloader verified, then a ten-minute review is bound by digest to the
 * actor, the job, the full torrent identity, the downloader endpoint, the
 * local root mapping and root inode, the payload file list, the file's
 * index/name/size/stat identity, the acquisition policy, the episodes, the
 * timeline and every range.
 *
 * Confirmation re-verifies the downloader (outside any transaction) while the
 * source is held, then rechecks everything local under the write lock with a
 * fresh clock and writes, atomically: one `download` catalogue row (series, no
 * episode, never a whole-file version), its catalogue observation, one
 * immutable range registration with a typed download origin
 * (combined-download-origin.ts), its ranges, one immutable import record, the
 * job's `download_files` row for THIS index only and an audit entry. The
 * payload is never moved, copied, renamed, rewritten or deleted, the
 * downloader is never mutated and nothing is searched or dispatched. A review
 * never authorises another file or download; nothing is inferred from names,
 * chapters or running time. Serving, versions, captions, progress and raw
 * denial are the existing range contract.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import type {
  CombinedDownloadFacts,
  CombinedDownloadReceipt,
  CombinedDownloadReview,
  CombinedDownloadStatus,
} from '../lib/combined-downloads.ts'
import { COMBINED_DOWNLOAD_LIMITS as DL } from '../lib/combined-downloads.ts'
import { COMBINED_LIMITS as LIMITS, type CombinedEpisodeRef } from '../lib/combined-episodes.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { titleRow, visible } from './domain.ts'
import { mediaPath } from './media-paths.ts'
import { payloadFiles, requireAcquisitionAdmin } from './acquisition.ts'
import { acquisitionPolicy, audioLanguageMatches } from './acquisition-policy.ts'
import { upgradeDestination, refusedUpgradeJob } from './acquisition-upgrade-defaults.ts'
import { resolutionHeight } from './media-quality.ts'
import { currentDownloader, jobBinding, requireBinding } from './downloaders.ts'
import { identitySummary, loadIdentity } from './torrent-identity.ts'
import { inspectImportedMedia } from './import-inspection.ts'
import { ensureFileBindingSchema } from './file-bindings.ts'
import {
  ensureCatalogueIdentitySchema,
  recordCatalogueIdentity,
  wasCatalogued,
} from './catalogue-identities.ts'
import { PARTS_REGISTERED, partsMemberByFile, partsMemberFor } from './episode-parts-store.ts'
import { acquireMediaClaim, withMediaClaim, type MediaClaim } from './media-claims.ts'
import { LOST_SOURCE, requireClaimed, sourceScope, type ClaimedSource } from './source-claims.ts'
import { playbackInvolves } from './playback.ts'
import { nativeVodSelected, recheckNativePlayback } from './vod-involvement.ts'
import {
  SEGMENT_CONTRACT,
  claimByFile,
  claimFor,
  ensureSegmentSchema,
  identityOf,
  type Identity,
  type Timeline,
} from './episode-segments.ts'
import {
  DOWNLOAD_ORIGIN_PREFIX,
  downloadRoot,
  ensureDownloadOriginSchema,
  insideRoot,
  tableReady,
} from './combined-download-origin.ts'
import {
  MIMES,
  REPLAY_MS,
  STATUS_TEXT,
  combinedCancelSchema,
  combinedConfirmSchema,
  plainText,
  probeTimeline,
  receipt,
  requireAdmin,
  reviewParts,
  reviewRanges,
  timelineDigest,
  tokenPattern,
  type Snapshot,
} from './combined-episodes.ts'

const REVIEW_MS = DL.reviewMinutes * 60000
/**
 * A review is reported `expired` (never applied) only this long after its
 * deadline. Confirmation commits are synchronous and check the deadline with a
 * fresh clock under the write lock, so no confirmation can still commit then.
 */
const EXPIRED_GRACE_MS = 60000
const VIDEO = /\.(?:mkv|mp4|m4v|webm|mov)$/i

// ------------------------------------------------------------------- schema

const ensured = new WeakSet<Store>()
/** Idempotent; additive side tables only. Run outside a caller's transaction. */
export function ensureCombinedDownloadSchema(store: Store) {
  if (ensured.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Combined download review storage must be prepared outside a transaction.')
  ensureSegmentSchema(store)
  ensureFileBindingSchema(store)
  ensureCatalogueIdentitySchema(store)
  provisionCombinedDownloadsSchema(store)
  ensured.add(store)
}

export function provisionCombinedDownloadsSchema(store: Store) {
  ensureDownloadOriginSchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS combined_download_staging (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('candidate','preview')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      job_id TEXT NOT NULL, file_index INTEGER NOT NULL,
      path TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      proof TEXT NOT NULL, proof_digest TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}', digest TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, set_id TEXT
    );
    CREATE INDEX IF NOT EXISTS combined_download_staging_profile ON combined_download_staging(profile_id,kind,created_at);
  `)
}
/** Restore contract (operations.ts island): unconfirmed tokens and reviews never survive. */
export const COMBINED_DOWNLOAD_RESTORE_SQL =
  'DELETE FROM combined_download_staging WHERE confirmed_at IS NULL'

// ------------------------------------------------------------------ wording

export const DOWNLOAD_REFUSALS = {
  unavailable: 'This downloaded file is not available for review. Open the download again.',
  series: 'Reviewed episode ranges can only be imported from a series download.',
  upgrade: 'A reviewed upgrade download is promoted by its own review, not by episode ranges.',
  incomplete:
    'The downloader must report verified completion before import. Refresh the download status and try again.',
  policy:
    'The acquisition policy changed. Review this download against the new policy before importing.',
  identity:
    'Lantern has not proven the full torrent identity of this download, so it cannot be imported as reviewed ranges.',
  root: 'The local download folder or its mapping is unavailable. Nothing was imported.',
  file: 'This file is not a complete, readable video of this download. Nothing was imported.',
  size: 'This file’s size on this server differs from what the downloader reports. Nothing was imported.',
  imported:
    'This downloaded file is already imported or catalogued. Each file is reviewed and imported once.',
  changed:
    'This download, its files or this file changed since you opened it (identity, completion, files, mapping or the bytes on disk). Review it again.',
  scope: 'Each episode must be a native episode of this download’s title and season scope.',
  history:
    'At least one chosen episode already has viewing history, progress or imported history on this server. Reviewed ranges are imported only for episodes no profile has watched; nothing was changed.',
  playing: 'One of these episodes or this file is being played now. Try again after playback ends.',
  quality:
    'This file does not meet the release label or the current resolution policy. Nothing was imported.',
  audio:
    'This file needs at least one audio stream, and the acquisition policy must be classified. Nothing was imported.',
  mismatch: 'This review does not match. Review the ranges again.',
  expired: 'This review expired. Review the ranges again.',
  review: 'This review is unavailable. Review the ranges again.',
} as const

// ---------------------------------------------------------------- authority

/** A native server administrator with the existing acquisition authority (never demo). */
function requireDownloadAdmin(store: Store, profile: Profile) {
  requireAdmin(store, profile)
  requireAcquisitionAdmin(store, profile)
}

// ------------------------------------------------------------------- source

type Proof = {
  v: 1
  jobId: string
  titleId: string
  release: string
  jobPolicy: string
  signature: string
  scope: string
  downloader: { kind: string; endpoint: string }
  torrent: { v1: string | null; v2: string | null; complete: boolean; id: string; savePath: string }
  root: { digest: string; path: string; device: string; inode: string }
  payload: string
  file: { index: number; name: string; size: number }
  path: string
  identity: Identity
}
const proofDigest = (p: Proof) => digest(JSON.stringify(['combined-download-proof-v1', p]))
/** The deterministic catalogue id of a download path (the same id an ordinary import uses). */
const downloadFileId = (path: string) => `download-${digest(path).slice(0, 24)}`
const owned = (p: Pick<Proof, 'path' | 'identity'>): ClaimedSource => ({
  fileId: downloadFileId(p.path),
  libraryId: null,
  device: p.identity.device,
  inode: p.identity.inode,
})

/** The job and title as tracked now: visible series, ordinary, completed, same policy. */
function jobState(store: Store, profile: Profile, jobId: string) {
  const job =
    store.one('SELECT * FROM download_jobs WHERE id=?', jobId) ??
    fail(404, DOWNLOAD_REFUSALS.unavailable)
  const title = titleRow(store, profile, job.title_id)
  if (title.kind !== 'series') fail(409, DOWNLOAD_REFUSALS.series)
  if (upgradeDestination(store, job.id) || refusedUpgradeJob(store, job.id) !== null)
    fail(409, DOWNLOAD_REFUSALS.upgrade)
  if (job.state !== 'validating') fail(409, DOWNLOAD_REFUSALS.incomplete)
  const policy = acquisitionPolicy(store, title)
  if (JSON.parse(job.policy).signature !== policy.signature) fail(409, DOWNLOAD_REFUSALS.policy)
  if (policy.audio === 'blocked') fail(409, DOWNLOAD_REFUSALS.audio)
  return { job, title, policy }
}

/**
 * The file's local facts, synchronously: the attested root, a canonical
 * non-symlink regular file inside it with one link, readable through the
 * shared media authorization, and no recorded provenance anywhere.
 */
function localFile(store: Store, root: ReturnType<typeof downloadRoot>, name: string) {
  if (!root) return fail(409, DOWNLOAD_REFUSALS.root)
  const relName = name.replaceAll('\\', '/')
  if (
    !VIDEO.test(relName) ||
    !MIMES[extname(relName).toLowerCase()] ||
    relName.includes('\0') ||
    isAbsolute(relName) ||
    relName.split('/').some((p) => p === '..' || p === '')
  )
    fail(409, DOWNLOAD_REFUSALS.file)
  const path = resolve(root.path, relName)
  let now
  try {
    if (!insideRoot(root.path, path)) throw new Error()
    if (!lstatSync(path).isFile() || realpathSync(path) !== path) throw new Error()
    mediaPath(store, path)
    now = identityOf(path)
    if (!now.regular) throw new Error()
  } catch {
    return fail(409, DOWNLOAD_REFUSALS.file)
  }
  if (now.nlink !== 1) fail(409, STATUS_TEXT.linked)
  return { path, identity: now.identity }
}

/** Refuses a source with any recorded catalogue, import, correction, range or parts binding. */
function sourceFree(store: Store, jobId: string, index: number, path: string, identity: Identity) {
  if (
    claimFor(store, path, identity) ||
    claimByFile(store, downloadFileId(path)) ||
    store.one(
      'SELECT 1 FROM combined_download_imports WHERE (job_id=? AND file_index=?) OR path=? OR (device=? AND inode=?) LIMIT 1',
      jobId,
      index,
      path,
      identity.device,
      identity.inode,
    )
  )
    fail(409, STATUS_TEXT.registered)
  if (partsMemberFor(store, path, identity) || partsMemberByFile(store, downloadFileId(path)))
    fail(409, PARTS_REGISTERED)
  if (
    store.one('SELECT 1 FROM download_files WHERE job_id=? AND file_index=?', jobId, index) ||
    store.one('SELECT 1 FROM files WHERE path=? OR id=? LIMIT 1', path, downloadFileId(path)) ||
    wasCatalogued(store, path, identity) ||
    store.one(
      'SELECT 1 FROM library_probes WHERE path=? OR (device=? AND inode=?) LIMIT 1',
      path,
      identity.device,
      identity.inode,
    ) ||
    store.one(
      'SELECT 1 FROM file_binding_corrections WHERE device=? AND inode=? LIMIT 1',
      identity.device,
      identity.inode,
    )
  )
    fail(409, DOWNLOAD_REFUSALS.imported)
}

/**
 * Asks the bound downloader (no transaction is open) and returns the full
 * proof of this exact completed file. Every downloader, mapping, file and
 * eligibility fact is checked here; the caller rechecks locally afterwards.
 */
async function proveSource(store: Store, profile: Profile, jobId: string, index: number) {
  const { job, policy } = jobState(store, profile, jobId)
  const located = await payloadFiles(store, job)
  const { torrent, files, localRoot, identity } = located
  if (!torrent.complete || torrent.failed) fail(409, DOWNLOAD_REFUSALS.incomplete)
  if (!identity.complete && !(identity.v1 && identity.v2)) fail(409, DOWNLOAD_REFUSALS.identity)
  const client =
    currentDownloader(store) ?? fail(503, 'Complete the downloader configuration first.')
  const root = downloadRoot(store)
  if (!root || root.path !== localRoot) fail(409, DOWNLOAD_REFUSALS.root)
  const file = files.find((f) => f.index === index) ?? fail(404, DOWNLOAD_REFUSALS.unavailable)
  if (
    !file.complete ||
    !file.selected ||
    typeof file.name !== 'string' ||
    !Number.isSafeInteger(file.index) ||
    !Number.isSafeInteger(file.size)
  )
    fail(409, DOWNLOAD_REFUSALS.file)
  const local = localFile(store, root, file.name)
  if (local.identity.size !== String(file.size)) fail(409, DOWNLOAD_REFUSALS.size)
  sourceFree(store, job.id, index, local.path, local.identity)
  const proof: Proof = {
    v: 1,
    jobId: job.id,
    titleId: job.title_id,
    release: job.release_title,
    jobPolicy: digest(job.policy),
    signature: policy.signature,
    scope: job.scope,
    downloader: { kind: client.kind, endpoint: client.endpoint },
    torrent: {
      v1: identity.v1,
      v2: identity.v2,
      complete: identity.complete,
      id: torrent.id,
      savePath: torrent.savePath.replaceAll('\\', '/').replace(/\/$/, ''),
    },
    root: { digest: root!.digest, path: root!.path, device: root!.device, inode: root!.inode },
    payload: digest(
      JSON.stringify(
        files
          .map((f) => [f.index, f.name, f.size, f.complete, f.selected])
          .sort((a, b) => Number(a[0]) - Number(b[0])),
      ),
    ),
    file: { index: file.index, name: file.name, size: file.size },
    path: local.path,
    identity: local.identity,
  }
  return { proof, digest: proofDigest(proof), files, job }
}

/**
 * Synchronous recheck of a stored proof (after every wait and inside the
 * confirming transaction): the job, title, policy, scope and binding as
 * proven, the same downloader endpoint and stored torrent identity, the same
 * root mapping and directory, the same file and stat identity, still free.
 */
function verifyLocal(store: Store, profile: Profile, proof: Proof) {
  const { job, title, policy } = jobState(store, profile, proof.jobId)
  requireBinding(store, job)
  const client = currentDownloader(store)
  const bound = jobBinding(store, job)
  const { identity } = loadIdentity(store, job)
  if (
    job.title_id !== proof.titleId ||
    job.release_title !== proof.release ||
    digest(job.policy) !== proof.jobPolicy ||
    policy.signature !== proof.signature ||
    job.scope !== proof.scope ||
    !client ||
    client.kind !== proof.downloader.kind ||
    client.endpoint !== proof.downloader.endpoint ||
    (bound.endpoint ?? client.endpoint) !== proof.downloader.endpoint ||
    identity.v1 !== proof.torrent.v1 ||
    identity.v2 !== proof.torrent.v2 ||
    identity.complete !== proof.torrent.complete
  )
    fail(409, DOWNLOAD_REFUSALS.changed)
  const root = downloadRoot(store)
  if (!root || root.digest !== proof.root.digest) fail(409, DOWNLOAD_REFUSALS.changed)
  const local = localFile(store, root, proof.file.name)
  if (
    local.path !== proof.path ||
    JSON.stringify(local.identity) !== JSON.stringify(proof.identity)
  )
    fail(409, DOWNLOAD_REFUSALS.changed)
  sourceFree(store, proof.jobId, proof.file.index, proof.path, proof.identity)
  return { job, title, policy }
}

/**
 * Refuses when any chosen episode or the source has ANY recorded viewing state
 * in any profile (disabled profiles, manual entries and reset rows included),
 * or open/pending playback. One aggregate message.
 */
function unwatched(store: Store, episodeIds: string[], path: string) {
  const fileId = downloadFileId(path)
  const ids = [...new Set(episodeIds)],
    marks = ids.map(() => '?').join(',')
  const checks: [string, string[]][] = [
    [`SELECT 1 FROM progress WHERE item_id IN (${marks})`, ids],
    [`SELECT 1 FROM viewing_sessions WHERE item_id IN (${marks})`, ids],
    [`SELECT 1 FROM episode_segment_progress WHERE item_id IN (${marks})`, ids],
    [`SELECT 1 FROM episode_segment_viewings WHERE item_id IN (${marks})`, ids],
  ]
  if (tableReady(store, 'media_version_progress'))
    checks.push([
      `SELECT 1 FROM media_version_progress WHERE file_id=? OR item_id IN (${marks})`,
      [fileId, ...ids],
    ])
  if (tableReady(store, 'history_import_entries'))
    checks.push([`SELECT 1 FROM history_import_entries WHERE item_id IN (${marks})`, ids])
  if (tableReady(store, 'history_import_mappings'))
    checks.push([`SELECT 1 FROM history_import_mappings WHERE episode_id IN (${marks})`, ids])
  for (const [sql, values] of checks)
    if (store.one(`${sql} LIMIT 1`, ...values)) fail(409, DOWNLOAD_REFUSALS.history)
  if (
    playbackInvolves(
      store,
      (t) =>
        t.fileId === fileId ||
        t.path === path ||
        (t.episodeId != null && ids.includes(t.episodeId)),
    )
  )
    fail(409, DOWNLOAD_REFUSALS.playing)
}

function recheckDownloadPlayback(episodeIds: string[], path: string) {
  return recheckNativePlayback(
    { fileIds: [downloadFileId(path)], paths: [path], episodeIds },
    DOWNLOAD_REFUSALS.playing,
  )
}

/** Every distinct chosen episode, exactly as named, of this title and season scope. */
function chosen(store: Store, profile: Profile, proof: Proof, episodeIds: string[]) {
  const title = titleRow(store, profile, proof.titleId)
  if (
    episodeIds.length < LIMITS.minRanges ||
    episodeIds.length > LIMITS.maxRanges ||
    new Set(episodeIds).size !== episodeIds.length
  )
    fail(400, 'Choose a different episode for each range.')
  const scope = JSON.parse(proof.scope) as number[] | null
  const episodes = episodeIds.map((episodeId) => {
    const episode =
      store.one<Snapshot>(
        'SELECT id,title_id,season,number,name FROM episodes WHERE id=? AND title_id=?',
        episodeId,
        title.id,
      ) ?? fail(404, DOWNLOAD_REFUSALS.scope)
    if (scope && !scope.includes(episode.season)) fail(400, DOWNLOAD_REFUSALS.scope)
    return episode
  })
  return { title, episodes }
}

// ---------------------------------------------------------------- staging

type Media = {
  height: number
  tags: { index: number; language: string }[]
  proof: 'tags' | 'evidence'
}
type CandidateData = { timeline: Timeline; media: Media }
type ReviewData = CandidateData & {
  candidateId: string
  /** Exactly the title facts displayed for this review. */
  title: { id: string; name: string }
  timelineDigest: string
  evidence: string
  ranges: {
    episode: Snapshot
    requested: { start: number; end: number }
    first: number
    end: number
  }[]
}

function prune(store: Store, profile: Profile, now: number) {
  store.run("DELETE FROM combined_download_staging WHERE kind='candidate' AND expires_at<?", now)
  store.run(
    "DELETE FROM combined_download_staging WHERE kind='preview' AND expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)",
    now - EXPIRED_GRACE_MS,
    now - REPLAY_MS,
  )
  store.run(
    `DELETE FROM combined_download_staging WHERE profile_id=? AND kind='candidate' AND id NOT IN
     (SELECT id FROM combined_download_staging WHERE profile_id=? AND kind='candidate' ORDER BY created_at DESC LIMIT ?)`,
    profile.id,
    profile.id,
    LIMITS.tokens - 1,
  )
}
function stagedRow(store: Store, profile: Profile, kind: 'candidate' | 'preview', rowId: string) {
  if (!tokenPattern.test(rowId)) fail(404, DOWNLOAD_REFUSALS.unavailable)
  const row = store.one(
    'SELECT * FROM combined_download_staging WHERE id=? AND kind=? AND profile_id=? AND account_id=?',
    rowId,
    kind,
    profile.id,
    profile.accountId,
  )
  if (!row || (kind === 'candidate' && row.expires_at <= Date.now()))
    return fail(404, DOWNLOAD_REFUSALS.unavailable)
  return row
}

// ------------------------------------------------------------------- facts

function assessMedia(media: Row, job: Row, policy: ReturnType<typeof acquisitionPolicy>): Media {
  const streams: Row[] = Array.isArray(media.streams) ? media.streams : []
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (!video || !(Number(video.width) > 0) || !(Number(video.height) > 0))
    fail(409, DOWNLOAD_REFUSALS.file)
  const height = resolutionHeight(Number(video!.width), Number(video!.height))
  const advertised = /\b(2160|1080|720|576|480)[pi]\b/i.exec(job.release_title)
  if (
    (advertised && height < Number(advertised[1])) ||
    height < policy.minHeight ||
    (policy.maxHeight != null && height > policy.maxHeight)
  )
    fail(409, DOWNLOAD_REFUSALS.quality)
  const audio = streams.filter((s) => s.codec_type === 'audio')
  if (!audio.length) fail(409, DOWNLOAD_REFUSALS.audio)
  const tags = audio.map((s) => ({
    index: Number(s.index),
    language: String(s.tags?.language || '')
      .toLowerCase()
      .slice(0, 16),
  }))
  const languages = tags.map((t) => t.language)
  const proven =
    policy.audio === 'pt-PT'
      ? languages.some((t) => t === 'pt-pt' || t === 'pt_pt')
      : audioLanguageMatches(languages, policy.originalLanguage)
  return { height, tags, proof: proven ? 'tags' : 'evidence' }
}

function factsOf(store: Store, row: Row, proof: Proof, data: CandidateData): CombinedDownloadFacts {
  const t = data.timeline
  const title = store.one('SELECT id,name FROM titles WHERE id=?', proof.titleId)!
  const scope = JSON.parse(proof.scope) as number[] | null
  const job = store.one('SELECT * FROM download_jobs WHERE id=?', proof.jobId)!
  const episodes = store
    .all<Row>(
      'SELECT id,season,number,name FROM episodes WHERE title_id=? ORDER BY season,number,id',
      proof.titleId,
    )
    .filter((e) => !scope || scope.includes(e.season))
    .map((e): CombinedEpisodeRef => ({
      episodeId: e.id,
      season: e.season,
      number: e.number,
      name: e.name,
    }))
  return {
    candidateId: row.id,
    jobId: proof.jobId,
    fileIndex: proof.file.index,
    title: { id: title.id, name: title.name },
    name: proof.file.name.slice(0, 500),
    sizeBytes: proof.file.size,
    otherFiles: Math.max(
      0,
      (JSON.parse(row.data || '{}') as { payloadFiles?: number }).payloadFiles ?? 0,
    ),
    duration: t.duration,
    frameRate:
      t.video.fpsDen === 1
        ? `${t.video.fpsNum} fps`
        : `${(t.video.fpsNum / t.video.fpsDen).toFixed(3)} fps (${t.video.fpsNum}/${t.video.fpsDen})`,
    frames: t.video.frames,
    width: t.video.width,
    height: t.video.height,
    videoCodec: t.video.codec,
    audio: t.audio.map((a) => ({
      index: a.index,
      language: data.media.tags.find((x) => x.index === a.index)?.language || 'und',
      label: `${a.codec} · ${a.channels} channels · ${a.sampleRate} Hz`,
      codec: a.codec,
    })),
    audioProof: data.media.proof,
    textCaptions: t.subtitles.filter((s) => s.text).length,
    bitmapCaptions: t.subtitles.filter((s) => !s.text).length,
    seasons: scope,
    episodes,
    torrent: {
      version: identitySummary(store, job).version,
      downloader: proof.downloader.kind,
    },
    expiresAt: row.expires_at,
  }
}

// ---------------------------------------------------------------- candidate

/**
 * Inspects one completed file: the downloader's verified payload and every
 * local/eligibility fact first (no probe of an ineligible file), then, while
 * the source is held, the import policy probe and the bounded frame timeline,
 * then everything again. Writes only an expiring candidate token.
 */
export async function inspectCombinedDownload(
  store: Store,
  fresh: () => Profile,
  jobId: string,
  indexText: string,
): Promise<CombinedDownloadFacts> {
  ensureCombinedDownloadSchema(store)
  if (!/^\d{1,6}$/.test(indexText) || jobId.length > 100) fail(404, DOWNLOAD_REFUSALS.unavailable)
  const index = Number(indexText)
  let profile = fresh()
  requireDownloadAdmin(store, profile)
  const first = await proveSource(store, profile, jobId, index)
  profile = fresh()
  requireDownloadAdmin(store, profile)
  verifyLocal(store, profile, first.proof)
  return withMediaClaim(store, 'import', sourceScope(owned(first.proof)), async (claim) => {
    // The claim may have waited for another writer: authority and facts afresh.
    profile = fresh()
    requireDownloadAdmin(store, profile)
    verifyLocal(store, profile, first.proof)
    unwatched(store, [], first.proof.path)
    const beforeProbe = recheckDownloadPlayback([], first.proof.path)
    if (beforeProbe) {
      await beforeProbe
      profile = fresh()
      requireDownloadAdmin(store, profile)
      verifyLocal(store, profile, first.proof)
      unwatched(store, [], first.proof.path)
      claim.check()
    }
    const media = await inspectImportedMedia(store, first.proof.path, claim)
    profile = fresh()
    requireDownloadAdmin(store, profile)
    const { job, policy } = verifyLocal(store, profile, first.proof)
    const assessed = assessMedia(media, job, policy)
    const timeline = await probeTimeline(store, first.proof.path, claim)
    profile = fresh()
    requireDownloadAdmin(store, profile)
    verifyLocal(store, profile, first.proof)
    unwatched(store, [], first.proof.path)
    const beforeWrite = recheckDownloadPlayback([], first.proof.path)
    if (beforeWrite) await beforeWrite
    const rowId = id()
    const data = {
      timeline,
      media: assessed,
      payloadFiles: first.files.filter((f) => f.index !== index).length,
    }
    store.transaction(() => {
      // BEGIN IMMEDIATE can wait after the last probe. Recheck authority and
      // the exact local proof under this lock before publishing a candidate.
      profile = fresh()
      requireDownloadAdmin(store, profile)
      claim.check()
      verifyLocal(store, profile, first.proof)
      unwatched(store, [], first.proof.path)
      const now = Date.now()
      prune(store, profile, now)
      store.run(
        `INSERT INTO combined_download_staging (id,kind,profile_id,account_id,job_id,file_index,path,device,inode,size,mtime,proof,proof_digest,data,created_at,expires_at)
         VALUES (?,'candidate',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        rowId,
        profile.id,
        profile.accountId,
        jobId,
        index,
        first.proof.path,
        first.proof.identity.device,
        first.proof.identity.inode,
        first.proof.identity.size,
        first.proof.identity.mtime,
        JSON.stringify(first.proof),
        first.digest,
        JSON.stringify(data),
        now,
        now + REVIEW_MS,
      )
    })
    return factsOf(store, stagedRow(store, profile, 'candidate', rowId), first.proof, data)
  })
}

// ------------------------------------------------------------------- review

const key = z.string().min(1).max(100)
export const combinedDownloadReviewSchema = z
  .object({
    candidateId: z.string().regex(tokenPattern),
    ranges: z
      .array(
        z
          .object({
            episodeId: key,
            start: z.number().finite().min(0).max(172800),
            end: z.number().finite().min(0).max(172800),
          })
          .strict(),
      )
      .min(LIMITS.minRanges)
      .max(LIMITS.maxRanges),
    evidence: plainText(DL.evidenceLength),
  })
  .strict()

function reviewDto(store: Store, row: Row, candidate: Row): CombinedDownloadReview {
  const proof = JSON.parse(row.proof) as Proof,
    data = JSON.parse(row.data) as ReviewData & { payloadFiles?: number }
  const { ranges, excluded } = reviewParts(data, data.timeline)
  const facts = factsOf(store, candidate, proof, data)
  const title = data.title ?? fail(409, 'This review needs fresh title facts. Review again.')
  return {
    id: row.id,
    digest: row.digest,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    jobId: proof.jobId,
    fileIndex: proof.file.index,
    title: { id: title.id, name: title.name },
    candidate: { ...facts, title, candidateId: data.candidateId, expiresAt: row.expires_at },
    ranges,
    excluded,
    captions: { text: facts.textCaptions, bitmap: facts.bitmapCaptions },
    evidence: data.evidence,
  }
}

/**
 * Reviews one file's ranges. Every check is repeated after each await; probes
 * never run under a transaction. Writes only an expiring review (one pending
 * review per profile, at most 50 pending server-wide).
 */
export async function reviewCombinedDownload(
  store: Store,
  fresh: () => Profile,
  input: unknown,
): Promise<CombinedDownloadReview> {
  ensureCombinedDownloadSchema(store)
  const parsed = combinedDownloadReviewSchema.safeParse(input)
  if (!parsed.success)
    return fail(
      400,
      `Check the episode ranges and evidence: ${LIMITS.minRanges}–${LIMITS.maxRanges} ranges, each with an episode, a start and an end, and how you checked them.`,
    )
  const proposal = parsed.data
  if (proposal.evidence.trim().length < DL.minEvidence)
    fail(
      400,
      'Record how you identified these episodes, their audio and their boundaries before review.',
    )
  const check = () => {
    const profile = fresh()
    requireDownloadAdmin(store, profile)
    const candidate = stagedRow(store, profile, 'candidate', proposal.candidateId)
    const proof = JSON.parse(candidate.proof) as Proof
    if (proofDigest(proof) !== candidate.proof_digest) fail(409, DOWNLOAD_REFUSALS.changed)
    verifyLocal(store, profile, proof)
    const target = chosen(
      store,
      profile,
      proof,
      proposal.ranges.map((r) => r.episodeId),
    )
    unwatched(
      store,
      target.episodes.map((e) => e.id),
      proof.path,
    )
    return { profile, candidate, proof, target }
  }
  const initial = check()
  return withMediaClaim(store, 'import', sourceScope(owned(initial.proof)), async (claim) => {
    let state = check()
    const beforeProbe = recheckDownloadPlayback(
      state.target.episodes.map((e) => e.id),
      state.proof.path,
    )
    if (beforeProbe) {
      await beforeProbe
      state = check()
      claim.check()
    }
    const data = JSON.parse(state.candidate.data) as CandidateData & { payloadFiles: number }
    const ranges = await reviewRanges(
      store,
      state.proof.path,
      data.timeline,
      proposal.ranges,
      state.target.episodes,
      claim,
    )
    state = check()
    const beforeWrite = recheckDownloadPlayback(
      state.target.episodes.map((e) => e.id),
      state.proof.path,
    )
    if (beforeWrite) await beforeWrite
    return writeReview(store, check, proposal.evidence.trim(), data, ranges, claim)
  })
}

function writeReview(
  store: Store,
  recheck: () => {
    profile: Profile
    candidate: Row
    proof: Proof
    target: ReturnType<typeof chosen>
  },
  evidence: string,
  data: CandidateData & { payloadFiles: number },
  ranges: Awaited<ReturnType<typeof reviewRanges>>,
  claim: MediaClaim,
): CombinedDownloadReview {
  return store.transaction(() => {
    // The final metadata write can wait too. Its actor, candidate expiry,
    // source, episodes and all-profile history must still be current then.
    const { profile, candidate, proof, target } = recheck()
    claim.check()
    for (const [i, episode] of target.episodes.entries())
      if (JSON.stringify(episode) !== JSON.stringify(ranges[i].episode))
        fail(409, 'An episode changed during inspection. Review the ranges again.')
    const review: ReviewData & { payloadFiles: number } = {
      candidateId: candidate.id,
      title: { id: target.title.id, name: target.title.name },
      timeline: data.timeline,
      timelineDigest: timelineDigest(data.timeline),
      media: data.media,
      payloadFiles: data.payloadFiles,
      evidence,
      ranges: ranges.map((r) => ({
        episode: r.episode,
        requested: r.requested,
        first: r.first,
        end: r.end,
      })),
    }
    const reviewId = id(),
      now = Date.now(),
      expiresAt = now + REVIEW_MS
    const reviewDigest = digest(
      JSON.stringify([
        'combined-download-v2',
        SEGMENT_CONTRACT,
        reviewId,
        profile.id,
        profile.accountId,
        candidate.proof_digest,
        review.timelineDigest,
        review.media,
        review.title,
        review.ranges,
        review.evidence,
        expiresAt,
      ]),
    )
    prune(store, profile, now)
    // One pending review per profile; at most 50 pending server-wide.
    store.run(
      "DELETE FROM combined_download_staging WHERE kind='preview' AND profile_id=? AND confirmed_at IS NULL",
      profile.id,
    )
    store.run(
      `DELETE FROM combined_download_staging WHERE kind='preview' AND confirmed_at IS NULL AND id NOT IN
       (SELECT id FROM combined_download_staging WHERE kind='preview' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT ?)`,
      LIMITS.pendingReviews - 1,
    )
    store.run(
      `INSERT INTO combined_download_staging (id,kind,profile_id,account_id,job_id,file_index,path,device,inode,size,mtime,proof,proof_digest,data,digest,created_at,expires_at)
       VALUES (?,'preview',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      reviewId,
      profile.id,
      profile.accountId,
      proof.jobId,
      proof.file.index,
      proof.path,
      proof.identity.device,
      proof.identity.inode,
      proof.identity.size,
      proof.identity.mtime,
      candidate.proof,
      candidate.proof_digest,
      JSON.stringify(review),
      reviewDigest,
      now,
      expiresAt,
    )
    return reviewDto(store, stagedRow(store, profile, 'preview', reviewId), candidate)
  })
}

/** Discards the caller's own pending review. Never touches a confirmed one. */
export function cancelCombinedDownload(store: Store, fresh: () => Profile, reviewId: string) {
  ensureCombinedDownloadSchema(store)
  const profile = fresh()
  requireDownloadAdmin(store, profile)
  if (!tokenPattern.test(reviewId)) fail(404, DOWNLOAD_REFUSALS.review)
  store.run(
    "DELETE FROM combined_download_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=? AND confirmed_at IS NULL",
    reviewId,
    profile.id,
    profile.accountId,
  )
  return { ok: true as const }
}

// ------------------------------------------------------------- confirmation

function downloadReceipt(
  store: Store,
  profile: Profile,
  set: Row,
  replayed: boolean,
): CombinedDownloadReceipt {
  const record = store.one('SELECT * FROM combined_download_imports WHERE set_id=?', set.id)!
  const job = store.one('SELECT state FROM download_jobs WHERE id=?', record.job_id)
  return {
    ...receipt(store, profile, set, replayed),
    importId: record.id,
    reviewId: record.preview_id,
    reviewDigest: record.review_digest,
    jobId: record.job_id,
    fileIndex: record.file_index,
    jobState: job?.state ?? null,
  }
}
/** A confirmed review's receipt, after current permission checks; null when hidden. */
function replay(store: Store, profile: Profile, setId: string) {
  const set = store.one('SELECT * FROM combined_episode_sets WHERE id=?', setId)
  const title = set && store.one('SELECT * FROM titles WHERE id=?', set.title_id)
  if (!set || !title || !visible(profile, title)) return null
  return downloadReceipt(store, profile, set, true)
}

/**
 * Confirms one review. While the source is held: the bound downloader is asked
 * again OUTSIDE any transaction and must report exactly the reviewed proof;
 * then, in one write transaction with a fresh clock, fresh administrator and
 * age access, the review, its deadline, the job, binding, endpoint, identity,
 * root mapping, file identity, absence of any provenance, the episodes as
 * reviewed and every profile's history and open playback are rechecked, and
 * everything is written at once. A repeated confirmation of the same review
 * returns the original outcome (`replayed: true`) with current availability.
 */
export async function confirmCombinedDownload(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  input: unknown,
): Promise<CombinedDownloadReceipt> {
  ensureCombinedDownloadSchema(store)
  if (!tokenPattern.test(reviewId)) fail(404, DOWNLOAD_REFUSALS.review)
  const confirmation = combinedConfirmSchema.safeParse(input)
  if (!confirmation.success)
    fail(400, 'Confirm that this file, these ranges and these episodes are correct.')
  const wanted = confirmation.data!.digest
  // Read outside the write transaction only to name the source to protect; a
  // confirmed, expired or mismatched review replays or refuses without it.
  const pending = (() => {
    const profile = fresh()
    requireDownloadAdmin(store, profile)
    return store.one(
      "SELECT * FROM combined_download_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=? AND digest=? AND confirmed_at IS NULL AND expires_at>?",
      reviewId,
      profile.id,
      profile.accountId,
      wanted,
      Date.now(),
    )
  })()
  if (!pending) return commit(store, fresh, reviewId, wanted, null)
  // Another connection or process may confirm the same review meanwhile: it is
  // then answered as a replay of that outcome, never as a new refusal.
  const confirmedMeanwhile = () =>
    !!store.one(
      'SELECT 1 FROM combined_download_staging WHERE id=? AND confirmed_at IS NOT NULL',
      reviewId,
    )
  const proof = JSON.parse(pending.proof) as Proof
  const claim = acquireMediaClaim(store, 'import', sourceScope(owned(proof)))
  try {
    if (confirmedMeanwhile()) return commit(store, fresh, reviewId, wanted, null)
    const profile = fresh()
    requireDownloadAdmin(store, profile)
    let now
    try {
      now = await proveSource(store, profile, proof.jobId, proof.file.index)
    } catch (error) {
      if (confirmedMeanwhile()) return commit(store, fresh, reviewId, wanted, null)
      throw error
    }
    if (now.digest !== pending.proof_digest) fail(409, DOWNLOAD_REFUSALS.changed)
    if (nativeVodSelected()) {
      const data = JSON.parse(pending.data) as ReviewData
      try {
        await recheckDownloadPlayback(
          data.ranges.map((r) => r.episode.id),
          proof.path,
        )
      } catch (error) {
        if (confirmedMeanwhile()) return commit(store, fresh, reviewId, wanted, null)
        throw error
      }
    }
    claim.check()
    return commit(store, fresh, reviewId, wanted, {
      claim,
      source: owned(proof),
      files: now.files,
    })
  } finally {
    claim.release()
  }
}

function commit(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
  wanted: string,
  owner: {
    claim: MediaClaim
    source: ClaimedSource
    files: Awaited<ReturnType<typeof proveSource>>['files']
  } | null,
): CombinedDownloadReceipt {
  return store.transaction(() => {
    // The clock is read under the write lock, after every wait.
    const now = Date.now()
    const profile = fresh()
    requireDownloadAdmin(store, profile)
    const row =
      store.one(
        "SELECT * FROM combined_download_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=?",
        reviewId,
        profile.id,
        profile.accountId,
      ) ?? fail(404, DOWNLOAD_REFUSALS.review)
    if (row.digest !== wanted) fail(409, DOWNLOAD_REFUSALS.mismatch)
    if (row.confirmed_at !== null)
      return replay(store, profile, row.set_id) ?? fail(404, DOWNLOAD_REFUSALS.review)
    if (row.expires_at <= now) fail(409, DOWNLOAD_REFUSALS.expired)
    if (!owner) fail(409, LOST_SOURCE)
    const proof = JSON.parse(row.proof) as Proof
    if (proofDigest(proof) !== row.proof_digest) fail(409, DOWNLOAD_REFUSALS.changed)
    const data = JSON.parse(row.data) as ReviewData
    const { job } = verifyLocal(store, profile, proof)
    const target = chosen(
      store,
      profile,
      proof,
      data.ranges.map((r) => r.episode.id),
    )
    if (!data.title || data.title.id !== target.title.id || data.title.name !== target.title.name)
      fail(409, 'The title changed since this review. Review the ranges again.')
    for (const [i, episode] of target.episodes.entries())
      if (JSON.stringify(episode) !== JSON.stringify(data.ranges[i].episode))
        fail(409, 'An episode changed since this review. Review the ranges again.')
    unwatched(
      store,
      target.episodes.map((e) => e.id),
      proof.path,
    )
    const t = data.timeline
    if (timelineDigest(t) !== data.timelineDigest) fail(409, DOWNLOAD_REFUSALS.mismatch)
    // Ownership of this file and physical identity, under this write lock.
    requireClaimed(owner!.source, owned(proof))
    owner!.claim.check()

    const fileId = downloadFileId(proof.path),
      importId = id(),
      setId = id()
    store.run(
      `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,NULL,?,?,?,?,1,'download',NULL)`,
      fileId,
      proof.titleId,
      proof.path,
      MIMES[extname(proof.path).toLowerCase()] ?? 'video/mp4',
      t.duration,
      `${data.media.height}p`,
    )
    recordCatalogueIdentity(store, fileId, { path: proof.path, ...proof.identity })
    store.run(
      `INSERT INTO combined_episode_sets (id,file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,contract,actor_id,actor_account_id,preview_id,evidence,eligibility,at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      setId,
      fileId,
      proof.titleId,
      `${DOWNLOAD_ORIGIN_PREFIX}${importId}`,
      proof.root.digest,
      proof.path,
      proof.identity.device,
      proof.identity.inode,
      proof.identity.size,
      proof.identity.mtime,
      JSON.stringify(t),
      data.timelineDigest,
      SEGMENT_CONTRACT,
      profile.id,
      profile.accountId,
      row.id,
      data.evidence,
      JSON.stringify({
        previouslyCatalogued: false,
        download: { jobId: proof.jobId, fileIndex: proof.file.index },
        links: 1,
        episodesWatched: false,
        sidecars: 0,
        reviewedAt: row.created_at,
      }),
      now,
    )
    for (const [i, r] of data.ranges.entries())
      store.run(
        `INSERT INTO episode_file_segments (id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
        id(),
        setId,
        i + 1,
        proof.titleId,
        r.episode.id,
        r.first,
        r.end,
        r.requested.start,
        r.requested.end,
        JSON.stringify(r.episode),
      )
    // Exactly the reviewed ranges: 2–8, ordinals 1..n in source order, never
    // overlapping, each of a distinct episode.
    const rows = store.all(
      'SELECT * FROM episode_file_segments WHERE set_id=? ORDER BY ordinal',
      setId,
    )
    if (
      rows.length !== data.ranges.length ||
      rows.length < LIMITS.minRanges ||
      rows.length > LIMITS.maxRanges ||
      new Set(rows.map((r) => r.episode_id)).size !== rows.length ||
      rows.some(
        (r, i) =>
          r.ordinal !== i + 1 ||
          r.end_frame <= r.first_frame ||
          r.end_frame > t.video.frames ||
          (i > 0 && rows[i - 1].end_frame > r.first_frame),
      )
    )
      fail(409, DOWNLOAD_REFUSALS.mismatch)
    store.run(
      `INSERT INTO combined_download_imports (id,set_id,file_id,job_id,file_index,preview_id,review_digest,title_id,path,device,inode,size,mtime,root_digest,proof,proof_digest,evidence,actor_id,actor_account_id,at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      importId,
      setId,
      fileId,
      proof.jobId,
      proof.file.index,
      row.id,
      row.digest,
      proof.titleId,
      proof.path,
      proof.identity.device,
      proof.identity.inode,
      proof.identity.size,
      proof.identity.mtime,
      proof.root.digest,
      row.proof,
      row.proof_digest,
      data.evidence,
      profile.id,
      profile.accountId,
      now,
    )
    // Only THIS payload index is marked imported; every other file is unchanged.
    store.run(
      'INSERT INTO download_files (job_id,file_index,file_id,evidence,verified_by) VALUES (?,?,?,?,?)',
      proof.jobId,
      proof.file.index,
      fileId,
      data.evidence,
      profile.id,
    )
    store.run(
      'INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)',
      id(),
      proof.jobId,
      profile.id,
      'combined-file-import',
      JSON.stringify({
        index: proof.file.index,
        fileId,
        setId,
        importId,
        reviewId: row.id,
        ranges: data.ranges.map((r) => ({
          episodeId: r.episode.id,
          firstFrame: r.first,
          endFrame: r.end,
        })),
        evidence: data.evidence,
        audio: data.media.proof === 'tags' ? data.media.tags : 'operator evidence',
        quality: data.media.height,
        policy: proof.signature,
        torrent: { v1: proof.torrent.v1, v2: proof.torrent.v2 },
      }),
    )
    const videos = owner!.files.filter((f) => VIDEO.test(f.name) && f.selected)
    const allImported =
      videos.length > 0 &&
      videos.every((f) =>
        store.one(
          'SELECT 1 FROM download_files WHERE job_id=? AND file_index=?',
          proof.jobId,
          f.index,
        ),
      )
    store.run(
      'UPDATE download_jobs SET state=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND state=?',
      allImported ? 'imported' : 'validating',
      allImported
        ? 'Media files imported. Subtitle verification remains pending; no audio tracks or seeding settings were changed.'
        : 'Some files are imported. Review the remaining media files.',
      job.id,
      'validating',
    )
    store.run(
      'UPDATE combined_download_staging SET confirmed_at=?,set_id=? WHERE id=?',
      now,
      setId,
      row.id,
    )
    return downloadReceipt(
      store,
      profile,
      store.one('SELECT * FROM combined_episode_sets WHERE id=?', setId)!,
      false,
    )
  })
}

/**
 * Read-only exact state of one review for the profile that created it, so an
 * unknown confirmation outcome can be settled without sending it again.
 */
export function combinedDownloadStatus(
  store: Store,
  fresh: () => Profile,
  reviewId: string,
): CombinedDownloadStatus {
  ensureCombinedDownloadSchema(store)
  const profile = fresh()
  requireDownloadAdmin(store, profile)
  if (!tokenPattern.test(reviewId)) fail(404, DOWNLOAD_REFUSALS.review)
  const now = Date.now()
  const row = store.one(
    "SELECT * FROM combined_download_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=?",
    reviewId,
    profile.id,
    profile.accountId,
  )
  const record = store.one(
    'SELECT set_id FROM combined_download_imports WHERE preview_id=? AND actor_id=? AND actor_account_id=?',
    reviewId,
    profile.id,
    profile.accountId,
  )
  const setId = (row?.confirmed_at != null ? row.set_id : null) ?? record?.set_id
  if (setId) {
    const receipt = replay(store, profile, setId) ?? fail(404, DOWNLOAD_REFUSALS.review)
    return { id: reviewId, state: 'confirmed', receipt }
  }
  if (!row) return { id: reviewId, state: 'absent', receipt: null }
  return {
    id: reviewId,
    state: now >= row.expires_at + EXPIRED_GRACE_MS ? 'expired' : 'pending',
    receipt: null,
  }
}

// -------------------------------------------------------------------- route

/**
 * HTTP adapter. `path` is the API path without `/api/`; returns null outside
 * `manage/combined-downloads`.
 *
 *   GET  manage/combined-downloads/jobs/:jobId/candidates/:index -> CombinedDownloadFacts
 *   POST manage/combined-downloads/reviews                       -> CombinedDownloadReview (201)
 *   GET  manage/combined-downloads/reviews/:id                   -> CombinedDownloadStatus
 *   POST manage/combined-downloads/reviews/:id/cancel            -> { ok }
 *   POST manage/combined-downloads/reviews/:id/confirm           -> CombinedDownloadReceipt
 */
export async function routeCombinedDownloads(context: {
  store: Store
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, fresh, method, path, query, parse } = context
  const base = 'manage/combined-downloads'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  requireDownloadAdmin(store, fresh())
  if (query.size) fail(400, 'Combined download review routes take no query parameters.')
  let parts: string[]
  try {
    parts = path.slice(base.length).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return fail(404, 'Unknown combined download endpoint.')
  }
  if (parts.some((p) => p.length > 100)) fail(404, 'Unknown combined download endpoint.')
  if (method === 'GET' && parts.length === 4 && parts[0] === 'jobs' && parts[2] === 'candidates')
    return { status: 200, body: await inspectCombinedDownload(store, fresh, parts[1], parts[3]) }
  if (parts[0] === 'reviews') {
    if (method === 'GET' && parts.length === 2)
      return { status: 200, body: combinedDownloadStatus(store, fresh, parts[1]) }
    if (method === 'POST' && parts.length === 1) {
      const input = await parse(combinedDownloadReviewSchema)
      return { status: 201, body: await reviewCombinedDownload(store, fresh, input) }
    }
    if (method === 'POST' && parts.length === 3 && parts[2] === 'confirm') {
      const input = await parse(combinedConfirmSchema)
      return { status: 200, body: await confirmCombinedDownload(store, fresh, parts[1], input) }
    }
    if (method === 'POST' && parts.length === 3 && parts[2] === 'cancel') {
      await parse(combinedCancelSchema)
      return { status: 200, body: cancelCombinedDownload(store, fresh, parts[1]) }
    }
  }
  return fail(404, 'Unknown combined download endpoint.')
}
