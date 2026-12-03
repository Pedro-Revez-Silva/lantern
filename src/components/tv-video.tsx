import { useCallback, useEffect, useRef, useState } from 'react'
import { usePlaybackKeys } from '../lib/playback-keyboard'
import type Hls from 'hls.js'
import { programmeFailureMessage } from '../lib/tv-program-selection'
import { TUNER_PREEMPTED_MESSAGE, isTunerPreempted } from '../lib/dvr-tuner-policy'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { RefreshCw } from 'lucide-react'
import { useApp } from '../lib/client'
import type { TvChannel, TvPlayback, TvTimeshift, TvTimeshiftView } from '../lib/types'
import { liveQualityCap, liveTrackName, type LiveQuality } from '../lib/live-playback'
import {
  assumedLiveLatency,
  availableLabel,
  behindLabel,
  continuation,
  expiredAt,
  planShift,
  shiftStep,
  snapshotPosition,
  snapshotTime,
  timeshiftClock,
} from '../lib/live-timeshift'

/** hls.js anchors a snapshot at its first loaded segment's earliest decode time. */
const anchor = 'decode'

/** Pause/rewind controls bound to the current effect's lease and player. */
type ShiftActions = {
  pause: () => Promise<void>
  resume: () => Promise<void>
  move: (delta: number) => Promise<void>
  /** Continue an ended snapshot from exactly its own end. */
  next: () => Promise<void>
  live: () => Promise<void>
  oldest: () => Promise<void>
}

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
    actions = useRef<ShiftActions | null>(null),
    [error, setError] = useState(''),
    [attempt, setAttempt] = useState(0),
    [quality, setQuality] = useState(-1),
    [levels, setLevels] = useState<{ height: number; bitrate: number }[]>([]),
    [audio, setAudio] = useState<{ name: string; lang?: string }[]>([]),
    [audioIndex, setAudioIndex] = useState(-1),
    [subtitles, setSubtitles] = useState<{ name: string; lang?: string }[]>([]),
    [subtitleIndex, setSubtitleIndex] = useState(-1)
  const [stopped, setStopped] = useState(false),
    [tuning, setTuning] = useState(false),
    [shift, setShift] = useState<TvTimeshift | null>(null),
    [view, setView] = useState<TvTimeshiftView | null>(null),
    [paused, setPaused] = useState(false),
    [position, setPosition] = useState(0),
    [expired, setExpired] = useState(false),
    [shiftBusy, setShiftBusy] = useState(false),
    [shiftNote, setShiftNote] = useState(''),
    // Buffered playback was cleared and nothing is attached until the viewer chooses.
    [offAir, setOffAir] = useState(false),
    // A recording needed this tuner: nothing restarts until the viewer chooses Retry.
    [interrupted, setInterrupted] = useState(false)
  const request = app.request
  const toggleTimeshift = useCallback((paused: boolean) => {
    void (paused ? actions.current?.resume() : actions.current?.pause())
  }, [])
  usePlaybackKeys(
    video,
    !suspended && !stopped && !interrupted && !offAir && !error && !shiftBusy && !expired,
    shift?.available ? toggleTimeshift : undefined,
  )
  const source = `/api/tv/stream/${encodeURIComponent(channel.id)}?profile=${encodeURIComponent(app.profile!.id)}`
  useEffect(() => {
    const el = video.current
    if (!el) return
    let cancelled = false,
      session: TvPlayback | null = null,
      heartbeat: ReturnType<typeof setInterval> | null = null,
      // The snapshot playing now; null is ordinary live.
      current: TvTimeshiftView | null = null,
      capability: TvTimeshift | null = null,
      // Keep the expired-point choices after removing its decoder and picture.
      expiredHold = false,
      // Each pause/seek/live action supersedes any earlier one still pending.
      operation = 0,
      busy = false,
      // Audio tracks the live player offered; a paused range must offer the same.
      liveAudio: string | null = null
    setError('')
    setLevels([])
    setAudio([])
    setSubtitles([])
    setAudioIndex(-1)
    setSubtitleIndex(-1)
    setShift(null)
    setView(null)
    setPaused(false)
    setExpired(false)
    setShiftNote('')
    setOffAir(false)
    actions.current = null
    if (suspended || stopped || interrupted) {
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
    const detach = () => {
      engine.current?.destroy()
      engine.current = null
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
    /** Leave the snapshot and stop showing buffered pictures, keeping the lease. */
    const clearShift = (note: string) => {
      operation++
      current = null
      expiredHold = false
      detach()
      setView(null)
      setPaused(false)
      setExpired(false)
      setShiftNote(note)
      setOffAir(true)
    }
    /**
     * This lease was stopped for a recording: stop playback, discard every
     * pending pause/seek/live reply and wait for an explicit Retry. The lease
     * is already gone, so nothing is released or reclaimed automatically.
     */
    const stopForRecording = () => {
      if (cancelled) return
      cancelled = true
      operation++
      current = null
      expiredHold = false
      if (heartbeat) clearInterval(heartbeat)
      heartbeat = null
      session = null
      actions.current = null
      detach()
      setView(null)
      setPaused(false)
      setExpired(false)
      setShift(null)
      setShiftNote('')
      setTuning(false)
      setInterrupted(true)
    }
    /** Pipeline-clock point of the picture the player shows now. */
    const shown = (view: TvTimeshiftView) => snapshotPosition(view, el.currentTime, anchor)
    const expireShift = () => {
      if (!current) return
      const held = current,
        at = shown(held)
      clearShift('')
      expiredHold = true
      // These facts describe the expired choice; no media remains attached.
      setView(held)
      setPosition(at)
      setPaused(true)
      setExpired(true)
    }
    const updateCapability = (next: TvTimeshift | undefined) => {
      if (cancelled) return
      capability = next ?? null
      setShift(capability)
      if ((current || expiredHold) && !capability?.available) {
        // Revoked (profile limits, source or pipeline change): stop showing
        // buffered pictures at once, even while paused. Live stays one press away.
        clearShift(
          capability?.message ?? 'This paused range ended. Return to live to continue watching.',
        )
        return
      }
      if (!current) return
      if (el.paused && expiredAt(shown(current), capability?.window ?? null)) expireShift()
    }
    const ended = () => {
      if (cancelled || channel.sample) return
      // The end of a snapshot is not the end of the channel: continue forward.
      if (current) {
        void actions.current?.next()
        return
      }
      release()
      setError('The live source ended. Retry the channel.')
    }
    el.addEventListener('ended', ended)
    const failed = () => {
      if (!cancelled && el.error) {
        if (current) {
          clearShift('This paused range could not continue. Return to live to keep watching.')
          return
        }
        release()
        setTuning(false)
        setError('This stream cannot be decoded by the browser, or the source is unavailable.')
      }
    }
    el.addEventListener('error', failed)
    const time = () => {
      if (current) setPosition(shown(current))
    }
    el.addEventListener('timeupdate', time)
    // Native controls can pause too; keep the buttons truthful.
    const playing = () => {
      if (engine.current) setPaused(el.paused)
    }
    el.addEventListener('pause', playing)
    el.addEventListener('play', playing)
    let HlsClass: typeof Hls | null = null
    /** Attach the player to live or a snapshot; the lease is untouched. */
    const attach = (url: string, start?: number, play = true) => {
      engine.current?.destroy()
      engine.current = null
      // A paused snapshot must not start itself through the autoplay attribute.
      el.autoplay = play
      setOffAir(false)
      const hls = new HlsClass!({
        enableWorker: true,
        workerPath: workerUrl,
        maxBufferLength: 30,
        backBufferLength: 30,
        ...(start != null ? { startPosition: start } : {}),
      })
      engine.current = hls
      const syncAudio = () => {
        const tracks = hls.audioTracks.map((t) => ({ name: t.name, lang: t.lang }))
        const offered = JSON.stringify(tracks)
        if (start == null) liveAudio = offered
        else if (liveAudio != null && offered !== liveAudio) {
          // Never let a rewound range fall back to different or default audio.
          if (engine.current === hls)
            clearShift(
              'This paused range does not offer the same audio as live, so it was not shown. Return to live to keep watching.',
            )
          return
        }
        setAudio(tracks)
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
      hls.on(HlsClass!.Events.AUDIO_TRACKS_UPDATED, syncAudio)
      hls.on(HlsClass!.Events.SUBTITLE_TRACKS_UPDATED, syncSubtitles)
      hls.on(HlsClass!.Events.MANIFEST_PARSED, () => {
        if (engine.current !== hls) return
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
        if (engine.current !== hls) return
        syncSubtitles()
        if (play) el.play().catch(() => {})
      })
      hls.on(HlsClass!.Events.AUDIO_TRACK_SWITCHED, (_, data) => setAudioIndex(data.id))
      hls.on(HlsClass!.Events.ERROR, (_, data) => {
        if (engine.current !== hls) return
        if (isTunerPreempted(data.networkDetails)) {
          stopForRecording()
          return
        }
        // A retained point may be pruned before its first segment arrives.
        // HLS retries HTTP 410 as nonfatal for tens of seconds; it cannot
        // recover that immutable snapshot, so offer a fresh explicit choice.
        if (current && data.response?.code === 410) {
          expireShift()
          return
        }
        if (!data.fatal) return
        hls.stopLoad()
        if (current) {
          // Usually a pruned point: say so rather than resuming elsewhere.
          const position = shown(current)
          if (capability && expiredAt(position, capability.window)) expireShift()
          else clearShift('This paused range could not continue. Return to live to keep watching.')
          return
        }
        release()
        setError(
          programmeFailureMessage(data.networkDetails) ??
            'The channel could not continue. Retry the stream, or check the source and codec support.',
        )
      })
      hls.loadSource(url)
      hls.attachMedia(el)
    }
    /** Run one pause/seek action at a time; a later action or unmount discards it. */
    const exclusive = async (work: (mine: () => boolean) => Promise<void>) => {
      if (busy || cancelled || !session) return
      busy = true
      setShiftBusy(true)
      const mine = ++operation
      try {
        await work(() => !cancelled && operation === mine)
      } catch (e) {
        if (isTunerPreempted(e)) stopForRecording()
        else if (!cancelled && operation === mine) setShiftNote((e as Error).message)
      } finally {
        busy = false
        if (!cancelled) setShiftBusy(false)
      }
    }
    const openView = async (
      mine: () => boolean,
      body: { at: number } | { behind: number } | { oldest: true },
      play: boolean,
    ) => {
      const next = await request<TvTimeshiftView>(`tv/timeshift/${session!.id}`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      if (!mine()) return
      current = next
      expiredHold = false
      // The snapshot carries the freshest bounds; labels must not use older ones.
      if (capability) {
        capability = { ...capability, window: { oldest: next.oldest, live: next.live } }
        setShift(capability)
      }
      setView(next)
      setExpired(false)
      setPosition(next.position)
      setPaused(!play)
      setShiftNote(
        next.clamped ? 'That point is too close to live; showing the nearest earlier point.' : '',
      )
      attach(next.streamUrl, snapshotTime(next, next.position, anchor), play)
      if (!play) el.pause()
    }
    const goLive = async (mine: () => boolean, note = '') => {
      await request(`tv/timeshift/${session!.id}`, { method: 'DELETE' }).catch(() => {})
      if (!mine()) return
      current = null
      expiredHold = false
      setView(null)
      setPaused(false)
      setExpired(false)
      setShiftNote(note)
      attach(session!.streamUrl)
    }
    actions.current = {
      pause: () =>
        exclusive(async (mine) => {
          if (expiredHold) return
          el.pause()
          setPaused(true)
          if (current) return
          // From live: hold the nearest retained point to the picture shown.
          const latency = engine.current?.latency
          await openView(
            mine,
            { behind: Number.isFinite(latency) && latency! > 0 ? latency! : assumedLiveLatency },
            false,
          )
        }),
      resume: () =>
        exclusive(async (mine) => {
          if (expiredHold) return
          if (!current) {
            setPaused(false)
            el.play().catch(() => {})
            return
          }
          const status = await request<TvTimeshift>(`tv/timeshift/${session!.id}`)
          if (!mine()) return
          updateCapability(status)
          if (!current) return
          if (expiredAt(shown(current), status.window)) {
            expireShift()
            return
          }
          setPaused(false)
          el.play().catch(() => {})
        }),
      move: (delta: number) =>
        exclusive(async (mine) => {
          if (expiredHold) return
          const status = await request<TvTimeshift>(`tv/timeshift/${session!.id}`)
          if (!mine()) return
          updateCapability(status)
          if (expiredHold || !status.available || !status.window) return
          const latency = engine.current?.latency
          const from = current
            ? shown(current)
            : status.window.live -
              (Number.isFinite(latency) && latency! > 0 ? latency! : assumedLiveLatency)
          const plan = planShift(from, delta, status.window, current)
          if (plan.kind === 'live') await goLive(mine, delta >= 0 ? 'Back to live.' : '')
          else if (plan.kind === 'seek') {
            el.currentTime = snapshotTime(current!, current!.start + plan.offset, anchor)
            setPosition(current!.start + plan.offset)
          } else if (plan.kind === 'oldest') {
            await openView(mine, { oldest: true }, !el.paused || delta === 0)
            if (mine()) setShiftNote('Showing the oldest point still in the pause buffer.')
          } else await openView(mine, { at: plan.at }, !el.paused || delta === 0)
        }),
      next: () =>
        exclusive(async (mine) => {
          if (expiredHold || !current) return
          const ended = current
          const status = await request<TvTimeshift>(`tv/timeshift/${session!.id}`)
          if (!mine()) return
          updateCapability(status)
          if (expiredHold || !status.available || !status.window || current !== ended) return
          const plan = continuation(ended, status.window)
          if (plan.kind === 'live') await goLive(mine, 'Back to live.')
          else if (plan.kind === 'oldest') {
            await openView(mine, { oldest: true }, true)
            if (mine()) setShiftNote('Showing the oldest point still in the pause buffer.')
          } else if (plan.kind === 'view') await openView(mine, { at: plan.at }, true)
        }),
      live: () => exclusive((mine) => goLive(mine)),
      oldest: () =>
        exclusive(async (mine) => {
          await openView(mine, { oldest: true }, true)
        }),
    }
    const start = async () => {
      setTuning(true)
      let streamSource = source
      if (!channel.sample) {
        // `clock` advertises the snapshot clock this player understands.
        session = await request<TvPlayback>(
          `tv/playback/${encodeURIComponent(channel.id)}?clock=${timeshiftClock}`,
          { method: 'POST', body: '{}' },
        )
        if (cancelled) {
          release()
          return
        }
        updateCapability(session.timeshift)
        streamSource = session.streamUrl
        heartbeat = setInterval(() => {
          void request<TvPlayback>(`tv/session/${session!.id}`, { method: 'POST', body: '{}' })
            .then((next) => updateCapability(next.timeshift))
            .catch((e) => {
              if (isTunerPreempted(e)) stopForRecording()
              else if (!cancelled) {
                release()
                operation++
                current = null
                setView(null)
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
          // Native HLS players keep ordinary live only: no pause buffer controls.
          actions.current = null
          setShift(null)
          el.src = streamSource
          setTuning(false)
          el.play().catch(() => {})
          return
        }
        release()
        setError('This browser does not support this channel’s HLS playback.')
        return
      }
      HlsClass = Hls
      attach(streamSource)
      // A late capability refresh once the channel has started.
      if (session && !session.timeshift?.available)
        setTimeout(() => {
          if (!cancelled && !current)
            void request<TvTimeshift>(`tv/timeshift/${session!.id}`)
              .then(updateCapability)
              .catch(() => {})
        }, 8000)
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
      operation++
      actions.current = null
      el.removeEventListener('ended', ended)
      el.removeEventListener('error', failed)
      el.removeEventListener('timeupdate', time)
      el.removeEventListener('pause', playing)
      el.removeEventListener('play', playing)
      if (heartbeat) clearInterval(heartbeat)
      release()
      detach()
    }
  }, [
    source,
    attempt,
    channel.format,
    channel.id,
    channel.sample,
    suspended,
    stopped,
    interrupted,
    request,
  ])
  const live = shift?.window?.live ?? 0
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
      {interrupted && (
        <div className="tv-playback-error" role="alert">
          <p>{TUNER_PREEMPTED_MESSAGE}</p>
          <button
            className="button secondary compact"
            onClick={() => {
              setInterrupted(false)
              setAttempt((v) => v + 1)
            }}
          >
            <RefreshCw size={16} />
            Retry
          </button>
        </div>
      )}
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
      {!channel.sample && !error && !stopped && !interrupted && shift && (
        <div className="tv-playback-controls" aria-label="Pause and rewind">
          {shift.available ? (
            <>
              <button
                className="text-button"
                disabled={shiftBusy || expired}
                onClick={() => void (paused ? actions.current?.resume() : actions.current?.pause())}
              >
                {paused ? 'Resume' : 'Pause'}
              </button>
              <button
                className="text-button"
                disabled={shiftBusy || expired}
                onClick={() => void actions.current?.move(-shiftStep.back)}
              >
                Back {shiftStep.back}s
              </button>
              {view && (
                <button
                  className="text-button"
                  disabled={shiftBusy || expired}
                  onClick={() => void actions.current?.move(shiftStep.forward)}
                >
                  Forward {shiftStep.forward}s
                </button>
              )}
              {view && (
                <button
                  className="text-button"
                  disabled={shiftBusy}
                  onClick={() => void actions.current?.live()}
                >
                  Return to live
                </button>
              )}
              <span role="status">
                {shiftBusy
                  ? 'Loading…'
                  : view
                    ? `${paused ? 'Paused · ' : ''}${behindLabel(position, live)} · ${availableLabel(shift.window)}`
                    : `Live · ${availableLabel(shift.window)}`}
              </span>
            </>
          ) : (
            <span>{shift.message}</span>
          )}
        </div>
      )}
      {expired && !error && (
        <div className="tv-playback-error" role="alert">
          <p>
            Your paused point is no longer in the pause buffer. Continue from the oldest point still
            available, or return to live.
          </p>
          <button
            className="button secondary compact"
            disabled={shiftBusy}
            onClick={() => void actions.current?.oldest()}
          >
            Oldest available
          </button>
          <button
            className="button secondary compact"
            disabled={shiftBusy}
            onClick={() => void actions.current?.live()}
          >
            Return to live
          </button>
        </div>
      )}
      {shiftNote && !error && (
        <div className="tv-playback-controls" role="status">
          <span>{shiftNote}</span>
          {offAir && !expired && (
            <button className="text-button" onClick={() => void actions.current?.live()}>
              Return to live
            </button>
          )}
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
