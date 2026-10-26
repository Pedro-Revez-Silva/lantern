import type { Profile } from '../lib/types.ts'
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
} from './acquisition.ts'
import { checkpoint, linkDownload } from './execution.ts'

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
  const row = titleRow(store, actor, titleId),
    title = titleDto(store, actor, row)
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
  const existing =
    (data.downloadId &&
      store.one(
        'SELECT * FROM download_jobs WHERE id=? AND title_id=?',
        data.downloadId,
        titleId,
      )) ||
    store.one(
      "SELECT * FROM download_jobs WHERE title_id=? AND state NOT IN ('failed','imported') ORDER BY created_at,rowid LIMIT 1",
      titleId,
    )
  if (existing) {
    linkDownload(existing.id)
    const job = await refreshJob(store, actor, existing.id)
    checkpoint(store)
    if (job.state === 'failed')
      return {
        state: 'review',
        message: 'The tracked payload failed. Review the downloader before retrying.',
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
    if (title.kind === 'series')
      return {
        state: 'review',
        message:
          'Download complete. Confirm native episode mappings, including scene/broadcast aliases, before import.',
      }
    const details = await downloadDetails(store, actor, job.id),
      files = details.files.filter((f) => f.complete)
    checkpoint(store)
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
  const search = await searchReleases(store, actor, titleId)
  checkpoint(store)
  const eligible = search.results.filter(
    (r) => !r.rejected.length && !r.warnings.length && (r.seeders ?? 0) > 0 && r.height != null,
  )
  if (!eligible.length) {
    const review = search.results.some((r) => !r.rejected.length && r.warnings.length)
    return {
      state: review ? 'review' : 'waiting',
      message: review
        ? 'Release language or season scope needs recorded review before dispatch.'
        : 'No seeded release currently satisfies identity, source, audio and quality policy.',
    }
  }
  // searchReleases ranks eligible quality first, then seed availability. No extra
  // audio, tracker or resolution thresholds are invented by the scheduler.
  const job = await dispatchRelease(store, actor, titleId, eligible[0].id, '', scope.seasons)
  linkDownload(job.id)
  return {
    state: job.state === 'failed' ? 'review' : 'waiting',
    message: job.message,
    delay: 15000,
  }
}
