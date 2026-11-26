// Configured media libraries: operator-controlled descriptors, physical-root
// validation, schema, read-only status and catalogue filtering helpers.
//
// Library folders come only from server configuration (LANTERN_LIBRARIES and the
// legacy LANTERN_MEDIA_ROOT). Nothing here accepts a filesystem path from HTTP,
// and no DTO produced here contains a path.
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { z } from 'zod'
import { fail, type Row, type Store, type StoreOptions } from './store.ts'
import {
  LEGACY_LIBRARY_ID,
  LIBRARY_ID_PATTERN,
  LIBRARY_KINDS,
  type LibraryKind,
  type LibrarySource,
  type LibrarySourcesStatus,
} from '../lib/library-sources.ts'

export { LEGACY_LIBRARY_ID }

export type LibraryDescriptor = {
  id: string
  name: string
  path: string
  kind?: LibraryKind
  /** Operator-only, same-filesystem private staging; never grants read access. */
  quarantine?: string
}
/**
 * StoreOptions extension. `libraries` accepts parsed descriptors or the raw
 * LANTERN_LIBRARIES JSON string; malformed input fails closed with a status error.
 */
export type LibraryStoreOptions = StoreOptions & { libraries?: LibraryDescriptor[] | string }

export type ResolvedLibrary = {
  id: string
  name: string
  kind: LibraryKind
  legacy: boolean
  /** Configured path, absolute and normalised. Server-internal only. */
  path: string
  /** Real path of the folder when it currently resolves to a directory. */
  physical: string | null
  online: boolean
  /** Configuration problem that disables this library (scan and playback). */
  problem: string | null
  /** Physical subtrees the scanner skips (legacy compatibility only). */
  exclusions: string[]
  quarantine?: string
}
export type LibraryConfiguration = {
  libraries: ResolvedLibrary[]
  error: string | null
}

export const MAX_LIBRARIES = 32
const LEGACY_NAME = 'Media library'
const OVERLAP_PROBLEM = 'This library folder overlaps another configured library.'
const PROTECTED_PROBLEM =
  'Library folders must be separate from downloads, playback caches, live caches, recordings and demo media.'

/** True when `path` is `root` or lies beneath it (lexical comparison). */
export const contains = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)
}
const overlaps = (a: string, b: string) => contains(a, b) || contains(b, a)
const physicalOf = (path: string) => {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

const descriptorSchema = z
  .object({
    id: z.string().regex(LIBRARY_ID_PATTERN),
    name: z.string().trim().min(1).max(60),
    path: z
      .string()
      .min(1)
      .max(4096)
      .refine((p) => isAbsolute(p) && !p.includes('\0')),
    kind: z.enum(LIBRARY_KINDS as [LibraryKind, ...LibraryKind[]]).default('mixed'),
    quarantine: z
      .string()
      .min(1)
      .max(4096)
      .refine((p) => isAbsolute(p) && !p.includes('\0'))
      .optional(),
  })
  .strict()

type ParsedDescriptor = LibraryDescriptor & { kind: LibraryKind }
type Parsed = { descriptors: ParsedDescriptor[]; error: string | null; paths: string[] }
const parsedCache = new Map<string, Parsed>()

/** Parses LANTERN_LIBRARIES (JSON array) or descriptor arrays. Messages never echo paths. */
export function parseLibraryDescriptors(raw: unknown): Parsed {
  if (raw == null || raw === '') return { descriptors: [], error: null, paths: [] }
  const key = typeof raw === 'string' ? `s:${raw}` : `j:${JSON.stringify(raw)}`
  const cached = parsedCache.get(key)
  if (cached) return cached
  const result = parseUncached(raw)
  if (parsedCache.size > 16) parsedCache.clear()
  parsedCache.set(key, result)
  return result
}
function parseUncached(raw: unknown): Parsed {
  let value = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw)
    } catch {
      return { descriptors: [], error: 'LANTERN_LIBRARIES is not valid JSON.', paths: [] }
    }
  }
  if (!Array.isArray(value))
    return { descriptors: [], error: 'LANTERN_LIBRARIES must be a JSON array.', paths: [] }
  // Even an invalid configuration names folders caches and recordings must avoid.
  const paths = value
    .map((d) => (d && typeof d === 'object' ? (d as Row).path : null))
    .filter((p): p is string => typeof p === 'string' && isAbsolute(p))
  if (value.length > MAX_LIBRARIES)
    return { descriptors: [], error: `Configure at most ${MAX_LIBRARIES} libraries.`, paths }
  const descriptors: ParsedDescriptor[] = []
  for (const [index, entry] of value.entries()) {
    const parsed = descriptorSchema.safeParse(entry)
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0]
      return {
        descriptors: [],
        error: `Library ${index + 1} has an invalid ${typeof field === 'string' ? field : 'entry'}. Use id (lowercase letters, digits, hyphens), name, absolute path and kind (movies, series or mixed).`,
        paths,
      }
    }
    descriptors.push({
      ...parsed.data,
      path: resolve(parsed.data.path),
      ...(parsed.data.quarantine ? { quarantine: resolve(parsed.data.quarantine) } : {}),
    })
  }
  const ids = new Set<string>(),
    names = new Set<string>()
  for (const d of descriptors) {
    if (ids.has(d.id))
      return { descriptors: [], error: `Library id "${d.id}" is used more than once.`, paths }
    if (names.has(d.name.toLocaleLowerCase()))
      return { descriptors: [], error: `Library name "${d.name}" is used more than once.`, paths }
    ids.add(d.id)
    names.add(d.name.toLocaleLowerCase())
  }
  return { descriptors, error: null, paths }
}

type ProtectedRoot = { kind: 'download' | 'demo' | 'cache' | 'recordings'; physical: string }
function protectedRoots(options: StoreOptions): ProtectedRoot[] {
  const roots: { kind: ProtectedRoot['kind']; path: string | undefined }[] = [
    { kind: 'download', path: options.downloadRoot },
    { kind: 'demo', path: options.demo ? options.demoRoot : undefined },
    { kind: 'cache', path: options.playbackCacheRoot || '.data/playback-cache' },
    { kind: 'cache', path: options.iptvCacheRoot || '.data/iptv-cache' },
    { kind: 'recordings', path: options.recordingsRoot },
  ]
  return roots
    .filter((r): r is { kind: ProtectedRoot['kind']; path: string } => !!r.path)
    .map((r) => ({ kind: r.kind, physical: physicalOf(r.path) }))
}

/**
 * Resolves every configured library against the filesystem now. Cheap enough to
 * call per request; nothing is cached because mounts come and go.
 */
export function resolveLibraries(store: Store): LibraryConfiguration {
  const options = store.options as LibraryStoreOptions
  const parsed = parseLibraryDescriptors(options.libraries)
  let error = parsed.error
  const entries: Omit<ResolvedLibrary, 'physical' | 'online' | 'problem' | 'exclusions'>[] = []
  if (options.mediaRoot)
    entries.push({
      id: LEGACY_LIBRARY_ID,
      name: LEGACY_NAME,
      kind: 'mixed',
      legacy: true,
      path: resolve(options.mediaRoot),
    })
  if (!error) {
    const configured = parsed.descriptors
    const clash = configured.find((d) => d.id === LEGACY_LIBRARY_ID && options.mediaRoot)
    if (clash)
      error = `Library id "${LEGACY_LIBRARY_ID}" is reserved while LANTERN_MEDIA_ROOT is set. Choose another id or remove LANTERN_MEDIA_ROOT.`
    else for (const d of configured) entries.push({ ...d, legacy: false })
  }
  const libraries: ResolvedLibrary[] = entries.map((entry) => {
    let physical: string | null = null
    try {
      const actual = realpathSync(entry.path)
      if (statSync(actual).isDirectory()) physical = actual
    } catch {
      /* Offline: unmounted, renamed or unreadable. */
    }
    return { ...entry, physical, online: physical !== null, problem: null, exclusions: [] }
  })
  for (const [i, a] of libraries.entries())
    for (const b of libraries.slice(i + 1)) {
      const ka = a.physical ?? a.path,
        kb = b.physical ?? b.path
      if (overlaps(ka, kb) || overlaps(a.path, b.path)) a.problem = b.problem = OVERLAP_PROBLEM
    }
  const guarded = protectedRoots(options)
  for (const library of libraries) {
    const key = library.physical ?? library.path
    // Staging never becomes a scan source, even under an invalid overlapping
    // descriptor. The lifecycle consumer separately refuses the configuration.
    // Only an overlapping staging root is a scan exclusion: exclusions are part
    // of reviewed combined-range library digests, so a separate (valid)
    // recovery directory must not invalidate existing reviewed ranges.
    for (const root of configuredQuarantinePaths(store)) {
      const physical = physicalOf(root)
      if (overlaps(key, root) || overlaps(key, physical) || overlaps(library.path, root))
        library.exclusions.push(root, physical)
    }
    for (const root of guarded) {
      if (!overlaps(key, root.physical)) continue
      // LANTERN_MEDIA_ROOT historically skipped nested downloader payloads; keep
      // that behaviour (and skip caches) instead of disabling an existing library.
      if (library.legacy) library.exclusions.push(root.physical)
      else library.problem ??= PROTECTED_PROBLEM
    }
  }
  return { libraries, error }
}

/** Every configured library folder, valid or not, for cache/recording separation checks. */
export function configuredLibraryPaths(store: Store) {
  const options = store.options as LibraryStoreOptions
  const parsed = parseLibraryDescriptors(options.libraries)
  return [
    ...(options.mediaRoot ? [options.mediaRoot] : []),
    ...(parsed.error ? parsed.paths : parsed.descriptors.map((d) => d.path)),
  ]
}

/** Invalid descriptors still reserve their absolute staging paths from all readers/caches. */
export function configuredQuarantinePaths(store: Store) {
  let input: unknown = store.options.libraries
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input)
    } catch {
      return []
    }
  }
  if (!Array.isArray(input)) return []
  return input.flatMap((entry) =>
    entry &&
    typeof entry === 'object' &&
    typeof entry.quarantine === 'string' &&
    isAbsolute(entry.quarantine) &&
    !entry.quarantine.includes('\0')
      ? [resolve(entry.quarantine)]
      : [],
  )
}

/** Physical roots playback, subtitles and catalogue readiness may read from. */
export function authorizedLibraryRoots(store: Store) {
  return resolveLibraries(store)
    .libraries.filter((l) => l.online && !l.problem)
    .map((l) => l.physical!)
}

/** Physical cache and recording roots no catalogue file may resolve into. */
export function deniedMediaRoots(store: Store) {
  return [
    ...configuredQuarantinePaths(store).map(physicalOf),
    ...protectedRoots(store.options)
      .filter((r) => r.kind === 'cache' || r.kind === 'recordings')
      .map((r) => r.physical),
  ]
}

export function librariesConfigured(store: Store) {
  return resolveLibraries(store).libraries.length > 0
}

const ensured = new WeakSet<Store>()
/**
 * Idempotent schema extension. Safe to call from the Store constructor; library
 * entry points call it lazily so the feature works before parent integration.
 */
export function ensureLibrarySchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS library_sources (
      id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,state TEXT NOT NULL,message TEXT NOT NULL DEFAULT '',
      scanned_at TEXT,succeeded_at TEXT,discovered INTEGER NOT NULL DEFAULT 0,probed INTEGER NOT NULL DEFAULT 0,
      reused INTEGER NOT NULL DEFAULT 0,skipped INTEGER NOT NULL DEFAULT 0,missing INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS library_probes (
      path TEXT PRIMARY KEY,library_id TEXT NOT NULL,device TEXT NOT NULL,inode TEXT NOT NULL,size TEXT NOT NULL,
      mtime TEXT NOT NULL,ok INTEGER NOT NULL,duration REAL NOT NULL DEFAULT 0,resolution TEXT,probed_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS library_probes_identity ON library_probes(device,inode,size,mtime);
  `)
  if (!store.all('PRAGMA table_info(files)').some((c) => c.name === 'library_id'))
    store.db.exec('ALTER TABLE files ADD COLUMN library_id TEXT')
  store.db.exec('CREATE INDEX IF NOT EXISTS files_library ON files(library_id,present)')
  ensured.add(store)
}

export function recordLibraryOutcome(
  store: Store,
  library: Pick<ResolvedLibrary, 'id' | 'name' | 'kind'>,
  outcome: {
    state: string
    message: string | null
    files?: number
    probed?: number
    reused?: number
    skipped?: number
    missing?: number
  },
) {
  const now = new Date().toISOString(),
    ok = outcome.state === 'ready'
  store.run(
    `INSERT INTO library_sources (id,name,kind,state,message,scanned_at,succeeded_at,discovered,probed,reused,skipped,missing)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,state=excluded.state,message=excluded.message,
       scanned_at=excluded.scanned_at,succeeded_at=COALESCE(excluded.succeeded_at,library_sources.succeeded_at),
       discovered=CASE WHEN excluded.state='ready' THEN excluded.discovered ELSE library_sources.discovered END,
       probed=CASE WHEN excluded.state='ready' THEN excluded.probed ELSE library_sources.probed END,
       reused=CASE WHEN excluded.state='ready' THEN excluded.reused ELSE library_sources.reused END,
       skipped=CASE WHEN excluded.state='ready' THEN excluded.skipped ELSE library_sources.skipped END,
       missing=CASE WHEN excluded.state='ready' THEN excluded.missing ELSE library_sources.missing END`,
    library.id,
    library.name,
    library.kind,
    outcome.state,
    outcome.message ?? '',
    now,
    ok ? now : null,
    outcome.files ?? 0,
    outcome.probed ?? 0,
    outcome.reused ?? 0,
    outcome.skipped ?? 0,
    outcome.missing ?? 0,
  )
}

/** Read-only per-library status. Contains no paths or provider settings. */
export function librarySourcesStatus(store: Store): LibrarySourcesStatus {
  ensureLibrarySchema(store)
  const config = resolveLibraries(store)
  const rows = new Map(store.all('SELECT * FROM library_sources').map((r) => [r.id, r]))
  const counts = new Map(
    store
      .all(
        `SELECT f.library_id,COUNT(*) files,COUNT(DISTINCT f.title_id) titles,
          SUM(CASE WHEN p.ok=1 THEN 1 ELSE 0 END) probed
         FROM files f LEFT JOIN library_probes p ON p.path=f.path
         WHERE f.source='library' AND f.present=1 AND f.library_id IS NOT NULL GROUP BY f.library_id`,
      )
      .map((r) => [r.library_id as string, r]),
  )
  const source = (
    id: string,
    name: string,
    kind: LibraryKind,
    legacy: boolean,
    available: boolean,
    state: LibrarySource['state'],
    message: string | null,
  ): LibrarySource => {
    const row = rows.get(id),
      count = counts.get(id)
    const files = Number(count?.files ?? 0),
      probed = Number(count?.probed ?? 0)
    return {
      id,
      name,
      kind,
      legacy,
      available,
      state,
      message,
      lastScan: row?.scanned_at ?? null,
      lastSuccess: row?.succeeded_at ?? null,
      files,
      titles: Number(count?.titles ?? 0),
      probed,
      unprobed: files - probed,
      skipped: Number(row?.skipped ?? 0),
    }
  }
  const libraries = config.libraries.map((l) => {
    const row = rows.get(l.id)
    const state = l.problem
      ? 'invalid'
      : ((row?.state as LibrarySource['state']) ?? 'never-scanned')
    const message =
      l.problem ??
      (!l.online
        ? 'The library folder is unavailable now. Its catalogue entries and viewing history are kept.'
        : row?.message || null)
    return source(l.id, l.name, l.kind, l.legacy, l.online && !l.problem, state, message)
  })
  const configured = new Set(config.libraries.map((l) => l.id))
  for (const id of counts.keys())
    if (!configured.has(id)) {
      const row = rows.get(id)
      libraries.push(
        source(
          id,
          row?.name ?? id,
          (row?.kind as LibraryKind) ?? 'mixed',
          id === LEGACY_LIBRARY_ID,
          false,
          'unconfigured',
          'This library is no longer configured. Its files are unavailable; catalogue entries and history are kept.',
        ),
      )
    }
  return {
    libraries,
    configurationError: config.error,
    unassignedFiles: store.one(
      "SELECT COUNT(*) n FROM files WHERE source='library' AND present=1 AND library_id IS NULL",
    )!.n,
  }
}

/** Validates a client-supplied library id against configuration (never a path). */
export function requireLibrary(store: Store, libraryId: unknown) {
  if (typeof libraryId !== 'string' || !LIBRARY_ID_PATTERN.test(libraryId))
    return fail(400, 'Choose a configured library.')
  return (
    resolveLibraries(store).libraries.find((l) => l.id === libraryId) ??
    fail(404, 'Unknown library.')
  )
}

/** Request body for POST library/scan: `{}` scans all, `{ "library": "<id>" }` scans one. */
export const libraryScanRequest = z
  .object({ library: z.string().regex(LIBRARY_ID_PATTERN).optional() })
  .strict()

/** Titles with at least one present file in the library (for `?library=<id>` filters). */
export function libraryTitleIds(store: Store, libraryId: string) {
  ensureLibrarySchema(store)
  const library = requireLibrary(store, libraryId)
  return new Set(
    store
      .all<{
        title_id: string
      }>(
        "SELECT DISTINCT title_id FROM files WHERE source='library' AND present=1 AND library_id=?",
        library.id,
      )
      .map((r) => r.title_id),
  )
}

/** Configured libraries holding present files of a title, in configuration order. */
export function titleLibraries(store: Store, titleId: string) {
  ensureLibrarySchema(store)
  const ids = new Set(
    store
      .all(
        "SELECT DISTINCT library_id FROM files WHERE title_id=? AND source='library' AND present=1 AND library_id IS NOT NULL",
        titleId,
      )
      .map((r) => r.library_id as string),
  )
  return resolveLibraries(store)
    .libraries.filter((l) => ids.has(l.id))
    .map((l) => ({ id: l.id, name: l.name, kind: l.kind, available: l.online && !l.problem }))
}
