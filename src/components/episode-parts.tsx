/**
 * Administrator flow for reviewed multipart episodes (docs/episode-parts.md):
 * choose the episode's own files in an explicit order, map every audio and
 * caption track explicitly per file, review exact facts, then confirm once.
 *
 * Nothing is preselected or inferred. "Keep separate files" is first and has
 * focus. While a confirmation is pending or its outcome is unknown, the review
 * cannot be dismissed; that unknown outcome is remembered for this profile and
 * episode across navigation, and is resolved only by an explicit check or a
 * safe repeat of the same confirmation (applied at most once by the server).
 */
import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Layers, X } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import { preciseClock } from '../lib/combined-episodes'
import {
  PARTS_LIMITS,
  PARTS_MODE_REASON,
  type PartsCandidates,
  type PartsCaptionRef,
  type PartsMemberFacts,
  type PartsReceipt,
  type PartsReview,
  type PartsReviewState,
} from '../lib/episode-parts'
import { Modal } from './ui'

const PATH = 'manage/episode-parts'
/** No answer, or a server failure: the confirmation may or may not have applied. */
const uncertain = (error: unknown) => !(error instanceof ApiError) || error.status >= 500
/**
 * Unknown confirmation outcomes by profile and episode. Module scope survives
 * navigation and a profile round trip within this app visit; it is cleared
 * only by an explicit check or a definitive answer.
 */
const unresolved = new Map<string, PartsReview>()
export const unresolvedPartsOutcomes = unresolved

type Inspection = {
  members: PartsMemberFacts[]
  duration: number | null
  normalization: string[]
  refusal: string | null
}
type CaptionDraft = { key: number; kind: 'text' | 'bitmap'; members: string[] }
type AudioDraft = { key: number; members: string[] }

const encodeRef = (ref: PartsCaptionRef) =>
  ref.kind === 'sidecar' ? `sidecar:${ref.id}` : `${ref.kind}:${ref.index}`
function decodeRef(value: string): PartsCaptionRef | null {
  if (!value || value === 'none') return null
  const [kind, rest] = [value.slice(0, value.indexOf(':')), value.slice(value.indexOf(':') + 1)]
  if (kind === 'sidecar') return { kind: 'sidecar', id: rest }
  return { kind: kind as 'text' | 'bitmap', index: Number(rest) }
}
const fileName = (m: { catalogueOrder: number; label: string | null }) =>
  m.label ? `${m.label} (file ${m.catalogueOrder})` : `Catalogue file ${m.catalogueOrder}`

export function EpisodePartsManager({
  titleId,
  episodeId,
}: {
  titleId: string
  episodeId: string
}) {
  const app = useApp(),
    client = useQueryClient()
  const outcomeKey = `${app.profile?.id ?? ''}:${episodeId}`
  const list = useData<PartsCandidates>(
    'episode-parts',
    `${PATH}?title=${encodeURIComponent(titleId)}&episode=${encodeURIComponent(episodeId)}`,
  )
  const [order, setOrder] = useState<string[]>([])
  const [inspection, setInspection] = useState<Inspection | null>(null)
  const [audio, setAudio] = useState<AudioDraft[]>([])
  const [captions, setCaptions] = useState<CaptionDraft[]>([])
  const [draft, setReview] = useState<PartsReview | null>(null)
  const [unsure, setUnknown] = useState(false)
  const [acknowledged, setAcknowledged] = useState(false)
  const [busy, setBusy] = useState<'inspect' | 'review' | 'confirm' | 'check' | null>(null)
  const [error, setError] = useState('')
  const [done, setDone] = useState<PartsReceipt | null>(null)
  const mounted = useRef(true),
    step = useRef(0),
    rows = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Derived every render (the profile may load after mounting): an outcome
  // remembered for this profile and episode is shown until explicitly resolved.
  const remembered = app.profile ? (unresolved.get(outcomeKey) ?? null) : null
  const review = draft ?? remembered
  const unknown = unsure || (!draft && !!remembered)
  const reload = () => client.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
  const resetDraft = () => {
    setOrder([])
    setInspection(null)
    setAudio([])
    setCaptions([])
  }
  const changeOrder = (next: string[]) => {
    // A changed order or membership invalidates inspected facts and mappings.
    setOrder(next)
    setInspection(null)
    setAudio([])
    setCaptions([])
  }
  const inspect = async () => {
    const token = ++step.current
    setBusy('inspect')
    setError('')
    try {
      const value = await app.request<Inspection>(`${PATH}/inspect`, {
        method: 'POST',
        body: JSON.stringify({ titleId, episodeId, fileIds: order }),
      })
      if (!mounted.current || token !== step.current) return
      setInspection(value)
    } catch (e) {
      if (mounted.current && token === step.current) setError((e as Error).message)
    } finally {
      if (mounted.current && token === step.current) setBusy(null)
    }
  }
  const mappingComplete =
    !!inspection &&
    audio.every(
      (a) => a.members.every((m) => m !== '') && a.members.some((m) => m !== 'silence'),
    ) &&
    captions.every((c) => c.members.every((m) => m !== '') && c.members.some((m) => m !== 'none'))
  const submitReview = async () => {
    if (!inspection || !mappingComplete) return
    const token = ++step.current
    setBusy('review')
    setError('')
    try {
      const value = await app.request<PartsReview>(`${PATH}/reviews`, {
        method: 'POST',
        body: JSON.stringify({
          titleId,
          episodeId,
          fileIds: order,
          audio: audio.map((a) => ({
            members: a.members.map((m) => (m === 'silence' ? null : Number(m))),
          })),
          captions: captions.map((c) => ({ members: c.members.map(decodeRef) })),
        }),
      })
      if (!mounted.current || token !== step.current) return
      setAcknowledged(false)
      setReview(value)
    } catch (e) {
      if (mounted.current && token === step.current) setError((e as Error).message)
    } finally {
      if (mounted.current && token === step.current) setBusy(null)
    }
  }
  const keepSeparate = () => {
    if (busy === 'confirm' || unknown || !review) return
    const id = review.id
    step.current++
    setReview(null)
    setAcknowledged(false)
    void app.request(`${PATH}/reviews/${id}/cancel`, { method: 'POST', body: '{}' }).catch(() => {})
  }
  const finish = (receipt: PartsReceipt) => {
    unresolved.delete(outcomeKey)
    setUnknown(false)
    setReview(null)
    setAcknowledged(false)
    resetDraft()
    setDone(receipt)
    void reload()
  }
  const confirm = async () => {
    if (!review || !acknowledged) return
    const token = ++step.current,
      current = review
    setBusy('confirm')
    setError('')
    try {
      const receipt = await app.request<PartsReceipt>(`${PATH}/reviews/${current.id}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ digest: current.digest, acknowledged: true }),
      })
      if (!mounted.current || token !== step.current) {
        // A reply after leaving still resolves the remembered outcome.
        unresolved.delete(outcomeKey)
        return
      }
      finish(receipt)
    } catch (e) {
      if (uncertain(e)) {
        unresolved.set(outcomeKey, current)
        if (!mounted.current || token !== step.current) return
        setUnknown(true)
        setError(
          'Lantern did not confirm whether these files were joined. Check again, or confirm this same review again: it is applied at most once.',
        )
      } else {
        unresolved.delete(outcomeKey)
        if (!mounted.current || token !== step.current) return
        // Definitive refusal: nothing was joined. The draft stays for a new review.
        setUnknown(false)
        setReview(null)
        setAcknowledged(false)
        setError((e as Error).message)
        void reload()
      }
    } finally {
      if (mounted.current && token === step.current) setBusy(null)
    }
  }
  const check = async () => {
    if (!review) return
    const token = ++step.current,
      current = review
    setBusy('check')
    try {
      const state = await app.request<PartsReviewState>(`${PATH}/reviews/${current.id}`)
      if (!mounted.current || token !== step.current) return
      if (state.state === 'confirmed') finish(state.receipt)
      else if (state.state === 'pending') {
        // Not applied: the same review stays explicitly confirmable.
        unresolved.delete(outcomeKey)
        setReview(current)
        setUnknown(false)
        setError('These files were not joined. You can confirm this review or keep them separate.')
      } else {
        unresolved.delete(outcomeKey)
        setUnknown(false)
        setReview(null)
        setError(
          state.state === 'expired'
            ? 'This review expired. Nothing was joined; review again.'
            : 'This review was cancelled. Nothing was joined.',
        )
        void reload()
      }
    } catch (e) {
      if (mounted.current && token === step.current)
        setError(`The outcome is still unknown. ${(e as Error).message}`)
    } finally {
      if (mounted.current && token === step.current) setBusy(null)
    }
  }

  if (list.isPending && !unknown) return <p role="status">Checking this episode’s files…</p>
  const data = list.data
  const candidates = data?.candidates ?? []
  const byId = new Map(candidates.map((c) => [c.fileId, c]))
  const facts = inspection?.members ?? []
  return (
    <section className="episode-parts" aria-labelledby={`episode-parts-${episodeId}`}>
      <h4 id={`episode-parts-${episodeId}`}>
        <Layers size={15} aria-hidden="true" /> Join files into one episode
      </h4>
      <p className="field-hint">
        For an episode whose story is split across {PARTS_LIMITS.minMembers}–
        {PARTS_LIMITS.maxMembers} separate files. Choose the files in playback order and every audio
        and caption track per file. Only possible while nobody has watched this episode or these
        files. Files keep their catalogue entries; nothing is moved or rewritten.
      </p>
      {list.error && !unknown ? (
        <p role="alert">This episode’s files could not be checked. {list.error.message}</p>
      ) : null}
      {done ? (
        <p role="status">
          Joined {done.count} files into one {preciseClock(done.duration)} episode
          {done.replayed ? ' (already joined)' : ''}.{' '}
          {done.available ? '' : 'It is not available right now: a file changed or is offline.'}
        </p>
      ) : null}
      {data?.registered && !unknown ? (
        <p>
          Plays as one episode joined from {data.registered.count} files ·{' '}
          {preciseClock(data.registered.duration)}
          {data.registered.available ? '' : ' · unavailable: a file changed or is offline'}
        </p>
      ) : null}
      {data?.refusal && !unknown ? <p className="field-hint">{data.refusal}</p> : null}
      {!unknown && data && !data.refusal ? (
        <>
          <ul aria-label="Files of this episode" className="episode-parts-files">
            {candidates.map((c) => (
              <li key={c.fileId}>
                {fileName(c)} · {c.resolution ?? 'unknown size'} · {preciseClock(c.duration)} ·{' '}
                {c.container}
                {c.refusal ? (
                  <span className="field-hint"> — {c.refusal}</span>
                ) : order.includes(c.fileId) ? (
                  <span> — part {order.indexOf(c.fileId) + 1}</span>
                ) : (
                  <button
                    type="button"
                    className="button secondary compact"
                    disabled={order.length >= PARTS_LIMITS.maxMembers || !!busy}
                    onClick={() => changeOrder([...order, c.fileId])}
                  >
                    Add as part {order.length + 1}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {order.length ? (
            <ol aria-label="Playback order">
              {order.map((fileId, i) => {
                const c = byId.get(fileId)
                const name = c ? fileName(c) : 'Unavailable file'
                return (
                  <li key={fileId}>
                    Part {i + 1}: {name}{' '}
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${name} earlier`}
                      disabled={i === 0 || !!busy}
                      onClick={() => {
                        const next = [...order]
                        ;[next[i - 1], next[i]] = [next[i], next[i - 1]]
                        changeOrder(next)
                      }}
                    >
                      <ArrowUp size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Move ${name} later`}
                      disabled={i === order.length - 1 || !!busy}
                      onClick={() => {
                        const next = [...order]
                        ;[next[i + 1], next[i]] = [next[i], next[i + 1]]
                        changeOrder(next)
                      }}
                    >
                      <ArrowDown size={14} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove ${name} from the order`}
                      disabled={!!busy}
                      onClick={() => changeOrder(order.filter((id) => id !== fileId))}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                )
              })}
            </ol>
          ) : null}
          <button
            type="button"
            className="button secondary compact"
            disabled={order.length < PARTS_LIMITS.minMembers || !!busy}
            onClick={() => void inspect()}
          >
            {busy === 'inspect' ? 'Inspecting files…' : 'Inspect these files'}
          </button>
          {inspection ? (
            <MappingEditor
              facts={facts}
              inspection={inspection}
              audio={audio}
              captions={captions}
              disabled={!!busy}
              onAudio={setAudio}
              onCaptions={setCaptions}
              nextKey={() => ++rows.current}
            />
          ) : null}
          {inspection && !inspection.refusal ? (
            <button
              type="button"
              className="button primary compact"
              disabled={!mappingComplete || !!busy}
              onClick={() => void submitReview()}
            >
              {busy === 'review' ? 'Preparing review…' : 'Review joined episode'}
            </button>
          ) : null}
        </>
      ) : null}
      {error && !review ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {review ? (
        <PartsReviewDialog
          review={review}
          acknowledged={acknowledged}
          busy={!!busy}
          confirming={busy === 'confirm'}
          checking={busy === 'check'}
          unknown={unknown}
          error={error}
          onAcknowledge={setAcknowledged}
          onConfirm={() => void confirm()}
          onCheck={() => void check()}
          onKeep={keepSeparate}
        />
      ) : null}
    </section>
  )
}

function MappingEditor({
  facts,
  inspection,
  audio,
  captions,
  disabled,
  onAudio,
  onCaptions,
  nextKey,
}: {
  facts: PartsMemberFacts[]
  inspection: Inspection
  audio: AudioDraft[]
  captions: CaptionDraft[]
  disabled: boolean
  onAudio: (update: (all: AudioDraft[]) => AudioDraft[]) => void
  onCaptions: (update: (all: CaptionDraft[]) => CaptionDraft[]) => void
  nextKey: () => number
}) {
  return (
    <div className="episode-parts-mapping">
      <ol aria-label="Inspected files">
        {facts.map((m, i) => (
          <li key={m.fileId}>
            Part {i + 1}: {fileName(m)} · {m.width}×{m.height} · {m.frameRate} fps · plays for{' '}
            {preciseClock(m.duration)} · {m.audio.length} audio ·{' '}
            {m.captions.length + m.sidecars.length} caption tracks
          </li>
        ))}
      </ol>
      {inspection.duration != null ? (
        <p>Joined episode: {preciseClock(inspection.duration)}</p>
      ) : null}
      {inspection.normalization.map((line) => (
        <p key={line} className="field-hint">
          {line}
        </p>
      ))}
      {inspection.refusal ? <p role="alert">{inspection.refusal}</p> : null}
      <fieldset>
        <legend>Audio tracks of the joined episode</legend>
        {audio.length ? null : (
          <p className="field-hint">No audio track chosen: the episode would play without audio.</p>
        )}
        {audio.map((a, n) => (
          <div key={a.key} className="episode-parts-track">
            <span>Audio {n + 1}</span>
            {facts.map((m, p) => (
              <label key={m.fileId}>
                Part {p + 1}
                <select
                  value={a.members[p]}
                  disabled={disabled}
                  onChange={(e) =>
                    onAudio((all) =>
                      all.map((x) =>
                        x.key === a.key
                          ? {
                              ...x,
                              members: x.members.map((v, i) => (i === p ? e.target.value : v)),
                            }
                          : x,
                      ),
                    )
                  }
                >
                  <option value="">Choose…</option>
                  {m.audio.map((t) => (
                    <option key={t.index} value={String(t.index)}>
                      Track {t.index} · {t.label}
                    </option>
                  ))}
                  <option value="silence">Silence</option>
                </select>
              </label>
            ))}
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove audio ${n + 1}`}
              disabled={disabled}
              onClick={() => onAudio((all) => all.filter((x) => x.key !== a.key))}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || audio.length >= PARTS_LIMITS.maxAudio}
          onClick={() =>
            onAudio((all) => [...all, { key: nextKey(), members: facts.map(() => '') }])
          }
        >
          Add an audio track
        </button>
      </fieldset>
      <fieldset>
        <legend>Captions of the joined episode</legend>
        {captions.map((c, n) => (
          <div key={c.key} className="episode-parts-track">
            <span>
              Caption {n + 1} ({c.kind === 'bitmap' ? 'burned in' : 'text'})
            </span>
            {facts.map((m, p) => (
              <label key={m.fileId}>
                Part {p + 1}
                <select
                  value={c.members[p]}
                  disabled={disabled}
                  onChange={(e) =>
                    onCaptions((all) =>
                      all.map((x) =>
                        x.key === c.key
                          ? {
                              ...x,
                              members: x.members.map((v, i) => (i === p ? e.target.value : v)),
                            }
                          : x,
                      ),
                    )
                  }
                >
                  <option value="">Choose…</option>
                  {c.kind === 'text'
                    ? [
                        ...m.captions
                          .filter((t) => t.kind === 'text')
                          .map((t) => (
                            <option
                              key={`t${t.index}`}
                              value={encodeRef({ kind: 'text', index: t.index })}
                            >
                              Track {t.index} · {t.label}
                            </option>
                          )),
                        ...m.sidecars.map((s) => (
                          <option key={`s${s.id}`} value={encodeRef({ kind: 'sidecar', id: s.id })}>
                            Caption file · {s.label}
                          </option>
                        )),
                      ]
                    : m.captions
                        .filter((t) => t.kind === 'bitmap')
                        .map((t) => (
                          <option
                            key={`b${t.index}`}
                            value={encodeRef({ kind: 'bitmap', index: t.index })}
                            disabled={!!t.unavailable}
                          >
                            Track {t.index} · {t.label} · {t.format?.toUpperCase()}
                            {t.unavailable ? ` (unavailable: ${t.unavailable})` : ''}
                          </option>
                        ))}
                  <option value="none">Nothing</option>
                </select>
              </label>
            ))}
            <button
              type="button"
              className="icon-button"
              aria-label={`Remove caption ${n + 1}`}
              disabled={disabled}
              onClick={() => onCaptions((all) => all.filter((x) => x.key !== c.key))}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || captions.length >= PARTS_LIMITS.maxCaptions}
          onClick={() =>
            onCaptions((all) => [
              ...all,
              { key: nextKey(), kind: 'text', members: facts.map(() => '') },
            ])
          }
        >
          Add a text caption
        </button>
        <button
          type="button"
          className="button secondary compact"
          disabled={disabled || captions.length >= PARTS_LIMITS.maxCaptions}
          onClick={() =>
            onCaptions((all) => [
              ...all,
              { key: nextKey(), kind: 'bitmap', members: facts.map(() => '') },
            ])
          }
        >
          Add a burned-in caption
        </button>
      </fieldset>
    </div>
  )
}

function PartsReviewDialog({
  review,
  acknowledged,
  busy,
  confirming,
  checking,
  unknown,
  error,
  onAcknowledge,
  onConfirm,
  onCheck,
  onKeep,
}: {
  review: PartsReview
  acknowledged: boolean
  busy: boolean
  confirming: boolean
  checking: boolean
  unknown: boolean
  error: string
  onAcknowledge: (value: boolean) => void
  onConfirm: () => void
  onCheck: () => void
  onKeep: () => void
}) {
  const keepButton = useRef<HTMLButtonElement>(null)
  return (
    <Modal
      title="Review joined episode"
      onClose={onKeep}
      dismissible={!confirming && !unknown}
      initialFocusRef={keepButton}
      wide
    >
      <p>
        <strong>
          {review.title.name} · S{review.episode.season} E{review.episode.number} ·{' '}
          {review.episode.name}
        </strong>{' '}
        plays as one episode of {preciseClock(review.duration)}.
      </p>
      <ol aria-label="Reviewed order">
        {review.members.map((m) => (
          <li key={m.fileId}>
            Part {m.ordinal}: {fileName(m)} · {m.width}×{m.height} · {m.frameRate} fps ·{' '}
            {preciseClock(m.start)}–{preciseClock(m.end)} (plays for {preciseClock(m.duration)})
          </li>
        ))}
      </ol>
      {review.joins.length ? (
        <p>
          Joins at {review.joins.map((j) => preciseClock(j)).join(', ')}; each join starts the next
          file.
        </p>
      ) : null}
      <TrackTable title="Audio" tracks={review.audio} />
      <TrackTable title="Captions" tracks={review.captions} />
      {review.normalization.length ? (
        <ul aria-label="Picture normalisation">
          {review.normalization.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      ) : (
        <p>Every file already has the episode’s picture size.</p>
      )}
      <ul aria-label="What stays">
        {review.retained.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <ul aria-label="Effects of joining">
        {review.consequences.map((line) => (
          <li key={line}>{line}</li>
        ))}
        <li>{PARTS_MODE_REASON}</li>
      </ul>
      <p className="field-hint">
        This review expires at {new Date(review.expiresAt).toLocaleString()}.
      </p>
      <label className="toggle-row">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={busy}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        I checked these files are one episode in this order with these tracks, and that joining them
        is permanent.
      </label>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="inbox-actions">
        {unknown ? (
          <button
            type="button"
            className="button primary compact"
            disabled={busy}
            onClick={onCheck}
          >
            {checking ? 'Checking…' : 'Check whether it was joined'}
          </button>
        ) : (
          <button
            ref={keepButton}
            type="button"
            className="button primary compact"
            disabled={confirming}
            onClick={onKeep}
          >
            Keep separate files
          </button>
        )}
        <button
          type="button"
          className="button secondary compact"
          disabled={!acknowledged || busy}
          onClick={onConfirm}
        >
          {confirming
            ? 'Joining…'
            : unknown
              ? 'Confirm this review again'
              : `Join ${review.members.length} files into one episode`}
        </button>
      </div>
    </Modal>
  )
}

function TrackTable({ title, tracks }: { title: string; tracks: PartsReview['audio'] }) {
  if (!tracks.length) return <p>{title}: none.</p>
  return (
    <table className="episode-parts-table">
      <caption>{title}</caption>
      <thead>
        <tr>
          <th scope="col">Track</th>
          {tracks[0].members.map((_, p) => (
            <th scope="col" key={p}>
              Part {p + 1}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {tracks.map((t) => (
          <tr key={t.ordinal}>
            <th scope="row">
              {t.ordinal}. {t.label}
              {t.kind === 'bitmap' ? ' (burned in)' : ''}
            </th>
            {t.members.map((m, p) => (
              <td key={p}>{m}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
