import { forwardRef, useEffect, useImperativeHandle, useRef, type VideoHTMLAttributes } from 'react'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { useApp } from '../lib/client'
import type { PlaybackSession } from '../lib/types'

type Props = VideoHTMLAttributes<HTMLVideoElement> & {
  fileId: string
  mode: 'auto' | 'direct' | 'remux'
  audioTrack?: number
  cap: number | null
  initialPosition: number
  selectedSubtitle: string
  sidecars: { id: string; language: string; label: string }[]
  seek?: { position: number; sequence: number }
  onSession: (session: PlaybackSession) => void
  onFailure: (message: string) => void
  onOffset: (offset: number) => void
  onQuality: (label: string, bandwidth: number, buffer: number) => void
  onDispose: (snapshot: { position: number; duration: number }) => void
}
export const VodVideo = forwardRef<HTMLVideoElement, Props>(function VodVideo(props, ref) {
  const {
    fileId,
    mode,
    audioTrack,
    cap,
    initialPosition,
    selectedSubtitle,
    sidecars,
    seek,
    onSession,
    onFailure,
    onOffset,
    onQuality,
    onDispose,
    ...attributes
  } = props
  const app = useApp(),
    video = useRef<HTMLVideoElement>(null),
    engine = useRef<Hls | null>(null),
    handlers = useRef(props),
    session = useRef<PlaybackSession | null>(null),
    cueTimes = useRef(new WeakMap<TextTrackCue, { start: number; end: number }>()),
    offset = useRef(0),
    resume = useRef(initialPosition),
    consumedSeek = useRef<number | undefined>(undefined),
    qualityCap = useRef(cap),
    runtimeCap = useRef(-1),
    lastStall = useRef(0),
    played = useRef(false),
    nativeAdaptive = useRef(false)
  handlers.current = props
  qualityCap.current = cap
  useImperativeHandle(ref, () => video.current!)
  const applyCap = () => {
    const hls = engine.current
    if (!hls) return
    const desired = qualityCap.current
    let maximum =
      desired == null
        ? hls.levels.length - 1
        : hls.levels.reduce(
            (found, level, i) => (Math.min(level.width, level.height) <= desired ? i : found),
            -1,
          )
    // Cropped cinema frame height is already below the nominal class; match the advertised session classes.
    if (desired != null && session.current)
      maximum = session.current.levels.reduce(
        (found, level, i) => (level.height <= desired ? i : found),
        -1,
      )
    if (runtimeCap.current >= 0) maximum = Math.min(maximum, runtimeCap.current)
    hls.autoLevelCapping = Math.max(0, maximum)
    if (hls.currentLevel > maximum) {
      hls.nextAutoLevel = Math.max(0, maximum)
      // A numeric nextLevel switches HLS.js into manual mode. Keep Auto
      // enabled when flushing future buffered data after a cap reduction.
      hls.nextLevel = -1
    }
  }
  const applySubtitles = () => {
    video.current?.querySelectorAll('track').forEach((t) => {
      for (const cue of Array.from(t.track.cues ?? [])) {
        let original = cueTimes.current.get(cue)
        if (!original) {
          original = { start: cue.startTime, end: cue.endTime }
          cueTimes.current.set(cue, original)
        }
        cue.startTime = Math.max(0, original.start - offset.current)
        cue.endTime = Math.max(0, original.end - offset.current)
      }
      t.track.mode = t.id === handlers.current.selectedSubtitle ? 'showing' : 'disabled'
    })
  }
  useEffect(() => {
    applyCap()
    if (nativeAdaptive.current && video.current && session.current) {
      resume.current = video.current.currentTime
      video.current.src = session.current.url + (cap == null ? '' : `&cap=${cap}`)
    }
  }, [cap])
  useEffect(() => {
    applySubtitles()
  }, [selectedSubtitle])
  useEffect(() => {
    const el = video.current
    if (!el) return
    let firstFrame: number | null = null,
      stallCount = 0,
      frameRequested = false
    let stopped = false,
      id: string | undefined,
      recovery = 0
    const abort = new AbortController(),
      started = performance.now()
    nativeAdaptive.current = false
    runtimeCap.current = -1
    played.current = false
    if (seek && seek.sequence !== consumedSeek.current) {
      resume.current = seek.position
      consumedSeek.current = seek.sequence
    }
    const sourcePosition = resume.current
    const metrics = () => {
      const current = session.current
      if (!id || !current) return Promise.resolve()
      const hls = engine.current,
        quality =
          hls && hls.currentLevel >= 0
            ? (current.levels[hls.currentLevel]?.height ?? 0)
            : Math.min(el.videoWidth || 0, el.videoHeight || 0)
      return app
        .request(`playback/${id}/metrics`, {
          method: 'POST',
          keepalive: true,
          body: JSON.stringify({
            firstFrameMs: firstFrame,
            stalls: stallCount,
            bandwidth: hls?.bandwidthEstimate ?? 0,
            buffer: el.buffered.length
              ? Math.max(0, el.buffered.end(el.buffered.length - 1) - el.currentTime)
              : 0,
            quality,
            droppedFrames: el.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0,
            position: el.currentTime + offset.current,
          }),
        })
        .catch(() => {})
    }
    const sample = setInterval(() => {
      if (played.current && !el.paused) metrics()
    }, 10000)
    const initialize = async () => {
      const data = await app.request<PlaybackSession>('playback', {
        method: 'POST',
        signal: abort.signal,
        body: JSON.stringify({ fileId, mode, audioTrack, cap: null, startTime: sourcePosition }),
      })
      id = data.id
      if (stopped) {
        app.request(`playback/${data.id}/stop`, { method: 'POST', keepalive: true }).catch(() => {})
        return
      }
      session.current = data
      // Completion is decided by the player. An unfinished position in the last
      // second still resumes there; a completed replay arrives with position zero.
      resume.current = Math.max(0, Math.min(sourcePosition, data.duration - 0.1))
      handlers.current.onSession(data)
      offset.current = mode === 'remux' ? data.startTime : 0
      handlers.current.onOffset(offset.current)
      if (data.mode !== 'adaptive') {
        el.src = data.url
        return
      }
      const { default: Hls } = await import('hls.js')
      if (stopped) return
      if (!Hls.isSupported()) {
        if (!el.canPlayType('application/vnd.apple.mpegurl'))
          throw new Error('This browser does not support adaptive playback. Choose Original.')
        nativeAdaptive.current = true
        el.src = data.url + (qualityCap.current == null ? '' : `&cap=${qualityCap.current}`)
        return
      }
      const hls = new Hls({
        enableWorker: true,
        workerPath: workerUrl,
        lowLatencyMode: false,
        maxBufferLength: 24,
        maxMaxBufferLength: 48,
        backBufferLength: 16,
        abrEwmaDefaultEstimate: 1500000,
        abrBandWidthFactor: 0.8,
        abrBandWidthUpFactor: 0.65,
        abrMaxWithRealBitrate: true,
        maxStarvationDelay: 2,
        fragLoadingTimeOut: 65000,
      })
      engine.current = hls
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        applyCap()
        hls.startLoad(resume.current > 0 ? resume.current : -1)
      })
      hls.on(Hls.Events.LEVEL_SWITCHED, (_, event) => {
        const level = data.levels[event.level]
        if (level)
          handlers.current.onQuality(
            `${level.height}p`,
            hls.bandwidthEstimate,
            Math.max(
              0,
              el.buffered.length ? el.buffered.end(el.buffered.length - 1) - el.currentTime : 0,
            ),
          )
      })
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        const level = data.levels[hls.currentLevel]
        handlers.current.onQuality(
          level ? `${level.height}p` : 'Auto',
          hls.bandwidthEstimate,
          Math.max(
            0,
            el.buffered.length ? el.buffered.end(el.buffered.length - 1) - el.currentTime : 0,
          ),
        )
      })
      hls.on(Hls.Events.ERROR, (_, event) => {
        if (!event.fatal) return
        if (event.type === Hls.ErrorTypes.MEDIA_ERROR && recovery++ < 1) {
          hls.recoverMediaError()
          return
        }
        hls.stopLoad()
        handlers.current.onFailure(
          'Playback could not continue. Retry Auto, choose a lower cap, or try Original.',
        )
      })
      hls.loadSource(data.url)
      hls.attachMedia(el)
    }
    const metadata = () => {
      if (mode !== 'remux' && resume.current > 0) el.currentTime = resume.current
      applySubtitles()
      if (handlers.current.autoPlay !== false) el.play().catch(() => {})
    }
    const waiting = () => {
      const hls = engine.current
      if (played.current && !el.paused && !el.seeking && !el.ended) stallCount++
      if (hls && played.current && !el.paused && !el.seeking && !el.ended && hls.currentLevel > 0) {
        const sustainable =
          session.current?.levels.reduce(
            (found, level, index) =>
              level.bitrate + 128000 < hls.bandwidthEstimate * 0.65 ? index : found,
            0,
          ) ?? 0
        runtimeCap.current = Math.min(hls.currentLevel - 1, sustainable)
        lastStall.current = Date.now()
        hls.nextAutoLevel = runtimeCap.current
        applyCap()
      }
    }
    const playing = () => {
      played.current = true
      if (!frameRequested) {
        frameRequested = true
        const mark = () => {
          if (!stopped) {
            firstFrame = performance.now() - started
            metrics()
          }
        }
        if (el.requestVideoFrameCallback) el.requestVideoFrameCallback(mark)
        else mark()
      }
    }
    el.addEventListener('loadedmetadata', metadata)
    el.addEventListener('waiting', waiting)
    el.addEventListener('playing', playing)
    let previousQuality: VideoPlaybackQuality | undefined
    const caution = setInterval(() => {
      const decoded = el.getVideoPlaybackQuality?.(),
        h = engine.current
      if (decoded && previousQuality && h && h.currentLevel > 0) {
        const frames = decoded.totalVideoFrames - previousQuality.totalVideoFrames,
          dropped = decoded.droppedVideoFrames - previousQuality.droppedVideoFrames
        if (frames >= 24 && dropped / frames > 0.1) {
          runtimeCap.current = h.currentLevel - 1
          lastStall.current = Date.now()
          h.nextAutoLevel = runtimeCap.current
          applyCap()
        }
      }
      previousQuality = decoded

      const hls = engine.current
      if (
        !hls ||
        runtimeCap.current < 0 ||
        Date.now() - lastStall.current < 45000 ||
        !el.buffered.length
      )
        return
      if (el.buffered.end(el.buffered.length - 1) - el.currentTime >= 16) {
        runtimeCap.current++
        if (runtimeCap.current >= hls.levels.length - 1) runtimeCap.current = -1
        lastStall.current = Date.now()
        applyCap()
      }
    }, 5000)
    initialize().catch((error) => {
      if (!stopped)
        handlers.current.onFailure(
          error instanceof Error ? error.message : 'Playback could not be opened.',
        )
    })
    return () => {
      stopped = true
      abort.abort()
      clearInterval(caution)
      clearInterval(sample)
      const finalMetrics = metrics()
      resume.current = el.currentTime + offset.current
      if (session.current && Number.isFinite(el.currentTime))
        handlers.current.onDispose({ position: resume.current, duration: session.current.duration })
      engine.current?.destroy()
      engine.current = null
      el.removeEventListener('loadedmetadata', metadata)
      el.removeEventListener('waiting', waiting)
      el.removeEventListener('playing', playing)
      el.pause()
      el.removeAttribute('src')
      el.load()
      if (id)
        finalMetrics.finally(() =>
          app.request(`playback/${id}/stop`, { method: 'POST', keepalive: true }).catch(() => {}),
        )
    }
  }, [fileId, mode, audioTrack, seek?.sequence, app.request])
  const embedded = session.current?.subtitles.filter((t) => t.supported && t.url) ?? []
  return (
    <video
      {...attributes}
      ref={video}
      onError={(event) => {
        if (!engine.current) attributes.onError?.(event)
      }}
    >
      {sidecars.map((track) => (
        <track
          key={track.id}
          id={track.id}
          kind="subtitles"
          src={`/api/subtitles/${track.id}?profile=${app.profile!.id}`}
          srcLang={track.language}
          label={track.label}
          onLoad={applySubtitles}
        />
      ))}
      {embedded.map((track) => (
        <track
          key={track.id}
          id={track.id}
          kind="subtitles"
          src={track.url!}
          srcLang={track.language}
          label={track.label}
          onLoad={applySubtitles}
        />
      ))}
    </video>
  )
})
