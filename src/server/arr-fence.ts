import type { ArrSeriesSubmissionState, ArrSubmissionState, ArrTitleStatus } from '../lib/arr.ts'
import { ARR_SERIES_STAGE, ARR_STAGE } from '../lib/arr.ts'
import {
  openSeriesSubmission,
  seriesProofCurrent,
  seriesRoute,
  seriesTablesExist,
} from './arr-series-store.ts'
import { seriesSubmissionView } from './arr-series-view.ts'
import {
  arrTablesExist,
  openSubmission,
  proofCurrent,
  routeRow,
  submissionView,
} from './arr-store.ts'
import { digest, fail, type Store } from './store.ts'

const FENCED =
  'Radarr manages acquisition for this film. Lantern’s own downloader and upgrades are not used for it.'
const SERIES_FENCED =
  'Sonarr manages acquisition for this series. Lantern’s own downloader and upgrades are not used for it.'

const titleKind = (store: Store, titleId: string) =>
  store.one('SELECT kind FROM titles WHERE id=?', titleId)?.kind as string | undefined

function seriesRouteFor(store: Store, titleId: string) {
  if (!seriesTablesExist(store)) return false
  if (openSeriesSubmission(store, titleId)) return true
  return titleKind(store, titleId) === 'series' && !!seriesRoute(store)
}

function movieRouteFor(store: Store, titleId: string) {
  if (!arrTablesExist(store)) return false
  if (openSubmission(store, titleId)) return true
  return titleKind(store, titleId) === 'movie' && !!routeRow(store, 'movie')
}

export function arrRouteFor(store: Store, titleId: string) {
  return movieRouteFor(store, titleId) || seriesRouteFor(store, titleId)
}

export function assertNativeScope(store: Store, titleId: string) {
  if (movieRouteFor(store, titleId)) fail(409, FENCED)
  if (seriesRouteFor(store, titleId)) fail(409, SERIES_FENCED)
}

function seriesSignature(store: Store, titleId: string) {
  const route = titleKind(store, titleId) === 'series' ? seriesRoute(store) : undefined
  const open = openSeriesSubmission(store, titleId)
  const released = store.one(
    'SELECT COUNT(*) n FROM arr_series_submissions WHERE title_id=? AND resolved_at IS NOT NULL',
    titleId,
  )!.n
  return digest(
    JSON.stringify([
      'arr-series',
      route?.digest ?? '',
      released,
      open?.state === 'available' ? String(seriesProofCurrent(store, open)) : '',
    ]),
  )
}

export function arrSignature(store: Store, titleId: string) {
  if (seriesRouteFor(store, titleId) && !movieRouteFor(store, titleId))
    return seriesSignature(store, titleId)
  if (!movieRouteFor(store, titleId)) return null
  const route = titleKind(store, titleId) === 'movie' ? routeRow(store, 'movie') : undefined
  const open = openSubmission(store, titleId)
  const released = store.one(
    'SELECT COUNT(*) n FROM arr_submissions WHERE title_id=? AND resolved_at IS NOT NULL',
    titleId,
  )!.n
  return digest(
    JSON.stringify([
      'arr',
      route?.digest ?? '',
      released,
      open?.state === 'available' ? String(proofCurrent(store, open)) : '',
    ]),
  )
}

function seriesTitleStatus(store: Store, titleId: string) {
  if (!seriesTablesExist(store)) return null
  const route = titleKind(store, titleId) === 'series' ? seriesRoute(store) : undefined
  const submission =
    openSeriesSubmission(store, titleId) ??
    store.one(
      'SELECT * FROM arr_series_submissions WHERE title_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      titleId,
    )
  if (!route && !submission) return null
  return {
    route: route
      ? { kind: 'series' as const, tier: 'standard' as const, targetId: route.target_id }
      : null,
    submission: submission ? seriesSubmissionView(store, submission) : null,
  }
}

export function arrTitleStatus(store: Store, titleId: string): ArrTitleStatus | null {
  const series = seriesTitleStatus(store, titleId)
  if (series) return { route: null, submission: null, series }
  if (!arrTablesExist(store)) return null
  const route = titleKind(store, titleId) === 'movie' ? routeRow(store, 'movie') : undefined
  const submission =
    openSubmission(store, titleId) ??
    store.one(
      'SELECT * FROM arr_submissions WHERE title_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1',
      titleId,
    )
  if (!route && !submission) return null
  return {
    route: route ? { kind: 'movie', tier: 'standard', targetId: route.target_id } : null,
    submission: submission ? submissionView(submission) : null,
  }
}

const STALE =
  'The film’s file or its acquisition policy changed since Lantern checked it. Lantern will check it again before counting the request as fulfilled.'

const SERIES_STALE =
  'A requested episode, its file or this series’ acquisition policy changed since Lantern checked it. Lantern will check again before counting the request as fulfilled.'

function seriesRequestStage(
  store: Store,
  row: NonNullable<ReturnType<typeof openSeriesSubmission>>,
) {
  const proven = seriesProofCurrent(store, row)
  const stage = proven
    ? null
    : (ARR_SERIES_STAGE[row.state as ArrSeriesSubmissionState] ?? ('validating' as const))
  return {
    stage,
    progress:
      stage === 'downloading' && row.progress != null ? Math.round(row.progress * 100) : null,
    message: row.state === 'available' && !proven ? SERIES_STALE : (row.message as string),
    unfulfilled: !proven,
  }
}

export function arrRequestStage(store: Store, titleId: string) {
  const series = openSeriesSubmission(store, titleId)
  if (series) return seriesRequestStage(store, series)
  const row = openSubmission(store, titleId)
  if (!row) return null
  const proven = proofCurrent(store, row)
  const stage = proven
    ? null
    : (ARR_STAGE[row.state as ArrSubmissionState] ?? ('validating' as const))
  return {
    stage,
    progress:
      stage === 'downloading' && row.progress != null ? Math.round(row.progress * 100) : null,
    message: row.state === 'available' && !proven ? STALE : (row.message as string),
    unfulfilled: !proven,
  }
}
