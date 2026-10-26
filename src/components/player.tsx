import { useCallback, useRef, useState } from 'react'
import { Link, useNavigate } from '@tanstack/react-router'
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Maximize,
  Play,
  RotateCcw,
  Subtitles,
  Volume2,
} from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { useApp, useData } from '../lib/client'
import type { Title, PlaybackSession, PlaybackPreferences } from '../lib/types'
import { Gate } from './auth'
import { ErrorState, Loading } from './ui'
import { VodVideo } from './vod-video'

export function PlayerPage({ id, episode }: { id: string; episode?: string }) {
  return (
    <Gate>
      <PlayerLoader key={`${id}:${episode ?? ''}`} id={id} episode={episode} />
    </Gate>
  )
}
function PlayerLoader({ id, episode }: { id: string; episode?: string }) {
  const app = useApp(),
    title = useData<Title>('title', `titles/${id}`),
    preferences = useData<PlaybackPreferences>('preferences')
  if (title.isPending || preferences.isPending)
    return <Loading message="Getting your screen ready…" />
  if (title.error || preferences.error)
    return <ErrorState error={title.error || preferences.error!} />
  return (
    <PlayerContent
      key={`${app.profile?.id}:${id}:${episode ?? ''}`}
      title={title.data}
      episode={episode}
      preferences={preferences.data}
    />
  )
}
function PlayerContent({
  title,
  episode,
  preferences,
}: {
  title: Title
  episode?: string
  preferences: PlaybackPreferences
}) {
  const app = useApp(),
    client = useQueryClient(),
    navigate = useNavigate(),
    video = useRef<HTMLVideoElement>(null)
  // Default episode identity stays fixed while progress/title queries refresh.
  const [episodeId] = useState(
    () =>
      episode ??
      title.episodes.find((e) => !e.completed)?.id ??
      title.episodes.find((e) => e.fileId)?.id,
  )
  const ep = title.episodes.find((e) => e.id === episodeId),
    itemId = ep?.id ?? title.id,
    fileId = ep?.fileId ?? (title.kind === 'movie' ? title.fileId : null)
  const [sessionSeed] = useState(
    () =>
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  )
  const [session, setSession] = useState<PlaybackSession | null>(null),
    [mode, setMode] = useState<'auto' | 'direct' | 'remux'>('auto'),
    [audio, setAudio] = useState<number | undefined>(),
    [cap, setCap] = useState<number | null>(preferences.qualityCap ?? null),
    [subtitle, setSubtitle] = useState<string | null>(null),
    [error, setError] = useState(''),
    [ended, setEnded] = useState(false),
    [autoNext, setAutoNext] = useState(true),
    [countdown, setCountdown] = useState(5),
    [saved, setSaved] = useState(false),
    [firstFrame, setFirstFrame] = useState<number | null>(null),
    [stalls, setStalls] = useState(0),
    [quality, setQuality] = useState('Auto'),
    [bandwidth, setBandwidth] = useState(0),
    [buffer, setBuffer] = useState(0),
    [position, setPosition] = useState(0),
    [seek, setSeek] = useState<{ position: number; sequence: number }>()
  const loaded = useRef(false),
    completed = useRef(false),
    lastSave = useRef(0),
    started = useRef(performance.now()),
    offset = useRef(0),
    timer = useRef<ReturnType<typeof setInterval> | null>(null)
  const following = title.episodes.find(
    (e) => ep && (e.season > ep.season || (e.season === ep.season && e.number > ep.number)),
  )
  const next = following?.fileId ? following : null
  const sidecars = ep?.subtitles ?? title.subtitles
  const subtitles = [
    ...sidecars.map((t) => ({ ...t, supported: true })),
    ...(session?.subtitles ?? []),
  ]
  const selected =
    subtitle ??
    subtitles.find((t) => t.supported && t.language === preferences.subtitleLanguage)?.id ??
    'off'
  const save = useCallback(
    async (done = false, snapshot?: { position: number; duration: number }) => {
      const el = video.current,
        duration = snapshot?.duration ?? session?.duration ?? el?.duration,
        at = snapshot?.position ?? (el?.currentTime ?? 0) + offset.current
      if (!duration || !Number.isFinite(duration) || (!loaded.current && !snapshot)) return
      try {
        await app.request(`progress/${title.id}`, {
          method: 'POST',
          keepalive: true,
          body: JSON.stringify({
            itemId,
            sessionKey: `${sessionSeed}:${itemId}`,
            position: Math.max(0, Math.min(at, duration)),
            duration,
            completed: done || completed.current,
          }),
        })
        setSaved(true)
      } catch (e) {
        setSaved(false)
        if (!document.hidden) app.notify((e as Error).message)
      }
    },
    [app.request, app.notify, title.id, itemId, sessionSeed, session?.duration],
  )
  const finish = async () => {
    if (completed.current) return
    const at = (video.current?.currentTime ?? 0) + offset.current
    if (session && at < session.duration - 2) {
      setError('The stream ended before this title finished. Retry playback to continue.')
      await save()
      return
    }
    completed.current = true
    await save(true)
    setEnded(true)
    if (next && autoNext) {
      let remaining = 5
      timer.current = setInterval(() => {
        remaining--
        setCountdown(remaining)
        if (remaining <= 0) {
          clearInterval(timer.current!)
          navigate({ to: '/watch/$id', params: { id: title.id }, search: { episode: next.id } })
        }
      }, 1000)
    }
  }
  const stopCountdown = () => {
    setAutoNext(false)
    if (timer.current) clearInterval(timer.current)
    timer.current = null
  }
  const onDispose = (snapshot: { position: number; duration: number }) => {
    save(false, snapshot)
    if (timer.current) clearInterval(timer.current)
    client.invalidateQueries({
      predicate: (q) =>
        ['feed', 'title', 'catalogue', 'requests', 'history'].includes(String(q.queryKey[0])),
    })
  }
  const updatePreference = async (value: Partial<PlaybackPreferences>) => {
    try {
      await app.request('preferences', { method: 'POST', body: JSON.stringify(value) })
      client.invalidateQueries({ queryKey: ['preferences'] })
    } catch (e) {
      app.notify((e as Error).message)
    }
  }
  if (!fileId)
    return (
      <div className="player-unavailable">
        <Link to="/title/$id" params={{ id: title.id }} className="back-link">
          <ArrowLeft size={18} />
          Back to title
        </Link>
        <h1>This story isn’t ready to play yet.</h1>
        <p>Your request and viewing history are kept safely in your profile.</p>
      </div>
    )
  return (
    <main className="player-page">
      <header className="player-header">
        <Link
          to="/title/$id"
          params={{ id: title.id }}
          className="player-back"
          aria-label="Back to title"
        >
          <ArrowLeft size={24} />
        </Link>
        <div>
          <h1>{title.name}</h1>
          <p>
            {ep ? `S${ep.season} · E${ep.number} — ${ep.name}` : `Watching as ${app.profile?.name}`}
          </p>
        </div>
        <span className="player-quality">
          {mode === 'direct' ? (title.resolution ?? 'Original') : quality}
          <span>
            {mode === 'auto' ? 'ADAPTIVE AUTO' : mode === 'remux' ? 'VIDEO COPY' : 'ORIGINAL FILE'}
          </span>
        </span>
      </header>
      <div className="video-stage">
        <VodVideo
          ref={video}
          key={fileId}
          fileId={fileId}
          mode={mode}
          audioTrack={audio}
          cap={cap}
          initialPosition={ep?.position ?? title.position}
          selectedSubtitle={selected}
          sidecars={sidecars}
          seek={seek}
          controls
          autoPlay={!ended}
          playsInline
          preload="metadata"
          crossOrigin="use-credentials"
          aria-label={`${title.name} video player`}
          onSession={(data) => {
            setSession(data)
            if (data.mode !== 'adaptive') setQuality(title.resolution ?? `${data.height}p`)
            setError('')
            loaded.current = false
          }}
          onFailure={setError}
          onOffset={(value) => {
            offset.current = value
          }}
          onQuality={(value, bw, seconds) => {
            setQuality(value)
            setBandwidth(bw)
            setBuffer(seconds)
          }}
          onDispose={onDispose}
          onLoadedMetadata={() => {
            loaded.current = true
          }}
          onPlaying={() => {
            if (firstFrame == null) {
              const mark = () => setFirstFrame(Math.round(performance.now() - started.current))
              if (video.current?.requestVideoFrameCallback)
                video.current.requestVideoFrameCallback(mark)
              else mark()
            }
          }}
          onWaiting={() => {
            if (
              firstFrame != null &&
              loaded.current &&
              !video.current?.paused &&
              !completed.current
            )
              setStalls((n) => n + 1)
          }}
          onTimeUpdate={() => {
            setPosition((video.current?.currentTime ?? 0) + offset.current)
            if (Date.now() - lastSave.current > 5000) {
              lastSave.current = Date.now()
              save()
            }
          }}
          onPause={() => save()}
          onEnded={finish}
          onError={() =>
            setError(
              'This source could not be decoded. Try Auto or select a different audio track.',
            )
          }
        />
        {error && (
          <div className="player-overlay" role="alert">
            <h2>We couldn’t get this one playing.</h2>
            <p>{error}</p>
            <div className="title-actions">
              <button
                className="button primary"
                onClick={() => {
                  setError('')
                  setMode('auto')
                  setSeek({ position, sequence: (seek?.sequence ?? 0) + 1 })
                }}
              >
                Retry Auto
              </button>
              <button
                className="button secondary"
                onClick={() => {
                  setError('')
                  setAudio(undefined)
                  setMode('direct')
                }}
              >
                Try Original
              </button>
            </div>
          </div>
        )}
        {ended && !error && (
          <div className="player-overlay">
            <span className="eyebrow">{next ? 'KEEP THE EVENING GOING' : 'THAT’S A WRAP'}</span>
            <h2>{next ? 'Up next.' : 'A good story stays with you.'}</h2>
            <p>{next ? next.name : 'Your progress is saved to your profile.'}</p>
            <div className="title-actions">
              {next ? (
                <Link
                  className="button primary"
                  to="/watch/$id"
                  params={{ id: title.id }}
                  search={{ episode: next.id }}
                >
                  <Play size={18} />
                  {autoNext ? `Next episode in ${Math.max(0, countdown)}` : 'Play next episode'}
                </Link>
              ) : (
                <Link to="/discover" className="button primary">
                  Find your next story
                  <ArrowRight size={18} />
                </Link>
              )}
              <button
                className="button secondary"
                onClick={() => {
                  if (timer.current) clearInterval(timer.current)
                  completed.current = false
                  setEnded(false)
                  setCountdown(5)
                  setSeek({ position: 0, sequence: (seek?.sequence ?? 0) + 1 })
                }}
              >
                <RotateCcw size={17} />
                Watch again
              </button>
            </div>
            {next && autoNext && (
              <button className="subtle-button" onClick={stopCountdown}>
                Stay here
              </button>
            )}
          </div>
        )}
      </div>
      <div className="player-controls">
        <label>
          Playback
          <select
            aria-label="Playback mode"
            value={mode}
            onChange={(e) => {
              setError('')
              if (e.target.value === 'direct') setAudio(undefined)
              setMode(e.target.value as typeof mode)
            }}
          >
            <option value="auto">Auto · adaptive</option>
            <option value="direct">Original file</option>
            {session?.sourceCodec === 'h264' && (
              <option value="remux">Remux · preserve video</option>
            )}
          </select>
        </label>
        {mode === 'auto' && (
          <label>
            Quality cap
            <select
              aria-label="Quality cap"
              value={cap ?? 0}
              onChange={(e) => {
                const value = Number(e.target.value) || null
                setCap(value)
                updatePreference({ qualityCap: value })
              }}
            >
              <option value={0}>Auto · highest stable</option>
              {[
                ...new Set([
                  ...(session?.levels ?? []).map((l) => l.height),
                  ...(cap == null ? [] : [cap]),
                ]),
              ]
                .sort((a, b) => a - b)
                .map((height) => (
                  <option key={height} value={height}>
                    Up to {height}p
                  </option>
                ))}
            </select>
          </label>
        )}
        <div className="player-track-select">
          <Subtitles size={19} />
          <label htmlFor="subtitle-track">Subtitles</label>
          <select
            id="subtitle-track"
            value={selected}
            onChange={(e) => {
              setSubtitle(e.target.value)
              updatePreference({
                subtitleLanguage: subtitles.find((t) => t.id === e.target.value)?.language ?? 'off',
              })
            }}
          >
            <option value="off">Off</option>
            {subtitles.map((t) => (
              <option key={t.id} value={t.id} disabled={!t.supported}>
                {t.language === 'pt-PT' ? 'Português (Portugal)' : t.label}
                {t.supported ? '' : ' · Requires burn-in'}
              </option>
            ))}
          </select>
        </div>
        <div className="player-track-select">
          <Volume2 size={18} />
          <label htmlFor="audio-track">Audio</label>
          <select
            id="audio-track"
            value={audio ?? session?.selectedAudio ?? ''}
            onChange={(e) => {
              const index = Number(e.target.value),
                track = session?.audio.find((t) => t.index === index)
              setError('')
              setMode(mode === 'direct' ? 'auto' : mode)
              setAudio(index)
              if (track) updatePreference({ audioLanguage: track.language, audioRole: track.role })
            }}
          >
            {session?.audio.map((t) => (
              <option key={t.id} value={t.index}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
        <button
          className="text-button fullscreen-button"
          onClick={() =>
            video.current
              ?.requestFullscreen()
              .catch(() => app.notify('Fullscreen is unavailable in this browser.'))
          }
        >
          <Maximize size={17} />
          Fullscreen
        </button>
      </div>
      {mode === 'remux' && session && (
        <label className="remux-seek">
          Position · {Math.round(Math.min(position, session.duration))} /{' '}
          {Math.round(session.duration)} seconds
          <input
            aria-label="Seek remux playback"
            type="range"
            min={0}
            max={session.duration - 0.1}
            step={1}
            value={Math.min(position, session.duration - 0.1)}
            onChange={(e) => {
              completed.current = false
              setEnded(false)
              setSeek({ position: Number(e.target.value), sequence: (seek?.sequence ?? 0) + 1 })
            }}
          />
        </label>
      )}
      <div className="player-bottom">
        <span>
          <CheckCircle2 size={15} />
          {saved ? 'Progress saved for' : 'Watching as'} {app.profile?.name}
        </span>
        <details>
          <summary>Playback details</summary>
          <p>
            {mode === 'auto'
              ? 'Adaptive HLS'
              : mode === 'remux'
                ? 'Video copied · selected audio normalized'
                : 'Original file'}{' '}
            · {quality} · {session?.sourceCodec ?? 'Inspecting source'}
          </p>
          <p>
            Time to playback: {firstFrame == null ? '—' : `${firstFrame} ms`} · Buffer waits:{' '}
            {stalls} · Buffer: {Math.round(buffer)} sec · Throughput estimate:{' '}
            {Math.round(bandwidth / 1000)} kbps
          </p>
          <p>
            Auto includes server encoding time in measured delivery. Subtitle selection does not
            establish synchronization or language verification.
          </p>
        </details>
      </div>
    </main>
  )
}
