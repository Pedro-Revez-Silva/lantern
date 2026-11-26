import { forwardRef, useEffect, useImperativeHandle, useRef, type VideoHTMLAttributes } from 'react'
import type Hls from 'hls.js'
import workerUrl from 'hls.js/dist/hls.worker.js?url'
import { ApiError, api, useApp } from '../lib/client'
import type { BurnInSubtitleMode, PlaybackSession } from '../lib/types'
import { burnInModeProblem, burnInRequest } from '../lib/burn-in'
import { PARTS_UNSUPPORTED_CLIENT, partsEchoProblem, partsStartRequest } from '../lib/episode-parts'
import {
  capabilityRefusal,
  decideAuto,
  isAdaptiveOffer,
  negotiatedProblem,
} from '../lib/playback-capabilities'
import { observeAutoLadder } from '../lib/playback-capabilities-browser'
import {
  VOD_OWNERSHIP_INVALID,
  VOD_OWNERSHIP_LOST,
  VOD_OWNERSHIP_UNSUPPORTED,
  VodOwnershipLease,
  vodOwnershipMode,
  vodOwnershipPaths,
} from '../lib/vod-ownership'
import { PROGRESS_DRAIN_MS, settleWithin } from '../lib/playback-progress'
import {
  cappedIndex,
  engineIndexOf,
  fixedQualities,
  levelAtIndex,
  type FixedQuality,
  type QualityEngine,
} from '../lib/playback-quality'

type Props = VideoHTMLAttributes<HTMLVideoElement> & {
  fileId: string
  /**
   * When set, playback opens through the version-checked route: the server
   * verifies the file belongs to exactly this title and episode.
   */
  version?: { titleId: string; episodeId: string | null }
  /**
   * One reviewed range of a combined file (docs/combined-episode-segments.md).
   * Opened only through the version route; the session must echo exactly this
   * range and key before any media URL is attached.
   */
  segmentId?: string | null
  /**
   * One reviewed joined episode (docs/episode-parts.md) with its version DTO
   * facts. Opened only through the version route with the explicit contract;
   * the session must echo exactly this source before anything else is used.
   */
  partsId?: string | null
  parts?: { count: number; digest: string } | null
  versionKey?: string
  mode: 'auto' | 'direct' | 'remux'
  audioTrack?: number
  /**
   * Embedded bitmap (PGS) stream the server renders into Auto video. Changing it
   * reopens the same file at the current position, like an audio change.
   */
  burnInSubtitleTrack?: number | null
  /**
   * All (default) or only the track's forced captions. Changing it reopens like
   * a track change; the session must acknowledge it before media attaches.
   */
  burnInSubtitleMode?: BurnInSubtitleMode
  cap: number | null
  /**
   * The viewer's fixed quality (a session level id), or null for Auto. Applied
   * in place to this attempt's Hls.js player; never reopens playback. Native HLS
   * cannot select a variant and only reports `native` through `onEngine`.
   */
  fixedLevel?: string | null
  initialPosition: number
  selectedSubtitle: string
  /** Sidecar captions; `url` is a session-scoped (clipped) URL for a reviewed range. */
  sidecars: { id: string; language: string; label: string; url?: string }[]
  seek?: { position: number; sequence: number }
  /** A new attempt has no verified media/session yet; old DOM clocks are stale. */
  onPending: () => void
  onSession: (session: PlaybackSession) => void
  onFailure: (message: string, verifiedPosition?: number) => void
  onOffset: (offset: number) => void
  /** `level` is the session level id on screen, when the engine's level maps exactly. */
  onQuality: (label: string, bandwidth: number, buffer: number, level?: string | null) => void
  /** This attempt's quality engine and exactly selectable levels (docs/playback-quality.md). */
  onEngine?: (engine: QualityEngine) => void
  /** The requested fixed level is not selectable in this attempt; nothing was guessed. */
  onFixedUnavailable?: (level: string) => void
  /**
   * The attempt's final position, captured before its media is cleared. The
   * returned promise (if any) is the bounded drain of that attempt's saves;
   * the original stop is sent after it, or after the deadline.
   */
  onDispose: (snapshot: {
    position: number
    duration: number
    session: string
  }) => Promise<void> | void
  /** Known ownership loss of this attempt: its unsent saves are abandoned, never finalized. */
  onLost?: (session: string) => void
  /**
   * Every Auto quality was reported undecodable by this browser; the server
   * ended the session before any media opened (docs/playback-capabilities.md).
   */
  onRefusal: (message: string) => void
}
export const VodVideo = forwardRef<HTMLVideoElement, Props>(function VodVideo(props, ref) {
  const {
    fileId,
    version,
    segmentId = null,
    partsId = null,
    parts = null,
    versionKey,
    mode,
    audioTrack,
    burnInSubtitleTrack = null,
    burnInSubtitleMode = 'all',
    cap,
    fixedLevel = null,
    initialPosition,
    selectedSubtitle,
    sidecars,
    seek,
    onPending,
    onSession,
    onFailure,
    onOffset,
    onQuality,
    onEngine,
    onFixedUnavailable,
    onDispose,
    onLost,
    onRefusal,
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
    nativeAdaptive = useRef(false),
    fixedRequest = useRef(fixedLevel),
    // This attempt's Hls.js levels mapped to session levels; null until its manifest.
    admitted = useRef<FixedQuality[] | null>(null),
    // A fixed level was handed to Hls.js: Auto's cap, stall and frame-drop
    // reductions must not switch it back to automatic adaptation.
    manual = useRef(false)
  handlers.current = props
  qualityCap.current = cap
  fixedRequest.current = fixedLevel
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
    // Cropped cinema frame height is already below the nominal class; match the
    // advertised session classes through the engine's own (possibly filtered or
    // reordered) levels, never by array position.
    if (desired != null && session.current) {
      const mapped = fixedQualities(session.current.levels, hls.levels, session.current.id)
      maximum = mapped.length
        ? cappedIndex(mapped, desired)
        : session.current.levels.reduce(
            (found, level, i) => (level.height <= desired ? i : found),
            -1,
          )
    }
    if (runtimeCap.current >= 0) maximum = Math.min(maximum, runtimeCap.current)
    hls.autoLevelCapping = Math.max(0, maximum)
    if (!manual.current && hls.currentLevel > maximum) {
      hls.nextAutoLevel = Math.max(0, maximum)
      // A numeric nextLevel switches HLS.js into manual mode. Keep Auto
      // enabled when flushing future buffered data after a cap reduction.
      hls.nextLevel = -1
    }
  }
  /**
   * Hands the viewer's choice to this attempt's Hls.js player in place: a fixed
   * level is selected by its mapped engine index and stays manual; null returns
   * to automatic adaptation under the cap. Before the manifest it waits.
   */
  const applyChoice = (initial = false) => {
    const hls = engine.current,
      levels = admitted.current
    if (!hls || !levels) return
    const wanted = fixedRequest.current
    if (wanted == null) {
      if (manual.current) {
        manual.current = false
        hls.nextLevel = -1
      }
      applyCap()
      return
    }
    const index = engineIndexOf(levels, wanted),
      height = levels.find((level) => level.id === wanted)?.height ?? 0,
      desired = qualityCap.current
    if (index === undefined || (desired != null && height > desired)) {
      // Never another level by position: the page returns to Auto visibly.
      handlers.current.onFixedUnavailable?.(wanted)
      return
    }
    manual.current = true
    if (hls.manualLevel === index) return
    // Before the first fragment only the load level is set; later the switch
    // happens at the next fragment, keeping what is already on screen.
    if (initial) hls.loadLevel = index
    else hls.nextLevel = index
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
      resume.current = video.current.currentTime + offset.current
      video.current.src = session.current.url + (cap == null ? '' : `&cap=${cap}`)
    }
  }, [cap])
  useEffect(() => {
    applyChoice()
  }, [fixedLevel])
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
      lost = false,
      stopSent = false,
      id: string | undefined,
      recovery = 0,
      lease: VodOwnershipLease | null = null
    const abort = new AbortController(),
      started = performance.now(),
      // Ownership calls and the stop always carry the profile captured for this attempt.
      profile = app.profile?.id ?? ''
    // Sent once per attempt, after local teardown; best effort, never awaited by navigation.
    const stopOnce = () => {
      if (!id || stopSent) return
      stopSent = true
      api(
        vodOwnershipPaths.stop(id),
        { method: 'POST', keepalive: true, body: '{}' },
        profile,
      ).catch(() => {})
    }
    nativeAdaptive.current = false
    runtimeCap.current = -1
    admitted.current = null
    manual.current = false
    played.current = false
    session.current = null
    handlers.current.onPending()
    if (seek && seek.sequence !== consumedSeek.current) {
      resume.current = seek.position
      consumedSeek.current = seek.sequence
    }
    const sourcePosition = resume.current
    const metrics = () => {
      const current = session.current
      if (!id || lost || !current || current.id !== id) return Promise.resolve()
      const hls = engine.current,
        quality =
          hls && hls.currentLevel >= 0
            ? (levelAtIndex(
                fixedQualities(current.levels, hls.levels, current.id),
                hls.currentLevel,
              )?.height ?? 0)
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
    // A refused, malformed or lost renewal: local teardown first, then one stop
    // and an explicit Retry. Nothing reopens on its own, and the cleared element
    // can no longer move the remembered position or trigger a progress save.
    const lose = (message: string) => {
      if (stopped || lost) return
      rememberPosition()
      lost = true
      lease?.close()
      if (id) handlers.current.onLost?.(id)
      nativeAdaptive.current = false
      handlers.current.onPending()
      engine.current?.destroy()
      engine.current = null
      el.pause()
      el.removeAttribute('src')
      el.load()
      stopOnce()
      handlers.current.onFailure(message, resume.current)
    }
    const initialize = async () => {
      // A range never falls back to the legacy whole-file route.
      if (segmentId && !version)
        throw new Error('This episode range needs the version route. Reopen playback.')
      // Nor does a joined episode; a malformed offer is never opened as a file.
      if (partsId && (!version || !parts || mode !== 'auto'))
        throw new Error(PARTS_UNSUPPORTED_CLIENT)
      // Sent only when chosen, so a request without captions keeps its old shape.
      const request = {
        fileId,
        mode,
        audioTrack,
        cap: null,
        startTime: sourcePosition,
        ...burnInRequest(burnInSubtitleTrack, burnInSubtitleMode),
        ...(segmentId ? { segmentId } : {}),
        ...(partsId ? partsStartRequest(partsId) : {}),
      }
      let data = await app.request<PlaybackSession>(
        version ? `media-versions/${encodeURIComponent(version.titleId)}/playback` : 'playback',
        {
          method: 'POST',
          signal: abort.signal,
          body: JSON.stringify(version ? { ...request, episodeId: version.episodeId } : request),
        },
      )
      id = data.id
      if (stopped || data.fileId !== fileId) {
        stopOnce()
        if (stopped) return
        throw new Error('The server opened a different file. Reopen playback.')
      }
      // A range opens only when the server echoes exactly it, on its own clock;
      // a whole file never opens as a range (or the other way round).
      const echoed = segmentId
        ? data.segmentId === segmentId &&
          data.versionKey === versionKey &&
          data.timeline === 'episode-relative' &&
          data.mode === 'adaptive' &&
          data.startTime === 0 &&
          Number.isFinite(data.mediaTimeOffset) &&
          data.mediaTimeOffset! >= 0 &&
          data.mediaTimeOffset! <= 0.1 &&
          Number.isFinite(data.duration) &&
          data.duration > 0 &&
          // Progress of a range saves only against its own session grant.
          /^[a-f0-9]{48}$/.test(data.progressGrant ?? '')
        : data.segmentId == null
      if (!echoed) {
        stopOnce()
        throw new Error('The server did not open this exact episode range. Reopen playback.')
      }
      // A joined episode opens only on its exact echo (contract, membership,
      // clock and grant); any other session never opens as one, or vice versa.
      const joined = partsEchoProblem(
        partsId && parts && versionKey
          ? { partsId, versionKey, count: parts.count, digest: parts.digest }
          : null,
        data,
      )
      if (joined) {
        stopOnce()
        throw new Error(joined)
      }
      // Never play a captionless stream for a chosen burn-in (an older server
      // would ignore the field): the session must name the exact track.
      if ((data.burnInSubtitleTrack ?? null) !== burnInSubtitleTrack) {
        stopOnce()
        throw new Error('This server cannot burn these captions into the video. Turn captions off.')
      }
      // Forced captions only must be acknowledged exactly; an older server omits
      // the mode and would draw every caption, so it is never played instead.
      const display = burnInModeProblem(burnInSubtitleTrack, burnInSubtitleMode, data)
      if (display) {
        stopOnce()
        throw new Error(
          `${display} ${burnInSubtitleMode === 'forced-only' ? 'Show all captions or turn captions off.' : 'Turn captions off.'}`,
        )
      }
      // Source ownership: an omitted offer is an older server; anything else
      // unreadable is refused, never played untracked (docs/playback-ownership.md).
      const ownership = vodOwnershipMode(data)
      if (ownership === 'unsupported') {
        stopOnce()
        throw new Error(VOD_OWNERSHIP_UNSUPPORTED)
      }
      // Device check before any media opens: this browser's decoder observations
      // can only narrow the authorized Auto ladder. An older server offers no
      // contract and is never described as negotiated.
      let Hls: (typeof import('hls.js'))['default'] | null = null
      if (data.mode === 'adaptive') {
        Hls = (await import('hls.js')).default
        if (stopped) return
        const offer = data.capabilities
        if (isAdaptiveOffer(offer)) {
          const evidence = await observeAutoLadder(
            offer,
            Hls.isSupported() ? 'media-source' : 'native-hls',
            undefined,
            abort.signal,
          )
          if (stopped) return
          const expected = decideAuto(offer.levels, evidence)
          let answer: PlaybackSession
          try {
            answer = await app.request<PlaybackSession>(`playback/${data.id}/capabilities`, {
              method: 'POST',
              signal: abort.signal,
              body: JSON.stringify(evidence),
            })
          } catch (error) {
            if (stopped) return
            if (expected.refused && error instanceof ApiError && error.status === 422) {
              // The server ended this session itself; nothing was opened or saved.
              id = undefined
              handlers.current.onRefusal(capabilityRefusal(offer, 'browser', evidence.source))
              return
            }
            stopOnce()
            throw error
          }
          if (stopped) return
          if (
            expected.refused ||
            negotiatedProblem(data, evidence, answer) ||
            vodOwnershipMode(answer) !== ownership
          ) {
            stopOnce()
            throw new Error(
              'The server’s device check did not match this playback. Reopen playback.',
            )
          }
          data = answer
        }
      }
      if (ownership === 'tracked') {
        // Confirmed before HLS.js, native HLS or the element receives any URL.
        lease = new VodOwnershipLease(data, profile, (path) =>
          api(path, { method: 'POST', body: '{}', signal: abort.signal }, profile),
        )
        let owned: PlaybackSession | null
        try {
          owned = await lease.confirm()
        } catch (error) {
          if (stopped) return
          stopOnce()
          throw new Error((error as Error)?.message || VOD_OWNERSHIP_INVALID)
        }
        // A late confirmation after Back/unmount/change is never opened; cleanup stops it.
        if (stopped || !owned) return
        data = owned
        lease.heartbeats(() => lose(VOD_OWNERSHIP_LOST))
      }
      session.current = data
      // Completion is decided by the player. An unfinished position in the last
      // second still resumes there; a completed replay arrives with position zero.
      resume.current = Math.max(0, Math.min(sourcePosition, data.duration - 0.1))
      handlers.current.onSession(data)
      offset.current = mode === 'remux' ? data.startTime : segmentId ? -data.mediaTimeOffset! : 0
      handlers.current.onOffset(offset.current)
      if (data.mode !== 'adaptive') {
        el.src = data.url
        return
      }
      if (!Hls) throw new Error('Adaptive playback could not be prepared. Reopen playback.')
      if (!Hls.isSupported()) {
        if (!el.canPlayType('application/vnd.apple.mpegurl'))
          throw new Error('This browser does not support adaptive playback. Choose Original.')
        nativeAdaptive.current = true
        el.src = data.url + (qualityCap.current == null ? '' : `&cap=${qualityCap.current}`)
        handlers.current.onEngine?.({ kind: 'native' })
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
      // Late events of a replaced or lost engine never reach the page.
      const live = () => !stopped && !lost && engine.current === hls
      const map = () => {
        admitted.current = fixedQualities(data.levels, hls.levels, data.id)
        handlers.current.onEngine?.({
          kind: 'hls',
          levels: admitted.current.map(({ id, height }) => ({ id, height })),
        })
      }
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (!live()) return
        map()
        applyCap()
        applyChoice(true)
        hls.startLoad(resume.current > 0 || segmentId ? resume.current - offset.current : -1)
      })
      // Hls.js may drop a variant during playback; indexes are mapped again and
      // a removed fixed choice is reported, never replaced by a neighbour.
      hls.on(Hls.Events.LEVELS_UPDATED, () => {
        if (!live()) return
        map()
        if (manual.current) applyChoice()
        else applyCap()
      })
      hls.on(Hls.Events.LEVEL_SWITCHED, (_, event) => {
        if (!live()) return
        const level = levelAtIndex(admitted.current ?? [], event.level)
        if (level)
          handlers.current.onQuality(
            `${level.height}p`,
            hls.bandwidthEstimate,
            Math.max(
              0,
              el.buffered.length ? el.buffered.end(el.buffered.length - 1) - el.currentTime : 0,
            ),
            level.id,
          )
      })
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        if (!live()) return
        const level = levelAtIndex(admitted.current ?? [], hls.currentLevel)
        handlers.current.onQuality(
          level ? `${level.height}p` : 'Auto',
          hls.bandwidthEstimate,
          Math.max(
            0,
            el.buffered.length ? el.buffered.end(el.buffered.length - 1) - el.currentTime : 0,
          ),
          level?.id ?? null,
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
    let metadataLoaded = false
    const rememberPosition = () => {
      // Chromium may reset currentTime while React removes the media element,
      // before passive effect cleanup. Retain the last connected media clock.
      if (metadataLoaded && el.isConnected && !lost)
        resume.current = Math.max(0, el.currentTime + offset.current)
    }
    const metadata = () => {
      if (stopped || lost || !session.current || session.current.id !== id) return
      metadataLoaded = true
      if (mode !== 'remux' && (resume.current > 0 || segmentId))
        el.currentTime = resume.current - offset.current
      applySubtitles()
      if (handlers.current.autoPlay !== false) el.play().catch(() => {})
    }
    const waiting = () => {
      const hls = engine.current
      if (played.current && !el.paused && !el.seeking && !el.ended) stallCount++
      // A fixed choice is kept through stalls; the page shows the buffering.
      if (
        hls &&
        !manual.current &&
        played.current &&
        !el.paused &&
        !el.seeking &&
        !el.ended &&
        hls.currentLevel > 0
      ) {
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
      if (stopped || !session.current || session.current.id !== id) return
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
    el.addEventListener('timeupdate', rememberPosition)
    el.addEventListener('seeked', rememberPosition)
    el.addEventListener('pause', rememberPosition)
    let previousQuality: VideoPlaybackQuality | undefined
    const caution = setInterval(() => {
      const decoded = el.getVideoPlaybackQuality?.(),
        h = engine.current
      if (decoded && previousQuality && h && !manual.current && h.currentLevel > 0) {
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
        manual.current ||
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
      lease?.close()
      abort.abort()
      clearInterval(caution)
      clearInterval(sample)
      const finalMetrics = metrics()
      // Before metadata loads the element still reports 0; keep the intended
      // start so a quick re-open (audio, mode, retry) cannot erase progress.
      rememberPosition()
      // A lost attempt never writes a final position; ordinary disposal always does.
      const drained =
        !lost &&
        id &&
        session.current &&
        session.current.id === id &&
        Number.isFinite(el.currentTime)
          ? handlers.current.onDispose({
              position: resume.current,
              duration: session.current.duration,
              session: id,
            })
          : undefined
      engine.current?.destroy()
      engine.current = null
      el.removeEventListener('loadedmetadata', metadata)
      el.removeEventListener('waiting', waiting)
      el.removeEventListener('playing', playing)
      el.removeEventListener('timeupdate', rememberPosition)
      el.removeEventListener('seeked', rememberPosition)
      el.removeEventListener('pause', rememberPosition)
      el.pause()
      el.removeAttribute('src')
      el.load()
      // After local teardown and the bounded drain of this attempt's final saves,
      // with the captured profile. Always sent, even when a save or metrics call
      // ignores its abort; a refused old-profile stop leaves the server lease to
      // expire conservatively.
      if (id)
        void settleWithin([finalMetrics, Promise.resolve(drained)], PROGRESS_DRAIN_MS).then(
          stopOnce,
        )
    }
  }, [
    fileId,
    segmentId,
    partsId,
    parts?.count,
    parts?.digest,
    version?.titleId,
    version?.episodeId,
    mode,
    audioTrack,
    burnInSubtitleTrack,
    burnInSubtitleMode,
    seek?.sequence,
    app.request,
  ])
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
          src={track.url ?? `/api/subtitles/${track.id}?profile=${app.profile!.id}`}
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
