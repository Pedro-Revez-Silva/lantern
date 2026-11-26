/**
 * Administrator panel for reviewed conversion of an ALREADY CATALOGUED whole
 * episode file into two to eight reviewed ranges
 * (docs/existing-file-range-conversion.md). Browse a configured series/mixed
 * library folder by folder, choose a catalogued file, see its current binding
 * and retained provenance, choose each range's existing episode explicitly
 * (nothing is preselected or inferred) and enter its source times, then review
 * the exact frames, the old and new binding and every consequence before an
 * explicit, acknowledged confirmation.
 *
 * Typing, adding and removing rows never write. A refused step keeps the
 * draft. While a confirmation is pending or its outcome is unknown the review
 * cannot be closed by its X button, Escape or the backdrop, and the operator
 * can confirm the SAME review again safely (it is applied at most once). Late
 * answers after unmount, a profile change or an abandoned step are ignored.
 */
import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { FileCog, Folder, FolderUp } from 'lucide-react'
import { ApiError, useApp } from '../lib/client'
import type { Title } from '../lib/types'
import {
  COMBINED_LIMITS,
  SEGMENT_MODE_REASON,
  SEGMENT_PGS_NOTICE,
  parseClock,
  preciseClock,
  type CombinedDirectoryPage,
  type CombinedLibrary,
} from '../lib/combined-episodes'
import {
  CONVERSION_TEXT,
  type CombinedConversionBinding,
  type CombinedConversionFacts,
  type CombinedConversionPreview,
  type CombinedConversionReceipt,
  type CombinedConversionRetained,
} from '../lib/combined-conversion'
import { SourceLayout } from './combined-episodes'
import { Modal } from './ui'

const PATH = 'manage/combined-episodes'
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const local = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
const { minRanges: MIN_RANGES, maxRanges: MAX_RANGES } = COMBINED_LIMITS
type RangeDraft = { key: number; episodeId: string; start: string; end: string }
const emptyRows = (): RangeDraft[] =>
  Array.from({ length: MIN_RANGES }, (_, i) => ({ key: i + 1, episodeId: '', start: '', end: '' }))
const episodeText = (b: CombinedConversionBinding | null) =>
  b
    ? `S${b.season} E${b.number} · ${b.episodeName} of ${b.titleName}`
    : 'a catalogued whole episode'
const confirmLabel = (count: number) =>
  count === 2 ? 'Convert into both ranges' : `Convert into all ${count} ranges`

function Retained({ retained }: { retained: CombinedConversionRetained }) {
  return (
    <ul aria-label="Kept unchanged">
      <li>
        {retained.observations} catalogue observation{retained.observations === 1 ? '' : 's'}
        {retained.scanned ? ' and its library scan record' : ''}
      </li>
      <li>
        {retained.corrections} binding correction{retained.corrections === 1 ? '' : 's'} ·{' '}
        {retained.numbering} numbering or import proof record{retained.numbering === 1 ? '' : 's'}
        {retained.downloads ? ` · ${retained.downloads} download record(s)` : ''}
      </li>
      <li>
        {retained.sidecars} sidecar caption file{retained.sidecars === 1 ? '' : 's'} · version
        label: {retained.label ?? 'none'}
      </li>
    </ul>
  )
}

export function CatalogueConversion({
  title,
  reload,
}: {
  title: Title
  reload: () => Promise<void>
}) {
  const app = useApp(),
    client = useQueryClient()
  const [libraries, setLibraries] = useState<CombinedLibrary[] | null>(null)
  const [page, setPage] = useState<CombinedDirectoryPage | null>(null)
  const [folder, setFolder] = useState<string | null>(null)
  const [facts, setFacts] = useState<CombinedConversionFacts | null>(null)
  const rowKeys = useRef(MIN_RANGES)
  const [ranges, setRanges] = useState<RangeDraft[]>(emptyRows)
  const focusRow = useRef<number | null>(null)
  const [evidence, setEvidence] = useState('')
  const [review, setReview] = useState<CombinedConversionPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<CombinedConversionReceipt | null>(null)
  const mounted = useRef(true),
    step = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const run = async <T,>(label: string, work: () => Promise<T>, apply: (value: T) => void) => {
    const token = ++step.current
    setBusy(label)
    setError('')
    try {
      const value = await work()
      if (mounted.current && token === step.current) apply(value)
    } catch (e) {
      if (mounted.current && token === step.current) setError((e as Error).message)
    } finally {
      if (mounted.current && token === step.current) setBusy(null)
    }
  }
  const browse = (token: string, cursor?: string) =>
    run(
      'browse',
      () =>
        app.request<CombinedDirectoryPage>(
          `${PATH}/directories/${token}${cursor ? `?${new URLSearchParams({ cursor })}` : ''}`,
        ),
      (value) => {
        setPage(value)
        setFolder(token)
        setFacts(null)
      },
    )
  const parsed = ranges.map((r) => ({
    episodeId: r.episodeId,
    start: parseClock(r.start),
    end: parseClock(r.end),
  }))
  const chosen = parsed.map((r) => r.episodeId).filter(Boolean)
  const duplicate = new Set(chosen).size !== chosen.length
  const ready =
    !!facts &&
    ranges.length >= MIN_RANGES &&
    ranges.length <= MAX_RANGES &&
    parsed.every((r) => r.episodeId && r.start !== null && r.end !== null) &&
    !duplicate
  const edit = (key: number, patch: Partial<Omit<RangeDraft, 'key'>>) =>
    setRanges((all) => all.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  const addRange = () => {
    if (ranges.length >= MAX_RANGES) return
    const row = { key: ++rowKeys.current, episodeId: '', start: '', end: '' }
    focusRow.current = row.key
    setRanges((all) => (all.length >= MAX_RANGES ? all : [...all, row]))
  }
  const removeRange = (key: number) => {
    if (ranges.length <= MIN_RANGES) return
    focusRow.current = -1
    setRanges((all) => (all.length <= MIN_RANGES ? all : all.filter((r) => r.key !== key)))
  }
  const keep = () => {
    if (busy === 'confirm' || unknown) return
    const id = review?.id
    step.current++
    setReview(null)
    setAcknowledged(false)
    if (id)
      void app
        .request(`${PATH}/conversions/${id}/cancel`, { method: 'POST', body: '{}' })
        .catch(() => {})
  }
  const confirm = async () => {
    if (!review || !acknowledged) return
    const token = ++step.current
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<CombinedConversionReceipt>(
        `${PATH}/conversions/${review.id}/confirm`,
        {
          method: 'POST',
          body: JSON.stringify({ digest: review.digest, acknowledge: true }),
        },
      )
      if (!mounted.current || token !== step.current) return
      setUnknown(false)
      setReview(null)
      setAcknowledged(false)
      setFacts(null)
      setPage(null)
      setRanges(
        Array.from({ length: MIN_RANGES }, () => ({
          key: ++rowKeys.current,
          episodeId: '',
          start: '',
          end: '',
        })),
      )
      setEvidence('')
      setDone(receipt)
      await reload().catch(() => {})
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
    } catch (e) {
      if (!mounted.current || token !== step.current) return
      if (uncertain(e)) {
        setUnknown(true)
        setError(
          'Lantern did not confirm whether this file was converted. Confirming this same review again is safe; it is applied at most once.',
        )
      } else {
        // Definitive refusal: nothing was converted. The draft stays for a new review.
        setUnknown(false)
        setReview(null)
        setAcknowledged(false)
        setError((e as Error).message)
        await reload().catch(() => {})
      }
    } finally {
      if (mounted.current && token === step.current) setBusy(null)
    }
  }
  const inspect = (token: string) =>
    run(
      'inspect',
      () => app.request<CombinedConversionFacts>(`${PATH}/conversions/${token}`),
      (value) => {
        setFacts(value)
        setDone(null)
      },
    )

  return (
    <div className="combined-episodes-conversion" aria-labelledby="combined-conversion-heading">
      <h3 id="combined-conversion-heading">Convert a catalogued episode file</h3>
      <p className="field-hint">
        For a file Lantern already catalogued as one whole episode that really holds {MIN_RANGES} to{' '}
        {MAX_RANGES} episodes. Only possible while nobody has watched the file’s current episode or
        any episode you choose. The file keeps its catalogue entry and every recorded provenance;
        only its binding changes.
      </p>
      {done ? (
        <p role="status">
          Converted into {done.segments.length} reviewed ranges
          {done.replayed ? ' (already saved)' : ''}. It was {episodeText(done.before)}; each episode
          now plays only its own range, in Auto.
          {done.available ? '' : ' The file is not available right now.'}
        </p>
      ) : null}
      {error && !review ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {!libraries ? (
        <button
          type="button"
          className="button secondary compact"
          disabled={busy !== null}
          onClick={() =>
            run(
              'libraries',
              () => app.request<{ libraries: CombinedLibrary[] }>(`${PATH}/libraries`),
              (value) => setLibraries(value.libraries),
            )
          }
        >
          <FileCog size={16} /> Convert a catalogued file
        </button>
      ) : !page ? (
        <div role="group" aria-label="Choose a library to convert from">
          {libraries.length ? null : (
            <p className="field-hint">No online series or mixed library is configured.</p>
          )}
          {libraries.map((l) => (
            <button
              key={l.id}
              type="button"
              className="button secondary compact"
              disabled={busy !== null}
              onClick={() => browse(l.root)}
            >
              <Folder size={16} /> {l.name}
            </button>
          ))}
        </div>
      ) : !facts ? (
        <div role="group" aria-label="Browse catalogued files">
          <p>
            {page.library.name}
            {page.folder ? ` / ${page.folder}` : ''}
          </p>
          {page.parent ? (
            <button
              type="button"
              className="text-button"
              disabled={busy !== null}
              onClick={() => browse(page.parent!)}
            >
              <FolderUp size={16} /> Up one folder
            </button>
          ) : null}
          <ul aria-label="Catalogued files">
            {page.entries.map((entry) => (
              <li key={`${entry.kind}:${entry.name}`}>
                {entry.kind === 'directory' ? (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy !== null}
                    onClick={() => browse(entry.token)}
                  >
                    <Folder size={15} /> {entry.name}
                  </button>
                ) : entry.conversionToken ? (
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`Review conversion of ${entry.name}`}
                    disabled={busy !== null}
                    onClick={() => inspect(entry.conversionToken!)}
                  >
                    {entry.name} · catalogued
                  </button>
                ) : (
                  <span className="muted">
                    {entry.name} ·{' '}
                    {entry.status === 'candidate'
                      ? 'not catalogued (use Register a multi-episode file)'
                      : entry.reason}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {page.next && folder ? (
            <button
              type="button"
              className="text-button"
              disabled={busy !== null}
              onClick={() => browse(folder, page.next!)}
            >
              More in this folder
            </button>
          ) : null}
          {busy === 'inspect' ? (
            <p role="status">Checking eligibility and inspecting every frame of this file…</p>
          ) : null}
        </div>
      ) : (
        <form
          aria-label="Conversion ranges"
          onSubmit={(event) => {
            event.preventDefault()
            if (!ready || busy !== null) return
            void run(
              'preview',
              () =>
                app.request<CombinedConversionPreview>(`${PATH}/conversions`, {
                  method: 'POST',
                  body: JSON.stringify({
                    candidateId: facts.candidateId,
                    titleId: title.id,
                    ranges: parsed.map((r) => ({
                      episodeId: r.episodeId,
                      start: r.start,
                      end: r.end,
                    })),
                    evidence: evidence.trim() || null,
                  }),
                }),
              (value) => {
                setReview(value)
                setAcknowledged(false)
                setUnknown(false)
              },
            )
          }}
        >
          <p>
            <strong>{facts.name}</strong> · {preciseClock(facts.duration)} · {facts.frameRate} ·{' '}
            {facts.width}×{facts.height} · {facts.audio.length} audio · {facts.textCaptions} text
            and {facts.sidecarCaptions} sidecar captions
            {facts.bitmapCaptions ? ` · ${facts.bitmapCaptions} bitmap (not shown)` : ''}
          </p>
          <p>
            Currently catalogued as <strong>{episodeText(facts.binding)}</strong> (one whole
            episode).
          </p>
          <Retained retained={facts.retained} />
          <p className="field-hint">
            Choose each range’s episode of {title.name} and enter its start and end on this file’s
            own clock (seconds, m:ss.fff or h:mm:ss.fff; the end is exclusive), in source order. The
            file’s current episode is not chosen for you.
          </p>
          {ranges.map((range, i) => (
            <fieldset key={range.key}>
              <legend>Range {i + 1}</legend>
              <label>
                Episode
                <select
                  ref={(element) => {
                    if (element && focusRow.current === range.key) {
                      focusRow.current = null
                      element.focus()
                    }
                  }}
                  value={range.episodeId}
                  disabled={busy !== null}
                  aria-invalid={
                    range.episodeId !== '' &&
                    chosen.filter((value) => value === range.episodeId).length > 1
                  }
                  onChange={(e) => edit(range.key, { episodeId: e.target.value })}
                >
                  <option value="">Choose an episode</option>
                  {title.episodes.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      S{ep.season} E{ep.number} · {ep.name}
                    </option>
                  ))}
                </select>
              </label>
              {(['start', 'end'] as const).map((edge) => (
                <label key={edge}>
                  {edge === 'start' ? 'Starts at' : 'Ends before'}
                  <input
                    type="text"
                    inputMode="decimal"
                    value={range[edge]}
                    disabled={busy !== null}
                    aria-invalid={range[edge] !== '' && parseClock(range[edge]) === null}
                    onChange={(e) => edit(range.key, { [edge]: e.target.value })}
                  />
                </label>
              ))}
              <button
                type="button"
                className="text-button"
                aria-label={`Remove range ${i + 1}`}
                disabled={busy !== null || ranges.length <= MIN_RANGES}
                onClick={() => removeRange(range.key)}
              >
                Remove
              </button>
            </fieldset>
          ))}
          <p className="field-hint" aria-live="polite">
            {ranges.length} of {MAX_RANGES} ranges
            {duplicate ? '. Each range needs a different episode.' : ''}
          </p>
          <button
            ref={(element) => {
              if (element && focusRow.current === -1 && !element.disabled) {
                focusRow.current = null
                element.focus()
              }
            }}
            type="button"
            className="button secondary compact"
            disabled={busy !== null || ranges.length >= MAX_RANGES}
            onClick={addRange}
          >
            Add a range
          </button>
          <label>
            How the boundaries were checked (optional)
            <input
              type="text"
              value={evidence}
              maxLength={COMBINED_LIMITS.evidenceLength}
              disabled={busy !== null}
              onChange={(e) => setEvidence(e.target.value)}
            />
          </label>
          <div className="inbox-actions">
            <button
              type="button"
              className="button secondary compact"
              disabled={busy !== null}
              onClick={() => {
                step.current++
                setFacts(null)
              }}
            >
              Choose another file
            </button>
            <button
              type="submit"
              className="button primary compact"
              disabled={!ready || busy !== null}
            >
              {busy === 'preview' ? 'Checking exact frames…' : 'Review conversion'}
            </button>
          </div>
        </form>
      )}
      {review ? (
        <ConversionReview
          review={review}
          acknowledged={acknowledged}
          busy={busy !== null}
          confirming={busy === 'confirm'}
          unknown={unknown}
          error={error}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm()}
          onKeep={keep}
        />
      ) : null}
    </div>
  )
}

function ConversionReview({
  review,
  acknowledged,
  busy,
  confirming,
  unknown,
  error,
  onAcknowledge,
  onConfirm,
  onKeep,
}: {
  review: CombinedConversionPreview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  unknown: boolean
  error: string
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onKeep: () => void
}) {
  const keepButton = useRef<HTMLButtonElement>(null)
  const { conversion } = review
  return (
    <Modal
      title="Review conversion to episode ranges"
      onClose={onKeep}
      dismissible={!confirming && !unknown}
      initialFocusRef={keepButton}
      wide
    >
      <p>
        <strong>{review.candidate.name}</strong> in {review.candidate.libraryName} ·{' '}
        {review.candidate.frameRate} · {review.candidate.frames} frames
      </p>
      <dl aria-label="Binding change">
        <dt>Now</dt>
        <dd>{episodeText(conversion.before)}: one whole episode</dd>
        <dt>After conversion</dt>
        <dd>
          {conversion.after.titleName}: {review.ranges.length} reviewed ranges, never a whole
          episode
          {conversion.formerChosen
            ? ''
            : `. S${conversion.before.season} E${conversion.before.number} is not one of them and loses this file.`}
        </dd>
      </dl>
      <ol aria-label="Reviewed ranges">
        {review.ranges.map((r) => (
          <li key={r.ordinal}>
            Range {r.ordinal}:{' '}
            <strong>
              S{r.season} E{r.number} · {r.name}
            </strong>
            : requested {preciseClock(r.requested.start)}–{preciseClock(r.requested.end)}; exact
            frames {r.effective.firstFrame}–{r.effective.endFrame - 1} ={' '}
            {preciseClock(r.effective.start)}–{preciseClock(r.effective.end)} · plays for{' '}
            {preciseClock(r.duration)}
          </li>
        ))}
      </ol>
      <SourceLayout review={review} />
      <Retained retained={conversion.retained} />
      <ul aria-label="Conversion effects">
        {CONVERSION_TEXT.consequences.map((line) => (
          <li key={line}>{line}</li>
        ))}
        <li>{SEGMENT_MODE_REASON}</li>
        <li>
          Captions: {review.captions.text} embedded text and {review.captions.sidecars} sidecar
          tracks are clipped to each episode.
          {review.captions.bitmap ? ` ${SEGMENT_PGS_NOTICE}` : ''}
        </li>
      </ul>
      {review.evidence ? <p className="field-hint">Checked by: {review.evidence}</p> : null}
      <p className="field-hint">This review expires at {local(review.expiresAt)}.</p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        I checked this file holds these episodes at these boundaries, and that converting it is
        permanent.
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="inbox-actions">
        {unknown ? null : (
          <button
            ref={keepButton}
            type="button"
            className="button primary compact"
            disabled={confirming}
            onClick={onKeep}
          >
            Keep as it is
          </button>
        )}
        <button
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || busy}
          onClick={onConfirm}
        >
          {confirming
            ? 'Converting…'
            : unknown
              ? 'Confirm this conversion again'
              : confirmLabel(review.ranges.length)}
        </button>
      </div>
    </Modal>
  )
}
