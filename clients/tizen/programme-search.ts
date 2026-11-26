// Browser-safe helpers for Samsung programme search (docs/programme-search.md).
// No DOM, storage or network access; Chromium 85 compatible.
import type { TvProgrammeSearch, TvProgrammeSearchResult } from '../../src/lib/types.ts'

export const programmeSearchScope =
  'Searches programme titles starting in the next seven days on channels available to this profile. Programmes already on air are not included.'

/** The local length check mirrors the server; the server stays authoritative. */
export function programmeQueryProblem(raw: string) {
  const length = Array.from(raw.trim()).length
  return length < 2 || length > 100 ? 'Enter 2 to 100 characters of a programme title.' : null
}
export const programmeSearchPath = (query: string, cursor?: string | null) =>
  `tv/programmes?${new URLSearchParams(cursor ? { q: query, cursor } : { q: query })}`
export const programmeReviewPath = (result: TvProgrammeSearchResult) =>
  `tv/programmes/${encodeURIComponent(result.channel.id)}/${encodeURIComponent(result.programme.id)}`

/**
 * Retained results of one profile's search: Back from a review restores the
 * query, every loaded page and the focused result without another request.
 */
export type ProgrammeSearchView = {
  profile: string | undefined
  query: string
  state: TvProgrammeSearch['state']
  message: string | null
  warning: string | null
  results: TvProgrammeSearchResult[]
  cursor: string | null
  /** Result index to focus; -1 focuses the query field. */
  focus: number
}
export function programmeSearchView(
  profile: string | undefined,
  query: string,
  page: TvProgrammeSearch,
): ProgrammeSearchView {
  return {
    profile,
    query,
    state: page.state,
    message: page.message,
    warning: page.warning,
    results: page.results.slice(),
    cursor: page.nextCursor,
    focus: page.results.length ? 0 : -1,
  }
}
/** Appends the next page; focus moves to its first new result. */
export function nextProgrammePage(view: ProgrammeSearchView, page: TvProgrammeSearch) {
  return {
    ...view,
    warning: page.warning,
    results: view.results.concat(page.results),
    cursor: page.nextCursor,
    focus: page.results.length ? view.results.length : Math.max(0, view.results.length - 1),
  }
}
const two = (value: number) => (value < 10 ? `0${value}` : String(value))
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const clock = (date: Date) => `${two(date.getHours())}:${two(date.getMinutes())}`
const dateLabel = (date: Date) =>
  `${weekdays[date.getDay()]} ${date.getDate()} ${months[date.getMonth()]}`
/** Complete airing window in local time, including both dates when they differ. */
export function airingWindow(start: string, end: string | null) {
  const from = new Date(start)
  if (!end) return `${dateLabel(from)} ${clock(from)}`
  const to = new Date(end)
  return dateLabel(from) === dateLabel(to)
    ? `${dateLabel(from)} ${clock(from)}–${clock(to)}`
    : `${dateLabel(from)} ${clock(from)} – ${dateLabel(to)} ${clock(to)}`
}
/** One remote-friendly result line: when, where, what. */
export const airingLabel = (result: TvProgrammeSearchResult) =>
  `${airingWindow(result.programme.start, result.programme.end)} · ${result.channel.number} ${result.channel.name} · ${result.programme.title}${result.programme.ageRating != null ? ` · ${result.programme.ageRating}+` : ''}`
export function programmeSearchEmpty(view: ProgrammeSearchView) {
  if (view.state !== 'ok') return view.message ?? 'Programme search is unavailable.'
  return view.results.length ? null : `No upcoming programmes match “${view.query}”.`
}
