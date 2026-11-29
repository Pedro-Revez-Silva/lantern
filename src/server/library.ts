import { requireNodeFileRecords, requireNodeVodAdmission } from './file-record-owner.ts'
import { mediaPath, inside, LOCAL_MEDIA_FORMATS } from './media-paths.ts'
import { checkpoint, executionSignal } from './execution.ts'
import {
  classifySourceNumbering,
  findSeriesSource,
  mapSourceEpisode,
  matchLibraryCoordinate,
} from './series-matching.ts'
import {
  carryFileCoordinate,
  ensureCoordinateSchema,
  recordFileCoordinate,
} from './source-coordinates.ts'
import type { SourceCoordinate } from '../lib/source-coordinates.ts'
import { acquisitionMissing } from './acquisition-config.ts'
import { libraryScanBudget, libraryScanBudgetLimits } from './library-scan-budget.ts'
import { existsSync, realpathSync, statSync, type Dirent } from 'node:fs'
import { readdir, realpath, stat, lstat } from 'node:fs/promises'
import { basename, dirname, extname, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { Store, HttpError, digest, fail, type Row } from './store.ts'
import { titleRow } from './domain.ts'
import { assertFileLibrary } from './library-access.ts'
import { carryReviewedBinding, ensureFileBindingSchema } from './file-bindings.ts'
import { recordCatalogueIdentity } from './catalogue-identities.ts'
import { lifecycleFileUnavailable, lifecycleRetainedPaths } from './media-availability.ts'
import { acquireMediaClaim, withMediaClaim, type MediaClaim } from './media-claims.ts'
import { claimedFileBody, sameReadIdentity } from './media-file-reader.ts'
import { rawVodRead, type VodRead } from './vod-ownership.ts'
import {
  claimByFile,
  claimFor,
  claimForPath,
  sameIdentity as sameClaimIdentity,
} from './episode-segments.ts'
import { partsMemberInvolved } from './episode-parts-store.ts'
import { consolidatedTitleIds, currentTitleId } from './title-consolidation.ts'
import {
  ensureLibrarySchema,
  librariesConfigured,
  librarySourcesStatus,
  recordLibraryOutcome,
  requireLibrary,
  resolveLibraries,
  type ResolvedLibrary,
} from './library-sources.ts'
import type { LibraryStatus, Profile } from '../lib/types.ts'
import type {
  LibraryScanOutcome,
  LibraryScanResult,
  LibrarySourcesStatus,
} from '../lib/library-sources.ts'

const mimeTypes: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
}
/**
 * Default per-library safety bound; incremental probing keeps rescans cheap
 * below it. Operators may set LANTERN_SCAN_MAX_FILES (library-scan-budget.ts).
 */
export const MAX_FILES_PER_LIBRARY = libraryScanBudgetLimits.defaultFiles
export async function permittedPath(store: Store, path: string) {
  return mediaPath(store, path)
}
export type ProbeResult = { duration: number; resolution: string | null; ok: boolean }
/**
 * Reads container duration and video height. `ok` means ffprobe parsed the
 * container; it is not a codec, decode or playability validation.
 */
export async function probe(path: string, signal?: AbortSignal): Promise<ProbeResult> {
  const unreadable = { duration: 0, resolution: null, ok: false }
  return new Promise((resolveResult) => {
    if (signal?.aborted) {
      resolveResult(unreadable)
      return
    }
    const child = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file,pipe',
        '-format_whitelist',
        LOCAL_MEDIA_FORMATS,
        '-show_entries',
        'format=duration:stream=height',
        '-of',
        'json',
        path,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let output = ''
    let done = false
    let stopping = false
    const finish = (result: ProbeResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      resolveResult(result)
    }
    const abort = () => {
      if (done || stopping) return
      stopping = true
      clearTimeout(timer)
      child.kill('SIGKILL')
    }
    // A kill request is not evidence that the process and its inherited stdio
    // closed. Keep the source claim until 'close'; a stuck OS read stays held.
    const timer = setTimeout(abort, 10000)
    signal?.addEventListener('abort', abort, { once: true })
    child.stdout.on('data', (chunk) => {
      if (output.length < 64000) output += chunk.toString()
    })
    child.on('error', () => {
      if (!child.pid) finish(unreadable)
      else abort()
    })
    child.on('close', (code) => {
      if (stopping || code !== 0) return finish(unreadable)
      try {
        const data = JSON.parse(output)
        const height = data.streams?.find((s: Row) => s.height)?.height
        finish({
          duration: Number(data.format?.duration) || 0,
          resolution: height ? `${height}p` : null,
          ok: !!data.format,
        })
      } catch {
        finish(unreadable)
      }
    })
  })
}

/** A per-library failure with the state recorded for it. */
class LibraryScanError extends HttpError {
  state: 'offline' | 'invalid' | 'failed'
  constructor(status: number, state: 'offline' | 'invalid' | 'failed', message: string) {
    super(status, message)
    this.state = state
  }
}
/** Cancellation from server shutdown or background-job ownership loss. */
class Interrupted extends Error {
  original: unknown
  constructor(original: unknown) {
    super('Library scan interrupted.')
    this.original = original
  }
}
const KEPT = 'Existing catalogue entries and viewing history were kept.'
const folderName = (library: ResolvedLibrary) =>
  library.legacy ? 'The configured library folder' : `The ${library.name} folder`

type Discovered = {
  path: string
  name: string
  year: number
  titleId: string
  fileId: string
  episode: { season: number; number: number; index: number } | null
  episodeId: string | null
  subtitles: { path: string; language: string; label: string }[]
  duration: number
  resolution: string | null
  identity: { device: string; inode: string; size: string; mtime: string }
  probe: { ok: boolean; probedAt: number }
  renamedFrom: string | null
  /** The binding this classification relied on; rechecked when the library commits. */
  basis: {
    fileId: string
    titleId: string
    episodeId: string | null
    revision: number | null
  } | null
  /** An older destination row must also stay unchanged before a reviewed move is carried. */
  destinationBasis?: Discovered['basis']
  /** A reviewed (administrator-corrected) binding: kept as is, never reclassified. */
  reviewed: boolean
  numbering: {
    sourceId: string | null
    revision: string | null
    /** Null for an absolute/date coordinate: no source season/episode is invented. */
    season: number | null
    number: number | null
    evidence: string
    coordinate?: SourceCoordinate
  } | null
  /** Bound by a reviewed absolute/date alias to this existing episode; rechecked at commit. */
  coordinate?: { titleId: string; episodeId: string; filename: string }
  numberingFilename?: string
}

/**
 * Sidecars of one media file: regular files in `entries` (the file's folder)
 * named `<basename>.<en|pt-PT>.(srt|vtt)` (or the owner's canonical regional
 * name), re-validated inside the library. An exact naming convention, never a
 * content verdict.
 */
export async function sidecarFiles(
  store: Store,
  path: string,
  entries: Dirent[],
  contained: (path: string) => boolean,
) {
  const subtitles: { path: string; language: string; label: string }[] = []
  const directory = dirname(path),
    filename = basename(path, extname(path))
  for (const sibling of entries) {
    if (!sibling.isFile() || !sibling.name.startsWith(`${filename}.`)) continue
    // The owner's canonical regional sidecar includes both region and base
    // language. This is an exact naming convention, never a content verdict.
    const match =
      /\.subtitler\.(pt-PT)\.pt\.srt$/i.exec(sibling.name) ??
      /\.(en|eng|pt-PT|pt_PT)\.(srt|vtt)$/i.exec(sibling.name)
    if (!match) continue // Generic Portuguese and pt-BR never silently satisfy pt-PT.
    const subtitlePath = await permittedPath(store, resolve(directory, sibling.name))
    if (!contained(subtitlePath)) continue
    const language = /^en/i.test(match[1]) ? 'en' : 'pt-PT'
    subtitles.push({
      path: subtitlePath,
      language,
      label: language === 'en' ? 'English' : 'Português (Portugal)',
    })
  }
  return subtitles
}

const running = new WeakSet<Store>()
/**
 * Scans every configured library, or one library by id. Each library commits
 * independently: a failed, ambiguous, offline or interrupted library changes
 * nothing of its own presence and never touches other libraries' files.
 * Throws after committing the libraries that succeeded when any library failed.
 */
export async function scanLibrary(
  store: Store,
  options: { libraryId?: string } = {},
): Promise<LibraryScanResult> {
  requireNodeFileRecords(store)
  ensureLibrarySchema(store)
  const config = resolveLibraries(store)
  if (!config.libraries.length)
    return fail(
      400,
      config.error
        ? `Library configuration is invalid: ${config.error}`
        : 'Configure LANTERN_LIBRARIES or LANTERN_MEDIA_ROOT before scanning your library.',
    )
  const targets = options.libraryId ? [requireLibrary(store, options.libraryId)] : config.libraries
  // An invalid operator budget refuses every library before any walk, claim or write.
  const budget = libraryScanBudget(store)
  if (budget.error !== null) return fail(409, budget.error)
  const maxFiles = budget.maxFiles
  if (running.has(store)) return fail(409, 'A library scan is already running.')
  running.add(store)
  try {
    const outcomes: LibraryScanOutcome[] = [],
      errors: HttpError[] = [],
      titles = new Set<string>()
    for (const library of targets) {
      try {
        const scanned = await withMediaClaim(
          store,
          'scan',
          [{ kind: 'library', id: library.id }],
          (claim) => scanOne(store, library, config.libraries, claim, maxFiles),
        )
        outcomes.push(scanned.outcome)
        for (const title of scanned.titles) titles.add(title)
      } catch (error) {
        if (error instanceof Interrupted) {
          if (!store.closed)
            recordLibraryOutcome(store, library, {
              state: 'interrupted',
              message: `The scan was interrupted before it finished. ${KEPT}`,
            })
          throw error.original
        }
        const failure =
          error instanceof HttpError
            ? error
            : new HttpError(500, `Lantern could not read part of this library. ${KEPT}`)
        if (store.closed) throw error
        const state = error instanceof LibraryScanError ? error.state : 'failed'
        recordLibraryOutcome(store, library, { state, message: failure.message })
        outcomes.push({
          id: library.id,
          name: library.name,
          state,
          message: failure.message,
          files: 0,
          titles: 0,
          probed: 0,
          reused: 0,
          unprobed: 0,
          skipped: 0,
          missing: 0,
        })
        errors.push(failure)
      }
    }
    if (errors.length) {
      if (targets.length === 1) throw errors[0]
      const failed = outcomes.filter((o) => o.state !== 'ready')
      fail(
        failed.every((o) => o.state === 'offline') ? 503 : 409,
        failed.map((o) => `${o.name}: ${o.message}`).join(' ') +
          (failed.length < outcomes.length ? ' The other libraries were scanned.' : ''),
      )
    }
    return {
      files: outcomes.reduce((sum, o) => sum + o.files, 0),
      titles: titles.size,
      libraries: outcomes,
    }
  } finally {
    running.delete(store)
  }
}

async function scanOne(
  store: Store,
  library: ResolvedLibrary,
  all: ResolvedLibrary[],
  workClaim: MediaClaim,
  maxFiles: number,
) {
  if (library.problem) throw new LibraryScanError(409, 'invalid', library.problem)
  ensureFileBindingSchema(store)
  ensureCoordinateSchema(store)
  if (!library.online || !library.physical)
    throw new LibraryScanError(503, 'offline', `${folderName(library)} is unavailable. ${KEPT}`)
  const root = library.physical
  const guard = () => {
    try {
      checkpoint(store)
      workClaim.check()
    } catch (error) {
      throw new Interrupted(error)
    }
  }
  const rootDevice = (await stat(root, { bigint: true })).dev
  const excluded = (path: string) => library.exclusions.some((x) => inside(x, path))
  const contained = (path: string) => inside(root, path) && !excluded(path)
  const unreadable = () =>
    fail(
      409,
      `A folder in ${library.legacy ? 'this library' : library.name} could not be read. ${KEPT}`,
    )
  const candidates: string[] = []
  let rootEntries = 0
  async function walk(directory: string, depth = 0) {
    if (depth > 12) return
    // A larger budget means a longer walk: stop at shutdown or lost ownership.
    guard()
    const entries = await readdir(directory, { withFileTypes: true }).catch(unreadable)
    if (depth === 0) rootEntries = entries.length
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const path = resolve(directory, entry.name)
      if (excluded(path)) continue
      if (entry.isDirectory()) await walk(path, depth + 1)
      else if (entry.isFile() && mimeTypes[extname(path).toLowerCase()]) candidates.push(path)
      if (candidates.length > maxFiles)
        fail(
          400,
          `${library.legacy ? 'This library' : library.name} has more than ${maxFiles} video files, above the library scan limit. Nothing in it was changed. ${KEPT} An administrator can raise LANTERN_SCAN_MAX_FILES (up to ${libraryScanBudgetLimits.maxFiles}) and restart Lantern.`,
        )
    }
  }
  await walk(root)
  guard()
  const configuredIds = new Set(all.map((l) => l.id))
  const adoptable = () =>
    store
      .all<{
        id: string
        path: string
        library_id: string | null
      }>("SELECT id,path,library_id FROM files WHERE source='library' AND present=1")
      .filter(
        (f) => (f.library_id === null || !configuredIds.has(f.library_id)) && contained(f.path),
      )
  const members =
    store.one(
      "SELECT COUNT(*) n FROM files WHERE source='library' AND present=1 AND library_id=?",
      library.id,
    )!.n + adoptable().length
  // An unmounted network or USB drive usually leaves an empty mount point.
  if (rootEntries === 0 && members > 0)
    throw new LibraryScanError(
      503,
      'offline',
      `${folderName(library)} is empty, as if its drive were not mounted. ${members} catalogued files were kept; restore the drive and rescan.`,
    )

  // Physical identity first, so renames can be told apart from hard links.
  const located: { path: string; verified: string; identity: Discovered['identity'] }[] = []
  const retainedRegistry = !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_file_availability'",
  )
  let retainedSkipped = 0
  for (const path of candidates) {
    guard()
    if (retainedRegistry) {
      const held = await lstat(path, { bigint: true })
      if (
        lifecycleFileUnavailable(store, { path, device: String(held.dev), inode: String(held.ino) })
      ) {
        retainedSkipped++
        continue
      }
    }
    const verified = await permittedPath(store, path)
    if (!contained(verified)) fail(403, `A file in this library resolves outside it. ${KEPT}`)
    const info = await stat(verified, { bigint: true })
    located.push({
      path,
      verified,
      identity: {
        device: String(info.dev),
        inode: String(info.ino),
        size: String(info.size),
        mtime: String(info.mtimeNs),
      },
    })
  }
  const identityKey = (i: Discovered['identity']) => `${i.device}:${i.inode}:${i.size}:${i.mtime}`
  const identityCount = new Map<string, number>()
  for (const l of located)
    identityCount.set(
      identityKey(l.identity),
      (identityCount.get(identityKey(l.identity)) ?? 0) + 1,
    )
  const verifiedPaths = new Set(located.map((l) => l.verified))

  const discovered: Discovered[] = []
  const directories = new Map<string, Dirent[]>()
  const listing = async (directory: string) => {
    if (!directories.has(directory))
      directories.set(
        directory,
        await readdir(directory, { withFileTypes: true }).catch(unreadable),
      )
    return directories.get(directory)!
  }
  // Registered combined sources (episode-segments.ts), recognised by path or
  // physical identity BEFORE any filename classification: kept only at their
  // exact attested path and identity, never catalogued as ordinary files.
  const claimedKept: {
    fileId: string
    setId: string
    path: string
    subtitles: { path: string; language: string; label: string }[]
  }[] = []
  let relocated = 0
  let deferredEpisodes = 0
  let probed = 0,
    reused = 0,
    skipped = retainedSkipped
  for (const { path, verified, identity } of located) {
    guard()
    if (
      lifecycleFileUnavailable(store, {
        path: verified,
        device: identity.device,
        inode: identity.inode,
      })
    ) {
      skipped++
      continue
    }
    const claim = claimFor(store, verified, identity)
    if (claim) {
      if (
        claim.path === verified &&
        claim.library_id === library.id &&
        sameClaimIdentity(identity, claim)
      )
        claimedKept.push({
          fileId: claim.file_id,
          setId: claim.id,
          path: verified,
          subtitles: await sidecarFiles(store, path, await listing(dirname(path)), contained),
        })
      else relocated++
      continue
    }
    const filename = basename(path, extname(path))
    const marker = /[ ._-](?:S\d{1,3}[ ._-]*E\d{1,4}|\d{1,3}x\d{1,4})/i.exec(filename),
      classified = classifySourceNumbering(filename),
      numbers =
        classified.kind === 'coordinate' ? ({ kind: 'unknown', reason: '' } as const) : classified
    const knownFiles = store.all(
      'SELECT f.id,f.title_id,f.episode_id,f.present,b.revision reviewed FROM files f LEFT JOIN file_binding_current b ON b.file_id=f.id WHERE f.path=?',
      verified,
    )
    if (knownFiles.length > 1)
      fail(
        409,
        'This library path is mapped to multiple catalogue identities. Resolve the mapping before scanning.',
      )
    // The same physical file (device, inode, size, mtime) at a new path keeps its
    // probe and, when moved, its reviewed binding. The old path must be gone: hard
    // links, copies or several candidates for one identity fall back to normal
    // classification.
    const previous = store
      .all(
        'SELECT * FROM library_probes WHERE device=? AND inode=? AND size=? AND mtime=? AND path<>?',
        identity.device,
        identity.inode,
        identity.size,
        identity.mtime,
        verified,
      )
      .filter((p) => !verifiedPaths.has(p.path) && !existsSync(p.path))
    const cached = store.one('SELECT * FROM library_probes WHERE path=?', verified)
    const sameIdentity = (row: Row | undefined) =>
      !!row &&
      row.device === identity.device &&
      row.inode === identity.inode &&
      row.size === identity.size &&
      row.mtime === identity.mtime
    // A continuously present path retains its own binding, even if a hard-linked
    // alias was corrected and then removed. Missing historical paths, however,
    // must not override the latest review of a physical file returning to them.
    const continuous = knownFiles[0]?.present === 1 && sameIdentity(cached)
    const latestReviewed =
      !continuous && identityCount.get(identityKey(identity)) === 1
        ? store
            .all(
              `SELECT f.id,f.path,f.title_id,f.episode_id,b.revision reviewed
           FROM file_binding_current b JOIN files f ON f.id=b.file_id
           JOIN file_binding_corrections c ON c.id=b.correction_id
           WHERE f.source='library' AND c.device=? AND c.inode=? AND c.size=? AND c.mtime=?
           ORDER BY c.rowid DESC`,
              identity.device,
              identity.inode,
              identity.size,
              identity.mtime,
            )
            .find(
              (row) =>
                basename(row.path) === basename(verified) &&
                (row.path === verified || (!verifiedPaths.has(row.path) && !existsSync(row.path))),
            )
        : undefined
    const movedReviewed = latestReviewed?.path !== verified ? latestReviewed : undefined
    const renamed = movedReviewed
      ? previous.find((row) => row.path === movedReviewed.path)
      : !knownFiles.length &&
          previous.length === 1 &&
          identityCount.get(identityKey(identity)) === 1
        ? previous[0]
        : undefined
    // Only a move that keeps the filename carries the binding: a changed name may
    // be a deliberate numbering correction and is classified afresh.
    const carried = movedReviewed
      ? [movedReviewed]
      : renamed && basename(renamed.path) === basename(verified)
        ? store.all(
            "SELECT f.id,f.title_id,f.episode_id,b.revision reviewed FROM files f LEFT JOIN file_binding_current b ON b.file_id=f.id WHERE f.path=? AND f.source='library'",
            renamed.path,
          )
        : []
    const knownFile =
      movedReviewed ?? knownFiles[0] ?? (carried.length === 1 ? carried[0] : undefined)
    const renamedFrom =
      movedReviewed?.path ?? (!knownFiles.length && carried.length === 1 ? renamed!.path : null)
    // An administrator-reviewed binding (docs/file-bindings.md) is authoritative:
    // its title and episode (or none, for a film) are kept even when the
    // filename still looks like the former movie/series or episode.
    const reviewed = knownFile?.reviewed != null
    const reviewedEpisode =
      reviewed && knownFile!.episode_id
        ? store.one('SELECT season,number FROM episodes WHERE id=?', knownFile!.episode_id)
        : undefined
    // A NEW file named by an absolute number or air date (docs/source-coordinate-aliases.md)
    // in a series or mixed library binds only through a reviewed alias of an existing
    // series' library source. Otherwise it is skipped: never a film, never a new
    // episode. Movie libraries keep film parsing; existing files keep their binding.
    const coordinate =
      !knownFile &&
      !marker &&
      library.kind !== 'movies' &&
      (classified.kind === 'coordinate' || (classified.kind === 'unknown' && classified.coordinate))
        ? classified.kind === 'coordinate'
          ? matchLibraryCoordinate(store, filename, classified)
          : null
        : undefined
    if (coordinate === null) {
      skipped++
      continue
    }
    // Library kind constrains new discoveries; existing bindings are never reassigned.
    if (
      !knownFile &&
      ((library.kind === 'movies' && marker) ||
        (library.kind === 'series' && !marker && !coordinate))
    ) {
      skipped++
      continue
    }
    if (!reviewed && marker && numbers.kind !== 'episode') {
      // A new combined file is not an ordinary episode and grants no playback.
      // Defer it before probing so unrelated single episodes can be catalogued.
      // Existing identities remain protected by the stricter review boundary.
      if (knownFile)
        fail(
          409,
          'Combined or ambiguous episode files need explicit segment review before scanning.',
        )
      deferredEpisodes++
      skipped++
      continue
    }
    const unchanged = (row: Row | undefined) =>
      !!row &&
      row.ok === 1 &&
      row.device === identity.device &&
      row.inode === identity.inode &&
      row.size === identity.size &&
      row.mtime === identity.mtime
    const reusable = unchanged(cached) ? cached : unchanged(renamed) ? renamed : undefined
    let info: ProbeResult, probedAt: number
    if (reusable) {
      info = { duration: reusable.duration, resolution: reusable.resolution, ok: true }
      probedAt = reusable.probed_at
      reused++
    } else {
      info = await probe(
        verified,
        AbortSignal.any([executionSignal(store, 10000), workClaim.signal]),
      )
      guard()
      probedAt = Date.now()
      probed++
    }
    const episode = reviewed
      ? reviewedEpisode
        ? { season: reviewedEpisode.season, number: reviewedEpisode.number, index: -1 }
        : null
      : coordinate
        ? { season: coordinate.episode.season, number: coordinate.episode.number, index: -1 }
        : marker && numbers.kind === 'episode'
          ? { season: numbers.season, number: numbers.number, index: marker.index }
          : null
    const yearMatch = /[ (._-]((?:19|20)\d{2})(?:[ )._-]|$)/.exec(filename)
    const end = (reviewed ? null : episode?.index) ?? yearMatch?.index ?? filename.length
    const prefix = filename.slice(0, end).replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim()
    const seriesPart = !reviewed && episode != null && end === episode.index
    const name = coordinate
      ? coordinate.title.name
      : (seriesPart ? prefix.replace(/\s+-$/, '') : prefix) || filename
    const year = coordinate ? coordinate.title.year : yearMatch ? Number(yearMatch[1]) : 0
    const consolidated = consolidatedTitleIds(store)
    const catalogue =
      reviewed || coordinate || knownFile ? [] : store.all('SELECT id,name,year,kind FROM titles')
    const named = (spelling: string) =>
      catalogue.filter(
        (t) =>
          !consolidated.has(t.id) &&
          t.name.toLowerCase() === spelling.toLowerCase() &&
          (!year || t.year === year) &&
          t.kind === (episode ? 'series' : 'movie'),
      )
    const literal = seriesPart && prefix && prefix !== name ? named(prefix) : []
    const spelling = literal.length ? prefix : name
    const matches = literal.length ? literal : named(name)
    if (matches.length > 1)
      fail(
        409,
        `Ambiguous library match for ${spelling}. Resolve the duplicate catalogue identities before scanning.`,
      )
    const existing = matches[0]
    const titleId = currentTitleId(
      store,
      knownFile?.title_id ??
        coordinate?.title.id ??
        existing?.id ??
        `library-${digest(`${name.toLowerCase()}|${year}|${episode ? 'series' : 'movie'}`).slice(0, 24)}`,
    )
    const fileId = `file-${digest(verified).slice(0, 24)}`
    let episodeId = reviewed
      ? ((knownFile!.episode_id ?? null) as string | null)
      : coordinate
        ? (coordinate.episode.id as string)
        : (knownFile?.episode_id ??
          (episode
            ? (store.one(
                'SELECT id FROM episodes WHERE title_id=? AND season=? AND number=?',
                titleId,
                episode.season,
                episode.number,
              )?.id ?? `${titleId}-s${episode.season}e${episode.number}`)
            : null))
    let numbering: Discovered['numbering'] = coordinate
      ? {
          sourceId: coordinate.source.id,
          revision: coordinate.source.revision,
          season: null,
          number: null,
          evidence: coordinate.evidence,
          coordinate: coordinate.coordinate,
        }
      : !reviewed && episode && numbers.kind === 'episode'
        ? {
            sourceId: null as string | null,
            revision: null as string | null,
            season: numbers.season,
            number: numbers.number,
            evidence: knownFile?.episode_id
              ? renamedFrom
                ? 'Existing file binding carried across a rename of the same physical file; source numbering was not reinterpreted.'
                : 'Existing file binding retained; source numbering was not reinterpreted.'
              : 'Local catalogue numbering from filename; provider linking remains a separate explicit review.',
          }
        : null
    const numberingFilename =
      !reviewed && !coordinate && episode && !knownFile?.episode_id ? filename : undefined
    if (numberingFilename !== undefined && episode) {
      const source = findSeriesSource(store, titleId, 'library', 0, filename),
        provider = store.one('SELECT title_id FROM title_metadata WHERE title_id=?', titleId)
      if (source || provider) {
        const mapped =
          (source ? mapSourceEpisode(store, source, episode.season, episode.number) : null) ??
          fail(
            409,
            `Review library source numbering and native metadata for ${name} before scanning. Existing file presence was retained.`,
          )
        episodeId = mapped.id
        numbering = {
          sourceId: source!.id,
          revision: source!.revision,
          season: numbers.kind === 'episode' ? numbers.season : episode.season,
          number: numbers.kind === 'episode' ? numbers.number : episode.number,
          evidence:
            store.one(
              'SELECT evidence FROM episode_aliases WHERE source_id=? AND season=? AND number=?',
              source!.id,
              numbering!.season,
              numbering!.number,
            )?.evidence ?? source!.evidence,
        }
        episode.season = mapped.season
        episode.number = mapped.number
      }
    }
    // Sidecars are re-validated every scan: regular files only, inside this library.
    const subtitles = await sidecarFiles(store, path, await listing(dirname(path)), contained)
    discovered.push({
      path: verified,
      name,
      year,
      titleId,
      fileId,
      episode,
      episodeId,
      subtitles,
      numbering,
      numberingFilename,
      duration: info.duration,
      resolution: info.resolution,
      identity,
      probe: { ok: info.ok, probedAt },
      renamedFrom,
      basis: knownFile
        ? {
            fileId: knownFile.id,
            titleId: knownFile.title_id,
            episodeId: knownFile.episode_id ?? null,
            revision: knownFile.reviewed ?? null,
          }
        : null,
      destinationBasis:
        movedReviewed && knownFiles[0]
          ? {
              fileId: knownFiles[0].id,
              titleId: knownFiles[0].title_id,
              episodeId: knownFiles[0].episode_id ?? null,
              revision: knownFiles[0].reviewed ?? null,
            }
          : null,
      reviewed,
      ...(coordinate
        ? {
            coordinate: {
              titleId: coordinate.title.id,
              episodeId: coordinate.episode.id,
              filename,
            },
          }
        : {}),
    })
  }
  guard()
  // The folder must still be the same physical directory before presence changes.
  let stable = false
  try {
    stable =
      realpathSync(library.path) === root && statSync(root, { bigint: true }).dev === rootDevice
  } catch {
    stable = false
  }
  if (!stable)
    throw new LibraryScanError(
      503,
      'offline',
      `${folderName(library)} became unavailable during the scan. ${KEPT}`,
    )
  let missing = 0
  const relocatedMessage = relocated
    ? `${relocated} registered combined episode ${relocated === 1 ? 'source was' : 'sources were'} moved, renamed, linked or replaced. ${relocated === 1 ? 'It stays' : 'They stay'} unavailable and ${relocated === 1 ? 'is' : 'are'} not catalogued as ordinary files; relocation review is not supported yet.`
    : null
  const deferredMessage = deferredEpisodes
    ? `${deferredEpisodes} ${deferredEpisodes === 1 ? 'file with combined or ambiguous episode numbers was' : 'files with combined or ambiguous episode numbers were'} skipped. Review each file’s episode boundaries before adding it.`
    : null
  const scanMessage = [relocatedMessage, deferredMessage].filter(Boolean).join(' ') || null
  store.transaction(() => {
    workClaim.check()
    // A combined source registered while this scan classified files: nothing
    // here may catalogue it (or one of its links) as an ordinary file.
    for (const item of discovered)
      if (claimFor(store, item.path, item.identity))
        throw new LibraryScanError(
          409,
          'failed',
          `A combined episode source in ${library.legacy ? 'this library' : library.name} was registered during the scan. Nothing in this library was changed; scan it again. ${KEPT}`,
        )
    // A binding corrected while this scan was classifying files makes the
    // classification stale: commit nothing for this library and ask for a rescan.
    for (const item of discovered) {
      for (const basis of [item.basis, item.destinationBasis]) {
        if (!basis) continue
        const now = store.one(
          'SELECT f.title_id,f.episode_id,b.revision FROM files f LEFT JOIN file_binding_current b ON b.file_id=f.id WHERE f.id=?',
          basis.fileId,
        )
        if (
          !now ||
          now.title_id !== basis.titleId ||
          (now.episode_id ?? null) !== basis.episodeId ||
          (now.revision ?? null) !== basis.revision
        )
          throw new LibraryScanError(
            409,
            'failed',
            `A file binding in ${library.legacy ? 'this library' : library.name} was corrected during the scan. Nothing in this library was changed; scan it again. ${KEPT}`,
          )
      }
    }
    // Recheck the selected source and mapping after probes. A newly added
    // group-specific source can supersede one whose own revision never changed.
    for (const item of discovered) {
      const sourceId = item.numbering?.sourceId
      const numbers = item.coordinate && classifySourceNumbering(item.coordinate.filename)
      const currentCoordinate =
        item.coordinate && numbers?.kind === 'coordinate'
          ? matchLibraryCoordinate(store, item.coordinate.filename, numbers)
          : null
      const selected =
        item.numberingFilename !== undefined
          ? findSeriesSource(store, item.titleId, 'library', 0, item.numberingFilename)
          : null
      const changed =
        (item.numberingFilename !== undefined &&
          ((selected?.id ?? null) !== (sourceId ?? null) ||
            (selected?.revision ?? null) !== (item.numbering?.revision ?? null))) ||
        (item.coordinate &&
          (!currentCoordinate ||
            currentCoordinate.source.id !== sourceId ||
            currentCoordinate.source.revision !== item.numbering!.revision ||
            currentCoordinate.title.id !== item.coordinate.titleId ||
            currentCoordinate.episode.id !== item.coordinate.episodeId))
      if (changed)
        throw new LibraryScanError(
          409,
          'failed',
          `Episode numbering for a series in ${library.legacy ? 'this library' : library.name} changed during the scan. Nothing in this library was changed; scan it again. ${KEPT}`,
        )
    }
    for (const row of adoptable())
      store.run('UPDATE files SET library_id=? WHERE id=?', library.id, row.id)
    const found = new Set([...discovered.map((d) => d.fileId), ...claimedKept.map((c) => c.fileId)])
    for (const kept of claimedKept) {
      // Presence and sidecars only: bounds, native ownership and attestation never change.
      store.run('UPDATE files SET present=1 WHERE id=? AND path=?', kept.fileId, kept.path)
      store.run('DELETE FROM subtitles WHERE file_id=?', kept.fileId)
      for (const sub of kept.subtitles)
        store.run(
          'INSERT INTO subtitles VALUES (?,?,?,?,?)',
          digest(`${kept.fileId}:${sub.path}`).slice(0, 32),
          kept.fileId,
          sub.path,
          sub.language,
          sub.label,
        )
    }
    for (const member of store.all(
      "SELECT id FROM files WHERE source='library' AND present=1 AND library_id=?",
      library.id,
    ))
      if (!found.has(member.id)) {
        store.run('UPDATE files SET present=0 WHERE id=?', member.id)
        missing++
      }
    for (const item of discovered) {
      // Reviewed bindings and coordinate aliases point at existing catalogue rows;
      // never synthesize any.
      if (!item.reviewed && !item.coordinate)
        store.run(
          'INSERT OR IGNORE INTO titles (id,name,kind,year,duration,overview) VALUES (?,?,?,?,?,?)',
          item.titleId,
          item.name,
          item.episode ? 'series' : 'movie',
          item.year,
          item.duration,
          'Discovered in your media library. Metadata and age classification can be added by the administrator.',
        )
      if (item.episode && !item.reviewed && !item.coordinate)
        store.run(
          'INSERT OR IGNORE INTO episodes VALUES (?,?,?,?,?)',
          item.episodeId,
          item.titleId,
          item.episode.season,
          item.episode.number,
          `Episode ${item.episode.number}`,
        )
      store.run(
        `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id) VALUES (?,?,?,?,?,?,?,1,'library',?)
        ON CONFLICT(id) DO UPDATE SET present=1,duration=excluded.duration,resolution=excluded.resolution,library_id=excluded.library_id`,
        item.fileId,
        item.titleId,
        item.episodeId,
        item.path,
        mimeTypes[extname(item.path).toLowerCase()],
        item.duration,
        item.resolution,
        library.id,
      )
      recordCatalogueIdentity(store, item.fileId, { path: item.path, ...item.identity })
      if (item.renamedFrom && item.reviewed && item.basis)
        carryReviewedBinding(store, {
          fromFileId: item.basis.fileId,
          toFileId: item.fileId,
          titleId: item.titleId,
          episodeId: item.episodeId,
          identity: item.identity,
          libraryId: library.id,
        })
      if (
        item.renamedFrom &&
        Number(
          store.run(
            `INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin,actor_id,created_at)
           SELECT ?,s.source_id,s.source_revision,s.source_season,s.source_episode,s.episode_id,s.evidence,s.origin,s.actor_id,s.created_at
           FROM file_episode_sources s JOIN files f ON f.id=s.file_id WHERE f.path=? AND f.source='library' AND s.episode_id=?`,
            item.fileId,
            item.renamedFrom,
            item.episodeId,
          ).changes,
        ) === 1 &&
        item.episodeId
      )
        carryFileCoordinate(store, item.fileId, item.renamedFrom, item.episodeId)
      if (
        item.episodeId &&
        item.numbering &&
        Number(
          store.run(
            'INSERT OR IGNORE INTO file_episode_sources (file_id,source_id,source_revision,source_season,source_episode,episode_id,evidence,origin) VALUES (?,?,?,?,?,?,?,?)',
            item.fileId,
            item.numbering.sourceId,
            item.numbering.revision,
            item.numbering.season,
            item.numbering.number,
            item.episodeId,
            item.numbering.evidence,
            'library',
          ).changes,
        ) === 1 &&
        item.numbering.coordinate
      )
        recordFileCoordinate(store, {
          fileId: item.fileId,
          sourceId: item.numbering.sourceId,
          revision: item.numbering.revision,
          coordinate: item.numbering.coordinate,
          episodeId: item.episodeId,
          origin: 'library',
        })
      store.run('DELETE FROM subtitles WHERE file_id=?', item.fileId)
      for (const sub of item.subtitles)
        store.run(
          'INSERT INTO subtitles VALUES (?,?,?,?,?)',
          digest(`${item.fileId}:${sub.path}`).slice(0, 32),
          item.fileId,
          sub.path,
          sub.language,
          sub.label,
        )
      store.run(
        `INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at) VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(path) DO UPDATE SET library_id=excluded.library_id,device=excluded.device,inode=excluded.inode,size=excluded.size,
           mtime=excluded.mtime,ok=excluded.ok,duration=excluded.duration,resolution=excluded.resolution,probed_at=excluded.probed_at`,
        item.path,
        library.id,
        item.identity.device,
        item.identity.inode,
        item.identity.size,
        item.identity.mtime,
        item.probe.ok ? 1 : 0,
        item.duration,
        item.resolution,
        item.probe.probedAt,
      )
    }
    // A registered combined source keeps the scan record of its attested path
    // (an existing file converted to reviewed ranges retains its original probe).
    const kept = new Set([
      ...discovered.map((d) => d.path),
      ...lifecycleRetainedPaths(store, library.id),
      ...(store.one(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='combined_episode_sets'",
      )
        ? store.all('SELECT path FROM combined_episode_sets WHERE library_id=?', library.id)
        : []
      ).map((c) => c.path as string),
    ])
    for (const row of store.all('SELECT path,library_id FROM library_probes'))
      if ((row.library_id === library.id || contained(row.path)) && !kept.has(row.path))
        store.run('DELETE FROM library_probes WHERE path=?', row.path)
    store.run(
      "INSERT INTO settings VALUES ('last_scan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      new Date().toISOString(),
    )
    recordLibraryOutcome(store, library, {
      state: 'ready',
      message: scanMessage,
      files: discovered.length,
      probed,
      reused,
      skipped,
      missing,
    })
  })
  const titles = new Set(discovered.map((d) => d.titleId))
  return {
    titles,
    outcome: {
      id: library.id,
      name: library.name,
      state: 'ready',
      message: scanMessage,
      files: discovered.length,
      titles: titles.size,
      probed,
      reused,
      unprobed: discovered.filter((d) => !d.probe.ok).length,
      skipped,
      missing,
    } satisfies LibraryScanOutcome,
  }
}
export function libraryStatus(store: Store): LibraryStatus & LibrarySourcesStatus {
  return {
    mediaRootConfigured: librariesConfigured(store),
    files: store.one('SELECT COUNT(*) count FROM files WHERE present=1')!.count,
    titles: store.one('SELECT COUNT(*) count FROM titles')!.count,
    lastScan: store.one("SELECT value FROM settings WHERE key='last_scan'")?.value ?? null,
    demoMediaReady: Boolean(store.one("SELECT id FROM files WHERE source='demo' AND present=1")),
    acquisition: acquisitionMissing(store.options).length === 0 ? 'configured' : 'not-configured',
    playback: 'direct',
    subtitleLanguages: ['en', 'pt-PT'],
    ...librarySourcesStatus(store),
  }
}
export function parseRange(
  header: string | null,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header)
  if (!match || (!match[1] && !match[2]) || size <= 0) return fail(416, 'Invalid byte range.')
  let start: number, end: number
  if (!match[1]) {
    const suffix = Number(match[2])
    if (!Number.isSafeInteger(suffix) || suffix <= 0) fail(416, 'Invalid byte range.')
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= size ||
    end < start
  )
    fail(416, 'Invalid byte range.')
  return { start, end }
}
/**
 * A server-owned playback context for one admitted read (playback.ts). Only
 * server code can pass it; no URL, body or header can manufacture one.
 */
export type OwnedStreamRead = { read: VodRead; check: () => void }
/**
 * Raw bytes of one catalogue file. Without `owned` this is untracked viewing:
 * delivered bytes leave a per-source unknown-viewer fence (vod-ownership.ts),
 * and strict source ownership refuses it. HEAD and 416 open no body.
 */
export async function streamFile(
  store: Store,
  profile: Profile,
  fileId: string,
  request: Request,
  fresh: () => Profile = () => profile,
  owned?: OwnedStreamRead,
) {
  if (!owned) requireNodeVodAdmission(store)
  let read: VodRead | undefined = owned?.read,
    handed = false
  try {
    const file =
      store.one('SELECT * FROM files WHERE id=? AND present=1', fileId) ??
      fail(404, 'The media file is unavailable.')
    titleRow(store, profile, file.title_id)
    assertFileLibrary(store, profile, file)
    const path = await permittedPath(store, file.path)
    // A registered combined file or a reviewed part of a joined episode (or any
    // link to either) never streams as raw bytes: GET, HEAD and Range alike,
    // refused before its length is read.
    if (
      claimByFile(store, file.id) ||
      claimForPath(store, path) ||
      partsMemberInvolved(store, file.id, path)
    )
      return fail(404, 'The media file is unavailable.')
    const info = await stat(path, { bigint: true })
    if (!info.isFile()) return fail(404, 'The media file is unavailable.')
    if (info.size > BigInt(Number.MAX_SAFE_INTEGER)) fail(413, 'The media file is too large.')
    const size = Number(info.size)
    const resource = {
      kind: 'file' as const,
      id: file.id,
      libraryId: file.library_id ?? undefined,
      device: String(info.dev),
      inode: String(info.ino),
    }
    read ??= rawVodRead(store, resource, request.method === 'HEAD')
    const admitted = read
    const validate = () => {
      admitted.check()
      owned?.check()
      const current =
        store.one('SELECT * FROM files WHERE id=? AND present=1', fileId) ??
        fail(409, 'The media file binding changed. Open it again.')
      if (
        ['path', 'title_id', 'episode_id', 'library_id'].some((key) => current[key] !== file[key])
      )
        fail(409, 'The media file binding changed. Open it again.')
      const actor = fresh()
      if (actor.id !== profile.id || actor.accountId !== profile.accountId)
        fail(409, 'The active profile changed.')
      titleRow(store, actor, current.title_id)
      assertFileLibrary(store, actor, current)
      if (
        mediaPath(store, current.path) !== path ||
        !sameReadIdentity(info, statSync(path, { bigint: true })) ||
        claimByFile(store, file.id) ||
        claimForPath(store, path) ||
        partsMemberInvolved(store, file.id, path)
      )
        fail(409, 'The media file changed. Open it again.')
    }
    validate()
    let range
    try {
      range = parseRange(request.headers.get('Range'), size)
    } catch {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' },
      })
    }
    const headers = new Headers({
      'Content-Type': file.mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    headers.set('Content-Length', String(range ? range.end - range.start + 1 : size))
    if (range) headers.set('Content-Range', `bytes ${range.start}-${range.end}/${size}`)
    if (request.method === 'HEAD') {
      const claim = acquireMediaClaim(store, 'playback', [resource])
      try {
        claim.check()
        validate()
        return new Response(null, { status: range ? 206 : 200, headers })
      } finally {
        claim.release()
      }
    }
    // From here the body owns the read: `closed` runs only after the descriptor
    // really closed, so a failed close keeps its owner protective.
    handed = true
    const body = await claimedFileBody(
      store,
      [resource],
      path,
      info,
      AbortSignal.any([request.signal, admitted.signal]),
      validate,
      range,
      { delivered: admitted.delivered, closed: admitted.done },
    )
    return new Response(body, { status: range ? 206 : 200, headers })
  } finally {
    if (!handed) read?.done()
  }
}
export async function subtitleFile(
  store: Store,
  profile: Profile,
  subtitleId: string,
  request?: Request,
  fresh: () => Profile = () => profile,
) {
  const sub =
    store.one(
      'SELECT s.*,f.title_id FROM subtitles s JOIN files f ON f.id=s.file_id WHERE s.id=? AND f.present=1',
      subtitleId,
    ) ?? fail(404, 'Subtitle unavailable.')
  titleRow(store, profile, sub.title_id)
  // Sidecars of a combined file are clipped through a range session only, and
  // a joined episode's member sidecars through its multipart session only.
  const owner = store.one('SELECT * FROM files WHERE id=?', sub.file_id)!
  assertFileLibrary(store, profile, owner)
  if (
    claimByFile(store, sub.file_id) ||
    (owner && claimForPath(store, owner.path)) ||
    (owner && partsMemberInvolved(store, sub.file_id, owner.path))
  )
    return fail(404, 'Subtitle unavailable.')
  const path = await permittedPath(store, sub.path),
    sourcePath = mediaPath(store, owner.path)
  const [info, sourceInfo] = await Promise.all([
    stat(path, { bigint: true }),
    stat(sourcePath, { bigint: true }),
  ])
  if (!info.isFile() || !sourceInfo.isFile()) fail(404, 'Subtitle unavailable.')
  if (info.size > 2_000_000n) return fail(400, 'Subtitle file exceeds the PoC size limit.')
  const validate = () => {
    const current = store.one('SELECT * FROM files WHERE id=? AND present=1', sub.file_id)
    const currentSub = store.one('SELECT file_id,path FROM subtitles WHERE id=?', subtitleId)
    if (
      !current ||
      !currentSub ||
      currentSub.file_id !== sub.file_id ||
      currentSub.path !== sub.path ||
      ['path', 'title_id', 'episode_id', 'library_id'].some((key) => current[key] !== owner[key])
    )
      fail(409, 'The subtitle source changed. Open it again.')
    const actor = fresh()
    if (actor.id !== profile.id || actor.accountId !== profile.accountId)
      fail(409, 'The active profile changed.')
    titleRow(store, actor, owner.title_id)
    assertFileLibrary(store, actor, owner)
    if (
      mediaPath(store, owner.path) !== sourcePath ||
      mediaPath(store, sub.path) !== path ||
      !sameReadIdentity(sourceInfo, statSync(sourcePath, { bigint: true })) ||
      claimByFile(store, sub.file_id) ||
      claimForPath(store, sourcePath) ||
      claimForPath(store, path) ||
      partsMemberInvolved(store, sub.file_id, sourcePath)
    )
      fail(409, 'The subtitle source changed. Open it again.')
  }
  const body = await claimedFileBody(
    store,
    [
      {
        kind: 'file',
        id: sub.file_id,
        libraryId: owner.library_id ?? undefined,
        device: String(sourceInfo.dev),
        inode: String(sourceInfo.ino),
      },
      {
        kind: 'file',
        id: `subtitle:${subtitleId}`,
        libraryId: owner.library_id ?? undefined,
        device: String(info.dev),
        inode: String(info.ino),
      },
    ],
    path,
    info,
    request?.signal ?? new AbortController().signal,
    validate,
    null,
  )
  let contents = (await new Response(body).text()).replace(/^\uFEFF/, '')
  // The body waits for actual descriptor closure before ending. Recheck after
  // that final wait too, before exposing any of the buffered caption text.
  validate()
  if (extname(path).toLowerCase() === '.srt')
    contents = 'WEBVTT\n\n' + contents.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
  return new Response(contents, {
    headers: {
      'Content-Type': 'text/vtt; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
