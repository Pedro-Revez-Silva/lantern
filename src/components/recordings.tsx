import { useRef, useState, type FormEvent } from 'react'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Circle, Radio, ArrowLeft, Play, Clock, RefreshCw } from 'lucide-react'
import { ApiError, useApp, useData } from '../lib/client'
import type { Recording, Recordings, TvProgramme, TvReviewedRecording } from '../lib/types'
import { Shell } from './shell'
import { Modal, Loading, Empty, ErrorState, timeLabel } from './ui'
import { RecordingPlayer } from './recording-player'
import { DvrRulesSection } from './dvr-rules'
import { EpisodeRulesSection } from './dvr-episode-identity'
import { DvrPlanSection, RecordingPriority } from './dvr-plan'
import { RecordingTrims } from './dvr-edits'
import { RecordingProtection } from './media-keep'
import { RecordingLifecycleSection, useRecordingPlayerHold } from './recording-lifecycle'
import { RecordingPurgeSection } from './recording-purge'
const time = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
export function RecordChannel({
  channelId,
  name,
  programme,
  review,
  onReviewAgain,
}: {
  channelId: string
  name: string
  programme?: TvProgramme
  /**
   * Server-issued reviewed-airing evidence (docs/programme-search.md). The
   * server refuses it when the reviewed airing changed; `onReviewAgain`
   * reloads the review.
   */
  review?: string
  onReviewAgain?: () => void
}) {
  const app = useApp(),
    [open, setOpen] = useState(false)
  if (
    !app.profile?.canRecord ||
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
        {review ? 'Record this airing' : programme ? 'Record programme' : 'Record channel'}
      </button>
      {open && (
        <ScheduleRecording
          channelId={channelId}
          name={name}
          programme={programme}
          review={programme ? review : undefined}
          onReviewAgain={
            onReviewAgain
              ? () => {
                  setOpen(false)
                  onReviewAgain()
                }
              : undefined
          }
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
  review,
  onReviewAgain,
  onClose,
}: {
  channelId: string
  name: string
  programme?: TvProgramme
  review?: string
  onReviewAgain?: () => void
  onClose: () => void
}) {
  const app = useApp(),
    [minutes, setMinutes] = useState(30),
    [before, setBefore] = useState(0),
    [after, setAfter] = useState(0),
    [priority, setPriority] = useState(50),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [stale, setStale] = useState(false),
    [saved, setSaved] = useState<Recording | TvReviewedRecording | null>(null),
    // Synchronous guard: a second press before the busy render never sends twice.
    sending = useRef(false)
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (sending.current) return
    sending.current = true
    setBusy(true)
    setError('')
    setStale(false)
    try {
      const result = await app.request<Recording | TvReviewedRecording>(
        `recordings/${channelId}/schedule`,
        {
          method: 'POST',
          body: JSON.stringify(
            programme
              ? {
                  programmeId: programme.id,
                  paddingBeforeSeconds: before * 60,
                  paddingAfterSeconds: after * 60,
                  priority,
                  ...(review ? { review } : {}),
                }
              : { durationSeconds: minutes * 60, priority },
          ),
        },
      )
      setSaved(result)
      await app.refresh()
    } catch (e) {
      setError((e as Error).message)
      setStale(!!review && e instanceof ApiError && e.status === 409)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }
  // A retried confirmation reports the recording's current state, never a new schedule.
  const existing = !!saved && 'reviewOutcome' in saved && saved.reviewOutcome === 'existing'
  const active = !!saved && ['scheduled', 'recording'].includes(saved.state)
  return (
    <Modal
      title={
        !saved
          ? `Record ${programme?.title ?? name}`
          : !existing
            ? 'Recording scheduled'
            : active
              ? 'Already scheduled'
              : 'Recording not scheduled'
      }
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      {saved ? (
        <>
          <p className="modal-description">
            {saved.title} · {time(saved.startsAt)}–{time(saved.endsAt)}
          </p>
          {existing && (
            <p className="field-hint" role="status">
              {active
                ? 'This confirmation already scheduled this recording. Nothing new was added.'
                : `This confirmation’s recording is now ${saved.state}. Nothing new was scheduled.`}
            </p>
          )}
          {review ? (
            <Link
              to="/recording/$id"
              params={{ id: saved.id }}
              className="button primary"
              onClick={onClose}
            >
              Open recording
            </Link>
          ) : (
            <Link to="/recordings" className="button primary" onClick={onClose}>
              Your recordings
            </Link>
          )}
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
          {programme && (
            <div className="inline-fields">
              <label>
                Minutes before
                <input
                  type="number"
                  min={0}
                  max={30}
                  required
                  value={before}
                  onChange={(e) => setBefore(Number(e.target.value))}
                />
              </label>
              <label>
                Minutes after
                <input
                  type="number"
                  min={0}
                  max={60}
                  required
                  value={after}
                  onChange={(e) => setAfter(Number(e.target.value))}
                />
              </label>
            </div>
          )}
          <label>
            Recording priority
            <select value={priority} onChange={(e) => setPriority(Number(e.target.value))}>
              <option value={25}>Low</option>
              <option value={50}>Normal</option>
              <option value={75}>High</option>
            </select>
          </label>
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
          {stale && onReviewAgain && (
            <button type="button" className="button secondary full" onClick={onReviewAgain}>
              Review the programme again
            </button>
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
  const app = useApp()
  const [own, setOwn] = useState(false),
    [q, setQ] = useState('')
  const data = useInfiniteQuery({
    queryKey: ['recordings', app.profile?.id, own, q],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      app.request<Recordings>(
        `recordings?${new URLSearchParams({ own: String(own), q, limit: '50', ...(pageParam ? { cursor: pageParam } : {}) })}`,
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 5000,
  })
  const items = [
    ...new Map(
      data.data?.pages.flatMap((page) => page.items).map((item) => [item.id, item]) ?? [],
    ).values(),
  ]
  return (
    <div className="page-content">
      <div className="page-heading">
        <span className="eyebrow">KEEP A LITTLE OF LIVE TV</span>
        <h1>Your recordings.</h1>
        <p>Plan ahead, keep a programme, and watch when you’re ready.</p>
      </div>
      {app.profile?.accountId !== 'demo-household' && <DvrRulesSection />}
      {app.profile?.accountId !== 'demo-household' && (
        <EpisodeRulesSection key={`episode-rules:${app.profile?.id}`} />
      )}
      {app.profile?.accountId !== 'demo-household' && <DvrPlanSection />}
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
          {!data.data?.pages[0]?.configured && (
            <p className="tv-source-note">
              Recording storage is not configured. An administrator needs to connect a dedicated
              archive directory. Existing schedules and history are retained.
            </p>
          )}
          {items.length ? (
            <div className="recordings-grid">
              {items.map((r) => (
                <RecordingCard key={r.id} recording={r} />
              ))}
            </div>
          ) : (
            <Empty
              title="Make time for a good programme."
              description="Choose Record on a live channel or a programme in its guide."
            />
          )}
          {data.hasNextPage && (
            <button
              className="button secondary"
              disabled={data.isFetchingNextPage}
              onClick={() => {
                void data.fetchNextPage()
              }}
            >
              {data.isFetchingNextPage ? 'Loading recordings…' : 'Show more recordings'}
            </button>
          )}
        </>
      )}
    </div>
  )
}
export function RecordingPage({ id }: { id: string }) {
  const app = useApp()
  const features = app.data?.capabilities
  return (
    <Shell>
      <RecordingContent key={`${app.profile?.id}:${id}`} id={id} />
      {features?.mediaProtection !== false && (
        <RecordingProtection key={`media-keep:${app.profile?.id}:${id}`} id={id} />
      )}
      {features?.recordingLifecycle !== false && (
        <>
          <RecordingLifecycleSection key={`recording-lifecycle:${app.profile?.id}:${id}`} id={id} />
          <RecordingPurgeSection key={`recording-purge:${app.profile?.id}:${id}`} id={id} />
        </>
      )}
    </Shell>
  )
}
function RecordingContent({ id }: { id: string }) {
  const app = useApp(),
    data = useData<Recording>('recording', `recordings/${id}`, {
      refetchInterval: 5000,
      refetchOnMount: 'always',
    }),
    [busy, setBusy] = useState(false),
    [editing, setEditing] = useState(false),
    // An administrator's reviewed media hide may stop this page's own player.
    held = useRecordingPlayerHold(id)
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
  // A transient refresh failure keeps the open player (and any stopped/Retry
  // state) on its last confirmed details. A server refusal (4xx) never keeps
  // showing cached private details.
  if (data.error && (!data.data || (data.error instanceof ApiError && data.error.status < 500)))
    return <ErrorState error={data.error} />
  const r = data.data!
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
      {r.available && held ? (
        <Empty
          title="Playback stopped for a media review."
          description="Resume this page’s player from Recording media availability."
        />
      ) : r.available ? (
        <RecordingPlayer key={r.id} recording={r} />
      ) : (
        <Empty
          title={
            r.restricted
              ? 'Unavailable for this profile.'
              : ['scheduled', 'recording'].includes(r.state)
                ? 'Waiting for your programme.'
                : 'Recording media is unavailable.'
          }
          description={
            r.message ||
            (['scheduled', 'recording'].includes(r.state)
              ? 'Playback becomes available after the first fragments are captured.'
              : 'An administrator can review its media availability.')
          }
        />
      )}
      <div className="recording-actions">
        {r.canManage && !r.restricted && (
          <button className="button secondary compact" onClick={() => setEditing(true)}>
            Edit recording details
          </button>
        )}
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
      {r.canManage && !r.restricted && r.state === 'scheduled' && (
        <RecordingPriority key={`${r.id}:${r.priority}`} id={r.id} priority={r.priority} />
      )}
      {(r.paddingBeforeSeconds > 0 || r.paddingAfterSeconds > 0) && (
        <p className="field-hint">
          Programme padding: {r.paddingBeforeSeconds / 60} minutes before ·{' '}
          {r.paddingAfterSeconds / 60} minutes after.
        </p>
      )}
      {r.message && <p className="tv-source-note">{r.message}</p>}
      <RecordingTrims key={`trims:${r.id}`} recording={r} />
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
      {editing && (
        <RecordingMetadataForm
          recording={r}
          onClose={() => setEditing(false)}
          onSaved={async () => {
            setEditing(false)
            await app.refresh()
          }}
        />
      )}
    </div>
  )
}
function RecordingMetadataForm({
  recording,
  onClose,
  onSaved,
}: {
  recording: Recording
  onClose: () => void
  onSaved: () => Promise<void>
}) {
  const app = useApp(),
    [title, setTitle] = useState(recording.title),
    [description, setDescription] = useState(recording.description),
    [revision] = useState(recording.metadataRevision),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  return (
    <Modal
      title="Edit recording details"
      onClose={() => {
        if (!busy) onClose()
      }}
    >
      <form
        className="access-form"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          setError('')
          try {
            await app.request(`recordings/${recording.id}/metadata`, {
              method: 'POST',
              body: JSON.stringify({ title, description, revision }),
            })
            await onSaved()
          } catch (e) {
            setError((e as Error).message)
          } finally {
            setBusy(false)
          }
        }}
      >
        <label>
          Recording title
          <input
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label>
          Description
          <textarea
            maxLength={4000}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </label>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? 'Saving…' : 'Save details'}
        </button>
      </form>
    </Modal>
  )
}
