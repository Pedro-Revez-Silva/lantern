import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { statSync, createWriteStream, type BigIntStats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { Readable, Transform, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { PlaybackLevel, PlaybackSession, PlaybackTrack, Profile } from '../lib/types.ts'
import { Store, id, digest, fail, HttpError, type Row } from './store.ts'
import { titleRow, active } from './domain.ts'
import { assertFileLibrary, titleScopeSql } from './library-access.ts'
import { mediaPath, LOCAL_MEDIA_FORMATS } from './media-paths.ts'
import { PlaybackCache, type CacheSourceOwner } from './playback-cache.ts'
import { streamFile } from './library.ts'
import { requireNodeVodAdmission } from './file-record-owner.ts'
import { acquireMediaClaim, type MediaClaimResource } from './media-claims.ts'
import { claimedFileBody, openFileBody, sameReadIdentity } from './media-file-reader.ts'
import {
  VOD_HEARTBEAT_SECONDS,
  VOD_OWNERSHIP_PROTOCOL,
  VOD_TRACKED_LEASE_MS,
  admitVodRead,
  endVodOwner,
  openVodOwner,
  trackVodOwner,
  type VodOwner,
  type VodRead,
} from './vod-ownership.ts'
import { resolutionHeight } from './media-quality.ts'
import {
  wholeVodClock,
  wholeVodTailCut,
  VOD_TAIL_VERSION,
  wholeVodPlan,
  wholeVodVideoFilters,
  VOD_CLOCK_VERSION,
  VOD_VIDEO_CLOCK_ARGS,
  type WholeVodClock,
} from './vod-clock.ts'
import {
  checkTransportVodFrames,
  HELD_PICTURE_LOG_ARGS,
  heldPictureCheck,
  transportVodCut,
  VOD_TS_VERSION,
} from './vod-ts.ts'
import { exactVodAudioChunk, VOD_AUDIO_SEAM_VERSION } from './vod-audio-seam.ts'
import {
  PGS_FORCED_RENDERER,
  PGS_LIMITS,
  PGS_RENDERER,
  BITMAP_FRAME_RENDERER,
  burnInCapability,
  burnInFilter,
  chunkCaptions,
  chunkHasCaptions,
  PgsIndexCache,
  type PgsSelection,
  type PgsTrack,
} from './pgs-captions.ts'
import {
  SEGMENT_CONTRACT,
  chunkPlan,
  claimByFile,
  claimForPath,
  clipCaptions,
  frameAbsolute,
  frameClock,
  issueGrant,
  parseTimeline,
  rangeDuration,
  segmentById,
  setValidity,
  type SegmentRow,
  type Timeline,
} from './episode-segments.ts'
import { SEGMENT_MODE_REASON, segmentVersionKey } from '../lib/combined-episodes.ts'
import {
  RANGE_PGS_FORCED_EMPTY,
  RANGE_PGS_NOT_REVIEWED,
  RANGE_PGS_RENDERER,
  rangeBurnInGraph,
  rangeChunkCaptions,
  rangeChunkHasCaptions,
  rangeHasForced,
  reviewedPgsStream,
  type RangeChunkCaptions,
} from './range-pgs.ts'
import {
  DVD_CODEC,
  DVD_FORCED_RENDERER,
  DVD_LIMITS,
  DVD_RENDERER,
  DVD_TRACK,
  dvdCapability,
  dvdExtractionArgs,
  indexDvd,
  reviewedDvdStream,
} from './dvd-captions.ts'
import {
  DVB_CODEC,
  DVB_FORCED_UNAVAILABLE,
  DVB_LIMITS,
  DVB_RENDERER,
  DVB_TRACK,
  dvbCapability,
  dvbOriginTicks,
  indexDvbTrack,
  reviewedDvbStream,
} from './dvb-captions.ts'
import { dvbExtractionArgs } from './dvb-caption-stream.ts'
import {
  ENCODER_CHANGED,
  VAAPI_CONTRACT,
  VAAPI_UPLOAD,
  encoderFor,
  ensureVaapi,
  recordVaapiRender,
  requireVaapi,
  sameEncoder,
  vaapiDeviceArgs,
  vaapiCodecPrefix,
  vaapiRenderError,
  vaapiVideoArgs,
  vodEncoderConfig,
  vodEncoderStatus,
  type EncoderChoice,
} from './vod-encoder.ts'
import {
  AUTO_AUDIO,
  CAPABILITY_CONTRACT,
  autoLevelFacts,
  decideAuto,
  evidenceProblem,
  type CapabilityEvidence,
} from '../lib/playback-capabilities.ts'
import {
  partsMemberByFile,
  partsMemberInvolved,
  partsMemberValidity,
  partsSetById,
} from './episode-parts-store.ts'
/**
 * Optional identity a caller expects the file to have. When present, every
 * source check (before probing, after async work and on each resource request)
 * verifies the file still belongs to exactly this title and episode.
 * `segmentId` selects one reviewed range of a registered combined file; it is
 * required for such a file and refused for any other (episode-segments.ts).
 */
export type PlaybackExpectation = {
  titleId: string
  episodeId: string | null
  segmentId?: string | null
}
/** What a session or a pending start involves, for registration eligibility checks. */
export type PlaybackTarget = {
  fileId: string
  path: string
  titleId: string
  episodeId: string | null
}
type SegmentState = { row: SegmentRow; timeline: Timeline; a: number; b: number }
type Session = {
  dto: PlaybackSession
  expect?: PlaybackExpectation
  device: string
  profile: string
  path: string
  fingerprint: string
  binding: string
  audio: number | null
  video: number
  metadata: Row
  wholeClock?: WholeVodClock
  last: number
  mode: 'direct' | 'remux' | 'adaptive'
  /** Embedded PGS stream rendered into adaptive video (see pgs-captions.ts). */
  burnIn: number | null
  /** Which of its composition objects are drawn; null exactly when `burnIn` is. */
  burnInMode: PgsSelection | null
  /** Bitmap format of `burnIn` (PGS, DVD SPU or DVB); null exactly when `burnIn` is. */
  burnInFormat: BitmapFormat | null
  /** Container-declared DVD subtitle frame (probe), used only without a header `size:`. */
  burnInCanvas: { width: number; height: number } | null
  target: PlaybackTarget
  /** Reviewed range bounds, always from the immutable server record. */
  segment?: SegmentState
  /** Auto video backend fixed at start (vod-encoder.ts); null for Original/Remux. */
  encoder: EncoderChoice | null
  /** Authorized Auto ladder at start; capability evidence may only narrow it, once. */
  offered: PlaybackLevel[]
  negotiated: boolean
  /** Durable source owner from before the first probe (vod-ownership.ts). */
  owner: VodOwner
  /** The exact physical source this session claimed. */
  src: SourceRef
}
/**
 * Server-side source identity of a session or a start: never sent to a client.
 * Shared work verifies it, never the creating session.
 */
type SourceRef = {
  fileId: string
  libraryId: string | null
  rowPath: string
  path: string
  identity: BigIntStats
  segmentId: string | null
  /** Reviewed multipart source this member ref belongs to (episode-parts-playback.ts). */
  partsSetId?: string | null
  /** Range sidecars owned with the session, by row id: their observed physical keys. */
  sidecars: Map<string, { device: string; inode: string }>
}
type Manager = {
  capabilityKey: Buffer
  cache: PlaybackCache
  sessions: Map<string, Session>
  probes: Map<string, Promise<Row>>
  clocks: Map<string, Promise<WholeVodClock>>
  /** Indexed PGS tracks by fingerprint and stream, least recently used first. */
  pgs: PgsIndexCache
  /** Starts awaiting probes, registered before their first await. */
  pending: Map<string, PlaybackTarget>
  /** Ended sessions whose admitted work has not closed yet. */
  draining: Map<VodOwner, PlaybackTarget>
}
const CHUNK = 8
const TTL = 18e5
function h264Level(height: number, fps: number) {
  return height <= 720
    ? fps > 30
      ? 40
      : 31
    : height <= 1080
      ? fps > 30
        ? 42
        : 40
      : fps > 30
        ? 52
        : 51
}
function h264Codec(height: number, fps: number, prefix = '6400') {
  const level = h264Level(height, fps)
  return `avc1.${prefix}${level.toString(16).padStart(2, '0')}`
}
const managers = new WeakMap<Store, Manager>()
function manager(store: Store) {
  let m = managers.get(store)
  if (!m) {
    m = {
      capabilityKey: randomBytes(32),
      cache: new PlaybackCache(store),
      sessions: new Map(),
      probes: new Map(),
      clocks: new Map(),
      pgs: new PgsIndexCache(),
      pending: new Map(),
      draining: new Map(),
    }
    managers.set(store, m)
    const value = m
    // Lapsed leases and TTLs end promptly, not only at the next start.
    const timer = setInterval(() => {
      for (const [key, s] of value.sessions) if (s.dto.expiresAt < Date.now()) retire(store, key)
    }, 500)
    timer.unref()
    store.disposers.add(() => {
      clearInterval(timer)
      // Owners end with their claims; a closed database leaves the rows protective.
      value.sessions.clear()
      value.pending.clear()
      value.pgs.close()
    })
  }
  return m
}
const SOURCE_CHANGED = 'The source file changed. Reopen the player.'
/**
 * Ends one published session: aborts its admission and admitted work, and
 * releases (or, for untracked delivered media, fences) only after that work
 * closed. `explicit` is a verified client stop.
 */
function retire(store: Store, sessionId: string, explicit = false) {
  const s = managers.get(store)?.sessions.get(sessionId)
  if (s) endVodOwner(store, s.owner, explicit)
}
function sourceRef(original: ReturnType<typeof source>): SourceRef {
  let identity: BigIntStats
  try {
    identity = statSync(original.path, { bigint: true })
  } catch {
    return fail(404, 'This media file is unavailable.')
  }
  if (!identity.isFile()) fail(404, 'This media file is unavailable.')
  return {
    fileId: original.file.id as string,
    libraryId: (original.file.library_id as string | null) ?? null,
    rowPath: original.file.path as string,
    path: original.path,
    identity,
    segmentId: original.segment?.id ?? null,
    sidecars: new Map(),
  }
}
/**
 * A range session's sidecars, owned for its whole lifetime (they are listed in
 * its DTO), up to the 64-resource batch. Metadata only; a sidecar that cannot
 * be resolved, or is replaced later, is claimed per read instead.
 */
function ownSidecars(store: Store, ref: SourceRef) {
  const rows = store.all('SELECT id,path FROM subtitles WHERE file_id=? ORDER BY rowid', ref.fileId)
  for (const row of rows.slice(0, 63)) {
    try {
      const info = statSync(mediaPath(store, row.path), { bigint: true })
      if (info.isFile())
        ref.sidecars.set(row.id as string, { device: String(info.dev), inode: String(info.ino) })
    } catch {}
  }
}
const sidecarScope = (
  ref: SourceRef,
  sidecar: string,
  key: { device: string; inode: string },
): MediaClaimResource => ({
  kind: 'file',
  id: `subtitle:${sidecar}`,
  ...(ref.libraryId ? { libraryId: ref.libraryId } : {}),
  ...key,
})
/** The session owner's scope: its file, then any owned sidecars. */
const ownerScope = (ref: SourceRef) => [
  sourceScope(ref),
  ...[...ref.sidecars].map(([sidecar, key]) => sidecarScope(ref, sidecar, key)),
]
const sourceScope = (ref: SourceRef): MediaClaimResource => ({
  kind: 'file',
  id: ref.fileId,
  ...(ref.libraryId ? { libraryId: ref.libraryId } : {}),
  device: String(ref.identity.dev),
  inode: String(ref.identity.ino),
})
/**
 * The current physical source and catalogue binding of shared work: the same
 * present row, path, library, stat identity and whole-file/range status. It
 * checks no session, so one creator's revocation never stops other viewers.
 */
function verifySource(store: Store, ref: SourceRef) {
  const file = store.one('SELECT path,library_id FROM files WHERE id=? AND present=1', ref.fileId)
  if (!file || file.path !== ref.rowPath || (file.library_id ?? null) !== ref.libraryId)
    return fail(409, SOURCE_CHANGED)
  let now: BigIntStats
  try {
    if (mediaPath(store, file.path) !== ref.path) fail(409, SOURCE_CHANGED)
    now = statSync(ref.path, { bigint: true })
  } catch {
    return fail(409, SOURCE_CHANGED)
  }
  if (!sameReadIdentity(ref.identity, now)) fail(409, SOURCE_CHANGED)
  // A reviewed part is shared work only of its own multipart source; any
  // other whole-file work on it (or on a link to its bytes) is refused.
  if (ref.partsSetId) {
    const member = partsMemberByFile(store, ref.fileId),
      set = ref.partsSetId ? partsSetById(store, ref.partsSetId) : undefined
    if (
      !member ||
      !set ||
      member.set_id !== set.id ||
      member.path !== ref.path ||
      !partsMemberValidity(store, set, member).ok
    )
      fail(409, SOURCE_CHANGED)
    return
  }
  if (partsMemberInvolved(store, ref.fileId, ref.path)) fail(409, SOURCE_CHANGED)
  const set = claimByFile(store, ref.fileId)
  if (ref.segmentId) {
    const row = segmentById(store, ref.segmentId)
    if (!set || !row || row.set_id !== set.id || row.file_id !== ref.fileId)
      fail(409, SOURCE_CHANGED)
    if (!setValidity(store, row!.set).ok) fail(409, SOURCE_CHANGED)
  } else if (set || claimForPath(store, ref.path)) fail(409, SOURCE_CHANGED)
}
/** claimedFileBody with its store and resources bound, in openFileBody's shape. */
const claimedFileBodyFor =
  (store: Store, resources: MediaClaimResource[]): typeof openFileBody =>
  (path, identity, signal, validate, range, hooks) =>
    claimedFileBody(store, resources, path, identity!, signal, validate, range, hooks)
const sourceOwner = (store: Store, ref: SourceRef): CacheSourceOwner => ({
  resources: [sourceScope(ref)],
  verify: () => verifySource(store, ref),
})
const WRONG_ITEM = 'This version is not available for this title or episode.'
function source(store: Store, profile: Profile, fileId: string, expect?: PlaybackExpectation) {
  const file =
    store.one('SELECT * FROM files WHERE id=? AND present=1', fileId) ??
    fail(404, 'This media file is unavailable.')
  // A registered combined file is never a whole-file version: it opens only as
  // one exact reviewed range, and a range id never opens any other file.
  const claim = claimByFile(store, file.id)
  let segment: SegmentRow | undefined
  if (claim || expect?.segmentId) {
    if (!claim || !expect?.segmentId) fail(404, WRONG_ITEM)
    segment = segmentById(store, expect!.segmentId!)
    if (
      !segment ||
      segment.set_id !== claim!.id ||
      segment.file_id !== file.id ||
      file.title_id !== expect!.titleId ||
      segment.title_id !== expect!.titleId ||
      segment.episode_id !== expect!.episodeId
    )
      fail(404, WRONG_ITEM)
  }
  if (expect) {
    // Identity first, so a mismatch reveals nothing about the other title.
    if (
      file.title_id !== expect.titleId ||
      (!segment && (file.episode_id ?? null) !== expect.episodeId)
    )
      fail(404, WRONG_ITEM)
    if (
      expect.episodeId != null &&
      !store.one(
        'SELECT id FROM episodes WHERE id=? AND title_id=?',
        expect.episodeId,
        expect.titleId,
      )
    )
      fail(404, WRONG_ITEM)
  }
  const title = titleRow(store, profile, file.title_id)
  assertFileLibrary(store, profile, file)
  if (expect && (title.kind === 'series') !== (expect.episodeId != null)) fail(404, WRONG_ITEM)
  const path = mediaPath(store, file.path),
    info = statSync(path)
  if (!segment && claimForPath(store, path)) fail(404, WRONG_ITEM)
  // A reviewed part (or any link to its bytes) never opens as a whole file.
  if (partsMemberInvolved(store, file.id, path)) fail(404, WRONG_ITEM)
  if (segment) {
    // Same canonical path, library configuration and exact reviewed stat identity.
    if (!setValidity(store, segment.set).ok || path !== segment.set.path)
      fail(404, 'This media file is unavailable.')
  }
  return {
    file,
    path,
    segment,
    fingerprint: digest(
      `${path}|${info.dev}|${info.ino}|${info.size}|${info.mtimeMs}${segment ? `|${segment.set.mtime}` : ''}`,
    ),
    // Kept apart from the physical fingerprint (a derived-cache key): a reviewed
    // file-binding correction (file-bindings.ts) ends every session opened under
    // the old title/episode, including sessions started without an expectation.
    binding: segment
      ? `${file.title_id}|segment:${segment.id}`
      : `${file.title_id}|${file.episode_id ?? ''}`,
    target: {
      fileId: file.id as string,
      path,
      titleId: file.title_id as string,
      episodeId: (segment ? segment.episode_id : (file.episode_id ?? null)) as string | null,
    },
  }
}
/**
 * True when any live session or pending (still probing) start involves a
 * target accepted by `test`. Used by combined-episode registration so it never
 * claims a source or episode somebody is opening or watching.
 */
const involvements = new Set<(store: Store, test: (target: PlaybackTarget) => boolean) => boolean>()
/** Other session registries (multipart sessions) report their live and pending targets here. */
export function registerPlaybackInvolvement(
  check: (store: Store, test: (target: PlaybackTarget) => boolean) => boolean,
) {
  involvements.add(check)
}
export function playbackInvolves(store: Store, test: (target: PlaybackTarget) => boolean) {
  for (const check of involvements) if (check(store, test)) return true
  const m = managers.get(store)
  if (!m) return false
  for (const s of m.sessions.values())
    if (s.dto.expiresAt >= Date.now() && test(s.target)) return true
  for (const target of m.pending.values()) if (test(target)) return true
  // An ended session is still involved until its admitted work closed.
  for (const [owner, target] of m.draining) if (!owner.finished && test(target)) return true
  return false
}
function processFile(
  program: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal?: AbortSignal,
  timeout = 6e4,
  maxOutput = 2e6,
  destination?: { path: string; maximum: number },
  input?: Buffer,
  checkDiagnostics?: (diagnostics: string) => void,
) {
  return new Promise<string>((resolveResult, reject) => {
    if (signal?.aborted) {
      reject(new HttpError(499, 'Playback was cancelled.'))
      return
    }
    const child = spawn(program, ['-format_whitelist', LOCAL_MEDIA_FORMATS, ...args], {
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>
    if (input) {
      // A failed encoder closes its input early; the exit status reports it.
      child.stdin!.on('error', () => {})
      child.stdin!.end(input)
    }
    let output = '',
      failure: Error | undefined,
      settled = false,
      diagnostics = ''
    let written = 0
    const writing = destination
      ? pipeline(
          child.stdout,
          new Transform({
            transform(chunk, _encoding, callback) {
              written += chunk.length
              if (written > destination.maximum)
                callback(new HttpError(503, 'The generated segment exceeded its cache allowance.'))
              else callback(null, chunk)
            },
          }),
          createWriteStream(destination.path, { flags: 'wx', mode: 0o600 }),
        ).catch(() => {
          failure ??= new HttpError(
            503,
            'The generated segment could not fit in the playback cache.',
          )
          child.kill('SIGKILL')
        })
      : Promise.resolve()
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      error ? reject(error) : resolveResult(output)
    }
    const abort = () => {
      failure = new HttpError(499, 'Playback was cancelled.')
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => {
      failure ??= new HttpError(
        503,
        'The playback encoder is too slow for this request. Try a lower quality.',
      )
      child.kill('SIGKILL')
    }, timeout)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (data) => {
      if (destination) return
      output += data.toString()
      if (output.length > maxOutput) {
        failure = new HttpError(503, 'The media metadata response is too large.')
        child.kill('SIGKILL')
      }
    })
    child.stderr.on('data', (data: Buffer) => {
      if (checkDiagnostics)
        diagnostics += data.subarray(0, 65537 - diagnostics.length).toString('latin1')
    })
    child.on('error', () => {
      failure = new HttpError(
        503,
        `${program === 'ffmpeg' ? 'FFmpeg' : 'FFprobe'} is required for this playback mode.`,
      )
    })
    child.on('close', async (code) => {
      await writing
      if (!failure && checkDiagnostics) {
        try {
          if (diagnostics.length > 65536) fail(503, 'The media diagnostics response is too large.')
          checkDiagnostics(diagnostics)
        } catch (error) {
          failure = error as Error
        }
      }
      finish(
        failure ??
          (code || (checkDiagnostics && code !== 0)
            ? new HttpError(
                503,
                'This source could not be converted. Choose Original or try another audio track.',
              )
            : undefined),
      )
    })
  })
}
/**
 * One FFprobe run with its own source claim from before slot queuing until
 * the process and its output closed (processFile settles only at `close`),
 * so a shared probe outlives any one start that is waiting for it.
 */
async function metadataProcess(
  store: Store,
  ref: SourceRef,
  args: string[],
  maximum = 2e6,
  checkDiagnostics?: (diagnostics: string) => void,
) {
  const claim = acquireMediaClaim(store, 'cache', [sourceScope(ref)])
  const controller = new AbortController(),
    dispose = () => controller.abort()
  store.disposers.add(dispose)
  const signal = AbortSignal.any([controller.signal, claim.signal])
  let release: (() => void) | undefined
  try {
    release = await manager(store).cache.worker(signal)
    // The slot may have waited: no process starts for a changed or unowned source.
    claim.check()
    verifySource(store, ref)
    return await processFile(
      'ffprobe',
      args,
      signal,
      15000,
      maximum,
      undefined,
      undefined,
      checkDiagnostics,
    )
  } finally {
    release?.()
    store.disposers.delete(dispose)
    claim.release()
  }
}
/**
 * Runs `work` inside one of the shared playback processing slots (the same
 * admission, queue limit and shutdown cancellation as playback encoders).
 */
export async function withProcessingSlot<T>(
  store: Store,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController(),
    dispose = () => controller.abort()
  store.disposers.add(dispose)
  let release: (() => void) | undefined
  try {
    release = await manager(store).cache.worker(controller.signal)
    return await work(controller.signal)
  } finally {
    release?.()
    store.disposers.delete(dispose)
  }
}
function probe(store: Store, ref: SourceRef, key: string) {
  const m = manager(store),
    existing = m.probes.get(key)
  if (existing) return existing
  if (m.probes.size >= 128) m.probes.delete(m.probes.keys().next().value!)
  const path = ref.path
  const promise = metadataProcess(store, ref, [
    '-v',
    'error',
    '-protocol_whitelist',
    'file,pipe',
    '-show_streams',
    '-show_format',
    '-of',
    'json',
    path,
  ])
    .then((s) => JSON.parse(s))
    .catch((e) => {
      m.probes.delete(key)
      throw e
    })
  m.probes.set(key, promise)
  return promise
}

const clockSeconds = (value: unknown) => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

const FINAL_PICTURE_UNVERIFIED =
  'The final video picture could not be verified within the processing limit. Try Original or reopen playback.'
const FRAME_CLOCK_ENTRIES =
  'frame=best_effort_timestamp,best_effort_timestamp_time,duration_time,pkt_duration_time'

function rejectFinalPictureDiagnostics(diagnostics: string) {
  if (diagnostics.length) fail(503, FINAL_PICTURE_UNVERIFIED)
}

/** Bounded packet reads establish A/V end without guessing container end/span conventions. */
function videoClock(
  store: Store,
  ref: SourceRef,
  key: string,
  metadata: Row,
  video: Row,
  verifyTail = false,
) {
  const m = manager(store),
    clockKey = verifyTail ? `${key}|${VOD_TAIL_VERSION}` : key,
    existing = m.clocks.get(clockKey)
  if (existing) return existing
  if (m.clocks.size >= 128) m.clocks.delete(m.clocks.keys().next().value!)
  const promise = (async () => {
    const origin = clockSeconds(metadata.format?.start_time) ?? 0
    const tb = String(video.time_base ?? '0/1')
        .split('/')
        .map(Number),
      tick = tb[0] / tb[1]
    const sourceTicks = (point: unknown) => {
      if (
        typeof point !== 'number' ||
        !Number.isSafeInteger(point) ||
        tb.length !== 2 ||
        !tb.every((n) => Number.isSafeInteger(n) && n > 0)
      )
        return null
      const n = BigInt(point) * BigInt(tb[0]) * 90000n,
        d = BigInt(tb[1]),
        magnitude = ((n < 0n ? -n : n) + d / 2n) / d,
        at = Number(n < 0n ? -magnitude : magnitude)
      return Number.isSafeInteger(at) ? at : null
    }
    let first = clockSeconds(video.start_time)
    const read = async (interval: string) => {
      const output = JSON.parse(
        await metadataProcess(store, ref, [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-read_intervals',
          interval,
          '-show_packets',
          '-show_entries',
          'packet=stream_index,pts,pts_time,duration_time',
          '-of',
          'json',
          ref.path,
        ]),
      )
      if (!Array.isArray(output.packets)) return [] as Row[]
      return output.packets as Row[]
    }
    if (first === null) {
      const head = (await read('%+#128')).filter((p) => p.stream_index === video.index)
      const pts = head.map((p) => clockSeconds(p.pts_time)).filter((n): n is number => n !== null)
      if (pts.length) first = Math.min(...pts)
    }
    if (first === null) fail(409, 'This source has no usable video clock.')
    const tracks = [video, ...(metadata.streams as Row[]).filter((s) => s.codec_type === 'audio')]
    const declaredEnd = (stream: Row) => {
      const start = stream === video ? first : clockSeconds(stream.start_time),
        span = clockSeconds(stream.duration)
      return start !== null && span !== null && span > 0 ? start + span : null
    }
    const declared = tracks.map(declaredEnd)
    const formats = String(metadata.format?.format_name).split(',')
    const transport = formats.includes('mpegts')
    const ratio = String(video.avg_frame_rate || video.r_frame_rate || '24/1')
      .split('/')
      .map(Number)
    const period = (ratio[1] || 1) / ratio[0]
    // A capped/VFR grid's last selected picture need not be the source's final
    // picture. Establish that source timestamp once, without decoding ordinary
    // H.264/HEVC sources. Other codecs/missing PTS use a bounded frame probe.
    const finish = async (clock: WholeVodClock) => {
      // Multipart facts persist this object verbatim. Keep their historical
      // clock shape and memo separate from whole-file-only measurements.
      if (!verifyTail || transport || clock.end <= (clock.videoEnd ?? clock.end)) return clock
      const end = (clock.videoEnd ?? clock.end) / 90000 + origin
      const starts = [
        ...new Set([Math.max(0, end - 2), Math.max(0, (clock.videoEnd ?? clock.end) / 90000 - 2)]),
      ]
      const final = (rows: Row[], frame: boolean, reachedEnd = false) => {
        const samples = rows.map((row) => ({
          at: sourceTicks(frame ? row.best_effort_timestamp : row.pts),
          length: clockSeconds(
            frame ? (row.duration_time ?? row.pkt_duration_time) : row.duration_time,
          ),
        }))
        // Ignoring a final untimestamped frame would silently select the
        // preceding picture (possible in AVI with reordered MPEG-4 video).
        if (!samples.length || samples.some((s) => s.at === null)) return null
        const timed = samples as { at: number; length: number | null }[]
        const observedEnd = Math.max(
          ...timed.map(
            (s) => s.at / 90000 + (s.length !== null && s.length > 0 ? s.length : period),
          ),
        )
        const last = Math.max(...timed.map((s) => s.at))
        const previous = Math.max(...timed.map((s) => (s.at < last ? s.at : -Infinity)))
        const close = (a: number, b: number) => Math.abs(a - b) <= (clock.slack + 2) / 90000
        const clippedPacketDuration =
          reachedEnd &&
          formats.includes('mov') &&
          first! > 0 &&
          close(observedEnd + first!, end) &&
          close((2 * last - previous) / 90000, end)
        return (close(observedEnd, end) || clippedPacketDuration) && last / 90000 < end
          ? { ...clock, lastFrame: last - Math.round(origin * 90000) }
          : null
      }
      const packetCodec = ['h264', 'hevc'].includes(video.codec_name)
      const strictMOV = packetCodec && formats.includes('mov')
      if (packetCodec && !strictMOV)
        for (const at of starts) {
          const packets = await read(`${at}%+#4096`)
          const value = final(
            packets.filter((p) => p.stream_index === video.index),
            false,
          )
          if (value) return value
        }
      for (const at of starts) {
        const interval = `${at}%+#4096`
        if (strictMOV) {
          const info = JSON.parse(
            await metadataProcess(
              store,
              ref,
              [
                '-v',
                'error',
                '-err_detect',
                'explode',
                '-protocol_whitelist',
                'file,pipe',
                '-read_intervals',
                interval,
                '-select_streams',
                String(video.index),
                '-show_packets',
                '-show_frames',
                '-show_entries',
                `packet=pts,flags,duration_time:${FRAME_CLOCK_ENTRIES}`,
                '-of',
                'json',
                ref.path,
              ],
              2e6,
              rejectFinalPictureDiagnostics,
            ),
          )
          const rows: Row[] = Array.isArray(info.packets_and_frames) ? info.packets_and_frames : []
          const packets = rows.filter((row) => row.type === 'packet')
          if (
            packets.some((packet) => typeof packet.flags !== 'string' || packet.flags.includes('C'))
          )
            fail(503, FINAL_PICTURE_UNVERIFIED)
          const value = final(
            packets.filter((packet) => !packet.flags.includes('D')),
            false,
            packets.length < 4096,
          )
          if (value) {
            const timestamps = rows
              .filter((row) => row.type === 'frame')
              .map((frame) => sourceTicks(frame.best_effort_timestamp))
            if (timestamps.some((timestamp) => timestamp === null))
              fail(503, FINAL_PICTURE_UNVERIFIED)
            if (
              Math.max(...(timestamps as number[])) - Math.round(origin * 90000) ===
              value.lastFrame
            )
              return value
          }
          continue
        }
        const info = JSON.parse(
          await metadataProcess(store, ref, [
            '-v',
            'error',
            '-protocol_whitelist',
            'file,pipe',
            '-read_intervals',
            interval,
            '-select_streams',
            String(video.index),
            '-show_frames',
            '-show_entries',
            FRAME_CLOCK_ENTRIES,
            '-of',
            'json',
            ref.path,
          ]),
        )
        const value = Array.isArray(info.frames) ? final(info.frames, true) : null
        if (value) return value
      }
      return fail(503, FINAL_PICTURE_UNVERIFIED)
    }
    // The TS demuxer's duration estimate can end audio several frames early.
    // Read its tail to EOF even when every stream has a declared duration.
    if (!transport && declared.every((end) => end !== null))
      return finish(
        wholeVodClock(origin, first!, declared[0]!, tick, Math.max(...(declared as number[]))),
      )
    const tag = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(String(video.tags?.DURATION ?? ''))
    const tagged = tag ? Number(tag[1]) * 3600 + Number(tag[2]) * 60 + Number(tag[3]) : null
    const duration = clockSeconds(metadata.format?.duration)
    const starts = [
      ...new Set(
        [
          ...(transport
            ? [Math.max(...declared.filter((end): end is number => end !== null))]
            : []),
          tagged,
          duration,
        ]
          .filter((n): n is number => n !== null && n > 0)
          .flatMap((n) => [Math.max(0, n - 2), Math.max(0, n + origin - 2)]),
      ),
    ]
    const lastPacket = (packets: Row[]) => {
      const timestamps = packets.map((packet) => sourceTicks(packet.pts))
      return timestamps.some((timestamp) => timestamp === null)
        ? -Infinity
        : Math.max(...(timestamps as number[]))
    }
    for (const start of starts) {
      if (!Number.isFinite(start) || start > 172800) continue
      const packets = await read(`${start}%+#4096`)
      // The count includes every stream, so fewer than the limit proves EOF;
      // filtering before counting would mistake an interrupted read for EOF.
      if (!packets.length || packets.length >= 4096) continue
      const ends = new Map<number, number>()
      const observed = new Map<number, number>()
      for (const track of tracks) {
        const end = declaredEnd(track)
        if (end !== null) ends.set(track.index, end)
      }
      for (const p of packets) {
        if (!tracks.some((s) => s.index === p.stream_index)) continue
        const pts = clockSeconds(p.pts_time),
          declared = clockSeconds(p.duration_time)
        const length =
          declared !== null && declared > 0
            ? declared
            : p.stream_index === video.index
              ? period
              : null
        if (pts !== null && length !== null && Number.isFinite(length) && length > 0)
          observed.set(
            p.stream_index,
            Math.max(observed.get(p.stream_index) ?? -Infinity, pts + length),
          )
      }
      // A tail observed through EOF supersedes an estimated end for that track.
      for (const [index, end] of observed) ends.set(index, end)
      if (transport && !observed.size) continue
      const end = ends.get(video.index)
      if (end !== undefined && end > first!) {
        const clock = wholeVodClock(origin, first!, end, tick, Math.max(...ends.values()))
        if (transport && clock.end > clock.videoEnd!) {
          let last = lastPacket(packets.filter((packet) => packet.stream_index === video.index))
          if (!Number.isFinite(last) && Number.isSafeInteger(video.index) && video.index >= 0)
            for (const at of new Set([Math.max(0, end - 2), Math.max(0, end - origin - 2)])) {
              const info = JSON.parse(
                await metadataProcess(store, ref, [
                  '-v',
                  'error',
                  '-protocol_whitelist',
                  'file,pipe',
                  '-read_intervals',
                  `${at}%+#4096`,
                  '-select_streams',
                  String(video.index),
                  '-show_packets',
                  '-show_entries',
                  'packet=pts',
                  '-of',
                  'json',
                  ref.path,
                ]),
              )
              if (Array.isArray(info.packets) && info.packets.length < 4096) {
                last = lastPacket(info.packets)
                if (Number.isFinite(last)) break
              }
            }
          if (Number.isFinite(last)) clock.lastFrame = last - Math.round(origin * 90000)
        }
        return finish(clock)
      }
    }
    return fail(
      503,
      'The video end could not be verified within the processing limit. Try Original or reopen playback.',
    )
  })().catch((error) => {
    m.clocks.delete(clockKey)
    throw error
  })
  m.clocks.set(clockKey, promise)
  return promise
}
type BitmapFormat = 'pgs' | 'dvd' | 'dvb'
/** Derived-chunk renderer token of a burned session (All/Forced × PGS/DVD, DVB All). */
function bitmapRenderer(format: BitmapFormat, selection: PgsSelection) {
  if (format === 'dvb')
    return selection === 'forced-only' ? fail(409, DVB_FORCED_UNAVAILABLE) : DVB_RENDERER
  if (format === 'dvd') return selection === 'forced-only' ? DVD_FORCED_RENDERER : DVD_RENDERER
  return selection === 'forced-only' ? PGS_FORCED_RENDERER : PGS_RENDERER
}
/** Probed container origin in 90 kHz ticks, used only by the DVB index. */
function bitmapOrigin(format: BitmapFormat | null, metadata: Row) {
  return format === 'dvb' ? dvbOriginTicks(metadata.format?.start_time) : null
}
/**
 * The indexed bitmap track (PGS, DVD SPU or DVB) of one physical source stream.
 * The stream is copied (not decoded) once into the bounded playback cache under
 * the slot/queue limits, then indexed in memory. Keys contain the physical
 * fingerprint, so a replaced file never reuses another file's captions. PGS
 * keeps its `sup` stream copy and keys; DVD is copied into Matroska (its
 * palette/canvas are codec-private data) under its own identity; DVB into a
 * private MPEG-TS with absolute 90 kHz times, indexed against the probed
 * container origin (`origin`, ticks), which is part of its index key.
 */
function pgsTrack(
  store: Store,
  ref: SourceRef,
  fingerprint: string,
  stream: number,
  lease: true,
  format?: BitmapFormat,
  canvas?: { width: number; height: number } | null,
  origin?: number | null,
): Promise<{ track: PgsTrack; release: () => void }>
function pgsTrack(
  store: Store,
  ref: SourceRef,
  fingerprint: string,
  stream: number,
  lease?: false,
  format?: BitmapFormat,
  canvas?: { width: number; height: number } | null,
  origin?: number | null,
): Promise<PgsTrack>
function pgsTrack(
  store: Store,
  ref: SourceRef,
  fingerprint: string,
  stream: number,
  lease = false,
  format: BitmapFormat = 'pgs',
  canvas: { width: number; height: number } | null = null,
  origin: number | null = null,
) {
  const m = manager(store),
    dvd = format === 'dvd',
    dvb = format === 'dvb',
    key = dvb
      ? `dvb|${fingerprint}|${stream}|${origin}`
      : dvd
        ? `dvd|${fingerprint}|${stream}`
        : `${fingerprint}|${stream}`,
    path = ref.path,
    prefix = dvb
      ? "These DVB captions can't be shown"
      : dvd
        ? "These DVD captions can't be shown"
        : "These burned-in captions can't be shown"
  // Never guessed from the first caption (see dvb-caption-stream.ts).
  if (dvb && !Number.isSafeInteger(origin))
    fail(409, `${prefix}: the source clock origin is unknown.`)
  const cache = m.cache,
    allowance =
      Math.floor(
        Math.min(
          dvb ? DVB_LIMITS.trackBytes : dvd ? DVD_LIMITS.trackBytes : PGS_LIMITS.trackBytes,
          cache.maximum / 4,
        ) / 4096,
      ) * 4096
  // Shared extraction and index read: its own source claim, never a requester's.
  const read = async (maximumBytes: number) => {
    const claim = acquireMediaClaim(store, 'cache', [sourceScope(ref)])
    try {
      return await readTrack(maximumBytes)
    } finally {
      claim.release()
    }
  }
  const readTrack = async (maximumBytes: number) => {
    let entry
    try {
      entry = await cache.get(
        digest(
          dvb
            ? `${DVB_TRACK}|${fingerprint}|${stream}`
            : dvd
              ? `${DVD_TRACK}|${fingerprint}|${stream}`
              : `pgs-track-v1|${fingerprint}|${stream}`,
        ),
        'sup',
        allowance,
        (destination, signal) =>
          processFile(
            'ffmpeg',
            [
              '-hide_banner',
              '-loglevel',
              'error',
              '-nostdin',
              '-protocol_whitelist',
              'file,pipe',
              ...(dvb
                ? dvbExtractionArgs(path, stream)
                : dvd
                  ? dvdExtractionArgs(path, stream)
                  : [
                      '-i',
                      path,
                      '-map',
                      `0:${stream}`,
                      '-c',
                      'copy',
                      '-avoid_negative_ts',
                      'disabled',
                      '-f',
                      'sup',
                      'pipe:1',
                    ]),
            ],
            signal,
            dvb ? DVB_LIMITS.extractionMs : dvd ? DVD_LIMITS.extractionMs : PGS_LIMITS.extractionMs,
            2e6,
            { path: destination, maximum: allowance },
          ).then(async () => {
            if (!(await stat(destination)).size) fail(409, `${prefix}: the caption track is empty.`)
          }),
        undefined,
        sourceOwner(store, ref),
      )
    } catch (error) {
      if (error instanceof HttpError && /allowance|could not fit/.test(error.message))
        fail(409, `${prefix}: the caption track is too large.`)
      if (error instanceof HttpError && /too slow/.test(error.message))
        fail(503, 'Preparing these burned-in captions took too long. Choose another caption.')
      throw error
    }
    try {
      if (entry.size > Math.min(allowance, maximumBytes))
        fail(409, `${prefix}: the caption index exceeds its memory budget.`)
      return await readFile(entry.path)
    } finally {
      cache.releaseEntry(entry)
    }
  }
  if (!dvd && !dvb) return lease ? m.pgs.acquire(key, read) : m.pgs.get(key, read)
  const parse = (data: Buffer, maximum: number) =>
    dvb ? indexDvbTrack(data, origin!, maximum) : indexDvd(data, maximum, canvas)
  return lease ? m.pgs.acquire(key, read, parse) : m.pgs.get(key, read, parse)
}
function language(value: unknown) {
  const t = String(value || 'und').replaceAll('_', '-')
  return (
    (
      {
        eng: 'en',
        por: 'pt',
        spa: 'es',
        fra: 'fr',
        fre: 'fr',
        deu: 'de',
        ger: 'de',
        jpn: 'ja',
        kor: 'ko',
        zho: 'zh',
        chi: 'zh',
        ita: 'it',
        rus: 'ru',
      } as Record<string, string>
    )[t.toLowerCase()] || t
  )
}
function tracks(streams: Row[], kind: 'audio' | 'subtitle'): PlaybackTrack[] {
  return streams
    .filter((s) => s.codec_type === kind)
    .map((s) => {
      const role = s.disposition?.comment
        ? 'commentary'
        : s.disposition?.visual_impaired
          ? 'description'
          : 'main'
      const lang = language(s.tags?.language)
      return {
        id: `embedded-${s.index}`,
        index: s.index,
        language: lang,
        label: String(
          s.tags?.title ||
            `${lang.toUpperCase()} · ${s.codec_name}${s.channels ? ` · ${s.channels} channels` : ''}`,
        ).slice(0, 150),
        role,
        codec: s.codec_name,
        supported:
          kind === 'audio' ||
          ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'].includes(s.codec_name),
      }
    })
}
function dimensions(video: Row) {
  const sar = String(video.sample_aspect_ratio || '1:1')
      .split(':')
      .map(Number),
    ratio = sar[0] > 0 && sar[1] > 0 ? sar[0] / sar[1] : 1
  let width = Number(video.width) * ratio,
    height = Number(video.height)
  const rotation = Number(
    video.side_data_list?.find((x: Row) => x.rotation != null)?.rotation || video.tags?.rotate || 0,
  )
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width]
  if (!(width > 0 && height > 0)) fail(409, 'This video has no usable dimensions.')
  return {
    width: Math.round(width),
    height: Math.round(height),
  }
}
export function playbackLevels(width: number, height: number, cap: number | null): PlaybackLevel[] {
  const nominal = resolutionHeight(width, height),
    values = [144, 240, 360, 480, 720, 1080, 1440, 2160].filter((h) => h < nominal)
  values.push(nominal)
  return [...new Set(values)]
    .filter((h) => cap == null || h <= cap)
    .map((h) => {
      const wide = Math.max(width, height),
        short = Math.min(width, height),
        factor = Math.min(1, (h * 16) / 9 / wide, h / short)
      const w = Math.max(2, Math.floor((width * factor) / 2) * 2),
        v = Math.max(2, Math.floor((height * factor) / 2) * 2)
      return {
        id: String(h),
        height: h,
        width: w,
        videoHeight: v,
        bitrate:
          h <= 144
            ? 15e4
            : h <= 240
              ? 35e4
              : h <= 360
                ? 8e5
                : h <= 480
                  ? 14e5
                  : h <= 720
                    ? 35e5
                    : h <= 1080
                      ? 7e6
                      : h <= 1440
                        ? 12e6
                        : 18e6,
      }
    })
}
export async function startPlayback(
  store: Store,
  profile: Profile,
  device: string,
  input: {
    fileId: string
    mode: 'auto' | 'direct' | 'remux'
    audioTrack?: number
    cap?: number | null
    startTime?: number
    expect?: PlaybackExpectation
    /** Embedded PGS stream index to render into Auto video; null/omitted for none. */
    burnInSubtitleTrack?: number | null
    /**
     * Which of that track's captions to draw; omitted/null is All for a chosen
     * track. Never inferred from a preference, track disposition or file name.
     */
    burnInSubtitleMode?: PgsSelection | null
  },
) {
  requireNodeVodAdmission(store)
  if (active(store, device).id !== profile.id)
    fail(409, 'The active profile changed. Reopen playback.')
  const burnIn = input.burnInSubtitleTrack ?? null
  if (burnIn !== null) {
    if (!Number.isSafeInteger(burnIn) || burnIn < 0 || burnIn > 127)
      fail(400, 'Choose a caption track in this file.')
    // Original and Remux copy the picture, so they cannot carry burned captions.
    if (input.mode !== 'auto')
      fail(409, 'Burned-in captions need Auto. Choose Auto or turn captions off.')
  }
  const requestedMode: unknown = input.burnInSubtitleMode ?? null
  if (requestedMode !== null && requestedMode !== 'all' && requestedMode !== 'forced-only')
    fail(400, 'Choose All captions or Forced captions only.')
  if (requestedMode !== null && burnIn === null)
    fail(400, 'Choose a burned-in caption track before choosing which of its captions to show.')
  const burnInMode: PgsSelection | null =
    burnIn === null ? null : ((requestedMode as PgsSelection | null) ?? 'all')
  const original = source(store, profile, input.fileId, input.expect)
  if (original.segment) {
    // Refused before any probe or render: a range never opens the whole file.
    if (input.mode !== 'auto') fail(409, SEGMENT_MODE_REASON)
  }
  // Registered synchronously, before the first await, so a registration review
  // can see this start while it probes.
  const m = manager(store),
    reservation = id()
  m.pending.set(reservation, original.target)
  let owner: VodOwner | undefined,
    published = false
  try {
    // Durable source owner BEFORE the first probe, slot or source read. Its
    // acquisition may have waited for another process: then a fresh actor,
    // source and physical identity, or nothing is published.
    const ref = sourceRef(original)
    if (original.segment) ownSidecars(store, ref)
    owner = openVodOwner(store, ownerScope(ref))
    const current = active(store, device)
    if (current.id !== profile.id) fail(409, 'The active profile changed. Reopen playback.')
    const held = source(store, current, input.fileId, input.expect)
    let now: BigIntStats | null = null
    try {
      now = statSync(held.path, { bigint: true })
    } catch {}
    if (
      held.fingerprint !== original.fingerprint ||
      held.binding !== original.binding ||
      held.path !== ref.path ||
      !now ||
      !sameReadIdentity(ref.identity, now)
    )
      fail(409, 'The source changed. Reopen playback.')
    const dto = await openSession(
      store,
      current,
      device,
      input,
      original,
      burnIn,
      burnInMode,
      ref,
      owner,
    )
    published = true
    return dto
  } finally {
    m.pending.delete(reservation)
    // Everything this start awaited has settled; shared probes and extraction
    // hold their own claims. Nothing was delivered, so this releases.
    if (owner && !published) endVodOwner(store, owner)
  }
}
async function openSession(
  store: Store,
  profile: Profile,
  device: string,
  input: Parameters<typeof startPlayback>[3],
  original: ReturnType<typeof source>,
  burnIn: number | null,
  burnInMode: PgsSelection | null,
  ref: SourceRef,
  owner: VodOwner,
) {
  const metadata = await probe(store, ref, original.fingerprint),
    streams: Row[] = metadata.streams || []
  const video =
    streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic) ??
    fail(409, 'This source has no video stream.')
  const rate = String(video.avg_frame_rate || video.r_frame_rate || '24/1')
    .split('/')
    .map(Number)
  let frameRate = Math.min(60, Math.max(1, rate[0] / (rate[1] || 1) || 24))
  const size = dimensions(video)
  let duration = Number(metadata.format?.duration) || Number(video.duration)
  if (!(duration > 0) || duration > 172800) fail(409, 'This source has no usable VOD duration.')
  // Bitmap captions are indexed over the whole physical source, also for a range.
  let sourceDuration = duration
  let segment: SegmentState | undefined
  if (original.segment) {
    const timeline = parseTimeline(original.segment.set.timeline)
    // The probed streams must still be the reviewed ones.
    const same =
      video.index === timeline.video.index &&
      video.codec_name === timeline.video.codec &&
      Number(video.width) === timeline.video.width &&
      Number(video.height) === timeline.video.height &&
      timeline.audio.every((a) =>
        streams.some((s) => s.index === a.index && s.codec_type === 'audio'),
      )
    if (!same) fail(409, 'The source changed. Reopen playback.')
    segment = {
      row: original.segment,
      timeline,
      a: original.segment.first_frame,
      b: original.segment.end_frame,
    }
    duration = rangeDuration(timeline, segment.a, segment.b)
    frameRate = timeline.video.fpsNum / timeline.video.fpsDen
  }
  const audio = tracks(streams, 'audio').filter(
      (a) => !segment || segment.timeline.audio.some((t) => t.index === a.index),
    ),
    embedded = tracks(streams, 'subtitle')
  const preferences = JSON.parse(
    store.one('SELECT preferences FROM profiles WHERE id=?', profile.id)!.preferences,
  )
  const titleMetadata = store.one(
    'SELECT details FROM title_metadata WHERE title_id=?',
    original.file.title_id,
  )
  const wanted =
    preferences.audioLanguage === 'original'
      ? titleMetadata
        ? JSON.parse(titleMetadata.details).originalLanguage
        : ''
      : preferences.audioLanguage
  const chosen =
    input.mode === 'direct'
      ? audio.find((a) => streams.find((s) => s.index === a.index)?.disposition?.default) ||
        audio[0]
      : input.audioTrack != null
        ? (audio.find((a) => a.index === input.audioTrack) ??
          fail(400, 'Choose an audio track in this file.'))
        : audio.find(
            (a) => a.language === wanted && a.role === (preferences.audioRole || 'main'),
          ) ||
          audio.find((a) => a.language === wanted) ||
          audio.find((a) => streams.find((s) => s.index === a.index)?.disposition?.default) ||
          audio[0]
  const sessionId = id(),
    mode = input.mode === 'direct' ? 'direct' : input.mode === 'remux' ? 'remux' : 'adaptive'
  const wholeClock =
    mode === 'adaptive' && !segment
      ? await videoClock(store, ref, original.fingerprint, metadata, video, true)
      : undefined
  if (wholeClock) {
    duration = wholeVodPlan(wholeClock, frameRate).duration
    sourceDuration = duration
  }
  if (mode === 'remux' && video.codec_name !== 'h264')
    fail(409, 'Lossless remux is available for H.264 video. Auto can convert this codec.')
  if (mode === 'direct' && input.audioTrack != null)
    fail(409, 'Choose Auto or Remux for server-selected audio tracks.')
  const cap = input.cap === void 0 ? (preferences.qualityCap ?? null) : input.cap
  const levels = mode === 'adaptive' ? playbackLevels(size.width, size.height, cap) : []
  if (mode === 'adaptive' && !levels.length)
    fail(400, 'Choose a cap that includes a usable source quality.')
  // A range offers only the bitmap streams of its immutable reviewed timeline.
  // DVD subpictures and DVB captions have their own capabilities (anamorphic
  // pixels are supported: both are composed in coded coordinates).
  const bitmapCapability = (stream: Row) => {
    const capability =
      stream.codec_name === DVD_CODEC
        ? dvdCapability(stream, video, sourceDuration, metadata.format?.start_time)
        : stream.codec_name === DVB_CODEC
          ? dvbCapability(stream, video, sourceDuration, metadata.format?.start_time)
          : burnInCapability(stream, video, sourceDuration)
    return segment &&
      capability?.available &&
      !reviewedPgsStream(segment.timeline, stream) &&
      !reviewedDvdStream(segment.timeline, stream) &&
      !reviewedDvbStream(segment.timeline, stream)
      ? { available: false, reason: RANGE_PGS_NOT_REVIEWED }
      : capability
  }
  let burnInFormat: BitmapFormat | null = null,
    burnInCanvas: { width: number; height: number } | null = null
  if (burnIn !== null) {
    const stream =
      streams.find((s) => s.index === burnIn && s.codec_type === 'subtitle') ??
      fail(400, 'Choose a caption track in this file.')
    const capability =
      bitmapCapability(stream) ??
      fail(400, 'This caption track is shown as text. Choose it as a caption instead.')
    if (!capability.available) fail(409, capability.reason!)
    burnInFormat =
      stream.codec_name === DVD_CODEC ? 'dvd' : stream.codec_name === DVB_CODEC ? 'dvb' : 'pgs'
    // DVB has no per-caption forced mark: refused before any extraction or session.
    if (burnInFormat === 'dvb' && burnInMode === 'forced-only') fail(409, DVB_FORCED_UNAVAILABLE)
    if (burnInFormat === 'dvd' && Number(stream.width) > 0 && Number(stream.height) > 0)
      burnInCanvas = { width: Number(stream.width), height: Number(stream.height) }
    const pgs = await pgsTrack(
      store,
      ref,
      original.fingerprint,
      burnIn,
      false,
      burnInFormat,
      burnInCanvas,
      bitmapOrigin(burnInFormat, metadata),
    )
    // DVD and DVB canvases are always known (indexing refuses an unknown one).
    if (
      (burnInFormat !== 'pgs' || pgs.screens.some((s) => s.objects.length)) &&
      (pgs.width !== Number(video.width) || pgs.height !== Number(video.height))
    )
      fail(
        409,
        burnInFormat === 'dvb'
          ? "These DVB captions can't be shown: the caption display size does not match the video picture."
          : burnInFormat === 'dvd'
            ? "These DVD captions can't be shown: the caption canvas does not match the video picture."
            : "These burned-in captions can't be shown: the caption canvas does not match the video picture.",
      )
    // Visible before any output: a blank Forced result must never pass for
    // confirmation of forced content. Track disposition is not evidence.
    if (burnInMode === 'forced-only' && !pgs.forcedObjects)
      fail(
        409,
        'This caption track marks none of its captions as forced, so Forced captions only has nothing to show. Choose All captions or turn captions off.',
      )
    // A mark elsewhere in the combined file proves nothing about this episode.
    if (
      segment &&
      burnInMode === 'forced-only' &&
      !rangeHasForced(pgs, segment.timeline, segment.a, segment.b)
    )
      fail(409, RANGE_PGS_FORCED_EMPTY)
  }
  // Fixed for the session: a later setting change ends it rather than mixing
  // backends. Hardware is used only after a real test encode succeeded.
  const media = { hdr: isHdr(video), burnIn: burnIn !== null, segment: !!segment }
  const encoder = mode === 'adaptive' ? encoderFor(store, media) : null
  if (encoder?.backend === 'vaapi') {
    await ensureVaapi(store, encoder.device, withProcessingSlot)
    // The check may have waited for a slot: profile and source first, then the device.
    const current = active(store, device)
    if (current.id !== profile.id) fail(409, 'The active profile changed. Reopen playback.')
    const held = source(store, current, input.fileId, input.expect)
    if (held.fingerprint !== original.fingerprint || held.binding !== original.binding)
      fail(409, 'The source changed. Reopen playback.')
    if (!sameEncoder(encoderFor(store, media), encoder)) fail(409, ENCODER_CHANGED)
    requireVaapi(store, encoder.device)
  }
  let startTime = 0
  if (mode === 'remux' && (input.startTime ?? 0) > 0) {
    const requested = Math.min(input.startTime!, duration - 0.1)
    const packets = JSON.parse(
      await metadataProcess(
        store,
        ref,
        [
          '-v',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          '-read_intervals',
          `${requested}%+2`,
          '-select_streams',
          'v:0',
          '-show_packets',
          '-show_entries',
          'packet=pts_time,flags',
          '-of',
          'json',
          original.path,
        ],
        100000,
      ),
    )
    const first =
      packets.packets?.find((p: Row) => String(p.flags).includes('K')) ?? packets.packets?.[0]
    if (first)
      startTime = Math.max(0, Number(first.pts_time) - (Number(metadata.format?.start_time) || 0))
  }
  const query = `?profile=${encodeURIComponent(profile.id)}`
  const dto: PlaybackSession = {
    id: sessionId,
    startTime,
    frameRate,
    fileId: input.fileId,
    mode,
    url: `/api/playback/${sessionId}/${mode === 'adaptive' ? 'master.m3u8' : mode === 'remux' ? 'remux.mp4' : 'original'}${query}`,
    duration,
    ...size,
    audio,
    selectedAudio: chosen?.index ?? null,
    subtitles: embedded.map((t) => ({
      ...t,
      url: t.supported ? `/api/playback/${sessionId}/subtitle/${t.index}.vtt${query}` : null,
      burnIn: bitmapCapability(streams.find((s) => s.index === t.index)!),
    })),
    burnInSubtitleTrack: burnIn,
    burnInSubtitleMode: burnInMode,
    levels,
    sourceCodec: video.codec_name,
    hdr: media.hdr,
    expiresAt: Date.now() + TTL,
    // Offered while this start already owns its source. A current client
    // confirms before opening any media; an older client keeps the TTL.
    mediaOwnership: {
      protocol: VOD_OWNERSHIP_PROTOCOL,
      state: 'offered',
      heartbeatSeconds: VOD_HEARTBEAT_SECONDS,
    },
    // Exact facts of the authorized ladder (the same values the master playlist
    // and encoder use). Copied video has no established codec string.
    capabilities:
      mode === 'adaptive'
        ? {
            contract: CAPABILITY_CONTRACT,
            output: 'adaptive',
            state: 'offered',
            container: 'mpegts',
            binding: createHmac('sha256', manager(store).capabilityKey)
              .update(
                JSON.stringify([
                  CAPABILITY_CONTRACT,
                  profile.id,
                  input.fileId,
                  original.fingerprint,
                  original.binding,
                  video.index,
                  chosen?.index ?? null,
                  burnIn,
                  segment?.row.id ?? null,
                  encoder,
                  VAAPI_CONTRACT,
                  PGS_RENDERER,
                  SEGMENT_CONTRACT,
                  frameRate,
                  // Output-scoped: Forced is a distinct output. Normal bindings are unchanged.
                  ...(burnInMode === 'forced-only'
                    ? [burnInFormat === 'dvd' ? DVD_FORCED_RENDERER : PGS_FORCED_RENDERER]
                    : []),
                  // Range captions are new outputs; Off range bindings are unchanged.
                  ...(segment && burnIn !== null ? [RANGE_PGS_RENDERER] : []),
                  ...(!segment && burnIn !== null ? [BITMAP_FRAME_RENDERER] : []),
                  // DVD subpictures are new outputs; PGS and Off bindings are unchanged.
                  ...(burnInFormat === 'dvd' ? [DVD_RENDERER] : []),
                  // DVB captions are new outputs; PGS, DVD and Off bindings are unchanged.
                  ...(burnInFormat === 'dvb' ? [DVB_RENDERER] : []),
                ]),
              )
              .digest('hex')
              .slice(0, 32),
            audio: chosen ? { ...AUTO_AUDIO } : null,
            levels: levels.map((l) =>
              autoLevelFacts(
                l,
                frameRate,
                h264Codec(
                  l.height,
                  frameRate,
                  encoder?.backend === 'vaapi' ? vaapiCodecPrefix(store, encoder.device) : '6400',
                ),
                !!chosen,
              ),
            ),
            decision: null,
          }
        : {
            contract: CAPABILITY_CONTRACT,
            output: mode,
            state: 'not-checked',
            reason: 'codec-string-unknown',
          },
    ...(segment
      ? {
          segmentId: segment.row.id,
          versionKey: segmentVersionKey(segment.row.id),
          timeline: 'episode-relative' as const,
          mediaTimeOffset: 1024 / 48000,
          allowedModes: ['auto' as const],
          sourceRange: {
            start: frameClock(segment.timeline, segment.a),
            end: frameClock(segment.timeline, segment.b),
          },
          // Sidecars of the combined file, clipped through this session only.
          sidecars: store
            .all(
              'SELECT id,language,label,path FROM subtitles WHERE file_id=? ORDER BY rowid',
              original.file.id,
            )
            .filter((row) => {
              try {
                mediaPath(store, row.path)
                return true
              } catch {
                return false
              }
            })
            .map((row) => ({
              id: row.id as string,
              language: row.language as string,
              label: row.label as string,
              url: `/api/playback/${sessionId}/sidecar/${row.id}.vtt${query}`,
            })),
        }
      : {}),
  }
  const m = manager(store)
  for (const [key, s] of m.sessions) if (s.dto.expiresAt < Date.now()) retire(store, key)
  const own = [...m.sessions]
    .filter(([, s]) => s.device === device)
    .sort((a, b) => a[1].last - b[1].last)
  // Capacity eviction ends the oldest sessions like any other end.
  while (own.length >= 4) retire(store, own.shift()![0])
  if (m.sessions.size >= 256) fail(503, 'The playback session limit is reached. Try again shortly.')
  const live = active(store, device)
  if (live.id !== profile.id) fail(409, 'The active profile changed. Reopen playback.')
  const recheck = source(store, live, input.fileId, input.expect)
  if (recheck.fingerprint !== original.fingerprint || recheck.binding !== original.binding)
    fail(409, 'The source changed. Reopen playback.')
  if (encoder && !sameEncoder(encoderFor(store, media), encoder)) fail(409, ENCODER_CHANGED)
  // The owner may have been lost or the server stopped while this start waited.
  if (owner.closed) fail(499, 'The server is stopping.')
  owner.claim.check()
  if (segment)
    dto.progressGrant = issueGrant(store, {
      profileId: profile.id,
      device,
      segment: segment.row,
      timelineDigest: segment.row.set.timeline_digest,
    })
  m.sessions.set(sessionId, {
    dto,
    expect: input.expect ? { ...input.expect } : undefined,
    device,
    profile: profile.id,
    path: original.path,
    fingerprint: original.fingerprint,
    binding: original.binding,
    audio: chosen?.index ?? null,
    video: video.index,
    metadata,
    wholeClock,
    last: Date.now(),
    mode,
    burnIn,
    burnInMode,
    burnInFormat,
    burnInCanvas,
    target: original.target,
    segment,
    encoder,
    offered: levels.map((l) => ({ ...l })),
    negotiated: false,
    owner,
    src: ref,
  })
  const target = original.target
  owner.ended = () => {
    if (m.sessions.get(sessionId)?.owner === owner) m.sessions.delete(sessionId)
    if (!owner.finished) {
      m.draining.set(owner, target)
      void owner.settled.then(() => m.draining.delete(owner))
    }
  }
  return dto
}
/**
 * Applies one client's decoder evidence to its own Auto session, before media
 * opens. Evidence is an observation, not authority: it can only remove rungs of
 * the ladder authorized at start (caps and access are unchanged), never add,
 * re-add or reorder one, and never changes mode, backend, file, range, audio,
 * captions or position. A proved-unsupported ladder ends the session without
 * any viewing write. Accepted once per session.
 */
export function negotiatePlayback(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  evidence: CapabilityEvidence,
) {
  const s = authorized(store, profile, device, sessionId)
  const offer = s.dto.capabilities
  if (s.mode !== 'adaptive' || offer?.output !== 'adaptive')
    return fail(409, 'Only Auto playback has qualities to check against this device.')
  if (s.negotiated || offer.state !== 'offered')
    return fail(409, 'This playback was already checked against this device. Reopen playback.')
  if (evidenceProblem(offer.levels, evidence))
    return fail(400, 'The device check does not match this playback’s qualities. Reopen playback.')
  const outcome = decideAuto(offer.levels, evidence)
  if (outcome.refused) {
    retire(store, sessionId)
    return fail(
      422,
      'This device reported it cannot decode any Auto quality for this title. Nothing was opened.',
    )
  }
  const allowed = new Set(outcome.decision.allowed)
  s.negotiated = true
  s.dto.levels = s.offered.filter((l) => allowed.has(l.id)).map((l) => ({ ...l }))
  s.dto.capabilities = { ...offer, state: 'negotiated', decision: outcome.decision }
  return s.dto
}
const isHdr = (video: Row) => ['smpte2084', 'arib-std-b67'].includes(video.color_transfer)
/**
 * The session's backend must still be the configured one, and hardware must
 * still be available. Checked before building a segment and again after
 * waiting for a processing slot; never substitutes the other backend.
 */
function checkEncoder(store: Store, s: Session) {
  if (!s.encoder) return
  const current = encoderFor(store, {
    hdr: s.dto.hdr,
    burnIn: s.burnIn !== null,
    segment: !!s.segment,
  })
  if (!sameEncoder(current, s.encoder)) fail(409, ENCODER_CHANGED)
  if (s.encoder.backend === 'vaapi') requireVaapi(store, s.encoder.device)
}
/**
 * Runs (or, with `force`, repeats) the configured hardware check inside a
 * shared processing slot and returns the administrator status. Software
 * configurations return their status without starting any process.
 */
export async function checkVodEncoder(store: Store, force = false) {
  const config = vodEncoderConfig(store)
  if (config.backend === 'vaapi') await ensureVaapi(store, config.device, withProcessingSlot, force)
  return vodEncoderStatus(store)
}
function authorized(store: Store, profile: Profile, device: string, sessionId: string) {
  const session = manager(store).sessions.get(sessionId)
  // Another device or profile can neither use nor end this session.
  if (!session || session.device !== device || session.profile !== profile.id)
    fail(404, 'This playback session is no longer available. Reopen the player.')
  const s = session!
  if (s.dto.expiresAt < Date.now() || s.owner.closed) {
    retire(store, sessionId)
    fail(404, 'This playback session is no longer available. Reopen the player.')
  }
  // A refused access or changed source refuses this admission and, per pull,
  // any bytes in flight. The owner stays protective until the session is
  // stopped or its lease/TTL lapses: a refusal never proves a viewer closed.
  const live = active(store, device)
  if (live.id !== s.profile) fail(409, 'The active profile changed. Reopen playback.')
  const current = source(store, live, s.dto.fileId, s.expect)
  if (current.fingerprint !== s.fingerprint || current.binding !== s.binding)
    fail(409, SOURCE_CHANGED)
  s.last = Date.now()
  // Only heartbeats renew a tracked lease; resource activity keeps the old TTL.
  if (!s.owner.tracked) s.dto.expiresAt = Date.now() + TTL
  return s
}
/**
 * Confirms the offered source ownership before any media opens. The response
 * is the same exact session, now tracked with a 60 s lease. Repeating it is
 * harmless and reports the current state; nothing new is opened or renewed.
 */
export function confirmPlaybackOwnership(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
) {
  const s = authorized(store, profile, device, sessionId)
  if (s.owner.tracked) return s.dto
  try {
    // Renewal waits for the write lock and rechecks the deadline under it.
    s.owner.claim.renew()
    authorized(store, profile, device, sessionId)
    trackVodOwner(s.owner)
  } catch (error) {
    retire(store, sessionId)
    throw error
  }
  s.dto.mediaOwnership = {
    protocol: VOD_OWNERSHIP_PROTOCOL,
    state: 'tracked',
    heartbeatSeconds: VOD_HEARTBEAT_SECONDS,
  }
  s.dto.expiresAt = Date.now() + VOD_TRACKED_LEASE_MS
  return s.dto
}
/**
 * Renews a tracked lease while playing or paused. No progress, history or
 * metrics write; an ended or lapsed session is never resurrected.
 */
export function renewPlaybackOwnership(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
) {
  const s = authorized(store, profile, device, sessionId)
  if (!s.owner.tracked) fail(409, 'This playback has not confirmed its ownership. Reopen playback.')
  try {
    s.owner.claim.renew()
  } catch (error) {
    retire(store, sessionId)
    throw error
  }
  authorized(store, profile, device, sessionId)
  s.dto.expiresAt = Date.now() + VOD_TRACKED_LEASE_MS
  return s.dto
}
function headers(type: string) {
  return {
    'Content-Type': type,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  }
}
/** A verified stop: admitted work is stopped, and ownership released once it closed. */
export function stopPlayback(store: Store, profile: Profile, device: string, sessionId: string) {
  authorized(store, profile, device, sessionId)
  retire(store, sessionId, true)
}
export async function playbackResource(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  resource: string,
  request: Request,
) {
  const s = authorized(store, profile, device, sessionId),
    q = `?profile=${encodeURIComponent(profile.id)}`,
    head = request.method === 'HEAD'
  const text = (value: string, type = 'application/vnd.apple.mpegurl') =>
    new Response(head ? null : value, { headers: headers(type) })
  // Checked before any generic matching: no raw or copied stream of a combined file.
  if (s.segment && (resource === 'original' || resource === 'remux.mp4'))
    fail(404, 'Reviewed episode ranges play in Auto only.')
  if (s.segment) {
    const sidecar = /^sidecar\/([a-zA-Z0-9_-]{1,64})\.vtt$/.exec(resource)
    const embedded = /^subtitle\/(\d+)\.vtt$/.exec(resource)
    if (sidecar || embedded)
      return segmentCaptions(
        store,
        profile,
        device,
        sessionId,
        s,
        request,
        sidecar?.[1],
        embedded ? Number(embedded[1]) : null,
      )
  }
  if (resource === 'original' && s.mode === 'direct') {
    // A server-owned context: no URL, body or header can manufacture one.
    const read = admitVodRead(store, s.owner, head)
    return streamFile(store, profile, s.dto.fileId, request, undefined, {
      read,
      check: () => {
        read.check()
        authorized(store, profile, device, sessionId)
      },
    })
  }
  if (resource === 'master.m3u8' && s.mode === 'adaptive') {
    const cap = Number(new URL(request.url).searchParams.get('cap')) || null
    const permitted = s.dto.levels.filter((l) => cap == null || l.height <= cap)
    if (!permitted.length) fail(400, 'The quality cap excludes all variants.')
    return text(
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
        permitted
          .map(
            (l) =>
              `#EXT-X-STREAM-INF:BANDWIDTH=${Math.ceil((l.bitrate + (s.audio == null ? 0 : 128e3)) * 1.15)},AVERAGE-BANDWIDTH=${l.bitrate + (s.audio == null ? 0 : 128e3)},RESOLUTION=${l.width}x${l.videoHeight},FRAME-RATE=${s.dto.frameRate.toFixed(3)},CODECS="${s.dto.capabilities?.output === 'adaptive' ? s.dto.capabilities.levels.find((facts) => facts.id === l.id)!.videoCodec : h264Codec(l.height, s.dto.frameRate)}${s.audio == null ? '' : ',mp4a.40.2'}"\nlevel/${l.id}.m3u8${q}\n`,
          )
          .join(''),
    )
  }
  const levelMatch = /^level\/(\d+)\.m3u8$/.exec(resource)
  if (levelMatch && s.mode === 'adaptive') {
    const level =
      s.dto.levels.find((l) => l.id === levelMatch[1]) ?? fail(404, 'This quality is unavailable.')
    const plan = s.segment ? chunkPlan(s.segment.timeline, s.segment.a, s.segment.b) : null
    const whole = s.wholeClock ? wholeVodPlan(s.wholeClock, s.dto.frameRate) : null
    const count = plan ? plan.count : whole ? whole.count : Math.ceil(s.dto.duration / CHUNK)
    return text(
      `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:${whole?.targetDuration ?? CHUNK}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-INDEPENDENT-SEGMENTS\n` +
        Array.from(
          { length: count },
          (_, i) =>
            `#EXTINF:${(plan ? plan.chunk(i).duration : whole ? whole.chunk(i).duration : Math.min(CHUNK, s.dto.duration - i * CHUNK)).toFixed(6)},\n../segment/${level.id}/${i}.ts${q}\n`,
        ).join('') +
        '#EXT-X-ENDLIST\n',
    )
  }
  let releaseCaptions = () => {}
  // Session work held from admission until its body descriptor really closed.
  let read: VodRead | undefined,
    handed = false
  try {
    const segment = /^segment\/(\d+)\/(\d+)\.ts$/.exec(resource),
      subtitle = /^subtitle\/(\d+)\.vtt$/.exec(resource)
    const remux = resource === 'remux.mp4' && s.mode === 'remux'
    if (!segment && !subtitle && !remux) fail(404, 'Playback resource unavailable.')
    if (remux) return await remuxResponse(store, profile, device, sessionId, s, request)
    if ((segment && s.mode === 'adaptive') || subtitle) read = admitVodRead(store, s.owner, head)
    let args: string[], estimate: number, extension: 'ts' | 'vtt' | 'mp4', key: string, type: string
    // Rendered only when the cache misses: burned captions add an atlas input.
    let render = (): { args: string[]; input?: Buffer } => ({ args })
    let verify = async (_path: string, _signal: AbortSignal) => {}
    let heldPicture: number | undefined
    if (segment && s.mode === 'adaptive') {
      checkEncoder(store, s)
      const level =
          s.dto.levels.find((l) => l.id === segment[1]) ??
          fail(404, 'This quality is unavailable.'),
        index = Number(segment[2])
      const plan = s.segment ? chunkPlan(s.segment.timeline, s.segment.a, s.segment.b) : null
      const whole = s.wholeClock ? wholeVodPlan(s.wholeClock, s.dto.frameRate) : null
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= (plan ? plan.count : whole ? whole.count : Math.ceil(s.dto.duration / CHUNK))
      )
        fail(404, 'This segment is unavailable.')
      if (s.segment && plan) {
        const chunk = plan.chunk(index),
          range = s.segment
        args = segmentArgs(s, range, level, chunk)
        estimate = Math.ceil((((level.bitrate + 128e3) * chunk.duration) / 8) * 1.8) + 1048576
        extension = 'ts'
        type = 'video/mp2t'
        key = [
          'segment-range-v3',
          SEGMENT_CONTRACT,
          s.fingerprint,
          s.segment.row.set_id,
          s.segment.row.id,
          s.segment.a,
          s.segment.b,
          s.segment.row.set.timeline_digest,
          s.video,
          s.audio,
          `${level.id}:${level.width}x${level.videoHeight}:${level.bitrate}`,
          s.dto.frameRate,
          index,
        ].join('|')
        if (s.burnIn !== null) {
          const held = await pgsTrack(
            store,
            s.src,
            s.fingerprint,
            s.burnIn,
            true,
            s.burnInFormat ?? 'pgs',
            s.burnInCanvas,
            bitmapOrigin(s.burnInFormat, s.metadata),
          )
          releaseCaptions = held.release
          const pgs = held.track
          // Loading may have waited for extraction; re-check before any encoding.
          authorized(store, profile, device, sessionId)
          // A chunk drawing no selected caption is exactly its Off range rendition
          // (same arguments, same key). Otherwise the key adds the range renderer,
          // the mode and the stream to the exact range/timeline/source identity.
          const selection = s.burnInMode ?? 'all'
          if (rangeChunkHasCaptions(pgs, range.timeline, chunk.f0, chunk.f1, selection)) {
            key += `|${RANGE_PGS_RENDERER}|${bitmapRenderer(s.burnInFormat ?? 'pgs', selection)}:${s.burnIn}`
            render = () => {
              const captions =
                rangeChunkCaptions(pgs, range.timeline, chunk.f0, chunk.f1, selection) ??
                fail(409, 'The caption state changed. Reopen playback.')
              return { args: segmentArgs(s, range, level, chunk, captions), input: captions.atlas }
            }
          }
        }
      } else {
        const start = index * CHUNK,
          length = whole ? whole.chunk(index).duration : Math.min(CHUNK, s.dto.duration - start)
        // Only an SDR whole-file session without burned captions can be hardware.
        const hardware = s.encoder?.backend === 'vaapi' ? s.encoder.device : null
        const gop = String(Math.max(1, Math.round(s.dto.frameRate * 2)))
        const transport =
          s.wholeClock && String(s.metadata.format?.format_name).split(',').includes('mpegts')
            ? transportVodCut(
                s.wholeClock,
                s.dto.frameRate,
                start,
                length,
                clockSeconds(s.metadata.format?.start_time) ?? 0,
              )
            : null
        const tail =
          !transport && s.wholeClock
            ? wholeVodTailCut(
                s.wholeClock,
                s.dto.frameRate,
                start,
                length,
                clockSeconds(s.metadata.format?.start_time) ?? 0,
              )
            : null
        if (transport?.held || tail?.held) heldPicture = s.wholeClock?.lastFrame
        const separateAudio = (transport || tail?.separateAudio) && s.audio !== null
        const absoluteAudioStart =
          transport?.audioStart ??
          (tail?.held ? (clockSeconds(s.metadata.format?.start_time) ?? 0) + start : null)
        const seek = transport?.seek ?? tail?.seek ?? start
        const readDuration = transport?.readDuration ?? tail?.readDuration
        const headFilters =
          transport?.filters ??
          tail?.filters ??
          (s.wholeClock ? wholeVodVideoFilters(s.wholeClock, s.dto.frameRate, start, length) : [])
        const filters = [
          ...(s.dto.hdr
            ? [
                'zscale=t=linear:npl=100',
                'format=gbrpf32le',
                'tonemap=tonemap=hable:desat=0',
                'zscale=p=bt709:t=bt709:m=bt709:r=tv',
              ]
            : []),
          `scale=${level.width}:${level.videoHeight}`,
          'setsar=1',
          ...(hardware ? VAAPI_UPLOAD : ['format=yuv420p']),
        ]
        const source = [
            ...(heldPicture === undefined ? [] : ['-err_detect:v', 'explode']),
            ...(transport || tail?.held ? ['-copyts'] : []),
            // A zero seek in AVI can skip the initial reference picture.
            ...(tail && seek === 0 ? [] : ['-ss', String(seek)]),
            ...(s.wholeClock && !tail?.held ? ['-noaccurate_seek'] : []),
            ...(readDuration !== undefined ? ['-t', String(readDuration)] : []),
            '-protocol_whitelist',
            'file,pipe',
            '-i',
            s.path,
            ...(separateAudio
              ? [
                  ...(start > 0 ? ['-ss', String(start)] : []),
                  '-protocol_whitelist',
                  'file,pipe',
                  '-i',
                  s.path,
                ]
              : []),
          ],
          audio = [
            ...(s.audio != null ? ['-map', `${separateAudio ? 1 : 0}:${s.audio}`] : ['-an']),
            '-sn',
            '-dn',
          ]
        const video = hardware
          ? vaapiVideoArgs({
              level: h264Level(level.height, s.dto.frameRate),
              bitrate: level.bitrate,
              gop: Number(gop),
            })
          : [
              '-c:v',
              'libx264',
              ...(s.wholeClock ? ['-x264-params', `fps=${s.dto.frameRate}`] : []),
              '-preset',
              'veryfast',
              '-profile:v',
              'high',
              '-level:v',
              (h264Level(level.height, s.dto.frameRate) / 10).toFixed(1),
              '-threads',
              '2',
              '-b:v',
              String(level.bitrate),
              '-maxrate',
              String(Math.ceil(level.bitrate * 1.15)),
              '-bufsize',
              String(level.bitrate * 2),
              '-g',
              gop,
              '-keyint_min',
              gop,
              '-sc_threshold',
              '0',
              '-flags',
              '+cgop',
            ]
        const encode = [
          ...(s.wholeClock ? VOD_VIDEO_CLOCK_ARGS : ['-r', String(s.dto.frameRate)]),
          ...video,
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
          ...(s.wholeClock && s.audio !== null
            ? [
                '-af',
                [
                  absoluteAudioStart !== null
                    ? `atrim=start=${absoluteAudioStart}:end=${absoluteAudioStart + length},asetpts=PTS-${absoluteAudioStart}/TB`
                    : `atrim=start=0:end=${length}`,
                  ...exactVodAudioChunk(length),
                ].join(','),
              ]
            : []),
          '-avoid_negative_ts',
          'disabled',
          '-output_ts_offset',
          String(start + 1.4),
          '-muxdelay',
          '0',
          '-muxpreload',
          '0',
          '-mpegts_copyts',
          '1',
          '-f',
          'mpegts',
        ]
        args = [
          ...(hardware ? vaapiDeviceArgs(hardware) : []),
          ...source,
          '-t',
          String(length),
          '-map',
          `0:${s.video}`,
          ...audio,
          '-vf',
          [...headFilters, ...filters].join(','),
          ...encode,
        ]
        estimate = Math.ceil((((level.bitrate + 128e3) * length) / 8) * 1.8) + 1048576
        extension = 'ts'
        type = 'video/mp2t'
        // This clock revision changes whole-file Auto output; backends remain separate.
        const clockKey = s.wholeClock
          ? `${VOD_CLOCK_VERSION}:${s.wholeClock.phase}:${s.wholeClock.end}:${s.wholeClock.videoEnd}:${s.wholeClock.slack}:${s.dto.frameRate}`
          : 'segment-v2'
        key = `${clockKey}|${s.fingerprint}|${s.audio}|${level.id}|${index}`
        if (s.wholeClock && s.audio !== null) key += `|${VOD_AUDIO_SEAM_VERSION}`
        if (tail) key += `|${VOD_TAIL_VERSION}`
        if (transport) key += `|${VOD_TS_VERSION}`
        if (transport || tail?.held) {
          verify = async (path, signal) => {
            // Still inside the build's slot and source claim. Taking another
            // queued slot would deadlock when concurrency is one.
            const output = await processFile(
              'ffprobe',
              [
                '-v',
                'error',
                '-protocol_whitelist',
                'file,pipe',
                '-f',
                'mpegts',
                '-select_streams',
                'v:0',
                '-show_frames',
                '-show_entries',
                'frame=best_effort_timestamp',
                '-of',
                'json',
                path,
              ],
              signal,
              15000,
              2e6,
            )
            checkTransportVodFrames(output, s.wholeClock!, s.dto.frameRate, start, length)
          }
        }
        if (hardware) key += `|${VAAPI_CONTRACT}:${hardware}`
        if (s.burnIn !== null) {
          const held = await pgsTrack(
            store,
            s.src,
            s.fingerprint,
            s.burnIn,
            true,
            s.burnInFormat ?? 'pgs',
            s.burnInCanvas,
            bitmapOrigin(s.burnInFormat, s.metadata),
          )
          releaseCaptions = held.release
          const pgs = held.track
          // Loading may have waited for extraction; re-check before any encoding.
          authorized(store, profile, device, sessionId)
          // A chunk with no visible (selected) caption is exactly the Off rendition.
          // Otherwise the key adds the format, track, mode and whole-file frame
          // rule. Off and range keys stay unchanged; old captioned whole-file
          // chunks cannot retain the rounded threshold behavior.
          const selection = s.burnInMode ?? 'all'
          if (chunkHasCaptions(pgs, start, length, selection)) {
            key += `|${bitmapRenderer(s.burnInFormat ?? 'pgs', selection)}:${s.burnIn}|${BITMAP_FRAME_RENDERER}`
            render = () => {
              const captions =
                chunkCaptions(pgs, start, length, selection) ??
                fail(409, 'The caption state changed. Reopen playback.')
              return {
                args: [
                  ...source,
                  '-format_whitelist',
                  'rawvideo',
                  '-protocol_whitelist',
                  'pipe',
                  '-f',
                  'rawvideo',
                  '-pixel_format',
                  'yuva444p',
                  '-video_size',
                  `${captions.width}x${captions.height}`,
                  '-framerate',
                  '1',
                  '-i',
                  'pipe:0',
                  '-t',
                  String(length),
                  '-filter_complex',
                  burnInFilter(
                    s.video,
                    captions.overlays,
                    filters,
                    { phase: s.wholeClock!.phase, fps: s.dto.frameRate, start },
                    headFilters,
                    separateAudio ? 2 : 1,
                  ),
                  '-map',
                  '[v]',
                  ...audio,
                  ...encode,
                ],
                input: captions.atlas,
              }
            }
          }
        }
      }
    } else if (subtitle) {
      const track =
        s.dto.subtitles.find((t) => t.index === Number(subtitle[1]) && t.supported) ??
        fail(404, 'This subtitle format requires a different renderer.')
      args = [
        '-protocol_whitelist',
        'file,pipe',
        '-i',
        s.path,
        '-map',
        `0:${track.index}`,
        '-vn',
        '-an',
        '-c:s',
        'webvtt',
        '-f',
        'webvtt',
      ]
      estimate = 3145728
      extension = 'vtt'
      type = 'text/vtt; charset=utf-8'
      key = `subtitle-v1|${s.fingerprint}|${track.index}`
    } else return fail(404, 'This playback mode cannot serve that resource.')
    const cache = manager(store).cache,
      admitted = read!
    const current = () => {
      admitted.check()
      authorized(store, profile, device, sessionId)
    }
    const signal = AbortSignal.any([request.signal, admitted.signal])
    const entry = await cache.get(
      digest(key),
      extension,
      estimate,
      (path, signal) => {
        // Shared work: the cache checked every subscriber and the physical
        // source after the slot wait, never only this creating session.
        // Waiting for a slot may have outlasted the setting or the device check.
        if (segment) checkEncoder(store, s)
        const work = render(),
          hardware = segment && s.encoder?.backend === 'vaapi' ? s.encoder.device : null
        return processFile(
          'ffmpeg',
          [
            '-hide_banner',
            ...(heldPicture === undefined ? ['-loglevel', 'error'] : HELD_PICTURE_LOG_ARGS),
            '-nostdin',
            ...work.args,
            'pipe:1',
          ],
          signal,
          6e4,
          2e6,
          { path, maximum: Math.floor(estimate / 4096) * 4096 },
          work.input,
          heldPictureCheck(heldPicture),
        )
          .then(
            () => {
              if (hardware) recordVaapiRender(store, hardware, true)
            },
            (error) => {
              if (!hardware || (error instanceof HttpError && error.status === 499)) throw error
              recordVaapiRender(store, hardware, false)
              throw vaapiRenderError(error)
            },
          )
          .then(() => verify(path, signal))
      },
      signal,
      sourceOwner(store, s.src),
      current,
    )
    try {
      current()
    } catch (error) {
      cache.releaseEntry(entry)
      throw error
    }
    handed = true
    // Bounded demand-driven reads, rechecked per pull; the session stays held
    // until the cached descriptor really closed. HEAD opens nothing.
    const body = await cache.body(entry, head, signal, current, {
      delivered: admitted.delivered,
      closed: admitted.done,
    })
    return new Response(body, {
      headers: {
        ...headers(type),
        'Content-Length': String(entry.size),
        'X-Lantern-Cache': 'derived',
      },
    })
  } finally {
    releaseCaptions()
    if (!handed) read?.done()
  }
}
/**
 * Progressive remux: a session read, its own source claim and one processing
 * slot, all held until the child exited and its output closed, even after the
 * request was cancelled. Every pull rechecks the session and source.
 */
async function remuxResponse(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  s: Session,
  request: Request,
) {
  const start = s.dto.startTime
  if (!Number.isFinite(start) || start < 0 || start >= s.dto.duration)
    fail(400, 'Choose a valid playback position.')
  if (request.method === 'HEAD') return new Response(null, { headers: headers('video/mp4') })
  const read = admitVodRead(store, s.owner)
  let claim: ReturnType<typeof acquireMediaClaim> | undefined, release: (() => void) | undefined
  try {
    claim = acquireMediaClaim(store, 'cache', [sourceScope(s.src)])
    release = await manager(store).cache.worker(
      AbortSignal.any([request.signal, read.signal, claim.signal]),
    )
    authorized(store, profile, device, sessionId)
    read.check()
    claim.check()
    verifySource(store, s.src)
  } catch (error) {
    release?.()
    claim?.release()
    read.done()
    throw error
  }
  const owned = claim,
    slot = release
  const signal = AbortSignal.any([request.signal, read.signal, owned.signal])
  const child = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-format_whitelist',
      LOCAL_MEDIA_FORMATS,
      '-ss',
      String(start),
      '-protocol_whitelist',
      'file,pipe',
      '-i',
      s.path,
      '-map',
      `0:${s.video}`,
      ...(s.audio != null ? ['-map', `0:${s.audio}`] : ['-an']),
      '-sn',
      '-dn',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      '-f',
      'mp4',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stopping = false
  const output = child.stdout
  // Requests termination only; ownership and the slot wait for `close`, which
  // follows exit AND closed output, including output a descendant inherited.
  // Remaining output is drained and discarded, never delivered.
  const stop = () => {
    if (stopping) return
    stopping = true
    signal.removeEventListener('abort', stop)
    clearTimeout(timeout)
    store.disposers.delete(stop)
    child.kill('SIGKILL')
    output.removeAllListeners('readable')
    output.on('data', () => {})
    output.resume()
    waiting?.()
  }
  let waiting: (() => void) | undefined
  store.disposers.add(stop)
  const timeout = setTimeout(stop, Math.ceil((s.dto.duration - start + 120) * 1e3))
  signal.addEventListener('abort', stop, { once: true })
  child.stderr.on('data', () => {})
  child.once('error', stop)
  child.once('close', () => {
    stop()
    slot()
    owned.release()
    read.done()
  })
  output.once('close', stop)
  output.once('error', stop)
  if (signal.aborted) stop()
  let ended = false
  output.once('end', () => {
    ended = true
  })
  // One bounded chunk per demand: the pipe and the stream's own buffer bound
  // what the child produced ahead; nothing is read without demand.
  const next = () =>
    new Promise<Buffer | null>((resolveChunk, reject) => {
      const attempt = () => {
        if (stopping) return finish(() => reject(new HttpError(499, 'The media read stopped.')))
        const chunk = output.read() as Buffer | null
        if (chunk !== null) return finish(() => resolveChunk(chunk))
        if (ended || output.readableEnded) return finish(() => resolveChunk(null))
      }
      const finish = (settle: () => void) => {
        waiting = undefined
        output.off('readable', attempt)
        output.off('end', attempt)
        output.off('close', attempt)
        settle()
      }
      waiting = attempt
      output.on('readable', attempt)
      output.on('end', attempt)
      output.on('close', attempt)
      attempt()
    })
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            if (stopping) throw new HttpError(499, 'The media read stopped.')
            authorized(store, profile, device, sessionId)
            read.check()
            const chunk = await next()
            if (chunk === null) {
              controller.close()
              return
            }
            // The wait may have outlasted access or the session: discard those bytes.
            if (stopping) throw new HttpError(499, 'The media read stopped.')
            authorized(store, profile, device, sessionId)
            read.check()
            owned.check()
            read.delivered()
            controller.enqueue(chunk)
          } catch (error) {
            controller.error(error)
            stop()
          }
        },
        cancel() {
          stop()
        },
      },
      // One chunk per demand; the child's pipe buffer bounds what it produced ahead.
      { highWaterMark: 0 },
    ),
    { headers: headers('video/mp4') },
  )
}
/**
 * One bounded chunk of a reviewed range. Timestamps stay the original source
 * PTS (-copyts) so both trims select exact source frames and samples: video by
 * half-frame thresholds around the chunk's first and end-exclusive frames,
 * audio by sample time BEFORE resampling, so no frame or sample of a
 * neighbouring episode, gap or tail can reach the encoder. Both streams are
 * then placed on the episode-relative clock (chunk start r0), with the same
 * MPEG-TS presentation offset convention as whole-file chunks (r0 + 1.4).
 */
function segmentArgs(
  s: Session,
  segment: SegmentState,
  level: PlaybackLevel,
  chunk: { f0: number; f1: number; start: number; duration: number },
  captions?: RangeChunkCaptions,
) {
  const t = segment.timeline
  const n = (value: number) => value.toFixed(9)
  const videoStart = frameAbsolute(t, chunk.f0 - 0.5),
    videoEnd = frameAbsolute(t, chunk.f1 - 0.5),
    exactStart = frameAbsolute(t, chunk.f0),
    exactEnd = frameAbsolute(t, chunk.f1)
  const seek = Math.max(0, exactStart - t.formatStartUs / 1e6 - 1.5)
  const samples = Math.round(chunk.duration * 48000)
  const picture = `[0:${s.video}]trim=start=${n(videoStart)}:end=${n(videoEnd)},setpts=PTS-${n(exactStart)}/TB+${n(chunk.start)}/TB`,
    tail = [`scale=${level.width}:${level.videoHeight}`, 'setsar=1', 'format=yuv420p']
  const graph = [
    captions
      ? rangeBurnInGraph({
          picture,
          overlays: captions.overlays,
          start: chunk.start,
          fpsNum: t.video.fpsNum,
          fpsDen: t.video.fpsDen,
          tail,
        })
      : `${picture},${tail.join(',')}[v]`,
    ...(s.audio != null
      ? [
          `[0:${s.audio}]atrim=start=${n(exactStart)}:end=${n(exactEnd)},asetpts=PTS-${n(exactStart)}/TB+${n(chunk.start)}/TB,aresample=48000,aformat=sample_rates=48000:channel_layouts=stereo,apad=whole_len=${samples},atrim=end_sample=${samples}[a]`,
        ]
      : []),
  ].join(';')
  return [
    '-copyts',
    '-noaccurate_seek',
    '-ss',
    seek.toFixed(6),
    '-protocol_whitelist',
    'file,pipe',
    '-i',
    s.path,
    // The chunk's caption atlas (one raw frame on stdin), never a file or URL.
    ...(captions
      ? [
          '-format_whitelist',
          'rawvideo',
          '-protocol_whitelist',
          'pipe',
          '-f',
          'rawvideo',
          '-pixel_format',
          'yuva444p',
          '-video_size',
          `${captions.width}x${captions.height}`,
          '-framerate',
          '1',
          '-i',
          'pipe:0',
        ]
      : []),
    '-filter_complex',
    graph,
    '-map',
    '[v]',
    ...(s.audio != null ? ['-map', '[a]'] : ['-an']),
    '-sn',
    '-dn',
    '-fps_mode',
    'passthrough',
    '-enc_time_base:v',
    `${t.video.fpsDen}:${t.video.fpsNum}`,
    '-c:v',
    'libx264',
    '-x264-params',
    `fps=${t.video.fpsNum}/${t.video.fpsDen}`,
    '-preset',
    'veryfast',
    // Keep PTS and DTS together: decoder reordering otherwise shifts the
    // first reviewed picture later on HLS.js's shared audio/video clock.
    '-bf',
    '0',
    '-profile:v',
    'high',
    '-level:v',
    (h264Level(level.height, s.dto.frameRate) / 10).toFixed(1),
    '-threads',
    '2',
    '-b:v',
    String(level.bitrate),
    '-maxrate',
    String(Math.ceil(level.bitrate * 1.15)),
    '-bufsize',
    String(level.bitrate * 2),
    '-g',
    String(Math.max(1, Math.round(s.dto.frameRate * 2))),
    '-keyint_min',
    String(Math.max(1, Math.round(s.dto.frameRate * 2))),
    '-sc_threshold',
    '0',
    '-flags',
    '+cgop',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-avoid_negative_ts',
    'disabled',
    '-output_ts_offset',
    '1.4',
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-mpegts_copyts',
    '1',
    '-f',
    'mpegts',
  ]
}
/**
 * Caption text of one reviewed range: embedded text tracks (extracted whole,
 * then clipped) and SRT/WebVTT sidecars of the combined file, both clipped to
 * the reviewed source range and shifted onto the episode clock. Every access
 * re-authorizes after waits and re-validates the sidecar's identity.
 */
async function segmentCaptions(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  s: Session,
  request: Request,
  sidecarId: string | undefined,
  embedded: number | null,
) {
  const segment = s.segment!,
    start = frameClock(segment.timeline, segment.a),
    end = frameClock(segment.timeline, segment.b)
  const respond = (body: string) =>
    new Response(request.method === 'HEAD' ? null : body, {
      headers: headers('text/vtt; charset=utf-8'),
    })
  // Caption reads are session work: held through their actual I/O. They never
  // establish that the media is inactive.
  const read = admitVodRead(store, s.owner, request.method === 'HEAD')
  const current = () => {
    read.check()
    authorized(store, profile, device, sessionId)
  }
  const signal = AbortSignal.any([request.signal, read.signal])
  let handed = false
  try {
    if (sidecarId !== undefined) {
      const row =
        store.one(
          'SELECT * FROM subtitles WHERE id=? AND file_id=?',
          sidecarId,
          segment.row.file_id,
        ) ?? fail(404, 'This caption is unavailable.')
      const path = mediaPath(store, row.path)
      const info = await stat(path, { bigint: true })
      if (!info.isFile()) fail(404, 'This caption is unavailable.')
      if (info.size > 2_000_000n) fail(409, 'This caption file is too large to show safely.')
      current()
      handed = true
      // The session already owns its parent and (unless replaced since) this
      // sidecar; otherwise both are claimed for this read until its descriptor
      // closed. Every pull rechecks the session lifetime and the sidecar row.
      const owned = s.src.sidecars.get(row.id as string)
      const key = { device: String(info.dev), inode: String(info.ino) }
      const held = owned && owned.device === key.device && owned.inode === key.inode
      const body = await (
        held
          ? openFileBody
          : claimedFileBodyFor(store, [
              sourceScope(s.src),
              sidecarScope(s.src, row.id as string, key),
            ])
      )(
        path,
        info,
        signal,
        // Per pull: the session's lifetime and the sidecar row. The text is
        // buffered here and released only after the full access check below.
        () => {
          read.check()
          const now = store.one('SELECT file_id,path FROM subtitles WHERE id=?', row.id)
          if (!now || now.file_id !== row.file_id || now.path !== row.path)
            fail(409, 'This caption file changed. Reopen playback.')
        },
        null,
        { delivered: read.delivered, closed: read.done },
      )
      let contents: string
      try {
        contents = await new Response(body).text()
      } catch (error) {
        if (error instanceof HttpError && error.status === 409 && /changed/.test(error.message))
          fail(409, 'This caption file changed. Reopen playback.')
        throw error
      }
      current()
      return respond(clipCaptions(contents, /\.srt$/i.test(path) ? 'srt' : 'vtt', start, end))
    }
    const track =
      s.dto.subtitles.find((t) => t.index === embedded && t.supported) ??
      fail(404, 'This subtitle format requires a different renderer.')
    const cache = manager(store).cache,
      estimate = 3145728
    const entry = await cache.get(
      digest(`subtitle-v1|${s.fingerprint}|${track.index}`),
      'vtt',
      estimate,
      (path, signal) =>
        processFile(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostdin',
            '-protocol_whitelist',
            'file,pipe',
            '-i',
            s.path,
            '-map',
            `0:${track.index}`,
            '-vn',
            '-an',
            '-c:s',
            'webvtt',
            '-f',
            'webvtt',
            'pipe:1',
          ],
          signal,
          6e4,
          2e6,
          { path, maximum: Math.floor(estimate / 4096) * 4096 },
        ).then(() => {}),
      signal,
      sourceOwner(store, s.src),
      current,
    )
    let contents: string
    try {
      contents = await readFile(entry.path, 'utf8')
    } finally {
      cache.releaseEntry(entry)
    }
    // The extraction may have waited: the session, profile and source must still hold.
    current()
    if (request.method !== 'HEAD') read.delivered()
    return respond(clipCaptions(contents, 'vtt', start, end))
  } finally {
    if (!handed) read.done()
  }
}
export function playbackStats(store: Store) {
  return manager(store).cache.stats()
}
/**
 * Aggregate of an existing playback cache, or null when no playback work has
 * created one. Never creates the cache, its directory or a manager.
 */
export function peekPlaybackAggregate(store: Store) {
  return managers.get(store)?.cache.aggregate() ?? null
}
export function recordPlaybackMetrics(
  store: Store,
  profile: Profile,
  device: string,
  sessionId: string,
  metrics: {
    firstFrameMs: number | null
    stalls: number
    bandwidth: number
    buffer: number
    quality: number
    droppedFrames: number
    position: number
  },
) {
  const s = authorized(store, profile, device, sessionId),
    file = store.one('SELECT title_id FROM files WHERE id=?', s.dto.fileId)!
  store.run(
    `INSERT INTO playback_metrics (session_id,profile_id,title_id,file_id,mode,first_frame_ms,stalls,bandwidth,buffer_seconds,quality,dropped_frames,position) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
 ON CONFLICT(session_id) DO UPDATE SET first_frame_ms=COALESCE(playback_metrics.first_frame_ms,excluded.first_frame_ms),stalls=MAX(playback_metrics.stalls,excluded.stalls),bandwidth=excluded.bandwidth,buffer_seconds=excluded.buffer_seconds,quality=excluded.quality,dropped_frames=MAX(playback_metrics.dropped_frames,excluded.dropped_frames),position=excluded.position,updated_at=CURRENT_TIMESTAMP`,
    sessionId,
    profile.id,
    file.title_id,
    s.dto.fileId,
    s.mode,
    metrics.firstFrameMs,
    metrics.stalls,
    metrics.bandwidth,
    metrics.buffer,
    metrics.quality,
    metrics.droppedFrames,
    Math.min(metrics.position, s.dto.duration),
  )
}
export function recentPlaybackMetrics(store: Store, profile: Profile) {
  const scope = titleScopeSql(store, profile)
  return store.all(
    `SELECT m.session_id id,m.title_id titleId,t.name titleName,m.mode,m.first_frame_ms firstFrameMs,m.stalls,m.bandwidth,m.buffer_seconds buffer,m.quality,m.dropped_frames droppedFrames,m.position,m.updated_at updatedAt FROM playback_metrics m JOIN titles t ON t.id=m.title_id WHERE m.profile_id=? AND m.updated_at>=datetime('now','-30 days') AND (? IS NULL OR (t.age_rating IS NOT NULL AND t.age_rating<=?)) AND ${scope.sql} ORDER BY m.updated_at DESC,m.rowid DESC LIMIT 100`,
    profile.id,
    profile.ageLimit,
    profile.ageLimit,
    ...scope.params,
  )
}
/**
 * Internals shared with reviewed multipart sessions (episode-parts-playback.ts).
 * They keep this module's claims, slots, caches and process bounds; the caller
 * supplies its own session, access and membership checks.
 */
export const playbackInternals = {
  cache: (store: Store) => manager(store).cache,
  capabilityKey: (store: Store) => manager(store).capabilityKey,
  pgsIndex: (store: Store) => manager(store).pgs,
  processFile,
  probe,
  videoClock,
  pgsTrack,
  tracks,
  dimensions,
  h264Level,
  h264Codec,
  isHdr,
  clockSeconds,
  bitmapOrigin,
  bitmapRenderer,
  verifySource,
  sourceScope,
  sourceOwner,
  /** A member's server-side source identity; never sent to a client. */
  memberRef(file: Row, path: string, partsSetId: string | null): SourceRef {
    let identity: BigIntStats
    try {
      identity = statSync(path, { bigint: true })
    } catch {
      return fail(404, 'This media file is unavailable.')
    }
    if (!identity.isFile()) fail(404, 'This media file is unavailable.')
    return {
      fileId: file.id as string,
      libraryId: (file.library_id as string | null) ?? null,
      rowPath: file.path as string,
      path,
      identity,
      segmentId: null,
      partsSetId,
      sidecars: new Map(),
    }
  },
}
export type PlaybackSourceRef = SourceRef
export type PlaybackBitmapFormat = BitmapFormat
