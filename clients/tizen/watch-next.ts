// Browser-safe helpers for the Samsung TV Watch next page. They only read and
// describe the server feed's `continuing`, `nextUp` and `ready` lists; the
// server stays authoritative for episode selection, availability, watch
// history, title access and age limits. Nothing here chooses an episode,
// plays, requests or changes state. See docs/tizen-watch-next.md.
import type { Episode, Title } from '../../src/lib/types.ts'
import { clock, episodeLabel } from './watched.ts'

export type WatchNext = { continuing: Title[]; nextUp: Title[]; ready: Title[] }

/** The page's sections, in the web Home's order, with their TV headings. */
export const watchNextSections = [
  ['continuing', 'Continue watching'],
  ['nextUp', 'Next episodes'],
  ['ready', 'Ready requests'],
] as const satisfies readonly (readonly [keyof WatchNext, string])[]

/** Enough of a title to name it, caption it and open its details. */
const readable = (value: unknown): value is Title => {
  if (!value || typeof value !== 'object') return false
  const title = value as Partial<Title>
  return (
    typeof title.id === 'string' &&
    !!title.id &&
    typeof title.name === 'string' &&
    (title.kind === 'movie' || title.kind === 'series') &&
    Array.isArray(title.episodes) &&
    Array.isArray(title.seasons)
  )
}

/**
 * The three lists in server order, or `null` when the body is not a readable
 * feed. One unreadable list or entry makes the whole reply unreadable: it is
 * never shown as a shorter or empty list. Ready requests leave out titles
 * already under Continue watching or Next episodes, as the web Home does.
 */
export function watchNext(value: unknown): WatchNext | null {
  if (!value || typeof value !== 'object') return null
  const feed = value as Record<string, unknown>
  const lists = [feed.continuing, feed.nextUp, feed.ready]
  if (!lists.every((list) => Array.isArray(list) && list.every(readable))) return null
  const [continuing, nextUp, ready] = lists as Title[][]
  const shown = new Set([...continuing, ...nextUp].map((title) => title.id))
  return { continuing, nextUp, ready: ready.filter((title) => !shown.has(title.id)) }
}

/**
 * The exact known, file-backed episode the server named for a series, or
 * `undefined`. A missing ID, an episode absent from this copy or one without
 * a file is never replaced by a guess.
 */
export function exactEpisode(title: Title, id: string | null | undefined): Episode | undefined {
  if (title.kind !== 'series' || typeof id !== 'string' || !id) return undefined
  const episode = title.episodes.find((e) => !!e && typeof e === 'object' && e.id === id)
  return episode && episode.fileId ? episode : undefined
}

/** Shown when the server names no exact episode; details list every known episode. */
export const CHOOSE_ON_DETAILS = 'Open details to choose an episode'

const seconds = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0

/** The last position playback reported, with the length when it is known. */
export const savedAt = (position: unknown, duration: unknown) => {
  const at = seconds(position),
    length = seconds(duration)
  if (!at) return 'saved position on details'
  return `saved at ${clock(at)}${length > at ? ` of ${clock(length)}` : ''}`
}

const year = (title: Title) =>
  typeof title.year === 'number' && title.year > 0 ? `${title.year} · ` : ''

/** Continue watching: the film's or the server-named episode's saved position. */
export function continueCaption(title: Title) {
  if (title.kind === 'movie')
    return `${year(title)}Film · Resume · ${savedAt(title.position, title.duration)}`
  const episode = exactEpisode(title, title.playEpisodeId)
  return episode
    ? `${episodeLabel(title, episode)} · Resume · ${savedAt(episode.position, episode.duration)}`
    : `${year(title)}Series · ${CHOOSE_ON_DETAILS}`
}

/** Next episodes: the exact episode the server chose after the last one watched. */
export function nextCaption(title: Title) {
  const episode = exactEpisode(title, title.playEpisodeId)
  if (!episode) return `${year(title)}Series · ${CHOOSE_ON_DETAILS}`
  const started = seconds(episode.position)
  return `Next: ${episodeLabel(title, episode)}${started ? ` · ${savedAt(started, episode.duration)}` : ''}`
}

/**
 * Ready requests: the request's media is on this server. It says nothing
 * about audio or subtitle languages, which Lantern does not check here.
 */
export function readyCaption(title: Title) {
  if (title.kind === 'movie') return `${year(title)}Film · Request ready`
  const episode = exactEpisode(title, title.requestEpisodeId)
  return episode
    ? `Request ready · ${episodeLabel(title, episode)}`
    : `${year(title)}Series · Request ready · ${CHOOSE_ON_DETAILS}`
}

export const watchNextCaption: Record<keyof WatchNext, (title: Title) => string> = {
  continuing: continueCaption,
  nextUp: nextCaption,
  ready: readyCaption,
}

/** The line under a section heading when its list is empty. */
export const emptySection: Record<keyof WatchNext, string> = {
  continuing: 'Nothing in progress.',
  nextUp: 'No next episodes waiting.',
  ready: 'No ready requests waiting.',
}
