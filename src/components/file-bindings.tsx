import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowRightLeft, History } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import { versionClock } from '../lib/media-versions'
import {
  FILE_BINDING_LIMITS as LIMITS,
  bindingItemLabel,
  type FileBindingFile,
  type FileBindingPreview,
  type FileBindingReceipt,
  type FileBindingSources,
  type FileBindingTarget,
  type FileBindingTargetTitle,
  type FileBindingUnavailable,
} from '../lib/file-bindings'
import { ErrorState, Loading, Modal } from './ui'

const PATH = 'manage/file-bindings'
const local = (ms: number) => new Date(ms).toLocaleString()
const bytes = (value: number | null) =>
  value == null
    ? null
    : value >= 1e9
      ? `${(value / 1e9).toFixed(1)} GB`
      : value >= 1e6
        ? `${(value / 1e6).toFixed(1)} MB`
        : `${Math.max(1, Math.round(value / 1e3))} KB`
const origins: Record<FileBindingFile['origin'], string> = {
  library: 'Library',
  download: 'Downloaded',
  demo: 'Preview sample',
  other: 'Catalogue',
}
const reasons: Record<FileBindingUnavailable, string> = {
  missing: 'Not available: the file is missing or unreadable. Rescan the library.',
  'outside-library': 'Not available: the file is outside the authorized media folders.',
  'library-offline': 'Not available: its library is offline or invalid.',
  combined: 'Not correctable: it holds reviewed episode ranges of a combined file.',
  parts: 'Not correctable: it is one reviewed part of a joined episode.',
  'not-regular': 'Not available: this is not a regular media file.',
  origin: 'Not available: only library and downloaded files can be corrected.',
  duplicate: 'Not available: this physical file is catalogued more than once.',
}
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
/** No answer, or a server failure: the correction may or may not have been applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const facts = (
  file: Pick<
    FileBindingFile,
    'resolution' | 'duration' | 'container' | 'sizeBytes' | 'libraryName' | 'origin'
  >,
) =>
  [
    file.resolution,
    file.duration > 0 ? versionClock(file.duration) : null,
    file.container,
    bytes(file.sizeBytes),
    file.libraryName ?? origins[file.origin],
  ]
    .filter(Boolean)
    .join(' · ')

type Choice = { title: FileBindingTargetTitle; episodeId: string | null }
type Outcome =
  | { kind: 'done'; receipt: FileBindingReceipt; titleId: string }
  | { kind: 'error'; message: string }
  | null

/**
 * Native-administrator correction of which existing catalogue item ONE file
 * belongs to. Preview → review → explicit confirmation; only the catalogue
 * binding changes, never the file, its history or anyone's progress.
 */
export function FileBindingCorrection({ titleId }: { titleId: string }) {
  const sources = useData<FileBindingSources>(
    'file-bindings-sources',
    `${PATH}/titles/${encodeURIComponent(titleId)}`,
  )
  return (
    <section className="settings-section" aria-labelledby="file-binding-heading">
      <div className="page-heading">
        <h2 id="file-binding-heading">Correct a file’s catalogue item</h2>
        <p>
          Move one file to the existing film or exact episode it really is. The file itself, its
          subtitles, version label, everyone’s viewing history and the original import record are
          kept unchanged.
        </p>
      </div>
      {sources.isPending ? (
        <Loading message="Loading files…" />
      ) : !sources.data ? (
        <ErrorState error={sources.error} retry={() => void sources.refetch()} />
      ) : (
        // A failed refresh keeps the last list mounted, so an unknown
        // confirmation outcome is never silently dropped.
        <BindingControls
          sources={sources.data}
          reload={async () => {
            const latest = await sources.refetch()
            if (latest.error) throw latest.error
          }}
        />
      )}
    </section>
  )
}

function BindingControls({
  sources,
  reload,
}: {
  sources: FileBindingSources
  reload: () => Promise<void>
}) {
  const app = useApp(),
    client = useQueryClient()
  const [selected, setSelected] = useState<string | null>(null)
  const [choice, setChoice] = useState<Choice | null>(null)
  const [note, setNote] = useState('')
  const [review, setReview] = useState<FileBindingPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'confirm' | 'reload' | null>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [outcome, setOutcome] = useState<Outcome>(null)
  // Late answers are discarded after unmount (Back, another title or profile)
  // or after the operator abandons the step that asked.
  const mounted = useRef(true),
    step = useRef(0),
    inFlight = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      step.current++
    }
  }, [])
  const current = (token: number) => mounted.current && token === step.current

  const file = sources.files.find((f) => f.fileId === selected) ?? null
  // A film target is the film itself; a series target needs one exact episode.
  const ready =
    !!file &&
    !!choice &&
    (choice.title.kind === 'series'
      ? !!choice.episodeId && choice.episodeId !== file.current.episodeId
      : choice.title.id !== file.current.titleId)
  const begin = (fileId: string | null) => {
    step.current++
    setSelected(fileId)
    setChoice(null)
    setNote('')
    setReview(null)
    setAcknowledged(false)
    setUnknown(false)
    setError('')
    setOutcome(null)
  }
  const keep = () => {
    // Nothing was sent for confirmation (or it was refused): nothing to undo.
    step.current++
    setReview(null)
    setAcknowledged(false)
  }
  const prepare = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!file || !choice || !ready || inFlight.current) return
    inFlight.current = true
    const token = ++step.current
    setBusy('preview')
    setError('')
    try {
      const preview = await app.request<FileBindingPreview>(`${PATH}/previews`, {
        method: 'POST',
        body: JSON.stringify({
          fileId: file.fileId,
          expectedRevision: file.revision,
          targetTitleId: choice.title.id,
          targetEpisodeId: choice.episodeId,
          note: note.trim() || null,
        }),
      })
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
  /** Sends exactly this review. Repeating it is safe: the server applies it at most once. */
  const confirm = async (preview: FileBindingPreview) => {
    if (inFlight.current) return
    inFlight.current = true
    const token = step.current
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<FileBindingReceipt>(
        `${PATH}/previews/${preview.id}/confirm`,
        { method: 'POST', body: JSON.stringify({ digest: preview.digest, acknowledge: true }) },
      )
      if (!current(token)) return
      step.current++
      setReview(null)
      setAcknowledged(false)
      setUnknown(false)
      setSelected(null)
      setChoice(null)
      setNote('')
      setOutcome({ kind: 'done', receipt, titleId: sources.titleId })
      // Availability, versions, requests and resume are derived from the binding.
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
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
  /** The authoritative answer after an unknown outcome: the file list as stored now. */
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
      setSelected(null)
      setChoice(null)
      setOutcome({
        kind: 'error',
        message:
          'Reloaded. Each file below shows its catalogue item as stored now; check whether the correction was applied before reviewing again.',
      })
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
    } catch {
      if (!current(token)) return
      setError('Lantern could not reload the files. The outcome is still unknown; try again.')
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }

  return (
    <>
      {outcome?.kind === 'done' ? <ReceiptNotice outcome={outcome} /> : null}
      {outcome?.kind === 'error' ? (
        <p className="form-error" role="alert">
          {outcome.message}
        </p>
      ) : null}
      {sources.files.length === 0 ? (
        <p className="field-hint">No files are bound to this title.</p>
      ) : null}
      {sources.files.map((f) => (
        <div className="setting-row" key={f.fileId}>
          <div>
            <h3>
              {f.displayName} · {bindingItemLabel(f.current)}
            </h3>
            <p>{facts(f)}</p>
            <p className="field-hint">
              {f.available
                ? `${plural(f.sidecarSubtitles, 'sidecar subtitle')} · ${f.revision ? `Reviewed binding, revision ${f.revision}` : 'Binding from scan or import'}`
                : reasons[f.unavailable ?? 'missing']}
            </p>
            {f.history.length > 0 ? (
              <details>
                <summary>
                  <History size={14} aria-hidden="true" /> Binding history
                </summary>
                <ul>
                  {f.history.map((entry) => (
                    <li key={entry.id}>
                      {local(entry.at)} ·{' '}
                      {entry.action === 'carry'
                        ? 'Kept after the file moved within its library'
                        : `${entry.actorName ?? 'A former profile'}: ${bindingItemLabel(entry.from)} → ${bindingItemLabel(entry.to)}`}
                      {entry.note ? ` · ${entry.note}` : ''}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
          {f.available ? (
            <button
              type="button"
              className="button secondary compact"
              disabled={busy !== null || unknown}
              onClick={() => begin(selected === f.fileId ? null : f.fileId)}
            >
              {selected === f.fileId ? 'Close' : 'Correct item'}
            </button>
          ) : null}
        </div>
      ))}
      {file ? (
        <form className="file-binding-step" onSubmit={prepare} aria-label="Choose the correct item">
          <p>
            <ArrowRightLeft size={15} aria-hidden="true" /> Correcting{' '}
            <strong>{file.displayName}</strong>, now shown as {bindingItemLabel(file.current)}.
          </p>
          <TargetPicker
            file={file}
            choice={choice}
            disabled={busy !== null || unknown}
            onChoose={setChoice}
          />
          <label>
            Reason (optional)
            <input
              name="file-binding-note"
              maxLength={LIMITS.noteLength}
              value={note}
              disabled={busy !== null || unknown}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <div className="inbox-actions">
            <button
              className="button secondary compact"
              disabled={!ready || busy !== null || unknown}
            >
              {busy === 'preview' ? 'Preparing review…' : 'Review correction'}
            </button>
            <button
              type="button"
              className="button secondary compact"
              disabled={busy !== null || unknown}
              onClick={() => begin(null)}
            >
              Keep current binding
            </button>
          </div>
        </form>
      ) : null}
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {review ? (
        <BindingReview
          review={review}
          acknowledged={acknowledged}
          busy={busy !== null}
          confirming={busy === 'confirm'}
          reloading={busy === 'reload'}
          unknown={unknown}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm(review)}
          onReload={() => void reloadAfterUnknown()}
          // An unconfirmed outcome stays visible until the exact retry or a reload.
          onKeep={busy === 'confirm' || unknown ? () => {} : keep}
        />
      ) : null}
    </>
  )
}

function ReceiptNotice({ outcome }: { outcome: Extract<Outcome, { kind: 'done' }> }) {
  const { receipt } = outcome,
    now = receipt.current.item
  const moved = !!now && now.titleId !== outcome.titleId
  return (
    <div role="status" className="file-binding-receipt">
      <p>
        {receipt.replayed
          ? 'This review had already been confirmed; nothing changed now.'
          : 'Correction saved.'}{' '}
        {receipt.current.superseded
          ? `A later correction changed this file again; it is now shown as ${bindingItemLabel(now)}.`
          : `The file is now shown as ${bindingItemLabel(now)}.`}
        {moved ? ' It no longer appears on this title.' : ''}
      </p>
      {moved && now ? (
        <Link to="/title/$id" params={{ id: now.titleId }} className="button secondary compact">
          Open {now.titleName}
        </Link>
      ) : null}
    </div>
  )
}

function TargetPicker({
  file,
  choice,
  disabled,
  onChoose,
}: {
  file: FileBindingFile
  choice: Choice | null
  disabled: boolean
  onChoose: (choice: Choice | null) => void
}) {
  const [draft, setDraft] = useState('')
  const [query, setQuery] = useState('')
  return (
    <fieldset disabled={disabled}>
      <legend>Correct item</legend>
      <div className="inbox-actions">
        <input
          name="file-binding-search"
          aria-label="Search the existing catalogue"
          placeholder="Existing title name"
          maxLength={LIMITS.searchLength}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button
          type="button"
          className="button secondary compact"
          disabled={!draft.trim()}
          onClick={() => {
            onChoose(null)
            setQuery(draft.trim())
          }}
        >
          Search catalogue
        </button>
      </div>
      {query && !choice ? <TargetResults query={query} onChoose={onChoose} /> : null}
      {choice ? (
        <>
          <p>
            Title: <strong>{choice.title.name}</strong>
            {choice.title.year ? ` (${choice.title.year})` : ''} ·{' '}
            {choice.title.kind === 'series' ? 'Series' : 'Film'}{' '}
            <button
              type="button"
              className="button secondary compact"
              onClick={() => onChoose(null)}
            >
              Choose another title
            </button>
          </p>
          {choice.title.kind === 'series' ? (
            <EpisodePicker file={file} choice={choice} onChoose={onChoose} />
          ) : choice.title.id === file.current.titleId ? (
            <p className="form-error">This file is already bound to this film.</p>
          ) : (
            <p className="field-hint">The file will be shown as this film.</p>
          )}
        </>
      ) : null}
    </fieldset>
  )
}

function TargetResults({ query, onChoose }: { query: string; onChoose: (choice: Choice) => void }) {
  const results = useData<{ titles: FileBindingTargetTitle[] }>(
    'file-bindings-targets',
    `${PATH}/targets?q=${encodeURIComponent(query)}`,
  )
  if (results.isPending) return <Loading message="Searching the catalogue…" />
  if (results.error)
    return <ErrorState error={results.error} retry={() => void results.refetch()} />
  if (!results.data.titles.length)
    return (
      <p className="field-hint">
        No existing title matches. Corrections only use titles already in the catalogue; add or
        import the title first.
      </p>
    )
  return (
    <ul aria-label="Matching titles">
      {results.data.titles.map((t) => (
        <li key={t.id}>
          <button
            type="button"
            className="button secondary compact"
            onClick={() => onChoose({ title: t, episodeId: null })}
          >
            Choose {t.name}
            {t.year ? ` (${t.year})` : ''} · {t.kind === 'series' ? 'Series' : 'Film'}
          </button>
        </li>
      ))}
    </ul>
  )
}

function EpisodePicker({
  file,
  choice,
  onChoose,
}: {
  file: FileBindingFile
  choice: Choice
  onChoose: (choice: Choice) => void
}) {
  const target = useData<FileBindingTarget>(
    'file-bindings-target',
    `${PATH}/targets/${encodeURIComponent(choice.title.id)}`,
  )
  if (target.isPending) return <Loading message="Loading known episodes…" />
  if (target.error) return <ErrorState error={target.error} retry={() => void target.refetch()} />
  const seasons = target.data.seasons
  const incomplete = seasons.some((s) => !s.loaded)
  return (
    <div role="radiogroup" aria-label="Exact episode">
      {seasons.every((s) => !s.episodes.length) ? (
        <p className="form-error">
          This series has no known episodes yet. Load its episodes on the series page first.
        </p>
      ) : null}
      {seasons.map((season) => (
        <div key={season.number}>
          <h4>
            {season.name}
            {season.loaded ? '' : ` · ${season.episodes.length} of ${season.episodeCount} known`}
          </h4>
          {season.episodes.map((ep) => {
            const isCurrent = ep.id === file.current.episodeId
            return (
              <label key={ep.id} className="toggle-row">
                <input
                  type="radio"
                  name="file-binding-episode"
                  value={ep.id}
                  disabled={isCurrent}
                  checked={choice.episodeId === ep.id}
                  onChange={() => onChoose({ title: choice.title, episodeId: ep.id })}
                />
                S{ep.season} · E{ep.number} — {ep.name}
                {isCurrent
                  ? ' (current)'
                  : ep.versions
                    ? ` · ${plural(ep.versions, 'version')} already`
                    : ''}
              </label>
            )
          })}
        </div>
      ))}
      {incomplete ? (
        <p className="field-hint">
          Only known episodes are listed. To choose one that is missing, load that season’s episodes
          on the series page first; Lantern does not guess episodes.
        </p>
      ) : null}
    </div>
  )
}

function BindingReview({
  review,
  acknowledged,
  busy,
  confirming,
  reloading,
  unknown,
  onAcknowledge,
  onConfirm,
  onReload,
  onKeep,
}: {
  review: FileBindingPreview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  reloading: boolean
  unknown: boolean
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onReload: () => void
  onKeep: () => void
}) {
  const { effects: e } = review
  const keepCurrent = useRef<HTMLButtonElement>(null)
  return (
    <Modal title="Review file correction" onClose={onKeep} initialFocusRef={keepCurrent}>
      <p>
        <strong>{review.file.displayName}</strong> · {facts(review.file)}
      </p>
      <ul aria-label="Binding change">
        <li>Now: {bindingItemLabel(review.from)}</li>
        <li>After: {bindingItemLabel(review.to)}</li>
      </ul>
      <ul aria-label="Correction effects">
        <li>
          {review.from.kind === review.to.kind && review.from.titleId === review.to.titleId
            ? 'Current episode'
            : 'Current item'}
          : {plural(e.source.versionsBefore, 'version')} → {e.source.versionsAfter}
          {e.source.itemUnavailableAfter ? '; it becomes unavailable' : ''}
          {e.source.defaultChanges ? '; another version becomes its default' : ''}
          {e.source.titleUnavailableAfter ? '. The whole title will have no playable file' : ''}.
        </li>
        <li>
          Corrected item: {plural(e.target.versionsBefore, 'version')} → {e.target.versionsAfter}
          {e.target.becomesDefault
            ? '; this file becomes its default version'
            : '; this file is added as another version'}
          .
        </li>
        {e.source.activeRequests || e.target.activeRequests ? (
          <li>
            Request readiness is recalculated from the files each title has:{' '}
            {plural(e.source.activeRequests, 'active request')} for the current title,{' '}
            {plural(e.target.activeRequests, 'active request')} for the corrected title.
          </li>
        ) : null}
      </ul>
      {e.source.activeRequests ? (
        <p className="field-hint">
          Requests for the current title stay active. If acquisition automation is enabled, it may
          look for replacement media when this correction leaves requested content unavailable.
        </p>
      ) : null}
      <p>
        Kept unchanged: the file and its location,{' '}
        {plural(e.retained.sidecarSubtitles, 'sidecar subtitle')}
        {e.retained.label ? `, its version label “${e.retained.label}”` : ''}, every profile’s
        progress and viewing history (which stay with the current item, never copied to the
        corrected one), requests, lists and favourites, both catalogue entries
        {e.retained.episodeSourceEvidence || e.retained.downloadImports
          ? ', and the original import/numbering record as history'
          : ''}
        . Remembered version choices and positions for this file stay with the current item; the
        corrected item starts without them. Open players for this file stop and must be reopened.
      </p>
      {e.retained.label ? (
        <p className="field-hint">
          Review the version label on the corrected title afterwards if it no longer fits.
        </p>
      ) : null}
      {review.note ? <p className="field-hint">Reason: {review.note}</p> : null}
      <p className="field-hint">
        Future library scans keep this correction. This review expires at {local(review.expiresAt)}.
      </p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        I checked this is the right file and item.
      </label>
      {unknown ? (
        <div role="alert">
          <p>
            Lantern did not confirm whether the correction was saved. Confirming this same review
            again is safe; it is applied at most once. Or reload to see each file as stored now.
          </p>
          <button
            type="button"
            className="button secondary compact"
            disabled={busy}
            onClick={onReload}
          >
            {reloading ? 'Reloading…' : 'Reload file bindings'}
          </button>
        </div>
      ) : null}
      <div className="inbox-actions">
        {unknown ? null : (
          <button
            type="button"
            className="button primary compact"
            disabled={confirming}
            onClick={onKeep}
            ref={keepCurrent}
          >
            Keep current binding
          </button>
        )}
        <button
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || busy}
          onClick={onConfirm}
        >
          {confirming
            ? 'Confirming…'
            : unknown
              ? 'Confirm this review again'
              : 'Confirm correction'}
        </button>
      </div>
    </Modal>
  )
}
