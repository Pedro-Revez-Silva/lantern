// Browser-safe helpers for the Samsung TV watched-status pages. They only
// describe server data and plan explicit user-chosen changes; the watched API
// stays authoritative for title access, age limits, the complete-series rule,
// the exact reviewed whole-series scope and manual history. See
// docs/tizen-watched.md.
import type { Episode, Title } from '../../src/lib/types.ts'

/** One explicit change: a film, one known episode, or the exact reviewed episodes of a series. */
export type WatchedIntent =
  | { watched: boolean; scope: 'film' }
  | { watched: boolean; scope: 'episode'; episodeId: string }
  | { watched: boolean; scope: 'series'; episodeIds: string[] }

/** Mirrors the server's request limits for the reviewed whole-series scope. */
export const REVIEWED_EPISODES_MAX = 1000
const BODY_MAX = 16000

type Item = Pick<Episode, 'completed' | 'position'>
export type ItemStatus = 'watched' | 'in-progress' | 'not-marked'
export const itemStatus = (item: Item): ItemStatus =>
  item.completed ? 'watched' : item.position > 0 ? 'in-progress' : 'not-marked'

export const clock = (seconds: number) => {
  const total = Math.max(0, Math.floor(seconds)),
    h = Math.floor(total / 3600),
    m = Math.floor((total % 3600) / 60),
    s = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

/** The short status on an episode row or the details button. */
export const statusLabel = (item: Item) =>
  item.completed
    ? 'Watched'
    : item.position > 0
      ? `In progress · resume at ${clock(item.position)}`
      : 'Not marked watched'

export const seasonName = (title: Title, number: number) =>
  title.seasons.find((s) => s.number === number)?.name ||
  (number === 0 ? 'Specials' : `Season ${number}`)

/** A clear identity for one known episode, Specials included. */
export const episodeLabel = (title: Title, episode: Episode) =>
  `${seasonName(title, episode.season)} · Episode ${episode.number} · ${episode.name}`

const episodeCount = (count: number) => `${count} ${count === 1 ? 'episode' : 'episodes'}`

/**
 * The whole-series scope this page may offer. It is ready only when every
 * known season's details are loaded and its episode count is complete, the
 * same rule the web uses in both directions. The IDs are exactly the known
 * episodes reviewed on screen; nothing is loaded or invented here.
 */
export function fullSeriesScope(title: Title) {
  const ids = title.episodes.map((e) => e.id)
  const missing = title.seasons
    .filter(
      (s) =>
        !s.loaded || title.episodes.filter((e) => e.season === s.number).length < s.episodeCount,
    )
    .map((s) => {
      const known = title.episodes.filter((e) => e.season === s.number).length
      return `${s.name}: ${known} of ${episodeCount(s.episodeCount)} known`
    })
  const tooLarge =
    ids.length > REVIEWED_EPISODES_MAX ||
    JSON.stringify({ watched: false, reviewedEpisodeIds: ids }).length > BODY_MAX
  return {
    ready: title.kind === 'series' && ids.length > 0 && !missing.length,
    tooLarge,
    ids,
    missing,
    specials: title.episodes.filter((e) => e.season === 0).length,
    watched: title.episodes.filter((e) => e.completed).length,
    inProgress: title.episodes.filter((e) => !e.completed && e.position > 0).length,
  }
}

/** The items an intent covers in this copy of the title (empty when one is missing). */
const items = (intent: WatchedIntent, title: Title): Item[] =>
  intent.scope === 'film'
    ? [title]
    : intent.scope === 'episode'
      ? title.episodes.filter((e) => e.id === intent.episodeId)
      : title.episodes.filter((e) => intent.episodeIds.includes(e.id))

/** Whether the change would do anything; a no-op is not offered. */
export const meaningful = (intent: WatchedIntent, title: Title) =>
  items(intent, title).some((item) =>
    intent.watched ? !item.completed : item.completed || item.position > 0,
  )

/**
 * True when the latest server copy still matches what was reviewed for this
 * intent: the same item identities and the same watched marks and resume
 * points. A whole series also needs the same exact episode list, still
 * complete. Anything else is shown again for review instead of being applied.
 */
export function sameReview(intent: WatchedIntent, reviewed: Title, latest: Title) {
  if (reviewed.id !== latest.id || reviewed.kind !== latest.kind) return false
  const key = (e: Episode) =>
    `${e.id}|${e.season}|${e.number}|${e.name}|${e.completed}|${e.position}`
  if (intent.scope === 'film')
    return reviewed.completed === latest.completed && reviewed.position === latest.position
  if (intent.scope === 'episode') {
    const a = reviewed.episodes.find((e) => e.id === intent.episodeId),
      b = latest.episodes.find((e) => e.id === intent.episodeId)
    return !!a && !!b && key(a) === key(b)
  }
  const now = fullSeriesScope(latest)
  return (
    now.ready &&
    !now.tooLarge &&
    now.ids.join('\n') === intent.episodeIds.join('\n') &&
    reviewed.episodes.map(key).join('\n') === latest.episodes.map(key).join('\n')
  )
}

/** The exact request body: an explicit boolean and the exact identity, never a toggle. */
export const intentBody = (intent: WatchedIntent) =>
  intent.scope === 'film'
    ? { watched: intent.watched }
    : intent.scope === 'episode'
      ? { watched: intent.watched, episodeId: intent.episodeId }
      : { watched: intent.watched, reviewedEpisodeIds: intent.episodeIds }

/** The button and status wording for one intent. */
export const actionLabel = (intent: WatchedIntent) =>
  intent.scope === 'series'
    ? intent.watched
      ? 'Mark entire series watched'
      : 'Mark entire series unwatched'
    : intent.watched
      ? 'Mark watched'
      : 'Mark unwatched'

/** What the intent names: the film, the episode identity, or the exact episode count. */
export function target(intent: WatchedIntent, title: Title) {
  if (intent.scope === 'film') return title.name
  if (intent.scope === 'episode') {
    const episode = title.episodes.find((e) => e.id === intent.episodeId)
    return episode ? `${title.name} · ${episodeLabel(title, episode)}` : title.name
  }
  const specials = title.episodes.filter(
    (e) => e.season === 0 && intent.episodeIds.includes(e.id),
  ).length
  return `all ${episodeCount(intent.episodeIds.length)} of ${title.name}${specials ? ` (including ${episodeCount(specials)} in Specials)` : ''}`
}

/** The confirmation page's explanation, built from the latest reviewed copy. */
export function confirmation(intent: WatchedIntent, title: Title, who: string) {
  const covered = items(intent, title)
  const lines = [`${actionLabel(intent)} for ${target(intent, title)}, for ${who} only.`]
  if (intent.watched) {
    const changing = covered.filter((item) => !item.completed).length
    if (intent.scope === 'series')
      lines.push(
        `${episodeCount(changing)} not yet watched will be marked watched; the rest are already watched.`,
      )
    lines.push('Any resume point is replaced by the watched mark.')
  } else {
    const watched = covered.filter((item) => item.completed).length,
      resume = covered.filter((item) => !item.completed && item.position > 0)
    if (intent.scope === 'series')
      lines.push(
        `${episodeCount(watched)} marked watched will be marked unwatched and ${episodeCount(resume.length)} in progress will be reset. The series then starts from the beginning.`,
      )
    else if (resume.length)
      lines.push(
        `The resume point at ${clock(resume[0].position)} is reset to the beginning. Nothing was marked watched.`,
      )
    else lines.push('The watched mark is cleared and playback starts from the beginning.')
  }
  lines.push(
    `Lantern records this in ${who}’s viewing history as a change made by hand. It is not a playback record and adds no watch time.`,
    'Media files, requests, your list, favourites, collections, recommendation feedback, earlier viewing history and other profiles are not changed.',
  )
  if (intent.scope === 'series')
    lines.push(
      'Only the episodes listed here are changed. If more episodes are added before you confirm, Lantern refuses this change and shows the latest list.',
    )
  return { heading: `${actionLabel(intent)}?`, lines, action: actionLabel(intent) }
}

/** The server acknowledgement; anything else is an unreadable reply. */
export const acknowledged = (value: unknown) =>
  !!value && typeof value === 'object' && (value as { ok?: unknown }).ok === true

/** Transport failures, server errors and unreadable replies may follow a real save. */
export const ambiguous = (error: unknown) => {
  const status = (error as { status?: number } | null)?.status
  return !status || status >= 500
}

/** The details-page summary: a film's status or a series' known watched count. */
export const watchedSummary = (title: Title) =>
  title.kind === 'series'
    ? `${title.episodes.filter((e) => e.completed).length} of ${episodeCount(title.episodes.length)} watched`
    : statusLabel(title)

/** Why an action is not offered, so a disabled control is never unexplained. */
export const watchedHint = (item: Item) =>
  item.completed
    ? 'Already marked watched. Mark unwatched clears the mark and starts from the beginning.'
    : item.position > 0
      ? 'In progress. Mark watched replaces the resume point; Mark unwatched resets it to the beginning.'
      : 'Not marked watched and no resume point is saved, so there is nothing to mark unwatched.'
