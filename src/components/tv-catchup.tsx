import { useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { History, LoaderCircle, Play, Radio, RotateCcw } from 'lucide-react'
import { ApiError, useApp } from '../lib/client'
import type { TvCatchupLease, TvCatchupPage, TvCatchupProgramme, TvChannel } from '../lib/types'
import { TUNER_PREEMPTED_MESSAGE, isTunerPreempted } from '../lib/dvr-tuner-policy'
import {
  CATCHUP_HEARTBEAT_MS,
  CATCHUP_LOST,
  CATCHUP_UNVERIFIED,
  catchupLeaseProblem,
  catchupPageProblem,
  catchupTime,
  clockLabel,
  sameLease,
} from '../lib/tv-catchup'

/**
 * Past programmes of one channel (docs/provider-catchup.md). Keyed by profile
 * by its parent: a late page for another profile is discarded. An older
 * server without the route shows nothing.
 */
export function CatchupSection({
  channel,
  playing,
  onPlay,
}: {
  channel: TvChannel
  playing: string | null
  onPlay: (programme: TvCatchupProgramme) => void
}) {
  const app = useApp(),
    profile = app.profile?.id,
    [page, setPage] = useState<TvCatchupPage | null>(null),
    [items, setItems] = useState<TvCatchupProgramme[]>([]),
    [hidden, setHidden] = useState(false),
    [loading, setLoading] = useState(false),
    [error, setError] = useState(''),
    list = useRef<HTMLDivElement>(null)
  const load = async (cursor: string | null) => {
    setLoading(true)
    setError('')
    const asked = profile
    try {
      const next = await app.request<TvCatchupPage>(
        `tv/catchup/${encodeURIComponent(channel.id)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
      )
      if (asked !== profile) return
      const problem = catchupPageProblem(next, channel.id)
      if (problem) {
        setError(problem)
        return
      }
      setPage(next)
      setItems((shown) => (cursor ? [...shown, ...next.programmes] : next.programmes))
      // Keep the viewer's place: the first newly loaded airing takes focus.
      if (cursor)
        requestAnimationFrame(() =>
          (
            list.current?.querySelectorAll('article')[items.length] as HTMLElement | undefined
          )?.focus(),
        )
    } catch (e) {
      if (e instanceof ApiError && e.status === 404 && !cursor) setHidden(true)
      else if (e instanceof ApiError && e.status === 409 && cursor) {
        setError('The past programme list changed. Showing the newest programmes again.')
        setItems([])
        void load(null)
      } else setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    void load(null)
    // Reload only for another channel or profile; paging keeps what is shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id, profile])
  if (hidden || channel.sample) return null
  return (
    <section className="tv-schedule tv-catchup" aria-labelledby={`catchup-${channel.id}`}>
      <h2 id={`catchup-${channel.id}`}>
        <History size={18} aria-hidden /> Earlier on {channel.name}
      </h2>
      {page && !page.status.available && <p className="field-hint">{page.status.message}</p>}
      {page?.status.available && !items.length && !loading && (
        <p className="field-hint">No finished programmes are available for catch-up right now.</p>
      )}
      <div ref={list}>
        {items.map((p) => (
          <article key={p.id} tabIndex={-1}>
            <time dateTime={p.start}>
              {catchupTime(p.start)}–
              {new Date(p.end).toLocaleTimeString(undefined, {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </time>
            <div>
              <h3>{p.title}</h3>
              {p.description && <p>{p.description}</p>}
              {!p.playable && p.message && <p className="field-hint">{p.message}</p>}
            </div>
            <button
              className="button secondary compact"
              disabled={!p.playable || playing === p.id}
              onClick={() => onPlay(p)}
              aria-label={p.playable ? `Play archive of ${p.title}` : `${p.title} is unavailable`}
            >
              <Play size={15} aria-hidden /> {playing === p.id ? 'Playing' : 'Play archive'}
            </button>
          </article>
        ))}
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {page?.next && (
        <button
          className="button secondary compact"
          disabled={loading}
          onClick={() => void load(page.next)}
        >
          {loading ? 'Loading…' : 'Older programmes'}
        </button>
      )}
      {loading && !page && (
        <LoaderCircle className="spin" size={18} aria-label="Loading past programmes" />
      )}
    </section>
  )
}

type Ending = { kind: 'ended' | 'lost' | 'failed' | 'preempted'; message: string }
/**
 * One finite catch-up attempt: ONE verified lease, renewed every 15 s while
 * playing and paused, closed exactly once after the player is torn down.
 * Nothing continues into another programme or live by itself.
 */
export function CatchupPlayer({
  channel,
  programme,
  onBack,
  onLive,
}: {
  channel: TvChannel
  programme: TvCatchupProgramme
  onBack: () => void
  onLive: () => void
}) {
  const app = useApp(),
    video = useRef<HTMLVideoElement>(null),
    [attempt, setAttempt] = useState(0),
    [lease, setLease] = useState<TvCatchupLease | null>(null),
    [ending, setEnding] = useState<Ending | null>(null),
    [position, setPosition] = useState(0),
    [starting, setStarting] = useState(true)
  const profile = app.profile!.id
  const request = app.request
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false,
      current: TvCatchupLease | null = null,
      engine: Hls | null = null,
      heartbeat: ReturnType<typeof setInterval> | null = null,
      closed = false
    setLease(null)
    setEnding(null)
    setPosition(0)
    setStarting(true)
    const detach = () => {
      if (heartbeat) clearInterval(heartbeat)
      heartbeat = null
      engine?.destroy()
      engine = null
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
    /** Exactly once, after the player is gone. */
    const close = () => {
      if (closed || !current) return
      closed = true
      void request(`tv/catchup/session/${current.id}`, { method: 'DELETE' }).catch(() => {})
    }
    const stop = (end: Ending) => {
      if (cancelled) return
      detach()
      close()
      setEnding(end)
      setStarting(false)
    }
    const ended = () => stop({ kind: 'ended', message: 'This programme finished.' })
    const time = () => setPosition(el.currentTime)
    el.addEventListener('ended', ended)
    el.addEventListener('timeupdate', time)
    void (async () => {
      let reply: unknown
      try {
        reply = await request<TvCatchupLease>('tv/catchup/playback', {
          method: 'POST',
          body: JSON.stringify({ channelId: channel.id, programmeId: programme.id }),
        })
      } catch (e) {
        if (!cancelled)
          stop(
            isTunerPreempted(e)
              ? { kind: 'preempted', message: TUNER_PREEMPTED_MESSAGE }
              : { kind: 'failed', message: (e as Error).message },
          )
        return
      }
      const id = (reply as { id?: unknown })?.id
      // A late or unverifiable grant is closed and never attached.
      const problem = catchupLeaseProblem(reply, {
        channelId: channel.id,
        programme,
        profileId: profile,
      })
      if (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && (cancelled || problem))
        void request(`tv/catchup/session/${id}`, { method: 'DELETE' }).catch(() => {})
      if (cancelled) return
      if (problem) return stop({ kind: 'failed', message: problem })
      current = reply as TvCatchupLease
      setLease(current)
      heartbeat = setInterval(() => {
        const mine = current
        if (!mine || closed) return
        void request<TvCatchupLease>(`tv/catchup/session/${mine.id}`, {
          method: 'POST',
          body: '{}',
        })
          .then((renewed) => {
            if (!sameLease(mine, renewed)) stop({ kind: 'lost', message: CATCHUP_LOST })
          })
          .catch((e) => {
            if (cancelled || closed) return
            stop(
              isTunerPreempted(e)
                ? { kind: 'preempted', message: TUNER_PREEMPTED_MESSAGE }
                : {
                    kind: 'lost',
                    message: e instanceof ApiError ? `${e.message} ${CATCHUP_LOST}` : CATCHUP_LOST,
                  },
            )
          })
      }, CATCHUP_HEARTBEAT_MS)
      const { default: HlsClass } = await import('hls.js')
      if (cancelled) return
      if (!HlsClass.isSupported())
        return stop({ kind: 'failed', message: 'This browser cannot play catch-up programmes.' })
      const hls = new HlsClass({
        enableWorker: true,
        workerPath: workerUrl,
        startPosition: 0,
        maxBufferLength: 30,
      })
      engine = hls
      hls.on(HlsClass.Events.MANIFEST_PARSED, () => {
        if (engine !== hls || cancelled) return
        setStarting(false)
        el.play().catch(() => {})
      })
      hls.on(HlsClass.Events.ERROR, (_, data) => {
        if (engine !== hls || cancelled) return
        if (isTunerPreempted(data.networkDetails))
          return stop({ kind: 'preempted', message: TUNER_PREEMPTED_MESSAGE })
        if (data.response?.code === 410 || data.response?.code === 403)
          return stop({ kind: 'lost', message: CATCHUP_LOST })
        if (data.fatal)
          stop({ kind: 'failed', message: 'This programme could not continue playing.' })
      })
      hls.loadSource(current.streamUrl)
      hls.attachMedia(el)
    })()
    return () => {
      cancelled = true
      el.removeEventListener('ended', ended)
      el.removeEventListener('timeupdate', time)
      detach()
      close()
    }
  }, [attempt, channel.id, programme, profile, request])
  const duration =
    lease?.duration ?? (Date.parse(programme.end) - Date.parse(programme.start)) / 1000
  return (
    <div className="tv-player tv-catchup-player">
      <video
        ref={video}
        controls={!!lease && !ending}
        playsInline
        aria-label={`Catch-up: ${programme.title}`}
      />
      <div className="tv-catchup-bar">
        <div>
          <strong>{programme.title}</strong>
          <span>
            {catchupTime(programme.start)} ·{' '}
            {lease && !ending
              ? `${clockLabel(position)} / ${clockLabel(duration)}`
              : starting
                ? 'Opening…'
                : ''}
          </span>
          {lease?.alignment === 'provider' && !ending && <small>{CATCHUP_UNVERIFIED}</small>}
        </div>
        <div className="button-row">
          <button className="button secondary compact" onClick={onBack}>
            Back to channel
          </button>
          <button className="button secondary compact" onClick={onLive}>
            <Radio size={15} aria-hidden /> Return to live
          </button>
        </div>
      </div>
      {ending && (
        <div className="tv-catchup-ending" role="status">
          <p>{ending.message}</p>
          <button className="button primary compact" onClick={() => setAttempt((n) => n + 1)}>
            <RotateCcw size={15} aria-hidden /> {ending.kind === 'ended' ? 'Play again' : 'Retry'}
          </button>
        </div>
      )}
    </div>
  )
}
