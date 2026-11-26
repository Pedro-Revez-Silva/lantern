/**
 * Core of reviewed multi-episode ranges (docs/combined-episode-segments.md).
 *
 * This module owns the immutable claim of a registered combined physical file
 * and its two to eight segment relations, the episode-relative timeline math
 * used by bounded Auto rendering, the shared playable resolver, caption
 * clipping, server-issued progress grants and the per-segment viewing-source
 * association. Registration (navigation, review, confirmation) lives in
 * combined-episodes.ts; serving lives in playback.ts.
 *
 * It never imports playback.ts, domain.ts or media-versions.ts, so those may
 * import it without cycles.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { Store, fail, type Row } from './store.ts'
import { inside, mediaPath } from './media-paths.ts'
import { ensureLibrarySchema, resolveLibraries, type ResolvedLibrary } from './library-sources.ts'
import {
  COMBINED_LIMITS,
  fileVersionKey,
  segmentVersionKey,
  type Playable,
} from '../lib/combined-episodes.ts'
import { ensureCatalogueIdentitySchema } from './catalogue-identities.ts'
import { partsMemberInvolved, partsPlayables } from './episode-parts-store.ts'
import { partsVersionKey } from '../lib/episode-parts.ts'
import { downloadOriginValid, isDownloadOrigin } from './combined-download-origin.ts'

/** Renderer/contract version bound into every derived cache key. */
export const SEGMENT_CONTRACT = 1
export const SEGMENT_CHUNK = 8
const GRANT_MS = 12 * 3600000
/** Storage bound of ranges per registered file (also the registration bound). */
export const MAX_SEGMENTS = COMBINED_LIMITS.maxRanges

// ------------------------------------------------------------------- schema

const ensured = new WeakSet<Store>()
/** Idempotent; side tables only. Never changes existing rows. */
export function ensureSegmentSchema(store: Store) {
  if (ensured.has(store)) return
  ensureCatalogueIdentitySchema(store)
  ensureLibrarySchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS combined_episode_sets (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      title_id TEXT NOT NULL REFERENCES titles(id),
      library_id TEXT NOT NULL, library_digest TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      timeline TEXT NOT NULL, timeline_digest TEXT NOT NULL,
      contract INTEGER NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      preview_id TEXT NOT NULL UNIQUE,
      evidence TEXT, eligibility TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS combined_episode_sets_identity ON combined_episode_sets(device,inode);
    CREATE INDEX IF NOT EXISTS combined_episode_sets_title ON combined_episode_sets(title_id);
    ${segmentsTable('IF NOT EXISTS episode_file_segments')};
    ${SEGMENT_OBJECTS}
    CREATE TRIGGER IF NOT EXISTS combined_episode_sets_no_update BEFORE UPDATE ON combined_episode_sets
      BEGIN SELECT RAISE(ABORT,'Combined episode registrations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS combined_episode_sets_no_delete BEFORE DELETE ON combined_episode_sets
      BEGIN SELECT RAISE(ABORT,'Combined episode registrations are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_segment_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      segment_id TEXT NOT NULL REFERENCES episode_file_segments(id),
      title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL,
      position REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL,
      progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,segment_id)
    );
    CREATE INDEX IF NOT EXISTS episode_segment_progress_item ON episode_segment_progress(profile_id,item_id,progress_order);
    CREATE TABLE IF NOT EXISTS episode_segment_viewings (
      profile_id TEXT NOT NULL REFERENCES profiles(id), session_key TEXT NOT NULL,
      segment_id TEXT NOT NULL REFERENCES episode_file_segments(id),
      title_id TEXT NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_key)
    );
    CREATE TRIGGER IF NOT EXISTS episode_segment_viewings_no_update BEFORE UPDATE ON episode_segment_viewings
      BEGIN SELECT RAISE(ABORT,'Segment viewing associations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_segment_viewings_no_delete BEFORE DELETE ON episode_segment_viewings
      BEGIN SELECT RAISE(ABORT,'Segment viewing associations are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_segment_grants (
      token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device TEXT NOT NULL,
      segment_id TEXT NOT NULL, file_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
      timeline_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_segment_grants_profile ON episode_segment_grants(profile_id,created_at);
    CREATE TABLE IF NOT EXISTS combined_episode_staging (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('directory','candidate','preview')),
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      library_id TEXT NOT NULL, library_digest TEXT NOT NULL,
      path TEXT NOT NULL, relative TEXT NOT NULL,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}', digest TEXT,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, set_id TEXT
    );
    CREATE INDEX IF NOT EXISTS combined_episode_staging_profile ON combined_episode_staging(profile_id,kind,created_at);
  `)
  // A database written before more than two ranges were supported keeps its
  // rows, ids and children; only the ordinal bound of its table changes.
  if (segmentSchemaVersion(store) === 1) upgradeLegacySegments(store)
  // Created inside a caller's transaction, the tables vanish if it rolls back:
  // remember them only once committed (startup creates them outside any transaction).
  if (!store.db.isTransaction) ensured.add(store)
}

// ------------------------------------------------------- storage versions
//
// Version 1 (two-range releases): `episode_file_segments.ordinal` was
// `CHECK(ordinal IN (1,2))`. Version 2: `CHECK(ordinal BETWEEN 1 AND 8)`.
// Nothing else about the table, its rows, ids, unique keys, index or
// append-only triggers differs. The version is read from the table's own
// stored definition, so it can never disagree with the constraint SQLite
// enforces; an unrecognised definition is refused rather than guessed.

export const SEGMENT_SCHEMA_VERSION = 2
const SEGMENT_COLUMNS =
  'rowid,id,set_id,ordinal,title_id,episode_id,first_frame,end_frame,requested_start,requested_end,episode_snapshot'
function segmentsTable(name: string) {
  return `CREATE TABLE ${name} (
      id TEXT PRIMARY KEY,
      set_id TEXT NOT NULL REFERENCES combined_episode_sets(id),
      ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND ${MAX_SEGMENTS}),
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      first_frame INTEGER NOT NULL CHECK(first_frame>=0),
      end_frame INTEGER NOT NULL CHECK(end_frame>first_frame),
      requested_start REAL NOT NULL, requested_end REAL NOT NULL,
      episode_snapshot TEXT NOT NULL,
      UNIQUE(set_id,ordinal), UNIQUE(set_id,episode_id)
    )`
}
/** The index and append-only triggers of `episode_file_segments` (identical in every version). */
const SEGMENT_OBJECTS = `
    CREATE INDEX IF NOT EXISTS episode_file_segments_episode ON episode_file_segments(episode_id);
    CREATE TRIGGER IF NOT EXISTS episode_file_segments_no_update BEFORE UPDATE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_file_segments_no_delete BEFORE DELETE ON episode_file_segments
      BEGIN SELECT RAISE(ABORT,'Reviewed episode ranges are immutable.'); END;`
const SEGMENT_OBJECT_NAMES = [
  'episode_file_segments_episode',
  'episode_file_segments_no_delete',
  'episode_file_segments_no_update',
]
/** Tables whose foreign keys point at `episode_file_segments`, plus the table itself. */
const SEGMENT_FK_TABLES = [
  'episode_file_segments',
  'episode_segment_progress',
  'episode_segment_viewings',
]
const UPGRADE_AT_STARTUP =
  'Lantern must upgrade its reviewed episode range storage once, when it starts. Restart Lantern; nothing was changed.'
const UPGRADE_FAILED =
  'Lantern could not upgrade its reviewed episode range storage safely, so nothing was changed.'

/** 1 (two-range), 2 (current) or null when the table does not exist yet. */
export function segmentSchemaVersion(store: Store): 1 | 2 | null {
  const row = store.one(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='episode_file_segments'",
  )
  if (!row) return null
  const sql = String(row.sql)
    .replace(/["`\[\]\s]/g, '')
    .toLowerCase()
  if (sql.includes('check(ordinalin(1,2))')) return 1
  if (sql.includes(`check(ordinalbetween1and${MAX_SEGMENTS})`)) return 2
  throw new Error('Unrecognised reviewed episode range storage. Lantern will not guess its rules.')
}
const rowsDigest = (store: Store, sql: string) =>
  createHash('sha256')
    .update(JSON.stringify(store.all(sql)))
    .digest('hex')
/** Content of the segment table and of every table that references it. */
function segmentState(store: Store, table: string) {
  return [
    rowsDigest(store, `SELECT ${SEGMENT_COLUMNS} FROM ${table} ORDER BY rowid`),
    rowsDigest(store, 'SELECT rowid,* FROM episode_segment_progress ORDER BY rowid'),
    rowsDigest(store, 'SELECT rowid,* FROM episode_segment_viewings ORDER BY rowid'),
  ].join(':')
}

/**
 * Version 1 → 2, following SQLite's documented procedure for schema changes
 * ALTER TABLE cannot make (sqlite.org/lang_altertable.html, "Making Other
 * Kinds Of Table Schema Changes"): with foreign key enforcement off for this
 * connection, in one IMMEDIATE transaction, create the new table, copy every
 * row (rowid included) unchanged, drop the old table, rename the new one,
 * recreate its index and triggers, then verify foreign keys and every row of
 * the table and of its child tables before committing. No row is updated or
 * deleted (so no append-only trigger is bypassed and no child is cascaded);
 * the old table's triggers are dropped with it and recreated identically. Any
 * error or mismatch rolls the whole upgrade back. Enforcement is restored.
 *
 * A pragma cannot change foreign key enforcement inside a transaction, so a
 * first lazy call inside a caller's transaction refuses (with no writes)
 * instead of upgrading; startup always runs this outside a transaction.
 */
function upgradeLegacySegments(store: Store) {
  if (store.db.isTransaction) fail(503, UPGRADE_AT_STARTUP)
  const enforced = Number(store.one('PRAGMA foreign_keys')?.foreign_keys) === 1
  store.db.exec('PRAGMA foreign_keys=OFF')
  try {
    store.transaction(() => {
      // Another connection may have upgraded while this one waited for the lock.
      if (segmentSchemaVersion(store) !== 1) return
      const objects = store
        .all(
          "SELECT name FROM sqlite_master WHERE tbl_name='episode_file_segments' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name",
        )
        .map((r) => r.name as string)
      if (JSON.stringify(objects) !== JSON.stringify(SEGMENT_OBJECT_NAMES))
        throw new Error(UPGRADE_FAILED)
      const before = segmentState(store, 'episode_file_segments')
      store.db.exec(segmentsTable('episode_file_segments_v2'))
      store.db.exec(
        `INSERT INTO episode_file_segments_v2 (${SEGMENT_COLUMNS}) SELECT ${SEGMENT_COLUMNS} FROM episode_file_segments ORDER BY rowid`,
      )
      if (segmentState(store, 'episode_file_segments_v2') !== before)
        throw new Error(UPGRADE_FAILED)
      store.db.exec('DROP TABLE episode_file_segments')
      store.db.exec('ALTER TABLE episode_file_segments_v2 RENAME TO episode_file_segments')
      store.db.exec(SEGMENT_OBJECTS)
      const after = store
        .all(
          "SELECT name FROM sqlite_master WHERE tbl_name='episode_file_segments' AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name",
        )
        .map((r) => r.name as string)
      if (
        segmentSchemaVersion(store) !== 2 ||
        JSON.stringify(after) !== JSON.stringify(SEGMENT_OBJECT_NAMES) ||
        segmentState(store, 'episode_file_segments') !== before ||
        SEGMENT_FK_TABLES.some((table) => store.all(`PRAGMA foreign_key_check(${table})`).length)
      )
        throw new Error(UPGRADE_FAILED)
    })
  } finally {
    if (enforced) store.db.exec('PRAGMA foreign_keys=ON')
  }
}

// ----------------------------------------------------------------- identity

export type Identity = { device: string; inode: string; size: string; mtime: string }
export function identityOf(path: string) {
  const info = statSync(path, { bigint: true })
  return {
    identity: {
      device: String(info.dev),
      inode: String(info.ino),
      size: String(info.size),
      mtime: String(info.mtimeNs),
    } satisfies Identity,
    nlink: Number(info.nlink),
    regular: info.isFile(),
  }
}
export const sameIdentity = (a: Identity, b: Row | Identity) =>
  a.device === b.device && a.inode === b.inode && a.size === b.size && a.mtime === b.mtime

export function libraryDigest(library: ResolvedLibrary) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'combined-library-v1',
        library.id,
        library.kind,
        library.legacy,
        library.path,
        library.physical,
        library.exclusions,
      ]),
    )
    .digest('hex')
}
/** The configured, online, valid series/mixed library containing `path`, if any. */
export function libraryFor(store: Store, libraryId: string, path?: string) {
  const library = resolveLibraries(store).libraries.find((l) => l.id === libraryId)
  if (!library || !library.online || library.problem || !library.physical) return null
  if (library.kind === 'movies') return null
  if (path && (!inside(library.physical, path) || library.exclusions.some((x) => inside(x, path))))
    return null
  return library
}

/** The registration whose physical file is `fileId`, if any. */
export function claimByFile(store: Store, fileId: string) {
  ensureSegmentSchema(store)
  return store.one('SELECT * FROM combined_episode_sets WHERE file_id=?', fileId)
}
/**
 * The registration claiming this canonical path or this physical identity
 * (device and inode, so hard links and renames are recognised). `path` must be
 * a real path; `identity` the current lstat of it when available.
 */
export function claimFor(
  store: Store,
  path: string,
  identity?: Pick<Identity, 'device' | 'inode'> | null,
) {
  ensureSegmentSchema(store)
  return identity
    ? store.one(
        'SELECT * FROM combined_episode_sets WHERE path=? OR (device=? AND inode=?) LIMIT 1',
        path,
        identity.device,
        identity.inode,
      )
    : store.one('SELECT * FROM combined_episode_sets WHERE path=? LIMIT 1', path)
}
/** Resolves `path` (if it exists) and checks it and its identity against every claim. */
export function claimForPath(store: Store, path: string) {
  let real = path,
    identity: Identity | null = null
  try {
    real = realpathSync(path)
    identity = identityOf(real).identity
  } catch {
    /* A missing path can still match a claimed path string. */
  }
  return claimFor(store, real, identity) ?? (real !== path ? claimFor(store, path) : undefined)
}
/** Shared refusal for raw/correction/import paths. Same message whatever the reason. */
export function assertUnclaimed(store: Store, path: string, message: string, status = 404) {
  if (claimForPath(store, path)) fail(status, message)
}

/** A second file row or pathname never turns a claimed inode into a whole file. */
export function wholeFileAllowed(store: Store, fileId: string, path: string) {
  // A reviewed part (episode-parts-store.ts), or any link to its bytes, is never a whole file.
  return (
    !claimByFile(store, fileId) &&
    !claimForPath(store, path) &&
    !partsMemberInvolved(store, fileId, path)
  )
}

export type SetValidity =
  | { ok: true; path: string }
  | { ok: false; reason: 'missing' | 'replaced' | 'library' | 'download' }
/**
 * Whether a registration's physical source is attested now: catalogue row
 * present, same canonical path inside the same valid library configuration
 * (or, for a download origin, the same attested local download root),
 * a regular non-symlink file with the exact reviewed stat identity. Changed
 * bytes, moves, renames and offline libraries all make it unavailable; nothing
 * here re-attests a changed file.
 */
export function setValidity(store: Store, set: Row): SetValidity {
  const file = store.one('SELECT present,path FROM files WHERE id=?', set.file_id)
  if (!file || file.present !== 1 || file.path !== set.path) return { ok: false, reason: 'missing' }
  if (isDownloadOrigin(set)) {
    // A reviewed combined-download import (combined-download-origin.ts): its own
    // attested local download root and mapping, checked afresh; never a library.
    if (!downloadOriginValid(store, set)) return { ok: false, reason: 'download' }
  } else {
    const library = libraryFor(store, set.library_id, set.path)
    if (!library || libraryDigest(library) !== set.library_digest)
      return { ok: false, reason: 'library' }
  }
  try {
    if (!lstatSync(set.path).isFile() || realpathSync(set.path) !== set.path)
      return { ok: false, reason: 'missing' }
    mediaPath(store, set.path)
    const now = identityOf(set.path)
    if (!now.regular) return { ok: false, reason: 'missing' }
    if (!sameIdentity(now.identity, set)) return { ok: false, reason: 'replaced' }
  } catch {
    return { ok: false, reason: 'missing' }
  }
  return { ok: true, path: set.path }
}

// ----------------------------------------------------------------- timeline

export type Timeline = {
  version: 1
  /** Container start_time in microseconds: the source (player) clock's zero. */
  formatStartUs: number
  duration: number
  video: {
    index: number
    codec: string
    width: number
    height: number
    tbNum: number
    tbDen: number
    fpsNum: number
    fpsDen: number
    /** PTS (stream time base) of the first presented frame. */
    originPts: number
    frames: number
  }
  audio: {
    index: number
    codec: string
    sampleRate: number
    channels: number
    tbNum: number
    tbDen: number
    startPts: number
    endPts: number
  }[]
  subtitles: { index: number; codec: string; text: boolean }[]
}
export const parseTimeline = (text: string) => JSON.parse(text) as Timeline
/** Seconds of `frames` frames, computed as one rational division. */
const framesSeconds = (t: Timeline, frames: number) => (frames * t.video.fpsDen) / t.video.fpsNum
/** Absolute PTS seconds of frame `k` (the clock FFmpeg uses with -copyts). */
export const frameAbsolute = (t: Timeline, k: number) =>
  (t.video.originPts * t.video.tbNum) / t.video.tbDen + framesSeconds(t, k)
/** Source (player) clock seconds of frame `k`: relative to the container start. */
export const frameClock = (t: Timeline, k: number) => frameAbsolute(t, k) - t.formatStartUs / 1e6
/** Episode-relative duration of frames [a, b). */
export const rangeDuration = (t: Timeline, a: number, b: number) => framesSeconds(t, b - a)
/**
 * Frames whose source-clock presentation time lies in the requested half-open
 * interval [start, end): first frame and end-exclusive frame. One microsecond
 * tolerance absorbs decimal input of an exact frame time.
 */
export function effectiveFrames(t: Timeline, start: number, end: number) {
  const zero = frameClock(t, 0),
    rate = t.video.fpsNum / t.video.fpsDen
  const first = Math.max(0, Math.ceil((start - zero) * rate - 1e-6))
  const last = Math.max(0, Math.ceil((end - zero) * rate - 1e-6))
  return { first, end: last }
}
/**
 * Half-open partition of a segment into eight-second chunks. Chunk `i` owns
 * the frames whose relative time lies in [8i, 8i+8), so independent renders
 * never drop or duplicate a frame. The final chunk is shortened.
 */
export function chunkPlan(t: Timeline, a: number, b: number) {
  const fn = t.video.fpsNum,
    fd = t.video.fpsDen
  const at = (i: number) => Math.min(b, a + Math.ceil((SEGMENT_CHUNK * i * fn) / fd))
  const count = Math.ceil(((b - a) * fd) / (SEGMENT_CHUNK * fn))
  return {
    count,
    chunk(i: number) {
      const f0 = at(i),
        f1 = at(i + 1)
      return {
        f0,
        f1,
        /** Episode-relative start and duration of this chunk. */
        start: framesSeconds(t, f0 - a),
        duration: framesSeconds(t, f1 - f0),
      }
    },
  }
}

// ------------------------------------------------------------ segment rows

export type SegmentRow = {
  id: string
  set_id: string
  ordinal: number
  title_id: string
  episode_id: string
  first_frame: number
  end_frame: number
  requested_start: number
  requested_end: number
  file_id: string
  file_rowid: number
  set: Row
}
function segmentRows(store: Store, where: string, ...values: string[]): SegmentRow[] {
  ensureSegmentSchema(store)
  const sets = new Map<string, Row>()
  return store
    .all(
      `SELECT s.*,c.file_id,f.rowid file_rowid FROM episode_file_segments s
       JOIN combined_episode_sets c ON c.id=s.set_id JOIN files f ON f.id=c.file_id
       WHERE ${where} ORDER BY f.rowid,s.ordinal`,
      ...values,
    )
    .map((row) => {
      if (!sets.has(row.set_id))
        sets.set(
          row.set_id,
          store.one('SELECT * FROM combined_episode_sets WHERE id=?', row.set_id)!,
        )
      return { ...(row as SegmentRow), set: sets.get(row.set_id)! }
    })
}
export const segmentById = (store: Store, segmentId: string) =>
  segmentRows(store, 's.id=?', segmentId)[0]
export const segmentsOfTitle = (store: Store, titleId: string) =>
  segmentRows(store, 's.title_id=?', titleId)
/** True when the episode has any registered range, valid or not. */
export function segmentManaged(store: Store, episodeId: string) {
  ensureSegmentSchema(store)
  return !!store.one('SELECT 1 FROM episode_file_segments WHERE episode_id=? LIMIT 1', episodeId)
}
/** Segment rows with validity computed once per registration. */
export function segmentsWithValidity(store: Store, titleId: string) {
  const memo = new Map<string, SetValidity>()
  return segmentsOfTitle(store, titleId).map((row) => {
    if (!memo.has(row.set_id)) memo.set(row.set_id, setValidity(store, row.set))
    const timeline = parseTimeline(row.set.timeline)
    return {
      row,
      timeline,
      validity: memo.get(row.set_id)!,
      duration: rangeDuration(timeline, row.first_frame, row.end_frame),
      start: frameClock(timeline, row.first_frame),
      end: frameClock(timeline, row.end_frame),
    }
  })
}

/** Physical files of a title registered as combined sources (never whole-file playables). */
export function claimedFileIds(store: Store, titleId: string) {
  ensureSegmentSchema(store)
  return new Set(
    store
      .all('SELECT file_id FROM combined_episode_sets WHERE title_id=?', titleId)
      .map((r) => r.file_id as string),
  )
}
/**
 * Shared playable resolver. For each episode of a title, the ordered list of
 * valid playables: whole files (`files.episode_id`) and valid reviewed ranges,
 * merged by physical catalogue order (`files.rowid`, then range ordinal).
 * Registered combined files are never whole-file playables; every range of a
 * file is omitted while its source is missing, replaced, moved or offline.
 */
export function episodePlayables(store: Store, titleId: string, readableFiles: Row[]) {
  const map = new Map<string, (Playable & { order: number; ordinal: number })[]>()
  const push = (episodeId: string, value: Playable & { order: number; ordinal: number }) => {
    const list = map.get(episodeId) ?? []
    list.push(value)
    map.set(episodeId, list)
  }
  for (const f of readableFiles)
    if (f.episode_id && wholeFileAllowed(store, f.id, f.path))
      push(f.episode_id, {
        kind: 'file',
        fileId: f.id,
        segmentId: null,
        versionKey: fileVersionKey(f.id),
        duration: Number(f.duration) || 0,
        order: Number(f.rowid ?? 0),
        ordinal: 0,
      })
  for (const s of segmentsWithValidity(store, titleId))
    if (s.validity.ok)
      push(s.row.episode_id, {
        kind: 'segment',
        fileId: s.row.file_id,
        segmentId: s.row.id,
        versionKey: segmentVersionKey(s.row.id),
        duration: s.duration,
        order: s.row.file_rowid,
        ordinal: s.row.ordinal,
      })
  // A valid reviewed multipart episode is one playable at its first member's order.
  for (const p of partsPlayables(store, titleId))
    push(p.set.episode_id, {
      kind: 'parts',
      fileId: p.members[0].file_id,
      segmentId: null,
      partsId: p.set.id,
      versionKey: partsVersionKey(p.set.id),
      duration: p.duration,
      order: p.order,
      ordinal: 0,
    })
  for (const list of map.values()) list.sort((x, y) => x.order - y.order || x.ordinal - y.ordinal)
  return map
}

// ----------------------------------------------------------------- captions

type Cue = { start: number; end: number; settings: string; text: string[] }
const TIMING =
  /^\s*((?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s+-->\s+((?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{1,3})(.*)$/
const seconds = (value: string) => {
  const parts = value.replace(',', '.').split(':').map(Number)
  return parts.reduce((total, part) => total * 60 + part, 0)
}
const stamp = (value: number) => {
  const ms = Math.max(0, Math.round(value * 1000))
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0')}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}
const MAX_CUES = 20000
const MALFORMED = 'This caption file could not be read safely, so it is not shown.'
/**
 * Bounded SRT/WebVTT parser. Malformed timing refuses the whole file rather
 * than showing a partial or unbounded result.
 */
export function parseCaptions(text: string, format: 'srt' | 'vtt') {
  const blocks = text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
  const header: string[] = [],
    cues: Cue[] = []
  for (const [i, raw] of blocks.entries()) {
    const lines = raw.split('\n').filter((l, n, all) => n < all.length - 1 || l.trim() !== '')
    if (!lines.length || !lines.some((l) => l.trim())) continue
    if (format === 'vtt' && i === 0) {
      if (!/^WEBVTT(?:[ \t].*)?$/.test(lines[0])) fail(409, MALFORMED)
      continue
    }
    if (format === 'vtt' && /^(NOTE)(\s|$)/.test(lines[0])) continue
    if (format === 'vtt' && /^(STYLE|REGION)(\s|$)/.test(lines[0])) {
      if (!cues.length) header.push(lines.join('\n'))
      continue
    }
    const at = lines.findIndex((l) => l.includes('-->'))
    if (at < 0 || at > 1) {
      if (format === 'srt') fail(409, MALFORMED)
      continue
    }
    const m = TIMING.exec(lines[at]) ?? fail(409, MALFORMED)
    const start = seconds(m[1]),
      end = seconds(m[2])
    if (!Number.isFinite(start) || !Number.isFinite(end)) fail(409, MALFORMED)
    if (cues.length >= MAX_CUES) fail(409, 'This caption file has too many cues to show safely.')
    cues.push({
      start,
      end,
      settings: format === 'vtt' ? m[3].trim() : '',
      text: lines.slice(at + 1).map((l) => l.replaceAll('-->', '→')),
    })
  }
  return { header, cues }
}
/**
 * Cues intersecting the source-clock range [start, end), clipped to it and
 * shifted so `start` is zero. A cue active at `start` begins at zero; one
 * crossing `end` stops at the episode's duration. Nothing outside escapes.
 */
export function clipCaptions(text: string, format: 'srt' | 'vtt', start: number, end: number) {
  const parsed = parseCaptions(text, format)
  const out = ['WEBVTT', '', ...parsed.header.flatMap((h) => [h, ''])]
  for (const cue of parsed.cues) {
    const from = Math.max(cue.start, start) - start,
      to = Math.min(cue.end, end) - start
    if (Math.round(to * 1000) <= Math.round(from * 1000)) continue
    out.push(
      `${stamp(from)} --> ${stamp(to)}${cue.settings ? ` ${cue.settings}` : ''}`,
      ...cue.text,
      '',
    )
  }
  return out.join('\n') + '\n'
}

// ---------------------------------------------------------- grants/history

const hash = (token: string) => createHash('sha256').update(token).digest('hex')
/** Issues a bounded, source-bound progress grant for one segment playback start. */
export function issueGrant(
  store: Store,
  input: {
    profileId: string
    device: string
    segment: SegmentRow
    timelineDigest: string
  },
  now = Date.now(),
) {
  ensureSegmentSchema(store)
  const token = randomBytes(24).toString('hex')
  store.transaction(() => {
    store.run('DELETE FROM episode_segment_grants WHERE expires_at<?', now)
    store.run(
      'DELETE FROM episode_segment_grants WHERE profile_id=? AND token_hash NOT IN (SELECT token_hash FROM episode_segment_grants WHERE profile_id=? ORDER BY created_at DESC LIMIT 63)',
      input.profileId,
      input.profileId,
    )
    store.run(
      'INSERT INTO episode_segment_grants (token_hash,profile_id,device,segment_id,file_id,title_id,item_id,timeline_digest,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      hash(token),
      input.profileId,
      input.device,
      input.segment.id,
      input.segment.file_id,
      input.segment.title_id,
      input.segment.episode_id,
      input.timelineDigest,
      now,
      now + GRANT_MS,
    )
  })
  return token
}
/** The grant row when `token` was issued to exactly this profile, device and segment. */
export function grantFor(
  store: Store,
  token: string,
  expected: { profileId: string; device: string; segment: SegmentRow },
  now = Date.now(),
) {
  ensureSegmentSchema(store)
  if (!/^[a-f0-9]{48}$/.test(token)) return undefined
  const row = store.one('SELECT * FROM episode_segment_grants WHERE token_hash=?', hash(token))
  if (
    !row ||
    row.expires_at <= now ||
    row.profile_id !== expected.profileId ||
    row.device !== expected.device ||
    row.segment_id !== expected.segment.id ||
    row.file_id !== expected.segment.file_id ||
    row.title_id !== expected.segment.title_id ||
    row.item_id !== expected.segment.episode_id ||
    row.timeline_digest !== expected.segment.set.timeline_digest
  )
    return undefined
  return row
}
/** Segment a viewing-session key is bound to, if any. */
export function viewingSegment(store: Store, profileId: string, key: string) {
  ensureSegmentSchema(store)
  return store.one(
    'SELECT segment_id FROM episode_segment_viewings WHERE profile_id=? AND session_key=?',
    profileId,
    key,
  )?.segment_id as string | undefined
}
