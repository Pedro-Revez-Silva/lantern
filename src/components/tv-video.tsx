import { useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { RefreshCw } from 'lucide-react'
import { useApp } from '../lib/client'
import type { TvChannel, TvPlayback } from '../lib/types'
import { liveQualityCap, liveTrackName, type LiveQuality } from '../lib/live-playback'

export function TvVideo({
  channel,
  suspended = false,
}: {
  channel: TvChannel
  suspended?: boolean
}) {
  const app = useApp(),
    video = useRef<HTMLVideoElement>(null),
    engine = useRef<Hls | null>(null),
    qualityCap = useRef(-1),
    qualityLimit = useRef<LiveQuality | null>(null),
    audioChoice = useRef<{ name: string; lang?: string } | null>(null),
    subtitleChoice = useRef<{ name: string; lang?: string } | null | undefined>(undefined),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0),
    [quality, setQuality] = useState(-1),
    [levels, setLevels] = useState<{ height: number; bitrate: number }[]>([]),
    [audio, setAudio] = useState<{ name: string; lang?: string }[]>([]),
    [audioIndex, setAudioIndex] = useState(-1),
    [subtitles, setSubtitles] = useState<{ name: string; lang?: string }[]>([]),
    [subtitleIndex, setSubtitleIndex] = useState(-1)
  const [stopped, setStopped] = useState(false),
    [tuning, setTuning] = useState(false)
  const request = app.request
  const source = `/api/tv/stream/${encodeURIComponent(channel.id)}?profile=${encodeURIComponent(app.profile!.id)}`
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false,
      session: TvPlayback | null = null,
      heartbeat: ReturnType<typeof setInterval> | null = null
    setError('')
    setLevels([])
    setAudio([])
    setSubtitles([])
    setAudioIndex(-1)
    setSubtitleIndex(-1)
    if (suspended || stopped) {
      el.pause()
      el.removeAttribute('src')
      el.load()
      return
    }
    const release = () => {
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = null
      }
      if (session) void request(`tv/session/${session.id}`, { method: 'DELETE' }).catch(() => {})
    }
    const ended = () => {
      if (!cancelled && !channel.sample) {
        release()
        setError('The live source ended. Retry the channel.')
      }
    }
    el.addEventListener('ended', ended)
    const failed = () => {
      if (!cancelled && el.error) {
        release()
        setTuning(false)
        setError('This stream cannot be decoded by the browser, or the source is unavailable.')
      }
    }
    el.addEventListener('error', failed)
    const start = async () => {
      setTuning(true)
      let streamSource = source
      if (!channel.sample) {
        session = await request<TvPlayback>(`tv/playback/${encodeURIComponent(channel.id)}`, {
          method: 'POST',
          body: '{}',
        })
        if (cancelled) {
          release()
          return
        }
        streamSource = session.streamUrl
        heartbeat = setInterval(() => {
          void request(`tv/session/${session!.id}`, { method: 'POST', body: '{}' }).catch((e) => {
            if (!cancelled) {
              release()
              engine.current?.stopLoad()
              el.pause()
              el.removeAttribute('src')
              el.load()
              setError((e as Error).message)
            }
          })
        }, 15000)
      }
      if (channel.format === 'file') {
        el.src = streamSource
        setTuning(false)
        el.play().catch(() => {})
        return
      }
      const { default: Hls } = await import('hls.js')
      if (cancelled) return
      if (!Hls.isSupported()) {
        if (el.canPlayType('application/vnd.apple.mpegurl')) {
          el.src = streamSource
          setTuning(false)
          el.play().catch(() => {})
          return
        }
        release()
        setError('This browser does not support this channel’s HLS playback.')
        return
      }
      const hls = new Hls({
        enableWorker: true,
        workerPath: workerUrl,
        maxBufferLength: 30,
        backBufferLength: 30,
      })
      engine.current = hls
      const syncAudio = () => {
        setAudio(hls.audioTracks.map((t) => ({ name: t.name, lang: t.lang })))
        const chosen = hls.audioTracks.findIndex(
          (t) =>
            audioChoice.current &&
            t.name === audioChoice.current.name &&
            t.lang === audioChoice.current.lang,
        )
        if (chosen >= 0 && hls.audioTrack !== chosen) hls.audioTrack = chosen
        setAudioIndex(chosen >= 0 ? chosen : hls.audioTrack)
      }
      const syncSubtitles = () => {
        setSubtitles(hls.subtitleTracks.map((t) => ({ name: t.name, lang: t.lang })))
        const chosen = hls.subtitleTracks.findIndex(
          (t) =>
            subtitleChoice.current &&
            t.name === subtitleChoice.current.name &&
            t.lang === subtitleChoice.current.lang,
        )
        if (subtitleChoice.current !== undefined) {
          hls.subtitleTrack = chosen
          hls.subtitleDisplay = chosen >= 0
          setSubtitleIndex(chosen)
        } else setSubtitleIndex(hls.subtitleTrack)
      }
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncAudio)
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, syncSubtitles)
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        setTuning(false)
        const next = hls.levels.map((l) => ({ height: l.height, bitrate: l.bitrate }))
        qualityCap.current = liveQualityCap(next, qualityLimit.current)
        setLevels(next)
        setQuality(qualityCap.current)
        if (qualityCap.current === -2) {
          hls.stopLoad()
          el.pause()
          release()
          setError(
            'No available live quality fits your saved cap. Choose a different cap to continue.',
          )
          return
        }
        hls.autoLevelCapping = qualityCap.current
        syncAudio()
        syncSubtitles()
        el.play().catch(() => {})
      })
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_, data) => setAudioIndex(data.id))
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          hls.stopLoad()
          release()
          setError(
            'The channel could not continue. Retry the stream, or check the source and codec support.',
          )
        }
      })
      hls.loadSource(streamSource)
      hls.attachMedia(el)
    }
    start().catch((e) => {
      release()
      if (!cancelled) {
        setTuning(false)
        setError((e as Error).message || 'The channel could not be opened. Try again.')
      }
    })
    return () => {
      cancelled = true
      el.removeEventListener('ended', ended)
      el.removeEventListener('error', failed)
      if (heartbeat) clearInterval(heartbeat)
      release()
      engine.current?.destroy()
      engine.current = null
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
  }, [source, attempt, channel.format, channel.id, channel.sample, suspended, stopped, request])
  return (
    <div className="tv-player" style={{ display: suspended ? 'none' : undefined }}>
      <video
        ref={video}
        controls
        playsInline
        autoPlay
        loop={channel.sample}
        aria-label={`${channel.name} player`}
      />
      {tuning && !error && !stopped && (
        <p className="field-hint" role="status">
          Preparing your channel…
        </p>
      )}
      {error && (
        <div className="tv-playback-error" role="alert">
          <p>{error}</p>
          <button className="button secondary compact" onClick={() => setAttempt((v) => v + 1)}>
            <RefreshCw size={16} />
            Retry stream
          </button>
        </div>
      )}
      <div className="tv-playback-controls">
        {!channel.sample && (
          <button className="text-button" onClick={() => setStopped((v) => !v)}>
            {stopped ? 'Resume live TV' : 'Stop channel'}
          </button>
        )}
        <span>
          {channel.sample ? 'Trailer loop' : levels.length ? 'Adaptive HLS' : 'Device playback'}
        </span>
        {levels.length > 0 && (
          <label>
            Quality cap
            <select
              aria-label="Live TV quality cap"
              value={quality}
              onChange={(e) => {
                const value = Number(e.target.value)
                qualityCap.current = value
                qualityLimit.current = value < 0 ? null : levels[value]
                if (quality === -2) setAttempt((v) => v + 1)
                setQuality(value)
                if (engine.current) {
                  engine.current.autoLevelCapping = value
                  engine.current.currentLevel = -1
                }
              }}
            >
              {quality === -2 && (
                <option value={-2} disabled>
                  Saved cap unavailable
                </option>
              )}
              <option value={-1}>Auto · adaptive</option>
              {levels.map((level, i) => (
                <option key={i} value={i}>
                  Up to{' '}
                  {level.height ? `${level.height}p` : `${Math.round(level.bitrate / 1000)} kbps`}
                </option>
              ))}
            </select>
          </label>
        )}
        {audio.length > 1 && (
          <label>
            Audio
            <select
              aria-label="Live TV audio"
              value={audioIndex}
              onChange={(e) => {
                const index = Number(e.target.value)
                setAudioIndex(index)
                audioChoice.current = audio[index] ?? null
                if (engine.current) engine.current.audioTrack = index
              }}
            >
              {audio.map((track, i) => (
                <option key={i} value={i}>
                  {liveTrackName(track, i)}
                </option>
              ))}
            </select>
          </label>
        )}
        {subtitles.length > 0 && (
          <label>
            Subtitles
            <select
              aria-label="Live TV subtitles"
              value={subtitleIndex}
              onChange={(e) => {
                const index = Number(e.target.value)
                setSubtitleIndex(index)
                subtitleChoice.current = subtitles[index] ?? null
                if (engine.current) {
                  engine.current.subtitleTrack = index
                  engine.current.subtitleDisplay = index >= 0
                }
              }}
            >
              <option value={-1}>Off</option>
              {subtitles.map((track, i) => (
                <option key={i} value={i}>
                  {track.name || track.lang || `Track ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  )
}
