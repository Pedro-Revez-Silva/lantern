import { constants, existsSync } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { resolve, relative, isAbsolute, extname } from 'node:path'
import type { AcquisitionContext, DownloadJob, Profile, ReleaseCandidate } from '../lib/types.ts'
import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { titleDto, titleRow, requireManager, visible, profileDto } from './domain.ts'
import { acquisitionPolicy, assessRelease, audioLanguageMatches } from './acquisition-policy.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { resolutionHeight } from './media-quality.ts'
import { importHoldExclusion } from './request-import-holds.ts'
import { requesterTitleHidden } from './library-access.ts'
import { arrTitleStatus, assertNativeScope } from './arr-fence.ts'
import { prowlarr, downloadArtifact } from './acquisition-connectors.ts'
import {
  bindJob,
  bindingMessage,
  bindingState,
  downloader,
  downloaderStatus,
  ensureDownloaderBindingSchema,
  jobDownloader,
  NotSubmitted,
  pinLegacyBinding,
  requireBinding,
  requireSameDownloader,
  type Downloader,
  type DownloaderFile,
  type Located,
} from './downloaders.ts'
import type { DownloaderStatus, JobDownloader } from '../lib/downloader.ts'
import {
  ensureTorrentIdentitySchema,
  identitySummary,
  jobsByIdentity,
  loadIdentity,
  mergeIdentity,
  primaryKey,
  saveIdentity,
  type TorrentIdentity,
  type TorrentIdentitySummary,
} from './torrent-identity.ts'
import { checkpoint, linkDownload, isBackgroundExecution } from './execution.ts'
import {
  seriesReleaseMatch,
  matchDownloadedEpisode,
  sourceNumbers,
  SERIES_WARNING,
} from './series-matching.ts'
import { recordFileCoordinate } from './source-coordinates.ts'
import { assertUnclaimed } from './episode-segments.ts'
import { PARTS_IMPORT_REFUSAL, assertNotPartsMember } from './episode-parts-store.ts'
import { catalogueIdentity, recordCatalogueIdentity } from './catalogue-identities.ts'
import { acquireMediaClaim, type MediaClaim } from './media-claims.ts'
import { inspectImportedMedia } from './import-inspection.ts'
import {
  upgradeDestination,
  refusedUpgradeJob,
  UPGRADE_JOB_IMPORT,
} from './acquisition-upgrade-defaults.ts'
const COMBINED_IMPORT =
  'This file is a registered combined episode source (or a link to one) and cannot be imported as an ordinary file.'

const caches = new WeakMap<
  Store,
  Map<string, { titleId: string; release: Row; policy: string; expires: number }>
>()
const refreshing = new WeakMap<Store, Map<string, { until: number; pending: Promise<void> }>>()
export function retainReleaseCandidate(store: Store, key: string) {
  const cache = caches.get(store),
    entry = cache?.get(key)
  if (entry) {
    cache!.delete(key)
    cache!.set(key, { ...entry, expires: Date.now() + 900000 })
  }
}
/** A cached, unexpired search result for trusted server paths (reviewed upgrades). */
export function releaseCandidate(store: Store, key: string) {
  const entry = caches.get(store)?.get(key)
  return entry && entry.expires >= Date.now() ? entry : undefined
}
export const acquisitionConfiguration = (store: Store) => acquisitionMissing(store.options)
export function requireAcquisitionAdmin(store: Store, profile: Profile) {
  requireManager(store, profile, true)
  if (profile.accountId === 'demo-household' && !store.options.allowDemoAcquisition)
    fail(
      403,
      'Demo profiles cannot access configured acquisition services. Use a native administrator account.',
    )
}
function acquisitionTitle(store: Store, profile: Profile, titleId: string): Row {
  const title = titleRow(store, profile, titleId)
  const metadata = store.one('SELECT details FROM title_metadata WHERE title_id=?', titleId)
  return { ...title, original_name: metadata ? JSON.parse(metadata.details).originalName : '' }
}
export function approvedScope(store: Store, titleId: string) {
  const interests = store
    .all(
      `SELECT i.profile_id,d.seasons FROM interests i JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id JOIN titles t ON t.id=i.title_id
     LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.title_id=? AND i.withdrawn=0 AND COALESCE(d.state,'approved')='approved'
     AND (p.account_id<>'demo-household' OR ?=1) AND p.disabled=0 AND a.disabled=0 AND p.can_request=1 AND a.can_request=1
     AND (p.age_limit IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=p.age_limit))
     AND (a.age_limit IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=a.age_limit))
     AND ${importHoldExclusion(store)}`,
      titleId,
      store.options.allowDemoAcquisition ? 1 : 0,
    )
    .filter((interest) => !requesterTitleHidden(store, interest.profile_id, titleId))
  return {
    approved: interests.length > 0,
    seasons: interests.some((i) => !i.seasons || i.seasons === 'null')
      ? null
      : [...new Set<number>(interests.flatMap((i) => JSON.parse(i.seasons)))].sort((a, b) => a - b),
  }
}
export type DownloadJobDto = DownloadJob & {
  torrent?: TorrentIdentitySummary
  downloader?: JobDownloader
}
function dto(store: Store, row: Row): DownloadJobDto {
  return {
    torrent: identitySummary(store, row),
    downloader: jobDownloader(store, row),
    id: row.id,
    titleId: row.title_id,
    titleName: store.one('SELECT name FROM titles WHERE id=?', row.title_id)!.name,
    name: row.release_title,
    indexer: row.indexer_name,
    state: row.state,
    progress: Math.round(row.progress * 100),
    message: row.message,
    updatedAt: row.updated_at,
    policy: JSON.parse(row.policy),
  }
}
function jobRow(store: Store, profile: Profile, jobId: string) {
  const job =
    store.one('SELECT * FROM download_jobs WHERE id=?', jobId) ?? fail(404, 'Download unavailable.')
  titleRow(store, profile, job.title_id)
  return job
}
export function acquisitionContext(
  store: Store,
  profile: Profile,
  titleId: string,
): AcquisitionContext & {
  downloader: DownloaderStatus
  jobs: DownloadJobDto[]
  arr?: NonNullable<ReturnType<typeof arrTitleStatus>>
} {
  requireManager(store, profile, true)
  if (
    store.options.prowlarrUrl ||
    store.options.qbittorrentUrl ||
    (store.options as { transmissionUrl?: string }).transmissionUrl ||
    (store.options as { delugeUrl?: string }).delugeUrl
  )
    requireAcquisitionAdmin(store, profile)
  const title = acquisitionTitle(store, profile, titleId),
    scope = approvedScope(store, titleId),
    missing = acquisitionConfiguration(store),
    arr = arrTitleStatus(store, titleId)
  return {
    ...(arr ? { arr } : {}),
    configured: !missing.length,
    missing,
    downloader: downloaderStatus(store),
    policy: acquisitionPolicy(store, title),
    approvedInterest: scope.approved,
    requestedSeasons: scope.seasons,
    jobs: store
      .all(
        'SELECT * FROM download_jobs WHERE title_id=? ORDER BY created_at DESC,rowid DESC',
        titleId,
      )
      .map((j) => dto(store, j)),
  }
}
function event(store: Store, titleId: string, kind: string) {
  store.run('INSERT INTO request_events (id,title_id,kind) VALUES (?,?,?)', id(), titleId, kind)
}
export async function searchReleases(
  store: Store,
  profile: Profile,
  titleId: string,
  query?: string,
  indexerId?: number,
) {
  requireAcquisitionAdmin(store, profile)
  const title = acquisitionTitle(store, profile, titleId),
    policy = acquisitionPolicy(store, title)
  if (!store.options.prowlarrUrl || !store.options.prowlarrKey)
    fail(503, 'Prowlarr search is not configured.')
  const params = new URLSearchParams({
    query: query?.trim() || `${title.original_name || title.name} ${title.year || ''}`.trim(),
    type: 'search',
    limit: '100',
  })
  if (policy.audio === 'pt-PT') {
    if (!store.options.ptPtIndexerId)
      fail(409, 'Configure the PT-PT Prowlarr indexer ID before searching PT-PT acquisitions.')
    params.set('indexerIds', String(store.options.ptPtIndexerId))
  } else if (indexerId) params.set('indexerIds', String(indexerId))
  const [raw, releases] = await Promise.all([
    prowlarr(store, 'api/v1/indexer'),
    prowlarr(store, `api/v1/search?${params}`),
  ])
  if (!Array.isArray(raw) || !Array.isArray(releases))
    fail(502, 'Prowlarr returned unexpected search metadata.')
  let cache = caches.get(store)
  if (!cache) caches.set(store, (cache = new Map()))
  const candidates: ReleaseCandidate[] = []
  for (const release of (releases as Row[]).slice(0, 200)) {
    if (!release || !Number.isInteger(release.indexerId)) continue
    const candidate = assessRelease(
      title,
      policy,
      release,
      (raw as Row[]).find((i) => i.id === release.indexerId),
      store.options.ptPtIndexerId,
    )
    let series: ReturnType<typeof seriesReleaseMatch> | undefined
    if (title.kind === 'series') {
      series = seriesReleaseMatch(store, titleId, release, approvedScope(store, titleId).seasons)
      if (series.automatic) {
        candidate.warnings = candidate.warnings.filter((w) => w !== SERIES_WARNING)
        candidate.evidence.push(series.message)
      } else candidate.warnings.push(series.message)
    }
    const key = id()
    if (cache.size >= 400) cache.delete(cache.keys().next().value!)
    cache.set(key, { titleId, release, policy: policy.signature, expires: Date.now() + 900000 })
    candidates.push({
      id: key,
      ...candidate,
      indexerId: release.indexerId,
      ...(series ? { series } : {}),
    })
  }
  return {
    policy,
    results: candidates.sort(
      (a, b) =>
        a.rejected.length - b.rejected.length ||
        (b.height ?? 0) - (a.height ?? 0) ||
        (b.seeders ?? 0) - (a.seeders ?? 0),
    ),
  }
}
/** qBittorrent locator, kept for existing callers. */
export { locateQbittorrent as locateTorrent } from './downloaders.ts'
/** Persist identifiers learned from a verified downloader match. */
function confirm(
  store: Store,
  client: Downloader,
  job: Row,
  identity: TorrentIdentity,
  located: Located,
) {
  if (located.status !== 'verified') return identity
  pinLegacyBinding(store, job, client)
  let next = identity
  const evidence: Parameters<typeof saveIdentity>[4] = []
  for (const field of ['v1', 'v2'] as const) {
    const value = located.learned[field]
    if (!value) continue
    // Never let a learned identifier collide with another job for this title.
    if (
      jobsByIdentity(store, job.title_id, { ...identity, [field]: value }).some(
        (j) => j.id !== job.id,
      )
    )
      continue
    next = { ...next, [field]: value, claims: { ...next.claims, [field]: undefined } }
    delete next.claims[field]
    evidence.push({ field, value, source: client.kind, verified: true })
  }
  const { row } = loadIdentity(store, job)
  if (!row?.confirmed && located.proof) evidence.push(...located.proof)
  if (!row)
    for (const field of ['v1', 'v2'] as const)
      if (identity[field])
        evidence.unshift({
          field,
          value: identity[field]!,
          source: 'legacy',
          verified: false,
          note: 'Recorded before exact v2 identity tracking.',
        })
  if (evidence.length || !row?.confirmed || row?.downloader_id !== located.id)
    try {
      saveIdentity(store, job.id, job.title_id, next, evidence, { downloaderId: located.id })
    } catch (e) {
      // Another record already owns an identifier; keep tracking without merging them.
      if (!/UNIQUE constraint/.test(String((e as Error)?.message))) throw e
      return identity
    }
  return next
}
/** Message prefix for jobs whose downloader entry is related only by a truncated identifier. */
export const TRUNCATED_IDENTITY = 'The downloader reports only a truncated identifier'
export async function dispatchRelease(
  store: Store,
  profile: Profile,
  titleId: string,
  key: string,
  evidence: string,
  seasons: number[] | null,
) {
  checkpoint(store)
  requireAcquisitionAdmin(store, profile)
  assertNativeScope(store, titleId)
  if (acquisitionConfiguration(store).length)
    fail(503, 'Complete the acquisition connector configuration before dispatch.')
  const client = downloader(store)
  const cached = caches.get(store)?.get(key)
  if (!cached || cached.titleId !== titleId || cached.expires < Date.now())
    fail(409, 'This search result expired. Search again before dispatch.')
  const selected = cached!,
    title = acquisitionTitle(store, profile, titleId),
    policy = acquisitionPolicy(store, title)
  if (selected.policy !== policy.signature)
    fail(409, 'The acquisition policy changed. Search again and review the release.')
  const raw = await prowlarr(store, 'api/v1/indexer')
  const assessed = assessRelease(
    title,
    policy,
    selected.release,
    Array.isArray(raw) ? raw.find((i) => i.id === selected.release.indexerId) : undefined,
    store.options.ptPtIndexerId,
  )
  if (assessed.rejected.length) fail(409, assessed.rejected.join(' '))
  const seriesMatch =
    title.kind === 'series'
      ? seriesReleaseMatch(store, titleId, selected.release, approvedScope(store, titleId).seasons)
      : undefined
  if (seriesMatch?.automatic)
    assessed.warnings = assessed.warnings.filter((w) => w !== SERIES_WARNING)
  if (assessed.warnings.length && evidence.trim().length < 5)
    fail(400, 'Record release-language/season evidence before dispatching this candidate.')
  const scope = approvedScope(store, titleId)
  if (!scope.approved) fail(409, 'No active approved request remains for this title.')
  if (title.kind === 'movie') seasons = null
  else {
    seasons = seasons ?? scope.seasons
    const known = titleDto(store, profile, title).seasons.map((s) => s.number)
    if (
      seasons &&
      (!seasons.length ||
        seasons.some(
          (s) => !known.includes(s) || (scope.seasons != null && !scope.seasons.includes(s)),
        ))
    )
      fail(400, 'Choose seasons covered by an active approved request.')
    if (scope.seasons != null && seasons == null) fail(400, 'Select the requested season scope.')
    if (
      seriesMatch?.automatic &&
      seasons &&
      seriesMatch.nativeSeasons.some((s) => !seasons!.includes(s))
    )
      fail(400, 'The selected native scope does not cover this release.')
  }
  const rootOption = store.options.downloadRoot!,
    clientPathOption = store.options.downloadClientPath
  const root = await realpath(rootOption).catch(() =>
    fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
  )
  const initialRoot = await stat(root, { bigint: true }).catch(() =>
    fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
  )
  if (!initialRoot.isDirectory()) fail(409, 'The download root must be a directory.')
  await using rootHandle = await open(
    root,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  ).catch(() =>
    fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
  )
  const rootInfo = await rootHandle
    .stat({ bigint: true })
    .catch(() =>
      fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
    )
  if (rootInfo.dev !== initialRoot.dev || rootInfo.ino !== initialRoot.ino)
    fail(409, 'The local download root changed. Restore its mapping before dispatch.')
  const beforeMutation = async () => {
    if (
      store.options.downloadRoot !== rootOption ||
      store.options.downloadClientPath !== clientPathOption
    )
      fail(409, 'The download mapping changed. Review the release before dispatch.')
    const actual = await realpath(rootOption).catch(() =>
      fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
    )
    const currentRoot = await stat(actual, { bigint: true }).catch(() =>
      fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
    )
    if (
      actual !== root ||
      !currentRoot.isDirectory() ||
      currentRoot.dev !== rootInfo.dev ||
      currentRoot.ino !== rootInfo.ino
    )
      fail(409, 'The local download root changed. Restore its mapping before dispatch.')
    checkpoint(store)
    requireAcquisitionAdmin(store, profile)
    requireSameDownloader(store, client)
    assertNativeScope(store, titleId)
    const currentScope = approvedScope(store, titleId)
    if (
      !currentScope.approved ||
      (title.kind === 'series' &&
        currentScope.seasons != null &&
        (seasons == null || seasons.some((s) => !currentScope.seasons!.includes(s)))) ||
      acquisitionPolicy(store, titleRow(store, profile, titleId)).signature !== policy.signature
    )
      fail(409, 'Approved scope or policy changed before dispatch. Review again.')
  }
  const artifact = await downloadArtifact(store, selected.release)
  checkpoint(store)
  // Downloader capability for this exact identity (v2-only, btmh-only, RPC version)
  // is checked before any client mutation.
  await client.preflight(artifact.identity)
  checkpoint(store)
  // Recheck policy and approval after network I/O, before any client mutation.
  if (
    acquisitionPolicy(store, titleRow(store, profile, titleId)).signature !== policy.signature ||
    !approvedScope(store, titleId).approved
  )
    fail(409, 'The request or policy changed. Review it before dispatch.')
  ensureTorrentIdentitySchema(store)
  const priorFor = () => {
    const rows = jobsByIdentity(store, titleId, artifact.identity)
    if (rows.length > 1)
      fail(
        409,
        'Several tracked downloads share identifiers with this release. Review them before dispatch.',
      )
    return rows[0]
  }
  const merged = (job: Row | undefined) =>
    job ? mergeIdentity(loadIdentity(store, job).identity, artifact.identity) : artifact.identity
  const prior = priorFor()
  if (prior && refusedUpgradeJob(store, prior.id) !== null)
    fail(
      409,
      'This payload belongs to a refused upgrade and is retained without resubmission. Choose a different release.',
    )
  // Validate the combined identity before trusting the prior job.
  const lookupIdentity = merged(prior)
  const missingPayload = (job: Row) =>
    job.state === 'imported' &&
    store
      .all(
        'SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?',
        job.id,
      )
      .some((f) => !f.present || !existsSync(f.path))
  const usable = (job: Row | undefined) => !!job && job.state !== 'failed' && !missingPayload(job)
  if (usable(prior)) {
    // Keep what this artifact proves (e.g. a .torrent's v1 for a job tracked from btmh).
    const known = loadIdentity(store, prior!).identity
    if (
      known.v1 !== lookupIdentity.v1 ||
      known.v2 !== lookupIdentity.v2 ||
      known.complete !== lookupIdentity.complete
    )
      try {
        saveIdentity(store, prior!.id, titleId, lookupIdentity, artifact.evidence)
      } catch (e) {
        if (!/UNIQUE constraint/.test(String((e as Error)?.message))) throw e
      }
    return dto(store, prior!)
  }
  // A failed or missing payload is only ever resubmitted to the backend that tracked it.
  if (prior) requireBinding(store, prior, client)
  const located = await client.locate(lookupIdentity, { scan: 'always' })
  checkpoint(store)
  if (located.status === 'conflict') fail(409, `${located.reason} Nothing was submitted.`)
  await beforeMutation()
  requireAcquisitionAdmin(store, profile)
  requireSameDownloader(store, client)
  // Another request may have won while the client was queried.
  const concurrent = priorFor()
  if (usable(concurrent)) return dto(store, concurrent!)
  const existing = concurrent ?? prior
  const freshScope = approvedScope(store, titleId)
  checkpoint(store)
  if (
    !freshScope.approved ||
    (title.kind === 'series' &&
      freshScope.seasons != null &&
      (seasons == null || seasons.some((s) => !freshScope.seasons!.includes(s)))) ||
    acquisitionPolicy(store, titleRow(store, profile, titleId)).signature !== policy.signature
  )
    fail(409, 'Approved scope or policy changed before dispatch. Review again.')
  const jobId = existing?.id || id()
  const snapshot = {
    ...policy,
    release: {
      title: selected.release.title,
      indexerId: selected.release.indexerId,
      protocol: selected.release.protocol,
      tmdbId: selected.release.tmdbId,
      size: selected.release.size,
      seeders: selected.release.seeders,
    },
    note: [policy.note, evidence.trim()].filter(Boolean).join('\n'),
    ...(seriesMatch ? { series: seriesMatch } : {}),
  }
  const identity = merged(existing)
  const infoKey = existing?.info_hash ?? primaryKey(identity)
  let raced: Row | undefined
  store.transaction(() => {
    // Another connection may have recorded this payload since the lookup.
    const latest = priorFor()
    if (latest && latest.id !== jobId) {
      if (usable(latest)) return void (raced = latest)
      fail(409, 'This payload is tracked by another download record. Refresh and review it.')
    }
    // The same record was re-dispatched concurrently (it was failed or missing before).
    if (latest && usable(latest)) return void (raced = latest)
    requireSameDownloader(store, client)
    if (existing) requireBinding(store, existing, client)
    assertNativeScope(store, titleId)
    if (
      title.kind === 'movie' &&
      store.one(
        "SELECT id FROM download_jobs WHERE title_id=? AND id<>? AND state NOT IN ('failed','imported')",
        titleId,
        jobId,
      )
    )
      fail(
        409,
        'Another acquisition already tracks this film. Review it before dispatching a different payload.',
      )
    if (existing && missingPayload(existing))
      store.run(
        'UPDATE files SET present=0 WHERE id IN (SELECT file_id FROM download_files WHERE job_id=?)',
        existing.id,
      )
    store.run(
      `INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET policy=excluded.policy,scope=excluded.scope,state='submitting',message='',progress=0,selected_by=excluded.selected_by,updated_at=CURRENT_TIMESTAMP`,
      jobId,
      titleId,
      infoKey,
      assessed.name,
      selected.release.indexerId,
      assessed.indexer,
      JSON.stringify(snapshot),
      JSON.stringify(seasons),
      'submitting',
      profile.id,
    )
    store.run(
      'INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)',
      id(),
      jobId,
      profile.id,
      'dispatch',
      JSON.stringify({
        policy: snapshot,
        scope: seasons,
        infoHash: infoKey,
        identity: { v1: identity.v1, v2: identity.v2, complete: identity.complete },
      }),
    )
    saveIdentity(store, jobId, titleId, identity, artifact.evidence)
    bindJob(store, jobId, client)
    linkDownload(jobId)
    event(store, titleId, 'searching')
  })
  if (raced) return dto(store, raced)
  const fresh = store.one('SELECT * FROM download_jobs WHERE id=?', jobId)!
  if (located.status === 'truncated') {
    store.run(
      "UPDATE download_jobs SET state='unknown',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
      `${TRUNCATED_IDENTITY} for this payload. Nothing was submitted; confirm its full v2 hash before import.`,
      jobId,
    )
    return dto(store, jobRow(store, profile, jobId))
  }
  let adopted = located.status === 'verified'
  if (adopted) confirm(store, client, fresh, identity, located)
  else {
    let outcome: Awaited<ReturnType<Downloader['add']>>
    let blocked: unknown
    try {
      outcome = await client.add({ ...artifact, identity }, `lantern-${jobId}`, async () => {
        try {
          await beforeMutation()
        } catch (error) {
          blocked = error
          throw error
        }
      })
    } catch (error) {
      if (blocked) {
        store.run(
          "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          'Submission stopped before the downloader accepted it. Access, approval or storage changed; review before retrying.',
          jobId,
        )
        throw blocked
      }
      // The adapter refused before sending any add: a definite, non-ambiguous outcome.
      if (error instanceof NotSubmitted) {
        store.run(
          "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          error.message,
          jobId,
        )
        throw error
      }
      // Timeouts and dropped connections leave the outcome unknown; never resubmit blindly.
      outcome = 'uncertain'
    }
    if (typeof outcome === 'object') {
      store.transaction(() => {
        store.run(
          "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          outcome.conflict,
          jobId,
        )
        event(store, titleId, 'failed')
      })
      return dto(store, jobRow(store, profile, jobId))
    }
    if (outcome === 'rejected' || outcome === 'duplicate') {
      // Duplicates (including qBittorrent hybrid alternate IDs) are adopted only after
      // the downloader proves the full hash again.
      const again = await client.locate(identity, { scan: 'always' }).catch(() => undefined)
      if (again?.status === 'verified') {
        confirm(store, client, fresh, identity, again)
        adopted = true
      } else {
        store.run(
          'UPDATE download_jobs SET state=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
          again ? 'failed' : 'unknown',
          again
            ? 'The downloader rejected the torrent.'
            : 'The downloader rejected the torrent and could not be re-checked. Refresh to reconcile; do not submit another copy.',
          jobId,
        )
        if (again) event(store, titleId, 'failed')
        return dto(store, jobRow(store, profile, jobId))
      }
    } else if (outcome === 'uncertain') {
      store.run(
        "UPDATE download_jobs SET state='unknown',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        'Dispatch outcome is unknown. Refresh to reconcile the torrent hash; do not submit another copy.',
        jobId,
      )
      return dto(store, jobRow(store, profile, jobId))
    }
  }
  store.run(
    "UPDATE download_jobs SET state='downloading',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
    adopted
      ? 'Tracking the existing payload without changing its location, tags or seeding rules.'
      : 'Sent to the downloader. Awaiting status.',
    jobId,
  )
  event(store, titleId, 'downloading')
  return dto(store, jobRow(store, profile, jobId))
}
async function reconcile(store: Store, job: Row) {
  const refusal = refusedUpgradeJob(store, job.id)
  if (refusal !== null) {
    // Also repair an earlier build's definitive refusal left in an active state.
    // Unknown submissions and imported media are never reclassified by this path.
    store.run(
      "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND state IN ('downloading','validating','failed')",
      refusal,
      job.id,
    )
    return
  }
  const client = downloader(store)
  // A job is only ever reconciled by the backend and endpoint that tracked it.
  const binding = bindingState(store, job, client)
  if (binding !== 'current') {
    if (binding === 'unconfigured') fail(503, 'Complete the downloader configuration first.')
    const message = bindingMessage(store, job)
    if (job.message !== message)
      store.run(
        'UPDATE download_jobs SET message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
        message,
        job.id,
      )
    return
  }
  const { identity } = loadIdentity(store, job)
  const located = await client.locate(identity, { scan: 'throttled', jobId: job.id })
  checkpoint(store)
  job =
    store.one('SELECT * FROM download_jobs WHERE id=?', job.id) ??
    fail(404, 'Download unavailable.')
  requireSameDownloader(store, client)
  if (located.status === 'conflict') {
    if (job.state === 'imported') {
      store.run(
        'UPDATE download_jobs SET message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
        `${located.reason} Imported files were left unchanged.`,
        job.id,
      )
      return
    }
    store.transaction(() => {
      store.run(
        "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
        `${located.reason} Nothing was imported or resubmitted; review the downloader.`,
        job.id,
      )
      if (job.state !== 'failed') event(store, job.title_id, 'failed')
    })
    return
  }
  if (located.status === 'truncated') {
    store.run(
      'UPDATE download_jobs SET message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      `${TRUNCATED_IDENTITY}. Tracking continues without resubmission; import waits for the full v2 hash.`,
      job.id,
    )
    return
  }
  const torrent = located.status === 'verified' ? located.torrent : undefined
  if (torrent) confirm(store, client, job, identity, located)
  if (!torrent) {
    store.run(
      'UPDATE download_jobs SET message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      job.state === 'unknown' || job.state === 'submitting'
        ? 'The downloader has not confirmed this hash. The dispatch outcome remains unknown.'
        : 'The tracked torrent is absent from the downloader. No replacement was dispatched.',
      job.id,
    )
    return
  }
  const done = torrent.complete
  const failed = torrent.failed
  const state =
    job.state === 'imported' ? 'imported' : failed ? 'failed' : done ? 'validating' : 'downloading'
  const message = failed
    ? 'The downloader reports missing files or an error.'
    : state === 'validating'
      ? 'Download complete. Review file-to-title/episode mapping and audio before import.'
      : state === 'imported'
        ? 'Files imported. Existing downloader seeding rules remain in effect.'
        : `Downloader state: ${torrent.state}.`
  store.transaction(() => {
    store.run(
      'UPDATE download_jobs SET state=?,progress=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      state,
      torrent.progress,
      message,
      job.id,
    )
    if (state !== job.state)
      event(
        store,
        job.title_id,
        state === 'validating' ? 'validating' : state === 'failed' ? 'failed' : 'downloading',
      )
  })
}
export async function refreshDownloads(store: Store, profile: Profile, titleIds: string[]) {
  if (
    store.options.fileRecordOwner === 'lanternd' ||
    (profile.accountId === 'demo-household' && !store.options.allowDemoAcquisition) ||
    acquisitionConfiguration(store).length
  )
    return
  let map = refreshing.get(store)
  if (!map) refreshing.set(store, (map = new Map()))
  const wanted = [...new Set(titleIds)].slice(0, 100)
  if (!wanted.length) return
  if (map.size > 500) for (const [key, value] of map) if (value.until < Date.now()) map.delete(key)
  const jobs = store
    .all(
      `SELECT j.*,t.age_rating FROM download_jobs j JOIN titles t ON t.id=j.title_id WHERE j.title_id IN (${wanted.map(() => '?').join(',')}) AND j.state NOT IN ('imported','failed') ORDER BY j.updated_at LIMIT 10`,
      ...wanted,
    )
    .filter((j) => visible(profile, j))
  await Promise.all(
    jobs.map((job) => {
      const previous = map!.get(job.id)
      if (previous && previous.until > Date.now()) return previous.pending
      const pending = reconcile(store, job).catch(() => {
        store.run(
          'UPDATE download_jobs SET message=? WHERE id=?',
          'Status refresh failed. Last known download state is retained.',
          job.id,
        )
      })
      map!.set(job.id, { until: Date.now() + 10000, pending })
      return pending
    }),
  )
}
export async function refreshJob(store: Store, profile: Profile, jobId: string) {
  requireAcquisitionAdmin(store, profile)
  const job = jobRow(store, profile, jobId)
  await reconcile(store, job)
  return dto(store, jobRow(store, profile, jobId))
}
/** Verified payload of a bound job (also used by reviewed combined-download import). */
export async function payloadFiles(store: Store, job: Row) {
  const client = downloader(store)
  requireBinding(store, job, client)
  const { identity } = loadIdentity(store, job)
  const located = await client.locate(identity, { scan: 'throttled', jobId: job.id })
  checkpoint(store)
  requireSameDownloader(store, client)
  if (located.status === 'conflict') fail(409, located.reason)
  if (located.status === 'truncated')
    fail(409, 'The downloader has not confirmed the full v2 identity of this payload.')
  if (located.status !== 'verified') fail(409, 'The downloader has not confirmed this payload.')
  const torrent = (located as Extract<Located, { status: 'verified' }>).torrent
  const confirmed = confirm(store, client, job, identity, located)
  const placement = upgradeDestination(store, job.id)
  let localRoot = await realpath(store.options.downloadRoot!).catch(() =>
    fail(409, 'The local download root is unavailable.'),
  )
  // A reviewed upgrade is bound to its own server-owned child destination: the
  // downloader must report exactly that location and the local folder must be
  // the very directory created for it, inside the current download root.
  if (placement) {
    const child = await realpath(placement.local_path).catch(() =>
      fail(409, 'The reviewed upgrade destination is unavailable. Nothing was imported.'),
    )
    const info = await stat(child),
      inner = relative(localRoot, child)
    if (
      child !== placement.local_path ||
      !inner ||
      inner.startsWith('..') ||
      isAbsolute(inner) ||
      !info.isDirectory() ||
      String(info.dev) !== placement.device ||
      String(info.ino) !== placement.inode
    )
      fail(409, 'The reviewed upgrade destination changed. Nothing was imported.')
    localRoot = child
  }
  const remoteRoot = (
    placement?.client_path ??
    (store.options.downloadClientPath || store.options.downloadRoot!)
  )
    .replaceAll('\\', '/')
    .replace(/\/$/, '')
  const savePath = torrent.savePath.replaceAll('\\', '/').replace(/\/$/, '')
  if (savePath !== remoteRoot)
    fail(
      409,
      placement
        ? 'The downloader did not keep this upgrade in its reviewed destination, so it cannot be imported or promoted. Its files were not moved.'
        : 'This torrent save path does not match the configured local/download-client mapping. Its files were not moved.',
    )
  const files: DownloaderFile[] = await client.files(torrent)
  checkpoint(store)
  requireSameDownloader(store, client)
  return { torrent, files: files.slice(0, 5000), localRoot, identity: confirmed }
}
export async function downloadDetails(store: Store, profile: Profile, jobId: string) {
  requireAcquisitionAdmin(store, profile)
  const job = jobRow(store, profile, jobId)
  const { files } = await payloadFiles(store, job)
  return {
    ...dto(store, job),
    files: files
      .filter((f) => /\.(?:mkv|mp4|m4v|webm|mov)$/i.test(f.name))
      .map((f) => ({
        index: f.index,
        name: String(f.name).slice(0, 500),
        size: f.size,
        complete: f.complete,
        selected: f.selected,
        ...(store.one('SELECT kind FROM titles WHERE id=?', job.title_id)?.kind === 'series'
          ? (() => {
              const match = matchDownloadedEpisode(
                store,
                job.title_id,
                JSON.parse(job.policy).release ?? {},
                String(f.name),
              )
              return { suggestedEpisodeId: match.episodeId, matchingMessage: match.message }
            })()
          : {}),
        imported: store
          .all(
            'SELECT f.path FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=? AND d.file_index=? AND f.present=1',
            jobId,
            f.index,
          )
          .some((file) => existsSync(file.path)),
      })),
  }
}
/**
 * Extra validation owned by a reviewed upgrade (acquisition-upgrades.ts).
 * `inspect` sees each probed file before it is prepared; `commit` runs inside
 * the import transaction after every file row is written. Either may throw to
 * refuse the whole import with no writes.
 */
export type ImportReview = {
  inspect: (media: Row, file: { index: number; name: string }) => void
  commit: (
    prepared: { fileId: string; episodeId: string | null; height: number; duration: number }[],
  ) => void
}
export async function importDownload(
  store: Store,
  profile: Profile,
  jobId: string,
  mappings: { index: number; episodeId?: string; audioEvidence: string }[],
  checkedProfile?: () => Profile,
  review?: ImportReview,
) {
  const original = { id: profile.id, account: profile.accountId }
  const actor = () => {
    const row =
      store.one(
        `SELECT p.*,a.name account_name,a.age_limit account_age_limit,
       a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id
       WHERE p.id=? AND p.account_id=? AND p.disabled=0 AND a.disabled=0`,
        original.id,
        original.account,
      ) ?? fail(403, 'This action requires the household owner.')
    const current = checkedProfile?.() ?? profileDto(row)
    if (current.id !== original.id || current.accountId !== original.account)
      fail(409, 'The active profile changed.')
    requireAcquisitionAdmin(store, current)
    return current
  }
  profile = actor()
  const job = jobRow(store, profile, jobId),
    title = titleRow(store, profile, job.title_id)
  // An upgrade's payload never becomes an ordinary, unpreferred extra version.
  if (!!upgradeDestination(store, jobId) !== !!review)
    fail(409, review ? 'This download is not a reviewed upgrade.' : UPGRADE_JOB_IMPORT)
  const policy = acquisitionPolicy(store, title)
  if (JSON.parse(job.policy).signature !== policy.signature)
    fail(
      409,
      'The acquisition policy changed. Review this download against the new policy before importing.',
    )
  await reconcile(store, job)
  if (jobRow(store, profile, jobId).state !== 'validating')
    fail(409, 'The downloader must report completion before file import.')
  const { torrent, files, localRoot, identity } = await payloadFiles(store, job),
    prepared: Row[] = []
  if (!torrent.complete || torrent.failed)
    fail(409, 'The downloader no longer reports verified completion. Refresh before importing.')
  if (!mappings.length || new Set(mappings.map((m) => m.index)).size !== mappings.length)
    fail(400, 'Choose distinct downloaded files to import.')
  const owners: MediaClaim[] = []
  try {
    for (const mapping of mappings) {
      const file =
        files.find((f) => f.index === mapping.index) ??
        fail(409, 'This file is not in the selected payload.')
      if (
        !file ||
        !file.complete ||
        typeof file.name !== 'string' ||
        !Number.isSafeInteger(file.index)
      )
        fail(409, 'This file is not completely downloaded.')
      if (
        title.kind === 'series' &&
        (!mapping.episodeId ||
          !store.one(
            'SELECT id FROM episodes WHERE id=? AND title_id=?',
            mapping.episodeId,
            title.id,
          ))
      )
        fail(
          400,
          'Map every series file to its exact native episode. Scene numbers are not inferred.',
        )
      if (title.kind === 'series') {
        const scope: number[] | null = JSON.parse(job.scope)
        const ep = store.one('SELECT season FROM episodes WHERE id=?', mapping.episodeId!)
        if (scope && !scope.includes(ep!.season))
          fail(400, 'This episode is outside the selected native season scope.')
      }
      if (title.kind === 'movie' && mapping.episodeId)
        fail(400, 'A movie file cannot be mapped to an episode.')
      const relName = file.name.replaceAll('\\', '/')
      if (
        relName.split('/').some((p: string) => p === '..') ||
        isAbsolute(relName) ||
        relName.includes('\0')
      )
        fail(409, 'The downloader supplied a path outside the library mapping.')
      const path = await realpath(resolve(localRoot, relName)).catch(() =>
        fail(409, 'The downloaded file is not readable on this server.'),
      )
      const rel = relative(localRoot, path)
      if (
        !rel ||
        rel === '..' ||
        rel.startsWith('../') ||
        isAbsolute(rel) ||
        !(await stat(path)).isFile()
      )
        fail(409, 'The downloaded file is outside the configured root.')
      const suffix = extname(path).toLowerCase(),
        mimes: Record<string, string> = {
          '.mp4': 'video/mp4',
          '.m4v': 'video/mp4',
          '.mkv': 'video/x-matroska',
          '.webm': 'video/webm',
          '.mov': 'video/quicktime',
        }
      if (!mimes[suffix]) fail(400, 'Choose a supported video file.')
      assertUnclaimed(store, path, COMBINED_IMPORT, 409)
      assertNotPartsMember(store, path, PARTS_IMPORT_REFUSAL, 409)
      const observedIdentity = catalogueIdentity(path)
      const prior = store.one('SELECT * FROM files WHERE path=?', path)
      const fileId = prior?.id || `download-${digest(path).slice(0, 24)}`
      const owner = acquireMediaClaim(store, 'import', [
        {
          kind: 'file',
          id: fileId,
          ...(prior?.library_id ? { libraryId: prior.library_id } : {}),
          device: observedIdentity.device,
          inode: observedIdentity.inode,
        },
      ])
      owners.push(owner)
      // Claim acquisition can wait for another writer. Authority and source facts
      // must be fresh before the first read as well as inside the final commit.
      profile = actor()
      titleRow(store, profile, title.id)
      requireBinding(store, jobRow(store, profile, jobId))
      for (const held of owners) held.check()
      if (JSON.stringify(catalogueIdentity(path)) !== JSON.stringify(observedIdentity))
        fail(409, 'The downloaded file changed during inspection. Review the files again.')
      const media = await inspectImportedMedia(store, path, owner),
        streams: Array<Row> = Array.isArray(media.streams) ? media.streams : []
      review?.inspect(media, { index: file.index, name: file.name })
      const video =
        streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic) ??
        fail(409, 'A valid video stream is required.')
      const duration = Number(media.format?.duration) || Number(video?.duration)
      if (!video || !(duration > 0)) fail(409, 'A valid video stream and duration are required.')
      if (!(Number(video.width) > 0) || !(Number(video.height) > 0))
        fail(409, 'Valid video dimensions are required.')
      const nominalHeight = resolutionHeight(Number(video.width), Number(video.height))
      const advertised = /\b(2160|1080|720|576|480)[pi]\b/i.exec(job.release_title)
      if (advertised && nominalHeight < Number(advertised[1]))
        fail(
          409,
          'The actual video resolution is below the selected release label. Review the payload before import.',
        )
      if (
        nominalHeight < policy.minHeight ||
        (policy.maxHeight != null && nominalHeight > policy.maxHeight)
      )
        fail(409, 'The file does not meet the current resolution policy.')
      const audio = streams.filter((s) => s.codec_type === 'audio'),
        tags = audio.map((s) => String(s.tags?.language || '').toLowerCase())
      if (!audio.length) fail(409, 'No audio stream was found in this file.')
      const proven =
        policy.audio === 'pt-PT'
          ? tags.some((t) => t === 'pt-pt' || t === 'pt_pt')
          : audioLanguageMatches(tags, policy.originalLanguage)
      if (!proven && mapping.audioEvidence.trim().length < 8)
        fail(
          409,
          policy.audio === 'pt-PT'
            ? 'Verify the Portugal Portuguese audio variant and record evidence; generic por/pt tags are not variant proof.'
            : 'Verify the required original audio and record evidence for untagged or ambiguous tracks.',
        )
      if (policy.audio === 'blocked') fail(409, 'The acquisition policy is not classified.')
      if (
        prior &&
        (prior.title_id !== title.id || prior.episode_id !== (mapping.episodeId || null))
      )
        fail(
          409,
          'This physical path is already mapped to a different title/episode. Resolve the mapping explicitly.',
        )
      prepared.push({
        index: mapping.index,
        fileId,
        episodeId: mapping.episodeId || null,
        path,
        observedIdentity,
        mime: mimes[suffix],
        duration,
        height: nominalHeight,
        evidence: proven
          ? `Explicit audio stream language: ${tags.join(', ')}.`
          : mapping.audioEvidence.trim(),
        numbering:
          title.kind === 'series'
            ? matchDownloadedEpisode(
                store,
                title.id,
                JSON.parse(job.policy).release ?? {},
                file.name,
              )
            : null,
      })
    }
    if (acquisitionPolicy(store, titleRow(store, profile, title.id)).signature !== policy.signature)
      fail(409, 'The policy changed during inspection. Review the files again.')
    checkpoint(store)
    // Downloader and media awaits are over: recheck authority and binding before writing.
    profile = actor()
    titleRow(store, profile, title.id)
    requireBinding(store, jobRow(store, profile, jobId))
    // A reviewed upgrade has its own authority, rechecked by its commit hook.
    if (isBackgroundExecution() && title.kind === 'series' && !review) {
      const current = approvedScope(store, title.id)
      if (
        !current.approved ||
        prepared.some(
          (f) =>
            current.seasons != null &&
            !current.seasons.includes(
              store.one('SELECT season FROM episodes WHERE id=?', f.episodeId)!.season,
            ),
        )
      )
        fail(409, 'The approved season scope changed during validation.')
    }
    store.transaction(() => {
      profile = actor()
      titleRow(store, profile, title.id)
      requireBinding(store, jobRow(store, profile, jobId))
      for (const owner of owners) owner.check()
      if (
        acquisitionPolicy(store, titleRow(store, profile, title.id)).signature !== policy.signature
      )
        fail(409, 'The policy changed during inspection. Review the files again.')
      for (const file of prepared) {
        // A combined source registered (or linked) during inspection is never
        // imported as an ordinary file and keeps its own provenance.
        assertUnclaimed(store, file.path, COMBINED_IMPORT, 409)
        assertNotPartsMember(store, file.path, PARTS_IMPORT_REFUSAL, 409)
        if (JSON.stringify(catalogueIdentity(file.path)) !== JSON.stringify(file.observedIdentity))
          fail(409, 'The downloaded file changed during inspection. Review the files again.')
        // A reviewed file-binding correction (file-bindings.ts) during inspection
        // must not be undone or silently recorded as this job's import.
        const now = store.one('SELECT id,title_id,episode_id FROM files WHERE path=?', file.path)
        if (
          now &&
          (now.id !== file.fileId ||
            now.title_id !== title.id ||
            (now.episode_id ?? null) !== file.episodeId)
        )
          fail(
            409,
            'This physical path is already mapped to a different title/episode. Resolve the mapping explicitly.',
          )
        store.run(
          `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,source) VALUES (?,?,?,?,?,?,?,'download') ON CONFLICT(id) DO UPDATE SET present=1,duration=excluded.duration,resolution=excluded.resolution`,
          file.fileId,
          title.id,
          file.episodeId,
          file.path,
          file.mime,
          file.duration,
          `${file.height}p`,
        )
        recordCatalogueIdentity(store, file.fileId, file.observedIdentity)
        store.run(
          'INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)',
          id(),
          jobId,
          profile.id,
          'file-import',
          JSON.stringify({
            index: file.index,
            fileId: file.fileId,
            episodeId: file.episodeId,
            audioEvidence: file.evidence,
            quality: file.height,
            policy: policy.signature,
            numbering: file.numbering,
            torrent: { v1: identity.v1, v2: identity.v2 },
          }),
        )
        if (file.episodeId) {
          const numbering = file.numbering,
            raw = sourceNumbers(String(files.find((f) => f.index === file.index)?.name || '')),
            matches = numbering?.episodeId === file.episodeId
          const recorded = store.run(
            'INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin,actor_id) VALUES (?,?,?,?,?,?,?,?,?)',
            file.fileId,
            matches ? (numbering.sourceId ?? null) : null,
            matches ? (numbering.sourceRevision ?? null) : null,
            matches ? numbering.sourceSeason : raw.kind === 'episode' ? raw.season : null,
            matches ? numbering.sourceEpisode : raw.kind === 'episode' ? raw.number : null,
            file.episodeId,
            matches
              ? numbering.message
              : 'Explicit per-file native episode selection; no reusable source rule was inferred.',
            'download',
            profile.id,
          )
          // A reviewed absolute/date alias keeps its exact coordinate beside that row.
          if (matches && numbering.sourceCoordinate && Number(recorded.changes) === 1)
            recordFileCoordinate(store, {
              fileId: file.fileId,
              sourceId: numbering.sourceId ?? null,
              revision: numbering.sourceRevision ?? null,
              coordinate: numbering.sourceCoordinate,
              episodeId: file.episodeId,
              origin: 'download',
            })
        }
        store.run(
          'INSERT INTO download_files (job_id,file_index,file_id,evidence,verified_by) VALUES (?,?,?,?,?) ON CONFLICT(job_id,file_index) DO UPDATE SET evidence=excluded.evidence,verified_by=excluded.verified_by',
          jobId,
          file.index,
          file.fileId,
          file.evidence,
          profile.id,
        )
      }
      review?.commit(
        prepared.map((f) => ({
          fileId: f.fileId,
          episodeId: f.episodeId,
          height: f.height,
          duration: f.duration,
        })),
      )
      const videos = files.filter((f) => /\.(mkv|mp4|m4v|webm|mov)$/i.test(f.name) && f.selected)
      const allImported =
        videos.length > 0 &&
        videos.every((f) =>
          store.one(
            'SELECT file_id FROM download_files WHERE job_id=? AND file_index=?',
            jobId,
            f.index,
          ),
        )
      store.run(
        'UPDATE download_jobs SET state=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
        allImported ? 'imported' : 'validating',
        allImported
          ? 'Media files imported. Subtitle verification remains pending; no audio tracks or seeding settings were changed.'
          : 'Some files are imported. Review the remaining media files.',
        jobId,
      )
    })
    return dto(store, jobRow(store, profile, jobId))
  } finally {
    // inspectImportedMedia settles only after process and inherited output close.
    for (const owner of owners) owner.release()
  }
}

export async function reviewDownloadPolicy(
  store: Store,
  profile: Profile,
  jobId: string,
  evidence: string,
) {
  requireAcquisitionAdmin(store, profile)
  const job = jobRow(store, profile, jobId),
    old = JSON.parse(job.policy),
    title = acquisitionTitle(store, profile, job.title_id)
  if (job.state === 'imported')
    fail(409, 'Imported files need a separate quality review; their history is retained.')
  if (!old.release) fail(409, 'Search this release again to establish its policy evidence.')
  const policy = acquisitionPolicy(store, title),
    indexers = await prowlarr(store, 'api/v1/indexer')
  const assessed = assessRelease(
    title,
    policy,
    old.release,
    Array.isArray(indexers) ? indexers.find((i) => i.id === job.indexer_id) : undefined,
    store.options.ptPtIndexerId,
  )
  if (assessed.rejected.length) fail(409, assessed.rejected.join(' '))
  if (evidence.trim().length < 5)
    fail(400, 'Record the evidence used to review this release under the current policy.')
  if (
    acquisitionPolicy(store, titleRow(store, profile, job.title_id)).signature !== policy.signature
  )
    fail(409, 'The policy changed during review. Review again.')
  store.transaction(() => {
    store.run(
      'INSERT INTO acquisition_audit (id,job_id,actor_id,action,details) VALUES (?,?,?,?,?)',
      id(),
      jobId,
      profile.id,
      'policy-review',
      JSON.stringify({
        previous: old.signature,
        current: policy.signature,
        evidence: evidence.trim(),
      }),
    )
    store.run(
      'UPDATE download_jobs SET policy=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      JSON.stringify({
        ...policy,
        release: old.release,
        ...(title.kind === 'series'
          ? {
              series: seriesReleaseMatch(
                store,
                title.id,
                old.release,
                approvedScope(store, title.id).seasons,
              ),
            }
          : {}),
        note: [policy.note, evidence.trim()].filter(Boolean).join('\n'),
      }),
      jobId,
    )
  })
  return dto(store, jobRow(store, profile, jobId))
}
