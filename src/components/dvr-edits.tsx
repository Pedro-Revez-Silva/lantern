import { useRef, useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { Scissors } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { Recording } from '../lib/types'
import {
  dvrEditJobSummary,
  editRangeProblem,
  formatEditTime,
  parseEditTime,
  type DvrEditJob,
  type DvrEditPreview,
  type DvrEditStatus,
} from '../lib/dvr-edits'
import { Modal } from './ui'

const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1048576))} MB`
type TimeInput = { text: string; time: number | null }
// Milliseconds are for display; an unchanged field retains its exact reviewed frame time.
const timeInput = (time: number): TimeInput => ({ text: formatEditTime(time), time })
/** Current position of this page's recording player, if one is mounted. */
function playerPosition(title: string) {
  const video = document.querySelector<HTMLVideoElement>(
    `video[aria-label="${CSS?.escape ? CSS.escape(`${title} recording player`) : `${title} recording player`}"]`,
  )
  return video && Number.isFinite(video.currentTime) ? video.currentTime : null
}

/**
 * Trimmed copies of a recording: provenance, review/confirm dialog and job
 * progress. A trim never changes the original; it saves a new recording.
 */
export function RecordingTrims({ recording: r }: { recording: Recording }) {
  const app = useApp(),
    data = useData<DvrEditStatus>('recording-edits', `recording-edits?recording=${r.id}`, {
      refetchInterval: 4000,
      refetchOnMount: 'always',
    }),
    [open, setOpen] = useState(false),
    [busy, setBusy] = useState('')
  if (!data.data) return null
  const status = data.data
  const act = async (job: DvrEditJob, action: 'cancel' | 'retry') => {
    setBusy(job.id)
    try {
      await app.request(`recording-edits/${job.id}/${action}`, { method: 'POST', body: '{}' })
      await data.refetch()
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy('')
    }
  }
  if (!status.derivedFrom && !status.jobs.length && !status.canTrim && !r.canManage) return null
  return (
    <section className="settings-section" aria-labelledby={`trims-${r.id}`}>
      <h2 id={`trims-${r.id}`}>Trimmed copies</h2>
      {status.derivedFrom && (
        <p className="tv-source-note">
          This recording is a trimmed copy ({formatEditTime(status.derivedFrom.start)}–
          {formatEditTime(status.derivedFrom.end)}) of{' '}
          {status.derivedFrom.sourceAvailable ? (
            <Link to="/recording/$id" params={{ id: status.derivedFrom.sourceId }}>
              {status.derivedFrom.sourceTitle}
            </Link>
          ) : (
            'a recording you cannot open'
          )}
          . The original is unchanged; this copy has its own viewing history.
        </p>
      )}
      {status.canTrim ? (
        <button className="button secondary compact" onClick={() => setOpen(true)}>
          <Scissors size={16} />
          Create a trimmed copy
        </button>
      ) : (
        r.canManage &&
        status.reason && <p className="field-hint">Trimming unavailable: {status.reason}</p>
      )}
      {status.jobs.length > 0 && (
        <div className="settings-card">
          {status.jobs.map((job) => (
            <div className="setting-row" key={job.id} data-trim-job={job.id}>
              <div>
                <h3>{dvrEditJobSummary(job)}</h3>
                <p>{job.message}</p>
                {job.state === 'running' && job.phase === 'encoding' && (
                  <progress
                    max={1}
                    value={job.progress}
                    aria-label={`Trim progress ${Math.round(job.progress * 100)}%`}
                  />
                )}
                <p className="field-hint">
                  Requested by {job.requestedBy}
                  {job.frames ? ` · ${job.frames} frames` : ''}
                </p>
              </div>
              <div className="recording-actions">
                {job.state === 'complete' && job.copyId && (
                  <Link
                    className="button secondary compact"
                    to="/recording/$id"
                    params={{ id: job.copyId }}
                  >
                    Open copy
                  </Link>
                )}
                {job.canCancel && (
                  <button
                    className="text-button"
                    disabled={busy === job.id}
                    onClick={() => act(job, 'cancel')}
                  >
                    Cancel trim
                  </button>
                )}
                {job.canRetry && (
                  <button
                    className="text-button"
                    disabled={busy === job.id}
                    onClick={() => act(job, 'retry')}
                  >
                    Retry trim
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      {open && (
        <TrimDialog
          recording={r}
          onClose={() => setOpen(false)}
          onQueued={async () => {
            setOpen(false)
            app.notify('Trim queued. The copy appears here once it is saved; the original stays.')
            await data.refetch()
          }}
        />
      )}
    </section>
  )
}

function TrimDialog({
  recording: r,
  onClose,
  onQueued,
}: {
  recording: Recording
  onClose: () => void
  onQueued: () => Promise<void>
}) {
  const app = useApp(),
    [start, setStart] = useState<TimeInput>(() => timeInput(0)),
    [end, setEnd] = useState<TimeInput>(() => timeInput(r.duration)),
    [preview, setPreview] = useState<DvrEditPreview | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  // Only the latest review may update the dialog; older responses are ignored.
  const sequence = useRef(0)
  const review = async (from: number, to: number) => {
    const ticket = ++sequence.current
    setBusy(true)
    setError('')
    try {
      const next = await app.request<DvrEditPreview>('recording-edits/preview', {
        method: 'POST',
        body: JSON.stringify({ recordingId: r.id, start: from, end: to }),
      })
      if (ticket !== sequence.current) return
      setPreview(next)
      setStart(timeInput(next.start.time))
      setEnd(timeInput(next.end.time))
    } catch (e) {
      if (ticket === sequence.current) setError((e as Error).message)
    } finally {
      if (ticket === sequence.current) setBusy(false)
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const from = start.time,
      to = end.time,
      problem = editRangeProblem(from, to, r.duration)
    if (problem) return setError(problem)
    void review(from!, to!)
  }
  const confirm = async () => {
    if (!preview) return
    const ticket = ++sequence.current
    setBusy(true)
    setError('')
    try {
      await app.request<DvrEditJob>('recording-edits', {
        method: 'POST',
        body: JSON.stringify({
          recordingId: r.id,
          start: preview.requested.start,
          end: preview.requested.end,
          confirmation: preview.confirmation,
        }),
      })
      if (ticket === sequence.current) await onQueued()
    } catch (e) {
      if (ticket !== sequence.current) return
      // Anything changed: the old review is no longer valid.
      setPreview(null)
      setError((e as Error).message)
      setBusy(false)
    }
  }
  const edit = (which: 'start' | 'end', text: string, time = parseEditTime(text)) => {
    sequence.current++
    if (which === 'start') setStart({ text, time })
    else setEnd({ text, time })
    setPreview(null)
    setBusy(false)
  }
  const nudge = (which: 'start' | 'end', frames: number) => {
    if (!preview) return
    const step = preview.frameDuration * frames
    // Aim at the middle of the neighbouring frame so the server snaps to it.
    const from =
      which === 'start'
        ? preview.start.time + step + preview.frameDuration / 2
        : preview.requested.start
    const to =
      which === 'end' ? preview.end.time + step + preview.frameDuration / 2 : preview.requested.end
    void review(Math.max(0, from), Math.max(0, to))
  }
  const position = () => playerPosition(r.title)
  return (
    <Modal title="Create a trimmed copy" wide onClose={() => !busy && onClose()}>
      <p>
        Lantern saves the chosen frames as a <strong>new recording</strong>. This recording, its
        media and everyone’s viewing history stay exactly as they are.
      </p>
      <form className="access-form" onSubmit={submit}>
        <label>
          Start (inclusive)
          <input
            aria-label="Trim start"
            inputMode="decimal"
            placeholder="0:00.000"
            value={start.text}
            onChange={(e) => edit('start', e.target.value)}
          />
        </label>
        <label>
          End (not included)
          <input
            aria-label="Trim end"
            inputMode="decimal"
            placeholder="0:00.000"
            value={end.text}
            onChange={(e) => edit('end', e.target.value)}
          />
        </label>
        <p className="field-hint">
          Use h:mm:ss.mmm or seconds. This recording lasts {formatEditTime(r.duration)}.
        </p>
        <div className="recording-actions">
          <button
            type="button"
            className="text-button"
            onClick={() => {
              const at = position()
              if (at != null) edit('start', formatEditTime(at), at)
            }}
          >
            Start at player position
          </button>
          <button
            type="button"
            className="text-button"
            onClick={() => {
              const at = position()
              if (at != null) edit('end', formatEditTime(at), at)
            }}
          >
            End at player position
          </button>
        </div>
        {!preview && (
          <button className="button primary" disabled={busy}>
            {busy ? 'Reviewing frames…' : 'Review frames'}
          </button>
        )}
      </form>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {preview && (
        <div className="trim-review" aria-live="polite">
          <h3>Review the copy</h3>
          <ul>
            <li>
              Starts on the frame shown at <strong>{formatEditTime(preview.start.time)}</strong>{' '}
              (frame {preview.start.frame}).
            </li>
            <li>
              Stops before the frame shown at <strong>{formatEditTime(preview.end.time)}</strong>
              {preview.end.endOfRecording
                ? ' — the end of the recording'
                : ` (frame ${preview.end.frame})`}
              .
            </li>
            <li>
              {formatEditTime(preview.duration)} · about {preview.approximateFrames} frames ·{' '}
              {preview.video.width}×{preview.video.height} {preview.video.codec}{' '}
              {preview.video.range}
            </li>
            <li>
              New recording: <strong>{preview.copyTitle}</strong>
            </li>
            <li>
              Needs about {megabytes(preview.estimatedBytes)} of recording storage
              {preview.availableBytes != null && ` (${megabytes(preview.availableBytes)} free)`}.
            </li>
          </ul>
          <div className="recording-actions" aria-label="Adjust by one frame">
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => nudge('start', -1)}
            >
              Start −1 frame
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => nudge('start', 1)}
            >
              Start +1 frame
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => nudge('end', -1)}
            >
              End −1 frame
            </button>
            <button
              type="button"
              className="text-button"
              disabled={busy || preview.end.endOfRecording}
              onClick={() => nudge('end', 1)}
            >
              End +1 frame
            </button>
          </div>
          <h3>Tracks</h3>
          <ul>
            {preview.tracks.map((t, i) => (
              <li key={i}>
                <strong>
                  {t.name}
                  {t.language ? ` (${t.language})` : ''}
                </strong>{' '}
                — {t.detail}
              </li>
            ))}
          </ul>
          <ul className="field-hint">
            {preview.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
          {preview.existingCopyId && (
            <p className="tv-source-note">
              A trimmed copy of exactly these frames already exists.{' '}
              <Link to="/recording/$id" params={{ id: preview.existingCopyId }}>
                Open the existing copy
              </Link>
            </p>
          )}
          <div className="recording-actions">
            <button type="button" className="button secondary" autoFocus onClick={onClose}>
              Keep original only
            </button>
            <button
              type="button"
              className="button primary"
              disabled={busy || !!preview.existingCopyId}
              onClick={confirm}
            >
              {busy ? 'Queuing…' : 'Create trimmed copy'}
            </button>
          </div>
        </div>
      )}
    </Modal>
  )
}
