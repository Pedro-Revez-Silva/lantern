import { isPlayable } from '../lib/combined-episodes.ts'
import type { Profile, ReleaseCandidate } from '../lib/types.ts'
import { Store, type Row } from './store.ts'
import { titleDto, titleRow, scopeAvailability } from './domain.ts'
import { acquisitionPolicy } from './acquisition-policy.ts'
import {
  acquisitionConfiguration,
  approvedScope,
  searchReleases,
  dispatchRelease,
  refreshJob,
  downloadDetails,
  importDownload,
  retainReleaseCandidate,
  TRUNCATED_IDENTITY,
} from './acquisition.ts'
import { checkpoint, linkDownload } from './execution.ts'
import { sourceQueries, seriesReleaseMatch } from './series-matching.ts'
import { loadSeason } from './metadata.ts'
import { attachedSeries } from './metadata-attachment.ts'
import { readableMedia } from './media-paths.ts'
import { upgradeDestination } from './acquisition-upgrade-defaults.ts'
import { arrRouteFor } from './arr-fence.ts'
import { arrAcquisition } from './arr-submissions.ts'

export type JobOutcome = {
  state: 'waiting' | 'review' | 'completed' | 'cancelled'
  message: string
  delay?: number
}
export async function automaticAcquisition(
  store: Store,
  actor: Profile,
  titleId: string,
  data: Row,
): Promise<JobOutcome> {
  checkpoint(store)
  const scope = approvedScope(store, titleId)
  if (!scope.approved)
    return {
      state: 'cancelled',
      message: 'No active approved interest remains. Existing downloads were left intact.',
    }
  const row = titleRow(store, actor, titleId)
  let title = titleDto(store, actor, row)
  // A reviewed attachment never loads provider seasons: native episodes are the scope.
  if (
    title.kind === 'series' &&
    store.options.metadataToken &&
    title.metadata &&
    !attachedSeries(store, titleId)
  ) {
    const unloaded = title.seasons.filter(
      (s) =>
        (scope.seasons == null || scope.seasons.includes(s.number)) &&
        title.episodes.filter((e) => e.season === s.number).length < s.episodeCount,
    )
    for (const season of unloaded.slice(0, 2)) {
      await loadSeason(store, actor, titleId, season.number)
      checkpoint(store)
    }
    title = titleDto(store, actor, titleRow(store, actor, titleId))
    if (unloaded.length > 2)
      return {
        state: 'waiting',
        message: 'Loading native episode metadata for the approved season scope.',
        delay: 15000,
      }
  }
  if (arrRouteFor(store, titleId)) return arrAcquisition(store, actor, titleId)
  if (
    scopeAvailability(title.kind, title.episodes, title.available, scope.seasons, title.seasons) ===
    'ready'
  )
    return {
      state: 'completed',
      message: 'The approved scope is available. Subtitle verification remains separate.',
    }
  const missing = acquisitionConfiguration(store)
  if (missing.length)
    return { state: 'review', message: `Acquisition configuration needs: ${missing.join(', ')}.` }
  // Reviewed upgrade downloads are owned by their upgrade policy, never by
  // ordinary request automation (acquisition-upgrades.ts).
  const ordinaryJob = () =>
    store
      .all(
        "SELECT * FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported') ORDER BY created_at,rowid LIMIT 20",
        titleId,
      )
      .find((j) => !upgradeDestination(store, j.id))
  let existing =
    (data.downloadId &&
      ((job) => (job && !upgradeDestination(store, job.id) ? job : undefined))(
        store.one(
          'SELECT * FROM download_jobs WHERE id=? AND title_id=?',
          data.downloadId,
          titleId,
        ),
      )) ||
    ordinaryJob()
  if (existing?.state === 'imported') {
    const mapped = store.all(
      'SELECT f.path,f.present FROM download_files d JOIN files f ON f.id=d.file_id WHERE d.job_id=?',
      existing.id,
    )
    if (!mapped.length || mapped.some((f) => !f.present || !readableMedia(store, f.path)))
      return {
        state: 'review',
        message:
          'A previously imported payload is missing. Restore or review it before replacement.',
      }
    delete data.downloadId
    existing = ordinaryJob()
  }
  if (existing) {
    linkDownload(existing.id)
    const job = await refreshJob(store, actor, existing.id)
    checkpoint(store)
    // Never reconcile, import or resubmit a payload tracked by another downloader.
    if (job.downloader && job.downloader.binding !== 'current')
      return { state: 'review', message: job.message }
    if (job.state === 'failed')
      return {
        state: 'review',
        message: 'The tracked payload failed. Review the downloader before retrying.',
      }
    // Only a full v1/v2 hash proves identity; a 40-character match needs a person.
    if (job.state === 'unknown' && job.message.startsWith(TRUNCATED_IDENTITY))
      return {
        state: 'review',
        message:
          'The downloader reports only a truncated identifier for this payload. Confirm its full BitTorrent v2 hash before import; nothing was resubmitted.',
      }
    if (job.state === 'unknown' || job.state === 'submitting')
      return {
        state: 'waiting',
        message:
          'Reconciling an uncertain dispatch by torrent hash; no duplicate will be submitted.',
        delay: 60000,
      }
    if (job.state === 'imported')
      return {
        state: 'review',
        message:
          'An imported payload is missing or the requested scope is incomplete. Review its files before replacement.',
      }
    if (job.state !== 'validating')
      return {
        state: 'waiting',
        message: 'Tracking the downloader. Existing seeding rules remain unchanged.',
        delay: 15000,
      }
    const details = await downloadDetails(store, actor, job.id),
      files = details.files.filter((f) => f.complete && f.selected)
    checkpoint(store)
    if (title.kind === 'series') {
      const raw = store.one('SELECT policy FROM download_jobs WHERE id=?', job.id)!,
        release = JSON.parse(raw.policy).release ?? {},
        matched = seriesReleaseMatch(store, titleId, release, scope.seasons)
      if (!matched.automatic) return { state: 'review', message: matched.message }
      if (
        !files.length ||
        files.some(
          (f) => !f.suggestedEpisodeId || !matched.episodeIds.includes(f.suggestedEpisodeId),
        )
      )
        return {
          state: 'review',
          message:
            'Some downloaded video files are unmapped, combined or outside the reviewed release scope.',
        }
      if (new Set(files.map((f) => f.suggestedEpisodeId)).size !== files.length)
        return {
          state: 'review',
          message:
            'Multiple downloaded files map to the same episode. Choose the intended edition before import.',
        }
      const pending = files.filter((f) => !f.imported)
      if (!pending.length)
        return {
          state: 'review',
          message: 'The remaining selected payload files need review before completion.',
        }
      const imported = await importDownload(
        store,
        actor,
        job.id,
        pending
          .slice(0, 100)
          .map((f) => ({ index: f.index, episodeId: f.suggestedEpisodeId!, audioEvidence: '' })),
      )
      return {
        state: 'waiting',
        message:
          imported.state === 'imported'
            ? 'Reviewed episode files imported. Checking the remaining approved scope.'
            : 'Episode batch imported. Remaining files will be validated next.',
        delay: 1000,
      }
    }
    if (files.length !== 1)
      return {
        state: 'review',
        message: 'Choose the main film or edition from the downloaded files before import.',
      }
    await importDownload(store, actor, job.id, [{ index: files[0].index, audioEvidence: '' }])
    return {
      state: 'completed',
      message: 'Media validated and imported. Subtitle verification remains pending.',
    }
  }
  const policy = acquisitionPolicy(store, row)
  if (policy.audio === 'blocked') return { state: 'review', message: policy.reasons.join(' ') }
  const missingEpisodes = title.episodes.filter(
    (e) => !isPlayable(e) && (scope.seasons == null || scope.seasons.includes(e.season)),
  )
  const queries =
    title.kind === 'series'
      ? sourceQueries(
          store,
          { ...row, original_name: title.metadata?.originalName },
          missingEpisodes,
        )
      : [{ query: undefined, indexerId: undefined }]
  if (!queries.length)
    return {
      state: 'review',
      message:
        'Review source numbering, native episode metadata and season scope before automatic series acquisition.',
    }
  const results = []
  let best: ReleaseCandidate | undefined
  const compare = (a: ReleaseCandidate, b: ReleaseCandidate) =>
    (b.height ?? 0) - (a.height ?? 0) ||
    (b.series?.episodeIds.length ?? 0) - (a.series?.episodeIds.length ?? 0) ||
    (b.seeders ?? 0) - (a.seeders ?? 0)
  const eligibleCandidate = (r: ReleaseCandidate) =>
    !r.rejected.length &&
    !r.warnings.length &&
    (r.seeders ?? 0) > 0 &&
    r.height != null &&
    (title.kind !== 'series' ||
      (r.series?.automatic &&
        r.series.episodeIds.some((id) => missingEpisodes.some((e) => e.id === id))))
  for (const query of queries) {
    const response = await searchReleases(store, actor, titleId, query.query, query.indexerId)
    results.push(...response.results)
    for (const candidate of response.results.filter(eligibleCandidate))
      if (!best || compare(candidate, best) < 0) best = candidate
    if (best) retainReleaseCandidate(store, best.id)
    checkpoint(store)
  }
  checkpoint(store)
  const eligible = best ? [best] : []
  if (!eligible.length) {
    const review = results.some((r) => !r.rejected.length && r.warnings.length)
    return {
      state: review ? 'review' : 'waiting',
      message: review
        ? 'Release language or season scope needs recorded review before dispatch.'
        : 'No seeded release currently satisfies identity, source, audio and quality policy.',
    }
  }
  // searchReleases ranks eligible quality first, then seed availability. No extra
  // audio, tracker or resolution thresholds are invented by the scheduler.
  const job = await dispatchRelease(
    store,
    actor,
    titleId,
    eligible[0].id,
    '',
    eligible[0].series?.nativeSeasons ?? scope.seasons,
  )
  linkDownload(job.id)
  return {
    state: job.state === 'failed' ? 'review' : 'waiting',
    message: job.message,
    delay: 15000,
  }
}
