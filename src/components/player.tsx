import { useCallback, useEffect, useRef, useState } from 'react'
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
import type { Title } from '../lib/types'
import { Gate } from './auth'
import { ErrorState, Loading } from './ui'

type BrowserAudioTrack = { id: string; label: string; language: string; enabled: boolean }
type MediaWithTracks = HTMLVideoElement & { audioTracks?: ArrayLike<BrowserAudioTrack> }
export function PlayerPage({ id, episode }: { id: string; episode?: string }) {
  return (
    <Gate>
      <PlayerContent key={`${id}:${episode ?? ''}`} id={id} episode={episode} />
    </Gate>
  )
}
function PlayerContent({ id, episode }: { id: string; episode?: string }) {
  const app = useApp(),
    navigate = useNavigate(),
    client = useQueryClient(),
    title = useData<Title>('title', `titles/${id}`),
    preferences = useData<{ subtitleLanguage: string; audioLanguage: string }>('preferences')
  const video = useRef<MediaWithTracks>(null),
    loaded = useRef(false),
    lastSave = useRef(0),
    endedRef = useRef(false)
  const [sessionSeed] = useState(
    () =>
      globalThis.crypto?.randomUUID?.() ??
      `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  )
  const [error, setError] = useState(''),
    [ended, setEnded] = useState(false),
    [autoNext, setAutoNext] = useState(true),
    [countdown, setCountdown] = useState(5),
    [subtitle, setSubtitle] = useState<string | null>(null)
  const [audioTracks, setAudioTracks] = useState<BrowserAudioTrack[]>([]),
    [audio, setAudio] = useState(''),
    [stalls, setStalls] = useState(0),
    [firstFrame, setFirstFrame] = useState<number | null>(null),
    [saved, setSaved] = useState(false)
  const started = useRef(typeof performance !== 'undefined' ? performance.now() : 0)
  const t = title.data
  const currentEpisode =
    t?.kind === 'series'
      ? episode
        ? t.episodes.find((e) => e.id === episode)
        : (t.episodes.find((e) => !e.completed) ?? t.episodes.find((e) => e.fileId))
      : undefined
  const itemId = currentEpisode?.id ?? id,
    fileId = currentEpisode?.fileId ?? (t?.kind === 'movie' ? t.fileId : null),
    tracks = currentEpisode?.subtitles ?? t?.subtitles ?? []
  const followingEpisode = t?.episodes.find(
    (e) =>
      currentEpisode &&
      (e.season > currentEpisode.season ||
        (e.season === currentEpisode.season && e.number > currentEpisode.number)),
  )
  const nextEpisode = followingEpisode?.fileId ? followingEpisode : undefined
  const preferred = preferences.data?.subtitleLanguage ?? 'en'
  const selected = subtitle ?? tracks.find((track) => track.language === preferred)?.id ?? 'off'
  const applySubtitles = useCallback(() => {
    // Select one exact sidecar, including when several files share a language.
    video.current?.querySelectorAll('track').forEach((element) => {
      element.track.mode = selected !== 'off' && element.id === selected ? 'showing' : 'disabled'
    })
  }, [selected])
  const save = useCallback(
    (complete = false) => {
      const el = video.current
      if (!el || !loaded.current || !Number.isFinite(el.duration) || el.duration <= 0)
        return Promise.resolve()
      return app
        .request(`progress/${id}`, {
          method: 'POST',
          keepalive: true,
          body: JSON.stringify({
            itemId,
            sessionKey: `${sessionSeed}:${itemId}`,
            position: el.currentTime,
            duration: el.duration,
            completed: complete || endedRef.current,
          }),
        })
        .then(() => {
          setSaved(true)
        })
        .catch((e) => {
          setSaved(false)
          if (!document.hidden) app.notify((e as Error).message)
        })
    },
    [app.request, app.notify, id, itemId, sessionSeed],
  )
  useEffect(() => {
    const persist = () => {
      save()
    }
    window.addEventListener('pagehide', persist)
    const hidden = () => {
      if (document.hidden) persist()
    }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      persist()
      window.removeEventListener('pagehide', persist)
      document.removeEventListener('visibilitychange', hidden)
      client.invalidateQueries({
        predicate: (q) =>
          ['feed', 'title', 'catalogue', 'requests', 'history'].includes(String(q.queryKey[0])),
      })
    }
  }, [save, client])
  useEffect(() => {
    const el = video.current
    if (!el) return
    applySubtitles()
    el.addEventListener('loadeddata', applySubtitles)
    return () => el.removeEventListener('loadeddata', applySubtitles)
  }, [applySubtitles, fileId, title.isPending, preferences.isPending])
  useEffect(() => {
    if (!ended || !nextEpisode || !autoNext) return
    const timer = setInterval(() => setCountdown((c) => c - 1), 1000)
    return () => clearInterval(timer)
  }, [ended, nextEpisode?.id, autoNext])
  useEffect(() => {
    if (countdown <= 0 && nextEpisode && autoNext)
      navigate({ to: '/watch/$id', params: { id }, search: { episode: nextEpisode.id } })
  }, [countdown, nextEpisode?.id, autoNext, navigate, id])
  const changeSubtitle = async (value: string) => {
    setSubtitle(value)
    try {
      await app.request('preferences', {
        method: 'POST',
        body: JSON.stringify({
          subtitleLanguage: tracks.find((track) => track.id === value)?.language ?? 'off',
          audioLanguage: 'original',
        }),
      })
      client.invalidateQueries({ queryKey: ['preferences'] })
    } catch (e) {
      app.notify((e as Error).message)
    }
  }
  const ready = () => {
    const el = video.current
    if (!el) return
    loaded.current = true
    applySubtitles()
    const position = currentEpisode?.position ?? t?.position ?? 0
    if (position > 0 && position < el.duration - 1) el.currentTime = position
    const available = Array.from(el.audioTracks ?? [])
    setAudioTracks(available)
    setAudio(available.find((track) => track.enabled)?.id ?? '')
    el.play().catch(() => {}) // Browser autoplay policy can require pressing the native Play control.
  }
  const onPlaying = () => {
    applySubtitles()
    if (firstFrame == null) setFirstFrame(Math.round(performance.now() - started.current))
  }
  if (title.isPending || preferences.isPending)
    return <Loading message="Getting your screen ready…" />
  if (title.error) return <ErrorState error={title.error} />
  if (!t || !fileId)
    return (
      <div className="player-unavailable">
        <Link to="/title/$id" params={{ id }} className="back-link">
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
        <Link to="/title/$id" params={{ id }} className="player-back" aria-label="Back to title">
          <ArrowLeft size={24} />
        </Link>
        <div>
          <h1>{t.name}</h1>
          <p>
            {currentEpisode
              ? `S${currentEpisode.season} · E${currentEpisode.number} — ${currentEpisode.name}`
              : t.sample
                ? 'Official Blender trailer'
                : `Watching as ${app.profile?.name}`}
          </p>
        </div>
        <span className="player-quality">
          {t.resolution ?? 'Original'}
          <span>ORIGINAL QUALITY</span>
        </span>
      </header>
      <div className="video-stage">
        <video
          ref={video}
          key={fileId}
          controls
          autoPlay
          playsInline
          preload="metadata"
          crossOrigin="use-credentials"
          src={`/api/stream/${fileId}?profile=${app.profile!.id}`}
          aria-label={`${t.name} video player`}
          onLoadedMetadata={ready}
          onPlaying={onPlaying}
          onWaiting={() => {
            if (loaded.current && !endedRef.current) setStalls((s) => s + 1)
          }}
          onTimeUpdate={() => {
            if (Date.now() - lastSave.current > 5000) {
              lastSave.current = Date.now()
              save()
            }
          }}
          onPause={() => save()}
          onEnded={async () => {
            endedRef.current = true
            await save(true)
            setEnded(true)
          }}
          onError={() =>
            setError(
              'This browser could not play the original file. Automatic transcoding is not available in this PoC. Try a browser-compatible H.264/AAC MP4 or WebM file.',
            )
          }
        >
          {tracks.map((track) => (
            <track
              key={track.id}
              id={track.id}
              kind="subtitles"
              src={`/api/subtitles/${track.id}?profile=${app.profile!.id}`}
              srcLang={track.language}
              label={track.label}
              default={track.id === selected}
              onLoad={applySubtitles}
            />
          ))}
        </video>
        {error && (
          <div className="player-overlay">
            <h2>We couldn’t get this one playing.</h2>
            <p>{error}</p>
            <Link to="/title/$id" params={{ id }} className="button secondary">
              <ArrowLeft size={16} />
              Back to title
            </Link>
          </div>
        )}
        {ended && !error && (
          <div className="player-overlay">
            <span className="eyebrow">
              {nextEpisode ? 'KEEP THE EVENING GOING' : 'THAT’S A WRAP'}
            </span>
            <h2>{nextEpisode ? 'Up next.' : 'A good story stays with you.'}</h2>
            <p>{nextEpisode ? nextEpisode.name : 'Your progress is saved to your profile.'}</p>
            <div className="title-actions">
              {nextEpisode ? (
                <Link
                  className="button primary"
                  to="/watch/$id"
                  params={{ id }}
                  search={{ episode: nextEpisode.id }}
                >
                  <Play size={18} fill="currentColor" />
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
                  endedRef.current = false
                  setEnded(false)
                  if (video.current) {
                    video.current.currentTime = 0
                    video.current.play()
                  }
                }}
              >
                <RotateCcw size={17} />
                Watch again
              </button>
            </div>
            {nextEpisode && autoNext && (
              <button className="subtle-button" onClick={() => setAutoNext(false)}>
                Cancel autoplay
              </button>
            )}
          </div>
        )}
      </div>
      <div className="player-toolbar">
        <div className="player-track-select">
          <Subtitles size={18} />
          <label htmlFor="subtitle-track">Subtitles</label>
          <select
            id="subtitle-track"
            value={selected}
            onChange={(e) => changeSubtitle(e.target.value)}
          >
            <option value="off">Off</option>
            {tracks.map((track) => (
              <option key={track.id} value={track.id}>
                {track.label}
              </option>
            ))}
          </select>
        </div>
        <div className="player-track-select">
          <Volume2 size={18} />
          {audioTracks.length > 1 ? (
            <>
              <label htmlFor="audio-track">Audio</label>
              <select
                id="audio-track"
                value={audio}
                onChange={(e) => {
                  setAudio(e.target.value)
                  for (const track of Array.from(video.current?.audioTracks ?? []))
                    track.enabled = track.id === e.target.value
                }}
              >
                {audioTracks.map((track) => (
                  <option key={track.id} value={track.id}>
                    {track.label || track.language || 'Original'}
                  </option>
                ))}
              </select>
            </>
          ) : (
            <span>Original audio</span>
          )}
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
      <div className="player-bottom">
        <span>
          <CheckCircle2 size={15} />
          {saved ? 'Progress saved for' : 'Watching as'} {app.profile?.name}
        </span>
        <details>
          <summary>Playback details</summary>
          <p>
            Original file · {t.resolution ?? 'Resolution not reported'} · Adaptive bitrate
            unavailable
          </p>
          <p>
            Time to playback: {firstFrame == null ? '—' : `${firstFrame} ms`} · Buffer waits:{' '}
            {stalls}
          </p>
          <p>
            Multiple audio tracks depend on browser support. Sample captions test selection and
            persistence, not subtitle quality.
          </p>
        </details>
      </div>
    </main>
  )
}
