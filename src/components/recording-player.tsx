import { useEffect, useRef, useState } from 'react'
import { usePlaybackKeys } from '../lib/playback-keyboard'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { api, useApp } from '../lib/client'
import type { Recording } from '../lib/types'
import {
  RECORDING_VIEWER_LOST,
  RECORDING_VIEWER_UNSUPPORTED,
  RecordingViewerLease,
  legacyRecordingMaster,
  recordingViewerMode,
} from '../lib/recording-viewers'
import { liveQualityCap, liveTrackName, type LiveQuality } from '../lib/live-playback'
import { PROGRESS_DRAIN_MS, progressOwner, settleWithin } from '../lib/playback-progress'
const locale = (value?: string) =>
  ({ eng: 'en', por: 'pt', spa: 'es', fra: 'fr' })[value?.toLowerCase() ?? ''] ??
  value?.replace('_', '-').toLowerCase()
export function RecordingPlayer({ recording: r }: { recording: Recording }) {
  const app = useApp(),
    video = useRef<HTMLVideoElement>(null),
    engine = useRef<Hls | null>(null),
    [error, setError] = useState(''),
    [finished, setFinished] = useState(false),
    [attempt, setAttempt] = useState(0),
    [levels, setLevels] = useState<LiveQuality[]>([]),
    [quality, setQuality] = useState(-1),
    [audio, setAudio] = useState<{ name: string; lang?: string }[]>([]),
    [audioIndex, setAudioIndex] = useState(-1),
    [subtitles, setSubtitles] = useState<{ name: string; lang?: string }[]>([]),
    [subtitleIndex, setSubtitleIndex] = useState(-1)
  const audioChoice = useRef<{ name: string; lang?: string } | null>(null),
    subtitleChoice = useRef<{ name: string; lang?: string } | null | undefined>(undefined)
  usePlaybackKeys(video, !error && !finished)
  const request = app.request,
    progress = app.progress,
    profile = app.profile!.id,
    start = useRef(r.completed ? 0 : r.position),
    // Read once per attempt: routine detail polls must not reopen a viewer.
    advertised = useRef(r.viewerProtocol),
    // A late media error from a torn-down attempt must not replace its message.
    failure = useRef<(message: string) => void>(() => {})
  // Runs before the playback effect, so an explicit Retry uses the latest advertisement.
  useEffect(() => {
    advertised.current = r.viewerProtocol
  })
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false,
      torn = false,
      loaded = false,
      hls: Hls | null = null,
      nativeLoaded: (() => void) | null = null
    const mode = recordingViewerMode({ viewerProtocol: advertised.current })
    // Viewer calls always carry the profile captured for this attempt, never a later one.
    const lease =
      mode === 'tracked'
        ? new RecordingViewerLease(r.id, profile, (path, method) =>
            method === 'DELETE'
              ? api(path, { method, body: '{}', keepalive: true }, profile)
              : request(path, { method, body: '{}' }),
          )
        : null
    setError('')
    setFinished(false)
    // One owner per attempt: saves are captured with this attempt's profile and
    // the media clock at that moment, sent in order, and drained (bounded)
    // before the viewer closes. Known viewer loss drops unsent saves instead.
    const owner = progressOwner(`recording:${r.id}`)
    let lost = false
    const save = (completed?: boolean, final = completed === true) => {
      if (lost || !el.readyState || !Number.isFinite(el.currentTime)) return
      void progress.enqueue({
        owner,
        profile,
        path: `recordings/${r.id}/progress`,
        body: JSON.stringify({
          position: el.currentTime,
          ...(completed === undefined ? {} : { completed }),
        }),
        kind: final ? 'final' : 'partial',
      })
    }
    const ended = () => {
        save(true)
        if (!lease) return
        // A tracked viewer ends with its playback: clear it and offer an explicit replay.
        teardown(true)
        start.current = 0
        setFinished(true)
      },
      pause = () => save(),
      timer = setInterval(() => {
        if (!el.paused) save()
      }, 10000)
    el.addEventListener('ended', ended)
    el.addEventListener('pause', pause)
    // Idempotent local teardown, then close. Keeps the position for an explicit Retry.
    const teardown = (saved = false) => {
      if (torn) return
      torn = true
      // The final position is captured before the media is cleared below.
      if (!saved) save(undefined, true)
      // Renewal stops now; the viewer itself stays until the saves drain.
      lease?.stopRenewal()
      clearInterval(timer)
      el.removeEventListener('ended', ended)
      el.removeEventListener('pause', pause)
      if (nativeLoaded) el.removeEventListener('loadedmetadata', nativeLoaded)
      if (loaded && Number.isFinite(el.currentTime)) start.current = el.currentTime
      const engineNow = hls
      hls = null
      engineNow?.destroy()
      if (engine.current === engineNow) engine.current = null
      el.pause()
      el.removeAttribute('src')
      el.load()
      // Bounded: after the deadline unsent saves are abandoned (nothing of this
      // attempt starts afterwards) and the original close is always sent.
      const drained = progress.drain(profile, owner, PROGRESS_DRAIN_MS).then((state) => {
        if (state === 'timeout') progress.abandon(profile, owner)
      })
      void settleWithin([drained], PROGRESS_DRAIN_MS).then(() => {
        progress.abandon(profile, owner)
        if (lease) void lease.close()
      })
    }
    const fail = (message: string) => {
      if (cancelled || torn) return
      teardown()
      setError(message)
    }
    failure.current = fail
    void (async () => {
      if (mode === 'unsupported') throw Error(RECORDING_VIEWER_UNSUPPORTED)
      // Start the viewer alongside the module and preferences; no media opens before it is checked.
      const [{ default: Hls }, prefs, viewer] = await Promise.all([
        import('hls.js'),
        request<{ qualityCap: number | null; audioLanguage: string; subtitleLanguage: string }>(
          'preferences',
        ),
        lease ? lease.open() : null,
      ])
      if (cancelled || torn || (lease && !viewer)) return
      const source = viewer ? viewer.masterUrl : legacyRecordingMaster(r.id, profile)
      lease?.heartbeats(() => {
        // Known loss: unsent saves are dropped and no final position is written.
        lost = true
        progress.abandon(profile, owner)
        fail(RECORDING_VIEWER_LOST)
      })
      if (!Hls.isSupported()) {
        if (el.canPlayType('application/vnd.apple.mpegurl')) {
          el.src = source
          nativeLoaded = () => {
            loaded = true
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
        loaded = true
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
        // Stop and clear rather than leave a frozen picture; Retry resumes here.
        if (data.fatal) fail('This recording could not continue. Check the media or try again.')
      })
      hls.loadSource(source)
      hls.attachMedia(el)
    })().catch((e) => fail((e as Error).message))
    return () => {
      cancelled = true
      teardown()
    }
  }, [r.id, profile, attempt, request, progress])
  return (
    <div className="tv-player">
      <video
        ref={video}
        controls
        autoPlay
        playsInline
        aria-label={`${r.title} recording player`}
        onError={() => failure.current('This recording cannot be decoded by this browser.')}
      />
      {finished && !error && (
        <div className="tv-playback-error" role="status">
          <p>Finished.</p>
          <button className="button secondary compact" onClick={() => setAttempt((v) => v + 1)}>
            Play again
          </button>
        </div>
      )}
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
                  // Only a live engine recovers from the cap message; a stopped player keeps Retry.
                  setError('')
                }
                void request('preferences', {
                  method: 'POST',
                  body: JSON.stringify({
                    qualityCap: index < 0 ? null : levels[index].height || null,
                  }),
                }).catch(() => {})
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
