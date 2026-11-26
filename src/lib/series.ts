import { isPlayable } from './combined-episodes.ts'
import type { Episode, Season } from './types.ts'

export type EpisodeActivity = { itemId: string }
export type SeriesSelection = {
  episode: Episode | null
  season: number | null
  action: 'start' | 'resume' | 'next' | 'replay' | 'choose'
}

// A missing file or unloaded episode is a boundary, never permission to skip ahead.
export function followingEpisode(episodes: Episode[], seasons: Season[], current: Episode) {
  const sameSeason = episodes.find((e) => e.season === current.season && e.number > current.number)
  if (sameSeason)
    return {
      episode: sameSeason.number === current.number + 1 ? sameSeason : null,
      season: current.season,
      blocked: sameSeason.number !== current.number + 1,
    }
  const summary = seasons.find((s) => s.number === current.season)
  if (
    summary &&
    (!summary.loaded ||
      episodes.filter((e) => e.season === current.season).length < summary.episodeCount)
  )
    return { episode: null, season: current.season, blocked: true }
  const nextSeason = seasons.find((s) => s.number > current.season)
  if (!nextSeason) return { episode: null, season: null, blocked: false }
  const next = episodes.find((e) => e.season === nextSeason.number)
  return {
    episode: nextSeason.number === current.season + 1 && next?.number === 1 ? next : null,
    season: nextSeason.number,
    blocked: nextSeason.number !== current.season + 1 || next?.number !== 1,
  }
}

// Activity must be newest first. Current progress is authoritative, including a
// manual reset or replay; old sessions never resurrect a superseded position.
export function selectSeriesEpisode(
  episodes: Episode[],
  seasons: Season[],
  activity: EpisodeActivity[],
  scope: number[] | null = null,
): SeriesSelection {
  const relevant = episodes.filter((e) => scope == null || scope.includes(e.season))
  const byId = new Map(relevant.map((e) => [e.id, e]))
  const latestId = activity.find((a) => byId.has(a.itemId))?.itemId
  const latest = latestId ? byId.get(latestId) : undefined
  const selected = (episode: Episode, action: SeriesSelection['action']): SeriesSelection => ({
    episode,
    season: episode.season,
    action: isPlayable(episode) ? action : 'choose',
  })
  if (latest && !latest.completed) return selected(latest, latest.position > 0 ? 'resume' : 'start')
  if (latest) {
    let cursor = latest
    while (true) {
      const next = followingEpisode(episodes, seasons, cursor)
      if (next.blocked) return { episode: null, season: next.season, action: 'choose' }
      if (!next.episode || (scope != null && !scope.includes(next.episode.season))) break
      if (!next.episode.completed) return selected(next.episode, 'next')
      cursor = next.episode
    }
    const replay =
      relevant.find((e) => isPlayable(e) && e.season === latest.season) ??
      relevant.find(isPlayable) ??
      latest
    return selected(replay, 'replay')
  }
  const first = relevant.find((e) => !e.completed) ?? relevant.find(isPlayable)
  if (!first)
    return {
      episode: null,
      season: seasons.find((s) => scope == null || scope.includes(s.number))?.number ?? null,
      action: 'choose',
    }
  // Do not jump to a later loaded season when earlier requested metadata is absent.
  const earlier = seasons.find(
    (s) =>
      (scope == null || scope.includes(s.number)) &&
      s.number < first.season &&
      (!s.loaded || s.episodeCount > 0),
  )
  if (earlier || first.number !== 1)
    return { episode: null, season: earlier?.number ?? first.season, action: 'choose' }
  return selected(first, first.completed ? 'replay' : 'start')
}

export function completeSeriesScope(
  episodes: Episode[],
  seasons: Season[],
  scope: number[] | null,
) {
  const summaries = seasons.filter((s) => scope == null || scope.includes(s.number))
  const relevant = episodes.filter((e) => scope == null || scope.includes(e.season))
  return (
    relevant.length > 0 &&
    summaries.length > 0 &&
    (scope == null || scope.every((n) => summaries.some((s) => s.number === n))) &&
    summaries.every(
      (s) => s.loaded && episodes.filter((e) => e.season === s.number).length >= s.episodeCount,
    ) &&
    relevant.every((e) => e.completed)
  )
}
