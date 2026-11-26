/**
 * Explicit, bounded browsing of published recording-archive media names for
 * the existing staging review (docs/recording-orphan-candidates.md). Mounted
 * only inside the administrator-only Recording orphans section; nothing is
 * requested until the administrator asks to browse.
 *
 * Every request carries the profile of the visit. A newer browse, a reset,
 * unmount or a profile change makes every older reply (success or error)
 * irrelevant. Answers must match the exact continuation and page that were
 * requested. Nothing is preselected; the selection is the administrator's,
 * kept by the parent across pages and capped at the staging limit. A listed
 * name is not verified content: only the existing staging review decides what
 * can be staged. Nothing here writes, retries a write or settles a
 * confirmation; a missing or unreadable feature only explains the manual path.
 */
import { useEffect, useId, useRef, useState } from 'react'
import { ApiError, api } from '../lib/client'
import {
  RECORDING_ORPHAN_CANDIDATES_PATH as PATH,
  RECORDING_ORPHAN_CANDIDATES_UNAVAILABLE,
  RECORDING_ORPHAN_CANDIDATE_EXPLANATION,
  RECORDING_ORPHAN_CANDIDATE_LIMITS as LIMITS,
  readRecordingOrphanCandidatePage,
  type RecordingOrphanCandidate,
  type RecordingOrphanCandidatePage,
} from '../lib/recording-orphan-candidates'

const size = (bytes: number) =>
  bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const short = (hash: string) => `${hash.slice(0, 12)}…`
/** No answer or a server failure: whether the page was served is unknown. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500

export function orphanCandidatePageLine(p: RecordingOrphanCandidatePage) {
  const c = p.counts
  const parts = [`${plural(c.examined, 'name')} checked`, `${p.items.length} listed`]
  if (c.referenced) parts.push(`${c.referenced} used by recordings`)
  if (c.protected) parts.push(`${c.protected} protected`)
  if (c.unresolved) parts.push(`${c.unresolved} could not be checked`)
  if (c.ignored) parts.push(`${c.ignored} other ${c.ignored === 1 ? 'entry' : 'entries'}`)
  return `Page ${p.page}${p.replayed ? ' (repeated answer; nothing was skipped)' : ''}: ${parts.join(', ')}. ${
    p.next
      ? 'More names may follow.'
      : 'This browse reached the end of the directory; names added since are not included.'
  }`
}

type PageRequest = { cursor: string | null; page: number }

export function OrphanCandidateBrowser({
  visit,
  live,
  selected,
  onToggle,
  onClear,
  canReview,
  reviewHint,
  reviewing,
  onReview,
}: {
  /** The profile of this visit; every request carries it. */
  visit: string
  /** The visit is still mounted and still the current profile. */
  live: () => boolean
  selected: ReadonlyMap<string, number>
  onToggle: (item: RecordingOrphanCandidate) => void
  onClear: () => void
  /** Opening the staging review is allowed right now. */
  canReview: boolean
  /** Why the review cannot be opened, when it cannot. */
  reviewHint: string | null
  reviewing: boolean
  onReview: (hashes: string[]) => void
}) {
  const heading = useId()
  const [view, setView] = useState<RecordingOrphanCandidatePage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState<PageRequest | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  // Generation of the newest request; any older reply is ignored entirely,
  // including after unmount (the parent remounts this with a new key once a
  // staging receipt makes the shown page stale).
  const generation = useRef(0)
  useEffect(
    () => () => {
      generation.current++
    },
    [],
  )

  const load = async (request: PageRequest) => {
    const mine = ++generation.current
    setLoading(true)
    setError('')
    const current = () => generation.current === mine && live()
    try {
      const answer = await api<unknown>(
        request.cursor ? `${PATH}?cursor=${encodeURIComponent(request.cursor)}` : PATH,
        {},
        visit,
      )
      if (!current()) return
      const page = readRecordingOrphanCandidatePage(answer, request)
      if (!page) {
        setError('Lantern returned an archive page this page could not read. Nothing was selected.')
        setRetry(request.cursor ? request : null)
        return
      }
      setView(page)
      setRetry(null)
    } catch (e) {
      if (!current()) return
      if (e instanceof ApiError && e.status === 404 && request.cursor === null) {
        // An older server: the manual exact-id path remains.
        setUnavailable(true)
        setView(null)
        setRetry(null)
      } else if (e instanceof ApiError && e.status === 410) {
        setView(null)
        setRetry(null)
        setError(e.message)
      } else if (uncertain(e)) {
        setError(
          request.cursor
            ? 'Lantern did not answer. Retrying this page shows the same names again, never skips any.'
            : 'Lantern did not answer. Nothing was selected; try again.',
        )
        setRetry(request.cursor ? request : null)
      } else setError((e as Error).message)
    } finally {
      if (generation.current === mine && live()) setLoading(false)
    }
  }
  const full = selected.size >= LIMITS.select

  return (
    <div aria-labelledby={heading} role="group">
      <h3 id={heading}>Browse archive media</h3>
      <p className="field-hint">{RECORDING_ORPHAN_CANDIDATE_EXPLANATION}</p>
      {unavailable ? (
        <p role="status">{RECORDING_ORPHAN_CANDIDATES_UNAVAILABLE}</p>
      ) : (
        <div className="inbox-actions">
          <button
            type="button"
            className="button secondary compact"
            disabled={loading}
            onClick={() => void load({ cursor: null, page: 1 })}
          >
            {view || retry ? 'Start again from the first page' : 'Browse archive media'}
          </button>
          {view?.next && !retry ? (
            <button
              type="button"
              className="button secondary compact"
              disabled={loading}
              onClick={() => void load({ cursor: view.next, page: view.page + 1 })}
            >
              Next page
            </button>
          ) : null}
          {retry ? (
            <button
              type="button"
              className="button secondary compact"
              disabled={loading}
              onClick={() => void load(retry)}
            >
              Retry this page
            </button>
          ) : null}
        </div>
      )}
      {loading ? <p role="status">Reading archive names…</p> : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {view ? (
        <>
          <p role="status">{orphanCandidatePageLine(view)}</p>
          {view.items.length ? (
            <ul aria-label="Archive media to consider">
              {view.items.map((item) => {
                const chosen = selected.has(item.hash)
                return (
                  <li key={item.hash}>
                    <label title={item.hash}>
                      <input
                        type="checkbox"
                        checked={chosen}
                        disabled={!chosen && full}
                        onChange={() => onToggle(item)}
                      />{' '}
                      <code>{short(item.hash)}</code> ({size(item.bytes)})
                    </label>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="field-hint">No names on this page can be considered.</p>
          )}
        </>
      ) : null}
      <div aria-label="Selected archive media">
        <p>
          {selected.size} of {LIMITS.select} selected
          {full ? ' (the most one staging review accepts)' : ''}.
        </p>
        {selected.size ? (
          <ul>
            {[...selected].map(([hash, bytes]) => (
              <li key={hash} title={hash}>
                <code>{short(hash)}</code> ({size(bytes)}){' '}
                <button
                  type="button"
                  className="button secondary compact"
                  aria-label={`Remove ${short(hash)} from the selection`}
                  onClick={() => onToggle({ hash, bytes })}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="inbox-actions">
          <button
            type="button"
            className="button secondary compact"
            disabled={!canReview || !selected.size}
            onClick={() => {
              if (canReview && selected.size) onReview([...selected.keys()])
            }}
          >
            {reviewing ? 'Preparing review…' : 'Review staging selected files'}
          </button>
          {selected.size ? (
            <button
              type="button"
              className="button secondary compact"
              disabled={reviewing}
              onClick={onClear}
            >
              Clear selection
            </button>
          ) : null}
        </div>
        {reviewHint ? <p className="field-hint">{reviewHint}</p> : null}
      </div>
    </div>
  )
}
