import { statSync } from 'node:fs'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  MEDIA_EDITIONS,
  versionDisplayName,
  type MediaEdition,
  type MediaVersion,
  type MediaVersionAdmin,
  type MediaVersionAdminFile,
  type MediaVersionEvent,
  type MediaVersionList,
  type MediaVersionResume,
} from '../lib/media-versions.ts'
import { Store, fail, id, type Row } from './store.ts'
import { requireManager, titleRow, writeProgress } from './domain.ts'
import { assertFileLibrary, playableLibraryAllowed } from './library-access.ts'
import { mediaPath, readableMedia } from './media-paths.ts'
import { ensureLibrarySchema } from './library-sources.ts'
import { startPlayback } from './playback.ts'
import {
  claimByFile,
  ensureSegmentSchema,
  grantFor,
  rangeDuration,
  parseTimeline,
  segmentById,
  segmentsWithValidity,
  viewingSegment,
  wholeFileAllowed,
} from './episode-segments.ts'
import { fileVersionKey, segmentVersionKey } from '../lib/combined-episodes.ts'
import { partsVersionKey, PARTS_CONTRACT } from '../lib/episode-parts.ts'
import {
  ensurePartsSchema,
  partsMemberByFile,
  partsPlayables,
  viewingParts,
} from './episode-parts-store.ts'
import {
  PARTS_CLIENT_REFUSAL,
  savePartsProgress,
  startPartsPlayback,
} from './episode-parts-playback.ts'
import { preferUpgraded, promotionsFor, upgradeResume } from './acquisition-upgrade-defaults.ts'

/*
 * Alternate files ("versions") for one movie or one episode.
 *
 * Versions are the existing `files` rows of a title (movie) or of one episode
 * (series). This module never moves, renames or rewrites a file row: labels,
 * label history and per-version progress live in side tables keyed by the
 * unchanged file id, so file/title/episode identities, provenance
 * (`file_episode_sources`, `download_files`) and viewing history stay as they
 * are. See docs/media-versions.md.
 */

const ensured = new WeakSet<Store>()
/** Idempotent schema extension. Entry points call it lazily. */
export function ensureMediaVersionsSchema(store: Store) {
  if (ensured.has(store)) return
  ensureLibrarySchema(store)
  ensureSegmentSchema(store)
  ensurePartsSchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS media_version_labels (
      file_id TEXT PRIMARY KEY REFERENCES files(id),label TEXT,edition TEXT,note TEXT,
      revision INTEGER NOT NULL,actor_id TEXT NOT NULL REFERENCES profiles(id),updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS media_version_events (
      id TEXT PRIMARY KEY,file_id TEXT NOT NULL REFERENCES files(id),title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT,actor_id TEXT NOT NULL REFERENCES profiles(id),action TEXT NOT NULL CHECK(action IN ('label','clear')),
      before TEXT NOT NULL,after TEXT NOT NULL,at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS media_version_events_file ON media_version_events(file_id,at);
    CREATE TABLE IF NOT EXISTS media_version_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),file_id TEXT NOT NULL REFERENCES files(id),
      title_id TEXT NOT NULL REFERENCES titles(id),item_id TEXT NOT NULL,position REAL NOT NULL,
      duration REAL NOT NULL,completed INTEGER NOT NULL,progress_order INTEGER NOT NULL,updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,file_id)
    );
    CREATE INDEX IF NOT EXISTS media_version_progress_item ON media_version_progress(profile_id,item_id,progress_order);
  `)
  ensured.add(store)
}

// ------------------------------------------------------------------ helpers

const CONTAINERS: Record<string, string> = {
  'video/mp4': 'MP4',
  'video/x-matroska': 'Matroska',
  'video/webm': 'WebM',
  'video/quicktime': 'QuickTime',
}
const container = (mime: string) => CONTAINERS[mime] ?? 'Video file'
const origin = (value: string): MediaVersion['origin'] =>
  value === 'library' || value === 'download' || value === 'demo' ? value : 'other'
const edition = (value: unknown): MediaEdition | null =>
  MEDIA_EDITIONS.includes(value as MediaEdition) ? (value as MediaEdition) : null

/** Title + item (title id for movies, episode id for series) the profile may see. */
function mediaItem(store: Store, profile: Profile, titleId: string, episodeId: string | null) {
  const title = titleRow(store, profile, titleId)
  if (title.kind === 'series') {
    if (!episodeId) return fail(400, 'Choose an episode.')
    if (!store.one('SELECT id FROM episodes WHERE id=? AND title_id=?', episodeId, titleId))
      return fail(404, 'This episode is not available for this title.')
    return { title, episodeId, itemId: episodeId }
  }
  if (episodeId) return fail(404, 'This episode is not available for this title.')
  return { title, episodeId: null, itemId: title.id as string }
}

/** Present, authorized files of one item in stable catalogue order (`rowid`). */
function availableFiles(store: Store, titleId: string, episodeId: string | null) {
  return store
    .all(
      'SELECT rowid,* FROM files WHERE title_id=? AND present=1 AND episode_id IS ? ORDER BY rowid',
      titleId,
      episodeId,
    )
    .filter((f) => wholeFileAllowed(store, f.id, f.path) && readableMedia(store, f.path))
}
/** Valid reviewed ranges of one episode, in physical catalogue order. */
function availableSegments(store: Store, titleId: string, episodeId: string | null) {
  if (!episodeId) return []
  return segmentsWithValidity(store, titleId).filter(
    (s) => s.row.episode_id === episodeId && s.validity.ok,
  )
}
type Entry =
  | { kind: 'file'; key: string; order: number; ordinal: number; file: Row }
  | {
      kind: 'parts'
      key: string
      order: number
      ordinal: number
      /** The first member: a catalogue reference only, never opened alone. */
      file: Row
      parts: ReturnType<typeof partsPlayables>[number]
    }
  | {
      kind: 'segment'
      key: string
      order: number
      ordinal: number
      file: Row
      segment: ReturnType<typeof availableSegments>[number]
    }
/** Whole files and valid ranges merged by `files.rowid`, then range ordinal. */
function entries(store: Store, titleId: string, episodeId: string | null): Entry[] {
  const list: Entry[] = availableFiles(store, titleId, episodeId).map((file) => ({
    kind: 'file',
    key: fileVersionKey(file.id),
    order: Number(file.rowid),
    ordinal: 0,
    file,
  }))
  for (const segment of availableSegments(store, titleId, episodeId))
    list.push({
      kind: 'segment',
      key: segmentVersionKey(segment.row.id),
      order: segment.row.file_rowid,
      ordinal: segment.row.ordinal,
      file: store.one('SELECT * FROM files WHERE id=?', segment.row.file_id)!,
      segment,
    })
  // Reviewed multipart episodes: one logical version at its first member's order.
  if (episodeId)
    for (const parts of partsPlayables(store, titleId))
      if (parts.set.episode_id === episodeId)
        list.push({
          kind: 'parts',
          key: partsVersionKey(parts.set.id),
          order: parts.order,
          ordinal: 0,
          file: store.one('SELECT * FROM files WHERE id=?', parts.members[0].file_id)!,
          parts,
        })
  // A confirmed upgrade's file leads its own item; otherwise catalogue order.
  return preferUpgraded(
    promotionsFor(store, titleId),
    episodeId,
    list.sort((a, b) => a.order - b.order || a.ordinal - b.ordinal),
    (e) => (e.kind === 'file' ? (e.file.id as string) : null),
  )
}
/** The default source of one item (no profile state), for reviewed upgrades. */
export function defaultVersionEntry(store: Store, titleId: string, episodeId: string | null) {
  ensureMediaVersionsSchema(store)
  return entries(store, titleId, episodeId)[0]
}

function size(store: Store, path: string) {
  try {
    return statSync(mediaPath(store, path)).size
  } catch {
    return null
  }
}
function sidecars(store: Store, fileId: string) {
  return store
    .all('SELECT id,language,label,path FROM subtitles WHERE file_id=? ORDER BY rowid', fileId)
    .filter((s) => readableMedia(store, s.path))
    .map(({ id, language, label }) => ({ id, language, label }))
}
function libraryNames(store: Store) {
  return new Map(
    store.all('SELECT id,name FROM library_sources').map((r) => [r.id as string, r.name as string]),
  )
}
function labels(store: Store, fileIds: string[]) {
  if (!fileIds.length) return new Map<string, Row>()
  return new Map(
    store
      .all(
        `SELECT l.*,p.name actor_name FROM media_version_labels l LEFT JOIN profiles p ON p.id=l.actor_id WHERE l.file_id IN (${fileIds.map(() => '?').join(',')})`,
        ...fileIds,
      )
      .map((r) => [r.file_id as string, r]),
  )
}

/**
 * Resume bookkeeping for one profile and item.
 *
 * The ordinary `progress` row stays the item's single "continue watching"
 * state. Each version-aware save also records the file in
 * `media_version_progress` with the `progress.activity_order` it produced. If
 * the ordinary row is newer than every version row, the last write came from a
 * version-unaware path (an older client, which always plays the default file,
 * or a manual watched toggle): it then belongs to the default file only, and
 * other versions' older positions are treated as superseded.
 */
function resumeState(store: Store, profile: Profile, titleId: string, itemId: string) {
  const ordinary = store.one(
    'SELECT position,duration,completed,activity_order FROM progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profile.id,
    itemId,
    titleId,
  )
  // Whole-file and reviewed-range positions are separate rows; one ordering.
  const rows = [
    ...store
      .all(
        'SELECT * FROM media_version_progress WHERE profile_id=? AND item_id=? AND title_id=?',
        profile.id,
        itemId,
        titleId,
      )
      .map((r): Row => ({ ...r, key: fileVersionKey(r.file_id) })),
    ...store
      .all(
        'SELECT * FROM episode_segment_progress WHERE profile_id=? AND item_id=? AND title_id=?',
        profile.id,
        itemId,
        titleId,
      )
      .map((r): Row => ({ ...r, key: segmentVersionKey(r.segment_id) })),
    ...store
      .all(
        'SELECT * FROM episode_part_progress WHERE profile_id=? AND item_id=? AND title_id=?',
        profile.id,
        itemId,
        titleId,
      )
      .map((r): Row => ({ ...r, key: partsVersionKey(r.set_id) })),
  ].sort((a, b) => b.progress_order - a.progress_order)
  const latest = rows[0]
  const legacy = !!ordinary && (!latest || Number(ordinary.activity_order) > latest.progress_order)
  return { ordinary, rows, latest, legacy }
}

function versionList(
  store: Store,
  profile: Profile,
  titleId: string,
  episodeId: string | null,
): MediaVersionList {
  ensureMediaVersionsSchema(store)
  const item = mediaItem(store, profile, titleId, episodeId)
  const list = entries(store, titleId, item.episodeId).filter((entry) =>
    playableLibraryAllowed(store, profile, {
      fileId: entry.file.id,
      partsId: entry.kind === 'parts' ? entry.parts.set.id : null,
    }),
  )
  const state = resumeState(store, profile, titleId, item.itemId)
  const byKey = new Map(state.rows.map((r) => [r.key as string, r]))
  const names = libraryNames(store),
    labelled = labels(store, [...new Set(list.map((e) => e.file.id as string))])
  const defaultEntry = list[0]
  // After a reviewed upgrade, a version-unaware position recorded before it
  // stays with the former default it belonged to; a finished former default
  // no longer holds the selection (acquisition-upgrade-defaults.ts).
  const upgrade = upgradeResume(store, profile.id, titleId, item.itemId, state)
  const legacyTarget = state.legacy ? (upgrade.legacyKey ?? defaultEntry?.key) : undefined
  let remembered = state.legacy ? legacyTarget : (state.latest?.key as string | undefined)
  if (remembered && upgrade.released.has(remembered)) remembered = defaultEntry?.key
  const selected = list.find((e) => e.key === remembered) ?? defaultEntry
  const versions = list.map((entry, index): MediaVersion => {
    const file = entry.file,
      label = labelled.get(file.id),
      own = byKey.get(entry.key),
      isDefault = entry.key === defaultEntry.key
    // A version-unaware or manual write belongs to a whole-file default only:
    // never adopted as a reviewed range's position.
    const resume: MediaVersionResume = state.legacy
      ? entry.key === legacyTarget && entry.kind === 'file'
        ? {
            position: Number(state.ordinary!.position),
            duration: Number(state.ordinary!.duration),
            completed: !!state.ordinary!.completed,
            basis: 'legacy',
          }
        : { position: 0, duration: 0, completed: false, basis: 'none' }
      : own
        ? {
            position: own.position,
            duration: own.duration,
            completed: !!own.completed,
            basis: 'version',
          }
        : { position: 0, duration: 0, completed: false, basis: 'none' }
    const labelText = label?.label ?? null,
      editionValue = edition(label?.edition)
    const segment = entry.kind === 'segment' ? entry.segment : null
    const parts = entry.kind === 'parts' ? entry.parts : null
    return {
      fileId: file.id,
      sourceKind: entry.kind,
      segmentId: segment?.row.id ?? null,
      ...(parts
        ? {
            partsId: parts.set.id as string,
            parts: {
              contract: PARTS_CONTRACT,
              count: parts.members.length,
              digest: String(parts.set.timeline_digest).slice(0, 32),
            },
          }
        : {}),
      versionKey: entry.key,
      allowedModes: segment || parts ? ['auto'] : ['auto', 'direct', 'remux'],
      range: segment ? { start: segment.start, end: segment.end } : null,
      ordinal: index + 1,
      label: labelText,
      edition: editionValue,
      note: label?.note ?? null,
      reviewed: !!label && (!!labelText || !!editionValue),
      displayName: versionDisplayName(labelText, editionValue, index + 1),
      isDefault,
      selected: entry.key === selected?.key,
      duration: segment ? segment.duration : parts ? parts.duration : Number(file.duration) || 0,
      resolution: file.resolution ?? null,
      container: container(file.mime),
      sizeBytes: segment || parts ? null : size(store, file.path),
      containerSizeBytes: segment ? size(store, file.path) : null,
      origin: origin(file.source),
      libraryName: file.library_id ? (names.get(file.library_id) ?? null) : null,
      // A range or joined episode never exposes raw sidecar URLs; its session maps them.
      subtitles: segment || parts ? [] : sidecars(store, file.id),
      resume,
    }
  })
  return {
    titleId,
    episodeId: item.episodeId,
    itemId: item.itemId,
    versions,
    defaultFileId: defaultEntry?.kind === 'file' ? defaultEntry.file.id : null,
    selectedFileId: selected?.kind === 'file' ? selected.file.id : null,
    defaultVersionKey: defaultEntry?.key ?? null,
    selectedVersionKey: selected?.key ?? null,
    selectionUnavailable: !!remembered && !list.some((e) => e.key === remembered),
  }
}

// ------------------------------------------------------------- public API

/** Read-only versions of a movie (`episodeId` null) or an episode for this profile. */
export function mediaVersions(
  store: Store,
  profile: Profile,
  titleId: string,
  episodeId: string | null,
) {
  return versionList(store, profile, titleId, episodeId)
}

/**
 * Starts playback of one explicit version. The file must be present, inside an
 * authorized media root, visible to the profile and belong to exactly this
 * title and episode. `startPlayback` re-checks all of that after probing and on
 * every playback resource request, so a rescan, reassignment, age-rating change
 * or profile switch during async work ends the session.
 */
export async function startVersionPlayback(
  store: Store,
  profile: Profile,
  device: string,
  titleId: string,
  input: {
    episodeId: string | null
    fileId: string
    mode: 'auto' | 'direct' | 'remux'
    audioTrack?: number
    cap?: number | null
    startTime?: number
    /** Embedded PGS stream of this exact file to burn into Auto video. */
    burnInSubtitleTrack?: number | null
    /** All (default for a chosen track) or only its forced composition objects. */
    burnInSubtitleMode?: 'all' | 'forced-only' | null
    /** Required for, and only for, a reviewed range of a combined file. */
    segmentId?: string | null
    /** Required for, and only for, a reviewed multipart episode; with its contract. */
    partsId?: string | null
    partsContract?: number | null
  },
) {
  ensureMediaVersionsSchema(store)
  mediaItem(store, profile, titleId, input.episodeId)
  // A joined episode opens only through its own checked contract, never as a file.
  if (input.partsId) {
    if (input.segmentId) fail(400, 'Choose one version.')
    return startPartsPlayback(store, profile, device, titleId, {
      ...input,
      partsId: input.partsId,
    })
  }
  if (input.partsContract != null) fail(400, 'Choose a joined episode to use its contract.')
  if (partsMemberByFile(store, input.fileId)) fail(409, PARTS_CLIENT_REFUSAL)
  const { episodeId, segmentId, partsId: _parts, partsContract: _contract, ...rest } = input
  return startPlayback(store, profile, device, {
    ...rest,
    expect: { titleId, episodeId, segmentId: segmentId ?? null },
  })
}

/**
 * Saves ordinary progress (history, continue watching, next episode) and the
 * per-version position for the file that was actually playing. The file must
 * belong to this title and item; it may have become unavailable since playback
 * started, because the position still describes what was watched.
 */
export function saveVersionProgress(
  store: Store,
  profile: Profile,
  titleId: string,
  input: {
    itemId: string
    fileId: string
    position: number
    duration: number
    completed: boolean
    sessionKey?: string
    segmentId?: string | null
    partsId?: string | null
    grant?: string
  },
  device?: string,
) {
  ensureMediaVersionsSchema(store)
  const title = titleRow(store, profile, titleId)
  const episodeId = title.kind === 'series' ? input.itemId : null
  mediaItem(store, profile, titleId, episodeId)
  if (input.partsId) {
    if (input.segmentId) fail(400, 'Choose one version.')
    return savePartsProgress(
      store,
      profile,
      titleId,
      { ...input, partsId: input.partsId },
      device,
      (key) => !!viewingSegment(store, profile.id, key),
    )
  }
  if (input.segmentId) return saveSegmentProgress(store, profile, titleId, input, device)
  store.transaction(() => {
    const file = store.one(
      'SELECT title_id,episode_id,library_id FROM files WHERE id=?',
      input.fileId,
    )
    if (file) assertFileLibrary(store, profile, file)
    // A reviewed part never records progress of its own: only its whole episode does.
    if (partsMemberByFile(store, input.fileId)) fail(409, PARTS_CLIENT_REFUSAL)
    if (
      !file ||
      claimByFile(store, input.fileId) ||
      file.title_id !== titleId ||
      (file.episode_id ?? null) !== episodeId
    )
      fail(404, 'This version is not available for this title or episode.')
    // A history key bound to a reviewed range or joined episode never records another source.
    if (
      input.sessionKey &&
      (viewingSegment(store, profile.id, input.sessionKey) ||
        viewingParts(store, profile.id, input.sessionKey))
    )
      fail(409, 'This viewing session belongs to another version.')
    if (title.kind === 'movie' && input.itemId !== titleId) fail(400, 'Unknown media item.')
    const position = Math.max(0, Math.min(input.position, input.duration))
    writeProgress(
      store,
      profile,
      titleId,
      input.itemId,
      position,
      input.duration,
      input.completed,
      input.sessionKey,
    )
    const order =
      store.one(
        'SELECT activity_order FROM progress WHERE profile_id=? AND item_id=?',
        profile.id,
        input.itemId,
      )?.activity_order ?? 0
    store.run(
      `INSERT INTO media_version_progress (profile_id,file_id,title_id,item_id,position,duration,completed,progress_order,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(profile_id,file_id) DO UPDATE SET title_id=excluded.title_id,item_id=excluded.item_id,position=excluded.position,duration=excluded.duration,completed=excluded.completed,progress_order=excluded.progress_order,updated_at=excluded.updated_at`,
      profile.id,
      input.fileId,
      titleId,
      input.itemId,
      position,
      input.duration,
      input.completed ? 1 : 0,
      order,
      Date.now(),
    )
  })
  return { ok: true as const }
}

/**
 * Progress of one reviewed range. Requires the grant issued when this profile
 * and device opened this exact range, the range's own relative duration, and a
 * history key not used by any other source. The ordinary item progress and
 * history (episode-relative) and the per-range position are written in one
 * transaction with one activity order; nothing is written for the whole
 * combined file. The source may have become unavailable since playback
 * started: the position still describes what was watched.
 */
function saveSegmentProgress(
  store: Store,
  profile: Profile,
  titleId: string,
  input: {
    itemId: string
    fileId: string
    position: number
    duration: number
    completed: boolean
    sessionKey?: string
    segmentId?: string | null
    grant?: string
  },
  device?: string,
) {
  const segment = segmentById(store, input.segmentId!)
  if (
    !segment ||
    segment.file_id !== input.fileId ||
    segment.title_id !== titleId ||
    segment.episode_id !== input.itemId
  )
    fail(404, 'This version is not available for this title or episode.')
  if (
    !device ||
    !input.grant ||
    !grantFor(store, input.grant, { profileId: profile.id, device, segment: segment! })
  )
    fail(409, 'This episode range progress needs the playback that opened it. Reopen playback.')
  const timeline = parseTimeline(segment!.set.timeline),
    duration = rangeDuration(timeline, segment!.first_frame, segment!.end_frame)
  if (Math.abs(input.duration - duration) > 0.5)
    fail(400, 'This progress does not describe this episode range.')
  const position = Math.max(0, Math.min(input.position, duration))
  if (input.completed && position < duration - 3)
    fail(400, 'An episode range is completed only at its end.')
  const key = input.sessionKey ?? fail(400, 'Choose a viewing session for this episode range.')
  if (viewingParts(store, profile.id, key))
    fail(409, 'This viewing session belongs to another version.')
  store.transaction(() => {
    const bound = viewingSegment(store, profile.id, key)
    if (
      (bound && bound !== segment!.id) ||
      (!bound &&
        store.one(
          'SELECT 1 FROM viewing_sessions WHERE profile_id=? AND session_key=?',
          profile.id,
          key,
        ))
    )
      fail(409, 'This viewing session belongs to another version.')
    writeProgress(store, profile, titleId, input.itemId, position, duration, input.completed, key)
    if (
      !bound &&
      store.one(
        'SELECT 1 FROM viewing_sessions WHERE profile_id=? AND session_key=?',
        profile.id,
        key,
      )
    )
      store.run(
        'INSERT INTO episode_segment_viewings (profile_id,session_key,segment_id,title_id,item_id,at) VALUES (?,?,?,?,?,?)',
        profile.id,
        key,
        segment!.id,
        titleId,
        input.itemId,
        Date.now(),
      )
    const order =
      store.one(
        'SELECT activity_order FROM progress WHERE profile_id=? AND item_id=?',
        profile.id,
        input.itemId,
      )?.activity_order ?? 0
    store.run(
      `INSERT INTO episode_segment_progress (profile_id,segment_id,title_id,item_id,position,duration,completed,progress_order,updated_at) VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(profile_id,segment_id) DO UPDATE SET position=excluded.position,duration=excluded.duration,completed=excluded.completed,progress_order=excluded.progress_order,updated_at=excluded.updated_at`,
      profile.id,
      segment!.id,
      titleId,
      input.itemId,
      position,
      duration,
      input.completed ? 1 : 0,
      order,
      Date.now(),
    )
  })
  return { ok: true as const }
}

/** Administrator view of every file of a title, including unavailable ones. No paths. */
export function mediaVersionAdmin(
  store: Store,
  profile: Profile,
  titleId: string,
): MediaVersionAdmin {
  ensureMediaVersionsSchema(store)
  requireManager(store, profile, true)
  const title = titleRow(store, profile, titleId)
  const files = store.all('SELECT * FROM files WHERE title_id=? ORDER BY rowid', titleId)
  const promotions = promotionsFor(store, titleId)
  const names = libraryNames(store),
    labelled = labels(
      store,
      files.map((f) => f.id),
    )
  const items: {
    episodeId: string | null
    season: number | null
    number: number | null
    name: string
  }[] =
    title.kind === 'series'
      ? store
          .all('SELECT * FROM episodes WHERE title_id=? ORDER BY season,number', titleId)
          .filter((ep) => files.some((f) => f.episode_id === ep.id))
          .map((ep) => ({ episodeId: ep.id, season: ep.season, number: ep.number, name: ep.name }))
      : [{ episodeId: null, season: null, number: null, name: title.name }]
  return {
    titleId,
    titleName: title.name,
    kind: title.kind,
    items: items.map((item) => {
      const own = files.filter((f) => (f.episode_id ?? null) === item.episodeId)
      // A reviewed part of a joined episode is never a viewer-facing version alone.
      const available = preferUpgraded(
        promotions,
        item.episodeId,
        own.filter(
          (f) => f.present && readableMedia(store, f.path) && !partsMemberByFile(store, f.id),
        ),
        (f) => f.id,
      )
      return {
        ...item,
        files: own.map((file): MediaVersionAdminFile => {
          const label = labelled.get(file.id),
            ordinal = available.findIndex((f) => f.id === file.id)
          return {
            fileId: file.id,
            ordinal: ordinal < 0 ? null : ordinal + 1,
            available: ordinal >= 0,
            isDefault: ordinal === 0,
            label: label?.label ?? null,
            edition: edition(label?.edition),
            note: label?.note ?? null,
            revision: label?.revision ?? 0,
            labelledBy: label?.actor_name ?? null,
            labelledAt: label?.updated_at ?? null,
            duration: Number(file.duration) || 0,
            resolution: file.resolution ?? null,
            container: container(file.mime),
            sizeBytes: ordinal >= 0 ? size(store, file.path) : null,
            origin: origin(file.source),
            libraryName: file.library_id ? (names.get(file.library_id) ?? null) : null,
            subtitles: ordinal >= 0 ? sidecars(store, file.id).length : 0,
            parts: (() => {
              const member = partsMemberByFile(store, file.id)
              return member
                ? {
                    partsId: member.set_id as string,
                    ordinal: Number(member.ordinal),
                    count: Number(
                      store.one('SELECT count FROM episode_part_sets WHERE id=?', member.set_id)!
                        .count,
                    ),
                  }
                : null
            })(),
            history: store
              .all(
                'SELECT e.*,p.name actor_name FROM media_version_events e LEFT JOIN profiles p ON p.id=e.actor_id WHERE e.file_id=? ORDER BY e.at DESC,e.rowid DESC LIMIT 20',
                file.id,
              )
              .map((e): MediaVersionEvent => ({
                action: e.action,
                before: JSON.parse(e.before),
                after: JSON.parse(e.after),
                actorName: e.actor_name ?? null,
                at: e.at,
              })),
          }
        }),
      }
    }),
  }
}

/**
 * Sets or clears the operator-reviewed label of one present, authorized file of
 * this title. `expectedRevision` must match the stored revision (0 when never
 * labelled), so two administrators cannot silently overwrite each other's
 * review. Every change is appended to `media_version_events`.
 */
export function setMediaVersionLabel(
  store: Store,
  profile: Profile,
  titleId: string,
  fileId: string,
  input: {
    label: string | null
    edition: MediaEdition | null
    note?: string | null
    expectedRevision: number
  },
) {
  ensureMediaVersionsSchema(store)
  requireManager(store, profile, true)
  titleRow(store, profile, titleId)
  const file =
    store.one('SELECT * FROM files WHERE id=? AND title_id=? AND present=1', fileId, titleId) ??
    fail(404, 'This version is not available for this title.')
  if (!readableMedia(store, file.path)) fail(404, 'This version is not available for this title.')
  const label = input.label?.trim() || null,
    note = input.note?.trim() || null
  const next = { label, edition: input.edition ?? null, note }
  const clear = !next.label && !next.edition
  if (clear && note) fail(400, 'Add a name or edition before adding a note.')
  store.transaction(() => {
    const current = store.one('SELECT * FROM media_version_labels WHERE file_id=?', fileId)
    const revision = current?.revision ?? 0
    if (revision !== input.expectedRevision)
      fail(409, 'This version label changed. Reload and review it again.')
    const before = {
      label: current?.label ?? null,
      edition: edition(current?.edition),
      note: current?.note ?? null,
    }
    if (
      JSON.stringify(before) ===
      JSON.stringify(clear ? { label: null, edition: null, note: null } : next)
    )
      return
    store.run(
      `INSERT INTO media_version_labels (file_id,label,edition,note,revision,actor_id,updated_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(file_id) DO UPDATE SET label=excluded.label,edition=excluded.edition,note=excluded.note,revision=excluded.revision,actor_id=excluded.actor_id,updated_at=excluded.updated_at`,
      fileId,
      clear ? null : next.label,
      clear ? null : next.edition,
      clear ? null : next.note,
      revision + 1,
      profile.id,
      Date.now(),
    )
    store.run(
      'INSERT INTO media_version_events (id,file_id,title_id,episode_id,actor_id,action,before,after,at) VALUES (?,?,?,?,?,?,?,?,?)',
      id(),
      fileId,
      titleId,
      file.episode_id ?? null,
      profile.id,
      clear ? 'clear' : 'label',
      JSON.stringify(before),
      JSON.stringify(clear ? { label: null, edition: null, note: null } : next),
      Date.now(),
    )
  })
  return mediaVersionAdmin(store, profile, titleId)
}

// ------------------------------------------------------------------ route

const fileIdSchema = z.string().min(1).max(100)
const nullableEpisode = z.string().min(1).max(100).nullable()
export const mediaVersionPlaybackSchema = z
  .object({
    episodeId: nullableEpisode,
    fileId: fileIdSchema,
    mode: z.enum(['auto', 'direct', 'remux']).default('auto'),
    audioTrack: z.number().int().min(0).max(127).optional(),
    startTime: z.number().finite().min(0).max(172800).optional(),
    cap: z.number().int().min(1).max(2160).nullable().default(null),
    burnInSubtitleTrack: z.number().int().min(0).max(127).nullable().optional(),
    burnInSubtitleMode: z.enum(['all', 'forced-only']).nullable().optional(),
    segmentId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable()
      .optional(),
    partsId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable()
      .optional(),
    // Validated exactly by the joined-episode start; never coerced.
    partsContract: z.number().int().min(0).max(1000).nullable().optional(),
  })
  .strict()
export const mediaVersionProgressSchema = z
  .object({
    itemId: z.string().min(1).max(100),
    fileId: fileIdSchema,
    position: z.number().finite().min(0).max(1000000),
    duration: z.number().finite().positive().max(1000000),
    completed: z.boolean(),
    sessionKey: z
      .string()
      .regex(/^[a-zA-Z0-9:_-]{16,100}$/)
      .optional(),
    segmentId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable()
      .optional(),
    partsId: z
      .string()
      .regex(/^[a-f0-9]{32}$/)
      .nullable()
      .optional(),
    grant: z
      .string()
      .regex(/^[a-f0-9]{48}$/)
      .optional(),
  })
  .strict()
const plainText = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'Use plain text.')
export const mediaVersionLabelSchema = z
  .object({
    label: plainText(60).nullable(),
    edition: z.enum(MEDIA_EDITIONS).nullable(),
    note: plainText(200).nullable().optional(),
    expectedRevision: z.number().int().min(0).max(1e9),
  })
  .strict()

/**
 * Optional HTTP adapter, same contract as `routeDvrRules`. `path` is the API
 * path without `/api/`. Returns null outside `media-versions/`. `parse` must be
 * http.ts's JSON body reader; `fresh` re-reads the active profile.
 *
 *   GET  media-versions/:titleId[?episode=:episodeId]  -> MediaVersionList
 *   POST media-versions/:titleId/playback               -> PlaybackSession
 *   POST media-versions/:titleId/progress               -> { ok: true }
 *   GET  media-versions/:titleId/manage                 -> MediaVersionAdmin (server admin)
 *   POST media-versions/:titleId/labels/:fileId         -> MediaVersionAdmin (server admin)
 */
export async function routeMediaVersions(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  device: string
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, device, method, path, query, parse } = context
  if (!path.startsWith('media-versions/')) return null
  const segment = (value: string | undefined) => {
    try {
      return value === undefined ? undefined : decodeURIComponent(value)
    } catch {
      return fail(404, 'Unknown version endpoint.')
    }
  }
  const parts = path.split('/'),
    [, titleId, action, fileId, extra] = parts.map(segment)
  if (!titleId || titleId.length > 100 || extra !== undefined)
    return fail(404, 'Unknown version endpoint.')
  if (!action && method === 'GET') {
    const episode = query.get('episode')
    if (episode != null && (episode.length < 1 || episode.length > 100))
      fail(400, 'Choose an episode.')
    return { status: 200, body: mediaVersions(store, current, titleId, episode) }
  }
  if (action === 'playback' && !fileId && method === 'POST') {
    const input = await parse(mediaVersionPlaybackSchema)
    return { status: 200, body: await startVersionPlayback(store, fresh(), device, titleId, input) }
  }
  if (action === 'progress' && !fileId && method === 'POST') {
    const input = await parse(mediaVersionProgressSchema)
    return { status: 200, body: saveVersionProgress(store, fresh(), titleId, input, device) }
  }
  if (action === 'manage' && !fileId && method === 'GET')
    return { status: 200, body: mediaVersionAdmin(store, current, titleId) }
  if (action === 'labels' && fileId && method === 'POST') {
    const input = await parse(mediaVersionLabelSchema)
    return {
      status: 200,
      body: setMediaVersionLabel(store, fresh(), titleId, fileId, input),
    }
  }
  return fail(404, 'Unknown version endpoint.')
}
