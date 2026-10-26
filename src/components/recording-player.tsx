import { useEffect, useRef, useState } from 'react'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { useApp } from '../lib/client'
import type { Recording } from '../lib/types'
import { liveQualityCap, liveTrackName, type LiveQuality } from '../lib/live-playback'
const locale = (value?: string) =>
  ({ eng: 'en', por: 'pt', spa: 'es', fra: 'fr' })[value?.toLowerCase() ?? ''] ??
  value?.replace('_', '-').toLowerCase()
export function RecordingPlayer({ recording: r }: { recording: Recording }) {
  const app = useApp(),
    video = useRef<HTMLVideoElement>(null),
    engine = useRef<Hls | null>(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0),
    [levels, setLevels] = useState<LiveQuality[]>([]),
    [quality, setQuality] = useState(-1),
    [audio, setAudio] = useState<{ name: string; lang?: string }[]>([]),
    [audioIndex, setAudioIndex] = useState(-1),
    [subtitles, setSubtitles] = useState<{ name: string; lang?: string }[]>([]),
    [subtitleIndex, setSubtitleIndex] = useState(-1)
  const audioChoice = useRef<{ name: string; lang?: string } | null>(null),
    subtitleChoice = useRef<{ name: string; lang?: string } | null | undefined>(undefined)
  const request = app.request,
    profile = app.profile!.id,
    start = useRef(r.completed ? 0 : r.position)
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false,
      hls: Hls | null = null,
      nativeLoaded: (() => void) | null = null
    setError('')
    const save = (completed?: boolean) => {
      if (el.readyState && Number.isFinite(el.currentTime))
        void request(`recordings/${r.id}/progress`, {
          method: 'POST',
          body: JSON.stringify({
            position: el.currentTime,
            ...(completed === undefined ? {} : { completed }),
          }),
        }).catch(() => {})
    }
    const ended = () => save(true),
      pause = () => save(),
      timer = setInterval(() => {
        if (!el.paused) save()
      }, 10000)
    el.addEventListener('ended', ended)
    el.addEventListener('pause', pause)
    void (async () => {
      const [{ default: Hls }, prefs] = await Promise.all([
        import('hls.js'),
        request<{ qualityCap: number | null; audioLanguage: string; subtitleLanguage: string }>(
          'preferences',
        ),
      ])
      if (cancelled) return
      const source = `/api/recordings/${r.id}/master.m3u8?profile=${profile}`
      if (!Hls.isSupported()) {
        if (el.canPlayType('application/vnd.apple.mpegurl')) {
          el.src = source
          nativeLoaded = () => {
            el.currentTime = start.current
            el.play().catch(() => {})
          }
          el.addEventListener('loadedmetadata', nativeLoaded, { once: true })
          return
        }
        throw Error('This browser does not support this recording’s HLS playback.')
      }
      hls = new Hls({
        enableWorker: true,
        workerPath: workerUrl,
        startPosition: start.current,
        maxBufferLength: 30,
        backBufferLength: 30,
      })
      engine.current = hls
      const syncAudio = () => {
        if (!hls) return
        setAudio(hls.audioTracks.map((t) => ({ name: t.name, lang: t.lang })))
        const index = hls.audioTracks.findIndex((t) =>
          audioChoice.current
            ? t.name === audioChoice.current.name &&
              locale(t.lang) === locale(audioChoice.current.lang)
            : locale(t.lang) === locale(prefs.audioLanguage),
        )
        if (index >= 0 && (audioChoice.current || prefs.audioLanguage !== 'original'))
          hls.audioTrack = index
        setAudioIndex(hls.audioTrack)
      }
      const syncSubtitles = () => {
        if (!hls) return
        setSubtitles(hls.subtitleTracks.map((t) => ({ name: t.name, lang: t.lang })))
        const index =
          subtitleChoice.current === null ||
          (subtitleChoice.current === undefined && prefs.subtitleLanguage === 'off')
            ? -1
            : hls.subtitleTracks.findIndex((t) =>
                subtitleChoice.current
                  ? t.name === subtitleChoice.current.name &&
                    locale(t.lang) === locale(subtitleChoice.current.lang)
                  : locale(t.lang) === locale(prefs.subtitleLanguage),
              )
        hls.subtitleTrack = index
        hls.subtitleDisplay = index >= 0
        setSubtitleIndex(index)
      }
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, syncAudio)
      hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, syncSubtitles)
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_, data) => setAudioIndex(data.id))
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!hls) return
        const next = hls.levels.map((l) => ({ height: l.height, bitrate: l.bitrate })),
          cap = liveQualityCap(
            next,
            prefs.qualityCap ? { height: prefs.qualityCap, bitrate: 0 } : null,
          )
        setLevels(next)
        setQuality(cap)
        if (cap === -2) {
          hls.stopLoad()
          setError('No recording quality fits your saved cap. Choose a different cap.')
          return
        }
        hls.autoLevelCapping = cap
        syncAudio()
        syncSubtitles()
        el.play().catch(() => {})
      })
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          hls?.stopLoad()
          setError('This recording could not continue. Check the media or try again.')
        }
      })
      hls.loadSource(source)
      hls.attachMedia(el)
    })().catch((e) => {
      if (!cancelled) setError((e as Error).message)
    })
    return () => {
      cancelled = true
      save()
      clearInterval(timer)
      el.removeEventListener('ended', ended)
      el.removeEventListener('pause', pause)
      if (nativeLoaded) el.removeEventListener('loadedmetadata', nativeLoaded)
      start.current = el.currentTime
      hls?.destroy()
      engine.current = null
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
  }, [r.id, profile, attempt, request])
  return (
    <div className="tv-player">
      <video
        ref={video}
        controls
        autoPlay
        playsInline
        aria-label={`${r.title} recording player`}
        onError={() => setError('This recording cannot be decoded by this browser.')}
      />
      {error && (
        <div className="tv-playback-error" role="alert">
          <p>{error}</p>
          <button className="button secondary compact" onClick={() => setAttempt((v) => v + 1)}>
            Retry playback
          </button>
        </div>
      )}
      <div className="tv-playback-controls">
        {levels.length > 0 && (
          <label>
            Quality cap
            <select
              aria-label="Recording quality cap"
              value={quality}
              onChange={(e) => {
                const index = Number(e.target.value)
                setQuality(index)
                if (engine.current) {
                  engine.current.autoLevelCapping = index
                  engine.current.currentLevel = -1
                  engine.current.startLoad(video.current?.currentTime)
                }
                void request('preferences', {
                  method: 'POST',
                  body: JSON.stringify({
                    qualityCap: index < 0 ? null : levels[index].height || null,
                  }),
                }).catch(() => {})
                setError('')
              }}
            >
              {quality === -2 && (
                <option value={-2} disabled>
                  Saved cap unavailable
                </option>
              )}
              <option value={-1}>Auto · adaptive</option>
              {levels.map((l, i) => (
                <option value={i} key={i}>
                  Up to {l.height ? `${l.height}p` : `${Math.round(l.bitrate / 1000)} kbps`}
                </option>
              ))}
            </select>
          </label>
        )}
        {audio.length > 1 && (
          <label>
            Audio
            <select
              aria-label="Recording audio"
              value={audioIndex}
              onChange={(e) => {
                const i = Number(e.target.value)
                setAudioIndex(i)
                audioChoice.current = audio[i] ?? null
                if (engine.current) engine.current.audioTrack = i
                void request('preferences', {
                  method: 'POST',
                  body: JSON.stringify({ audioLanguage: locale(audio[i]?.lang) || 'original' }),
                }).catch(() => {})
              }}
            >
              {audio.map((t, i) => (
                <option value={i} key={i}>
                  {liveTrackName(t, i)}
                </option>
              ))}
            </select>
          </label>
        )}
        {subtitles.length > 0 && (
          <label>
            Subtitles
            <select
              aria-label="Recording subtitles"
              value={subtitleIndex}
              onChange={(e) => {
                const i = Number(e.target.value)
                setSubtitleIndex(i)
                subtitleChoice.current = i < 0 ? null : subtitles[i]
                if (engine.current) {
                  engine.current.subtitleTrack = i
                  engine.current.subtitleDisplay = i >= 0
                }
                void request('preferences', {
                  method: 'POST',
                  body: JSON.stringify({
                    subtitleLanguage: i < 0 ? 'off' : locale(subtitles[i]?.lang) || 'off',
                  }),
                }).catch(() => {})
              }}
            >
              <option value={-1}>Off</option>
              {subtitles.map((t, i) => (
                <option value={i} key={i}>
                  {liveTrackName(t, i)}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
    </div>
  )
}
