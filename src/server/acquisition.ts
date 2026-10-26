import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { resolve, relative, isAbsolute, extname } from 'node:path'
import { spawn } from 'node:child_process'
import type { AcquisitionContext, DownloadJob, Profile, ReleaseCandidate } from '../lib/types.ts'
import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { titleDto, titleRow, requireManager, visible } from './domain.ts'
import { acquisitionPolicy, assessRelease, audioLanguageMatches } from './acquisition-policy.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { resolutionHeight } from './media-quality.ts'
import { prowlarr, qbJson, downloadArtifact, addTorrent } from './acquisition-connectors.ts'
import { checkpoint, executionSignal, linkDownload, isBackgroundExecution } from './execution.ts'
import { LOCAL_MEDIA_FORMATS } from './media-paths.ts'
import {
  seriesReleaseMatch,
  matchDownloadedEpisode,
  sourceNumbers,
  SERIES_WARNING,
} from './series-matching.ts'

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
  const interests = store.all(
    `SELECT d.seasons FROM interests i JOIN profiles p ON p.id=i.profile_id JOIN accounts a ON a.id=p.account_id JOIN titles t ON t.id=i.title_id
     LEFT JOIN request_decisions d ON d.interest_id=i.id WHERE i.title_id=? AND i.withdrawn=0 AND COALESCE(d.state,'approved')='approved'
     AND (p.account_id<>'demo-household' OR ?=1) AND p.disabled=0 AND a.disabled=0 AND p.can_request=1 AND a.can_request=1
     AND (p.age_limit IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=p.age_limit))
     AND (a.age_limit IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=a.age_limit))`,
    titleId,
    store.options.allowDemoAcquisition ? 1 : 0,
  )
  return {
    approved: interests.length > 0,
    seasons: interests.some((i) => !i.seasons || i.seasons === 'null')
      ? null
      : [...new Set<number>(interests.flatMap((i) => JSON.parse(i.seasons)))].sort((a, b) => a - b),
  }
}
function dto(store: Store, row: Row): DownloadJob {
  return {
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
): AcquisitionContext {
  requireManager(store, profile, true)
  if (store.options.prowlarrUrl || store.options.qbittorrentUrl)
    requireAcquisitionAdmin(store, profile)
  const title = acquisitionTitle(store, profile, titleId),
    scope = approvedScope(store, titleId),
    missing = acquisitionConfiguration(store)
  return {
    configured: !missing.length,
    missing,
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
  if (acquisitionConfiguration(store).length)
    fail(503, 'Complete the acquisition connector configuration before dispatch.')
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
  const root = await realpath(store.options.downloadRoot!).catch(() =>
    fail(409, 'The local download root is unavailable. Restore its mapping before dispatch.'),
  )
  if (!(await stat(root)).isDirectory()) fail(409, 'The download root must be a directory.')
  const artifact = await downloadArtifact(store, selected.release)
  checkpoint(store)
  // Recheck policy and approval after network I/O, before any client mutation.
  if (
    acquisitionPolicy(store, titleRow(store, profile, titleId)).signature !== policy.signature ||
    !approvedScope(store, titleId).approved
  )
    fail(409, 'The request or policy changed. Review it before dispatch.')
  const prior = store.one(
    'SELECT * FROM download_jobs WHERE title_id=? AND info_hash=?',
    titleId,
    artifact.hash,
  )
  const missingPayload = (job: Row) =>
    job.state === 'imported' &&
    store
      .all(
        'SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?',
        job.id,
      )
      .some((f) => !f.present || !existsSync(f.path))
  if (prior && prior.state !== 'failed' && !missingPayload(prior)) return dto(store, prior)
  const current = await qbJson(
    store,
    `torrents/info?${new URLSearchParams({ hashes: artifact.hash })}`,
  )
  // Another request may have won while the client was queried.
  const concurrent = store.one(
    'SELECT * FROM download_jobs WHERE title_id=? AND info_hash=?',
    titleId,
    artifact.hash,
  )
  if (concurrent && concurrent.state !== 'failed' && !missingPayload(concurrent))
    return dto(store, concurrent)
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
  const jobId = prior?.id || id()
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
  store.transaction(() => {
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
    if (prior && missingPayload(prior))
      store.run(
        'UPDATE files SET present=0 WHERE id IN (SELECT file_id FROM download_files WHERE job_id=?)',
        prior.id,
      )
    store.run(
      `INSERT INTO download_jobs (id,title_id,info_hash,release_title,indexer_id,indexer_name,policy,scope,state,selected_by) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(title_id,info_hash) DO UPDATE SET policy=excluded.policy,scope=excluded.scope,state='submitting',message='',progress=0,selected_by=excluded.selected_by,updated_at=CURRENT_TIMESTAMP`,
      jobId,
      titleId,
      artifact.hash,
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
      JSON.stringify({ policy: snapshot, scope: seasons, infoHash: artifact.hash }),
    )
    linkDownload(jobId)
    event(store, titleId, 'searching')
  })
  if (!current.some((t) => String(t.hash).toLowerCase() === artifact.hash)) {
    try {
      const accepted = await addTorrent(store, artifact, `lantern-${jobId}`)
      if (!accepted) {
        store.run(
          "UPDATE download_jobs SET state='failed',message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?",
          'The downloader rejected the torrent.',
          jobId,
        )
        event(store, titleId, 'failed')
        return dto(store, jobRow(store, profile, jobId))
      }
    } catch {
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
    current.length
      ? 'Tracking the existing payload without changing its location, tags or seeding rules.'
      : 'Sent to the downloader. Awaiting status.',
    jobId,
  )
  event(store, titleId, 'downloading')
  return dto(store, jobRow(store, profile, jobId))
}
async function reconcile(store: Store, job: Row) {
  const torrents = await qbJson(
    store,
    `torrents/info?${new URLSearchParams({ hashes: job.info_hash })}`,
  )
  const torrent = torrents.find((t) => String(t.hash).toLowerCase() === job.info_hash)
  checkpoint(store)
  job =
    store.one('SELECT * FROM download_jobs WHERE id=?', job.id) ??
    fail(404, 'Download unavailable.')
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
  const done =
    Number(torrent.progress) >= 1 &&
    Number(torrent.amount_left) === 0 &&
    /^(?:uploading|stalledUP|queuedUP|stoppedUP|pausedUP|forcedUP)$/.test(torrent.state)
  const failed = ['error', 'missingFiles'].includes(torrent.state)
  const state =
    job.state === 'imported' ? 'imported' : failed ? 'failed' : done ? 'validating' : 'downloading'
  const message = failed
    ? 'The downloader reports missing files or an error.'
    : state === 'validating'
      ? 'Download complete. Review file-to-title/episode mapping and audio before import.'
      : state === 'imported'
        ? 'Files imported. Existing downloader seeding rules remain in effect.'
        : `Downloader state: ${String(torrent.state)
            .replace(/[^a-zA-Z0-9]/g, '')
            .slice(0, 40)}.`
  store.transaction(() => {
    store.run(
      'UPDATE download_jobs SET state=?,progress=?,message=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
      state,
      Math.max(0, Math.min(1, Number(torrent.progress) || 0)),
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
async function payloadFiles(store: Store, job: Row) {
  const torrents = await qbJson(
    store,
    `torrents/info?${new URLSearchParams({ hashes: job.info_hash })}`,
  )
  const torrent =
    torrents.find((t) => String(t.hash).toLowerCase() === job.info_hash) ??
    fail(409, 'The downloader has not confirmed this payload.')
  const localRoot = await realpath(store.options.downloadRoot!).catch(() =>
    fail(409, 'The local download root is unavailable.'),
  )
  const remoteRoot = (store.options.downloadClientPath || store.options.downloadRoot!)
    .replaceAll('\\', '/')
    .replace(/\/$/, '')
  const savePath = String(torrent.save_path || '')
    .replaceAll('\\', '/')
    .replace(/\/$/, '')
  if (savePath !== remoteRoot)
    fail(
      409,
      'This torrent save path does not match the configured local/download-client mapping. Its files were not moved.',
    )
  const files = await qbJson(
    store,
    `torrents/files?${new URLSearchParams({ hash: job.info_hash })}`,
  )
  return { torrent, files: files.slice(0, 5000), localRoot }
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
        size: Number(f.size) || 0,
        complete: Number(f.progress) >= 1,
        selected: Number(f.priority) > 0,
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
async function inspect(store: Store, path: string): Promise<Row> {
  checkpoint(store)
  const signal = executionSignal(store, 15000)
  return new Promise((resolveResult, reject) => {
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        LOCAL_MEDIA_FORMATS,
        '-show_streams',
        '-show_format',
        '-of',
        'json',
        path,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let output = '',
      finished = false
    const finish = (error?: Error) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else {
        try {
          resolveResult(JSON.parse(output))
        } catch {
          reject(new HttpError(409, 'The media file could not be inspected.'))
        }
      }
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(new HttpError(409, 'Media inspection timed out.'))
    }, 15000)
    const abort = () => {
      child.kill('SIGKILL')
      finish(new HttpError(499, 'Media inspection was cancelled.'))
    }
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    child.stdout.on('data', (chunk) => {
      output += chunk.toString()
      if (output.length > 1000000) {
        child.kill('SIGKILL')
        finish(new HttpError(409, 'Media inspection exceeded its response limit.'))
      }
    })
    child.on('error', () => finish(new HttpError(503, 'FFprobe is required for media import.')))
    child.on('close', (code) =>
      finish(code ? new HttpError(409, 'FFprobe could not validate this media file.') : undefined),
    )
  })
}
export async function importDownload(
  store: Store,
  profile: Profile,
  jobId: string,
  mappings: { index: number; episodeId?: string; audioEvidence: string }[],
) {
  requireAcquisitionAdmin(store, profile)
  const job = jobRow(store, profile, jobId),
    title = titleRow(store, profile, job.title_id)
  const policy = acquisitionPolicy(store, title)
  if (JSON.parse(job.policy).signature !== policy.signature)
    fail(
      409,
      'The acquisition policy changed. Review this download against the new policy before importing.',
    )
  await reconcile(store, job)
  if (jobRow(store, profile, jobId).state !== 'validating')
    fail(409, 'The downloader must report completion before file import.')
  const { files, localRoot } = await payloadFiles(store, job),
    prepared: Row[] = []
  if (!mappings.length || new Set(mappings.map((m) => m.index)).size !== mappings.length)
    fail(400, 'Choose distinct downloaded files to import.')
  for (const mapping of mappings) {
    const file =
      files.find((f) => f.index === mapping.index) ??
      fail(409, 'This file is not in the selected payload.')
    if (
      !file ||
      Number(file.progress) < 1 ||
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
    const media = await inspect(store, path),
      streams: Array<Row> = Array.isArray(media.streams) ? media.streams : []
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
    const prior = store.one('SELECT * FROM files WHERE path=?', path)
    if (prior && (prior.title_id !== title.id || prior.episode_id !== (mapping.episodeId || null)))
      fail(
        409,
        'This physical path is already mapped to a different title/episode. Resolve the mapping explicitly.',
      )
    prepared.push({
      index: mapping.index,
      fileId: prior?.id || `download-${digest(path).slice(0, 24)}`,
      episodeId: mapping.episodeId || null,
      path,
      mime: mimes[suffix],
      duration,
      height: nominalHeight,
      evidence: proven
        ? `Explicit audio stream language: ${tags.join(', ')}.`
        : mapping.audioEvidence.trim(),
      numbering:
        title.kind === 'series'
          ? matchDownloadedEpisode(store, title.id, JSON.parse(job.policy).release ?? {}, file.name)
          : null,
    })
  }
  if (acquisitionPolicy(store, titleRow(store, profile, title.id)).signature !== policy.signature)
    fail(409, 'The policy changed during inspection. Review the files again.')
  checkpoint(store)
  if (isBackgroundExecution() && title.kind === 'series') {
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
    for (const file of prepared) {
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
        }),
      )
      if (file.episodeId) {
        const numbering = file.numbering,
          raw = sourceNumbers(String(files.find((f) => f.index === file.index)?.name || '')),
          matches = numbering?.episodeId === file.episodeId
        store.run(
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
    const videos = files.filter(
      (f) => /\.(mkv|mp4|m4v|webm|mov)$/i.test(f.name) && Number(f.priority) > 0,
    )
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
