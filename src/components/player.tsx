import { useEffect, useRef, useState } from 'react'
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
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, useApp, useData } from '../lib/client'
import type { BurnInSubtitleMode, Title, PlaybackSession, PlaybackPreferences } from '../lib/types'
import {
  VERSION_TIMING_NOTICE,
  versionChoice,
  versionKeyOf,
  versionResumePoint,
  versionSummary,
  type MediaVersion,
  type MediaVersionList,
} from '../lib/media-versions'
import {
  SEGMENT_EVIDENCE_NOTICE,
  SEGMENT_MODE_REASON,
  SEGMENT_UNSUPPORTED_CLIENT,
  isPlayable,
  segmentRangeLabel,
} from '../lib/combined-episodes'
import { followingEpisode } from '../lib/series'
import { PARTS_MODE_REASON, PARTS_UNSUPPORTED_CLIENT } from '../lib/episode-parts'
import { Gate } from './auth'
import { ErrorState, Loading } from './ui'
import { VodVideo } from './vod-video'
import { VersionSwitchDialog } from './media-versions'
import { SubtitleEvidenceNote, useSubtitleEvidence } from './subtitle-evidence'
import { subtitleChoiceLabel } from '../lib/subtitle-evidence'
import {
  BURN_IN_DISPLAY_CHOICES,
  BURN_IN_DISPLAY_LABEL,
  BURN_IN_FORCED_NOTICE,
  BURN_IN_MODE_NOTICE,
  BURN_IN_NOTICE,
  burnInSelectable,
  burnInSuffix,
} from '../lib/burn-in'
import { capabilityNotice } from '../lib/playback-capabilities'
import { usePlaybackKeys } from '../lib/playback-keyboard'
import {
  NATIVE_QUALITY_NOTICE,
  SOURCE_QUALITY_NOTICE,
  capHiddenNotice,
  fixedAboveCapNotice,
  fixedUnavailableNotice,
  qualityChoices,
  qualityStatus,
  type FixedChoice,
  type QualityEngine,
} from '../lib/playback-quality'
import {
  PROGRESS_DRAIN_MS,
  type ProgressResult,
  type ProgressWrite,
} from '../lib/playback-progress'

const newSeed = () =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
type LocalResume = { position: number; duration: number; completed: boolean }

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
    <PlayerVersions
      key={`${app.profile?.id}:${id}:${episode ?? ''}`}
      title={title.data}
      episode={episode}
      preferences={preferences.data}
    />
  )
}
/**
 * Loads the item's alternate files once. A 404 means the version routes are not
 * available (older server) and the player keeps its legacy single-file flow.
 */
function PlayerVersions({
  title,
  episode,
  preferences,
}: {
  title: Title
  episode?: string
  preferences: PlaybackPreferences
}) {
  const app = useApp()
  // Default episode identity stays fixed while progress/title queries refresh.
  const [episodeId] = useState(() => episode ?? title.playEpisodeId ?? undefined)
  const versions = useQuery({
    queryKey: ['media-versions', app.profile?.id, title.id, episodeId ?? null],
    queryFn: async () => {
      try {
        return await app.request<MediaVersionList>(
          `media-versions/${encodeURIComponent(title.id)}${episodeId ? `?episode=${encodeURIComponent(episodeId)}` : ''}`,
        )
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null
        throw error
      }
    },
    enabled: !!app.profile && !app.needsPicker,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    retry: false,
  })
  // A cached list may predate the last position save. The playing selection is
  // initialized once, so wait for this visit's response before mounting it.
  if (versions.isPending || !versions.isFetchedAfterMount)
    return <Loading message="Getting your screen ready…" />
  if (versions.error) return <ErrorState error={versions.error} />
  return (
    <PlayerContent
      title={title}
      episode={episodeId}
      preferences={preferences}
      versions={versions.data}
    />
  )
}
type SaveAttempt = {
  owner: string
  profile: string
  path: string
  fields: Record<string, unknown> | null
  itemId: string
  sessionKey: string
  duration: number
  versionKey: string | null
  completed: boolean
  latest: number
}
function PlayerContent({
  title,
  episode,
  preferences,
  versions,
}: {
  title: Title
  episode?: string
  preferences: PlaybackPreferences
  versions: MediaVersionList | null
}) {
  const app = useApp(),
    client = useQueryClient(),
    navigate = useNavigate(),
    video = useRef<HTMLVideoElement>(null)
  const episodeId = episode
  const ep = title.episodes.find((e) => e.id === episodeId),
    itemId = ep?.id ?? title.id
  const versionList = versions?.versions ?? []
  // The playing version (a whole file or one reviewed range of a combined file),
  // its start position and its viewing-session seed change together, and only
  // through an explicit, confirmed version switch.
  const [current, setCurrent] = useState(() => {
    if (versions) {
      const chosen =
        versions.versions.find(
          (v) => versionKeyOf(v) === (versions.selectedVersionKey ?? undefined),
        ) ?? versions.versions.find((v) => v.fileId === versions.selectedFileId)
      return {
        key: chosen ? versionKeyOf(chosen) : null,
        fileId: chosen?.fileId ?? null,
        segmentId: chosen?.segmentId ?? null,
        partsId: chosen?.partsId ?? null,
        start: chosen ? versionResumePoint(chosen) : 0,
        seed: newSeed(),
      }
    }
    // Without the version routes a reviewed range cannot open: never a
    // whole-file fallback.
    const fileId = ep?.fileId ?? (title.kind === 'movie' ? title.fileId : null)
    return {
      key: fileId ? `file:${fileId}` : null,
      fileId,
      segmentId: null as string | null,
      partsId: null as string | null,
      start: (ep ? ep.completed : title.completed) ? 0 : (ep?.position ?? title.position),
      seed: newSeed(),
    }
  })
  const fileId = current.fileId,
    segmentId = current.segmentId,
    partsId = current.partsId,
    versionKey = current.key,
    sessionSeed = current.seed,
    activeVersion = versionList.find((v) => versionKeyOf(v) === versionKey)
  const evidence = useSubtitleEvidence(
    title.id,
    ep?.id ?? null,
    segmentId || partsId ? null : fileId,
  )
  // Local resume per profile and version, so two ranges of one combined file never share a place.
  const local = useRef(new Map<string, LocalResume>()),
    completedFile = useRef<string | null>(null)
  const localKey = (key: string) => `${app.profile?.id ?? ''}:${key}`
  const [pending, setPending] = useState<MediaVersion | null>(null)
  const [session, setSession] = useState<PlaybackSession | null>(null),
    [mode, setMode] = useState<'auto' | 'direct' | 'remux'>('auto'),
    [audio, setAudio] = useState<number | undefined>(),
    [cap, setCap] = useState<number | null>(preferences.qualityCap ?? null),
    [subtitle, setSubtitle] = useState<string | null>(null),
    // Embedded bitmap stream rendered by the server; file-local, never automatic.
    [burnIn, setBurnIn] = useState<number | null>(null),
    // Which of that track's captions are drawn; explicit, reset with the track.
    [burnInMode, setBurnInMode] = useState<BurnInSubtitleMode>('all'),
    [error, setError] = useState(''),
    // Every Auto quality was reported undecodable before media opened; recovery stays manual.
    [refusal, setRefusal] = useState<string | null>(null),
    [ended, setEnded] = useState(false),
    [autoNext, setAutoNext] = useState(true),
    [countdown, setCountdown] = useState(5),
    [saved, setSaved] = useState(false),
    [retrySave, setRetrySave] = useState<ProgressWrite | null>(null),
    [retryingSave, setRetryingSave] = useState(false),
    [firstFrame, setFirstFrame] = useState<number | null>(null),
    [stalls, setStalls] = useState(0),
    [quality, setQuality] = useState('Auto'),
    // Fixed quality is a choice for this playback only: never a saved
    // preference. Its scope ties it to one version, viewing session and mode.
    [fixed, setFixed] = useState<FixedChoice | null>(null),
    // The current attempt's engine and selectable levels, and what is on screen.
    [qualityEngine, setQualityEngine] = useState<QualityEngine | null>(null),
    [playingLevel, setPlayingLevel] = useState<string | null>(null),
    [buffering, setBuffering] = useState(false),
    [qualityNotice, setQualityNotice] = useState(''),
    [qualityMode, setQualityMode] = useState(mode),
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
  // Captured once per verified playback attempt (its session id): the exact
  // profile, path and body fields, including any range or parts grant. A save
  // never borrows a newer attempt's session, grant or profile, and only the
  // current attempt's latest save may change what the page shows.
  const attempts = useRef(new Map<string, SaveAttempt>()),
    currentAttempt = useRef<string | null>(null)
  useEffect(
    () => () => {
      currentAttempt.current = null
    },
    [],
  )
  const following = ep ? followingEpisode(title.episodes, title.seasons, ep).episode : null
  const next = following && isPlayable(following) ? following : null
  // Sidecars belong to one file. A version never shows another file's captions;
  // a reviewed range shows only its session's clipped captions.
  // A joined episode's captions are its session's mapped tracks only.
  const sidecars = segmentId
    ? ((session?.segmentId === segmentId ? session.sidecars : undefined) ?? [])
    : partsId
      ? []
      : activeVersion
        ? activeVersion.subtitles
        : (ep?.subtitles ?? title.subtitles)
  const subtitles = [
    ...sidecars.map((t) => ({ ...t, supported: true })),
    ...(session?.subtitles ?? []),
  ]
  // Language preference picks text captions only; burn-in needs an explicit choice.
  const selected =
    burnIn != null
      ? `embedded-${burnIn}`
      : (subtitle ??
        subtitles.find((t) => t.supported && t.language === preferences.subtitleLanguage)?.id ??
        'off')
  const save = (
    done = false,
    snapshot?: { position: number; duration: number; session: string },
  ): Promise<ProgressResult | undefined> => {
    const owner = snapshot ? snapshot.session : currentAttempt.current
    const attempt = owner ? attempts.current.get(owner) : undefined
    if (!attempt) return Promise.resolve(undefined)
    // A pause/timeupdate after completion is already fenced. It must not
    // replace the sequence that owns the completion or its explicit retry.
    if (attempt.completed && !done && !snapshot) return Promise.resolve(undefined)
    let at: number
    if (snapshot) at = snapshot.position
    else {
      const el = video.current
      if (!el?.isConnected || !session || session.id !== owner || !loaded.current)
        return Promise.resolve(undefined)
      at = el.currentTime + offset.current
    }
    const duration = snapshot?.duration ?? attempt.duration
    if (!duration || !Number.isFinite(duration)) return Promise.resolve(undefined)
    const entry = {
      itemId: attempt.itemId,
      sessionKey: attempt.sessionKey,
      position: Math.max(0, Math.min(at, duration)),
      duration,
      completed: done || attempt.completed,
    }
    if (attempt.versionKey) local.current.set(`${attempt.profile}:${attempt.versionKey}`, entry)
    const sequence = ++attempt.latest
    return app.progress
      .enqueue({
        owner: attempt.owner,
        profile: attempt.profile,
        path: attempt.path,
        body: JSON.stringify(attempt.fields ? { ...entry, ...attempt.fields } : entry),
        kind: done || snapshot ? 'final' : 'partial',
      })
      .then((result) => {
        // Older replies never replace a newer body's status or another attempt's page.
        if (currentAttempt.current === attempt.owner && sequence === attempt.latest) {
          if (result.state === 'saved') {
            setSaved(true)
            setRetrySave(null)
          } else if (result.state === 'failed' || result.state === 'unknown') {
            setSaved(false)
            if (result.write.kind === 'final') setRetrySave(result.write)
            if (!document.hidden)
              app.notify(
                result.state === 'failed'
                  ? (result.error as Error).message
                  : 'Lantern did not confirm that your position was saved.',
              )
          }
        }
        return result
      })
  }
  const retryPosition = async () => {
    if (!retrySave || retryingSave || currentAttempt.current !== retrySave.owner) return
    const attempt = attempts.current.get(retrySave.owner)
    if (!attempt) return
    const sequence = ++attempt.latest
    setRetryingSave(true)
    const result = await app.progress.retry(retrySave)
    if (currentAttempt.current !== attempt.owner || sequence !== attempt.latest) return
    setRetryingSave(false)
    setSaved(result.state === 'saved')
    if (result.state === 'saved') setRetrySave(null)
    else if (result.state === 'failed' || result.state === 'unknown') setRetrySave(result.write)
    else setRetrySave(null)
  }
  const finish = async () => {
    if (completed.current) return
    const at = (video.current?.currentTime ?? 0) + offset.current
    if (session && at < session.duration - 2) {
      setError('The stream ended before this title finished. Retry playback to continue.')
      await save()
      return
    }
    completed.current = true
    const attempt = currentAttempt.current ? attempts.current.get(currentAttempt.current) : null
    if (attempt) attempt.completed = true
    setSaved(false)
    const result = await save(true)
    // An old attempt's completion never changes the replacement player's screen.
    if (!attempt || currentAttempt.current !== attempt.owner) return
    setEnded(true)
    if (result?.state !== 'saved') setAutoNext(false)
    if (result?.state === 'saved' && next && autoNext) {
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
  /**
   * The attempt's captured final save, kept even though its UI is gone. The
   * returned drain is bounded; on its deadline unsent saves are abandoned so
   * nothing of this attempt starts after the player's server close.
   */
  const onDispose = (snapshot: { position: number; duration: number; session: string }) => {
    if (timer.current) clearInterval(timer.current)
    const attempt = attempts.current.get(snapshot.session)
    const written = save(false, snapshot)
    const drained = attempt
      ? app.progress.drain(attempt.profile, attempt.owner, PROGRESS_DRAIN_MS).then(() => {
          app.progress.abandon(attempt.profile, attempt.owner)
        })
      : written.then(() => {})
    void drained.finally(() => {
      attempts.current.delete(snapshot.session)
      client.invalidateQueries({
        predicate: (q) =>
          ['feed', 'title', 'catalogue', 'requests', 'history', 'media-versions'].includes(
            String(q.queryKey[0]),
          ),
      })
    })
    return drained
  }
  /** Known ownership loss: unsent saves of that attempt are dropped; no final write. */
  const onLost = (sessionId: string) => {
    const attempt = attempts.current.get(sessionId)
    if (attempt) app.progress.abandon(attempt.profile, attempt.owner)
    attempts.current.delete(sessionId)
    if (currentAttempt.current === sessionId) {
      currentAttempt.current = null
      setRetrySave(null)
      setRetryingSave(false)
      setSaved(false)
    }
  }
  const updatePreference = async (value: Partial<PlaybackPreferences>) => {
    try {
      await app.request('preferences', { method: 'POST', body: JSON.stringify(value) })
      client.invalidateQueries({ queryKey: ['preferences'] })
    } catch (e) {
      app.notify((e as Error).message)
    }
  }
  const requestSwitch = (target: MediaVersion | undefined) => {
    if (!target || versionKeyOf(target) === versionKey) return
    video.current?.pause()
    setPending(target)
  }
  const switchVersion = (target: MediaVersion, start: number) => {
    // The old player's dispose saves its own file's position; nothing from the
    // old file (audio index, captions, seek target, timeline) carries over.
    if (timer.current) clearInterval(timer.current)
    timer.current = null
    setPending(null)
    setSession(null)
    setAudio(undefined)
    setSubtitle(null)
    setBurnIn(null)
    setBurnInMode('all')
    setSeek(undefined)
    if (mode === 'remux') setMode('auto')
    setError('')
    setRefusal(null)
    setEnded(false)
    setCountdown(5)
    setSaved(false)
    setRetrySave(null)
    setRetryingSave(false)
    setFirstFrame(null)
    setStalls(0)
    setFixed(null)
    setQualityNotice('')
    setPosition(start)
    started.current = performance.now()
    lastSave.current = 0
    setCurrent({
      key: versionKeyOf(target),
      fileId: target.fileId,
      segmentId: target.segmentId ?? null,
      partsId: target.partsId ?? null,
      start,
      seed: newSeed(),
    })
  }
  // Derived from the session the player verified; absent from older servers.
  const decision =
    session?.capabilities?.output === 'adaptive' ? session.capabilities.decision : null
  const deviceCheck = session ? capabilityNotice(session.capabilities, 'browser') : null
  const showDeviceCheck = !!session && (!session.capabilities || decision?.state === 'bounded')
  // A display change waits for the current attempt's verified session or failure.
  const burnInBusy = burnIn != null && !session && !error && !refusal
  // A file, version, viewing session or mode change leaves a fixed choice behind.
  if (qualityMode !== mode) {
    setQualityMode(mode)
    setFixed(null)
    setQualityNotice('')
  }
  usePlaybackKeys(video, !pending && !error && !ended)
  const qualityScope = `${versionKey}:${sessionSeed}`,
    fixedChoice = mode === 'auto' && fixed?.scope === qualityScope ? fixed : null,
    hlsLevels = qualityEngine?.kind === 'hls' ? qualityEngine.levels : null,
    { offered: qualityOffered, hidden: qualityHidden } = qualityChoices(hlsLevels ?? [], cap),
    playingQuality = hlsLevels?.find((level) => level.id === playingLevel) ?? null
  const qualityOptions =
    fixedChoice && !qualityOffered.some((level) => level.id === fixedChoice.id)
      ? [...qualityOffered, fixedChoice].sort((a, b) => a.height - b.height)
      : qualityOffered
  const focusById = (target: string) => document.getElementById(target)?.focus()
  if (!versions && ep && !ep.fileId && (ep.playable?.segmentId || ep.playable?.partsId))
    return (
      <div className="player-unavailable" role="alert">
        <Link to="/title/$id" params={{ id: title.id }} className="back-link">
          <ArrowLeft size={18} />
          Back to title
        </Link>
        <h1>This episode can’t be opened here.</h1>
        <p>{ep.playable?.partsId ? PARTS_UNSUPPORTED_CLIENT : SEGMENT_UNSUPPORTED_CLIENT}</p>
      </div>
    )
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
            {versionList.length > 1 && activeVersion ? ` · ${activeVersion.displayName}` : ''}
          </p>
        </div>
        <span className="player-quality">
          {mode === 'direct'
            ? (activeVersion?.resolution ?? title.resolution ?? 'Original')
            : quality}
          <span>
            {mode === 'auto'
              ? fixedChoice
                ? playingLevel === fixedChoice.id
                  ? 'FIXED QUALITY'
                  : `SWITCHING TO ${fixedChoice.height}P`
                : 'ADAPTIVE AUTO'
              : mode === 'remux'
                ? 'VIDEO COPY'
                : 'ORIGINAL FILE'}
          </span>
        </span>
      </header>
      <div className="video-stage">
        <VodVideo
          ref={video}
          key={`${versionKey}:${sessionSeed}`}
          fileId={fileId}
          segmentId={segmentId}
          partsId={partsId}
          parts={activeVersion?.parts ?? null}
          versionKey={versionKey ?? undefined}
          version={versions ? { titleId: title.id, episodeId: ep?.id ?? null } : undefined}
          mode={mode}
          audioTrack={audio}
          burnInSubtitleTrack={burnIn}
          burnInSubtitleMode={burnInMode}
          cap={cap}
          fixedLevel={fixedChoice?.id ?? null}
          initialPosition={current.start}
          selectedSubtitle={selected}
          sidecars={sidecars}
          seek={seek}
          controls
          autoPlay={!ended}
          playsInline
          preload="metadata"
          crossOrigin="use-credentials"
          aria-label={`${title.name} video player`}
          onPending={() => {
            loaded.current = false
            // The previous attempt keeps its captured final save but no longer owns this page.
            currentAttempt.current = null
            setRetrySave(null)
            setRetryingSave(false)
            setSession(null)
            setQuality('Auto')
            setQualityEngine(null)
            setPlayingLevel(null)
            setBuffering(false)
          }}
          onSession={(data) => {
            setSession(data)
            const playing = data.versionKey ?? `file:${data.fileId}`
            if (completedFile.current !== playing) {
              completedFile.current = playing
              completed.current = false
            }
            // A range or joined episode saves only against its own session's grant.
            if (
              (!segmentId || data.segmentId === segmentId) &&
              (!partsId || data.partsId === partsId)
            ) {
              const versioned = !!(versions && fileId)
              attempts.current.set(data.id, {
                owner: data.id,
                profile: app.profile!.id,
                path: versioned
                  ? `media-versions/${encodeURIComponent(title.id)}/progress`
                  : `progress/${title.id}`,
                fields: versioned
                  ? {
                      fileId,
                      ...(segmentId ? { segmentId, grant: data.progressGrant } : {}),
                      ...(partsId ? { partsId, grant: data.progressGrant } : {}),
                    }
                  : null,
                itemId,
                sessionKey: `${sessionSeed}:${itemId}`,
                duration: data.duration,
                versionKey,
                completed: completed.current,
                latest: 0,
              })
              currentAttempt.current = data.id
            } else currentAttempt.current = null
            if (data.mode !== 'adaptive')
              setQuality(activeVersion?.resolution ?? title.resolution ?? `${data.height}p`)
            setError('')
            setRefusal(null)
            loaded.current = false
          }}
          onFailure={(message, verifiedPosition) => {
            if (verifiedPosition !== undefined) setPosition(verifiedPosition)
            setError(message)
          }}
          onRefusal={setRefusal}
          onOffset={(value) => {
            offset.current = value
          }}
          onQuality={(value, bw, seconds, level) => {
            setQuality(value)
            setBandwidth(bw)
            setBuffer(seconds)
            setPlayingLevel(level ?? null)
          }}
          onEngine={setQualityEngine}
          onFixedUnavailable={(level) => {
            // Shown, never silent; only the choice that was refused is cleared.
            if (fixedChoice?.id !== level) return
            setFixed(null)
            setQualityNotice(fixedUnavailableNotice(fixedChoice.height))
          }}
          onCanPlay={() => setBuffering(false)}
          onDispose={onDispose}
          onLost={onLost}
          onLoadedMetadata={() => {
            loaded.current = true
          }}
          onPlaying={() => {
            setBuffering(false)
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
            if (loaded.current && !video.current?.paused) setBuffering(true)
          }}
          onTimeUpdate={() => {
            // Clearing lost or pending media resets its DOM clock to zero.
            // Only a confirmed, loaded attempt may move the remembered position.
            if (!loaded.current || !session) return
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
        {refusal ? (
          <div className="player-overlay" role="alert">
            <h2>This browser can’t play Auto for this title.</h2>
            <p>{refusal}</p>
            <div className="title-actions">
              {segmentId || burnIn != null ? null : (
                <button
                  className="button primary"
                  onClick={() => {
                    setRefusal(null)
                    setError('')
                    setAudio(undefined)
                    setMode('direct')
                  }}
                >
                  Try Original (not checked)
                </button>
              )}
              <Link to="/title/$id" params={{ id: title.id }} className="button secondary">
                Back to title
              </Link>
            </div>
          </div>
        ) : null}
        {error && !refusal && (
          <div className="player-overlay" role="alert">
            <h2>We couldn’t get this one playing.</h2>
            <p>{error}</p>
            <div className="title-actions">
              <button
                className="button primary"
                onClick={() => {
                  setError('')
                  setSeek({ position, sequence: (seek?.sequence ?? 0) + 1 })
                }}
              >
                Retry {mode === 'direct' ? 'Original' : mode === 'remux' ? 'Remux' : 'Auto'}
              </button>
              {burnIn != null && burnInMode === 'forced-only' ? (
                <button
                  className="button secondary"
                  onClick={() => {
                    // Same file, track and verified position; every caption drawn.
                    setError('')
                    setBurnInMode('all')
                    focusById('burn-in-display')
                  }}
                >
                  Show all captions
                </button>
              ) : null}
              {burnIn != null ? (
                <button
                  className="button secondary"
                  onClick={() => {
                    setError('')
                    setBurnIn(null)
                    setBurnInMode('all')
                    setSubtitle('off')
                    focusById('subtitle-track')
                  }}
                >
                  Turn off captions
                </button>
              ) : segmentId ? null : (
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
              )}
            </div>
          </div>
        )}
        {ended && !error && (
          <div className="player-overlay">
            <span className="eyebrow">{next ? 'KEEP THE EVENING GOING' : 'THAT’S A WRAP'}</span>
            <h2>{next ? 'Up next.' : 'A good story stays with you.'}</h2>
            <p>
              {next
                ? next.name
                : saved
                  ? 'Your progress is saved to your profile.'
                  : 'Lantern did not confirm that your progress was saved.'}
            </p>
            {next && !saved ? (
              <p role="status">Lantern did not confirm that your progress was saved.</p>
            ) : null}
            <div className="title-actions">
              {retrySave ? (
                <button
                  className="button secondary"
                  disabled={retryingSave}
                  onClick={() => void retryPosition()}
                >
                  {retryingSave ? 'Saving position…' : 'Retry saving position'}
                </button>
              ) : null}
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
      {pending && activeVersion && (
        <VersionSwitchDialog
          from={activeVersion}
          to={pending}
          position={position}
          local={local.current.get(localKey(versionKeyOf(pending)))}
          onCancel={() => {
            setPending(null)
            if (!ended) video.current?.play().catch(() => {})
          }}
          onConfirm={(start) => switchVersion(pending, start)}
        />
      )}
      {versions?.selectionUnavailable &&
        activeVersion &&
        versionKey === (versions.selectedVersionKey ?? `file:${versions.selectedFileId}`) && (
          <p className="player-version-notice" role="status">
            The version you last watched is no longer available, so Lantern opened{' '}
            {activeVersion.displayName}
            {current.start > 0 ? ' at its own saved position.' : ' from the beginning.'}
          </p>
        )}
      <div className="player-controls">
        {versionList.length > 1 && (
          <label>
            Version
            <select
              aria-label="Version"
              value={activeVersion ? versionChoice(activeVersion) : ''}
              onChange={(e) =>
                requestSwitch(versionList.find((v) => versionChoice(v) === e.target.value))
              }
            >
              {versionList.map((v) => (
                <option key={versionKeyOf(v)} value={versionChoice(v)}>
                  {versionSummary(v)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Playback
          <select
            aria-label="Playback mode"
            aria-describedby={
              segmentId
                ? 'segment-mode-note'
                : partsId
                  ? 'parts-mode-note'
                  : burnIn != null
                    ? 'burn-in-mode-note'
                    : undefined
            }
            value={mode}
            onChange={(e) => {
              setError('')
              setRefusal(null)
              if (e.target.value === 'direct') setAudio(undefined)
              setMode(e.target.value as typeof mode)
            }}
          >
            <option value="auto">Auto · adaptive</option>
            <option value="direct" disabled={burnIn != null || !!segmentId || !!partsId}>
              Original file
            </option>
            {session?.sourceCodec === 'h264' && !segmentId && !partsId ? (
              <option value="remux" disabled={burnIn != null}>
                Remux · preserve video
              </option>
            ) : null}
          </select>
          {segmentId ? (
            <small id="segment-mode-note" className="player-mode-note">
              {SEGMENT_MODE_REASON}
            </small>
          ) : null}
          {partsId ? (
            <small id="parts-mode-note" className="player-mode-note">
              {PARTS_MODE_REASON}
            </small>
          ) : null}
          {burnIn != null && (
            <small id="burn-in-mode-note" className="player-mode-note">
              {BURN_IN_MODE_NOTICE}
            </small>
          )}
        </label>
        {mode === 'auto' && (
          <label>
            Quality cap
            <select
              aria-label="Quality cap"
              value={cap ?? 0}
              aria-describedby={
                qualityEngine?.kind === 'native' ? 'native-quality-note' : undefined
              }
              onChange={(e) => {
                const value = Number(e.target.value) || null
                setCap(value)
                if (fixedChoice && value != null && fixedChoice.height > value) {
                  setFixed(null)
                  setQualityNotice(fixedAboveCapNotice(fixedChoice.height, value))
                }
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
            {qualityEngine?.kind === 'native' ? (
              <small id="native-quality-note" className="player-mode-note">
                {NATIVE_QUALITY_NOTICE}
              </small>
            ) : null}
          </label>
        )}
        {mode === 'auto' && qualityEngine?.kind !== 'native' ? (
          <label>
            Quality
            <select
              aria-label="Quality"
              aria-describedby="quality-status"
              value={fixedChoice?.id ?? 'auto'}
              onChange={(e) => {
                const level = qualityOffered.find((l) => l.id === e.target.value)
                setQualityNotice('')
                // Only an offered level of this playback; anything else is Auto.
                setFixed(level ? { scope: qualityScope, id: level.id, height: level.height } : null)
              }}
            >
              <option value="auto">Auto</option>
              {qualityOptions.map((level) => (
                <option key={level.id} value={level.id}>
                  {level.height}p
                </option>
              ))}
            </select>
            <small id="quality-status" className="player-mode-note" role="status">
              {qualityNotice ? `${qualityNotice} ` : ''}
              {hlsLevels
                ? qualityStatus({ fixed: fixedChoice, playing: playingQuality, buffering })
                : `${fixedChoice ? `${fixedChoice.height}p selected` : 'Auto'} · waiting for playback`}
              {hlsLevels && cap != null && qualityHidden > 0
                ? ` ${capHiddenNotice(qualityHidden, cap)}`
                : ''}
            </small>
          </label>
        ) : null}
        {mode !== 'auto' ? (
          <label>
            Quality
            <select
              aria-label="Quality"
              aria-describedby="source-quality-note"
              value="source"
              disabled
            >
              <option value="source">
                Source ·{' '}
                {mode === 'direct'
                  ? (activeVersion?.resolution ?? title.resolution ?? 'Original')
                  : quality}
              </option>
            </select>
            <small id="source-quality-note" className="player-mode-note">
              {SOURCE_QUALITY_NOTICE}
            </small>
          </label>
        ) : null}
        <div className="player-track-select player-subtitle-controls">
          <Subtitles size={19} />
          <label htmlFor="subtitle-track">Subtitles</label>
          <select
            id="subtitle-track"
            value={selected}
            onChange={(e) => {
              const track = subtitles.find((t) => t.id === e.target.value),
                embedded = session?.subtitles.find((t) => t.id === e.target.value)
              const bitmap = embedded && burnInSelectable(embedded) ? embedded.index : null
              // Off or a text caption removes burn-in (one reopen at the same place);
              // a bitmap track reopens the same file in Auto with that exact stream.
              setError('')
              setRefusal(null)
              setBurnIn(bitmap)
              // A display choice belongs to one track: a new choice starts at All.
              setBurnInMode('all')
              if (bitmap != null) setMode('auto')
              setSubtitle(e.target.value)
              updatePreference({ subtitleLanguage: track?.language ?? 'off' })
            }}
          >
            <option value="off">Off</option>
            {subtitles.map((t) => (
              <option key={t.id} value={t.id} disabled={!t.supported && !burnInSelectable(t)}>
                {subtitleChoiceLabel(
                  t.language === 'pt-PT' ? 'Português (Portugal)' : t.label,
                  evidence.get(t.id),
                )}
                {burnInSuffix(t)}
              </option>
            ))}
          </select>
          {segmentId ? (
            <small className="player-mode-note" role="note">
              {SEGMENT_EVIDENCE_NOTICE}
            </small>
          ) : (
            <SubtitleEvidenceNote
              evidence={evidence}
              captionId={selected}
              language={subtitles.find((t) => t.id === selected)?.language ?? ''}
            />
          )}
        </div>
        {burnIn != null && (
          <label>
            {BURN_IN_DISPLAY_LABEL}
            <select
              id="burn-in-display"
              aria-label={BURN_IN_DISPLAY_LABEL}
              aria-describedby={burnInMode === 'forced-only' ? 'burn-in-forced-note' : undefined}
              aria-disabled={burnInBusy || undefined}
              value={burnInMode}
              onChange={(e) => {
                // Busy: the controlled value stays and focus is kept.
                if (burnInBusy) return
                setError('')
                setRefusal(null)
                setBurnInMode(e.target.value === 'forced-only' ? 'forced-only' : 'all')
              }}
            >
              {BURN_IN_DISPLAY_CHOICES.map((choice) => (
                <option key={choice.id} value={choice.id}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
        )}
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
              setRefusal(null)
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
      {showDeviceCheck ? (
        <p className="player-burn-in-notice player-capability-notice" role="status">
          {deviceCheck}
        </p>
      ) : null}
      {burnIn != null && (
        <p className="player-burn-in-notice" role="status">
          {BURN_IN_NOTICE}
        </p>
      )}
      {burnIn != null && burnInMode === 'forced-only' && (
        <p id="burn-in-forced-note" className="player-burn-in-notice" role="status">
          {BURN_IN_FORCED_NOTICE}
        </p>
      )}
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
          {deviceCheck ? <p>Device check: {deviceCheck}</p> : null}
          <p>
            Time to playback: {firstFrame == null ? '—' : `${firstFrame} ms`} · Buffer waits:{' '}
            {stalls} · Buffer: {Math.round(buffer)} sec · Throughput estimate:{' '}
            {Math.round(bandwidth / 1000)} kbps
          </p>
          {activeVersion?.range ? (
            <p>{segmentRangeLabel(activeVersion.range.start, activeVersion.range.end)}</p>
          ) : null}
          {activeVersion && (
            <p>
              Version: {versionSummary(activeVersion)}
              {activeVersion.reviewed ? ' · reviewed label' : ' · unlabelled'}
              {versionList.length > 1 ? ` · ${VERSION_TIMING_NOTICE}` : ''}
            </p>
          )}
          <p>
            Auto includes server encoding time in measured delivery. Subtitle selection does not
            establish synchronization or language verification.
          </p>
        </details>
      </div>
    </main>
  )
}
