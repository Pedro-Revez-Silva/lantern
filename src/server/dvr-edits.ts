// Reviewed, frame-accurate recording trims.
//
// A trim never edits its source. The worker rebuilds the authorised captured
// HLS privately from content-addressed archive assets (decrypting AES-128 in
// process; keys and provider URLs never reach FFmpeg), re-encodes exactly the
// reviewed decoded-frame range and publishes the result atomically as a NEW
// ordinary terminal recording with its own dvr_tracks/dvr_fragments in the
// same RecordingStorage. A side table links the copy to its source. Existing
// archive playback, per-profile progress, quality caps, quotas, checksummed
// backups and archive inspection/recovery therefore cover trimmed copies
// without special cases. See docs/dvr-edits.md.
import { spawn } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { constants, existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  activeDvrEditStates,
  dvrEditLimits,
  formatEditTime,
  type DvrEditJob,
  type DvrEditPhase,
  type DvrEditPreview,
  type DvrEditState,
  type DvrEditStatus,
  type DvrEditTrack,
} from '../lib/dvr-edits.ts'
import { Store, id, digest, fail, HttpError, type Row, type StoreOptions } from './store.ts'
import { recordingStorage, type RecordingStorage, type HeldRecordingAsset } from './dvr-storage.ts'
import { acquireMediaClaim, withMediaClaim, type MediaClaim } from './media-claims.ts'
import { recordingMediaScope } from './archive-claims.ts'
import { recordingMediaState } from './recording-media.ts'
import { attributes, hlsParts } from './dvr-hls.ts'
import { recordingClassification } from './tv-guide.ts'
import { inside, mediaRoots } from './media-paths.ts'
import {
  archiveMasterAttrs,
  canManageRecording,
  formatArchiveAttrs,
  recordingAllowed,
  recordingOwnerProfile,
} from './dvr.ts'

/**
 * Optional runtime settings. The parent may add these to StoreOptions; until
 * then they are read through this typed extension so the module stands alone.
 */
export type DvrEditOptions = {
  /** Private disk-backed work directory (default `.data/recording-edit-work`). */
  recordingEditsRoot?: string
  /** Largest reconstructed source window per trim (default 8 GiB). */
  recordingEditsSourceBytes?: number
}
const options = (store: Store) => store.options as StoreOptions & DvrEditOptions

const VERSION = 'lantern-trim-v1'
const LEASE_MS = 30000
const HEARTBEAT_MS = 5000
const SEGMENT_SECONDS = 4
const SUBTITLE_WINDOW_SECONDS = 300
const MAX_ASSET = 24 * 1048576
const MAX_WIDTH = 3840,
  MAX_HEIGHT = 2160
const VIDEO_FORMATS = 'mpegts,mov,mp4,m4a,3gp,3g2,mj2'
const AUDIO_CODECS = new Set(['aac', 'mp3', 'mp2', 'ac3', 'eac3'])

// ------------------------------------------------------------------ schema

const ready = new WeakSet<Store>()
/** Idempotent; every exported entry point calls it. The parent may call it at startup. */
export function ensureDvrEditSchema(store: Store) {
  if (ready.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS dvr_edit_jobs (
      id TEXT PRIMARY KEY,source_id TEXT NOT NULL REFERENCES dvr_recordings(id),
      requester_id TEXT NOT NULL REFERENCES profiles(id),
      requested_start REAL NOT NULL,requested_end REAL NOT NULL,start_time REAL NOT NULL,end_time REAL NOT NULL,
      source_revision TEXT NOT NULL,confirmation TEXT NOT NULL,copy_title TEXT NOT NULL,
      state TEXT NOT NULL,phase TEXT NOT NULL DEFAULT 'waiting',progress REAL NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',attempts INTEGER NOT NULL DEFAULT 0,retryable INTEGER NOT NULL DEFAULT 1,
      frames INTEGER,lease_owner TEXT,lease_until INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,
      copy_id TEXT REFERENCES dvr_recordings(id),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dvr_edit_jobs_due ON dvr_edit_jobs(state,next_at);
    CREATE INDEX IF NOT EXISTS dvr_edit_jobs_source ON dvr_edit_jobs(source_id,created_at);
    CREATE TABLE IF NOT EXISTS dvr_edit_links (
      recording_id TEXT PRIMARY KEY REFERENCES dvr_recordings(id),
      source_id TEXT NOT NULL REFERENCES dvr_recordings(id),job_id TEXT NOT NULL REFERENCES dvr_edit_jobs(id),
      start_time REAL NOT NULL,end_time REAL NOT NULL,frames INTEGER NOT NULL,
      source_revision TEXT NOT NULL,range_key TEXT NOT NULL,provenance TEXT NOT NULL,created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS dvr_edit_links_source ON dvr_edit_links(source_id,range_key);
  `)
  ready.add(store)
}

// ------------------------------------------------------------ permissions

const terminalWithMedia = ['complete', 'partial', 'cancelled']
function sourceRow(store: Store, recording: string) {
  const r = store.one('SELECT * FROM dvr_recordings WHERE id=?', recording)
  if (!r) return fail(404, 'Recording unavailable.')
  r.age_rating = recordingClassification(store, r)
  return r
}
/** Fresh profile row with the account ceiling, or a readable refusal. */
function freshProfile(store: Store, profileId: string): Profile {
  return recordingOwnerProfile(store, profileId)
}
type Problem = { status: number; message: string } | null
/** Why `p` may not trim `r` right now, or null when it may. Synchronous and cheap. */
function trimProblem(store: Store, p: Profile, r: Row): Problem {
  const no = (status: number, message: string) => ({ status, message })
  if (!store.options.recordingsRoot)
    return no(409, 'An administrator must configure recording storage first.')
  if (p.accountId === 'demo-household') return no(403, 'Demo profiles cannot create recordings.')
  if (!canManageRecording(store, p, r))
    return no(
      403,
      'Only the recording owner, its household manager or a server administrator can trim this recording.',
    )
  if (!recordingAllowed(p, r))
    return no(403, 'This recording is unavailable under your content limits.')
  if (!p.canRecord) return no(403, 'Recording is disabled for this profile or household.')
  try {
    recordingOwnerProfile(store, r.profile_id)
  } catch (e) {
    return no(403, (e as Error).message)
  }
  // Hidden/purged media is never copied into a new available recording.
  if (recordingMediaState(store.db, r.id) !== 'available')
    return no(409, 'This recording’s media is unavailable now.')
  if (!terminalWithMedia.includes(r.state) || r.lease_owner)
    return no(409, 'Wait until this recording has finished before trimming it.')
  if (r.ends_at > Date.now())
    return no(409, 'This recording can still resume its window. Trim it after the window ends.')
  if (!r.master) return no(409, 'This recording has no captured media.')
  if (
    store.one(
      'SELECT t.id FROM dvr_tracks t WHERE t.recording_id=? AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id) LIMIT 1',
      r.id,
    ) ||
    !store.one(
      'SELECT f.id FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? LIMIT 1',
      r.id,
    )
  )
    return no(409, 'Some tracks of this recording have no captured media.')
  return null
}
function requireTrim(store: Store, p: Profile, r: Row) {
  const problem = trimProblem(store, p, r)
  if (problem) fail(problem.status, problem.message)
}
/** Binds media content, state, classification and metadata of the source. */
function sourceRevision(store: Store, r: Row) {
  const tracks = store.all(
    'SELECT id,track_index,kind,attributes FROM dvr_tracks WHERE recording_id=? ORDER BY track_index',
    r.id,
  )
  const fragments = store.all(
    'SELECT f.id,f.track_id,f.run_id,f.asset,f.duration,f.starts_at,f.discontinuity,f.init_asset,f.key_asset,f.iv FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=? ORDER BY t.track_index,f.created_at,f.rowid',
    r.id,
  )
  return digest(
    JSON.stringify([
      r.id,
      r.profile_id,
      r.channel_id,
      r.state,
      r.master,
      r.age_rating,
      r.ends_at,
      r.lease_owner,
      r.title,
      r.description,
      tracks,
      fragments,
    ]),
  )
}
const permissionSnapshot = (store: Store, p: Profile, r: Row) => [
  p.id,
  p.accountId,
  p.ageLimit,
  p.canRecord,
  p.isManager,
  canManageRecording(store, p, r),
  recordingAllowed(p, r),
  r.profile_id,
]

// ------------------------------------------------------------- processes

type RunOptions = {
  signal?: AbortSignal
  timeout: number
  maxOutput?: number
  onLine?: (line: string) => void
}
/**
 * FFmpeg/FFprobe with a minimal environment (no process credentials), local
 * file protocol only and explicit demuxers. Inputs are private scratch files.
 */
function tool(program: 'ffmpeg' | 'ffprobe', args: string[], o: RunOptions) {
  return new Promise<string>((done, reject) => {
    if (o.signal?.aborted) return reject(new HttpError(499, 'The trim was cancelled.'))
    const child = spawn(program, ['-hide_banner', '-v', 'error', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' },
    })
    let output = '',
      pending = '',
      errors = '',
      failure: HttpError | null = null,
      settled = false
    const timer = setTimeout(() => {
      failure ??= new HttpError(503, 'The recording encoder took too long.')
      child.kill('SIGKILL')
    }, o.timeout)
    const abort = () => {
      failure ??= new HttpError(499, 'The trim was cancelled.')
      child.kill('SIGKILL')
    }
    o.signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (data: Buffer) => {
      const text = data.toString()
      if (o.onLine) {
        pending += text
        const lines = pending.split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) o.onLine(line)
        if (pending.length > 65536) pending = ''
        return
      }
      output += text
      if (output.length > (o.maxOutput ?? 4e6)) {
        failure ??= new HttpError(503, 'The media inspection output is too large.')
        child.kill('SIGKILL')
      }
    })
    child.stderr.on('data', (data: Buffer) => {
      if (errors.length < 4000) errors += data.toString()
    })
    child.on('error', () => {
      failure ??= new HttpError(503, `${program === 'ffmpeg' ? 'FFmpeg' : 'FFprobe'} is required.`)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', abort)
      if (pending && o.onLine) o.onLine(pending)
      if (failure) reject(failure)
      else if (code)
        reject(
          Object.assign(new HttpError(503, 'The recording encoder could not process this range.'), {
            detail: errors.slice(0, 1000),
          }),
        )
      else done(output)
    })
  })
}
const probeArgs = (format: string, path: string) => [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  VIDEO_FORMATS,
  '-f',
  format,
  '-i',
  path,
]
type Stream = Row & { index: number; codec_type: string }
async function probeStreams(file: Piece, signal?: AbortSignal) {
  const out = await tool(
    'ffprobe',
    [
      '-show_entries',
      'stream=index,codec_type,codec_name,profile,pix_fmt,width,height,field_order,color_transfer,color_primaries,avg_frame_rate,r_frame_rate,channels,sample_rate,closed_captions,time_base,start_pts,start_time,duration:stream_tags=language:format=start_time,duration',
      '-of',
      'json',
      ...probeArgs(file.format, file.path),
    ],
    { signal, timeout: 60000 },
  )
  const parsed = JSON.parse(out)
  return {
    streams: (parsed.streams ?? []) as Stream[],
    start: Number(parsed.format?.start_time),
    duration: Number(parsed.format?.duration),
  }
}
type Frame = { pts: number; key: boolean }
async function probeFrames(file: Piece, signal?: AbortSignal): Promise<Frame[]> {
  const frames: Frame[] = []
  await tool(
    'ffprobe',
    [
      '-select_streams',
      'v:0',
      '-show_entries',
      'frame=best_effort_timestamp,key_frame',
      '-of',
      'csv=p=0',
      ...probeArgs(file.format, file.path),
    ],
    {
      signal,
      timeout: 120000,
      onLine: (line) => {
        // ffprobe prints key_frame before best_effort_timestamp in csv.
        const [key, pts] = line.trim().split(',')
        if (pts !== undefined && /^-?\d+$/.test(pts) && frames.length < 200000)
          frames.push({ pts: Number(pts), key: key === '1' })
      },
    },
  )
  return frames.sort((a, b) => a.pts - b.pts)
}
/** Demux-only count of video packets with pts in [from, to) (stream time base). */
async function countPackets(file: Piece, from: number, to: number, signal?: AbortSignal) {
  let count = 0
  await tool(
    'ffprobe',
    [
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=pts',
      '-of',
      'csv=p=0',
      ...probeArgs(file.format, file.path),
    ],
    {
      signal,
      timeout: 600000,
      onLine: (line) => {
        const field = line.split(',')[0].trim(),
          pts = Number(field)
        if (/^-?\d+$/.test(field) && pts >= from && pts < to) count++
      },
    },
  )
  return count
}
const rational = (value: unknown) => {
  const m = /^(\d+)\/(\d+)$/.exec(String(value ?? ''))
  return m && Number(m[2]) ? Number(m[1]) / Number(m[2]) : NaN
}

// ---------------------------------------------------------------- scratch

type Scratch = { path: string; release: () => Promise<void> }
const activeScratch = new WeakMap<Store, Set<string>>()
function scratchRoot(store: Store) {
  const root = resolve(options(store).recordingEditsRoot || '.data/recording-edit-work')
  const physical = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path))
  const protectedRoots = [
    store.options.recordingsRoot,
    store.options.playbackCacheRoot || '.data/playback-cache',
    store.options.iptvCacheRoot || '.data/iptv-cache',
    store.options.downloadRoot,
    ...mediaRoots(store),
  ].filter((v): v is string => !!v)
  const actual = physical(root)
  for (const path of protectedRoots) {
    const other = physical(resolve(path))
    if (inside(other, actual) || inside(actual, other))
      fail(503, 'The trim work directory must be separate from recordings, media and caches.')
  }
  return root
}
function scratchMarker(store: Store) {
  const archive = store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value
  if (typeof archive !== 'string' || !/^[a-f0-9]{32}$/.test(archive))
    fail(503, 'Recording archive ownership is unavailable. Check recording storage first.')
  return JSON.stringify({ format: 'lantern-recording-edits-v1', archive }) + '\n'
}
async function ownedScratchRoot(store: Store, root: string) {
  let marker
  try {
    const info = await lstat(root)
    if (!info.isDirectory() || info.isSymbolicLink()) return false
    marker = await open(join(root, '.owner'), constants.O_RDONLY | constants.O_NOFOLLOW)
    const owner = await marker.stat()
    return (
      owner.isFile() &&
      owner.size <= 512 &&
      (await marker.readFile('utf8')) === scratchMarker(store)
    )
  } catch {
    return false
  } finally {
    await marker?.close()
  }
}
async function scratchBase(store: Store) {
  const root = scratchRoot(store)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink())
    fail(503, 'The trim work directory must be a real directory.')
  const marker = scratchMarker(store),
    owner = join(root, '.owner'),
    names = await readdir(root)
  if (!names.includes('.owner')) {
    if (names.length) fail(503, 'Choose an empty directory for trim work.')
    await writeFile(owner, marker, { mode: 0o600, flag: 'wx' })
  } else if (!(await ownedScratchRoot(store, root)))
    fail(503, 'The trim work directory belongs to something else.')
  return root
}
const scratchName = /^(job|preview)-[a-f0-9]{32}-[a-f0-9]{32}$/
async function makeScratch(store: Store, kind: 'job' | 'preview', owner: string, token: string) {
  const root = await scratchBase(store),
    name = `${kind}-${owner}-${token}`,
    path = join(root, name)
  await mkdir(path, { mode: 0o700 })
  let set = activeScratch.get(store)
  if (!set) activeScratch.set(store, (set = new Set()))
  set.add(name)
  return {
    path,
    release: async () => {
      set!.delete(name)
      await rm(path, { recursive: true, force: true })
    },
  } satisfies Scratch
}
/** Removes only Lantern-named work directories that no live task in this process owns. */
async function sweepScratch(store: Store) {
  let root: string
  try {
    root = scratchRoot(store)
    if (!(await ownedScratchRoot(store, root))) return
  } catch {
    return
  }
  const live = activeScratch.get(store) ?? new Set()
  for (const name of await readdir(root)) {
    if (!scratchName.test(name) || live.has(name)) continue
    const info = await lstat(join(root, name))
    if (info.isDirectory() && !info.isSymbolicLink())
      await rm(join(root, name), { recursive: true, force: true })
  }
}
async function freeBytes(path: string) {
  const s = await statfs(path)
  return s.bavail * s.bsize
}

// --------------------------------------------------------- reconstruction

type Track = {
  row: Row
  attrs: Record<string, string>
  kind: 'video' | 'audio' | 'subtitle'
  fragments: Row[]
  sections: Row[][]
}
type Piece = { path: string; format: 'mpegts' | 'mov'; bytes: number }
function tracksOf(store: Store, recording: string): Track[] {
  return store
    .all('SELECT * FROM dvr_tracks WHERE recording_id=? ORDER BY track_index', recording)
    .map((row) => {
      const fragments = store.all(
        'SELECT * FROM dvr_fragments WHERE track_id=? ORDER BY created_at,rowid',
        row.id,
      )
      const sections: Row[][] = []
      let previous: string | null = null
      for (const f of fragments) {
        if (
          !sections.length ||
          ((f.discontinuity || previous !== f.run_id) && sections.at(-1)!.length)
        )
          sections.push([])
        sections.at(-1)!.push(f)
        previous = f.run_id
      }
      return { row, attrs: JSON.parse(row.attributes), kind: row.kind, fragments, sections }
    })
}
async function fragmentBytes(storage: RecordingStorage, f: Row) {
  let data = await storage.get(f.asset)
  if (f.key_asset) {
    const key = await storage.get(f.key_asset)
    if (key.length !== 16 || !/^0x[\da-fA-F]{1,32}$/.test(f.iv ?? ''))
      fail(422, 'A recording key in this archive is invalid.')
    try {
      const decipher = createDecipheriv(
        'aes-128-cbc',
        key,
        Buffer.from(f.iv.slice(2).padStart(32, '0'), 'hex'),
      )
      data = Buffer.concat([decipher.update(data), decipher.final()])
    } catch {
      fail(422, 'An encrypted recording fragment could not be decrypted.')
    }
  }
  return data
}
const containerOf = (data: Buffer): 'mpegts' | 'mov' | 'webvtt' | null => {
  if (data[0] === 0x47 && (data.length < 189 || data[188] === 0x47)) return 'mpegts'
  if (/^(ftyp|styp|moof|moov|sidx)$/.test(data.subarray(4, 8).toString('latin1'))) return 'mov'
  const text = data.subarray(0, 16).toString('utf8').replace(/^﻿/, '')
  if (/^WEBVTT(\s|$)/.test(text)) return 'webvtt'
  return null
}
/** Concatenates decrypted fragments (one init map for fMP4) into one private file. */
async function writePiece(
  storage: RecordingStorage,
  fragments: Row[],
  path: string,
  budget: { left: number },
  signal?: AbortSignal,
): Promise<Piece> {
  const file = await open(path, 'wx', 0o600)
  let format: Piece['format'] | null = null,
    bytes = 0,
    init: string | null | undefined
  try {
    for (const f of fragments) {
      if (signal?.aborted) fail(499, 'The trim was cancelled.')
      if (init !== undefined && (f.init_asset ?? null) !== init)
        fail(422, 'This recording changes its initialization data without a capture break.')
      const data = await fragmentBytes(storage, f)
      const kind = containerOf(data)
      if (kind !== 'mpegts' && kind !== 'mov')
        fail(
          422,
          'This recording uses a media container that trimming does not support (packed audio or an unknown format).',
        )
      if (format && kind !== format) fail(422, 'This recording mixes media containers in a track.')
      format = kind as Piece['format']
      if (init === undefined) {
        init = f.init_asset ?? null
        if (init) {
          const map = await storage.get(init)
          await file.write(map)
          bytes += map.length
        }
      }
      if (kind === 'mov' && !init && !/^(ftyp|moov)$/.test(data.subarray(4, 8).toString('latin1')))
        fail(422, 'A fragmented MP4 recording track has no initialization data.')
      budget.left -= data.length
      if (budget.left < 0)
        fail(413, 'This range needs more temporary space than Lantern allows for one trim.')
      await file.write(data)
      bytes += data.length
    }
    await file.sync()
  } finally {
    await file.close()
  }
  if (!format) fail(422, 'This range has no media.')
  return { path, format: format!, bytes }
}

// ------------------------------------------------------------ WebVTT text

type Cue = { id: string; start: number; end: number; settings: string; text: string }
const vttTime = (value: string) => {
  const m = /^(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})$/.exec(value)
  if (!m) return NaN
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000
}
const formatVtt = (seconds: number) => {
  const ms = Math.max(0, Math.round(seconds * 1000))
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}
/** Parses one HLS WebVTT segment into media-timeline cues (seconds). */
export function parseSegmentVtt(raw: string) {
  const text = raw.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  if (!/^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/.test(text))
    fail(422, 'Only WebVTT text subtitles can be kept in a trimmed copy.')
  const blocks = text.split(/\n{2,}/)
  const header = blocks.shift()!.split('\n')
  let mpegts = 0,
    local = 0
  const map = header.find((l) => l.startsWith('X-TIMESTAMP-MAP='))
  if (map) {
    const ts = /MPEGTS:(\d+)/.exec(map),
      lt = /LOCAL:([\d:.]+)/.exec(map)
    if (!ts || !lt || !Number.isFinite(vttTime(lt[1])))
      fail(422, 'A subtitle segment has an invalid timestamp map.')
    mpegts = Number(ts![1])
    local = vttTime(lt![1])
  }
  const offset = mpegts / 90000 - local
  const styles: string[] = [],
    cues: Cue[] = []
  for (const block of blocks) {
    const lines = block.split('\n').filter((l, i, all) => i < all.length - 1 || l !== '')
    if (!lines.length || !lines.join('').trim()) continue
    if (/^NOTE(\s|$)/.test(lines[0])) continue
    if (/^(STYLE|REGION)(\s|$)/.test(lines[0])) {
      styles.push(lines.join('\n'))
      continue
    }
    const timing = lines[0].includes('-->') ? 0 : 1
    const m = /^(\S+)[ \t]+-->[ \t]+(\S+)(.*)$/.exec(lines[timing] ?? '')
    if (!m) fail(422, 'A subtitle segment contains an invalid cue.')
    const start = vttTime(m![1]),
      end = vttTime(m![2])
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start)
      fail(422, 'A subtitle segment contains an invalid cue time.')
    cues.push({
      id: timing ? lines[0] : '',
      start: start + offset,
      end: end + offset,
      settings: m![3].trim(),
      text: lines.slice(timing + 1).join('\n'),
    })
  }
  return { styles, cues }
}

// ---------------------------------------------------------------- planning

type Boundary = { pts: number; time: number; frame: number }
type Plan = {
  source: Row
  revision: string
  section: number
  sectionOffset: number
  basePts: number
  timeBase: number
  frameDuration: number
  fps: number
  start: Boundary
  end: Boundary & { endOfRecording: boolean }
  startCut: number
  endCut: number
  duration: number
  video: { track: Track; stream: Stream; width: number; height: number; muxedAudio: Stream | null }
  audio: { track: Track; stream: Stream }[]
  subtitles: Track[]
  omitted: { track: Track; action: 'omit-duplicate' | 'omit-rung' }[]
  windows: Map<Track, Row[]>
  sourceBytes: number
  estimatedBytes: number
  copyTitle: string
  tracks: DvrEditTrack[]
  notes: string[]
  confirmation: string
  rangeKey: string
  wallStart: number | null
}
const cumulative = (fragments: Row[]) => {
  const out = [0]
  for (const f of fragments) out.push(out.at(-1)! + f.duration)
  return out
}
const declaredHeight = (attrs: Record<string, string>) =>
  Number(/^\d+x(\d+)$/.exec(attrs.RESOLUTION ?? '')?.[1] ?? 0)
const trackName = (t: Track, index: number) =>
  t.attrs.NAME ||
  (t.kind === 'video'
    ? declaredHeight(t.attrs)
      ? `${declaredHeight(t.attrs)}p video`
      : /avc1|hvc1|hev1|mp4v/.test(t.attrs.CODECS ?? '') || !t.attrs.CODECS
        ? 'Video'
        : 'Audio-only version'
    : `${t.kind === 'audio' ? 'Audio' : 'Subtitles'} ${index + 1}`)

/**
 * Full analysis shared by preview, confirmation and the worker. Every check
 * here is repeated before publication; nothing is written to the archive.
 */
async function analyse(
  store: Store,
  p: Profile,
  recording: string,
  requested: { start: number; end: number },
  scratch: string,
  signal?: AbortSignal,
): Promise<Plan> {
  ensureDvrEditSchema(store)
  requireTrim(store, p, sourceRow(store, recording))
  return withMediaClaim(store, 'trim', [recordingMediaScope(recording)], async (claim) => {
    const plan = await analyseClaimed(
      store,
      p,
      recording,
      requested,
      scratch,
      AbortSignal.any([...(signal ? [signal] : []), claim.signal]),
    )
    claim.check()
    return plan
  })
}
async function analyseClaimed(
  store: Store,
  p: Profile,
  recording: string,
  requested: { start: number; end: number },
  scratch: string,
  signal?: AbortSignal,
): Promise<Plan> {
  ensureDvrEditSchema(store)
  const source = sourceRow(store, recording)
  requireTrim(store, p, source)
  const revision = sourceRevision(store, source)
  if (
    !Number.isFinite(requested.start) ||
    !Number.isFinite(requested.end) ||
    requested.start < 0 ||
    requested.end <= requested.start
  )
    fail(400, 'Choose a start before the end.')
  const storage = recordingStorage(store),
    tracks = tracksOf(store, recording)
  let pieceIndex = 0
  const budget = { left: options(store).recordingEditsSourceBytes ?? 8 * 1024 ** 3 }
  const piece = (fragments: Row[]) =>
    writePiece(storage, fragments, join(scratch, `probe-${pieceIndex++}.bin`), budget, signal)

  // ---- classify tracks
  const variants = tracks.filter((t) => t.kind === 'video'),
    renditions = tracks.filter((t) => t.kind === 'audio'),
    subtitles = tracks.filter((t) => t.kind === 'subtitle')
  const probed = new Map<Track, Awaited<ReturnType<typeof probeStreams>>>()
  for (const t of [...variants, ...renditions])
    probed.set(t, await probeStreams(await piece(t.fragments.slice(0, 1)), signal))
  const withVideo = variants.filter((t) =>
    probed.get(t)!.streams.some((s) => s.codec_type === 'video'),
  )
  if (!withVideo.length) fail(422, 'This recording has no video track to trim.')
  const omitted: Plan['omitted'] = []
  for (const t of variants)
    if (!withVideo.includes(t)) {
      // Audio-only fallback variants are kept only as exact duplicates of a rendition.
      const same = renditions.find(
        (r) =>
          r.fragments.length === t.fragments.length &&
          r.fragments.every((f, i) => f.asset === t.fragments[i].asset),
      )
      if (!same)
        fail(
          422,
          'This recording has an audio-only variant that is not one of its audio tracks, so a copy could lose audio.',
        )
      omitted.push({ track: t, action: 'omit-duplicate' })
    }
  const top = [...withVideo].sort(
    (a, b) =>
      declaredHeight(b.attrs) - declaredHeight(a.attrs) ||
      (probed.get(b)!.streams.find((s) => s.codec_type === 'video')!.height ?? 0) -
        (probed.get(a)!.streams.find((s) => s.codec_type === 'video')!.height ?? 0) ||
      Number(b.attrs.BANDWIDTH ?? 0) - Number(a.attrs.BANDWIDTH ?? 0),
  )[0]
  const streams = probed.get(top)!.streams,
    video = streams.find((s) => s.codec_type === 'video')!,
    muxed = streams.filter((s) => s.codec_type === 'audio')
  const audioLayout = (t: Track) =>
    JSON.stringify(
      probed
        .get(t)!
        .streams.filter((s) => s.codec_type === 'audio')
        .map((s) => [s.codec_name, s.channels, s.tags?.language ?? null]),
    )
  for (const t of withVideo)
    if (t !== top) {
      if (audioLayout(t) !== audioLayout(top))
        fail(
          422,
          'Lower-quality versions of this recording carry different audio, so they cannot be merged into one copy.',
        )
      if (t.attrs.AUDIO !== top.attrs.AUDIO || t.attrs.SUBTITLES !== top.attrs.SUBTITLES)
        fail(422, 'Versions of this recording use different audio or subtitle groups.')
      omitted.push({ track: t, action: 'omit-rung' })
    }
  // ---- supported characteristics (fail readably before any work)
  if (video.codec_name !== 'h264')
    fail(
      422,
      `Trimming supports H.264 video; this recording uses ${video.codec_name ?? 'an unknown codec'}.`,
    )
  if (video.pix_fmt !== 'yuv420p' && video.pix_fmt !== 'yuvj420p')
    fail(422, 'Trimming supports 8-bit 4:2:0 SDR video only.')
  if (
    ['smpte2084', 'arib-std-b67'].includes(video.color_transfer) ||
    ['PQ', 'HLG'].includes(top.attrs['VIDEO-RANGE'] ?? '')
  )
    fail(422, 'HDR recordings cannot be trimmed yet; the original is unchanged.')
  if (['tt', 'bb', 'tb', 'bt'].includes(video.field_order))
    fail(422, 'Interlaced recordings cannot be trimmed yet; the original is unchanged.')
  if (
    Number(video.closed_captions) ||
    (top.attrs['CLOSED-CAPTIONS'] && top.attrs['CLOSED-CAPTIONS'] !== 'NONE')
  )
    fail(422, 'This recording has embedded closed captions that a re-encoded copy cannot keep.')
  if (!(
    video.width > 0 &&
    video.height > 0 &&
    video.width <= MAX_WIDTH &&
    video.height <= MAX_HEIGHT
  ))
    fail(422, 'Trimming supports video up to 3840×2160.')
  for (const s of streams)
    if (s.codec_type === 'subtitle')
      fail(
        422,
        'This recording has embedded bitmap or teletext subtitles that trimming cannot keep.',
      )
  if (muxed.length > 1)
    fail(422, 'Several audio streams inside one video track are not supported for trimming.')
  if (muxed.length && renditions.length)
    fail(422, 'This recording mixes built-in and alternate audio, which trimming does not support.')
  const audio = renditions.map((t) => {
    const ss = probed.get(t)!.streams
    if (
      ss.some((s) => s.codec_type === 'video') ||
      ss.filter((s) => s.codec_type === 'audio').length !== 1
    )
      fail(422, `Audio track “${t.attrs.NAME ?? 'unnamed'}” has an unsupported layout.`)
    return { track: t, stream: ss.find((s) => s.codec_type === 'audio')! }
  })
  for (const a of [...audio.map((x) => x.stream), ...muxed]) {
    if (!AUDIO_CODECS.has(a.codec_name))
      fail(422, `Audio codec ${a.codec_name ?? 'unknown'} cannot be trimmed.`)
    if (!(a.channels >= 1 && a.channels <= 6))
      fail(422, 'Trimming supports audio with up to six channels.')
  }
  for (const a of audio) {
    const declared = a.track.attrs.CHANNELS
    if (declared && declared !== String(a.stream.channels))
      fail(
        422,
        `Audio track “${a.track.attrs.NAME ?? 'unnamed'}” declares channels that do not match its media.`,
      )
    if (top.attrs.AUDIO !== a.track.attrs['GROUP-ID'])
      fail(422, 'This recording has audio tracks outside its video’s audio group.')
  }
  for (const s of subtitles) {
    if (top.attrs.SUBTITLES !== s.attrs['GROUP-ID'])
      fail(422, 'This recording has subtitles outside its video’s subtitle group.')
    const first = await storage.get(s.fragments[0].asset)
    if (s.fragments[0].key_asset || containerOf(first) !== 'webvtt')
      fail(
        422,
        'Only WebVTT text subtitles can be kept in a trimmed copy; bitmap or IMSC subtitles are not supported.',
      )
  }
  for (const t of [...audio.map((a) => a.track), ...subtitles])
    if (t.sections.length !== top.sections.length)
      fail(
        422,
        'Tracks of this recording have different capture breaks, so they cannot be aligned.',
      )

  // ---- timeline: playlist durations between breaks, decoded timestamps within
  const sectionStarts = cumulative(
    top.sections.map((s) => ({ duration: s.reduce((a, f) => a + f.duration, 0) })),
  )
  const total = sectionStarts.at(-1)!
  if (requested.start >= total) fail(400, 'The start is after the end of this recording.')
  const sectionAt = (time: number) => {
    for (let i = 0; i < top.sections.length; i++) if (time < sectionStarts[i + 1]) return i
    return top.sections.length - 1
  }
  const section = sectionAt(requested.start),
    sectionEnd = sectionStarts[section + 1],
    lastSection = section === top.sections.length - 1
  if (requested.end > sectionEnd + 1e-6 && !lastSection)
    fail(
      422,
      `Choose a range inside one continuous part of this recording. It has a capture break at ${formatEditTime(sectionEnd)}.`,
    )
  const endsSection = requested.end >= sectionEnd - 1e-6,
    endOfRecording = endsSection && lastSection
  const fragments = top.sections[section],
    offsets = cumulative(fragments),
    O = sectionStarts[section]
  const timeBase = rational(video.time_base),
    fps = rational(video.avg_frame_rate) || rational(video.r_frame_rate)
  if (!(timeBase > 0) || !(fps >= 1 && fps <= 120))
    fail(422, 'This recording has an unsupported frame rate.')
  const nominal = 1 / timeBase / fps
  const windowFrames = async (from: number, to: number) => {
    const frames = await probeFrames(await piece(fragments.slice(from, to + 1)), signal)
    const key = frames.findIndex((f) => f.key)
    if (key < 0) return []
    const first = frames[key].pts
    return frames.filter((f) => f.pts >= first)
  }
  const head = await windowFrames(0, Math.min(1, fragments.length - 1))
  if (!head.length) fail(422, 'The recording has no decodable video at the start of this part.')
  const basePts = head[0].pts
  const timeOf = (pts: number) => O + (pts - basePts) * timeBase
  const fragmentAt = (time: number) => {
    const rel = time - O
    let j = offsets.findIndex((_, i) => i < fragments.length && rel < offsets[i + 1])
    return j < 0 ? fragments.length - 1 : j
  }
  /** The decoded frame shown at `time` and its neighbours, widening the probe as needed. */
  const locate = async (time: number) => {
    const j = fragmentAt(time)
    let from = Math.max(0, j - 1),
      to = Math.min(fragments.length - 1, j + 1)
    for (let attempt = 0; attempt < 4; attempt++) {
      const frames = await windowFrames(from, to)
      let i = -1
      for (let k = 0; k < frames.length; k++) if (timeOf(frames[k].pts) <= time + 1e-6) i = k
      const needEarlier = (i <= 0 && from > 0) || (i < 0 && from === 0 && !frames.length),
        needLater = i >= frames.length - 1 && to < fragments.length - 1
      if (!needEarlier && !needLater) {
        if (i < 0) i = 0
        return { frames, i }
      }
      if (needEarlier) from = Math.max(0, from - 1)
      if (needLater) to = Math.min(fragments.length - 1, to + 1)
    }
    fail(422, 'Lantern could not find decodable frames at this position.')
    throw new Error('unreachable')
  }
  const boundary = (pts: number): Boundary => ({
    pts,
    time: timeOf(pts),
    frame: Math.round((pts - basePts) / nominal),
  })
  const s = await locate(requested.start)
  const startFrame = s.frames[s.i],
    startCut =
      (s.i > 0 ? (s.frames[s.i - 1].pts + startFrame.pts) / 2 : startFrame.pts - nominal / 2) *
      timeBase
  let end: Boundary, endCut: number
  if (endsSection) {
    const tail = await windowFrames(Math.max(0, fragments.length - 2), fragments.length - 1)
    if (!tail.length) fail(422, 'The end of this part has no decodable video.')
    const last = tail.at(-1)!,
      gap = tail.length > 1 ? last.pts - tail.at(-2)!.pts : nominal
    end = boundary(last.pts + gap)
    endCut = (last.pts + gap / 2) * timeBase
  } else {
    const e = await locate(requested.end)
    const endFrame = e.frames[e.i]
    end = boundary(endFrame.pts)
    endCut =
      (e.i > 0 ? (e.frames[e.i - 1].pts + endFrame.pts) / 2 : endFrame.pts - nominal / 2) * timeBase
  }
  const start = boundary(startFrame.pts),
    duration = end.time - start.time
  if (duration < dvrEditLimits.minSeconds - 1e-6) fail(400, 'Keep at least one second in the copy.')
  if (duration > dvrEditLimits.maxSeconds + 1e-6) fail(400, 'Keep at most four hours in one copy.')

  // ---- source windows (one extra fragment of decoder context on each side)
  const windows = new Map<Track, Row[]>()
  const pick = (t: Track, from: number, to: number) => {
    const frags = t.sections[section],
      at = cumulative(frags),
      rel0 = from - O,
      rel1 = to - O
    let a = 0,
      b = frags.length - 1
    while (a < frags.length - 1 && at[a + 1] <= rel0 - 2) a++
    while (b > 0 && at[b] >= rel1 + 2) b--
    return frags.slice(Math.max(0, a - 1), Math.min(frags.length, b + 2))
  }
  windows.set(top, pick(top, start.time, end.time))
  for (const a of audio) windows.set(a.track, pick(a.track, start.time, end.time))
  for (const t of subtitles) windows.set(t, pick(t, start.time, end.time))
  let sourceBytes = 0
  for (const frags of windows.values())
    for (const f of frags) sourceBytes += await storage.size(f.asset)
  const maxSource = options(store).recordingEditsSourceBytes ?? 8 * 1024 ** 3
  if (sourceBytes > maxSource)
    fail(
      413,
      'This range needs more temporary space than Lantern allows for one trim. Choose a shorter range.',
    )
  const windowSeconds = windows.get(top)!.reduce((a, f) => a + f.duration, 0) || 1,
    videoBytes = windows.get(top)!.length
      ? sourceBytes *
        (windows.get(top)!.length / [...windows.values()].reduce((a, w) => a + w.length, 0))
      : 0
  const videoRate = Math.max(1_000_000, (videoBytes * 8) / windowSeconds)
  const audioRate = [...audio.map((a) => a.stream), ...muxed].reduce(
    (a, s) => a + audioBitrate(s.channels),
    0,
  )
  const estimatedBytes = Math.ceil(
    ((Math.min(videoRate * 1.5, 30_000_000) + audioRate) * duration) / 8 + 65536,
  )

  // ---- descriptive plan
  const describe = (t: Track) => ({
    name: trackName(t, tracks.indexOf(t)),
    language: t.attrs.LANGUAGE ?? null,
    characteristics: t.attrs.CHARACTERISTICS ?? null,
  })
  const summary: DvrEditTrack[] = [
    {
      kind: 'video',
      ...describe(top),
      action: 'encode',
      detail: `Re-encoded as H.264 at the source’s ${video.width}×${video.height}${muxed.length ? ' with its built-in audio re-encoded as AAC' : ''}.`,
    },
    ...audio.map((a) => ({
      kind: 'audio' as const,
      ...describe(a.track),
      action: 'encode' as const,
      detail: `Re-encoded as ${a.stream.channels}-channel AAC; name, language and roles are kept exactly.`,
    })),
    ...subtitles.map((t) => ({
      kind: 'subtitle' as const,
      ...describe(t),
      action: 'retime' as const,
      detail: 'WebVTT text kept as written and retimed to the new start.',
    })),
    ...[...omitted]
      .sort((a, b) => Number(b.action === 'omit-rung') - Number(a.action === 'omit-rung'))
      .map((o) => ({
        kind: (o.action === 'omit-rung' ? 'video' : 'audio') as 'video' | 'audio',
        ...describe(o.track),
        action: o.action,
        detail:
          o.action === 'omit-rung'
            ? 'Lower-quality version not recreated; the copy offers one quality.'
            : 'Audio-only fallback not recreated; the same audio stays available as an audio track.',
      })),
  ]
  const notes = [
    'Lantern re-encodes the chosen frames into a new recording. Re-encoding can reduce picture quality slightly; the original keeps its media, quality versions, details and everyone’s viewing history.',
    `The copy starts on the frame shown at ${formatEditTime(start.time)} and stops before the frame shown at ${formatEditTime(end.time)}${endOfRecording ? ' (the end of the recording)' : ''}.`,
    'The copy has its own viewing position and history, and the same sharing and content limits as the original.',
  ]
  if (streams.some((s) => s.codec_type === 'data'))
    notes.push('Timed metadata in the video track (such as ad markers) is not copied.')
  if (omitted.some((o) => o.action === 'omit-rung'))
    notes.push(
      `Only one quality, ${video.width}×${video.height}, is saved; lower versions are not recreated.`,
    )
  if (top.sections.length > 1)
    notes.push('This recording has capture breaks; the copy stays within one continuous part.')
  const copyTitle =
    `${source.title} · ${formatEditTime(start.time)}–${formatEditTime(end.time)}`.slice(0, 200)
  const rangeKey = digest(JSON.stringify([revision, section, start.pts, end.pts]))
  const startFragment = windows.get(top)![0]
  const wallStart = windows.get(top)!.every((f) => f.starts_at != null)
    ? startFragment.starts_at +
      (start.time - (O + offsets[fragments.indexOf(startFragment)])) * 1000
    : null
  const confirmation = digest(
    JSON.stringify([
      VERSION,
      revision,
      permissionSnapshot(store, p, source),
      section,
      start.pts,
      end.pts,
      endOfRecording,
      copyTitle,
      summary.map((t) => [t.kind, t.name, t.language, t.characteristics, t.action]),
      [top.row.id, ...audio.map((a) => a.track.row.id), ...subtitles.map((t) => t.row.id)],
    ]),
  )
  return {
    source,
    revision,
    section,
    sectionOffset: O,
    basePts,
    timeBase,
    frameDuration: nominal * timeBase,
    fps,
    start,
    end: { ...end, endOfRecording },
    startCut,
    endCut,
    duration,
    video: {
      track: top,
      stream: video,
      width: video.width,
      height: video.height,
      muxedAudio: muxed[0] ?? null,
    },
    audio,
    subtitles,
    omitted,
    windows,
    sourceBytes,
    estimatedBytes,
    copyTitle,
    tracks: summary,
    notes,
    confirmation,
    rangeKey,
    wallStart,
  }
}
const audioBitrate = (channels: number) => (channels <= 1 ? 96000 : channels <= 2 ? 160000 : 384000)

const previewSlots = new WeakMap<Store, number>()
async function withPreviewScratch<T>(store: Store, fn: (dir: string) => Promise<T>) {
  const used = previewSlots.get(store) ?? 0
  if (used >= 2) fail(429, 'Lantern is reviewing other trims. Try again in a moment.')
  previewSlots.set(store, used + 1)
  let scratch: Scratch | null = null
  try {
    scratch = await makeScratch(store, 'preview', id(), id())
    return await fn(scratch.path)
  } finally {
    previewSlots.set(store, (previewSlots.get(store) ?? 1) - 1)
    await scratch?.release()
  }
}
async function availableBytes(store: Store) {
  try {
    const u = await recordingStorage(store).usage()
    return Math.max(0, u.maximum - u.used)
  } catch {
    return null
  }
}

// ----------------------------------------------------------------- public API

function requireEditCapacity(store: Store, requester: string) {
  const marks = activeDvrEditStates.map(() => '?').join(',')
  if (
    store.one(
      `SELECT COUNT(*) n FROM dvr_edit_jobs WHERE requester_id=? AND state IN (${marks})`,
      requester,
      ...activeDvrEditStates,
    )!.n >= dvrEditLimits.activePerProfile
  )
    fail(429, 'This profile already has three trims waiting or in progress.')
  if (
    store.one(
      `SELECT COUNT(*) n FROM dvr_edit_jobs WHERE state IN (${marks})`,
      ...activeDvrEditStates,
    )!.n >= dvrEditLimits.activeTotal
  )
    fail(429, 'The server is busy with other trims. Try again later.')
}

export async function previewRecordingEdit(
  store: Store,
  p: Profile,
  input: { recordingId: string; start: number; end: number },
): Promise<DvrEditPreview> {
  ensureDvrEditSchema(store)
  p = freshProfile(store, p.id)
  const permissions = JSON.stringify(
    permissionSnapshot(store, p, sourceRow(store, input.recordingId)),
  )
  const plan = await withPreviewScratch(store, (dir) =>
    analyse(store, p, input.recordingId, input, dir),
  )
  const remainingBytes = await availableBytes(store)
  const current = freshProfile(store, p.id),
    source = sourceRow(store, input.recordingId)
  requireTrim(store, current, source)
  if (
    sourceRevision(store, source) !== plan.revision ||
    JSON.stringify(permissionSnapshot(store, current, source)) !== permissions
  )
    fail(409, 'The recording or your access changed. Review the trim again.')
  const existing = store.one(
    'SELECT recording_id FROM dvr_edit_links WHERE source_id=? AND range_key=? ORDER BY created_at DESC LIMIT 1',
    input.recordingId,
    plan.rangeKey,
  )
  return {
    recordingId: input.recordingId,
    sourceRevision: plan.revision,
    copyTitle: plan.copyTitle,
    requested: { start: input.start, end: input.end },
    start: { time: plan.start.time, frame: plan.start.frame, section: plan.section },
    end: {
      time: plan.end.time,
      frame: plan.end.frame,
      section: plan.section,
      endOfRecording: plan.end.endOfRecording,
    },
    duration: plan.duration,
    frameDuration: plan.frameDuration,
    approximateFrames: Math.round(plan.duration * plan.fps),
    video: {
      width: plan.video.width,
      height: plan.video.height,
      frameRate: Math.round(plan.fps * 1000) / 1000,
      codec: 'H.264',
      range: 'SDR',
    },
    tracks: plan.tracks,
    notes: plan.notes,
    estimatedBytes: plan.estimatedBytes,
    availableBytes: remainingBytes,
    confirmation: plan.confirmation,
    existingCopyId: existing?.recording_id ?? null,
  }
}

export async function createRecordingEdit(
  store: Store,
  p: Profile,
  input: { recordingId: string; start: number; end: number; confirmation: string },
  device?: string,
  fresh?: () => Profile,
): Promise<DvrEditJob> {
  ensureDvrEditSchema(store)
  p = freshProfile(store, p.id)
  const plan = await withPreviewScratch(store, (dir) =>
    analyse(store, p, input.recordingId, input, dir),
  )
  if (plan.confirmation !== input.confirmation)
    fail(409, 'The recording, your access or the selected frames changed. Review the trim again.')
  const job = store.transaction(() => {
    // Recheck everything after the asynchronous analysis, inside the write.
    if (fresh && fresh().id !== p.id) fail(409, 'The active profile changed.')
    const current = freshProfile(store, p.id),
      source = sourceRow(store, input.recordingId)
    requireTrim(store, current, source)
    if (
      sourceRevision(store, source) !== plan.revision ||
      JSON.stringify(permissionSnapshot(store, current, source)) !==
        JSON.stringify(permissionSnapshot(store, p, plan.source))
    )
      fail(409, 'The recording, your access or the selected frames changed. Review the trim again.')
    if (
      store.one(
        `SELECT id FROM dvr_edit_jobs WHERE confirmation=? AND state IN (${activeDvrEditStates.map(() => '?').join(',')})`,
        input.confirmation,
        ...activeDvrEditStates,
      )
    )
      fail(409, 'This trim is already waiting or in progress.')
    if (
      store.one(
        'SELECT recording_id FROM dvr_edit_links WHERE source_id=? AND range_key=?',
        source.id,
        plan.rangeKey,
      )
    )
      fail(
        409,
        'A trimmed copy of exactly these frames already exists. Open it from the original’s trims.',
      )
    requireEditCapacity(store, p.id)
    const jobId = id(),
      now = Date.now()
    store.run(
      'INSERT INTO dvr_edit_jobs (id,source_id,requester_id,requested_start,requested_end,start_time,end_time,source_revision,confirmation,copy_title,state,phase,message,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      jobId,
      source.id,
      p.id,
      input.start,
      input.end,
      plan.start.time,
      plan.end.time,
      plan.revision,
      plan.confirmation,
      plan.copyTitle,
      'queued',
      'waiting',
      'Waiting for the recording encoder. The original is unchanged.',
      now,
      now,
    )
    return jobId
  })
  startDvrEdits(store).wake()
  return jobDto(store, p, store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', job)!)
}

function visibleJob(store: Store, p: Profile, job: Row) {
  const source = store.one('SELECT * FROM dvr_recordings WHERE id=?', job.source_id)
  if (!source) return false
  source.age_rating = recordingClassification(store, source)
  return (
    p.accountId !== 'demo-household' &&
    (job.requester_id === p.id || canManageRecording(store, p, source)) &&
    (recordingAllowed(p, source) || canManageRecording(store, p, source))
  )
}
function jobDto(store: Store, p: Profile, job: Row): DvrEditJob {
  const source = store.one('SELECT * FROM dvr_recordings WHERE id=?', job.source_id)!
  source.age_rating = recordingClassification(store, source)
  const permitted = recordingAllowed(p, source),
    manage = canManageRecording(store, p, source) || job.requester_id === p.id
  return {
    id: job.id,
    sourceId: job.source_id,
    sourceTitle: permitted ? source.title : 'Restricted recording',
    copyId: job.copy_id,
    copyTitle: permitted ? job.copy_title : 'Restricted recording',
    state: job.state,
    phase: job.phase,
    progress: job.progress,
    message: job.message,
    start: job.start_time,
    end: job.end_time,
    duration: job.end_time - job.start_time,
    frames: job.frames ?? null,
    attempts: job.attempts,
    requestedBy:
      store.one('SELECT name FROM profiles WHERE id=?', job.requester_id)?.name ??
      'Unavailable profile',
    own: job.requester_id === p.id,
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    canCancel: manage && activeDvrEditStates.includes(job.state),
    canRetry: manage && permitted && job.state === 'failed' && !!job.retryable,
  }
}
export function recordingEditStatus(store: Store, p: Profile, recording: string): DvrEditStatus {
  ensureDvrEditSchema(store)
  if (p.accountId === 'demo-household') fail(404, 'Recording unavailable.')
  const r = sourceRow(store, recording)
  if (!recordingAllowed(p, r) && !canManageRecording(store, p, r))
    fail(404, 'Recording unavailable.')
  const link = store.one('SELECT * FROM dvr_edit_links WHERE recording_id=?', recording)
  let derivedFrom: DvrEditStatus['derivedFrom'] = null
  if (link) {
    const s = store.one('SELECT * FROM dvr_recordings WHERE id=?', link.source_id)
    if (s) s.age_rating = recordingClassification(store, s)
    const visible = !!s && recordingAllowed(p, s)
    derivedFrom = {
      sourceId: link.source_id,
      sourceTitle: visible ? s!.title : null,
      start: link.start_time,
      end: link.end_time,
      sourceAvailable: visible,
    }
  }
  const problem = trimProblem(store, p, r)
  return {
    recordingId: recording,
    derivedFrom,
    canTrim: !problem,
    reason: problem?.message ?? '',
    jobs: store
      .all(
        'SELECT * FROM dvr_edit_jobs WHERE source_id=? ORDER BY created_at DESC,id DESC LIMIT 20',
        recording,
      )
      .filter((j) => visibleJob(store, p, j))
      .map((j) => jobDto(store, p, j)),
  }
}
export function recordingEditJob(store: Store, p: Profile, jobId: string) {
  ensureDvrEditSchema(store)
  const job = store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', jobId)
  if (!job || !visibleJob(store, p, job)) fail(404, 'Trim unavailable.')
  return jobDto(store, p, job!)
}
export function cancelRecordingEdit(store: Store, p: Profile, jobId: string) {
  ensureDvrEditSchema(store)
  const result = store.transaction(() => {
    const job = store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', jobId)
    if (!job || !visibleJob(store, p, job)) fail(404, 'Trim unavailable.')
    if (!jobDto(store, p, job!).canCancel) fail(409, 'This trim has already finished.')
    store.run(
      "UPDATE dvr_edit_jobs SET state='cancelled',phase='done',lease_owner=NULL,lease_until=0,retryable=1,message='Cancelled. No copy was saved and the original is unchanged.',updated_at=? WHERE id=?",
      Date.now(),
      jobId,
    )
    return job!
  })
  workers.get(store)?.interrupt(result.id)
  return recordingEditJob(store, p, jobId)
}
export function retryRecordingEdit(store: Store, p: Profile, jobId: string) {
  ensureDvrEditSchema(store)
  store.transaction(() => {
    const job = store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', jobId)
    if (!job || !visibleJob(store, p, job)) fail(404, 'Trim unavailable.')
    if (!jobDto(store, p, job!).canRetry)
      fail(409, 'This trim cannot be retried. Review a new trim instead.')
    const source = sourceRow(store, job!.source_id)
    requireTrim(store, freshProfile(store, p.id), source)
    if (sourceRevision(store, source) !== job!.source_revision)
      fail(409, 'The original recording changed. Review a new trim instead.')
    requireEditCapacity(store, job!.requester_id)
    store.run(
      "UPDATE dvr_edit_jobs SET state='queued',phase='waiting',progress=0,attempts=0,next_at=0,message='Retry requested. The original is unchanged.',updated_at=? WHERE id=?",
      Date.now(),
      jobId,
    )
  })
  startDvrEdits(store).wake()
  return recordingEditJob(store, p, jobId)
}

// ------------------------------------------------------------------- worker

export type DvrEditHooks = {
  /** Test seam: awaited at each phase boundary of a running job. */
  beforePhase?: (phase: DvrEditPhase, jobId: string) => Promise<void> | void
}
const hooks = new WeakMap<Store, DvrEditHooks>()
export function setDvrEditHooks(store: Store, value: DvrEditHooks | null) {
  if (value) hooks.set(store, value)
  else hooks.delete(store)
}

export class DvrEditWorker {
  private store: Store
  private timer: ReturnType<typeof setInterval> | null = null
  private running: { id: string; controller: AbortController; promise: Promise<void> } | null = null
  private pending = false
  private stopped = false
  private swept = false
  constructor(store: Store) {
    this.store = store
    store.disposers.add(() => this.stop())
  }
  start() {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => this.wake(), 2000)
    this.timer.unref()
    this.wake()
  }
  wake() {
    if (this.pending || this.stopped || this.store.closed) return
    this.pending = true
    void this.tick()
      .catch(() => {})
      .finally(() => (this.pending = false))
  }
  interrupt(jobId: string) {
    if (this.running?.id === jobId) this.running.controller.abort()
  }
  stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.running?.controller.abort()
  }
  async settled() {
    await this.running?.promise.catch(() => {})
  }
  async tick() {
    const store = this.store
    if (store.closed || this.stopped) return
    ensureDvrEditSchema(store)
    const now = Date.now()
    // Interrupted by a restart or crash: count the attempt and retry or stop.
    for (const job of store.all(
      "SELECT * FROM dvr_edit_jobs WHERE state='running' AND lease_until<?",
      now,
    )) {
      const exhausted = job.attempts >= dvrEditLimits.attempts
      store.run(
        "UPDATE dvr_edit_jobs SET state=?,phase=?,lease_owner=NULL,lease_until=0,next_at=?,message=?,updated_at=? WHERE id=? AND state='running' AND lease_until<?",
        exhausted ? 'failed' : 'retry',
        exhausted ? 'done' : 'waiting',
        now,
        exhausted
          ? 'The trim was interrupted too many times. No copy was saved; the original is unchanged.'
          : 'The trim was interrupted and will start again. The original is unchanged.',
        now,
        job.id,
        now,
      )
    }
    if (!this.swept && !this.running) {
      this.swept = true
      await sweepScratch(store).catch(() => {})
    }
    if (this.running || !store.options.recordingsRoot) return
    const job = store.one(
      "SELECT * FROM dvr_edit_jobs WHERE state IN ('queued','retry') AND next_at<=? ORDER BY created_at,id LIMIT 1",
      now,
    )
    if (!job) return
    const copyId = id()
    let media: MediaClaim
    try {
      media = acquireMediaClaim(store, 'trim', [
        recordingMediaScope(job.source_id),
        recordingMediaScope(copyId),
      ])
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409) throw error
      store.run(
        "UPDATE dvr_edit_jobs SET next_at=?,message='Media maintenance is using this recording. The trim will retry.' WHERE id=? AND state IN ('queued','retry')",
        Date.now() + 2000,
        job.id,
      )
      return
    }
    let handedOff = false
    try {
      const token = id()
      const claimed = store.run(
        "UPDATE dvr_edit_jobs SET state='running',phase='checking',progress=0,attempts=attempts+1,lease_owner=?,lease_until=?,message='Checking the original recording.',updated_at=? WHERE id=? AND state IN ('queued','retry')",
        token,
        now + LEASE_MS,
        now,
        job.id,
      )
      if (!claimed.changes) return
      const controller = new AbortController(),
        promise = this.execute(job.id, token, controller, media, copyId).finally(() => {
          if (this.running?.controller === controller) this.running = null
          const next = setTimeout(() => this.wake(), 0)
          next.unref()
        })
      this.running = { id: job.id, controller, promise }
      handedOff = true
      promise.catch(() => {})
    } finally {
      if (!handedOff) media.release()
    }
  }
  private async execute(
    jobId: string,
    token: string,
    controller: AbortController,
    media: MediaClaim,
    copyId: string,
  ) {
    const store = this.store,
      signal = controller.signal
    let scratch: Scratch | null = null,
      heartbeat: ReturnType<typeof setInterval> | null = null,
      reason: HttpError | null = null,
      lastProgress = 0
    const held: HeldRecordingAsset[] = [],
      lostMedia = () => controller.abort()
    media.signal.addEventListener('abort', lostMedia, { once: true })
    /** Lease, requester permission and unchanged source; throws a readable refusal. */
    const check = () => {
      if (store.closed || this.stopped) fail(499, 'The server is stopping; the trim will resume.')
      media.check()
      const job = store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', jobId)
      if (!job || job.state !== 'running' || job.lease_owner !== token)
        fail(499, 'The trim was cancelled.')
      const p = freshProfile(store, job!.requester_id),
        source = sourceRow(store, job!.source_id)
      requireTrim(store, p, source)
      if (sourceRevision(store, source) !== job!.source_revision)
        fail(409, 'The original recording changed while trimming. Review the trim again.')
      return { job: job!, p, source }
    }
    const phase = async (name: DvrEditPhase, message: string) => {
      await hooks.get(store)?.beforePhase?.(name, jobId)
      if (signal.aborted) throw reason ?? new HttpError(499, 'The trim was cancelled.')
      check()
      store.run(
        'UPDATE dvr_edit_jobs SET phase=?,message=?,updated_at=? WHERE id=? AND lease_owner=?',
        name,
        message,
        Date.now(),
        jobId,
        token,
      )
    }
    try {
      heartbeat = setInterval(() => {
        try {
          check()
          const r = store.run(
            "UPDATE dvr_edit_jobs SET lease_until=? WHERE id=? AND lease_owner=? AND state='running'",
            Date.now() + LEASE_MS,
            jobId,
            token,
          )
          if (!r.changes) throw new HttpError(499, 'The trim was cancelled.')
        } catch (e) {
          reason = e instanceof HttpError ? e : new HttpError(500, 'The trim stopped.')
          controller.abort()
        }
      }, HEARTBEAT_MS)
      heartbeat.unref()
      const { job, p } = check()
      scratch = await makeScratch(store, 'job', jobId, token)
      await phase('checking', 'Checking the original recording and the reviewed frames.')
      const plan = await analyse(
        store,
        p,
        job.source_id,
        { start: job.requested_start, end: job.requested_end },
        join(scratch.path),
        signal,
      )
      if (plan.confirmation !== job.confirmation)
        fail(
          409,
          'The recording, the requester’s access or the selected frames changed. Review the trim again.',
        )
      await phase('reconstructing', 'Reading the private archive.')
      const storage = recordingStorage(store),
        budget = { left: options(store).recordingEditsSourceBytes ?? 8 * 1024 ** 3 }
      const free = await freeBytes(scratch.path)
      if (free < plan.sourceBytes + plan.estimatedBytes * 2 + 256 * 1048576)
        fail(507, 'There is not enough free disk space for this trim. Nothing was saved.')
      const videoPiece = await writePiece(
        storage,
        plan.windows.get(plan.video.track)!,
        join(scratch.path, 'video.src'),
        budget,
        signal,
      )
      const audioPieces: Piece[] = []
      for (const [i, a] of plan.audio.entries())
        audioPieces.push(
          await writePiece(
            storage,
            plan.windows.get(a.track)!,
            join(scratch.path, `audio-${i}.src`),
            budget,
            signal,
          ),
        )
      const subtitleCues: { track: Track; styles: string[]; cues: Cue[] }[] = []
      for (const t of plan.subtitles) {
        const styles: string[] = [],
          cues: Cue[] = [],
          seen = new Set<string>()
        for (const f of plan.windows.get(t)!) {
          const parsed = parseSegmentVtt((await fragmentBytes(storage, f)).toString('utf8'))
          for (const s of parsed.styles) if (!styles.includes(s)) styles.push(s)
          for (const c of parsed.cues) {
            const start =
                plan.sectionOffset + (c.start - plan.basePts * plan.timeBase) - plan.start.time,
              end = plan.sectionOffset + (c.end - plan.basePts * plan.timeBase) - plan.start.time
            if (end <= 0 || start >= plan.duration) continue
            const cue = { ...c, start: Math.max(0, start), end: Math.min(plan.duration, end) }
            const key = JSON.stringify([
              cue.start.toFixed(3),
              cue.end.toFixed(3),
              cue.settings,
              cue.text,
            ])
            if (!seen.has(key)) {
              seen.add(key)
              cues.push(cue)
            }
          }
        }
        if (styles.length > 8) fail(422, 'A subtitle track has too many style blocks.')
        subtitleCues.push({
          track: t,
          styles,
          cues: cues.sort((a, b) => a.start - b.start || a.end - b.end),
        })
      }
      // Audio must cover the reviewed range on the same clock as the video.
      const startSec = plan.start.pts * plan.timeBase,
        endSec = plan.end.pts * plan.timeBase
      for (const [i, a] of plan.audio.entries()) {
        const info = await probeStreams(audioPieces[i], signal)
        const s = info.streams.find((x) => x.codec_type === 'audio')
        const from = Number(s?.start_time ?? info.start),
          to = from + Number(info.duration)
        if (!Number.isFinite(from) || from > startSec + 1 || to < endSec - 1)
          fail(
            422,
            `Audio track “${a.track.attrs.NAME ?? 'unnamed'}” does not cover the reviewed range.`,
          )
      }
      await phase('verifying', 'Counting the reviewed frames.')
      const expected = await countPackets(
        videoPiece,
        Math.round(plan.startCut / plan.timeBase),
        Math.round(plan.endCut / plan.timeBase),
        signal,
      )
      if (expected < 1) fail(422, 'The reviewed range has no frames.')
      await phase('encoding', 'Re-encoding the reviewed frames.')
      const out = join(scratch.path, 'out')
      await mkdir(out, { mode: 0o700 })
      const inputs = [videoPiece, ...audioPieces]
      const D = plan.duration.toFixed(6),
        S = startSec.toFixed(9),
        E = endSec.toFixed(9)
      const audioChain = (label: string) =>
        `atrim=start=${S}:end=${E},asetpts=PTS-${S}/TB,aresample=async=1:first_pts=0,apad=whole_dur=${D},atrim=end=${D}[${label}]`
      const graph = [
        `[0:v:0]trim=start=${plan.startCut.toFixed(9)}:end=${plan.endCut.toFixed(9)},setpts=PTS-${S}/TB,format=yuv420p[v]`,
        ...(plan.video.muxedAudio ? [`[0:a:0]${audioChain('m')}`] : []),
        ...plan.audio.map((_, i) => `[${i + 1}:a:0]${audioChain(`a${i}`)}`),
      ].join(';')
      const audioStreams = [
        ...(plan.video.muxedAudio ? [plan.video.muxedAudio] : []),
        ...plan.audio.map((a) => a.stream),
      ]
      const args = [
        '-nostdin',
        '-nostats',
        '-progress',
        'pipe:1',
        '-threads',
        '2',
        '-filter_threads',
        '1',
        '-filter_complex_threads',
        '1',
        '-copyts',
      ]
      for (const input of inputs)
        args.push(
          '-protocol_whitelist',
          'file',
          '-format_whitelist',
          VIDEO_FORMATS,
          '-f',
          input.format,
          '-i',
          input.path,
        )
      args.push('-filter_complex', graph, '-map', '[v]')
      if (plan.video.muxedAudio) args.push('-map', '[m]')
      plan.audio.forEach((_, i) => args.push('-map', `[a${i}]`))
      args.push(
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '18',
        '-maxrate',
        '30M',
        '-bufsize',
        '60M',
        '-profile:v',
        'high',
        '-pix_fmt',
        'yuv420p',
        '-threads:v',
        '2',
        '-fps_mode:v',
        'passthrough',
        '-force_key_frames',
        `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
        '-sc_threshold',
        '0',
        '-map_metadata',
        '-1',
        '-sn',
        '-dn',
      )
      audioStreams.forEach((s, i) => {
        args.push(
          `-c:a:${i}`,
          'aac',
          `-b:a:${i}`,
          String(audioBitrate(s.channels)),
          `-ac:a:${i}`,
          String(s.channels),
        )
        if (s.tags?.language && /^[a-z]{2,3}$/.test(s.tags.language))
          args.push(`-metadata:s:a:${i}`, `language=${s.tags.language}`)
      })
      const streamMap = plan.video.muxedAudio
        ? ['v:0,a:0']
        : ['v:0', ...plan.audio.map((_, i) => `a:${i}`)]
      args.push(
        '-f',
        'hls',
        '-hls_time',
        String(SEGMENT_SECONDS),
        '-hls_playlist_type',
        'vod',
        '-hls_list_size',
        '0',
        '-hls_segment_type',
        'mpegts',
        '-hls_flags',
        'independent_segments',
        '-var_stream_map',
        streamMap.join(' '),
        '-hls_segment_filename',
        join(out, 's%v_%05d.ts'),
        join(out, 'p%v.m3u8'),
      )
      const timeout = Math.min(12 * 3600000, 600000 + plan.duration * 10000)
      await tool('ffmpeg', args, {
        signal,
        timeout,
        onLine: (line) => {
          const m = /^out_time_us=(\d+)/.exec(line)
          if (!m || Date.now() - lastProgress < 1000) return
          lastProgress = Date.now()
          try {
            store.run(
              'UPDATE dvr_edit_jobs SET progress=?,updated_at=? WHERE id=? AND lease_owner=?',
              Math.min(0.99, Number(m[1]) / 1e6 / plan.duration),
              Date.now(),
              jobId,
              token,
            )
          } catch {}
        },
      })
      await phase('verifying', 'Verifying the new copy frame by frame.')
      const playlists = streamMap.map((_, i) => join(out, `p${i}.m3u8`))
      const segments: { parts: { uri: string; duration: number }[]; files: Buffer[] }[] = []
      for (const path of playlists) {
        const parsed = hlsParts(await readFile(path, 'utf8'))
        if (!parsed.ended || !parsed.parts.length) fail(503, 'The encoder did not finish the copy.')
        const files: Buffer[] = []
        for (const part of parsed.parts) {
          if (!/^s\d+_\d{5}\.ts$/.test(part.uri)) fail(503, 'Unexpected encoder output.')
          const info = await lstat(join(out, part.uri))
          if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_ASSET)
            fail(503, 'A copy segment is too large for the archive. Nothing was saved.')
          files.push(await readFile(join(out, part.uri)))
        }
        segments.push({ parts: parsed.parts, files })
      }
      const check0 = join(scratch.path, 'verify.ts')
      await writeFile(check0, Buffer.concat(segments[0].files), { mode: 0o600, flag: 'wx' })
      const verifyPiece: Piece = { path: check0, format: 'mpegts', bytes: 0 }
      const outInfo = await probeStreams(verifyPiece, signal)
      const outVideo = outInfo.streams.find((s) => s.codec_type === 'video')!
      if (!outVideo || outVideo.width !== plan.video.width || outVideo.height !== plan.video.height)
        fail(503, 'The copy does not have the source resolution. Nothing was saved.')
      const produced = await countPackets(verifyPiece, -Infinity, Infinity, signal)
      if (produced !== expected)
        fail(
          503,
          `The copy has ${produced} frames instead of the reviewed ${expected}. Nothing was saved.`,
        )
      const firstVideoPts = Number(outVideo.start_pts)
      // ---- output tracks and master
      type Out = {
        id: string
        kind: 'video' | 'audio' | 'subtitle'
        attrs: Record<string, string>
        parts: { duration: number; data: Buffer }[]
      }
      const outputs: Out[] = []
      const keep = (attrs: Record<string, string>, names: string[]) =>
        Object.fromEntries(names.filter((n) => attrs[n] !== undefined).map((n) => [n, attrs[n]]))
      const level = Number(outVideo.level),
        profile = String(outVideo.profile ?? '')
      const avc = `avc1.${profile.startsWith('High') ? '64' : profile.includes('Main') ? '4d' : '42'}00${(Number.isFinite(level) && level > 0 ? level : 40).toString(16).padStart(2, '0')}`
      const peak = (s: (typeof segments)[number]) =>
        Math.max(...s.parts.map((p, i) => (s.files[i].length * 8) / Math.max(p.duration, 0.5)))
      const average = (s: (typeof segments)[number]) =>
        (s.files.reduce((a, f) => a + f.length, 0) * 8) /
        Math.max(
          0.5,
          s.parts.reduce((a, p) => a + p.duration, 0),
        )
      const audioPeak = Math.max(0, ...segments.slice(1).map(peak)),
        audioAverage = Math.max(0, ...segments.slice(1).map(average))
      const hasAudio = !!plan.video.muxedAudio || plan.audio.length > 0
      let index = 0
      for (const [i, a] of plan.audio.entries())
        outputs.push({
          id: `${copyId}-${index++}`,
          kind: 'audio',
          attrs: keep(a.track.attrs, [
            'TYPE',
            'GROUP-ID',
            'NAME',
            'LANGUAGE',
            'CHANNELS',
            'CHARACTERISTICS',
            'DEFAULT',
            'AUTOSELECT',
          ]),
          parts: segments[i + 1].parts.map((p, k) => ({
            duration: p.duration,
            data: segments[i + 1].files[k],
          })),
        })
      for (const s of subtitleCues) {
        const windows = Math.max(1, Math.ceil(plan.duration / SUBTITLE_WINDOW_SECONDS - 1e-9))
        const parts = Array.from({ length: windows }, (_, w) => {
          const from = w * SUBTITLE_WINDOW_SECONDS,
            to = Math.min(plan.duration, from + SUBTITLE_WINDOW_SECONDS)
          let body = `WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:${firstVideoPts},LOCAL:00:00:00.000\n\n`
          for (const style of s.styles) body += style + '\n\n'
          for (const c of s.cues)
            if (c.start < to && c.end > from)
              body += `${c.id ? c.id + '\n' : ''}${formatVtt(c.start)} --> ${formatVtt(c.end)}${c.settings ? ' ' + c.settings : ''}\n${c.text}\n\n`
          return { duration: to - from, data: Buffer.from(body) }
        })
        if (parts.some((p) => p.data.length > MAX_ASSET))
          fail(422, 'A subtitle track is too large.')
        outputs.push({
          id: `${copyId}-${index++}`,
          kind: 'subtitle',
          attrs: keep(s.track.attrs, [
            'TYPE',
            'GROUP-ID',
            'NAME',
            'LANGUAGE',
            'CHARACTERISTICS',
            'DEFAULT',
            'AUTOSELECT',
            'FORCED',
          ]),
          parts,
        })
      }
      const top = plan.video.track.attrs
      const videoAttrs: Record<string, string> = {
        BANDWIDTH: String(Math.ceil(peak(segments[0]) + audioPeak)),
        'AVERAGE-BANDWIDTH': String(Math.ceil(average(segments[0]) + audioAverage)),
        CODECS: hasAudio ? `${avc},mp4a.40.2` : avc,
        RESOLUTION: `${plan.video.width}x${plan.video.height}`,
        'FRAME-RATE': plan.fps.toFixed(3),
        ...keep(top, ['AUDIO', 'SUBTITLES']),
        ...(top['VIDEO-RANGE'] ? { 'VIDEO-RANGE': 'SDR' } : {}),
        ...(top['CLOSED-CAPTIONS'] === 'NONE' ? { 'CLOSED-CAPTIONS': 'NONE' } : {}),
      }
      outputs.push({
        id: `${copyId}-${index++}`,
        kind: 'video',
        attrs: videoAttrs,
        parts: segments[0].parts.map((p, k) => ({
          duration: p.duration,
          data: segments[0].files[k],
        })),
      })
      for (const o of outputs)
        o.attrs = Object.fromEntries(
          Object.entries(o.attrs).filter(([k]) => archiveMasterAttrs.has(k)),
        )
      let master = '#EXTM3U\n#EXT-X-VERSION:7\n'
      for (const o of outputs)
        master +=
          o.kind === 'video'
            ? `#EXT-X-STREAM-INF:${formatArchiveAttrs(o.attrs)}\ntrack/${o.id}\n`
            : `#EXT-X-MEDIA:${formatArchiveAttrs(o.attrs)},URI="track/${o.id}"\n`
      // ---- quota first, so a refusal leaves no orphaned assets behind
      await phase('publishing', 'Saving the copy to the archive.')
      const usage = await storage.usage()
      const needed = outputs.reduce(
        (a, o) => a + o.parts.reduce((b, p) => b + Math.ceil(p.data.length / 4096) * 4096, 0),
        0,
      )
      if (usage.used + needed > usage.maximum)
        fail(507, 'Recording storage is full. No copy was saved; the original is unchanged.')
      const hashes: string[][] = []
      for (const o of outputs) {
        const list: string[] = []
        for (const part of o.parts) {
          if (signal.aborted) throw reason ?? new HttpError(499, 'The trim was cancelled.')
          const ticket = await storage.putHeld(part.data, 'trim')
          held.push(ticket)
          list.push(ticket.hash)
        }
        hashes.push(list)
      }
      store.transaction(() => {
        const { job: current, source } = check()
        for (const ticket of held) ticket.check()
        if (current.confirmation !== plan.confirmation) fail(409, 'The trim changed.')
        const now = Date.now(),
          // Inside the closed source window, so the copy can never resume capture.
          startsAt = Math.min(
            Math.round(source.starts_at + plan.start.time * 1000),
            source.ends_at - 1,
          ),
          endsAt = Math.max(
            startsAt + 1,
            Math.min(source.ends_at, startsAt + Math.round(plan.duration * 1000), now),
          )
        store.run(
          'INSERT INTO dvr_recordings (id,profile_id,channel_id,programme_id,title,description,starts_at,ends_at,age_rating,source_key,state,message,master,lease_owner,lease_until,retry_at,created_at,updated_at,padding_before,padding_after,priority) VALUES (?,?,?,NULL,?,?,?,?,?,?,?,?,?,NULL,0,0,?,?,0,0,?)',
          copyId,
          source.profile_id,
          source.channel_id,
          plan.copyTitle,
          source.description,
          startsAt,
          endsAt,
          source.age_rating,
          source.source_key,
          'complete',
          `Trimmed copy of “${source.title}”. The original is unchanged.`,
          master,
          now,
          now,
          source.priority,
        )
        outputs.forEach((o, i) => {
          store.run(
            'INSERT INTO dvr_tracks VALUES (?,?,?,?,?)',
            o.id,
            copyId,
            i,
            o.kind,
            JSON.stringify(o.attrs),
          )
          let elapsed = 0
          o.parts.forEach((part, k) => {
            store.run(
              'INSERT INTO dvr_fragments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
              id(),
              o.id,
              jobId,
              digest(JSON.stringify([jobId, o.id, k])),
              hashes[i][k],
              part.duration,
              plan.wallStart == null ? null : Math.round(plan.wallStart + elapsed * 1000),
              0,
              null,
              null,
              null,
              now,
            )
            elapsed += part.duration
          })
        })
        store.run(
          'INSERT INTO dvr_edit_links VALUES (?,?,?,?,?,?,?,?,?,?)',
          copyId,
          source.id,
          jobId,
          plan.start.time,
          plan.end.time,
          expected,
          plan.revision,
          plan.rangeKey,
          JSON.stringify({
            version: VERSION,
            requester: current.requester_id,
            section: plan.section,
            startPts: plan.start.pts,
            endPts: plan.end.pts,
            timeBase: plan.timeBase,
            sourceTracks: [
              plan.video.track.row.id,
              ...plan.audio.map((a) => a.track.row.id),
              ...plan.subtitles.map((t) => t.row.id),
            ],
            omitted: plan.omitted.map((o) => [o.track.row.id, o.action]),
          }),
          now,
        )
        const span = `${formatEditTime(plan.start.time)}–${formatEditTime(plan.end.time)}`
        for (const [recording, kind, message] of [
          [
            copyId,
            'trimmed',
            `Trimmed copy of “${source.title}” (${span}, ${expected} frames). The original recording, its media and viewing history are unchanged.`,
          ],
          [
            source.id,
            'trim-copy',
            `A trimmed copy (${span}) was saved as a new recording. This recording is unchanged.`,
          ],
        ])
          store.run(
            'INSERT INTO dvr_events VALUES (?,?,?,?,?)',
            id(),
            recording,
            kind,
            message,
            now,
          )
        store.run(
          "UPDATE dvr_edit_jobs SET state='complete',phase='done',progress=1,frames=?,copy_id=?,lease_owner=NULL,lease_until=0,message='Saved as a new recording. The original is unchanged.',updated_at=? WHERE id=? AND lease_owner=?",
          expected,
          copyId,
          now,
          jobId,
          token,
        )
      })
    } catch (e) {
      const error =
        reason ?? (e instanceof HttpError ? e : new HttpError(503, 'The trim could not finish.'))
      if (!store.closed) this.settle(jobId, token, error)
    } finally {
      if (heartbeat) clearInterval(heartbeat)
      try {
        await scratch?.release().catch(() => {})
      } finally {
        for (const ticket of held) ticket.release()
        media.signal.removeEventListener('abort', lostMedia)
        media.release()
      }
    }
  }
  private settle(jobId: string, token: string, error: HttpError) {
    const store = this.store,
      job = store.one('SELECT * FROM dvr_edit_jobs WHERE id=?', jobId)
    if (!job || job.lease_owner !== token || job.state !== 'running') return
    const stopping = this.stopped || store.closed
    const transient = error.status >= 500 && error.status !== 507
    const retryable = error.status >= 500 || error.status === 499
    const state =
      error.status === 499 && stopping
        ? 'queued'
        : transient && job.attempts < dvrEditLimits.attempts
          ? 'retry'
          : error.status === 499
            ? 'cancelled'
            : 'failed'
    const message =
      state === 'queued'
        ? 'The server stopped; the trim will start again. The original is unchanged.'
        : state === 'retry'
          ? `${error.message} Lantern will try again. The original is unchanged.`
          : `${error.message.replace(/\s*Nothing was saved\.?$/, '')} No copy was saved; the original is unchanged.`
    store.run(
      'UPDATE dvr_edit_jobs SET state=?,phase=?,lease_owner=NULL,lease_until=0,next_at=?,retryable=?,message=?,updated_at=? WHERE id=? AND lease_owner=?',
      state,
      state === 'failed' || state === 'cancelled' ? 'done' : 'waiting',
      state === 'retry' ? Date.now() + 15000 * job.attempts : 0,
      retryable ? 1 : 0,
      message.slice(0, 1000),
      Date.now(),
      jobId,
      token,
    )
  }
}
const workers = new WeakMap<Store, DvrEditWorker>()
/** Starts (once) the durable trim worker. The parent calls this at server startup. */
export function startDvrEdits(store: Store) {
  ensureDvrEditSchema(store)
  let w = workers.get(store)
  if (!w) {
    w = new DvrEditWorker(store)
    workers.set(store, w)
    w.start()
  }
  return w
}
export async function settleDvrEdits(store: Store) {
  await workers.get(store)?.settled()
}

// ------------------------------------------------------------------- routes

const recordingIdField = z.string().regex(/^[a-f0-9]{32}$/)
const timeField = z.number().min(0).max(28800)
export const dvrEditPreviewSchema = z
  .object({ recordingId: recordingIdField, start: timeField, end: timeField })
  .strict()
export const dvrEditCreateSchema = z
  .object({
    recordingId: recordingIdField,
    start: timeField,
    end: timeField,
    confirmation: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
const emptySchema = z.object({}).strict()

/**
 * HTTP adapter (same shape as routeDvrRules). Mount after the active profile
 * is resolved; the parent applies rate limits for non-GET methods.
 *   GET  recording-edits?recording=<id>      status, provenance and jobs
 *   POST recording-edits/preview              review normalised frame boundaries
 *   POST recording-edits                      confirm (201)
 *   GET  recording-edits/<job>                one job
 *   POST recording-edits/<job>/cancel|retry
 */
export async function routeDvrEdits(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  device: string
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, device, method, path, parse, query } = context
  if (path !== 'recording-edits' && !path.startsWith('recording-edits/')) return null
  ensureDvrEditSchema(store)
  const [, first, action, extra] = path.split('/')
  if (extra !== undefined) return fail(404, 'Unknown trim endpoint.')
  if (!first) {
    if (method === 'GET') {
      const recording = query.get('recording') ?? ''
      if (!/^[a-f0-9]{32}$/.test(recording)) fail(400, 'Choose a recording.')
      return { status: 200, body: recordingEditStatus(store, current, recording) }
    }
    if (method === 'POST') {
      const input = await parse(dvrEditCreateSchema)
      return { status: 201, body: await createRecordingEdit(store, fresh(), input, device, fresh) }
    }
  } else if (first === 'preview' && !action && method === 'POST') {
    const input = await parse(dvrEditPreviewSchema)
    const preview = await previewRecordingEdit(store, fresh(), input)
    fresh()
    return { status: 200, body: preview }
  } else if (/^[a-f0-9]{32}$/.test(first)) {
    if (!action && method === 'GET')
      return { status: 200, body: recordingEditJob(store, current, first) }
    if (action === 'cancel' && method === 'POST') {
      await parse(emptySchema)
      return { status: 200, body: cancelRecordingEdit(store, fresh(), first) }
    }
    if (action === 'retry' && method === 'POST') {
      await parse(emptySchema)
      return { status: 200, body: retryRecordingEdit(store, fresh(), first) }
    }
  }
  return fail(404, 'Unknown trim endpoint.')
}
