/**
 * Registration of reviewed multi-episode ranges (docs/combined-episode-segments.md).
 *
 * A native server administrator navigates one configured ONLINE series or
 * mixed library folder by folder (opaque expiring tokens, no paths from the
 * client, no recursive inventory), chooses a previously uncatalogued video
 * file, chooses two to eight distinct EXISTING episodes of one EXISTING series
 * and enters one source-clock range for each, in source order. Lantern probes
 * the real frame timeline (bounded), normalises every range to exact decoded
 * frames and returns a ten-minute review bound by digest to the actor, the
 * source, the library configuration, the native episodes and every effective
 * range. Confirmation rechecks everything in one transaction and creates
 * exactly one physical `files` row (series title, NO episode, never
 * whole-file playable), one immutable registration and one immutable range
 * per episode. Nothing else changes: no episode is created or renumbered, no
 * file is copied, moved or modified, no history is converted.
 */
import { spawn } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, extname, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  COMBINED_LIMITS as LIMITS,
  type CombinedCandidateFacts,
  type CombinedDirectoryEntry,
  type CombinedDirectoryPage,
  type CombinedLibrary,
  type CombinedPreview,
  type CombinedReceipt,
  type CombinedReviewedRange,
  type CombinedTitleRegistrations,
} from '../lib/combined-episodes.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { requireManager, visible } from './domain.ts'
import { LOCAL_MEDIA_FORMATS, inside, mediaPath } from './media-paths.ts'
import { resolveLibraries } from './library-sources.ts'
import { ensureFileBindingSchema } from './file-bindings.ts'
import { wasCatalogued } from './catalogue-identities.ts'
import { playbackInvolves, withProcessingSlot } from './playback.ts'
import {
  nativeVodSelected,
  recheckNativePlayback,
  withNativePlaybackClaim,
} from './vod-involvement.ts'
import { withMediaClaim, type MediaClaim } from './media-claims.ts'
import {
  LOST_SOURCE,
  requireClaimed,
  sourceScope,
  withSourceClaimSync,
  type ClaimedSource,
} from './source-claims.ts'
import {
  confirmConversion,
  conversionCandidate,
  conversionSummary,
  previewConversion,
} from './combined-conversion.ts'
import {
  SEGMENT_CONTRACT,
  claimFor,
  effectiveFrames,
  ensureSegmentSchema,
  frameAbsolute,
  frameClock,
  identityOf,
  libraryDigest,
  libraryFor,
  parseTimeline,
  rangeDuration,
  sameIdentity,
  setValidity,
  type Identity,
  type Timeline,
} from './episode-segments.ts'

export const REVIEW_MS = LIMITS.previewMinutes * 60000
export const REPLAY_MS = LIMITS.replayHours * 3600000
export const MIMES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
}
const TEXT_CODECS = ['subrip', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']
export const UNAVAILABLE = 'This file is not available for registration. Browse the folder again.'

// ---------------------------------------------------------------- authority

/** A native server administrator (never the public demo household). */
export function requireAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot register combined episodes. Use a native administrator.')
  requireManager(store, profile, true)
}

// ------------------------------------------------------------------ staging

export type Staged = Row & { kind: 'directory' | 'candidate' | 'preview' }
export function prune(store: Store, profile: Profile, now: number) {
  store.run("DELETE FROM combined_episode_staging WHERE kind<>'preview' AND expires_at<?", now)
  store.run(
    "DELETE FROM combined_episode_staging WHERE kind='preview' AND expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)",
    now,
    now - REPLAY_MS,
  )
  store.run(
    `DELETE FROM combined_episode_staging WHERE profile_id=? AND kind<>'preview' AND id NOT IN
     (SELECT id FROM combined_episode_staging WHERE profile_id=? AND kind<>'preview' ORDER BY created_at DESC LIMIT ?)`,
    profile.id,
    profile.id,
    LIMITS.tokens - 1,
  )
}
function token(
  store: Store,
  profile: Profile,
  kind: 'directory' | 'candidate',
  library: { id: string; digest: string },
  path: string,
  relativePath: string,
  identity: Identity,
  now: number,
  data = '{}',
) {
  const tokenId = id()
  store.run(
    `INSERT INTO combined_episode_staging (id,kind,profile_id,account_id,library_id,library_digest,path,relative,device,inode,size,mtime,created_at,expires_at,data)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    tokenId,
    kind,
    profile.id,
    profile.accountId,
    library.id,
    library.digest,
    path,
    relativePath,
    identity.device,
    identity.inode,
    identity.size,
    identity.mtime,
    now,
    now + REVIEW_MS,
    data,
  )
  return tokenId
}
export const tokenPattern = /^[a-f0-9]{32}$/
/**
 * Staging rows of the existing-file conversion flow (combined-conversion.ts)
 * share this table, its expiry, limits and restore cleanup, and are marked
 * `purpose: 'conversion'`. The registration flow below never accepts them.
 */
export const stagedPurpose = (row: Row) => {
  try {
    return (JSON.parse(row.data || '{}') as { purpose?: unknown }).purpose === 'conversion'
      ? ('conversion' as const)
      : ('registration' as const)
  } catch {
    return 'registration' as const
  }
}
export function staged(
  store: Store,
  profile: Profile,
  kind: Staged['kind'],
  tokenId: string,
  now = Date.now(),
): Staged {
  if (!tokenPattern.test(tokenId)) fail(404, UNAVAILABLE)
  const row = store.one<Staged>(
    'SELECT * FROM combined_episode_staging WHERE id=? AND kind=? AND profile_id=? AND account_id=?',
    tokenId,
    kind,
    profile.id,
    profile.accountId,
  )
  if (!row || (kind !== 'preview' && row.expires_at <= now)) return fail(404, UNAVAILABLE)
  return row
}

// --------------------------------------------------------------- navigation

/** The library of a token, still configured, online, valid and unchanged. */
export function stagedLibrary(store: Store, row: Row) {
  const library = libraryFor(store, row.library_id, row.path)
  if (!library || libraryDigest(library) !== row.library_digest)
    fail(409, 'This library changed or went offline. Browse it again.')
  return library!
}
export const dirIdentity = (path: string): Identity => {
  const info = lstatSync(path, { bigint: true })
  if (!info.isDirectory()) throw new Error('not a directory')
  return { device: String(info.dev), inode: String(info.ino), size: '0', mtime: '0' }
}

/** Configured online series/mixed libraries, each with a root folder token. */
export function combinedLibraries(store: Store, profile: Profile, now = Date.now()) {
  ensureSegmentSchema(store)
  requireAdmin(store, profile)
  const libraries: CombinedLibrary[] = []
  store.transaction(() => {
    prune(store, profile, now)
    for (const library of resolveLibraries(store).libraries) {
      if (!library.online || library.problem || !library.physical || library.kind === 'movies')
        continue
      let identity: Identity
      try {
        identity = dirIdentity(library.physical)
      } catch {
        continue
      }
      libraries.push({
        id: library.id,
        name: library.name,
        kind: library.kind as 'series' | 'mixed',
        root: token(
          store,
          profile,
          'directory',
          { id: library.id, digest: libraryDigest(library) },
          library.physical,
          '',
          identity,
          now,
        ),
      })
    }
  })
  return { libraries }
}

/** Catalogue/import/correction provenance already recorded for this path or physical file. */
function provenance(store: Store, path: string, identity: Identity) {
  ensureFileBindingSchema(store)
  if (claimFor(store, path, identity)) return 'registered' as const
  if (
    store.one('SELECT 1 FROM files WHERE path=? LIMIT 1', path) ||
    wasCatalogued(store, path, identity) ||
    store.one(
      'SELECT 1 FROM library_probes WHERE path=? OR (device=? AND inode=?) LIMIT 1',
      path,
      identity.device,
      identity.inode,
    ) ||
    store.one(
      'SELECT 1 FROM file_binding_corrections WHERE device=? AND inode=? LIMIT 1',
      identity.device,
      identity.inode,
    )
  )
    return 'catalogued' as const
  return null
}
export const STATUS_TEXT = {
  catalogued:
    'Already catalogued or imported. Only previously uncatalogued files can be registered.',
  registered: 'Already registered as reviewed episode ranges.',
  linked: 'This file has another hard link, so Lantern cannot prove it was never catalogued.',
  unsupported: 'Not a regular video file Lantern can read.',
} as const

/** One page of one folder: subfolders and video files with their registration status. */
export function combinedDirectory(
  store: Store,
  profile: Profile,
  tokenId: string,
  cursor: string | null,
  now = Date.now(),
): CombinedDirectoryPage {
  ensureSegmentSchema(store)
  requireAdmin(store, profile)
  const row = staged(store, profile, 'directory', tokenId, now)
  const library = stagedLibrary(store, row)
  let names: { name: string; directory: boolean }[]
  try {
    if (realpathSync(row.path) !== row.path) throw new Error()
    const current = dirIdentity(row.path)
    if (current.device !== row.device || current.inode !== row.inode) throw new Error()
    const listed = readdirSync(row.path, { withFileTypes: true })
    if (listed.length > 5000) fail(409, 'This folder has too many entries to browse.')
    names = listed
      .filter((d) => !d.name.startsWith('.') && !d.isSymbolicLink())
      .filter((d) => d.isDirectory() || (d.isFile() && MIMES[extname(d.name).toLowerCase()]))
      .map((d) => ({ name: d.name, directory: d.isDirectory() }))
      .sort((a, b) =>
        a.directory !== b.directory ? (a.directory ? -1 : 1) : a.name < b.name ? -1 : 1,
      )
  } catch (error) {
    if (error instanceof Error && 'status' in error) throw error
    return fail(409, 'This folder changed or is unavailable. Browse the library again.')
  }
  if (cursor !== null && !/^\d{1,5}$/.test(cursor)) fail(400, 'Choose a page of this folder.')
  const offset = Number(cursor ?? 0)
  const depth = row.relative ? row.relative.split('/').length : 0
  const entries: CombinedDirectoryEntry[] = []
  store.transaction(() => {
    prune(store, profile, now)
    for (const entry of names.slice(offset, offset + LIMITS.pageEntries)) {
      const path = resolve(row.path, entry.name),
        rel = row.relative ? `${row.relative}/${entry.name}` : entry.name
      if (library.exclusions.some((x) => inside(x, path))) continue
      try {
        if (entry.directory) {
          if (depth + 1 >= LIMITS.depth) continue
          entries.push({
            kind: 'directory',
            name: entry.name,
            token: token(
              store,
              profile,
              'directory',
              { id: library.id, digest: row.library_digest },
              path,
              rel,
              dirIdentity(path),
              now,
            ),
          })
          continue
        }
        const info = lstatSync(path)
        if (!info.isFile()) continue
        const now2 = identityOf(path)
        const known = provenance(store, path, now2.identity)
        const status = known ?? (now2.nlink !== 1 ? 'linked' : null)
        // A catalogue file with exactly one record may be reviewed for
        // conversion (combined-conversion.ts); its eligibility is checked there.
        const records =
          known === 'catalogued' ? store.all('SELECT id FROM files WHERE path=? LIMIT 2', path) : []
        entries.push({
          kind: 'video',
          name: entry.name,
          conversionToken:
            records.length === 1
              ? token(
                  store,
                  profile,
                  'candidate',
                  { id: library.id, digest: row.library_digest },
                  path,
                  rel,
                  now2.identity,
                  now,
                  JSON.stringify({ purpose: 'conversion', fileId: records[0].id }),
                )
              : null,
          token: status
            ? null
            : token(
                store,
                profile,
                'candidate',
                { id: library.id, digest: row.library_digest },
                path,
                rel,
                now2.identity,
                now,
              ),
          status: status ?? 'candidate',
          reason: status ? STATUS_TEXT[status] : null,
          sizeBytes: Number(now2.identity.size),
        })
      } catch {
        /* Vanished while listing: not offered. */
      }
    }
  })
  return {
    library: { id: library.id, name: library.name },
    folder: row.relative,
    parent:
      row.relative && dirname(row.relative) !== row.relative
        ? store.transaction(() =>
            token(
              store,
              profile,
              'directory',
              { id: library.id, digest: row.library_digest },
              dirname(row.path),
              dirname(row.relative) === '.' ? '' : dirname(row.relative),
              dirIdentity(dirname(row.path)),
              now,
            ),
          )
        : null,
    entries,
    next: offset + LIMITS.pageEntries < names.length ? String(offset + LIMITS.pageEntries) : null,
    expiresAt: now + REVIEW_MS,
  }
}

// --------------------------------------------------------------- candidate

/**
 * Synchronous eligibility of a staged candidate: same library configuration,
 * canonical regular non-symlink file with the exact staged identity, a single
 * hard link and no recorded provenance. Run again after every await and inside
 * the confirming transaction.
 */
function verifyCandidate(store: Store, row: Row) {
  stagedLibrary(store, row)
  let now
  try {
    const info = lstatSync(row.path)
    if (!info.isFile() || realpathSync(row.path) !== row.path) throw new Error()
    mediaPath(store, row.path)
    now = identityOf(row.path)
  } catch {
    return fail(409, 'This file changed or is no longer available. Browse the folder again.')
  }
  if (!sameIdentity(now.identity, row))
    fail(409, 'This file changed on disk since you chose it. Browse the folder again.')
  if (now.nlink !== 1) fail(409, STATUS_TEXT.linked)
  const known = provenance(store, row.path, now.identity)
  if (known) fail(409, STATUS_TEXT[known])
  return now.identity
}

/** The `files` id a registration of this canonical path creates. */
export const registrationFileId = (path: string) => `file-${digest(path).slice(0, 24)}`
/**
 * The owned scope of a never-catalogued candidate: the id its registration
 * would create (never returned to a client), its parent library and its
 * physical identity, so library and inode holds conflict before it exists.
 */
const candidateSource = (
  row: Row,
  identity: Pick<Identity, 'device' | 'inode'>,
): ClaimedSource => ({
  fileId: registrationFileId(row.path),
  libraryId: row.library_id,
  device: identity.device,
  inode: identity.inode,
})

type ProbeLimits = { timeout: number; lines: number }
/**
 * Bounded FFprobe run inside a shared processing slot; stdout lines to
 * `onLine`. The caller's source claim must still be held when the process
 * starts; losing it, a timeout or cancellation requests termination, and the
 * run settles only at the child's `close` (exit AND closed output, including
 * output a descendant inherited), so the owner never releases a live probe.
 */
function ffprobe(
  store: Store,
  args: string[],
  limits: ProbeLimits,
  owner: MediaClaim,
  onLine?: (line: string) => void,
): Promise<string> {
  return withProcessingSlot(
    store,
    (slot) =>
      new Promise<string>((resolveRun, reject) => {
        // The slot may have waited: no process starts for a source no longer owned.
        owner.check()
        const signal = AbortSignal.any([slot, owner.signal])
        if (signal.aborted) throw new Error('Inspection was cancelled.')
        const child = spawn(
          'ffprobe',
          [
            '-v',
            'error',
            '-protocol_whitelist',
            'file,pipe',
            '-format_whitelist',
            LOCAL_MEDIA_FORMATS,
            ...args,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        )
        let output = '',
          pending = '',
          lines = 0,
          failure: Error | null = null
        const stop = (error: Error) => {
          failure ??= error
          child.kill('SIGKILL')
        }
        const timer = setTimeout(
          () =>
            stop(
              new Error(
                'Inspecting this file took too long. Lantern refuses rather than guessing its timeline.',
              ),
            ),
          limits.timeout,
        )
        const abort = () => {
          let reason = 'Inspection was cancelled.'
          try {
            owner.check()
          } catch (error) {
            reason = error instanceof Error ? error.message : reason
          }
          stop(new Error(reason))
        }
        signal.addEventListener('abort', abort, { once: true })
        child.stdout.on('data', (chunk: Buffer) => {
          // Stopped work consumes nothing further while the process closes.
          if (failure) return
          const text = chunk.toString()
          if (!onLine) {
            output += text
            if (output.length > 2e6)
              stop(new Error('This file’s metadata is too large to inspect.'))
            return
          }
          pending += text
          const parts = pending.split('\n')
          pending = parts.pop()!
          for (const line of parts) {
            if (++lines > limits.lines) {
              stop(new Error('This file is too long to inspect frame by frame.'))
              return
            }
            try {
              onLine(line)
            } catch (error) {
              // A refusal while parsing ends the run; it never escapes the stream.
              stop(error instanceof Error ? error : new Error('Inspection failed.'))
              return
            }
          }
        })
        child.on('error', () => stop(new Error('FFprobe is required to inspect this file.')))
        child.on('close', (code) => {
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          if (pending && onLine && !failure)
            try {
              onLine(pending)
            } catch (error) {
              failure = error instanceof Error ? error : new Error('Inspection failed.')
            }
          if (failure) reject(failure)
          else if (code) reject(new Error('FFprobe could not read this file.'))
          else resolveRun(output)
        })
      }),
  ).catch((error) => fail(409, error instanceof Error ? error.message : 'Inspection failed.'))
}
const rational = (value: unknown) => {
  const m = /^(\d+)\/(\d+)$/.exec(String(value ?? ''))
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? [Number(m[1]), Number(m[2])] : null
}
const refuse = (reason: string): never =>
  fail(
    409,
    `${reason} Lantern supports reviewed ranges only where exact frame boundaries can be proven.`,
  )

/**
 * The real frame timeline of a candidate: exactly one constant-frame-rate
 * progressive SDR square-pixel unrotated video stream at 1–60 fps whose every
 * packet lies on its frame grid (no gaps, duplicates or clock breaks), and
 * contiguous finite audio. Anything uncertain is refused, never approximated.
 */
export async function probeTimeline(
  store: Store,
  path: string,
  owner: MediaClaim,
): Promise<Timeline> {
  const info = JSON.parse(
    (await ffprobe(
      store,
      ['-show_streams', '-show_format', '-of', 'json', path],
      { timeout: 15000, lines: 0 },
      owner,
    )) || '{}',
  ) as Row
  const streams: Row[] = info.streams ?? []
  const duration = Number(info.format?.duration)
  if (!(duration > 0) || duration > 172800) refuse('This file has no usable finite duration.')
  const start = Number(info.format?.start_time ?? 0)
  const videos = streams.filter((s) => s.codec_type === 'video' && !s.disposition?.attached_pic)
  if (videos.length !== 1) refuse('This file needs exactly one video stream.')
  const v = videos[0]
  const fps = rational(v.r_frame_rate),
    average = rational(v.avg_frame_rate),
    tb = rational(v.time_base)
  if (!fps || !average || !tb || fps[0] * average[1] !== average[0] * fps[1])
    refuse('This video does not have a constant frame rate.')
  const rate = fps![0] / fps![1]
  if (rate < 1 || rate > 60) refuse('This video’s frame rate is outside 1–60 fps.')
  const progressive =
    v.field_order === 'progressive' ||
    (v.field_order == null && ['vp8', 'vp9', 'av1'].includes(v.codec_name))
  if (!progressive) refuse('This video is interlaced or its scan type is unknown.')
  if (
    ['smpte2084', 'arib-std-b67'].includes(v.color_transfer) ||
    String(v.color_primaries ?? '') === 'bt2020'
  )
    refuse('HDR or wide-gamut video is not supported for reviewed ranges.')
  if (![undefined, null, '1:1', '0:1', 'N/A'].includes(v.sample_aspect_ratio))
    refuse('This video does not use square pixels.')
  const rotation = Number(
    v.side_data_list?.find((x: Row) => x.rotation != null)?.rotation || v.tags?.rotate || 0,
  )
  if (rotation) refuse('Rotated video is not supported for reviewed ranges.')
  if (!(Number(v.width) > 0 && Number(v.height) > 0)) refuse('This video has no usable size.')
  const audio = streams.filter((s) => s.codec_type === 'audio')
  if (!audio.length) refuse('This file has no audio stream.')
  for (const a of audio)
    if (!(Number(a.sample_rate) > 0) || !(Number(a.channels) > 0) || !rational(a.time_base))
      refuse('An audio stream has no usable sample rate, channels or clock.')

  // Every video packet must lie on the frame grid: origin + k * frame ticks.
  const pts: number[] = []
  await ffprobe(
    store,
    ['-select_streams', String(v.index), '-show_entries', 'packet=pts', '-of', 'csv=p=0', path],
    { timeout: 60000, lines: LIMITS.maxFrames + 1 },
    owner,
    (line) => {
      const value = line.split(',')[0].trim()
      if (!value) return
      if (!/^-?\d+$/.test(value)) refuse('Some video frames have no presentation time.')
      pts.push(Number(value))
    },
  )
  if (!pts.length) refuse('This video has no frames.')
  pts.sort((a, b) => a - b)
  const ticks = (tb![1] * fps![1]) / (tb![0] * fps![0])
  for (let k = 0; k < pts.length; k++)
    if (Math.abs(pts[k] - (pts[0] + k * ticks)) > Math.max(1, ticks * 0.01))
      refuse('The video clock has gaps, duplicates or a variable frame rate.')

  const audioTimeline: Timeline['audio'] = []
  for (const a of audio) {
    const atb = rational(a.time_base)!
    let first: number | null = null,
      end = 0,
      broken = false
    await ffprobe(
      store,
      [
        '-select_streams',
        String(a.index),
        '-show_entries',
        'packet=pts,duration',
        '-of',
        'csv=p=0',
        path,
      ],
      { timeout: 60000, lines: 1500000 },
      owner,
      (line) => {
        const [p, d] = line.split(',').map((x) => x.trim())
        if (!p) return
        if (!/^-?\d+$/.test(p) || !/^\d+$/.test(d ?? '')) {
          broken = true
          return
        }
        const at = Number(p),
          length = Number(d)
        // One millisecond (or one tick) of slack for container rounding.
        const slack = Math.max(1, Math.ceil(atb[1] / atb[0] / 1000))
        if (first === null) first = at
        else if (Math.abs(at - end) > slack) broken = true
        end = at + length
      },
    )
    if (broken || first === null) refuse('An audio stream has gaps or missing timestamps.')
    audioTimeline.push({
      index: a.index,
      codec: String(a.codec_name),
      sampleRate: Number(a.sample_rate),
      channels: Number(a.channels),
      tbNum: atb[0],
      tbDen: atb[1],
      startPts: first!,
      endPts: end,
    })
  }
  return {
    version: 1,
    formatStartUs: Number.isFinite(start) ? Math.round(start * 1e6) : 0,
    duration,
    video: {
      index: v.index,
      codec: String(v.codec_name),
      width: Number(v.width),
      height: Number(v.height),
      tbNum: tb![0],
      tbDen: tb![1],
      fpsNum: fps![0],
      fpsDen: fps![1],
      originPts: pts[0],
      frames: pts.length,
    },
    audio: audioTimeline,
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({
        index: s.index,
        codec: String(s.codec_name),
        text: TEXT_CODECS.includes(s.codec_name),
      })),
  }
}

/**
 * Decodes the frames around each boundary (bounded) and requires every
 * boundary frame (first, last included, first excluded) to be decoded at its
 * exact grid time. Non-keyframe boundaries are allowed.
 */
export async function verifyBoundaries(
  store: Store,
  path: string,
  t: Timeline,
  frames: number[],
  owner: MediaClaim,
) {
  const ticks = (t.video.tbDen * t.video.fpsDen) / (t.video.tbNum * t.video.fpsNum)
  for (const boundary of [...new Set(frames)]) {
    const wanted = [boundary - 1, boundary].filter((k) => k >= 0 && k < t.video.frames)
    if (!wanted.length) continue
    const at = frameAbsolute(t, boundary)
    const decoded: number[] = []
    await ffprobe(
      store,
      [
        '-read_intervals',
        `${Math.max(0, at - 2).toFixed(6)}%${(at + 1).toFixed(6)}`,
        '-select_streams',
        String(t.video.index),
        '-show_entries',
        'frame=pts',
        '-of',
        'csv=p=0',
        path,
      ],
      { timeout: 20000, lines: 4000 },
      owner,
      (line) => {
        const value = line.split(',')[0].trim()
        if (/^-?\d+$/.test(value)) decoded.push(Number(value))
      },
    )
    for (const k of wanted) {
      const expected = t.video.originPts + k * ticks
      if (!decoded.some((p) => Math.abs(p - expected) <= Math.max(1, ticks * 0.01)))
        refuse('A boundary frame could not be decoded at its exact time.')
    }
  }
}

export function sidecarsSync(store: Store, path: string, library: { physical: string | null }) {
  const filename = basename(path, extname(path)),
    directory = dirname(path)
  const out: { path: string; language: string; label: string }[] = []
  for (const sibling of readdirSync(directory, { withFileTypes: true })) {
    if (!sibling.isFile() || !sibling.name.startsWith(`${filename}.`)) continue
    const match =
      /\.subtitler\.(pt-PT)\.pt\.srt$/i.exec(sibling.name) ??
      /\.(en|eng|pt-PT|pt_PT)\.(srt|vtt)$/i.exec(sibling.name)
    if (!match) continue
    let real: string
    try {
      real = mediaPath(store, resolve(directory, sibling.name))
    } catch {
      continue
    }
    if (!library.physical || !inside(library.physical, real)) continue
    const language = /^en/i.test(match[1]) ? 'en' : 'pt-PT'
    out.push({
      path: real,
      language,
      label: language === 'en' ? 'English' : 'Português (Portugal)',
    })
  }
  return out
}

export function facts(store: Store, row: Row, t: Timeline): CombinedCandidateFacts {
  const library = stagedLibrary(store, row)
  const sidecars = sidecarsSync(store, row.path, library)
  return {
    candidateId: row.id,
    name: row.relative,
    libraryName: library.name,
    sizeBytes: Number(row.size),
    duration: t.duration,
    frameRate:
      t.video.fpsDen === 1
        ? `${t.video.fpsNum} fps`
        : `${(t.video.fpsNum / t.video.fpsDen).toFixed(3)} fps (${t.video.fpsNum}/${t.video.fpsDen})`,
    frames: t.video.frames,
    width: t.video.width,
    height: t.video.height,
    videoCodec: t.video.codec,
    audio: t.audio.map((a) => ({
      index: a.index,
      language: 'und',
      label: `${a.codec} · ${a.channels} channels · ${a.sampleRate} Hz`,
      codec: a.codec,
    })),
    textCaptions: t.subtitles.filter((s) => s.text).length,
    sidecarCaptions: sidecars.length,
    bitmapCaptions: t.subtitles.filter((s) => !s.text).length,
    expiresAt: row.expires_at,
  }
}

/** Probes one candidate (bounded) and returns safe facts. Keeps the timeline with the token. */
export async function combinedCandidate(store: Store, fresh: () => Profile, tokenId: string) {
  ensureSegmentSchema(store)
  let profile = fresh()
  requireAdmin(store, profile)
  const row = staged(store, profile, 'candidate', tokenId)
  if (stagedPurpose(row) !== 'registration') fail(404, UNAVAILABLE)
  const identity = verifyCandidate(store, row)
  // Held from before the first probe until every probe has closed.
  const scope = sourceScope(candidateSource(row, identity))
  return withMediaClaim(store, 'conversion', scope, async (claim) => {
    profile = fresh()
    requireAdmin(store, profile)
    verifyCandidate(store, staged(store, profile, 'candidate', tokenId))
    const timeline = await probeTimeline(store, row.path, claim)
    profile = fresh()
    requireAdmin(store, profile)
    const current = staged(store, profile, 'candidate', tokenId)
    verifyCandidate(store, current)
    store.transaction(() => {
      claim.check()
      store.run(
        'UPDATE combined_episode_staging SET data=? WHERE id=?',
        JSON.stringify({ timeline }),
        current.id,
      )
    })
    return facts(store, current, timeline)
  })
}

// ------------------------------------------------------------------- review

export const plainText = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'Use plain text.')
const key = z.string().min(1).max(100)
const range = z
  .object({
    episodeId: key,
    start: z.number().finite().min(0).max(172800),
    end: z.number().finite().min(0).max(172800),
  })
  .strict()
export const combinedPreviewSchema = z
  .object({
    candidateId: z.string().regex(tokenPattern),
    titleId: key,
    ranges: z.array(range).min(LIMITS.minRanges).max(LIMITS.maxRanges),
    evidence: plainText(LIMITS.evidenceLength).nullable().optional(),
  })
  .strict()
export const combinedConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
export const combinedCancelSchema = z.object({}).strict()

export type Snapshot = {
  id: string
  title_id: string
  season: number
  number: number
  name: string
}
/** The existing visible series and every distinct existing episode, exactly as named. */
export function targets(store: Store, profile: Profile, titleId: string, episodeIds: string[]) {
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!title || !visible(profile, title))
    fail(404, 'Choose an existing series available to this profile.')
  if (title!.kind !== 'series') fail(400, 'Reviewed episode ranges belong to a series.')
  if (
    episodeIds.length < LIMITS.minRanges ||
    episodeIds.length > LIMITS.maxRanges ||
    new Set(episodeIds).size !== episodeIds.length
  )
    fail(400, 'Choose a different episode for each range.')
  const episodes = episodeIds.map(
    (episodeId) =>
      store.one<Snapshot>(
        'SELECT id,title_id,season,number,name FROM episodes WHERE id=? AND title_id=?',
        episodeId,
        titleId,
      ) ?? fail(404, 'Each episode must be an existing episode of this series.'),
  )
  return { title: title!, episodes }
}
export const tableExists = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
/**
 * Refuses when any chosen episode has ANY recorded viewing state, in any profile
 * (including disabled ones and reset rows), or open/pending playback. One
 * aggregate message: nothing about which profile or what position.
 */
function targetsUnwatched(store: Store, episodeIds: string[], path: string) {
  const marks = episodeIds.map(() => '?').join(',')
  const sources = [
    `SELECT 1 FROM progress WHERE item_id IN (${marks})`,
    `SELECT 1 FROM viewing_sessions WHERE item_id IN (${marks})`,
    ...(tableExists(store, 'media_version_progress')
      ? [`SELECT 1 FROM media_version_progress WHERE item_id IN (${marks})`]
      : []),
    `SELECT 1 FROM episode_segment_progress WHERE item_id IN (${marks})`,
    ...(tableExists(store, 'history_import_entries')
      ? [`SELECT 1 FROM history_import_entries WHERE item_id IN (${marks})`]
      : []),
    ...(tableExists(store, 'history_import_mappings')
      ? [`SELECT 1 FROM history_import_mappings WHERE episode_id IN (${marks})`]
      : []),
  ]
  for (const sql of sources)
    if (store.one(`${sql} LIMIT 1`, ...episodeIds))
      fail(
        409,
        'At least one chosen episode already has viewing history, progress or imported history on this server. Reviewed ranges are registered only for episodes no profile has watched; nothing was changed.',
      )
  if (
    playbackInvolves(
      store,
      (t) => t.path === path || (t.episodeId != null && episodeIds.includes(t.episodeId)),
    )
  )
    fail(409, combinedPlaying)
}

const combinedPlaying =
  'One of these episodes or this file is being played now. Try again after playback ends.'

export type ReviewData = {
  titleId: string
  timeline: Timeline
  timelineDigest: string
  evidence: string | null
  ranges: {
    episode: Snapshot
    requested: { start: number; end: number }
    first: number
    end: number
  }[]
}
export const timelineDigest = (t: Timeline) => digest(JSON.stringify(['combined-timeline-v1', t]))

/** The reviewed ranges and every unplayed part of the source, in source order. */
export function reviewParts(data: Pick<ReviewData, 'ranges'>, t: Timeline) {
  const ranges = data.ranges.map((r, i): CombinedReviewedRange => ({
    ordinal: i + 1,
    episodeId: r.episode.id,
    season: r.episode.season,
    number: r.episode.number,
    name: r.episode.name,
    requested: r.requested,
    effective: {
      start: frameClock(t, r.first),
      end: frameClock(t, r.end),
      firstFrame: r.first,
      endFrame: r.end,
    },
    duration: rangeDuration(t, r.first, r.end),
  }))
  // Every part of the file no episode plays, in source order: the head, each
  // gap between consecutive ranges (adjacent ranges have none) and the tail.
  const parts: CombinedPreview['excluded'] = [
    {
      kind: 'head',
      after: null,
      start: frameClock(t, 0),
      end: ranges[0].effective.start,
      firstFrame: 0,
      endFrame: ranges[0].effective.firstFrame,
    },
    ...ranges.slice(1).map((r, i) => ({
      kind: 'gap' as const,
      after: ranges[i].ordinal,
      start: ranges[i].effective.end,
      end: r.effective.start,
      firstFrame: ranges[i].effective.endFrame,
      endFrame: r.effective.firstFrame,
    })),
    {
      kind: 'tail',
      after: ranges.at(-1)!.ordinal,
      start: ranges.at(-1)!.effective.end,
      end: frameClock(t, t.video.frames),
      firstFrame: ranges.at(-1)!.effective.endFrame,
      endFrame: t.video.frames,
    },
  ]
  return { ranges, excluded: parts.filter((x) => x.endFrame > x.firstFrame) }
}

function reviewDto(store: Store, row: Row, data: ReviewData, t: Timeline): CombinedPreview {
  const title = store.one('SELECT id,name FROM titles WHERE id=?', data.titleId)!
  const { ranges, excluded } = reviewParts(data, t)
  const f = facts(store, row, t)
  return {
    id: row.id,
    digest: row.digest,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    title: { id: title.id, name: title.name },
    candidate: f,
    ranges,
    excluded,
    captions: { text: f.textCaptions, sidecars: f.sidecarCaptions, bitmap: f.bitmapCaptions },
    evidence: data.evidence,
  }
}

/**
 * Normalises operator source-clock ranges to exact decoded frames (shared by
 * registration and existing-file conversion): every range needs a whole frame
 * inside the file, consecutive ranges never overlap, every audio stream covers
 * them, and every boundary frame decodes at its exact time. Awaits probes, so
 * callers recheck their own state afterwards.
 */
export async function reviewRanges(
  store: Store,
  path: string,
  timeline: Timeline,
  requested: { start: number; end: number }[],
  episodes: Snapshot[],
  owner: MediaClaim,
) {
  // Effective frames: those whose source-clock time lies in each requested range.
  const ranges = requested.map((r, i) => {
    if (!(r.end > r.start)) fail(400, `Range ${i + 1} must end after it starts.`)
    const frames = effectiveFrames(timeline, r.start, r.end)
    if (frames.end > timeline.video.frames)
      fail(400, `Range ${i + 1} ends after the last frame of this file.`)
    if (frames.end <= frames.first) fail(400, `Range ${i + 1} contains no whole frame.`)
    return {
      episode: episodes[i],
      requested: { start: r.start, end: r.end },
      ...frames,
    }
  })
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i - 1].end > ranges[i].first)
      fail(
        400,
        `Ranges ${i} and ${i + 1} overlap or are out of order. Enter the ranges in source order; gaps between them are allowed.`,
      )
  // Every audio stream must cover every range completely (from the first
  // range's start to the last range's end; probing already proved it contiguous).
  for (const a of timeline.audio) {
    const startAt = (a.startPts * a.tbNum) / a.tbDen,
      endAt = (a.endPts * a.tbNum) / a.tbDen,
      frame = timeline.video.fpsDen / timeline.video.fpsNum
    if (
      startAt > frameAbsolute(timeline, ranges[0].first) + frame / 2 ||
      endAt < frameAbsolute(timeline, ranges.at(-1)!.end) - frame / 2
    )
      refuse('An audio stream does not cover every range.')
  }
  await verifyBoundaries(
    store,
    path,
    timeline,
    ranges.flatMap((r) => [r.first, r.end]),
    owner,
  )
  return ranges
}

/**
 * Reviews one registration. Writes only an expiring review row. Every check is
 * repeated after each await; the probe never runs under a transaction.
 */
export async function previewCombined(
  store: Store,
  fresh: () => Profile,
  input: unknown,
  now = Date.now(),
): Promise<CombinedPreview> {
  ensureSegmentSchema(store)
  const parsed = combinedPreviewSchema.safeParse(input)
  if (!parsed.success)
    return fail(
      400,
      `Check the episode ranges and try again: ${LIMITS.minRanges}–${LIMITS.maxRanges} ranges, each with an episode, a start and an end.`,
    )
  const proposal = parsed.data
  const check = () => {
    const profile = fresh()
    requireAdmin(store, profile)
    const candidate = staged(store, profile, 'candidate', proposal.candidateId)
    if (stagedPurpose(candidate) !== 'registration') fail(404, UNAVAILABLE)
    const identity = verifyCandidate(store, candidate)
    const target = targets(
      store,
      profile,
      proposal.titleId,
      proposal.ranges.map((r) => r.episodeId),
    )
    targetsUnwatched(
      store,
      target.episodes.map((e) => e.id),
      candidate.path,
    )
    return { profile, candidate, target, identity }
  }
  const first = check()
  // Held from before any probe until every probe has closed and the review is written.
  const scope = sourceScope(candidateSource(first.candidate, first.identity))
  return withMediaClaim(store, 'conversion', scope, async (claim) => {
    let state = check()
    const remote = () =>
      recheckNativePlayback(
        { paths: [state.candidate.path], episodeIds: state.target.episodes.map((e) => e.id) },
        combinedPlaying,
      )
    const beforeProbe = remote()
    if (beforeProbe) {
      await beforeProbe
      state = check()
      claim.check()
    }
    const stored = JSON.parse(state.candidate.data || '{}').timeline as Timeline | undefined
    const timeline = stored ?? (await probeTimeline(store, state.candidate.path, claim))
    if (!stored) state = check()
    const ranges = await reviewRanges(
      store,
      state.candidate.path,
      timeline,
      proposal.ranges,
      state.target.episodes,
      claim,
    )
    state = check()
    const beforeWrite = remote()
    if (beforeWrite) {
      await beforeWrite
      state = check()
    }
    return writeReview(store, state, proposal, timeline, ranges, claim, now)
  })
}

function writeReview(
  store: Store,
  state: { profile: Profile; candidate: Staged; target: { title: Row } },
  proposal: z.infer<typeof combinedPreviewSchema>,
  timeline: Timeline,
  ranges: Awaited<ReturnType<typeof reviewRanges>>,
  claim: MediaClaim,
  now: number,
): CombinedPreview {
  const { profile, candidate } = state
  const data: ReviewData = {
    titleId: state.target.title.id,
    timeline,
    timelineDigest: timelineDigest(timeline),
    evidence: proposal.evidence?.trim() || null,
    ranges: ranges.map((r) => ({
      episode: r.episode,
      requested: r.requested,
      first: r.first,
      end: r.end,
    })),
  }
  const previewId = id(),
    expiresAt = now + REVIEW_MS
  const reviewDigest = digest(
    JSON.stringify([
      'combined-episodes-v1',
      SEGMENT_CONTRACT,
      previewId,
      profile.id,
      profile.accountId,
      candidate.library_id,
      candidate.library_digest,
      candidate.path,
      candidate.device,
      candidate.inode,
      candidate.size,
      candidate.mtime,
      data.timelineDigest,
      data.titleId,
      data.ranges,
      data.evidence,
      expiresAt,
    ]),
  )
  store.transaction(() => {
    claim.check()
    prune(store, profile, now)
    // One pending review per profile; at most 50 pending server-wide.
    store.run(
      "DELETE FROM combined_episode_staging WHERE kind='preview' AND profile_id=? AND confirmed_at IS NULL",
      profile.id,
    )
    store.run(
      `DELETE FROM combined_episode_staging WHERE kind='preview' AND confirmed_at IS NULL AND id NOT IN
       (SELECT id FROM combined_episode_staging WHERE kind='preview' AND confirmed_at IS NULL ORDER BY created_at DESC LIMIT ?)`,
      LIMITS.pendingReviews - 1,
    )
    store.run(
      `INSERT INTO combined_episode_staging (id,kind,profile_id,account_id,library_id,library_digest,path,relative,device,inode,size,mtime,data,digest,created_at,expires_at)
       VALUES (?,'preview',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      profile.id,
      profile.accountId,
      candidate.library_id,
      candidate.library_digest,
      candidate.path,
      candidate.relative,
      candidate.device,
      candidate.inode,
      candidate.size,
      candidate.mtime,
      JSON.stringify(data),
      reviewDigest,
      now,
      expiresAt,
    )
  })
  return reviewDto(store, staged(store, profile, 'preview', previewId), data, timeline)
}

/** Discards the caller's own pending review. Never touches a confirmed one. */
export function cancelCombined(store: Store, fresh: () => Profile, previewId: string) {
  ensureSegmentSchema(store)
  const profile = fresh()
  requireAdmin(store, profile)
  if (!tokenPattern.test(previewId)) fail(404, UNAVAILABLE)
  store.run(
    "DELETE FROM combined_episode_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=? AND confirmed_at IS NULL",
    previewId,
    profile.id,
    profile.accountId,
  )
  return { ok: true as const }
}

export function receipt(
  store: Store,
  profile: Profile,
  set: Row,
  replayed: boolean,
): CombinedReceipt {
  const title = store.one('SELECT * FROM titles WHERE id=?', set.title_id)
  return {
    setId: set.id,
    fileId: set.file_id,
    replayed,
    at: set.at,
    title: title && visible(profile, title) ? { id: title.id, name: title.name } : null,
    segments: store
      .all(
        'SELECT id,ordinal,episode_id FROM episode_file_segments WHERE set_id=? ORDER BY ordinal',
        set.id,
      )
      .map((s) => ({ segmentId: s.id, ordinal: s.ordinal, episodeId: s.episode_id })),
    available: setValidity(store, set).ok,
  }
}

/**
 * Confirms one review. Fresh administrator and age access, the candidate's
 * library configuration, canonical path, exact identity and single link, the
 * absence of any provenance or claim, the series and every episode exactly as
 * reviewed, every profile's history of every chosen episode and open/pending
 * playback are all rechecked in this single transaction; any difference
 * refuses with no writes. A repeated confirmation of the same review returns
 * the original outcome (`replayed: true`) after current permission checks.
 */
export function confirmCombined(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now?: number,
): CombinedReceipt
export function confirmCombined(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now: number,
  checkPlayback: true,
): CombinedReceipt | Promise<CombinedReceipt>
export function confirmCombined(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now = Date.now(),
  checkPlayback = false,
): CombinedReceipt | Promise<CombinedReceipt> {
  ensureSegmentSchema(store)
  if (!tokenPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the ranges again.')
  const confirmation = combinedConfirmSchema.safeParse(input)
  if (!confirmation.success)
    fail(400, 'Confirm that these ranges, episodes and this file are correct.')
  // Read outside the write transaction only to name the source to protect;
  // everything is read again inside it. A confirmed, expired or mismatched
  // review needs no ownership: it replays or refuses exactly as before.
  const pending = (() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row = store.one(
      "SELECT * FROM combined_episode_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=? AND digest=? AND confirmed_at IS NULL AND expires_at>?",
      previewId,
      profile.id,
      profile.accountId,
      confirmation.data!.digest,
      now,
    )
    return row && stagedPurpose(row) === 'registration'
      ? { row, source: candidateSource(row, row as Identity) }
      : null
  })()
  const commit = (owner: { claim: MediaClaim; source: ClaimedSource } | null, involved = false) =>
    store.transaction(() => {
      const profile = fresh()
      requireAdmin(store, profile)
      const row =
        store.one(
          "SELECT * FROM combined_episode_staging WHERE id=? AND kind='preview' AND profile_id=? AND account_id=?",
          previewId,
          profile.id,
          profile.accountId,
        ) ?? fail(404, 'This review is unavailable. Review the ranges again.')
      // A conversion review (combined-conversion.ts) is confirmed only there.
      if (stagedPurpose(row) !== 'registration')
        fail(404, 'This review is unavailable. Review the ranges again.')
      if (row.digest !== confirmation.data!.digest)
        fail(409, 'This review does not match. Review the ranges again.')
      const data = JSON.parse(row.data) as ReviewData
      if (row.confirmed_at !== null) {
        const set = store.one('SELECT * FROM combined_episode_sets WHERE id=?', row.set_id)!
        const title = store.one('SELECT * FROM titles WHERE id=?', set.title_id)
        if (!title || !visible(profile, title)) fail(404, 'This review is unavailable.')
        return receipt(store, profile, set, true)
      }
      if (row.expires_at <= now) fail(409, 'This review expired. Review the ranges again.')
      const library = stagedLibrary(store, row)
      const identity = verifyCandidate(store, row)
      const target = targets(
        store,
        profile,
        data.titleId,
        data.ranges.map((r) => r.episode.id),
      )
      for (const [i, episode] of target.episodes.entries())
        if (JSON.stringify(episode) !== JSON.stringify(data.ranges[i].episode))
          fail(409, 'An episode changed since this review. Review the ranges again.')
      targetsUnwatched(
        store,
        target.episodes.map((e) => e.id),
        row.path,
      )
      if (involved) fail(409, combinedPlaying)
      const t = data.timeline
      if (timelineDigest(t) !== data.timelineDigest)
        fail(409, 'This review does not match. Review the ranges again.')
      const fileId = registrationFileId(row.path)
      if (store.one('SELECT 1 FROM files WHERE id=?', fileId)) fail(409, STATUS_TEXT.catalogued)
      // Ownership of this candidate, parent and physical identity, rechecked
      // under this write transaction's lock before anything is written.
      if (!owner) fail(409, LOST_SOURCE)
      requireClaimed(owner!.source, candidateSource(row, identity))
      owner!.claim.check()
      const sidecars = sidecarsSync(store, row.path, library)
      store.run(
        `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,NULL,?,?,?,?,1,'library',?)`,
        fileId,
        data.titleId,
        row.path,
        MIMES[extname(row.path).toLowerCase()] ?? 'video/mp4',
        t.duration,
        `${t.video.height}p`,
        library.id,
      )
      const setId = id()
      store.run(
        `INSERT INTO combined_episode_sets (id,file_id,title_id,library_id,library_digest,path,device,inode,size,mtime,timeline,timeline_digest,contract,actor_id,actor_account_id,preview_id,evidence,eligibility,at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        setId,
        fileId,
        data.titleId,
        library.id,
        row.library_digest,
        row.path,
        identity.device,
        identity.inode,
        identity.size,
        identity.mtime,
        JSON.stringify(t),
        data.timelineDigest,
        SEGMENT_CONTRACT,
        profile.id,
        profile.accountId,
        row.id,
        data.evidence,
        JSON.stringify({
          previouslyCatalogued: false,
          links: 1,
          episodesWatched: false,
          sidecars: sidecars.length,
          reviewedAt: row.created_at,
        }),
        now,
      )
      for (const [i, r] of data.ranges.entries())
        store.run(
          `INSERT INTO episode_file_segments (id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          id(),
          setId,
          i + 1,
          data.titleId,
          r.episode.id,
          r.first,
          r.end,
          r.requested.start,
          r.requested.end,
          JSON.stringify(r.episode),
        )
      // Exactly the reviewed ranges: 2–8, ordinals 1..n in source order, never
      // overlapping, each of a distinct episode.
      const rows = store.all(
        'SELECT * FROM episode_file_segments WHERE set_id=? ORDER BY ordinal',
        setId,
      )
      if (
        rows.length !== data.ranges.length ||
        rows.length < LIMITS.minRanges ||
        rows.length > LIMITS.maxRanges ||
        new Set(rows.map((r) => r.episode_id)).size !== rows.length ||
        rows.some(
          (r, i) =>
            r.ordinal !== i + 1 ||
            r.end_frame <= r.first_frame ||
            r.end_frame > t.video.frames ||
            (i > 0 && rows[i - 1].end_frame > r.first_frame),
        )
      )
        fail(409, 'This review does not match. Review the ranges again.')
      for (const sub of sidecars)
        store.run(
          'INSERT INTO subtitles VALUES (?,?,?,?,?)',
          digest(`${fileId}:${sub.path}`).slice(0, 32),
          fileId,
          sub.path,
          sub.language,
          sub.label,
        )
      store.run(
        'UPDATE combined_episode_staging SET confirmed_at=?,set_id=? WHERE id=?',
        now,
        setId,
        row.id,
      )
      return receipt(
        store,
        profile,
        store.one('SELECT * FROM combined_episode_sets WHERE id=?', setId)!,
        false,
      )
    })
  if (checkPlayback && pending && nativeVodSelected()) {
    const { row, source } = pending
    const data = JSON.parse(row.data) as ReviewData
    return withNativePlaybackClaim(
      store,
      source,
      {
        paths: [row.path],
        episodeIds: data.ranges.map((r) => r.episode.id),
      },
      combinedPlaying,
      (owner, involved) => {
        now = Math.max(now, Date.now())
        return commit(owner, involved)
      },
    )
  }
  return withSourceClaimSync(store, pending?.source ?? null, commit)
}

/** Read-only registrations of one title for administrators, with current availability. */
export function combinedRegistrations(
  store: Store,
  profile: Profile,
  titleId: string,
): CombinedTitleRegistrations {
  ensureSegmentSchema(store)
  requireAdmin(store, profile)
  const title = store.one('SELECT * FROM titles WHERE id=?', titleId)
  if (!title || !visible(profile, title)) fail(404, 'This title is not available.')
  return {
    titleId: title!.id,
    titleName: title!.name,
    kind: title!.kind,
    registrations: store
      .all(
        'SELECT c.*,p.name actor_name FROM combined_episode_sets c LEFT JOIN profiles p ON p.id=c.actor_id WHERE c.title_id=? ORDER BY c.at,c.rowid',
        titleId,
      )
      .map((set) => {
        const t = parseTimeline(set.timeline),
          validity = setValidity(store, set)
        const library = resolveLibraries(store).libraries.find((l) => l.id === set.library_id)
        return {
          setId: set.id,
          fileId: set.file_id,
          available: validity.ok,
          unavailable: validity.ok ? null : validity.reason,
          at: set.at,
          actorName: set.actor_name ?? null,
          name: library?.physical ? relative(library.physical, set.path) : basename(set.path),
          sourceDuration: t.duration,
          evidence: set.evidence ?? null,
          conversion: conversionSummary(store, profile, set.id),
          segments: store
            .all('SELECT * FROM episode_file_segments WHERE set_id=? ORDER BY ordinal', set.id)
            .map((s) => {
              const ep = store.one(
                'SELECT season,number,name FROM episodes WHERE id=?',
                s.episode_id,
              )!
              return {
                segmentId: s.id,
                ordinal: s.ordinal,
                episodeId: s.episode_id,
                season: ep.season,
                number: ep.number,
                name: ep.name,
                start: frameClock(t, s.first_frame),
                end: frameClock(t, s.end_frame),
                duration: rangeDuration(t, s.first_frame, s.end_frame),
              }
            }),
        }
      }),
  }
}

// -------------------------------------------------------------------- route

/**
 * HTTP adapter, same contract as `routeFileBindings`. `path` is the API path
 * without `/api/`. Returns null outside `manage/combined-episodes`.
 *
 *   GET  manage/combined-episodes/libraries                 -> { libraries }
 *   GET  manage/combined-episodes/directories/:token[?cursor=] -> CombinedDirectoryPage
 *   GET  manage/combined-episodes/candidates/:token          -> CombinedCandidateFacts
 *   GET  manage/combined-episodes/titles/:titleId            -> CombinedTitleRegistrations
 *   POST manage/combined-episodes/previews                   -> CombinedPreview (201)
 *   POST manage/combined-episodes/previews/:id/cancel        -> { ok }
 *   POST manage/combined-episodes/previews/:id/confirm       -> CombinedReceipt
 *   GET  manage/combined-episodes/conversions/:token          -> CombinedConversionFacts
 *   POST manage/combined-episodes/conversions                 -> CombinedConversionPreview (201)
 *   POST manage/combined-episodes/conversions/:id/cancel      -> { ok }
 *   POST manage/combined-episodes/conversions/:id/confirm     -> CombinedConversionReceipt
 */
export async function routeCombinedEpisodes(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, method, path, query, parse } = context
  const base = 'manage/combined-episodes'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  let parts: string[]
  try {
    parts = path.slice(base.length).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return fail(404, 'Unknown combined episode endpoint.')
  }
  if (parts.some((p) => p.length > 100)) fail(404, 'Unknown combined episode endpoint.')
  if (parts[0] === 'conversions') {
    // Reviewed conversion of an already catalogued whole file (combined-conversion.ts).
    if (method === 'GET' && parts.length === 2)
      return { status: 200, body: await conversionCandidate(store, fresh, parts[1]) }
    if (method === 'POST' && parts.length === 1) {
      const input = await parse(combinedPreviewSchema)
      return { status: 201, body: await previewConversion(store, fresh, input) }
    }
    if (method === 'POST' && parts.length === 3 && parts[2] === 'confirm') {
      const input = await parse(combinedConfirmSchema)
      return {
        status: 200,
        body: await confirmConversion(store, fresh, parts[1], input, Date.now(), true),
      }
    }
    if (method === 'POST' && parts.length === 3 && parts[2] === 'cancel') {
      await parse(combinedCancelSchema)
      return { status: 200, body: cancelCombined(store, fresh, parts[1]) }
    }
    return fail(404, 'Unknown combined episode endpoint.')
  }
  if (method === 'GET') {
    if (parts.length === 1 && parts[0] === 'libraries')
      return { status: 200, body: combinedLibraries(store, current) }
    if (parts.length === 2 && parts[0] === 'directories')
      return {
        status: 200,
        body: combinedDirectory(store, current, parts[1], query.get('cursor')),
      }
    if (parts.length === 2 && parts[0] === 'candidates')
      return { status: 200, body: await combinedCandidate(store, fresh, parts[1]) }
    if (parts.length === 2 && parts[0] === 'titles')
      return { status: 200, body: combinedRegistrations(store, current, parts[1]) }
  }
  if (method === 'POST') {
    if (parts.length === 1 && parts[0] === 'previews') {
      const input = await parse(combinedPreviewSchema)
      return { status: 201, body: await previewCombined(store, fresh, input) }
    }
    if (parts.length === 3 && parts[0] === 'previews' && parts[2] === 'confirm') {
      const input = await parse(combinedConfirmSchema)
      return {
        status: 200,
        body: await confirmCombined(store, fresh, parts[1], input, Date.now(), true),
      }
    }
    if (parts.length === 3 && parts[0] === 'previews' && parts[2] === 'cancel') {
      await parse(combinedCancelSchema)
      return { status: 200, body: cancelCombined(store, fresh, parts[1]) }
    }
  }
  return fail(404, 'Unknown combined episode endpoint.')
}
