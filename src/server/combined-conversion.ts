/**
 * Reviewed conversion of an already catalogued whole episode file into two to
 * eight immutable episode ranges (docs/existing-file-range-conversion.md).
 *
 * The range registration of a NEVER-catalogued file (combined-episodes.ts)
 * refuses any file with recorded provenance and is unchanged. This module is
 * a separate, explicit contract for a file an ordinary library scan already
 * catalogued as ONE whole episode:
 *
 *  - Eligibility: a configured online series/mixed library, the exact staged
 *    canonical path and stat identity, one hard link, no symlink, exactly one
 *    `library` catalogue record at that path bound to one episode, the exact
 *    catalogue observation and scan record of these bytes, no other record,
 *    observation, scan record or correction of the same physical file, no
 *    registration, and NO history of the former episode, of any chosen episode
 *    or of the file itself in ANY profile (progress including reset rows,
 *    viewing sessions including manual ones, per-version and range positions,
 *    imported history and mappings), and no open or still-probing playback.
 *    Nothing is deleted to create eligibility; refusals are aggregate.
 *  - Review: the same bounded frame/audio/boundary probes, opaque profile-bound
 *    tokens, limits, digest and expiry as registration, plus the full
 *    provenance snapshot of the record (row and rowid, binding pointer,
 *    corrections, observations, scan record, numbering/coordinate proof,
 *    version label and its history, sidecars, download records).
 *  - Confirmation, in one write transaction after rechecking everything above
 *    against the review: the SAME `files` row (id, rowid, path, bytes and every
 *    other column) changes only `title_id`/`episode_id` to the chosen series
 *    with no episode; one immutable registration and its ranges are created as
 *    for a new registration, and one immutable before/after conversion record.
 *    Every provenance row is verified unchanged before commit. A repeated
 *    confirmation returns the original outcome with current availability.
 *
 * Serving, versions, progress, captions, raw/alias denial, the scanner and
 * restore then treat the file exactly like any registered combined source.
 */
import { lstatSync, realpathSync } from 'node:fs'
import type { Profile } from '../lib/types.ts'
import type {
  CombinedConversionBinding,
  CombinedConversionFacts,
  CombinedConversionPreview,
  CombinedConversionReceipt,
  CombinedConversionRetained,
  CombinedConversionSummary,
} from '../lib/combined-conversion.ts'
import { COMBINED_LIMITS as LIMITS } from '../lib/combined-episodes.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { visible } from './domain.ts'
import { mediaPath } from './media-paths.ts'
import { ensureFileBindingSchema } from './file-bindings.ts'
import { ensureCatalogueIdentitySchema } from './catalogue-identities.ts'
import { playbackInvolves } from './playback.ts'
import {
  nativeVodSelected,
  recheckNativePlayback,
  withNativePlaybackClaim,
} from './vod-involvement.ts'
import { PARTS_REGISTERED, partsMemberByFile, partsMemberFor } from './episode-parts-store.ts'
import { withMediaClaim, type MediaClaim } from './media-claims.ts'
import {
  LOST_SOURCE,
  requireClaimed,
  sourceScope,
  withSourceClaimSync,
  type ClaimedSource,
} from './source-claims.ts'
import {
  SEGMENT_CONTRACT,
  claimByFile,
  claimFor,
  ensureSegmentSchema,
  identityOf,
  sameIdentity,
  type Identity,
  type Timeline,
} from './episode-segments.ts'
// Cyclic with combined-episodes.ts (its router dispatches here): use these
// bindings only inside functions, never at module evaluation.
import {
  REVIEW_MS,
  STATUS_TEXT,
  UNAVAILABLE,
  combinedConfirmSchema,
  combinedPreviewSchema,
  facts,
  probeTimeline,
  prune,
  receipt,
  requireAdmin,
  reviewParts,
  reviewRanges,
  staged,
  stagedLibrary,
  stagedPurpose,
  tableExists,
  targets,
  timelineDigest,
  tokenPattern,
  type ReviewData,
  type Snapshot,
} from './combined-episodes.ts'

// ------------------------------------------------------------------- schema

const ensured = new WeakSet<Store>()
/** Idempotent; one additive append-only table. Never changes existing rows. */
export function ensureConversionSchema(store: Store) {
  if (ensured.has(store)) return
  ensureSegmentSchema(store)
  ensureFileBindingSchema(store)
  ensureCatalogueIdentitySchema(store)
  provisionCombinedConversionSchema(store)
  if (!store.db.isTransaction) ensured.add(store)
}

export function provisionCombinedConversionSchema(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS combined_episode_conversions (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL UNIQUE REFERENCES combined_episode_sets(id),
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      file_rowid INTEGER NOT NULL,
      preview_id TEXT NOT NULL UNIQUE, review_digest TEXT NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT NOT NULL,
      to_title_id TEXT NOT NULL,
      before TEXT NOT NULL, after TEXT NOT NULL,
      provenance_digest TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS combined_episode_conversions_no_update BEFORE UPDATE ON combined_episode_conversions
      BEGIN SELECT RAISE(ABORT,'Combined episode conversions are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS combined_episode_conversions_no_delete BEFORE DELETE ON combined_episode_conversions
      BEGIN SELECT RAISE(ABORT,'Combined episode conversions are immutable.'); END;
  `)
}

// ------------------------------------------------------------------ wording

export const CONVERSION_REFUSALS = {
  changed: 'This catalogue file changed since you chose it. Browse the folder again.',
  record:
    'This file’s catalogue record changed since you chose it, or it has more than one. Browse the folder again.',
  scanned:
    'Only a present file catalogued by an ordinary scan of this library, with the scan record and catalogue observation of these exact bytes, can be converted. Scan the library again and retry.',
  episode:
    'Only a file catalogued as one whole episode of a series available to this profile can be converted.',
  alias:
    'Another catalogue record, scan record or binding correction refers to this physical file (for example after a move, a replacement or a hard link), so Lantern cannot convert it unambiguously. Nothing was changed.',
  history:
    'This file’s current episode or a chosen episode already has viewing history, progress or imported history on this server. Conversion is only for items no profile has watched, so no history is ever moved to a range; nothing was changed.',
  playing: 'This file or one of these episodes is being played now. Try again after playback ends.',
  provenance:
    'This file’s catalogue record or provenance changed since this review. Review the conversion again.',
  mismatch: 'This review does not match. Review the conversion again.',
  unavailable: 'This review is unavailable. Review the conversion again.',
} as const

// --------------------------------------------------------------- provenance

/**
 * Every recorded fact about this catalogue file that a conversion must keep:
 * the row (with rowid), its binding pointer and corrections, catalogue
 * observations, the scan record of its path, numbering/coordinate proof, the
 * version label and its history, sidecars and download records.
 */
function provenanceOf(store: Store, fileId: string, path: string) {
  const optional = (table: string, sql: string) =>
    tableExists(store, table) ? store.all(sql, fileId) : []
  return {
    file: store.one('SELECT rowid AS file_rowid,* FROM files WHERE id=?', fileId) ?? null,
    binding: store.one('SELECT * FROM file_binding_current WHERE file_id=?', fileId) ?? null,
    corrections: store.all(
      'SELECT * FROM file_binding_corrections WHERE file_id=? ORDER BY rowid',
      fileId,
    ),
    observations: store.all(
      'SELECT * FROM catalogued_file_identities WHERE file_id=? ORDER BY rowid',
      fileId,
    ),
    probe: store.one('SELECT * FROM library_probes WHERE path=?', path) ?? null,
    sources: store.all('SELECT * FROM file_episode_sources WHERE file_id=?', fileId),
    coordinates: optional(
      'file_episode_coordinates',
      'SELECT * FROM file_episode_coordinates WHERE file_id=? ORDER BY rowid',
    ),
    label: optional(
      'media_version_labels',
      'SELECT * FROM media_version_labels WHERE file_id=?',
    )[0],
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
  digest(JSON.stringify(['combined-conversion-provenance-v1', p]))
function retainedOf(p: Provenance): CombinedConversionRetained {
  return {
    observations: p.observations.length,
    scanned: !!p.probe,
    corrections: p.corrections.length,
    numbering: p.sources.length + p.coordinates.length,
    downloads: p.downloads.length,
    sidecars: p.subtitles.length,
    label: (p.label?.label as string | null | undefined) ?? null,
  }
}

type Source = {
  file: Row
  identity: Identity
  former: { title: Row; episode: Snapshot }
  provenance: Provenance
  digest: string
}
/**
 * Synchronous eligibility of a staged conversion (candidate token or review):
 * same library configuration, canonical regular non-symlink file with the
 * exact staged identity and one link, exactly the one ordinary `library`
 * catalogue record bound to one episode, the exact observation and scan record
 * of these bytes, no other record/observation/scan/correction of this physical
 * file and no registration. Run again after every await and inside the
 * confirming transaction.
 */
function verifySource(store: Store, profile: Profile, row: Row): Source {
  stagedLibrary(store, row)
  const staging = JSON.parse(row.data || '{}') as { fileId?: string }
  if (stagedPurpose(row) !== 'conversion' || typeof staging.fileId !== 'string')
    return fail(404, UNAVAILABLE)
  let now
  try {
    const info = lstatSync(row.path)
    if (!info.isFile() || realpathSync(row.path) !== row.path) throw new Error()
    mediaPath(store, row.path)
    now = identityOf(row.path)
  } catch {
    return fail(409, CONVERSION_REFUSALS.changed)
  }
  if (!sameIdentity(now.identity, row)) fail(409, CONVERSION_REFUSALS.changed)
  if (now.nlink !== 1) fail(409, STATUS_TEXT.linked)
  if (claimFor(store, row.path, now.identity) || claimByFile(store, staging.fileId))
    fail(409, STATUS_TEXT.registered)
  // A reviewed part of a joined episode keeps its episode binding for good.
  if (partsMemberByFile(store, staging.fileId) || partsMemberFor(store, row.path, now.identity))
    fail(409, PARTS_REGISTERED)
  const records = store.all('SELECT rowid AS file_rowid,* FROM files WHERE path=?', row.path)
  if (records.length !== 1 || records[0].id !== staging.fileId)
    fail(409, CONVERSION_REFUSALS.record)
  const file = records[0]
  if (file.source !== 'library' || file.present !== 1 || file.library_id !== row.library_id)
    fail(409, CONVERSION_REFUSALS.scanned)
  const episode = file.episode_id
    ? store.one<Snapshot>(
        'SELECT id,title_id,season,number,name FROM episodes WHERE id=? AND title_id=?',
        file.episode_id,
        file.title_id,
      )
    : undefined
  const title = store.one('SELECT * FROM titles WHERE id=?', file.title_id)
  if (!episode || !title || title.kind !== 'series' || !visible(profile, title))
    fail(409, CONVERSION_REFUSALS.episode)
  const { device, inode, size, mtime } = now.identity
  if (
    !store.one(
      'SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND path=? AND device=? AND inode=? AND size=? AND mtime=?',
      file.id,
      row.path,
      device,
      inode,
      size,
      mtime,
    ) ||
    !store.one(
      'SELECT 1 FROM library_probes WHERE path=? AND library_id=? AND device=? AND inode=? AND size=? AND mtime=? AND ok=1',
      row.path,
      row.library_id,
      device,
      inode,
      size,
      mtime,
    )
  )
    fail(409, CONVERSION_REFUSALS.scanned)
  if (
    store.one(
      'SELECT 1 FROM catalogued_file_identities WHERE file_id<>? AND (path=? OR (device=? AND inode=?)) LIMIT 1',
      file.id,
      row.path,
      device,
      inode,
    ) ||
    store.one(
      'SELECT 1 FROM library_probes WHERE path<>? AND device=? AND inode=? LIMIT 1',
      row.path,
      device,
      inode,
    ) ||
    store.one(
      'SELECT 1 FROM file_binding_corrections WHERE file_id<>? AND device=? AND inode=? LIMIT 1',
      file.id,
      device,
      inode,
    ) ||
    store.one(
      'SELECT 1 FROM file_binding_corrections WHERE file_id=? AND (device<>? OR inode<>?) LIMIT 1',
      file.id,
      device,
      inode,
    ) ||
    // The record once observed other bytes or another location (replaced in place).
    store.one(
      'SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND NOT (path=? AND device=? AND inode=? AND size=? AND mtime=?) LIMIT 1',
      file.id,
      row.path,
      device,
      inode,
      size,
      mtime,
    )
  )
    fail(409, CONVERSION_REFUSALS.alias)
  const provenance = provenanceOf(store, file.id, row.path)
  return {
    file,
    identity: now.identity,
    former: { title: title!, episode: episode! },
    provenance,
    digest: provenanceDigest(provenance),
  }
}

/**
 * Refuses when the former episode, any chosen episode or the file itself has
 * ANY recorded viewing state in any profile (disabled profiles, manual and
 * reset-to-zero rows included), or open/pending playback. One aggregate
 * message: nothing about which profile or what position.
 */
/** The owned scope of the catalogue record: native id, parent library, physical identity. */
const ownedSource = (fileId: string, row: Row, identity: Pick<Identity, 'device' | 'inode'>) =>
  ({
    fileId,
    libraryId: row.library_id,
    device: identity.device,
    inode: identity.inode,
  }) satisfies ClaimedSource

function unwatched(store: Store, itemIds: string[], fileId: string, path: string) {
  const ids = [...new Set(itemIds)],
    marks = ids.map(() => '?').join(',')
  const checks: [string, string[]][] = [
    [`SELECT 1 FROM progress WHERE item_id IN (${marks})`, ids],
    [`SELECT 1 FROM viewing_sessions WHERE item_id IN (${marks})`, ids],
    [`SELECT 1 FROM episode_segment_progress WHERE item_id IN (${marks})`, ids],
    [`SELECT 1 FROM episode_segment_viewings WHERE item_id IN (${marks})`, ids],
  ]
  if (tableExists(store, 'media_version_progress'))
    checks.push([
      `SELECT 1 FROM media_version_progress WHERE file_id=? OR item_id IN (${marks})`,
      [fileId, ...ids],
    ])
  if (tableExists(store, 'history_import_entries'))
    checks.push([`SELECT 1 FROM history_import_entries WHERE item_id IN (${marks})`, ids])
  if (tableExists(store, 'history_import_mappings'))
    checks.push([`SELECT 1 FROM history_import_mappings WHERE episode_id IN (${marks})`, ids])
  for (const [sql, values] of checks)
    if (store.one(`${sql} LIMIT 1`, ...values)) fail(409, CONVERSION_REFUSALS.history)
  if (
    playbackInvolves(
      store,
      (t) =>
        t.fileId === fileId ||
        t.path === path ||
        (t.episodeId != null && ids.includes(t.episodeId)),
    )
  )
    fail(409, CONVERSION_REFUSALS.playing)
}

function recheckConversionPlayback(itemIds: string[], fileId: string, path: string) {
  return recheckNativePlayback(
    { fileIds: [fileId], paths: [path], episodeIds: [...new Set(itemIds)] },
    CONVERSION_REFUSALS.playing,
  )
}

function binding(former: Source['former']): CombinedConversionBinding {
  return {
    titleId: former.title.id,
    titleName: former.title.name,
    episodeId: former.episode.id,
    season: former.episode.season,
    number: former.episode.number,
    episodeName: former.episode.name,
  }
}
function conversionFacts(
  store: Store,
  row: Row,
  timeline: Timeline,
  source: Source,
): CombinedConversionFacts {
  const retained = retainedOf(source.provenance)
  return {
    ...facts(store, row, timeline),
    // Ranges clip the file's catalogued sidecar rows; nothing is rescanned.
    sidecarCaptions: retained.sidecars,
    fileId: source.file.id,
    binding: binding(source.former),
    retained,
  }
}

// ---------------------------------------------------------------- candidate

type StagedConversion = {
  purpose: 'conversion'
  fileId: string
  timeline?: Timeline
  provenanceDigest?: string
}

/**
 * Inspects one catalogued file for conversion: eligibility first (no probe of
 * an ineligible file), then the bounded timeline probe, then everything again.
 */
export async function conversionCandidate(store: Store, fresh: () => Profile, tokenId: string) {
  ensureConversionSchema(store)
  let profile = fresh()
  requireAdmin(store, profile)
  const row = staged(store, profile, 'candidate', tokenId)
  if (stagedPurpose(row) !== 'conversion') fail(404, UNAVAILABLE)
  const before = verifySource(store, profile, row)
  unwatched(store, [before.former.episode.id], before.file.id, row.path)
  // Held from before the first probe until every probe has closed.
  const scope = sourceScope(ownedSource(before.file.id, row, before.identity))
  return withMediaClaim(store, 'conversion', scope, async (claim) => {
    profile = fresh()
    requireAdmin(store, profile)
    const held = verifySource(store, profile, staged(store, profile, 'candidate', tokenId))
    if (held.digest !== before.digest) fail(409, CONVERSION_REFUSALS.record)
    const beforeProbe = recheckConversionPlayback([held.former.episode.id], held.file.id, row.path)
    if (beforeProbe) {
      await beforeProbe
      profile = fresh()
      requireAdmin(store, profile)
      if (
        verifySource(store, profile, staged(store, profile, 'candidate', tokenId)).digest !==
        before.digest
      )
        fail(409, CONVERSION_REFUSALS.record)
      unwatched(store, [held.former.episode.id], held.file.id, row.path)
      claim.check()
    }
    const timeline = await probeTimeline(store, row.path, claim)
    profile = fresh()
    requireAdmin(store, profile)
    const current = staged(store, profile, 'candidate', tokenId)
    const source = verifySource(store, profile, current)
    unwatched(store, [source.former.episode.id], source.file.id, current.path)
    if (source.digest !== before.digest) fail(409, CONVERSION_REFUSALS.record)
    const beforeWrite = recheckConversionPlayback(
      [source.former.episode.id],
      source.file.id,
      current.path,
    )
    if (beforeWrite) {
      await beforeWrite
      profile = fresh()
      requireAdmin(store, profile)
      if (
        verifySource(store, profile, staged(store, profile, 'candidate', tokenId)).digest !==
        before.digest
      )
        fail(409, CONVERSION_REFUSALS.record)
      unwatched(store, [source.former.episode.id], source.file.id, current.path)
    }
    const data: StagedConversion = {
      purpose: 'conversion',
      fileId: source.file.id,
      timeline,
      provenanceDigest: source.digest,
    }
    store.transaction(() => {
      claim.check()
      store.run(
        'UPDATE combined_episode_staging SET data=? WHERE id=?',
        JSON.stringify(data),
        current.id,
      )
    })
    return conversionFacts(store, current, timeline, source)
  })
}

// ------------------------------------------------------------------- review

type ConversionData = ReviewData & {
  purpose: 'conversion'
  fileId: string
  fileRowid: number
  before: { title: { id: string; name: string }; episode: Snapshot }
  provenanceDigest: string
}

function previewDto(
  store: Store,
  row: Row,
  data: ConversionData,
  source: Source,
): CombinedConversionPreview {
  const t = data.timeline
  const title = store.one('SELECT id,name FROM titles WHERE id=?', data.titleId)!
  const { ranges, excluded } = reviewParts(data, t)
  const candidate = conversionFacts(store, row, t, source)
  return {
    id: row.id,
    digest: row.digest,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    title: { id: title.id, name: title.name },
    candidate,
    ranges,
    excluded,
    captions: {
      text: candidate.textCaptions,
      sidecars: candidate.sidecarCaptions,
      bitmap: candidate.bitmapCaptions,
    },
    evidence: data.evidence,
    conversion: {
      fileId: data.fileId,
      before: binding(source.former),
      after: { titleId: title.id, titleName: title.name },
      formerChosen: data.ranges.some((r) => r.episode.id === data.before.episode.id),
      retained: candidate.retained,
    },
  }
}

/**
 * Reviews one conversion. Writes only an expiring review row (one pending
 * review per profile, shared with registration). Every check is repeated after
 * each await; probes never run under a transaction.
 */
export async function previewConversion(
  store: Store,
  fresh: () => Profile,
  input: unknown,
  now = Date.now(),
): Promise<CombinedConversionPreview> {
  ensureConversionSchema(store)
  const parsed = combinedPreviewSchema.safeParse(input)
  if (!parsed.success)
    return fail(
      400,
      `Check the episode ranges and try again: ${LIMITS.minRanges}–${LIMITS.maxRanges} ranges, each with an episode, a start and an end.`,
    )
  const proposal = parsed.data
  const check = () => {
    const profile = fresh()
    requireAdmin(store, profile)
    const candidate = staged(store, profile, 'candidate', proposal.candidateId)
    if (stagedPurpose(candidate) !== 'conversion') fail(404, UNAVAILABLE)
    const source = verifySource(store, profile, candidate)
    const target = targets(
      store,
      profile,
      proposal.titleId,
      proposal.ranges.map((r) => r.episodeId),
    )
    unwatched(
      store,
      [...target.episodes.map((e) => e.id), source.former.episode.id],
      source.file.id,
      candidate.path,
    )
    return { profile, candidate, source, target }
  }
  const initial = check()
  const stagedData = JSON.parse(initial.candidate.data || '{}') as StagedConversion
  if (stagedData.provenanceDigest && stagedData.provenanceDigest !== initial.source.digest)
    fail(409, CONVERSION_REFUSALS.record)
  const first = initial.source.digest
  // Held from before any probe until every probe has closed and the review is written.
  const scope = sourceScope(
    ownedSource(initial.source.file.id, initial.candidate, initial.source.identity),
  )
  return withMediaClaim(store, 'conversion', scope, async (claim) => {
    let state = check()
    if (state.source.digest !== first) fail(409, CONVERSION_REFUSALS.record)
    const remote = () =>
      recheckConversionPlayback(
        [...state.target.episodes.map((e) => e.id), state.source.former.episode.id],
        state.source.file.id,
        state.candidate.path,
      )
    const beforeProbe = remote()
    if (beforeProbe) {
      await beforeProbe
      state = check()
      if (state.source.digest !== first) fail(409, CONVERSION_REFUSALS.record)
      claim.check()
    }
    const stored = stagedData.timeline
    const timeline = stored ?? (await probeTimeline(store, state.candidate.path, claim))
    if (!stored) state = check()
    const ranges = await reviewRanges(
      store,
      state.candidate.path,
      timeline,
      proposal.ranges,
      state.target.episodes,
      claim,
    )
    state = check()
    if (state.source.digest !== first) fail(409, CONVERSION_REFUSALS.record)
    const beforeWrite = remote()
    if (beforeWrite) {
      await beforeWrite
      state = check()
      if (state.source.digest !== first) fail(409, CONVERSION_REFUSALS.record)
    }
    return writeConversionReview(store, state, proposal, timeline, ranges, claim, now)
  })
}

function writeConversionReview(
  store: Store,
  state: { profile: Profile; candidate: Row; source: Source; target: { title: Row } },
  proposal: { evidence?: string | null },
  timeline: Timeline,
  ranges: Awaited<ReturnType<typeof reviewRanges>>,
  claim: MediaClaim,
  now: number,
): CombinedConversionPreview {
  const { profile, candidate, source } = state
  const data: ConversionData = {
    purpose: 'conversion',
    titleId: state.target.title.id,
    timeline,
    timelineDigest: timelineDigest(timeline),
    evidence: proposal.evidence?.trim() || null,
    ranges: ranges.map((r) => ({
      episode: r.episode,
      requested: r.requested,
      first: r.first,
      end: r.end,
    })),
    fileId: source.file.id,
    fileRowid: Number(source.file.file_rowid),
    before: {
      title: { id: source.former.title.id, name: source.former.title.name },
      episode: source.former.episode,
    },
    provenanceDigest: source.digest,
  }
  const previewId = id(),
    expiresAt = now + REVIEW_MS
  const reviewDigest = digest(
    JSON.stringify([
      'combined-conversion-v1',
      SEGMENT_CONTRACT,
      previewId,
      profile.id,
      profile.accountId,
      candidate.library_id,
      candidate.library_digest,
      candidate.path,
      candidate.device,
      candidate.inode,
      candidate.size,
      candidate.mtime,
      data.fileId,
      data.fileRowid,
      data.provenanceDigest,
      data.before,
      data.timelineDigest,
      data.titleId,
      data.ranges,
      data.evidence,
      expiresAt,
    ]),
  )
  store.transaction(() => {
    claim.check()
    prune(store, profile, now)
    store.run(
      "DELETE FROM combined_episode_staging WHERE kind='preview' AND profile_id=? AND confirmed_at IS NULL",
      profile.id,
    )
    store.run(
      `DELETE FROM combined_episode_staging WHERE kind='preview' AND confirmed_at IS NULL AND id NOT IN
       (SELECT id FROM combined_episode_staging WHERE kind='preview' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT ?)`,
      LIMITS.pendingReviews - 1,
    )
    store.run(
      `INSERT INTO combined_episode_staging (id,kind,profile_id,account_id,library_id,library_digest,path,relative,device,inode,size,mtime,data,digest,created_at,expires_at)
       VALUES (?,'preview',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      profile.id,
      profile.accountId,
      candidate.library_id,
      candidate.library_digest,
      candidate.path,
      candidate.relative,
      candidate.device,
      candidate.inode,
      candidate.size,
      candidate.mtime,
      JSON.stringify(data),
      reviewDigest,
      now,
      expiresAt,
    )
  })
  return previewDto(store, staged(store, profile, 'preview', previewId), data, source)
}

// ------------------------------------------------------------- confirmation

/** Immutable provenance remains private when its former native item is hidden. */
function visibleFormerBinding(store: Store, profile: Profile, binding: CombinedConversionBinding) {
  const title = store.one('SELECT * FROM titles WHERE id=?', binding.titleId)
  const episode = store.one(
    'SELECT id FROM episodes WHERE id=? AND title_id=?',
    binding.episodeId,
    binding.titleId,
  )
  return title && episode && visible(profile, title) ? binding : null
}

function conversionReceipt(
  store: Store,
  profile: Profile,
  set: Row,
  replayed: boolean,
): CombinedConversionReceipt {
  const record = store.one('SELECT * FROM combined_episode_conversions WHERE set_id=?', set.id)!
  return {
    ...receipt(store, profile, set, replayed),
    conversionId: record.id,
    before: visibleFormerBinding(
      store,
      profile,
      (JSON.parse(record.before) as { binding: CombinedConversionBinding }).binding,
    ),
  }
}
/** The provenance after conversion must equal the review's except the binding itself. */
function onlyBindingChanged(before: Provenance, after: Provenance, titleId: string) {
  const expected = { ...before, file: { ...before.file, title_id: titleId, episode_id: null } }
  return JSON.stringify(expected) === JSON.stringify(after)
}

/**
 * Confirms one conversion. Fresh administrator and age access, the library
 * configuration, canonical path, exact identity and single link, the absence
 * of any registration or other physical claim, the catalogue record and its
 * full provenance snapshot, the former and every chosen episode exactly as
 * reviewed, every profile's history and open/pending playback are rechecked in
 * one write transaction; any difference refuses with no writes. A repeated
 * confirmation of the same review returns the original outcome
 * (`replayed: true`) with current availability after current permission checks.
 */
export function confirmConversion(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now?: number,
): CombinedConversionReceipt
export function confirmConversion(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now: number,
  checkPlayback: true,
): CombinedConversionReceipt | Promise<CombinedConversionReceipt>
export function confirmConversion(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now = Date.now(),
  checkPlayback = false,
): CombinedConversionReceipt | Promise<CombinedConversionReceipt> {
  ensureConversionSchema(store)
  if (!tokenPattern.test(previewId)) fail(404, CONVERSION_REFUSALS.unavailable)
  const confirmation = combinedConfirmSchema.safeParse(input)
  if (!confirmation.success)
    fail(400, 'Confirm that this file, these ranges and episodes and the conversion are correct.')
  // Read outside the write transaction only to name the source to protect;
  // everything is read again inside it. A confirmed, expired or mismatched
  // review needs no ownership: it replays or refuses exactly as before.
  const pending = (() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row = store.one(
      "SELECT * FROM combined_episode_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=? AND digest=? AND confirmed_at IS NULL AND expires_at>?",
      previewId,
      profile.id,
      profile.accountId,
      confirmation.data!.digest,
      now,
    )
    if (!row || stagedPurpose(row) !== 'conversion') return null
    const fileId = (JSON.parse(row.data) as Partial<ConversionData>).fileId
    return typeof fileId === 'string'
      ? { row, source: ownedSource(fileId, row, row as Identity) }
      : null
  })()
  const commit = (owner: { claim: MediaClaim; source: ClaimedSource } | null, involved = false) =>
    store.transaction(() => {
      const profile = fresh()
      requireAdmin(store, profile)
      const row =
        store.one(
          "SELECT * FROM combined_episode_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=?",
          previewId,
          profile.id,
          profile.accountId,
        ) ?? fail(404, CONVERSION_REFUSALS.unavailable)
      if (stagedPurpose(row) !== 'conversion') fail(404, CONVERSION_REFUSALS.unavailable)
      if (row.digest !== confirmation.data!.digest) fail(409, CONVERSION_REFUSALS.mismatch)
      const data = JSON.parse(row.data) as ConversionData
      if (row.confirmed_at !== null) {
        const set = store.one('SELECT * FROM combined_episode_sets WHERE id=?', row.set_id)!
        const title = store.one('SELECT * FROM titles WHERE id=?', set.title_id)
        if (!title || !visible(profile, title)) fail(404, CONVERSION_REFUSALS.unavailable)
        return conversionReceipt(store, profile, set, true)
      }
      if (row.expires_at <= now) fail(409, 'This review expired. Review the conversion again.')
      const library = stagedLibrary(store, row)
      const source = verifySource(store, profile, row)
      if (
        source.file.id !== data.fileId ||
        Number(source.file.file_rowid) !== data.fileRowid ||
        source.digest !== data.provenanceDigest
      )
        fail(409, CONVERSION_REFUSALS.provenance)
      if (
        source.former.title.id !== data.before.title.id ||
        JSON.stringify(source.former.episode) !== JSON.stringify(data.before.episode)
      )
        fail(409, CONVERSION_REFUSALS.provenance)
      const target = targets(
        store,
        profile,
        data.titleId,
        data.ranges.map((r) => r.episode.id),
      )
      for (const [i, episode] of target.episodes.entries())
        if (JSON.stringify(episode) !== JSON.stringify(data.ranges[i].episode))
          fail(409, 'An episode changed since this review. Review the conversion again.')
      unwatched(
        store,
        [...target.episodes.map((e) => e.id), source.former.episode.id],
        source.file.id,
        row.path,
      )
      if (involved) fail(409, CONVERSION_REFUSALS.playing)
      const t = data.timeline
      if (timelineDigest(t) !== data.timelineDigest) fail(409, CONVERSION_REFUSALS.mismatch)
      // Ownership of this record, parent and physical identity, rechecked under
      // this write transaction's lock before anything is written.
      if (!owner) fail(409, LOST_SOURCE)
      requireClaimed(owner!.source, ownedSource(source.file.id, row, source.identity))
      owner!.claim.check()

      // The same catalogue row: only its binding changes, to the series container.
      const changed = store.run(
        'UPDATE files SET title_id=?,episode_id=NULL WHERE id=? AND rowid=? AND path=? AND title_id=? AND episode_id=? AND present=1',
        data.titleId,
        source.file.id,
        data.fileRowid,
        row.path,
        source.former.title.id,
        source.former.episode.id,
      ).changes
      if (Number(changed) !== 1) fail(409, CONVERSION_REFUSALS.provenance)
      const setId = id()
      store.run(
        `INSERT INTO combined_episode_sets (id,file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,contract,actor_id,actor_account_id,preview_id,evidence,eligibility,at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        setId,
        source.file.id,
        data.titleId,
        library.id,
        row.library_digest,
        row.path,
        source.identity.device,
        source.identity.inode,
        source.identity.size,
        source.identity.mtime,
        JSON.stringify(t),
        data.timelineDigest,
        SEGMENT_CONTRACT,
        profile.id,
        profile.accountId,
        row.id,
        data.evidence,
        JSON.stringify({
          previouslyCatalogued: true,
          conversion: true,
          links: 1,
          episodesWatched: false,
          formerEpisodeWatched: false,
          sidecars: source.provenance.subtitles.length,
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
          data.titleId,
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
        fail(409, CONVERSION_REFUSALS.mismatch)
      // Every retained fact is unchanged except the reviewed binding.
      const after = provenanceOf(store, source.file.id, row.path)
      if (!onlyBindingChanged(source.provenance, after, data.titleId))
        fail(409, CONVERSION_REFUSALS.provenance)
      store.run(
        `INSERT INTO combined_episode_conversions (id,set_id,file_id,file_rowid,preview_id,review_digest,from_title_id,from_episode_id,to_title_id,before,after,provenance_digest,device,inode,size,mtime,actor_id,actor_account_id,at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id(),
        setId,
        source.file.id,
        data.fileRowid,
        row.id,
        row.digest,
        source.former.title.id,
        source.former.episode.id,
        data.titleId,
        JSON.stringify({ binding: binding(source.former), provenance: source.provenance }),
        JSON.stringify({
          binding: { titleId: data.titleId, episodeId: null },
          file: after.file,
          setId,
        }),
        source.digest,
        source.identity.device,
        source.identity.inode,
        source.identity.size,
        source.identity.mtime,
        profile.id,
        profile.accountId,
        now,
      )
      store.run(
        'UPDATE combined_episode_staging SET confirmed_at=?,set_id=? WHERE id=?',
        now,
        setId,
        row.id,
      )
      return conversionReceipt(
        store,
        profile,
        store.one('SELECT * FROM combined_episode_sets WHERE id=?', setId)!,
        false,
      )
    })
  if (checkPlayback && pending && nativeVodSelected()) {
    const { row, source } = pending
    const data = JSON.parse(row.data) as ConversionData
    return withNativePlaybackClaim(
      store,
      source,
      {
        fileIds: [source.fileId],
        paths: [row.path],
        episodeIds: [...new Set([...data.ranges.map((r) => r.episode.id), data.before.episode.id])],
      },
      CONVERSION_REFUSALS.playing,
      (owner, involved) => {
        now = Math.max(now, Date.now())
        return commit(owner, involved)
      },
    )
  }
  return withSourceClaimSync(store, pending?.source ?? null, commit)
}

/** Read-only: the conversion that created a registration, if any. */
export function conversionSummary(
  store: Store,
  profile: Profile,
  setId: string,
): CombinedConversionSummary | null {
  if (!tableExists(store, 'combined_episode_conversions')) return null
  const record = store.one('SELECT * FROM combined_episode_conversions WHERE set_id=?', setId)
  if (!record) return null
  const before = visibleFormerBinding(
    store,
    profile,
    (JSON.parse(record.before) as { binding: CombinedConversionBinding }).binding,
  )
  return {
    conversionId: record.id,
    at: record.at,
    from: {
      titleName: before?.titleName ?? 'Restricted series',
      season: before?.season ?? null,
      number: before?.number ?? null,
      name: before?.episodeName ?? null,
    },
  }
}
