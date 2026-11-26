/**
 * Reviewed single-file binding correction.
 *
 * A native server administrator previews, reviews and explicitly confirms
 * rebinding ONE present, authorized physical file to an EXISTING catalogue
 * title and, for a series, one EXACT existing episode of that title. Only
 * `files.title_id/episode_id` change. The file id, bytes, sidecars, library,
 * version label, every profile's progress/history/requests/lists, old native
 * title/episode rows and the original import/numbering proof
 * (`file_episode_sources`, `download_files`, `acquisition_audit`) are kept
 * unchanged; nothing is renamed, moved, copied, deleted or probed.
 *
 *  - `file_binding_current` marks a file as having a reviewed binding. The
 *    library scanner then keeps that binding on every rescan instead of
 *    reclassifying the filename (see `library.ts:scanOne`).
 *  - `file_binding_corrections` is append-only audit (triggers refuse UPDATE
 *    and DELETE): old/new binding, revision, actor, physical identity, time,
 *    the retained provenance snapshot and whether the new binding overrides
 *    the original numbering snapshot. Past source rules/imports are never
 *    rewritten to pretend they proved the new identity.
 *  - `file_binding_previews` holds expiring review metadata only.
 *
 * See docs/file-bindings.md.
 */
import { lstatSync, realpathSync } from 'node:fs'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import { MEDIA_EDITIONS, versionDisplayName, type MediaEdition } from '../lib/media-versions.ts'
import {
  FILE_BINDING_LIMITS as LIMITS,
  type FileBindingChange,
  type FileBindingEffects,
  type FileBindingFile,
  type FileBindingHistoryEntry,
  type FileBindingItem,
  type FileBindingPreview,
  type FileBindingReceipt,
  type FileBindingSources,
  type FileBindingTarget,
  type FileBindingTargetTitle,
  type FileBindingUnavailable,
} from '../lib/file-bindings.ts'
import { HttpError, Store, digest, fail, id, type Row } from './store.ts'
import type { MediaClaim } from './media-claims.ts'
import { requireManager, visible } from './domain.ts'
import { inside, mediaPath } from './media-paths.ts'
import { ensureLibrarySchema, resolveLibraries } from './library-sources.ts'
import { claimByFile, claimFor } from './episode-segments.ts'
import { PARTS_REGISTERED, partsMemberByFile, partsMemberFor } from './episode-parts-store.ts'
import { preferUpgraded, promotionsFor } from './acquisition-upgrade-defaults.ts'
import {
  LOST_SOURCE,
  requireClaimed,
  withSourceClaimSync,
  type ClaimedSource,
} from './source-claims.ts'

const PREVIEW_MS = LIMITS.previewMinutes * 60000
const REPLAY_MS = LIMITS.replayHours * 3600000

// ------------------------------------------------------------------- schema

const ensured = new WeakSet<Store>()
/** Idempotent; side tables only. Never changes existing rows. */
export function ensureFileBindingSchema(store: Store) {
  if (ensured.has(store)) return
  ensureLibrarySchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS file_binding_current (
      file_id TEXT PRIMARY KEY REFERENCES files(id),
      revision INTEGER NOT NULL CHECK(revision>0),
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT REFERENCES episodes(id),
      correction_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file_binding_corrections (
      id TEXT PRIMARY KEY,
      file_id TEXT NOT NULL REFERENCES files(id),
      action TEXT NOT NULL CHECK(action IN ('correct','carry')),
      revision INTEGER NOT NULL,
      base_revision INTEGER NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT,
      to_title_id TEXT NOT NULL, to_episode_id TEXT,
      actor_id TEXT, actor_account_id TEXT, preview_id TEXT, carried_from TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      origin TEXT NOT NULL, library_id TEXT,
      provenance TEXT NOT NULL, note TEXT, at INTEGER NOT NULL,
      UNIQUE(file_id,revision)
    );
    CREATE INDEX IF NOT EXISTS file_binding_corrections_file ON file_binding_corrections(file_id,at);
    CREATE INDEX IF NOT EXISTS file_binding_corrections_identity ON file_binding_corrections(device,inode,size,mtime);
    CREATE TRIGGER IF NOT EXISTS file_binding_corrections_no_update BEFORE UPDATE ON file_binding_corrections
      BEGIN SELECT RAISE(ABORT,'File binding corrections are append-only.'); END;
    CREATE TRIGGER IF NOT EXISTS file_binding_corrections_no_delete BEFORE DELETE ON file_binding_corrections
      BEGIN SELECT RAISE(ABORT,'File binding corrections are append-only.'); END;
    CREATE TABLE IF NOT EXISTS file_binding_previews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      file_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      from_title_id TEXT NOT NULL, from_episode_id TEXT, to_title_id TEXT NOT NULL, to_episode_id TEXT,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      note TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, correction_id TEXT
    );
    CREATE INDEX IF NOT EXISTS file_binding_previews_profile ON file_binding_previews(profile_id,created_at);
  `)
  ensured.add(store)
}

/** The reviewed binding of a file, or undefined for legacy (scanner/import) bindings. */
export function reviewedBinding(store: Store, fileId: string) {
  ensureFileBindingSchema(store)
  return store.one<{ revision: number; title_id: string; episode_id: string | null }>(
    'SELECT revision,title_id,episode_id FROM file_binding_current WHERE file_id=?',
    fileId,
  )
}
const revisionOf = (store: Store, fileId: string) => reviewedBinding(store, fileId)?.revision ?? 0

type Identity = { device: string; inode: string; size: string; mtime: string }

/**
 * Carries a reviewed binding to the new file id of the same physical file
 * after a same-name move detected by the library scanner. Call inside the
 * scanner's transaction after the new `files` row exists.
 */
export function carryReviewedBinding(
  store: Store,
  input: {
    fromFileId: string
    toFileId: string
    titleId: string
    episodeId: string | null
    identity: Identity
    libraryId: string
  },
) {
  ensureFileBindingSchema(store)
  if (input.fromFileId === input.toFileId) return
  const before =
    store.one(
      `SELECT f.title_id,f.episode_id,b.revision,b.correction_id FROM files f
     LEFT JOIN file_binding_current b ON b.file_id=f.id WHERE f.id=?`,
      input.toFileId,
    ) ?? fail(409, 'The destination media entry changed. Scan the library again.')
  const baseRevision = before?.revision ?? 0
  const correctionId = id(),
    now = Date.now()
  store.run(
    `INSERT INTO file_binding_corrections (id,file_id,action,revision,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,
       carried_from,device,inode,size,mtime,origin,library_id,provenance,at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    correctionId,
    input.toFileId,
    'carry',
    baseRevision + 1,
    baseRevision,
    before.title_id,
    before.episode_id ?? null,
    input.titleId,
    input.episodeId,
    input.fromFileId,
    input.identity.device,
    input.identity.inode,
    input.identity.size,
    input.identity.mtime,
    'library',
    input.libraryId,
    JSON.stringify({
      carriedFrom: input.fromFileId,
      previousCorrection: before?.correction_id ?? null,
    }),
    now,
  )
  store.run(
    `INSERT INTO file_binding_current (file_id,revision,title_id,episode_id,correction_id,updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(file_id) DO UPDATE SET revision=excluded.revision,title_id=excluded.title_id,
       episode_id=excluded.episode_id,correction_id=excluded.correction_id,updated_at=excluded.updated_at`,
    input.toFileId,
    baseRevision + 1,
    input.titleId,
    input.episodeId,
    correctionId,
    now,
  )
  store.run(
    'UPDATE files SET title_id=?,episode_id=? WHERE id=?',
    input.titleId,
    input.episodeId,
    input.toFileId,
  )
}

// ---------------------------------------------------------------- authority

/** A native server administrator (never the public demo household). */
function requireAdmin(store: Store, profile: Profile) {
  if (profile.accountId === 'demo-household')
    fail(403, 'Demo profiles cannot correct file bindings. Use a native administrator.')
  requireManager(store, profile, true)
}

// ------------------------------------------------------------------ helpers

const NOT_AVAILABLE = 'This file is not available for correction.'
const CONTAINERS: Record<string, string> = {
  'video/mp4': 'MP4',
  'video/x-matroska': 'Matroska',
  'video/webm': 'WebM',
  'video/quicktime': 'QuickTime',
}
const origin = (value: string): FileBindingFile['origin'] =>
  value === 'library' || value === 'download' || value === 'demo' ? value : 'other'
const edition = (value: unknown): MediaEdition | null =>
  MEDIA_EDITIONS.includes(value as MediaEdition) ? (value as MediaEdition) : null
const tableExists = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)

function item(store: Store, titleId: string, episodeId: string | null): FileBindingItem | null {
  const title = store.one('SELECT id,name,kind FROM titles WHERE id=?', titleId)
  if (!title) return null
  const episode = episodeId
    ? store.one(
        'SELECT id,season,number,name FROM episodes WHERE id=? AND title_id=?',
        episodeId,
        titleId,
      )
    : undefined
  if (episodeId && !episode) return null
  return {
    titleId: title.id,
    titleName: title.name,
    kind: title.kind,
    episodeId: episode?.id ?? null,
    season: episode?.season ?? null,
    number: episode?.number ?? null,
    episodeName: episode?.name ?? null,
  }
}
/** The item when its title exists and is visible to this profile. */
function visibleItem(store: Store, profile: Profile, titleId: string, episodeId: string | null) {
  const title = store.one('SELECT age_rating FROM titles WHERE id=?', titleId)
  return title && visible(profile, title) ? item(store, titleId, episodeId) : null
}
function visibleTitle(store: Store, profile: Profile, titleId: string) {
  const row = store.one('SELECT * FROM titles WHERE id=?', titleId)
  return row && visible(profile, row) ? row : undefined
}

/**
 * Whether this exact file may be corrected now, with its physical identity.
 * Synchronous: callers run it again inside the committing transaction.
 */
function inspect(
  store: Store,
  file: Row,
): { ok: true; identity: Identity } | { ok: false; reason: FileBindingUnavailable } {
  if (file.present !== 1) return { ok: false, reason: 'missing' }
  if (file.source !== 'library' && file.source !== 'download')
    return { ok: false, reason: 'origin' }
  if (store.one('SELECT COUNT(*) n FROM files WHERE path=?', file.path)!.n !== 1)
    return { ok: false, reason: 'duplicate' }
  let info
  try {
    info = lstatSync(file.path, { bigint: true })
  } catch {
    return { ok: false, reason: 'missing' }
  }
  // Symlinks, devices, sockets and folders are never catalogue media.
  if (!info.isFile()) return { ok: false, reason: 'not-regular' }
  // Reviewed episode ranges own a combined file (and any link to it) for good;
  // a correction would flatten both ranges into one whole-file episode.
  if (
    claimByFile(store, file.id) ||
    claimFor(store, file.path, { device: String(info.dev), inode: String(info.ino) })
  )
    return { ok: false, reason: 'combined' }
  // A reviewed part of a joined episode (or a link to its bytes) keeps its
  // binding: a correction would split the reviewed episode.
  if (
    partsMemberByFile(store, file.id) ||
    partsMemberFor(store, file.path, { device: String(info.dev), inode: String(info.ino) })
  )
    return { ok: false, reason: 'parts' }
  try {
    if (realpathSync(file.path) !== file.path) return { ok: false, reason: 'not-regular' }
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (file.source === 'library') {
    const libraries = resolveLibraries(store).libraries
    const library = file.library_id
      ? libraries.find((l) => l.id === file.library_id)
      : libraries.find((l) => l.physical && inside(l.physical, file.path))
    if (!library || !library.online || library.problem || !library.physical)
      return { ok: false, reason: 'library-offline' }
    if (
      !inside(library.physical, file.path) ||
      library.exclusions.some((x) => inside(x, file.path))
    )
      return { ok: false, reason: 'outside-library' }
  } else {
    let root: string | null = null
    try {
      root = store.options.downloadRoot ? realpathSync(store.options.downloadRoot) : null
    } catch {
      root = null
    }
    if (!root || !inside(root, file.path)) return { ok: false, reason: 'outside-library' }
  }
  try {
    mediaPath(store, file.path)
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof HttpError && error.status === 404 ? 'missing' : 'outside-library',
    }
  }
  return {
    ok: true,
    identity: {
      device: String(info.dev),
      inode: String(info.ino),
      size: String(info.size),
      mtime: String(info.mtimeNs),
    },
  }
}
const sameIdentity = (a: Identity, b: Row) =>
  a.device === b.device && a.inode === b.inode && a.size === b.size && a.mtime === b.mtime
/** The owned scope of a correctable file: native id, parent library, physical identity. */
const ownedSource = (file: Row, identity: Pick<Identity, 'device' | 'inode'>): ClaimedSource => ({
  fileId: file.id,
  libraryId: file.library_id ?? null,
  device: identity.device,
  inode: identity.inode,
})

/** Present readable files, with the same promoted default as playback. */
function readableVersions(store: Store, titleId: string, episodeId: string | null) {
  const files = store
    .all(
      'SELECT rowid rid,id,path FROM files WHERE title_id=? AND episode_id IS ? AND present=1 ORDER BY rowid',
      titleId,
      episodeId,
    )
    .filter((f) => {
      try {
        mediaPath(store, f.path)
        return true
      } catch {
        return false
      }
    })
  return preferUpgraded(promotionsFor(store, titleId), episodeId, files, (f) => f.id)
}
function labelOf(store: Store, fileId: string) {
  return tableExists(store, 'media_version_labels')
    ? store.one('SELECT label,edition,revision FROM media_version_labels WHERE file_id=?', fileId)
    : undefined
}
function libraryNames(store: Store) {
  return new Map(
    store.all('SELECT id,name FROM library_sources').map((r) => [r.id as string, r.name as string]),
  )
}
function summary(store: Store, file: Row, names = libraryNames(store), available = true) {
  const label = labelOf(store, file.id)
  const ordinal =
    readableVersions(store, file.title_id, file.episode_id ?? null).findIndex(
      (f) => f.id === file.id,
    ) + 1
  return {
    displayName: versionDisplayName(label?.label ?? null, edition(label?.edition), ordinal || 1),
    label: label?.label ?? null,
    edition: edition(label?.edition),
    duration: Number(file.duration) || 0,
    resolution: file.resolution ?? null,
    container: CONTAINERS[file.mime] ?? 'Video file',
    sizeBytes: available
      ? (() => {
          try {
            return Number(lstatSync(file.path).size)
          } catch {
            return null
          }
        })()
      : null,
    origin: origin(file.source),
    libraryName: file.library_id ? (names.get(file.library_id) ?? null) : null,
  }
}
function history(store: Store, profile: Profile, fileId: string): FileBindingHistoryEntry[] {
  return store
    .all(
      `SELECT c.*,p.name actor_name FROM file_binding_corrections c LEFT JOIN profiles p ON p.id=c.actor_id
       WHERE c.file_id=? ORDER BY c.revision DESC,c.at DESC LIMIT ?`,
      fileId,
      LIMITS.historyEntries,
    )
    .map((c) => ({
      id: c.id,
      action: c.action,
      revision: c.revision,
      at: c.at,
      actorName: c.actor_name ?? null,
      from: visibleItem(store, profile, c.from_title_id, c.from_episode_id),
      to: visibleItem(store, profile, c.to_title_id, c.to_episode_id),
      note: c.note ?? null,
    }))
}

// -------------------------------------------------------------- read views

/** Every file currently bound to this title, with safe facts and correction history. */
export function fileBindingSources(
  store: Store,
  profile: Profile,
  titleId: string,
): FileBindingSources {
  ensureFileBindingSchema(store)
  requireAdmin(store, profile)
  const title = visibleTitle(store, profile, titleId) ?? fail(404, 'This title is not available.')
  const names = libraryNames(store)
  return {
    titleId: title.id,
    titleName: title.name,
    kind: title.kind,
    files: store
      .all('SELECT * FROM files WHERE title_id=? ORDER BY rowid', title.id)
      .map((file): FileBindingFile => {
        const check = inspect(store, file)
        const facts = summary(store, file, names, check.ok)
        return {
          fileId: file.id,
          available: check.ok,
          unavailable: check.ok ? null : check.reason,
          current: item(store, file.title_id, file.episode_id ?? null)!,
          revision: revisionOf(store, file.id),
          ...facts,
          sidecarSubtitles: Number(
            store.one('SELECT COUNT(*) n FROM subtitles WHERE file_id=?', file.id)!.n,
          ),
          history: history(store, profile, file.id),
        }
      }),
  }
}

function targetTitle(store: Store, row: Row): FileBindingTargetTitle {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    year: row.year,
    knownEpisodes:
      row.kind === 'series'
        ? Number(store.one('SELECT COUNT(*) n FROM episodes WHERE title_id=?', row.id)!.n)
        : 0,
  }
}

/** Existing catalogue titles visible to this profile whose name contains `query`. */
export function fileBindingTargets(store: Store, profile: Profile, query: string) {
  ensureFileBindingSchema(store)
  requireAdmin(store, profile)
  const q = query.normalize('NFKC').trim().toLocaleLowerCase()
  if (!q) return { titles: [] as FileBindingTargetTitle[] }
  return {
    titles: store
      .all('SELECT * FROM titles ORDER BY name COLLATE NOCASE,year,id')
      .filter((t) => visible(profile, t) && String(t.name).toLocaleLowerCase().includes(q))
      .slice(0, LIMITS.searchResults)
      .map((t) => targetTitle(store, t)),
  }
}

/** One existing title and, for a series, every KNOWN episode. Never fetches metadata. */
export function fileBindingTarget(
  store: Store,
  profile: Profile,
  titleId: string,
): FileBindingTarget {
  ensureFileBindingSchema(store)
  requireAdmin(store, profile)
  const title = visibleTitle(store, profile, titleId) ?? fail(404, 'This title is not available.')
  if (title.kind !== 'series')
    return {
      title: targetTitle(store, title),
      versions: readableVersions(store, title.id, null).length,
      seasons: [],
    }
  const episodes = store.all(
    'SELECT * FROM episodes WHERE title_id=? ORDER BY season,number,id',
    title.id,
  )
  const stored = store.all('SELECT * FROM title_seasons WHERE title_id=? ORDER BY number', title.id)
  const numbers = [...new Set([...stored.map((s) => s.number), ...episodes.map((e) => e.season)])]
  return {
    title: targetTitle(store, title),
    versions: 0,
    seasons: numbers
      .sort((a, b) => a - b)
      .map((number) => {
        const own = episodes.filter((e) => e.season === number),
          meta = stored.find((s) => s.number === number)
        return {
          number,
          name: meta?.name || (number === 0 ? 'Specials' : `Season ${number}`),
          episodeCount: Math.max(meta?.episode_count ?? 0, own.length),
          loaded: meta ? !!meta.loaded && own.length >= meta.episode_count : true,
          episodes: own.map((e) => ({
            id: e.id,
            season: e.season,
            number: e.number,
            name: e.name,
            versions: readableVersions(store, title.id, e.id).length,
          })),
        }
      }),
  }
}

// ------------------------------------------------------------------ preview

const plainText = (max: number) =>
  z
    .string()
    .max(max)
    // eslint-disable-next-line no-control-regex
    .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'Use plain text.')
const key = z.string().min(1).max(100)
export const fileBindingPreviewSchema = z
  .object({
    fileId: key,
    expectedRevision: z.number().int().min(0).max(1e9),
    targetTitleId: key,
    targetEpisodeId: key.nullable(),
    note: plainText(LIMITS.noteLength).nullable().optional(),
  })
  .strict()
export const fileBindingConfirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const previewIdPattern = /^[a-f0-9]{32}$/
function valid<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const result = schema.safeParse(input)
  return result.success ? result.data : fail(400, message)
}

type Target = { title: Row; episode: Row | null }
/** The target must exist, be visible, and be an exact item: a film, or one episode of this series. */
function resolveTarget(
  store: Store,
  profile: Profile,
  titleId: string,
  episodeId: string | null,
): Target {
  const title =
    visibleTitle(store, profile, titleId) ??
    fail(404, 'Choose an existing title available to this profile.')
  if (title.kind === 'series') {
    if (!episodeId) fail(400, 'Choose the exact episode of this series.')
    const episode =
      store.one('SELECT * FROM episodes WHERE id=? AND title_id=?', episodeId, title.id) ??
      fail(404, 'This episode is not part of the chosen series.')
    return { title, episode }
  }
  if (episodeId) fail(400, 'A film has no episodes. Choose the film itself.')
  return { title, episode: null }
}
function changeKind(from: Row, to: Row): FileBindingChange {
  if (from.kind === 'movie' && to.kind === 'series') return 'movie-to-series'
  if (from.kind === 'series' && to.kind === 'movie') return 'series-to-movie'
  return from.id === to.id ? 'same-title-episode' : 'cross-title'
}
function activeRequests(store: Store, titleId: string) {
  return Number(
    store.one('SELECT COUNT(*) n FROM interests WHERE title_id=? AND withdrawn=0', titleId)!.n,
  )
}
function effects(store: Store, file: Row, target: Target): FileBindingEffects {
  const sourceVersions = readableVersions(store, file.title_id, file.episode_id ?? null)
  const remaining = sourceVersions.filter((f) => f.id !== file.id)
  const targetVersions = readableVersions(store, target.title.id, target.episode?.id ?? null)
  const targetAfter = preferUpgraded(
    promotionsFor(store, target.title.id),
    target.episode?.id ?? null,
    [...targetVersions, file].sort((a, b) => a.rid - b.rid),
    (f) => f.id,
  )
  const sameTitle = file.title_id === target.title.id
  const titleRemains =
    sameTitle ||
    store
      .all(
        'SELECT path FROM files WHERE title_id=? AND present=1 AND id<>?',
        file.title_id,
        file.id,
      )
      .some((f) => {
        try {
          mediaPath(store, f.path)
          return true
        } catch {
          return false
        }
      })
  const label = labelOf(store, file.id)
  return {
    source: {
      versionsBefore: sourceVersions.length,
      versionsAfter: remaining.length,
      itemUnavailableAfter: remaining.length === 0,
      titleUnavailableAfter: !titleRemains,
      defaultChanges: sourceVersions[0]?.id === file.id && remaining.length > 0,
      activeRequests: activeRequests(store, file.title_id),
    },
    target: {
      versionsBefore: targetVersions.length,
      versionsAfter: targetVersions.length + 1,
      itemAvailableAfter: true,
      becomesDefault: targetAfter[0]?.id === file.id,
      activeRequests: activeRequests(store, target.title.id),
    },
    retained: {
      label: label?.label ?? (edition(label?.edition) ? String(label!.edition) : null),
      labelRevision: label?.revision ?? 0,
      sidecarSubtitles: Number(
        store.one('SELECT COUNT(*) n FROM subtitles WHERE file_id=?', file.id)!.n,
      ),
      episodeSourceEvidence: !!store.one(
        'SELECT 1 FROM file_episode_sources WHERE file_id=?',
        file.id,
      ),
      downloadImports: Number(
        store.one('SELECT COUNT(*) n FROM download_files WHERE file_id=?', file.id)!.n,
      ),
    },
  }
}

/** The file as the profile may correct it now, or the refusal for this exact state. */
function correctable(store: Store, profile: Profile, fileId: string) {
  const file =
    store.one('SELECT rowid rid,* FROM files WHERE id=?', fileId) ?? fail(404, NOT_AVAILABLE)
  // Hidden or restricted current titles reveal nothing, not even that the file exists.
  const source = visibleTitle(store, profile, file.title_id) ?? fail(404, NOT_AVAILABLE)
  const check = inspect(store, file)
  if (!check.ok)
    fail(
      check.reason === 'missing' ? 404 : 409,
      check.reason === 'missing'
        ? NOT_AVAILABLE
        : check.reason === 'library-offline'
          ? 'This file’s library is offline or invalid. Restore it before correcting the file.'
          : check.reason === 'duplicate'
            ? 'This physical file is catalogued more than once. Resolve the duplicate first.'
            : check.reason === 'origin'
              ? 'Only library and downloaded files can be corrected.'
              : check.reason === 'combined'
                ? 'This file holds reviewed episode ranges. Combined episode sources cannot be corrected as one file.'
                : check.reason === 'parts'
                  ? PARTS_REGISTERED
                  : 'This file is outside the authorized media folders.',
    )
  return { file, source, identity: (check as { identity: Identity }).identity }
}

/**
 * Reviews one correction. Writes only an expiring preview row; nothing is
 * rebound until the same administrator confirms this exact review.
 */
export function previewFileBinding(
  store: Store,
  profile: Profile,
  input: unknown,
  now = Date.now(),
): FileBindingPreview {
  ensureFileBindingSchema(store)
  const proposal = valid(fileBindingPreviewSchema, input, 'Check the correction and try again.')
  requireAdmin(store, profile)
  const first = correctable(store, profile, proposal.fileId)
  // The review holds its source (docs/media-work-claims.md). Nothing here reads
  // bytes or probes; a conflicting lifecycle hold refuses before any write.
  return withSourceClaimSync(store, ownedSource(first.file, first.identity), (owner) => {
    // Fresh after the ownership acquisition, which may have waited for SQLite.
    requireAdmin(store, profile)
    const checked = correctable(store, profile, proposal.fileId)
    requireClaimed(owner!.source, ownedSource(checked.file, checked.identity))
    return reviewFileBinding(store, profile, proposal, checked, owner!.claim, now)
  })
}

function reviewFileBinding(
  store: Store,
  profile: Profile,
  proposal: z.infer<typeof fileBindingPreviewSchema>,
  { file, source, identity }: ReturnType<typeof correctable>,
  claim: MediaClaim,
  now: number,
): FileBindingPreview {
  const revision = revisionOf(store, file.id)
  if (revision !== proposal.expectedRevision)
    fail(409, 'This file’s binding changed. Review the file again.')
  const target = resolveTarget(store, profile, proposal.targetTitleId, proposal.targetEpisodeId)
  if (
    target.title.id === file.title_id &&
    (target.episode?.id ?? null) === (file.episode_id ?? null)
  )
    fail(400, 'This file is already bound to that item.')
  const note = proposal.note?.trim() || null
  const previewId = id(),
    expiresAt = now + PREVIEW_MS
  const from = {
    titleId: file.title_id as string,
    episodeId: (file.episode_id ?? null) as string | null,
  }
  const to = {
    titleId: target.title.id as string,
    episodeId: (target.episode?.id ?? null) as string | null,
  }
  const previewDigest = digest(
    JSON.stringify([
      'file-binding-v1',
      previewId,
      profile.id,
      profile.accountId,
      file.id,
      revision,
      from.titleId,
      from.episodeId,
      to.titleId,
      to.episodeId,
      identity.device,
      identity.inode,
      identity.size,
      identity.mtime,
      note,
      expiresAt,
    ]),
  )
  const result: FileBindingPreview = {
    id: previewId,
    digest: previewDigest,
    createdAt: now,
    expiresAt,
    fileId: file.id,
    baseRevision: revision,
    change: changeKind(source, target.title),
    file: (({ displayName, duration, resolution, container, sizeBytes, origin, libraryName }) => ({
      displayName,
      duration,
      resolution,
      container,
      sizeBytes,
      origin,
      libraryName,
    }))(summary(store, file)),
    from: item(store, from.titleId, from.episodeId)!,
    to: item(store, to.titleId, to.episodeId)!,
    note,
    effects: effects(store, file, target),
  }
  store.transaction(() => {
    claim.check()
    // Review metadata stays small: one pending review per profile, confirmed
    // reviews kept for repeated-request answers, at most 50 pending overall.
    store.run(
      'DELETE FROM file_binding_previews WHERE expires_at<? AND (confirmed_at IS NULL OR confirmed_at<?)',
      now,
      now - REPLAY_MS,
    )
    store.run(
      'DELETE FROM file_binding_previews WHERE profile_id=? AND confirmed_at IS NULL',
      profile.id,
    )
    store.run(
      'DELETE FROM file_binding_previews WHERE confirmed_at IS NULL AND id NOT IN (SELECT id FROM file_binding_previews WHERE confirmed_at IS NULL ORDER BY created_at DESC LIMIT 49)',
    )
    store.run(
      `INSERT INTO file_binding_previews (id,digest,profile_id,account_id,file_id,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,
         device,inode,size,mtime,note,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      previewId,
      previewDigest,
      profile.id,
      profile.accountId,
      file.id,
      revision,
      from.titleId,
      from.episodeId,
      to.titleId,
      to.episodeId,
      identity.device,
      identity.inode,
      identity.size,
      identity.mtime,
      note,
      now,
      expiresAt,
    )
  })
  return result
}

// ------------------------------------------------------------------ confirm

function receipt(
  store: Store,
  profile: Profile,
  correction: Row,
  replayed: boolean,
): FileBindingReceipt {
  const file = store.one('SELECT title_id,episode_id FROM files WHERE id=?', correction.file_id)!
  const revision = revisionOf(store, correction.file_id)
  return {
    correctionId: correction.id,
    fileId: correction.file_id,
    revision: correction.revision,
    replayed,
    at: correction.at,
    from: visibleItem(store, profile, correction.from_title_id, correction.from_episode_id),
    to: visibleItem(store, profile, correction.to_title_id, correction.to_episode_id),
    current: {
      revision,
      item: visibleItem(store, profile, file.title_id, file.episode_id ?? null),
      superseded: revision !== correction.revision,
    },
  }
}

/**
 * Confirms one reviewed correction. Everything the review depended on (fresh
 * administrator and age access, file row, binding and revision, library
 * validity, the exact physical identity, target existence and visibility) is
 * rechecked inside the single committing transaction; any difference refuses
 * with no writes. Confirming the same review again returns the original
 * receipt with `replayed: true` and the file's binding as it is NOW.
 */
export function confirmFileBinding(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  input: unknown,
  now = Date.now(),
): FileBindingReceipt {
  ensureFileBindingSchema(store)
  if (typeof previewId !== 'string' || !previewIdPattern.test(previewId))
    fail(404, 'This review is unavailable. Review the file again.')
  const confirmation = valid(
    fileBindingConfirmSchema,
    input,
    'Confirm that this file will be shown under the chosen item.',
  )
  // Read outside the write transaction only to name the source to protect;
  // everything is read again inside it. A confirmed, expired or mismatched
  // review needs no ownership: it replays or refuses exactly as before.
  const pending = (() => {
    const profile = fresh()
    requireAdmin(store, profile)
    const row = store.one(
      'SELECT * FROM file_binding_previews WHERE id=? AND profile_id=? AND account_id=? AND digest=? AND confirmed_at IS NULL AND expires_at>?',
      previewId,
      profile.id,
      profile.accountId,
      confirmation.digest,
      now,
    )
    const file = row && store.one('SELECT id,library_id FROM files WHERE id=?', row.file_id)
    return row && file ? ownedSource(file, row as unknown as Identity) : null
  })()
  return withSourceClaimSync(store, pending, (owner) =>
    store.transaction(() => commitFileBinding(store, fresh, previewId, confirmation, owner, now)),
  )
}

function commitFileBinding(
  store: Store,
  fresh: () => Profile,
  previewId: string,
  confirmation: z.infer<typeof fileBindingConfirmSchema>,
  owner: { claim: MediaClaim; source: ClaimedSource } | null,
  now: number,
): FileBindingReceipt {
  const profile = fresh()
  requireAdmin(store, profile)
  const row =
    store.one(
      'SELECT * FROM file_binding_previews WHERE id=? AND profile_id=? AND account_id=?',
      previewId,
      profile.id,
      profile.accountId,
    ) ?? fail(404, 'This review is unavailable. Review the file again.')
  if (row.digest !== confirmation.digest)
    fail(409, 'This review does not match. Review the file again.')
  if (row.confirmed_at !== null) {
    const correction = store.one(
      'SELECT * FROM file_binding_corrections WHERE id=?',
      row.correction_id,
    )!
    return receipt(store, profile, correction, true)
  }
  if (row.expires_at <= now) fail(409, 'This review expired. Review the file again.')
  const { file, identity } = correctable(store, profile, row.file_id)
  const base = revisionOf(store, file.id)
  if (
    base !== row.base_revision ||
    file.title_id !== row.from_title_id ||
    (file.episode_id ?? null) !== row.from_episode_id
  )
    fail(409, 'This file’s binding changed since this review. Review it again.')
  if (!sameIdentity(identity, row))
    fail(409, 'The file changed on disk since this review. Review it again.')
  const target = resolveTarget(store, profile, row.to_title_id, row.to_episode_id)
  // Ownership of this exact file, parent and physical identity, rechecked
  // under this write transaction's lock before anything is written.
  if (!owner) fail(409, LOST_SOURCE)
  requireClaimed(owner!.source, ownedSource(file, identity))
  owner!.claim.check()
  const episodeSource = store.one(
    'SELECT source_id,source_revision,episode_id,origin FROM file_episode_sources WHERE file_id=?',
    file.id,
  )
  const imports = store.all(
    'SELECT job_id,file_index FROM download_files WHERE file_id=? ORDER BY job_id,file_index',
    file.id,
  )
  const previous = store.one(
    'SELECT correction_id FROM file_binding_current WHERE file_id=?',
    file.id,
  )
  const provenance = {
    // Ids only: the original evidence stays where it is, unchanged.
    episodeSource: episodeSource
      ? {
          origin: episodeSource.origin,
          sourceId: episodeSource.source_id ?? null,
          sourceRevision: episodeSource.source_revision ?? null,
          episodeId: episodeSource.episode_id,
        }
      : null,
    downloadImports: imports.map((i) => ({ jobId: i.job_id, fileIndex: i.file_index })),
    previousCorrectionId: previous?.correction_id ?? null,
    // The reviewed binding now supersedes the original numbering snapshot.
    overridesEpisodeSource: !!episodeSource && episodeSource.episode_id !== row.to_episode_id,
  }
  const updated = store.run(
    'UPDATE files SET title_id=?,episode_id=? WHERE id=? AND title_id=? AND episode_id IS ?',
    target.title.id,
    target.episode?.id ?? null,
    file.id,
    row.from_title_id,
    row.from_episode_id,
  )
  if (Number(updated.changes) !== 1)
    fail(409, 'This file’s binding changed since this review. Review it again.')
  const correctionId = id(),
    revision = base + 1
  store.run(
    `INSERT INTO file_binding_corrections (id,file_id,action,revision,base_revision,from_title_id,from_episode_id,to_title_id,to_episode_id,
       actor_id,actor_account_id,preview_id,device,inode,size,mtime,origin,library_id,provenance,note,at)
     VALUES (?,?,'correct',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    correctionId,
    file.id,
    revision,
    base,
    row.from_title_id,
    row.from_episode_id,
    target.title.id,
    target.episode?.id ?? null,
    profile.id,
    profile.accountId,
    row.id,
    identity.device,
    identity.inode,
    identity.size,
    identity.mtime,
    file.source,
    file.library_id ?? null,
    JSON.stringify(provenance),
    row.note ?? null,
    now,
  )
  store.run(
    `INSERT INTO file_binding_current (file_id,revision,title_id,episode_id,correction_id,updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(file_id) DO UPDATE SET revision=excluded.revision,title_id=excluded.title_id,episode_id=excluded.episode_id,
       correction_id=excluded.correction_id,updated_at=excluded.updated_at`,
    file.id,
    revision,
    target.title.id,
    target.episode?.id ?? null,
    correctionId,
    now,
  )
  store.run(
    'UPDATE file_binding_previews SET confirmed_at=?,correction_id=? WHERE id=?',
    now,
    correctionId,
    row.id,
  )
  // Other pending reviews of this file stay until they expire, so confirming
  // one reports "changed since this review" (409) rather than vanishing.
  return receipt(
    store,
    profile,
    store.one('SELECT * FROM file_binding_corrections WHERE id=?', correctionId)!,
    false,
  )
}

// -------------------------------------------------------------------- route

/**
 * HTTP adapter, same contract as `routeJobEventRetention`. `path` is the API
 * path without `/api/`. Returns null outside `manage/file-bindings`.
 *
 *   GET  manage/file-bindings/titles/:titleId           -> FileBindingSources
 *   GET  manage/file-bindings/targets?q=                -> { titles }
 *   GET  manage/file-bindings/targets/:titleId          -> FileBindingTarget
 *   POST manage/file-bindings/previews                  -> FileBindingPreview (201)
 *   POST manage/file-bindings/previews/:id/confirm      -> FileBindingReceipt
 */
export async function routeFileBindings(context: {
  store: Store
  current: Profile
  fresh: () => Profile
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ status: number; body: unknown } | null> {
  const { store, current, fresh, method, path, query, parse } = context
  const base = 'manage/file-bindings'
  if (path !== base && !path.startsWith(`${base}/`)) return null
  let parts: string[]
  try {
    parts = path.slice(base.length).split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return fail(404, 'Unknown file binding endpoint.')
  }
  if (parts.some((p) => p.length > 100)) fail(404, 'Unknown file binding endpoint.')
  if (method === 'GET') {
    if (parts.length === 2 && parts[0] === 'titles')
      return { status: 200, body: fileBindingSources(store, current, parts[1]) }
    if (parts.length === 1 && parts[0] === 'targets') {
      const q = query.get('q') ?? ''
      if (q.length > LIMITS.searchLength) fail(400, 'Search with a shorter title name.')
      return { status: 200, body: fileBindingTargets(store, current, q) }
    }
    if (parts.length === 2 && parts[0] === 'targets')
      return { status: 200, body: fileBindingTarget(store, current, parts[1]) }
  }
  if (method === 'POST') {
    if (parts.length === 1 && parts[0] === 'previews') {
      const input = await parse(fileBindingPreviewSchema)
      return { status: 201, body: previewFileBinding(store, fresh(), input) }
    }
    if (
      parts.length === 3 &&
      parts[0] === 'previews' &&
      previewIdPattern.test(parts[1]) &&
      parts[2] === 'confirm'
    ) {
      const input = await parse(fileBindingConfirmSchema)
      return { status: 200, body: confirmFileBinding(store, fresh, parts[1], input) }
    }
  }
  return fail(404, 'Unknown file binding endpoint.')
}
