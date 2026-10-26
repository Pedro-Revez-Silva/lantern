import { useState, type FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { Circle, Radio, ArrowLeft, Play, Clock, RefreshCw } from 'lucide-react'
import { useApp, useData } from '../lib/client'
import type { Recording, Recordings, TvProgramme } from '../lib/types'
import { Shell } from './shell'
import { Modal, Loading, Empty, ErrorState, timeLabel } from './ui'
import { RecordingPlayer } from './recording-player'
const time = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export function RecordChannel({
  channelId,
  name,
  programme,
}: {
  channelId: string
  name: string
  programme?: TvProgramme
}) {
  const app = useApp(),
    [open, setOpen] = useState(false)
  if (
    !app.profile?.canRequest ||
    app.profile.accountId === 'demo-household' ||
    programme?.restricted
  )
    return null
  return (
    <>
      <button
        className="text-button"
        aria-label={programme ? `Record ${programme.title}` : `Record ${name}`}
        disabled={!app.data?.recordingsConfigured || (!!programme && !programme.end)}
        onClick={() => setOpen(true)}
      >
        <Circle size={15} />
        {programme ? 'Record programme' : 'Record channel'}
      </button>
      {open && (
        <ScheduleRecording
          channelId={channelId}
          name={name}
          programme={programme}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
function ScheduleRecording({
  channelId,
  name,
  programme,
  onClose,
}: {
  channelId: string
  name: string
  programme?: TvProgramme
  onClose: () => void
}) {
  const app = useApp(),
    [minutes, setMinutes] = useState(30),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [saved, setSaved] = useState<Recording | null>(null)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      const result = await app.request<Recording>(`recordings/${channelId}/schedule`, {
        method: 'POST',
        body: JSON.stringify(
          programme ? { programmeId: programme.id } : { durationSeconds: minutes * 60 },
        ),
      })
      setSaved(result)
      await app.refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={saved ? 'Recording scheduled' : `Record ${programme?.title ?? name}`}
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      {saved ? (
        <>
          <p className="modal-description">
            {saved.title} · {time(saved.startsAt)}–{time(saved.endsAt)}
          </p>
          <Link to="/recordings" className="button primary" onClick={onClose}>
            Your recordings
          </Link>
        </>
      ) : (
        <form className="access-form" onSubmit={submit}>
          {programme ? (
            <p>
              {new Date(programme.start).toLocaleString()}–
              {programme.end ? new Date(programme.end).toLocaleTimeString() : ''}
            </p>
          ) : (
            <label>
              Record for (minutes)
              <input
                type="number"
                min={1}
                max={480}
                required
                value={minutes}
                onChange={(e) => setMinutes(Number(e.target.value))}
              />
            </label>
          )}
          <p className="field-hint">
            The recording belongs to {app.profile?.name}. Available recordings are shared subject to
            each profile’s content limits. Recording uses a TV tuner; busy tuners may delay capture.
            Existing recordings are kept.
          </p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="button primary full" disabled={busy}>
            {busy ? 'Scheduling…' : 'Schedule recording'}
          </button>
        </form>
      )}
    </Modal>
  )
}
function RecordingCard({ recording: r }: { recording: Recording }) {
  return (
    <article className="recording-card">
      <Radio size={24} />
      <div>
        <span className="eyebrow">
          {r.state} · {r.channelName}
        </span>
        <h2>
          <Link to="/recording/$id" params={{ id: r.id }}>
            {r.title}
          </Link>
        </h2>
        <p>
          {time(r.startsAt)} · {r.duration ? timeLabel(r.duration) : 'Waiting for capture'}
        </p>
        <p className="field-hint">
          {r.ownerName}
          {r.own ? ' · Your recording' : ''}
          {r.completed ? ' · Watched' : ''}
        </p>
        {r.message && <p className="field-hint">{r.message}</p>}
      </div>
      {r.available && (
        <Link to="/recording/$id" params={{ id: r.id }} className="button secondary compact">
          <Play size={16} />
          {r.position > 0 && !r.completed ? 'Resume' : 'Watch'}
        </Link>
      )}
    </article>
  )
}
export function RecordingsHome() {
  const data = useData<Recordings>('recordings-home', 'recordings?continue=true')
  if (!data.data?.items.length) return null
  return (
    <section className="recordings-home">
      <div className="section-heading">
        <h2>Continue your recordings</h2>
        <Link to="/recordings" className="text-button">
          All recordings
        </Link>
      </div>
      <div className="recordings-grid">
        {data.data.items.slice(0, 4).map((r) => (
          <RecordingCard key={r.id} recording={r} />
        ))}
      </div>
    </section>
  )
}
export function RecordingsPage() {
  return (
    <Shell>
      <RecordingsContent />
    </Shell>
  )
}
function RecordingsContent() {
  const [own, setOwn] = useState(false),
    [q, setQ] = useState('')
  const data = useData<Recordings>(
    'recordings',
    `recordings?${new URLSearchParams({ own: String(own), q })}`,
    { refetchInterval: 5000 },
  )
  return (
    <div className="page-content">
      <div className="page-heading">
        <span className="eyebrow">KEEP A LITTLE OF LIVE TV</span>
        <h1>Your recordings.</h1>
        <p>Plan ahead, keep a programme, and watch when you’re ready.</p>
      </div>
      <div className="catalogue-tools">
        <Link to="/tv" className="text-button">
          <ArrowLeft size={16} />
          Live TV
        </Link>
        <label className="search-field">
          <input
            aria-label="Search recordings"
            placeholder="Find a recording…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </label>
        <button
          className="button secondary compact"
          aria-pressed={own}
          onClick={() => setOwn((v) => !v)}
        >
          {own ? 'Your recordings' : 'Shared recordings'}
        </button>
      </div>
      {data.isPending ? (
        <Loading message="Finding your recordings…" />
      ) : data.error ? (
        <ErrorState error={data.error} />
      ) : (
        <>
          {!data.data.configured && (
            <p className="tv-source-note">
              Recording storage is not configured. An administrator needs to connect a dedicated
              archive directory. Existing schedules and history are retained.
            </p>
          )}
          {data.data.items.length ? (
            <div className="recordings-grid">
              {data.data.items.map((r) => (
                <RecordingCard key={r.id} recording={r} />
              ))}
            </div>
          ) : (
            <Empty
              title="Make time for a good programme."
              description="Choose Record on a live channel or a programme in its guide."
            />
          )}
          {data.data.more && (
            <p className="field-hint">
              Showing the latest 100 recordings. Search or filter your recordings to narrow the
              list.
            </p>
          )}
        </>
      )}
    </div>
  )
}
export function RecordingPage({ id }: { id: string }) {
  const app = useApp()
  return (
    <Shell>
      <RecordingContent key={`${app.profile?.id}:${id}`} id={id} />
    </Shell>
  )
}
function RecordingContent({ id }: { id: string }) {
  const app = useApp(),
    data = useData<Recording>('recording', `recordings/${id}`, {
      refetchInterval: 5000,
      refetchOnMount: 'always',
    }),
    [busy, setBusy] = useState(false)
  const control = async (action: 'stop' | 'retry') => {
    setBusy(true)
    try {
      await app.request(`recordings/${id}/control`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      })
      await app.refresh()
    } catch (e) {
      app.notify((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (data.isPending || !data.isFetchedAfterMount)
    return <Loading message="Getting your recording ready…" />
  if (data.error) return <ErrorState error={data.error} />
  const r = data.data
  return (
    <div className="page-content recording-detail">
      <Link to="/recordings" className="back-link">
        <ArrowLeft size={16} />
        All recordings
      </Link>
      <div className="page-heading">
        <span className="eyebrow">
          {r.state} · {r.channelName}
        </span>
        <h1>{r.title}</h1>
        <p>
          {time(r.startsAt)}–{time(r.endsAt)} · {r.ownerName}
        </p>
      </div>
      {r.available ? (
        <RecordingPlayer key={r.id} recording={r} />
      ) : (
        <Empty
          title={r.restricted ? 'Unavailable for this profile.' : 'Waiting for your programme.'}
          description={
            r.message || 'Playback becomes available after the first fragments are captured.'
          }
        />
      )}
      <div className="recording-actions">
        {r.canManage && ['scheduled', 'recording'].includes(r.state) && (
          <button
            className="button secondary compact"
            disabled={busy}
            onClick={() => control('stop')}
          >
            Stop recording
          </button>
        )}
        {r.canManage &&
          ['partial', 'failed', 'blocked', 'cancelled'].includes(r.state) &&
          r.endsAt > Date.now() && (
            <button
              className="button secondary compact"
              disabled={busy}
              onClick={() => control('retry')}
            >
              <RefreshCw size={16} />
              Retry remaining time
            </button>
          )}
        {r.available && (
          <button
            className="text-button"
            onClick={async () => {
              try {
                await app.request(`recordings/${id}/progress`, {
                  method: 'POST',
                  body: JSON.stringify({
                    position: r.completed ? 0 : r.duration,
                    completed: !r.completed,
                  }),
                })
                await app.refresh()
              } catch (e) {
                app.notify((e as Error).message)
              }
            }}
          >
            {r.completed ? 'Mark unwatched' : 'Mark watched'}
          </button>
        )}
        <span className="field-hint">
          <Clock size={14} /> {r.duration ? timeLabel(r.duration) : 'No captured media yet'}
        </span>
      </div>
      {r.description && <p>{r.description}</p>}
      {r.message && <p className="tv-source-note">{r.message}</p>}
      <section className="settings-section">
        <h2>Recording history</h2>
        <div className="settings-card">
          {r.events.map((e, i) => (
            <div className="setting-row" key={i}>
              <div>
                <h3>{e.kind}</h3>
                <p>{e.message}</p>
              </div>
              <time dateTime={new Date(e.at).toISOString()}>{time(e.at)}</time>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
