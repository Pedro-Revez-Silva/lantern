import { useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { RefreshCw } from 'lucide-react'
import { useApp } from '../lib/client'
import type { TvChannel } from '../lib/types'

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
  const source = `/api/tv/stream/${encodeURIComponent(channel.id)}?profile=${encodeURIComponent(app.profile!.id)}`
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false
    setError('')
    setLevels([])
    setAudio([])
    setSubtitles([])
    setAudioIndex(-1)
    setSubtitleIndex(-1)
    if (suspended) {
      el.pause()
      el.removeAttribute('src')
      el.load()
      return
    }
    const start = async () => {
      if (channel.format === 'transport') {
        setError(
          'This channel provides a raw transport stream. Server remuxing is needed before this browser can play it.',
        )
        return
      }
      if (channel.format === 'file') {
        el.src = source
        el.play().catch(() => {})
        return
      }
      const { default: Hls } = await import('hls.js')
      if (cancelled) return
      if (!Hls.isSupported()) {
        if (el.canPlayType('application/vnd.apple.mpegurl')) {
          el.src = source
          el.play().catch(() => {})
          return
        }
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
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        qualityCap.current = Math.min(qualityCap.current, hls.levels.length - 1)
        hls.autoLevelCapping = qualityCap.current
        setQuality(qualityCap.current)
        setLevels(hls.levels.map((l) => ({ height: l.height, bitrate: l.bitrate })))
        setAudio(hls.audioTracks.map((t) => ({ name: t.name, lang: t.lang })))
        setAudioIndex(hls.audioTrack)
        setSubtitles(hls.subtitleTracks.map((t) => ({ name: t.name, lang: t.lang })))
        const chosenAudio = hls.audioTracks.findIndex(
          (t) =>
            audioChoice.current &&
            t.name === audioChoice.current.name &&
            t.lang === audioChoice.current.lang,
        )
        if (chosenAudio >= 0) {
          hls.audioTrack = chosenAudio
          setAudioIndex(chosenAudio)
        }
        const chosenSubtitle = hls.subtitleTracks.findIndex(
          (t) =>
            subtitleChoice.current &&
            t.name === subtitleChoice.current.name &&
            t.lang === subtitleChoice.current.lang,
        )
        if (subtitleChoice.current !== undefined) {
          hls.subtitleTrack = chosenSubtitle
          hls.subtitleDisplay = chosenSubtitle >= 0
          setSubtitleIndex(chosenSubtitle)
        } else setSubtitleIndex(hls.subtitleTrack)
        el.play().catch(() => {})
      })
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_, data) => setAudioIndex(data.id))
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          hls.stopLoad()
          setError(
            'The channel could not continue. Retry the stream, or check the source and codec support.',
          )
        }
      })
      hls.loadSource(source)
      hls.attachMedia(el)
    }
    start().catch(() => {
      if (!cancelled) setError('The channel could not be opened. Try again.')
    })
    return () => {
      cancelled = true
      engine.current?.destroy()
      engine.current = null
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
  }, [source, attempt, channel.format, suspended])
  return (
    <div className="tv-player" style={{ display: suspended ? 'none' : undefined }}>
      <video
        ref={video}
        controls
        playsInline
        autoPlay
        loop={channel.sample}
        aria-label={`${channel.name} player`}
        onError={() => {
          if (!suspended)
            setError('This stream cannot be decoded by the browser, or the source is unavailable.')
        }}
      />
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
                setQuality(value)
                if (engine.current) {
                  engine.current.autoLevelCapping = value
                  engine.current.currentLevel = -1
                }
              }}
            >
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
                  {track.name || track.lang || `Track ${i + 1}`}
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
