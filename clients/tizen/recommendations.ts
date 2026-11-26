// Browser-safe helpers for the Samsung TV recommendations page and the
// per-title recommendation feedback page. They only validate and describe
// server data; the existing feed and feedback API stays authoritative for
// suggestions, reasons, title access and age limits. See
// docs/tizen-recommendations.md.
import type { RecommendationSignal } from '../../src/lib/collections.ts'
import type { Feed, Title } from '../../src/lib/types.ts'

/** The server feed lists at most this many suggestions. */
export const RECOMMENDATIONS_SHOWN = 10

/** The web client's choices, in its order and with its labels. */
export const feedbackChoices = [
  ['like', 'Like'],
  ['dislike', 'Less like this'],
  ['hide', 'Hide from recommendations'],
] as const satisfies readonly (readonly [Exclude<RecommendationSignal, null>, string])[]

const signals = new Set<unknown>([null, 'like', 'dislike', 'hide'])

/**
 * The signal in a feedback response, or `undefined` when the body is not a
 * recognisable answer. A missing or malformed body is never read as "no
 * feedback": that would claim a neutral state the server did not confirm.
 */
export function parseSignal(value: unknown): RecommendationSignal | undefined {
  if (!value || typeof value !== 'object' || !('signal' in value)) return undefined
  const signal = (value as { signal: unknown }).signal
  return signals.has(signal) ? (signal as RecommendationSignal) : undefined
}

/** The feed's suggestions in server order, or `null` when the body is not a feed. */
export function recommendedTitles(value: unknown): Title[] | null {
  const list = (value as Partial<Feed> | null)?.recommended
  if (!Array.isArray(list)) return null
  return list.filter(
    (title): title is Title =>
      !!title && typeof title === 'object' && typeof title.id === 'string' && !!title.id,
  )
}

/** The web client's semantics: choosing the selected option again clears it. */
export const nextSignal = (
  confirmed: RecommendationSignal,
  chosen: Exclude<RecommendationSignal, null>,
): RecommendationSignal => (confirmed === chosen ? null : chosen)

export const signalLabel = (signal: RecommendationSignal) =>
  signal === null ? 'No feedback' : feedbackChoices.find(([value]) => value === signal)![1]

/** The action a pending signal stands for, as a remote button or status reads it. */
export const actionLabel = (signal: RecommendationSignal) =>
  signal === null ? 'Reset feedback' : signalLabel(signal)

/** The confirmed state line on the feedback page. */
export const currentFeedback = (signal: RecommendationSignal) =>
  signal === null
    ? 'No recommendation feedback is saved for this title.'
    : `Current feedback: ${signalLabel(signal)}.`

/** What a confirmed save means, without promising a ranking or a place in the list. */
export const savedNotice = (signal: RecommendationSignal, who: string) =>
  signal === null
    ? `Feedback reset for ${who}. Suggestions no longer use feedback on this title.`
    : signal === 'like'
      ? `Saved for ${who}: Like. Suggestions can favour titles like this one.`
      : signal === 'dislike'
        ? `Saved for ${who}: Less like this. This title is no longer suggested, and similar titles are suggested less.`
        : `Saved for ${who}: Hide from recommendations. This title is no longer suggested; it stays in your library.`

/**
 * An outcome that could not be confirmed. The page shows the last confirmed
 * state, names the exact choice that may or may not have been saved, and
 * offers only that same choice again or a reload.
 */
export const unknownNotice = (pending: RecommendationSignal, confirmed: RecommendationSignal) =>
  `Lantern could not confirm whether ${actionLabel(pending)} was saved. It may or may not have been applied. Last confirmed: ${signalLabel(confirmed)}. Choose Retry ${actionLabel(pending)} to send the same choice again, or Reload feedback to check what is saved.`

/** Transport failures, server errors and unreadable replies may follow a real save. */
export const ambiguous = (error: unknown) => {
  const status = (error as { status?: number } | null)?.status
  return !status || status >= 500
}
