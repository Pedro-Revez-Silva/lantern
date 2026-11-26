/**
 * Browser-safe request scope rules for the Samsung/Tizen client.
 *
 * They mirror the web request dialog and the server's `requestTitle` contract:
 * `null` means every season including future additions; an explicit list is
 * an exact, nonempty set of known native seasons (Specials are season 0). The
 * server stays authoritative for permissions, allowance and known seasons.
 */
import type { RequestContext, RequestItem, Title } from '../../src/lib/types.ts'

export type SeasonScope = number[] | null

export const seasonName = (season: number) => (season === 0 ? 'Specials' : `Season ${season}`)

export const allSeasonsLabel = 'All seasons, including future additions'

export const normalizeSeasons = (seasons: number[]) => [...new Set(seasons)].sort((a, b) => a - b)

export function scopeSummary(seasons: SeasonScope) {
  if (seasons === null) return allSeasonsLabel
  return seasons.length ? normalizeSeasons(seasons).map(seasonName).join(', ') : 'No seasons'
}

export function sameScope(a: SeasonScope, b: SeasonScope) {
  if (a === null || b === null) return a === b
  const left = normalizeSeasons(a),
    right = normalizeSeasons(b)
  return left.length === right.length && left.every((season, index) => season === right[index])
}

export type SeasonOption = {
  number: number
  label: string
  available: number
  total: number
  /** False for a previously requested season the title no longer lists. */
  listed: boolean
}

/**
 * Seasons the viewer can choose: the title's native seasons (metadata and
 * imported episodes), plus any season in the existing scope that is no longer
 * listed so it is visible rather than silently kept or dropped.
 */
export function seasonOptions(title: Title, existing: SeasonScope = null): SeasonOption[] {
  const listed = new Set(title.seasons.map((season) => season.number))
  return normalizeSeasons([...listed, ...(existing ?? [])]).map((number) => {
    const episodes = title.episodes.filter((episode) => episode.season === number)
    const known = title.seasons.find((season) => season.number === number)
    return {
      number,
      label: seasonName(number),
      available: episodes.filter((episode) => episode.fileId).length,
      total: Math.max(known?.episodeCount ?? 0, episodes.length),
      listed: listed.has(number),
    }
  })
}

export function scopeEpisodes(title: Title, seasons: SeasonScope) {
  const options = seasonOptions(title).filter(
    (option) => seasons === null || seasons.includes(option.number),
  )
  return {
    available: options.reduce((sum, option) => sum + option.available, 0),
    total: options.reduce((sum, option) => sum + option.total, 0),
  }
}

export type RequestMode = 'new' | 'again' | 'update'
export type RequestPlan = {
  mode: RequestMode
  label: string
  /** Why the request cannot be sent as chosen; null when it can. */
  blocked: string | null
  seasons: SeasonScope
}

export const activeRequest = (existing: RequestItem | null | undefined) =>
  !!existing && !['withdrawn', 'declined'].includes(existing.status)

/** The send decision for the current choice, matching the web dialog's labels and limits. */
export function requestPlan(
  title: Title,
  context: RequestContext,
  chosen: SeasonScope,
): RequestPlan {
  const existing = context.existing
  const mode: RequestMode = !existing ? 'new' : activeRequest(existing) ? 'update' : 'again'
  const seasons = title.kind === 'series' && chosen !== null ? normalizeSeasons(chosen) : null
  const blocked = !context.canRequest
    ? context.reason || 'Requests are unavailable for this profile.'
    : seasons !== null && !seasons.length
      ? 'Choose at least one season, or choose all seasons.'
      : mode === 'update' && sameScope(seasons, existing!.seasons)
        ? title.kind === 'series'
          ? 'This is already your requested scope. Choose different seasons to update it.'
          : 'This title is already on your request list.'
        : null
  return {
    mode,
    label:
      mode === 'new' ? 'Confirm request' : mode === 'again' ? 'Request again' : 'Update request',
    blocked,
    seasons,
  }
}

export function availabilityLabel(item: RequestItem) {
  if (item.availability === 'ready')
    return item.title.kind === 'series'
      ? 'Every listed episode in your request is playable'
      : 'Ready to watch'
  if (item.availability === 'partial') {
    const counts = scopeEpisodes(item.title, item.seasons)
    return `Partially available · ${counts.available} of ${counts.total} requested episodes playable`
  }
  return 'Not available yet'
}

export function reviewLabel(item: RequestItem) {
  const state =
    item.review.state === 'pending'
      ? 'Awaiting household approval'
      : item.review.state === 'declined'
        ? 'Declined'
        : 'Approved'
  return item.review.note ? `${state} · ${item.review.note}` : state
}
