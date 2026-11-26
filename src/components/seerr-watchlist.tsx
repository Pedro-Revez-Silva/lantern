import { useEffect, useRef, useState } from 'react'
import { ApiError, useApp, useData } from '../lib/client'
import {
  SEERR_WATCHLIST_LIMITS as LIMITS,
  SEERR_WATCHLIST_PATH as PATH,
  WATCHLIST_OUTCOME_TEXT,
  WATCHLIST_PERSON_TEXT,
  type WatchlistItemOutcome,
  type WatchlistItemPage,
  type WatchlistMoveView,
  type WatchlistPersonView,
  type WatchlistStatus,
} from '../lib/seerr-watchlist'

const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const CHANGES: WatchlistItemOutcome[] = [
  'add',
  'added',
  'withdraw',
  'withdrawn',
  'create',
  'created',
]
const sum = (counts: WatchlistMoveView['counts'], keys: WatchlistItemOutcome[]) =>
  keys.reduce((n, k) => n + (counts[k] ?? 0), 0)

type StepResult = { move: WatchlistMoveView }

export function SeerrWatchlists() {
  const status = useData<WatchlistStatus>('seerr-watchlists', PATH)
  const [view, setView] = useState<WatchlistMoveView | null>(null)
  const current = view ?? status.data?.active ?? null
  return (
    <div className="setting-row">
      <div>
        <h3>Watch later from Seerr</h3>
        <p>
          Brings each linked person’s Seerr watchlist into their Watch later. Only people already
          linked by a move from Seerr are read. It adds nothing to requests or likes, never searches
          or downloads, and anything someone changes on their own Watch later in Lantern is kept.
        </p>
        {status.isPending ? (
          <p className="field-hint">Loading…</p>
        ) : current ? (
          <ActiveWatchlistMove
            key={current.id}
            initial={current}
            onChange={setView}
            onFinished={() => void status.refetch()}
          />
        ) : (
          <StartWatchlistMove
            onStarted={(started) => {
              setView(started)
              void status.refetch()
            }}
          />
        )}
      </div>
    </div>
  )
}

function StartWatchlistMove({ onStarted }: { onStarted: (view: WatchlistMoveView) => void }) {
  const app = useApp()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [createTitles, setCreateTitles] = useState(false)
  return (
    <>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={createTitles}
          onChange={(e) => setCreateTitles(e.target.checked)}
        />{' '}
        Also add details for titles Lantern doesn’t have yet (no files; nothing is downloaded or
        requested)
      </label>
      <button
        type="button"
        className="button secondary compact"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          setError('')
          try {
            onStarted(
              await app.request<WatchlistMoveView>(PATH, {
                method: 'POST',
                body: createTitles ? JSON.stringify({ createTitles: true }) : '{}',
              }),
            )
          } catch (e) {
            setError((e as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        {busy ? 'Contacting Seerr…' : 'Read watchlists'}
      </button>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}

function PersonLine({ person }: { person: WatchlistPersonView }) {
  const changes = sum(person.counts, CHANGES)
  return (
    <li className="jellyfin-migration-person">
      <strong>
        {person.sourceName} → {person.profileName || 'unavailable profile'}
        {person.householdName ? ` · ${person.householdName}` : ''}
      </strong>
      <span className="field-hint">
        {WATCHLIST_PERSON_TEXT[person.state]} · {plural(person.total, 'title')} in Seerr ·{' '}
        {plural(changes, 'change')}
        {person.fromPlex ? ' · Seerr read this list from Plex' : ''}
        {person.unreadableItems ? ` · ${plural(person.unreadableItems, 'entry')} unreadable` : ''}
        {person.duplicateItems ? ` · ${plural(person.duplicateItems, 'duplicate')}` : ''}
      </span>
    </li>
  )
}

function Items({ moveId, version }: { moveId: string; version: string }) {
  const app = useApp()
  const [filter, setFilter] = useState<'add' | 'refused' | 'all'>('add')
  const [offset, setOffset] = useState(0)
  const [page, setPage] = useState<WatchlistItemPage | null>(null)
  useEffect(() => setOffset(0), [moveId, version])
  useEffect(() => {
    if (page && page.total > 0 && offset >= page.total)
      setOffset(Math.floor((page.total - 1) / LIMITS.itemsPerPage) * LIMITS.itemsPerPage)
  }, [page, offset])
  useEffect(() => {
    let live = true
    void app
      .request<WatchlistItemPage>(`${PATH}/${moveId}/items?filter=${filter}&offset=${offset}`)
      .then((value) => live && setPage(value))
      .catch(() => live && setPage({ items: [], total: 0, offset: 0 }))
    return () => {
      live = false
    }
  }, [moveId, filter, offset, version])
  return (
    <div className="jellyfin-migration-items">
      <div className="toggle-row" role="group" aria-label="Watchlist titles to show">
        {(
          [
            ['add', 'Changes'],
            ['refused', 'Not changed'],
            ['all', 'All'],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            className={`button compact ${filter === value ? 'primary' : 'secondary'}`}
            aria-pressed={filter === value}
            onClick={() => {
              setFilter(value)
              setOffset(0)
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {!page ? (
        <p className="field-hint">Loading…</p>
      ) : page.items.length ? (
        <ul>
          {page.items.map((item) => (
            <li key={`${item.sourceUserId}:${item.kind}:${item.tmdbId}`}>
              <strong>
                {item.titleName ??
                  `TMDB ${item.kind === 'movie' ? 'film' : 'series'} ${item.tmdbId}`}
              </strong>
              {item.profileName ? ` · ${item.profileName}` : ''}
              <p className="field-hint">{WATCHLIST_OUTCOME_TEXT[item.outcome]}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="field-hint">Nothing here.</p>
      )}
      {page && page.total > LIMITS.itemsPerPage ? (
        <div className="toggle-row">
          <button
            type="button"
            className="button secondary compact"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - LIMITS.itemsPerPage))}
          >
            Previous
          </button>
          <span className="field-hint">
            {offset + 1}–{Math.min(offset + LIMITS.itemsPerPage, page.total)} of {page.total}
          </span>
          <button
            type="button"
            className="button secondary compact"
            disabled={offset + LIMITS.itemsPerPage >= page.total}
            onClick={() => setOffset(offset + LIMITS.itemsPerPage)}
          >
            Next
          </button>
        </div>
      ) : null}
    </div>
  )
}

function ActiveWatchlistMove({
  initial,
  onChange,
  onFinished,
}: {
  initial: WatchlistMoveView
  onChange: (view: WatchlistMoveView | null) => void
  onFinished: () => void
}) {
  const app = useApp()
  const [view, setLocal] = useState(initial)
  const [running, setRunning] = useState(false)
  const [message, setMessage] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const stop = useRef(false)
  const set = (next: WatchlistMoveView) => {
    setLocal(next)
    onChange(next)
  }
  const run = async (from: WatchlistMoveView = view) => {
    stop.current = false
    setRunning(true)
    setMessage('')
    let latest = from
    while (!stop.current && (latest.state === 'reading' || latest.state === 'applying')) {
      try {
        latest = (
          await app.request<StepResult>(`${PATH}/${latest.id}/steps`, {
            method: 'POST',
            body: JSON.stringify({ step: latest.step + 1 }),
          })
        ).move
        set(latest)
      } catch (e) {
        try {
          latest = await app.request<WatchlistMoveView>(`${PATH}/${latest.id}`)
          set(latest)
        } catch {}
        setMessage(
          uncertain(e)
            ? 'Lantern did not answer. Continue to pick up exactly where it stopped.'
            : (e as Error).message,
        )
        break
      }
    }
    setRunning(false)
    if (['completed', 'cancelled', 'stale'].includes(latest.state)) onFinished()
  }
  useEffect(() => {
    if (initial.state === 'reading' && initial.step === 0) void run(initial)
    return () => {
      stop.current = true
    }
  }, [])
  const act = async (path: string, body: unknown) => {
    setMessage('')
    try {
      const result = await app.request<WatchlistMoveView | { move: WatchlistMoveView }>(
        `${PATH}/${view.id}/${path}`,
        { method: 'POST', body: JSON.stringify(body) },
      )
      const next = 'move' in result ? result.move : result
      set(next)
      return next
    } catch (e) {
      setMessage((e as Error).message)
      return null
    }
  }
  const working = view.state === 'reading' || view.state === 'applying'
  const changes = sum(view.counts, CHANGES)
  const titles = view.titles
  const describing =
    view.state === 'reading' && !!titles && view.progress.done === view.progress.total
  const failure = titles?.failure ?? null
  const toCreate = titles?.toCreate ?? 0
  return (
    <>
      <p className="field-hint" role="status">
        {describing
          ? `Describing titles Lantern doesn’t have · ${titles!.total - (titles!.counts.wanted ?? 0)} of ${titles!.total}`
          : view.state === 'reading'
            ? `Reading watchlists · ${view.progress.done} of ${view.progress.total} people`
            : view.state === 'review'
              ? `Review · ${plural(changes, 'change')} to Watch later`
              : view.state === 'applying'
                ? 'Updating Watch later'
                : view.state === 'completed'
                  ? view.completeReplacement
                    ? 'Finished · every listed title is on Watch later, except titles their person changed in Lantern'
                    : 'Finished · some titles were not brought across; each is listed with its reason'
                  : view.state === 'cancelled'
                    ? 'Cancelled'
                    : 'This move can no longer continue'}
        {working && !running ? ' · paused, it continues exactly where it stopped' : ''}
      </p>
      {view.problem ? <p className="form-error">{view.problem}</p> : null}
      {failure ? (
        <p className="field-hint">
          Seerr failed to describe TMDB {failure.kind === 'movie' ? 'film' : 'series'}{' '}
          {failure.tmdbId}
          {failure.status ? ` (error ${failure.status})` : ''}
          {failure.serverErrors ? ` · ${plural(failure.serverErrors, 'time')} in a row` : ''}.
          {failure.canLeaveOut
            ? ' You can continue without it; it is then listed as not added.'
            : ' Continue to try again.'}
        </p>
      ) : null}
      {failure?.canLeaveOut && !running ? (
        <div className="toggle-row">
          <button
            type="button"
            className="button secondary compact"
            onClick={async () => {
              const next = await act(`titles/${failure.kind}/${failure.tmdbId}/leave-out`, {
                acknowledge: true,
                revision: failure.revision,
              })
              if (next) void run(next)
            }}
          >
            Continue without this title
          </button>
        </div>
      ) : null}
      {view.state === 'review' && toCreate ? (
        <p className="field-hint">
          Confirming also adds the details of {plural(toCreate, 'title')} from Seerr to Lantern’s
          catalogue, classified for {view.country}. Everyone allowed to see them will find them in
          Lantern. They have no files and stay unavailable until a file is added; nothing is
          downloaded or requested.
        </p>
      ) : null}
      {message ? (
        <p className="form-error" role="alert">
          {message}
        </p>
      ) : null}
      {view.people.length ? (
        <ul className="jellyfin-migration-people">
          {view.people.map((p) => (
            <PersonLine key={p.sourceUserId} person={p} />
          ))}
        </ul>
      ) : (
        <p className="field-hint">No Seerr person is linked to a Lantern profile yet.</p>
      )}
      {view.state !== 'reading' ? (
        <Items moveId={view.id} version={`${view.state}:${view.digest ?? ''}:${view.step}`} />
      ) : null}
      <div className="toggle-row">
        {working && !running ? (
          <button type="button" className="button primary compact" onClick={() => void run()}>
            Continue
          </button>
        ) : null}
        {view.state === 'review' ? (
          <>
            <label className="toggle-row">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
              />{' '}
              {toCreate
                ? 'Add these titles’ details and update Watch later as listed'
                : 'Update Watch later as listed'}
            </label>
            <button
              type="button"
              className="button primary compact"
              disabled={!acknowledged || !view.digest}
              onClick={async () => {
                const next = await act('confirm', { digest: view.digest, acknowledge: true })
                if (next) void run(next)
              }}
            >
              Confirm
            </button>
          </>
        ) : null}
        {['reading', 'review', 'applying'].includes(view.state) ? (
          <button
            type="button"
            className="button secondary compact"
            onClick={async () => {
              stop.current = true
              if (await act('cancel', {})) onFinished()
            }}
          >
            Cancel
          </button>
        ) : (
          <button type="button" className="button secondary compact" onClick={() => onChange(null)}>
            Done
          </button>
        )}
      </div>
    </>
  )
}
