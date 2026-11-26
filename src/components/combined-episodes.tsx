/**
 * Administrator panel for reviewed multi-episode ranges
 * (docs/combined-episode-segments.md): browse one configured series/mixed
 * library folder by folder, choose a previously uncatalogued video file, add
 * two to eight ranges, choose each range's existing episode explicitly
 * (nothing is preselected or inferred) and enter its source times, then
 * review every exact frame range and every unplayed part and confirm.
 * Typing, adding and removing rows never write; only the explicit buttons send
 * requests. While a confirmation is pending or its outcome is unknown the
 * review cannot be closed, so the operator can always confirm the same review
 * again safely.
 */
import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Folder, FolderUp, Layers } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import type { Title } from '../lib/types'
import {
  COMBINED_LIMITS,
  SEGMENT_MODE_REASON,
  SEGMENT_PGS_NOTICE,
  UNAVAILABLE_TEXT,
  parseClock,
  preciseClock,
  type CombinedCandidateFacts,
  type CombinedDirectoryPage,
  type CombinedLibrary,
  type CombinedPreview,
  type CombinedReceipt,
  type CombinedTitleRegistrations,
} from '../lib/combined-episodes'
import { ErrorState, Loading, Modal } from './ui'
import { CatalogueConversion } from './combined-conversion'

const PATH = 'manage/combined-episodes'
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
const bytes = (value: number) =>
  value >= 1e9 ? `${(value / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(value / 1e6))} MB`
const local = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
/** One editable row. `key` is a stable identity, so removing a row keeps every other row's choices. */
type RangeDraft = { key: number; episodeId: string; start: string; end: string }
const { minRanges: MIN_RANGES, maxRanges: MAX_RANGES } = COMBINED_LIMITS
const initialRows = (): RangeDraft[] =>
  Array.from({ length: MIN_RANGES }, (_, i) => ({ key: i + 1, episodeId: '', start: '', end: '' }))
/** Confirm wording: both for two, all n otherwise. */
const registerLabel = (count: number) =>
  count === 2 ? 'Register both ranges' : `Register all ${count} ranges`

export function CombinedEpisodes({ title }: { title: Title }) {
  const registrations = useData<CombinedTitleRegistrations>(
    'combined-episodes',
    `${PATH}/titles/${encodeURIComponent(title.id)}`,
  )
  return (
    <section className="settings-section" aria-labelledby="combined-episodes-heading">
      <div className="page-heading">
        <h2 id="combined-episodes-heading">Reviewed multi-episode files</h2>
        <p>
          Register one file that holds {MIN_RANGES} to {MAX_RANGES} episodes of this series as
          exact, reviewed ranges, one per episode. Lantern never guesses episodes or boundaries from
          the filename. The file is never played whole and its bytes are not changed.
        </p>
      </div>
      {registrations.isPending ? (
        <Loading message="Loading registrations…" />
      ) : !registrations.data ? (
        <ErrorState error={registrations.error!} retry={() => void registrations.refetch()} />
      ) : (
        <>
          <RegistrationList data={registrations.data} />
          {title.kind === 'series' ? (
            <>
              <Registration
                title={title}
                reload={async () => {
                  const latest = await registrations.refetch()
                  if (latest.error) throw latest.error
                }}
              />
              <CatalogueConversion
                title={title}
                reload={async () => {
                  const latest = await registrations.refetch()
                  if (latest.error) throw latest.error
                }}
              />
            </>
          ) : null}
        </>
      )}
    </section>
  )
}

function RegistrationList({ data }: { data: CombinedTitleRegistrations }) {
  if (!data.registrations.length)
    return <p className="field-hint">No combined files are registered for this title.</p>
  return (
    <ul aria-label="Registered combined files">
      {data.registrations.map((r) => (
        <li key={r.setId}>
          <strong>{r.name}</strong> ·{' '}
          {r.available ? 'Available' : r.unavailable ? UNAVAILABLE_TEXT[r.unavailable] : null}
          <ul>
            {r.segments.map((s) => (
              <li key={s.segmentId}>
                S{s.season} E{s.number} · {s.name}: {preciseClock(s.start)}–{preciseClock(s.end)} (
                {preciseClock(s.duration)})
              </li>
            ))}
          </ul>
          {r.conversion ? (
            <span className="field-hint">
              Converted from a catalogued whole episode
              {r.conversion.from.season != null
                ? ` (S${r.conversion.from.season} E${r.conversion.from.number} · ${r.conversion.from.name} of ${r.conversion.from.titleName})`
                : ''}
              ; its catalogue entry and provenance were kept.{' '}
            </span>
          ) : null}
          <span className="field-hint">
            Reviewed {new Date(r.at).toLocaleString()}
            {r.actorName ? ` by ${r.actorName}` : ''}. Registrations are permanent and cannot be
            edited.
          </span>
        </li>
      ))}
    </ul>
  )
}

function Registration({ title, reload }: { title: Title; reload: () => Promise<void> }) {
  const app = useApp(),
    client = useQueryClient()
  const [libraries, setLibraries] = useState<CombinedLibrary[] | null>(null)
  const [page, setPage] = useState<CombinedDirectoryPage | null>(null)
  const [folder, setFolder] = useState<string | null>(null)
  const [facts, setFacts] = useState<CombinedCandidateFacts | null>(null)
  // Initial rows have keys 1..MIN_RANGES; later rows (created in event
  // handlers only) continue from there.
  const rowKeys = useRef(MIN_RANGES)
  const emptyRange = (): RangeDraft => ({
    key: ++rowKeys.current,
    episodeId: '',
    start: '',
    end: '',
  })
  const [ranges, setRanges] = useState<RangeDraft[]>(initialRows)
  // Focus follows an added row's episode choice, or the Add button after a
  // removal (-1). Applied by the elements' ref callbacks once React commits.
  const focusRow = useRef<number | null>(null)
  const [evidence, setEvidence] = useState('')
  const [review, setReview] = useState<CombinedPreview | null>(null)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<CombinedReceipt | null>(null)
  // Late answers after unmount, a profile change or an abandoned step are ignored.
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
    const row = emptyRange()
    focusRow.current = row.key
    setRanges((all) => (all.length >= MAX_RANGES ? all : [...all, row]))
  }
  const removeRange = (key: number) => {
    if (ranges.length <= MIN_RANGES) return
    focusRow.current = -1
    setRanges((all) => (all.length <= MIN_RANGES ? all : all.filter((r) => r.key !== key)))
  }
  const keepUnregistered = () => {
    if (busy === 'confirm' || unknown) return
    const id = review?.id
    step.current++
    setReview(null)
    setAcknowledged(false)
    if (id)
      void app
        .request(`${PATH}/previews/${id}/cancel`, { method: 'POST', body: '{}' })
        .catch(() => {})
  }
  const confirm = async () => {
    if (!review) return
    const token = ++step.current
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<CombinedReceipt>(`${PATH}/previews/${review.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ digest: review.digest, acknowledge: true }),
      })
      if (!mounted.current || token !== step.current) return
      setUnknown(false)
      setReview(null)
      setAcknowledged(false)
      setFacts(null)
      setRanges(Array.from({ length: MIN_RANGES }, emptyRange))
      setDone(receipt)
      await reload().catch(() => {})
      await client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
    } catch (e) {
      if (!mounted.current || token !== step.current) return
      if (uncertain(e)) {
        // The reply was lost: the same review can be confirmed again safely.
        setUnknown(true)
        setError(
          'Lantern did not confirm whether these ranges were registered. Confirming this same review again is safe; it is applied at most once.',
        )
      } else {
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
  return (
    <div className="combined-episodes-registration">
      {done ? (
        <p role="status">
          Registered {done.segments.length} reviewed ranges{done.replayed ? ' (already saved)' : ''}
          . Each episode now plays only its own range of this file, in Auto.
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
          <Layers size={16} /> Register a multi-episode file
        </button>
      ) : !page ? (
        <div role="group" aria-label="Choose a library">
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
        <div role="group" aria-label="Browse folder">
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
          <ul aria-label="Folder contents">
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
                ) : entry.token ? (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy !== null}
                    onClick={() =>
                      run(
                        'inspect',
                        () =>
                          app.request<CombinedCandidateFacts>(`${PATH}/candidates/${entry.token}`),
                        setFacts,
                      )
                    }
                  >
                    {entry.name} · {bytes(entry.sizeBytes)}
                  </button>
                ) : (
                  <span className="muted">
                    {entry.name} · {entry.reason}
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
          {busy === 'inspect' ? <p role="status">Inspecting every frame of this file…</p> : null}
        </div>
      ) : (
        <form
          aria-label="Reviewed episode ranges"
          onSubmit={(event) => {
            event.preventDefault()
            if (!ready) return
            void run(
              'preview',
              () =>
                app.request<CombinedPreview>(`${PATH}/previews`, {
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
          <p className="field-hint">
            Enter each episode’s start and end on this file’s own clock, as an external player shows
            it (seconds, m:ss.fff or h:mm:ss.fff). The end is exclusive. Enter the ranges in source
            order, earliest first; gaps are allowed, overlaps are not. {MIN_RANGES} to {MAX_RANGES}{' '}
            ranges, one episode each.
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
              maxLength={200}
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
              {busy === 'preview' ? 'Checking exact frames…' : 'Review ranges'}
            </button>
          </div>
        </form>
      )}
      {review ? (
        <RangeReview
          review={review}
          acknowledged={acknowledged}
          busy={busy !== null}
          confirming={busy === 'confirm'}
          unknown={unknown}
          error={error}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm()}
          onKeep={keepUnregistered}
        />
      ) : null}
    </div>
  )
}

function RangeReview({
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
  review: CombinedPreview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  unknown: boolean
  error: string
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onKeep: () => void
}) {
  const cancel = useRef<HTMLButtonElement>(null)
  return (
    <Modal
      title="Review episode ranges"
      onClose={onKeep}
      dismissible={!confirming && !unknown}
      initialFocusRef={cancel}
      wide
    >
      <p>
        <strong>{review.candidate.name}</strong> in {review.candidate.libraryName} ·{' '}
        {review.candidate.frameRate} · {review.candidate.frames} frames
      </p>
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
      <p>
        Not played by any episode:{' '}
        {review.excluded.length
          ? review.excluded.map((x) => `${preciseClock(x.start)}–${preciseClock(x.end)}`).join(', ')
          : 'nothing'}
        .
      </p>
      <SourceLayout review={review} />
      <ul aria-label="Registration effects">
        <li>{SEGMENT_MODE_REASON}</li>
        <li>
          Captions: {review.captions.text} embedded text and {review.captions.sidecars} sidecar
          tracks are clipped to each episode.
          {review.captions.bitmap ? ` ${SEGMENT_PGS_NOTICE}` : ''}
        </li>
        <li>
          Permanent: the ranges and episodes cannot be edited later. A moved, renamed or changed
          file makes all {review.ranges.length} episodes unavailable; it is never re-attested.
        </li>
        <li>
          No episode is created or renumbered, no history is converted, and the file’s bytes and
          sidecars stay unchanged.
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
        I checked these are the right episodes and boundaries.
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="inbox-actions">
        {unknown ? null : (
          <button
            ref={cancel}
            type="button"
            className="button primary compact"
            disabled={confirming}
            onClick={onKeep}
          >
            Keep unregistered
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
              : registerLabel(review.ranges.length)}
        </button>
      </div>
    </Modal>
  )
}

/**
 * The whole file in source order: the head, every range with its exact cut
 * frames, every gap (or the absence of one between adjacent ranges) and the
 * tail, so the reviewer sees exactly what each episode plays and what none
 * does.
 */
export function SourceLayout({ review }: { review: CombinedPreview }) {
  const span = (first: number, end: number, start: number, stop: number) =>
    `frames ${first}–${end - 1} · ${preciseClock(start)}–${preciseClock(stop)}`
  const parts = new Map(review.excluded.map((x) => [`${x.kind}:${x.after ?? 0}`, x]))
  const items: { key: string; text: string }[] = []
  const unplayed = (key: string, where: string) => {
    const x = parts.get(key)
    if (x)
      items.push({
        key,
        text: `Not played (${where}): ${span(x.firstFrame, x.endFrame, x.start, x.end)}`,
      })
  }
  unplayed('head:0', 'before range 1')
  review.ranges.forEach((r, i) => {
    if (i > 0) {
      const before = review.ranges[i - 1]
      if (parts.has(`gap:${before.ordinal}`))
        unplayed(`gap:${before.ordinal}`, `between ranges ${before.ordinal} and ${r.ordinal}`)
      else
        items.push({
          key: `cut:${before.ordinal}`,
          text: `No gap: range ${r.ordinal} starts at frame ${r.effective.firstFrame}, exactly where range ${before.ordinal} ends.`,
        })
    }
    items.push({
      key: `range:${r.ordinal}`,
      text: `Range ${r.ordinal} · S${r.season} E${r.number}: ${span(r.effective.firstFrame, r.effective.endFrame, r.effective.start, r.effective.end)}`,
    })
  })
  unplayed(`tail:${review.ranges.at(-1)?.ordinal ?? 0}`, `after range ${review.ranges.length}`)
  return (
    <ol aria-label="Whole file in source order">
      {items.map((item) => (
        <li key={item.key}>{item.text}</li>
      ))}
    </ol>
  )
}
