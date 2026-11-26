import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, LoaderCircle, Search } from 'lucide-react'
import { ApiError, useApp } from '../lib/client'
import type { TvProgrammeReview, TvProgrammeSearch, TvProgrammeSearchResult } from '../lib/types'
import { guideEpisodeText } from '../lib/guide-evidence'
import { RecordChannel } from './recordings'
import { Empty } from './ui'

/**
 * Live TV → Find a programme (docs/programme-search.md). Searches upcoming
 * programme titles across this profile's channels on explicit submit only,
 * then reviews one exact airing. Never mounts a player or opens a stream; the
 * only write it can cause is the server's ordinary guide refresh, plus the
 * recording the viewer explicitly confirms.
 */
const day = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  })
const clockTime = (value: string) =>
  new Date(value).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const full = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' })
const scope =
  'Searches programme titles starting in the next seven days on channels available to this profile. Programmes already on air are not included.'

type Results = { query: string; pages: TvProgrammeSearch[] }
type Failure = { message: string; stale: boolean; retry: () => void }

export function ProgrammeSearch({ onClose }: { onClose: () => void }) {
  const app = useApp(),
    [text, setText] = useState(''),
    [results, setResults] = useState<Results | null>(null),
    [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<Failure | null>(null),
    [selected, setSelected] = useState<TvProgrammeSearchResult | null>(null),
    request = app.request,
    generation = useRef(0),
    profile = useRef(app.profile?.id),
    focusAfterBack = useRef<string | null>(null)
  profile.current = app.profile?.id
  const load = useCallback(
    async (query: string, cursor?: string) => {
      const started = ++generation.current,
        owner = profile.current
      // Late replies from an older search or another profile are ignored.
      const current = () => started === generation.current && owner === profile.current
      setBusy(true)
      setFailure(null)
      try {
        const page = await request<TvProgrammeSearch>(
          `tv/programmes?${new URLSearchParams({ q: query, ...(cursor ? { cursor } : {}) })}`,
        )
        if (!current()) return
        setResults((prior) =>
          cursor && prior?.query === query
            ? { query, pages: [...prior.pages, page] }
            : { query, pages: [page] },
        )
      } catch (error) {
        if (!current()) return
        const stale = !!cursor && error instanceof ApiError && error.status === 409
        setFailure({
          message: (error as Error).message,
          stale,
          retry: () => void load(query, stale ? undefined : cursor),
        })
      } finally {
        if (current()) setBusy(false)
      }
    },
    [request],
  )
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const query = text.trim()
    if (Array.from(query).length < 2 || Array.from(query).length > 100) {
      setFailure({
        message: 'Enter 2 to 100 characters of a programme title.',
        stale: false,
        retry: () => setFailure(null),
      })
      return
    }
    setSelected(null)
    void load(query)
  }
  const back = useCallback(() => {
    setSelected((current) => {
      focusAfterBack.current = current?.programme.id ?? null
      return null
    })
  }, [])
  useEffect(() => {
    if (selected || !focusAfterBack.current) return
    document
      .querySelector<HTMLElement>(`[data-programme-result="${focusAfterBack.current}"]`)
      ?.focus()
    focusAfterBack.current = null
  }, [selected])
  const first = results?.pages[0],
    last = results?.pages[results.pages.length - 1],
    rows = results?.pages.flatMap((p) => p.results) ?? []
  return (
    <section className="programme-search" aria-label="Find a programme">
      <div className="programme-search-heading">
        <h2>Find a programme</h2>
        <button className="text-button" onClick={onClose}>
          Close programme search
        </button>
      </div>
      <p className="field-hint">{scope}</p>
      {selected ? (
        <ProgrammeReviewPanel result={selected} onBack={back} />
      ) : (
        <>
          <form className="programme-search-form" onSubmit={submit}>
            <label className="search-field">
              <Search size={19} />
              <input
                aria-label="Programme title"
                value={text}
                maxLength={200}
                onChange={(e) => setText(e.target.value)}
                placeholder="Programme title…"
              />
            </label>
            <button className="button secondary compact" disabled={busy}>
              {busy && !rows.length ? <LoaderCircle className="spin" size={16} /> : null}
              Search programmes
            </button>
          </form>
          {first?.warning && (
            <p className="tv-source-note" role="status">
              {first.warning}
            </p>
          )}
          {busy && !rows.length && (
            <p role="status" className="field-hint">
              Searching upcoming programmes…
            </p>
          )}
          {results && first && first.state !== 'ok' ? (
            <Empty
              title={
                first.state === 'not-configured'
                  ? 'Live TV is not connected.'
                  : first.state === 'no-guide'
                    ? 'No current programme guide.'
                    : 'Programme search is unavailable.'
              }
              description={first.message ?? ''}
            />
          ) : results && first && !rows.length ? (
            <Empty
              title="No upcoming programmes match."
              description={`Nothing starting in the next seven days has a title containing “${results.query}”.`}
            />
          ) : rows.length ? (
            <ol className="programme-results" aria-label={`Programmes matching ${results!.query}`}>
              {rows.map((r) => {
                const episode = guideEpisodeText(r.programme.guideEpisode)
                return (
                  <li key={r.programme.id}>
                    <button
                      className="programme-result"
                      data-programme-result={r.programme.id}
                      onClick={() => setSelected(r)}
                    >
                      <time dateTime={r.programme.start}>
                        {day(r.programme.start)}
                        {r.programme.end ? `–${clockTime(r.programme.end)}` : ''}
                      </time>
                      <strong>{r.programme.title}</strong>
                      <small>
                        {r.channel.number} · {r.channel.name}
                        {r.programme.ageRating != null ? ` · ${r.programme.ageRating}+` : ''}
                        {episode ? ` · ${episode}` : ''}
                      </small>
                    </button>
                  </li>
                )
              })}
            </ol>
          ) : null}
          {failure && (
            <div className="form-error" role="alert">
              <p>
                {failure.stale
                  ? 'The guide or your access changed since these results loaded.'
                  : failure.message}
              </p>
              <button className="button secondary compact" onClick={failure.retry}>
                {failure.stale ? 'Refresh results' : 'Try again'}
              </button>
            </div>
          )}
          {last?.nextCursor && results && (
            <button
              className="button secondary tv-load-more"
              disabled={busy}
              onClick={() => void load(results.query, last.nextCursor!)}
            >
              {busy ? 'Loading more airings…' : 'Show more airings'}
            </button>
          )}
        </>
      )}
    </section>
  )
}

function ProgrammeReviewPanel({
  result,
  onBack,
}: {
  result: TvProgrammeSearchResult
  onBack: () => void
}) {
  // The stable request function: a review is fetched once per explicit open or retry,
  // so the evidence sent with a confirmation is the evidence shown.
  const request = useApp().request,
    [review, setReview] = useState<TvProgrammeReview | null>(null),
    [error, setError] = useState<Error | null>(null),
    [attempt, setAttempt] = useState(0)
  const path = `tv/programmes/${result.channel.id}/${result.programme.id}`
  useEffect(() => {
    let current = true
    setError(null)
    setReview(null)
    request<TvProgrammeReview>(path)
      .then((value) => {
        if (current) setReview(value)
      })
      .catch((e) => {
        if (current) setError(e as Error)
      })
    return () => {
      current = false
    }
  }, [request, path, attempt])
  const reload = useCallback(() => setAttempt((n) => n + 1), [])
  const p = review?.programme
  const episode = guideEpisodeText(p?.guideEpisode)
  return (
    <article className="programme-review" aria-label="Programme review">
      <button className="back-link" onClick={onBack}>
        <ArrowLeft size={16} />
        Back to results
      </button>
      {error ? (
        <div className="form-error" role="alert">
          <p>{error.message}</p>
          {!(error instanceof ApiError && error.status === 404) && (
            <button className="button secondary compact" onClick={reload}>
              Try again
            </button>
          )}
        </div>
      ) : !review || !p ? (
        <p role="status" className="field-hint">
          Loading this airing…
        </p>
      ) : (
        <>
          <span className="eyebrow">
            {review.channel.number} · {review.channel.name} · {review.channel.group}
          </span>
          <h3>{p.title}</h3>
          <p>
            <time dateTime={p.start}>{full(p.start)}</time> –{' '}
            <time dateTime={p.end}>{full(p.end)}</time>
          </p>
          <p className="field-hint">
            {[
              p.ageRating != null ? `${p.ageRating}+` : '',
              p.category,
              episode,
              ...p.ratings.map((r) => (r.system ? `${r.system}: ${r.value}` : r.value)),
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {p.description && <p className="tv-programme-description">{p.description}</p>}
          <p className="field-hint">
            This is one upcoming airing. Recording uses the times above and the server checks them
            again when you confirm.
          </p>
          {review.recording.allowed ? (
            <RecordChannel
              channelId={review.channel.id}
              name={review.channel.name}
              programme={p}
              review={review.review}
              onReviewAgain={reload}
            />
          ) : (
            <p className="muted">{review.recording.reason}</p>
          )}
        </>
      )}
    </article>
  )
}
