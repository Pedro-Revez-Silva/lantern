import type { ArrSeriesStatus, ArrSeriesSubmissionView } from '../lib/arr.ts'
import {
  episodeProofCurrent,
  seriesPolicySignature,
  seriesTablesExist,
} from './arr-series-store.ts'
import { seriesRouteView } from './arr-series-targets.ts'
import type { Row, Store } from './store.ts'

export function seriesSubmissionView(store: Store, row: Row): ArrSeriesSubmissionView {
  const policy = seriesPolicySignature(store, row.title_id)
  return {
    id: row.id,
    titleId: row.title_id,
    targetId: row.target_id,
    state: row.state,
    phase: row.phase,
    message: row.message,
    progress: row.progress == null ? null : Math.round(row.progress * 100),
    arrId: row.arr_series_id ?? null,
    seasons: JSON.parse(row.scope),
    episodes: store
      .all('SELECT * FROM arr_series_episodes WHERE submission_id=? ORDER BY season,number', row.id)
      .map((e) => ({
        episodeId: e.episode_id,
        season: e.season,
        number: e.number,
        arrEpisodeId: e.arr_episode_id ?? null,
        available: episodeProofCurrent(store, e, policy),
      })),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at ?? null,
  }
}

export function seriesStatus(store: Store): ArrSeriesStatus | null {
  if (!seriesTablesExist(store)) return null
  return {
    routes: store.all('SELECT * FROM arr_series_routes').map((r) => seriesRouteView(store, r)),
    submissions: store
      .all('SELECT * FROM arr_series_submissions ORDER BY updated_at DESC,rowid DESC LIMIT 100')
      .map((r) => seriesSubmissionView(store, r)),
  }
}
