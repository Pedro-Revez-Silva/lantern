import { useEffect, useRef, useState, type FormEvent } from 'react'
import { ApiError, useApp } from '../lib/client'
import type { SeriesMatching, SeriesSource, Title } from '../lib/types'
import {
  SOURCE_COORDINATE_LIMITS as LIMITS,
  canonicalCoordinate,
  coordinateLabel,
  type CoordinateAliasState,
  type CoordinatePreview,
  type CoordinateReceipt,
  type SourceCoordinateKind,
} from '../lib/source-coordinates'
import { Modal } from './ui'

/**
 * Reviewed absolute-number and air-date aliases for one numbering source
 * (docs/source-coordinate-aliases.md). Typing writes nothing; a review shows
 * the exact change and its effects, and only an explicit confirmation of that
 * review saves it.
 */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (ms: number) =>
  new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

export function stateLabel(state: CoordinateAliasState) {
  if (state.state === 'none') return 'Not mapped'
  if (state.state === 'blocked') return 'Do not match'
  const e = state.episode
  return e.name ? `S${e.season} E${e.number} · ${e.name}` : 'Native episode not loaded'
}

type Outcome = { kind: 'done'; receipt: CoordinateReceipt } | { kind: 'error'; message: string }

export function CoordinateAliases({
  title,
  source,
  matching,
  reload,
}: {
  title: Title
  source: SeriesSource
  matching: SeriesMatching
  reload: () => Promise<unknown>
}) {
  const app = useApp()
  const [kind, setKind] = useState<SourceCoordinateKind>('absolute')
  const [value, setValue] = useState('')
  const [target, setTarget] = useState('')
  const [evidence, setEvidence] = useState('')
  const [review, setReview] = useState<CoordinatePreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'confirm' | 'reload' | null>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  // Late answers are discarded after unmount (another source, title or
  // profile) or after the operator leaves the step that asked.
  const mounted = useRef(true),
    step = useRef(0),
    inFlight = useRef(false),
    keepRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      step.current++
    }
  }, [])
  const current = (token: number) => mounted.current && token === step.current

  const canonical = canonicalCoordinate(kind, value)
  const ready =
    !!canonical &&
    !!target &&
    evidence.trim().length >= LIMITS.evidenceMin &&
    evidence.trim().length <= LIMITS.evidenceMax
  const aliases = source.coordinates ?? []
  const history = (matching.coordinateHistory ?? []).filter((h) => h.sourceId === source.id)
  const episodeLabel = (id: string | null) => {
    if (!id) return 'Do not match'
    const ep = title.episodes.find((e) => e.id === id)
    return ep ? `S${ep.season} E${ep.number} · ${ep.name}` : 'Native episode not loaded'
  }

  const prepare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!ready || inFlight.current) return
    inFlight.current = true
    const token = ++step.current
    setBusy('preview')
    setError('')
    setOutcome(null)
    try {
      const preview = await app.request<CoordinatePreview>(
        `series/${title.id}/matching/coordinates/previews`,
        {
          method: 'POST',
          body: JSON.stringify({
            sourceId: source.id,
            sourceRevision: source.revision,
            kind,
            value: canonical,
            episodeId: target === 'block' ? null : target,
            evidence: evidence.trim(),
          }),
        },
      )
      if (!current(token)) return
      setAcknowledged(false)
      setUnknown(false)
      setReview(preview)
    } catch (e) {
      if (!current(token)) return
      setError(
        uncertain(e)
          ? 'Lantern could not prepare the review. Nothing was changed; try again.'
          : (e as Error).message,
      )
      if (e instanceof ApiError && e.status === 409) await reload().catch(() => {})
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const keep = () => {
    // Nothing was confirmed (or the confirmation was refused): nothing to undo.
    step.current++
    setReview(null)
    setAcknowledged(false)
  }
  /** Sends exactly this review. Repeating it is safe: the server applies it at most once. */
  const confirm = async (preview: CoordinatePreview) => {
    if (inFlight.current) return
    inFlight.current = true
    const token = step.current
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<CoordinateReceipt>(
        `series/${title.id}/matching/coordinates/previews/${preview.id}/confirm`,
        { method: 'POST', body: JSON.stringify({ digest: preview.digest, acknowledge: true }) },
      )
      if (!current(token)) return
      step.current++
      setReview(null)
      setAcknowledged(false)
      setUnknown(false)
      setValue('')
      setTarget('')
      setEvidence('')
      setOutcome({ kind: 'done', receipt })
      await reload().catch(() => {})
    } catch (e) {
      if (!current(token)) return
      if (uncertain(e)) setUnknown(true)
      else {
        step.current++
        setUnknown(false)
        setReview(null)
        setAcknowledged(false)
        setOutcome({ kind: 'error', message: (e as Error).message })
        await reload().catch(() => {})
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  /** After an unknown outcome, the authoritative answer is the mapping list as stored now. */
  const reloadAfterUnknown = async () => {
    if (inFlight.current) return
    inFlight.current = true
    const token = step.current
    setBusy('reload')
    try {
      await reload()
      if (!current(token)) return
      step.current++
      setUnknown(false)
      setReview(null)
      setAcknowledged(false)
      setOutcome({
        kind: 'error',
        message:
          'Reloaded. The list below shows each mapping as stored now; check whether this change was saved before reviewing again.',
      })
    } catch {
      if (current(token)) setError('Lantern could not reload the mappings. Try again.')
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }

  return (
    <section className="coordinate-aliases" aria-label="Absolute and air-date mappings">
      <h4>Absolute numbers and air dates</h4>
      <p>
        Some sources name an episode only by an absolute number (“Show - 107”) or an air date (“Show
        2024-01-05”). Lantern never works out which episode that is. Map each one you have checked
        to the exact Lantern episode. This applies to files and releases found from now on; files
        already in the library keep their episode.
      </p>
      {source.mode === 'review' ? (
        <p className="field-hint">
          This source is set to review before matching, so these mappings are not used until its
          numbering rule changes.
        </p>
      ) : null}
      {aliases.length > 0 ? (
        <div className="matching-table">
          <table>
            <caption>Reviewed absolute and air-date mappings</caption>
            <thead>
              <tr>
                <th>Source</th>
                <th>Lantern</th>
                <th>Evidence</th>
              </tr>
            </thead>
            <tbody>
              {aliases.map((a) => (
                <tr key={`${a.kind}:${a.value}`}>
                  <td>{coordinateLabel(a)}</td>
                  <td>{episodeLabel(a.episodeId)}</td>
                  <td>{a.evidence}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>No absolute or air-date mappings for this source yet.</p>
      )}
      <form className="coordinate-form" onSubmit={prepare}>
        <label>
          Source numbering
          <select
            name="coordinate-kind"
            value={kind}
            onChange={(e) => setKind(e.target.value as SourceCoordinateKind)}
          >
            <option value="absolute">Absolute episode number</option>
            <option value="date">Air date</option>
          </select>
        </label>
        <label>
          {kind === 'absolute' ? 'Absolute number' : 'Air date (YYYY-MM-DD)'}
          <input
            name="coordinate-value"
            value={value}
            inputMode={kind === 'absolute' ? 'numeric' : 'text'}
            maxLength={10}
            placeholder={kind === 'absolute' ? '107' : '2024-01-05'}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={value.trim() !== '' && !canonical}
          />
        </label>
        {value.trim() !== '' && !canonical ? (
          <p className="field-hint">
            {kind === 'absolute'
              ? 'Enter a whole number from 0 to 9999.'
              : 'Enter a real calendar date such as 2024-01-05.'}
          </p>
        ) : null}
        <label>
          Lantern episode
          <select
            name="coordinate-episode"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">Choose an episode</option>
            <option value="block">Do not match this source number</option>
            {title.episodes.map((ep) => (
              <option key={ep.id} value={ep.id}>
                S{ep.season} E{ep.number} · {ep.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Mapping evidence
          <textarea
            name="coordinate-evidence"
            rows={2}
            maxLength={LIMITS.evidenceMax}
            value={evidence}
            onChange={(e) => setEvidence(e.target.value)}
            placeholder="Explain how you checked which episode this is."
          />
        </label>
        <button className="button secondary compact" disabled={!ready || busy !== null}>
          {busy === 'preview' ? 'Preparing review…' : 'Review mapping'}
        </button>
      </form>
      {error ? <p role="alert">{error}</p> : null}
      {outcome ? <OutcomeNotice outcome={outcome} /> : null}
      {history.length > 0 ? (
        <details>
          <summary>Absolute and air-date mapping history</summary>
          <ul>
            {history.map((h) => (
              <li key={h.id}>
                {new Date(h.at).toLocaleString()} · {coordinateLabel(h.coordinate)}:{' '}
                {stateLabel(h.from)} → {stateLabel(h.to)}
                {h.actorName ? ` · ${h.actorName}` : ''} · {h.evidence}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {review ? (
        <Modal title="Review source mapping" onClose={keep} initialFocusRef={keepRef}>
          <p>
            <strong>{review.source.name}</strong> · {coordinateLabel(review.coordinate)}
          </p>
          <ul aria-label="Mapping change">
            <li>Now: {stateLabel(review.current)}</li>
            <li>After: {stateLabel(review.proposed)}</li>
          </ul>
          <ul aria-label="Mapping effects">
            <li>
              {review.proposed.state === 'mapped'
                ? 'Files and releases found from now on with this source number are matched to this episode, if they also pass the series, source and request checks.'
                : 'Files and releases found from now on with this source number are not matched.'}
            </li>
            <li>
              {review.effects.filesWithThisCoordinate
                ? `${plural(review.effects.filesWithThisCoordinate, 'file')} already matched by this source number keep${review.effects.filesWithThisCoordinate === 1 ? 's' : ''} its current episode. Use “Correct a file’s catalogue item” to move one.`
                : 'No existing file is moved.'}
            </li>
            {review.proposed.state === 'mapped' && review.effects.targetFiles ? (
              <li>
                The chosen episode already has {plural(review.effects.targetFiles, 'file')}; a new
                match is added as another version.
              </li>
            ) : null}
            {review.effects.pendingDownloads ? (
              <li>
                {plural(review.effects.pendingDownloads, 'download')} in progress for this series
                will need its release reviewed again before import.
              </li>
            ) : null}
            {review.effects.matchingPaused ? (
              <li>This source is paused for review, so the mapping is not used yet.</li>
            ) : null}
          </ul>
          <p>
            Kept unchanged: every file and its episode, viewing progress and history, requests,
            lists, favourites and version labels.
          </p>
          <p className="field-hint">Evidence: {review.evidence}</p>
          <p className="field-hint">This review expires at {local(review.expiresAt)}.</p>
          <label className="toggle-row">
            <input
              type="checkbox"
              checked={acknowledged}
              disabled={busy !== null}
              onChange={(event) => setAcknowledged(event.target.checked)}
            />
            I checked this source number is this episode.
          </label>
          {unknown ? (
            <div role="alert">
              <p>
                Lantern did not confirm whether the mapping was saved. Confirming this same review
                again is safe; it is applied at most once. Or reload to see the mappings as stored
                now.
              </p>
              <button
                type="button"
                className="button secondary compact"
                disabled={busy !== null}
                onClick={reloadAfterUnknown}
              >
                {busy === 'reload' ? 'Reloading…' : 'Reload mappings'}
              </button>
            </div>
          ) : null}
          <div className="inbox-actions">
            {unknown ? null : (
              <button
                type="button"
                className="button primary compact"
                disabled={busy === 'confirm'}
                onClick={keep}
                ref={keepRef}
              >
                Keep current mapping
              </button>
            )}
            <button
              type="button"
              className="button secondary compact"
              disabled={!acknowledged || busy !== null}
              onClick={() => confirm(review)}
            >
              {busy === 'confirm'
                ? 'Confirming…'
                : unknown
                  ? 'Confirm this review again'
                  : 'Confirm mapping'}
            </button>
          </div>
        </Modal>
      ) : null}
    </section>
  )
}

function OutcomeNotice({ outcome }: { outcome: Outcome }) {
  if (outcome.kind === 'error') return <p role="alert">{outcome.message}</p>
  const r = outcome.receipt
  return (
    <div role="status">
      <p>
        {r.replayed ? 'This review was already confirmed: ' : 'Saved: '}
        {coordinateLabel(r.coordinate)} → {stateLabel(r.to)}. Files and releases found from now on
        use it; existing files keep their episode.
      </p>
      {r.current.superseded ? (
        <p>A later change replaced it. Stored now: {stateLabel(r.current.state)}.</p>
      ) : null}
    </div>
  )
}
