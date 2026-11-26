/**
 * Reviewed library quarantine and exact recovery (docs/library-quarantine.md).
 * No automatic retention, purge or orphan action exists here; the separately
 * reviewed purge lives in media-purge.ts (docs/library-purge.md).
 *
 * Order for every effect: fresh review checks; the per-library journal flock;
 * an exclusive lifecycle claim written atomically with immutable operation
 * evidence and fail-closed availability; an fsynced journal intent; no-clobber
 * moves through the native helper only, each holding the inherited journal
 * guard (fd 3) until the helper actually exits; an observed outcome; and one
 * short database projection. SQLite write transactions never span awaits,
 * probes, moves or fsyncs. Paths and physical identities never leave the server.
 */
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { z } from 'zod'
import {
  QUARANTINE_ACTIVITY_MS,
  QUARANTINE_EXPLANATION,
  QUARANTINE_LIMITS as LIMITS,
  QUARANTINE_REVIEW_MS,
  QUARANTINE_TERMINAL,
  RECOVERY_EXPLANATION,
  type QuarantineCandidatePage,
  type QuarantineFile,
  type QuarantineFileState,
  type QuarantineOperation,
  type QuarantineOperationPage,
  type QuarantineReceipt,
  type QuarantineReview,
  type QuarantineState,
} from '../lib/media-quarantine.ts'
import { Store, digest, fail, id, type Row, HttpError } from './store.ts'
import { quarantineConfiguration, type QuarantineConfiguration } from './quarantine-config.ts'
import { ensureQuarantineSchema } from './media-quarantine-state.ts'
import { filePermanentlyKept, fileProtection } from './media-keep.ts'
import {
  acquireMediaClaim,
  mediaClaimConflict,
  type MediaClaim,
  type MediaClaimResource,
} from './media-claims.ts'
import {
  MediaLifecycleJournal,
  EMPTY_LIFECYCLE_JOURNAL,
  lifecycleIdentity,
  type LifecycleEntry,
  type LifecycleIdentity,
  type LifecycleJournalHead,
} from './media-lifecycle-journal.ts'
import { moveReviewedFile, ReviewedMoveError, type ReviewedMoveResult } from './media-filesystem.ts'
import {
  lifecycleAdministrator,
  requireLifecycleActive,
  type Fresh,
} from './media-lifecycle-policy.ts'
import { partsMemberByFile } from './episode-parts-store.ts'

export type Location = 'matches' | 'missing' | 'changed' | 'unsafe'
export type Observation = { slot: string; source: Location; staged: Location }
/** `removed`: purge only, a verified irreversible removal of a retained entry. */
export type EntryPlace = 'original' | 'staged' | 'unknown' | 'removed'
export type Snapshot = {
  action: 'quarantine' | 'recover'
  libraryId: string
  /** Journal-binding configuration digest (roots and identities, no mount IDs). */
  configuration: string
  files: QuarantineFile[]
  fileIds: string[]
  /** Quarantine: every moved entry. Recovery: the retained entries to return. */
  entries: LifecycleEntry[]
  bindings: string
  keeps: string
  note: string
  scope: MediaClaimResource[]
  /** Availability before this operation, restored only when nothing moved. */
  prior: Record<string, { state: string | null; present: number }>
  from?: { operationId: string; itemId: string }
  /** Recovery: the complete observation this review was prepared from. */
  observed?: Observation[]
}
type Result = {
  entries?: { slot: string; fileId: string; place: EntryPlace }[]
  files?: Record<string, QuarantineFileState>
  unmapped?: boolean
}

const native = z.string().regex(/^[a-zA-Z0-9._:-]{1,200}$/)
const token = z.string().regex(/^[a-f0-9]{32}$/)
const note = z.string().trim().max(LIMITS.note).default('')
const quarantineSchema = z
  .object({ fileIds: z.array(native).min(1).max(LIMITS.files), note })
  .strict()
const recoverySchema = z.object({ operationId: token, note }).strict()
export const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
export const exists = (store: Store, table: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table)
export const hash = (value: unknown) => digest(JSON.stringify(value))
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export const setting = (store: Store, key: string) =>
  store.one('SELECT value FROM settings WHERE key=?', key)?.value as string
const invalid = (): never =>
  fail(409, 'The reviewed files or protection changed. Review the current state again.')
export const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  const r = schema.safeParse(value)
  return r.success ? r.data : fail(400, 'Check the library recovery review fields.')
}
const marks = (values: unknown[]) => values.map(() => '?').join(',')

export const HELD =
  'Recovery storage is held by another server process or an unfinished file move. Nothing new can start until it is released; existing files and evidence are preserved.'
export const DISAGREES =
  'The recovery journal does not contain this database’s saved position. Existing files and evidence are preserved; no automatic action is possible.'
export const RECONCILE_FIRST =
  'This library needs a reconciliation review before new file moves. Existing files and evidence are preserved.'

// ---------------------------------------------------------------------------
// Process-local ownership of running effects and replays.

type Running = {
  libraries: Set<string>
  operations: Set<string>
  confirms: Map<string, Promise<string>>
}
const runtime = new WeakMap<Store, Running>()
export function running(store: Store) {
  let value = runtime.get(store)
  if (!value)
    runtime.set(
      store,
      (value = { libraries: new Set(), operations: new Set(), confirms: new Map() }),
    )
  return value
}
export function claimLibrary(store: Store, libraryId: string) {
  const r = running(store)
  if (r.libraries.has(libraryId))
    fail(409, 'Another recovery action for this library is in progress. Check its status first.')
  r.libraries.add(libraryId)
  return () => r.libraries.delete(libraryId)
}

export type QuarantineFaultPhase =
  'before-claim' | 'before-intent' | 'after-intent' | 'after-move' | 'before-projection'
const faults = new WeakMap<Store, (phase: QuarantineFaultPhase) => void>()
/** Test-only crash injection. No HTTP field, Store option or environment variable reaches it. */
export function setQuarantineFaultHook(store: Store, hook?: (phase: QuarantineFaultPhase) => void) {
  if (hook) faults.set(store, hook)
  else faults.delete(store)
}
const fault = (store: Store, phase: QuarantineFaultPhase) => faults.get(store)?.(phase)

// ---------------------------------------------------------------------------
// Fresh evidence digests and guards (SQL only, safe inside transactions).

const optionFingerprint = (store: Store) =>
  hash([
    store.options.libraries,
    store.options.mediaRoot,
    store.options.downloadRoot,
    store.options.demoRoot,
    store.options.recordingsRoot,
    store.options.recordingEditsRoot,
    store.options.playbackCacheRoot,
    store.options.iptvCacheRoot,
    store.options.mediaFilesystemHelper,
  ])
/** Catalogue binding, captions and reviewed ranges; `present` is the projection itself. */
export function bindingsDigest(store: Store, fileIds: string[]) {
  const files = store
    .all(`SELECT * FROM files WHERE id IN (${marks(fileIds)}) ORDER BY id`, ...fileIds)
    .map(({ present: _present, ...row }) => row)
  const subtitles = store.all(
    `SELECT * FROM subtitles WHERE file_id IN (${marks(fileIds)}) ORDER BY file_id,id`,
    ...fileIds,
  )
  const ranges = exists(store, 'combined_episode_sets')
    ? {
        sets: store.all(
          `SELECT * FROM combined_episode_sets WHERE file_id IN (${marks(fileIds)}) ORDER BY id`,
          ...fileIds,
        ),
        segments: exists(store, 'episode_file_segments')
          ? store.all(
              `SELECT s.* FROM episode_file_segments s JOIN combined_episode_sets c ON c.id=s.set_id WHERE c.file_id IN (${marks(fileIds)}) ORDER BY s.id`,
              ...fileIds,
            )
          : [],
      }
    : null
  return hash({ files, subtitles, ranges, options: optionFingerprint(store) })
}
export function keepsDigest(store: Store) {
  const keep = store.all(
    'SELECT scope,scope_id,kept,revision FROM media_keep_current ORDER BY scope,scope_id LIMIT 10001',
  )
  if (keep.length > 10000) fail(413, 'Protection evidence exceeds this review limit.')
  return hash(keep)
}
const parseTime = (value: unknown) => {
  const text = String(value)
  return Date.parse(
    /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text) ? text.replace(' ', 'T') + 'Z' : text,
  )
}
/** Recent or unreadable personal evidence protects; its absence never selects anything. */
export function activity(store: Store, files: Row[]) {
  // A reviewed part of a joined episode (docs/episode-parts.md) never moves or
  // goes alone: one file would split the whole reviewed episode. Nothing moves.
  for (const file of files)
    if (partsMemberByFile(store, file.id))
      fail(
        409,
        'One of these files is a reviewed part of a joined episode. Lifecycle actions on single parts are not supported; nothing was moved.',
      )
  const cutoff = Date.now() - QUARANTINE_ACTIVITY_MS
  for (const title of new Set(files.map((file) => file.title_id)))
    for (const table of ['progress', 'viewing_sessions'])
      for (const row of store.all(`SELECT updated_at FROM ${table} WHERE title_id=?`, title)) {
        const time = parseTime(row.updated_at)
        if (!Number.isFinite(time) || time >= cutoff)
          fail(409, 'Recent or unreadable viewing activity protects one of these items.')
      }
  for (const file of files) {
    if (exists(store, 'media_version_progress'))
      for (const row of store.all(
        'SELECT updated_at FROM media_version_progress WHERE file_id=?',
        file.id,
      )) {
        const time = typeof row.updated_at === 'number' ? row.updated_at : parseTime(row.updated_at)
        if (!Number.isFinite(time) || time >= cutoff)
          fail(409, 'Recent viewing activity protects one of these items.')
      }
    if (exists(store, 'episode_segment_progress') && exists(store, 'combined_episode_sets'))
      for (const row of store.all(
        `SELECT p.updated_at FROM episode_segment_progress p JOIN episode_file_segments s ON s.id=p.segment_id JOIN combined_episode_sets c ON c.id=s.set_id WHERE c.file_id=?`,
        file.id,
      )) {
        const time = typeof row.updated_at === 'number' ? row.updated_at : parseTime(row.updated_at)
        if (!Number.isFinite(time) || time >= cutoff)
          fail(409, 'Recent range playback protects one of these items.')
      }
  }
}
export const journalRow = (store: Store, libraryId: string) =>
  store.one('SELECT * FROM media_quarantine_journals WHERE library_id=?', libraryId)
export const witnessOf = (row: Row | undefined): LifecycleJournalHead =>
  row ? { sequence: row.sequence, hash: row.hash } : EMPTY_LIFECYCLE_JOURNAL
/** Database-side blockers. A journal ahead of its witness is found when it is opened. */
export function databaseReconcileReasons(store: Store, libraryId: string, identity?: string) {
  const reasons = new Set<'restored-database' | 'configuration-changed' | 'unfinished-operation'>()
  const row = journalRow(store, libraryId)
  if (row && row.restore_token !== setting(store, 'media_lifecycle_restored'))
    reasons.add('restored-database')
  if (row && identity !== undefined && row.configuration !== identity)
    reasons.add('configuration-changed')
  const local = running(store).operations
  for (const op of store.all(
    "SELECT id FROM media_quarantine_operations WHERE library_id=? AND state IN ('claimed','moving','interrupted')",
    libraryId,
  ))
    if (!local.has(op.id)) reasons.add('unfinished-operation')
  return [...reasons]
}
export function requireReconciled(
  store: Store,
  libraryId: string,
  identity: string,
  journal?: MediaLifecycleJournal,
) {
  if (databaseReconcileReasons(store, libraryId, identity).length) fail(409, RECONCILE_FIRST)
  if (journal && !same(journal.head(), witnessOf(journalRow(store, libraryId))))
    fail(409, RECONCILE_FIRST)
}

// ---------------------------------------------------------------------------
// Filesystem observation (metadata only; never an effect).

export async function inspected(path: string, root: string): Promise<LifecycleIdentity> {
  const rel = relative(root, path)
  if (
    !rel ||
    isAbsolute(rel) ||
    rel.split('/').some((x) => !x || x === '.' || x === '..') ||
    rel.includes('\\')
  )
    invalid()
  try {
    const s = await lstat(path, { bigint: true })
    if (
      !s.isFile() ||
      s.isSymbolicLink() ||
      (await realpath(path)) !== path ||
      s.nlink < 1n ||
      s.nlink > 65535n
    )
      invalid()
    return lifecycleIdentity(s)
  } catch (e) {
    if (e instanceof HttpError) throw e
    return fail(409, 'A reviewed file is missing or unreadable. Nothing was moved.')
  }
}
export const stagedRelative = (operationId: string, itemId: string, slot: string) =>
  `items/${operationId}/${itemId}/${slot}`
/** Original parent folder must exist as a real directory; nothing is ever created there. */
async function originalParent(config: QuarantineConfiguration, rel: string) {
  let path = config.sourceRoot
  for (const component of rel.split('/').slice(0, -1)) {
    path = join(path, component)
    const s = await lstat(path).catch(() => null)
    if (!s || !s.isDirectory() || s.isSymbolicLink()) return false
  }
  return (
    (await realpath(dirname(join(config.sourceRoot, rel))).catch(() => '')) ===
    dirname(join(config.sourceRoot, rel))
  )
}
export const place = (o: Observation): EntryPlace =>
  o.source === 'matches' && o.staged === 'missing'
    ? 'original'
    : o.source === 'missing' && o.staged === 'matches'
      ? 'staged'
      : 'unknown'

// ---------------------------------------------------------------------------
// Journal access.

export async function openLibraryJournal(
  store: Store,
  config: QuarantineConfiguration,
  check: () => void,
) {
  const witness = witnessOf(journalRow(store, config.libraryId))
  try {
    return await MediaLifecycleJournal.open(
      {
        root: config.root,
        sourceRoot: config.sourceRoot,
        instance: setting(store, 'media_lifecycle_instance'),
        library: config.libraryId,
        protectedRoots: config.protectedRoots,
        witness,
      },
      check,
    )
  } catch (error) {
    if (error instanceof HttpError && /^Another server owns/.test(error.message)) fail(503, HELD)
    if (error instanceof HttpError && /database witness/.test(error.message)) fail(503, DISAGREES)
    throw error
  }
}
async function syncDirectory(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    await file.sync()
  } finally {
    await file.close()
  }
}
/** Fresh private item directories; an existing name refuses (no occupied destination). */
async function itemDirectories(
  config: QuarantineConfiguration,
  operationId: string,
  itemId: string,
) {
  const items = join(config.root, 'items'),
    op = join(items, operationId),
    item = join(op, itemId)
  for (const directory of [op, item]) {
    await mkdir(directory, { mode: 0o700 })
    const s = await lstat(directory)
    if (!s.isDirectory() || s.isSymbolicLink() || s.mode & 0o077)
      fail(503, 'Private recovery storage could not be prepared.')
  }
  await syncDirectory(op)
  await syncDirectory(items)
}

// ---------------------------------------------------------------------------
// Review capture.

function facts(
  store: Store,
  file: Row,
  identity: LifecycleIdentity,
  aliases: number,
  captions: number,
): QuarantineFile {
  const title =
    store.one('SELECT id,name,sample FROM titles WHERE id=?', file.title_id) ?? invalid()
  if (title.sample) fail(403, 'Sample media is excluded from lifecycle actions.')
  const episode = file.episode_id
    ? store.one(
        'SELECT name,season,number FROM episodes WHERE id=? AND title_id=?',
        file.episode_id,
        file.title_id,
      )
    : null
  return {
    id: file.id,
    titleId: title.id,
    title: title.name,
    episode: episode ? `S${episode.season} E${episode.number} · ${episode.name}` : null,
    libraryId: file.library_id,
    bytes: Number(identity.size),
    aliases,
    captions,
  }
}
export function scopes(libraryId: string, entries: LifecycleEntry[], fileIds: string[]) {
  const map = new Map<string, MediaClaimResource>()
  for (const entry of entries) {
    const scope = {
      kind: 'file' as const,
      id: entry.fileId,
      libraryId,
      device: entry.identity.device,
      inode: entry.identity.inode,
    }
    map.set(JSON.stringify(scope), scope)
  }
  for (const fileId of fileIds) {
    const scope = { kind: 'file' as const, id: fileId, libraryId }
    map.set(JSON.stringify(scope), scope)
  }
  const value = [...map.values()]
  if (value.length > 64) fail(413, 'The reviewed files exceed this operation limit.')
  return value
}
function priorAvailability(store: Store, fileIds: string[]) {
  const prior: Snapshot['prior'] = {}
  for (const fileId of fileIds) {
    const file = store.one('SELECT present FROM files WHERE id=?', fileId)
    const row = store.one('SELECT state FROM media_file_availability WHERE file_id=?', fileId)
    prior[fileId] = { state: row?.state ?? null, present: file?.present ?? 0 }
  }
  return prior
}
async function captureQuarantine(
  store: Store,
  fresh: Fresh,
  fileIds: string[],
  note: string,
  checkConflicts = true,
): Promise<Snapshot> {
  lifecycleAdministrator(store, fresh)
  if (new Set(fileIds).size !== fileIds.length) fail(400, 'Choose each catalogue file once.')
  const requested = fileIds.map(
    (file) =>
      store.one("SELECT * FROM files WHERE id=? AND source='library' AND present=1", file) ??
      fail(404, 'Library media is unavailable.'),
  )
  const libraries = new Set(requested.map((row) => row.library_id))
  if (libraries.size !== 1 || !requested[0].library_id)
    fail(409, 'Review files from one configured library at a time.')
  const configuration = await quarantineConfiguration(store, requested[0].library_id)
  lifecycleAdministrator(store, fresh)
  const all = new Map<string, Row>(),
    physical = new Map<string, LifecycleIdentity>()
  for (const row of requested) {
    const identity = await inspected(row.path, configuration.sourceRoot)
    if (identity.device !== configuration.source.device) invalid()
    // Only current, verified catalogue aliases are expanded. An uncatalogued
    // link is never guessed; the final link-count comparison refuses it.
    const rows = store.all(
      `SELECT DISTINCT f.* FROM catalogued_file_identities i JOIN files f ON f.id=i.file_id WHERE i.device=? AND i.inode=? ORDER BY f.id`,
      identity.device,
      identity.inode,
    )
    for (const alias of [row, ...rows]) {
      let actual: LifecycleIdentity
      try {
        actual = await inspected(alias.path, configuration.sourceRoot)
      } catch {
        continue
      }
      if (actual.device !== identity.device || actual.inode !== identity.inode) continue
      if (
        alias.source !== 'library' ||
        !alias.present ||
        alias.library_id !== configuration.libraryId
      )
        fail(409, 'Every physical alias must be an available file in this reviewed library.')
      all.set(alias.id, alias)
      physical.set(alias.id, actual)
    }
  }
  const files = [...all.values()].sort((a, b) => a.id.localeCompare(b.id))
  if (files.length > LIMITS.files) fail(413, 'The catalogue aliases exceed this review limit.')
  if (!files.length) invalid()
  const ids = files.map((file) => file.id)
  if (store.one(`SELECT 1 FROM download_files WHERE file_id IN (${marks(ids)}) LIMIT 1`, ...ids))
    fail(
      409,
      'Download-client payloads and their retained provenance are excluded from filesystem actions.',
    )
  activity(store, files)
  const entries: LifecycleEntry[] = [],
    seen = new Set<string>(),
    safeFacts: QuarantineFile[] = []
  let aliases = 0,
    sides = 0
  for (const file of files) {
    lifecycleAdministrator(store, fresh)
    if (
      store.one(
        "SELECT 1 FROM media_file_availability WHERE file_id=? AND state<>'available'",
        file.id,
      )
    )
      invalid()
    const identity = physical.get(file.id)!
    const protection = fileProtection(store, file.id, identity)
    if (protection !== 'unprotected')
      fail(
        409,
        protection === 'kept'
          ? 'Permanent protection prevents moving one of these files.'
          : 'File protection cannot be fully verified. Existing files are preserved.',
      )
    if (seen.has(file.path)) fail(409, 'A source location has conflicting catalogue records.')
    seen.add(file.path)
    entries.push({
      slot: entries.length ? 'alias-' + aliases++ : 'main',
      fileId: file.id,
      sourceRelative: relative(configuration.sourceRoot, file.path),
      identity,
    })
    const subtitles = store.all('SELECT * FROM subtitles WHERE file_id=? ORDER BY id', file.id)
    for (const sub of subtitles) {
      if (seen.has(sub.path)) continue
      const actual = await inspected(sub.path, configuration.sourceRoot)
      if (actual.device !== identity.device) invalid()
      seen.add(sub.path)
      entries.push({
        slot: 'side-' + sides++,
        fileId: file.id,
        sourceRelative: relative(configuration.sourceRoot, sub.path),
        identity: actual,
      })
    }
    safeFacts.push(
      facts(
        store,
        file,
        identity,
        files.filter(
          (other) =>
            physical.get(other.id)!.device === identity.device &&
            physical.get(other.id)!.inode === identity.inode,
        ).length,
        subtitles.length,
      ),
    )
  }
  if (
    entries.length > LIMITS.entries ||
    aliases > 32 ||
    sides > 32 ||
    Buffer.byteLength(JSON.stringify(entries)) > 54000
  )
    fail(413, 'The reviewed files and caption paths exceed this operation limit.')
  for (const entry of entries.filter((item) => item.slot.startsWith('side-'))) {
    if (
      store.one(
        `SELECT 1 FROM subtitles WHERE path=? AND file_id NOT IN (${marks(ids)}) LIMIT 1`,
        join(configuration.sourceRoot, entry.sourceRelative),
        ...ids,
      )
    )
      fail(409, 'A caption file is also used by media outside this review.')
  }
  for (const entry of entries) {
    const links = entries.filter(
      (other) =>
        other.identity.device === entry.identity.device &&
        other.identity.inode === entry.identity.inode,
    ).length
    if (links !== entry.identity.links)
      fail(409, 'An unreviewed physical link protects one of these files.')
  }
  const snapshot: Snapshot = {
    action: 'quarantine',
    libraryId: configuration.libraryId,
    configuration: configuration.identity,
    files: safeFacts,
    fileIds: ids,
    entries,
    bindings: bindingsDigest(store, ids),
    keeps: keepsDigest(store),
    note,
    scope: scopes(configuration.libraryId, entries, ids),
    prior: priorAvailability(store, ids),
  }
  if (checkConflicts && mediaClaimConflict(store, 'lifecycle', snapshot.scope))
    fail(
      409,
      'This media is active or has unresolved ownership. Finish that work before reviewing removal.',
    )
  return snapshot
}

export const operationRow = (store: Store, operationId: string) =>
  store.one('SELECT * FROM media_quarantine_operations WHERE id=?', operationId)
const RETAINED = ['quarantined', 'partial', 'unknown', 'conflict']
/** Recovery reads the journal under its flock; it never establishes new identity. */
async function captureRecovery(
  store: Store,
  fresh: Fresh,
  operationId: string,
  note: string,
  journal?: MediaLifecycleJournal,
): Promise<{ snapshot: Snapshot; journal?: MediaLifecycleJournal }> {
  lifecycleAdministrator(store, fresh)
  const op = operationRow(store, operationId)
  if (!op || op.action !== 'quarantine') fail(404, 'This recovery operation is unavailable.')
  const original = JSON.parse(op!.snapshot) as Snapshot & { itemId?: string; unmapped?: boolean }
  if (original.unmapped || !original.itemId || !RETAINED.includes(op!.state))
    fail(409, 'Nothing retained by this operation can be recovered exactly.')
  const configuration = await quarantineConfiguration(store, op!.library_id)
  if (configuration.identity !== original.configuration) fail(409, RECONCILE_FIRST)
  lifecycleAdministrator(store, fresh)
  let opened = journal
  try {
    opened ??= await openLibraryJournal(store, configuration, () =>
      lifecycleAdministrator(store, fresh),
    )
    requireReconciled(store, op!.library_id, configuration.identity, opened)
    const observed = (await opened.observe(op!.id, original.itemId!, () =>
      lifecycleAdministrator(store, fresh),
    )) as Observation[]
    const intent = opened.item(op!.id, original.itemId!)?.intent.payload
    if (!intent || intent.kind !== 'intent' || intent.value.action !== 'quarantine') invalid()
    const recorded = (intent!.value as { entries: LifecycleEntry[] }).entries
    if (!same(recorded, original.entries)) invalid()
    // Only files still retained now; files a partial quarantine never moved stay available.
    const fileIds = original.fileIds.filter((fileId) =>
      RETAINED.includes(
        store.one('SELECT state FROM media_file_availability WHERE file_id=?', fileId)?.state,
      ),
    )
    if (!fileIds.length) fail(409, 'These files are not retained by this operation now.')
    const entries: LifecycleEntry[] = []
    for (const [index, entry] of recorded.entries()) {
      const o = observed[index]
      if (!o || o.slot !== entry.slot) invalid()
      const where = place(o)
      if (where === 'original') continue
      if (where === 'unknown')
        fail(
          409,
          o.source === 'changed' || o.source === 'unsafe'
            ? 'An original location is occupied or changed. Nothing is replaced; existing files are preserved.'
            : 'A retained file changed or its location is uncertain. Review reconciliation first.',
        )
      if (!(await originalParent(configuration, entry.sourceRelative)))
        fail(409, 'An original folder is missing or changed. Nothing is created or replaced.')
      if (!fileIds.includes(entry.fileId))
        fail(409, 'These files are not retained by this operation now.')
      entries.push(entry)
    }
    if (!entries.length) fail(409, 'Nothing retained by this operation needs recovery.')
    const snapshot: Snapshot = {
      action: 'recover',
      libraryId: op!.library_id,
      configuration: configuration.identity,
      files: original.files.filter((file) => fileIds.includes(file.id)),
      fileIds,
      entries,
      bindings: bindingsDigest(store, fileIds),
      keeps: keepsDigest(store),
      note,
      scope: scopes(op!.library_id, recorded, fileIds),
      prior: priorAvailability(store, fileIds),
      from: { operationId: op!.id, itemId: original.itemId! },
      observed,
    }
    return { snapshot, journal: journal ? undefined : opened }
  } catch (error) {
    if (!journal && opened) await opened.close()
    throw error
  }
}

function reviewDto(row: Row): QuarantineReview {
  const value = JSON.parse(row.snapshot) as Snapshot
  const bytes = new Map(
    value.entries
      .filter((entry) => !entry.slot.startsWith('side-'))
      .map((entry) => [
        entry.identity.device + ':' + entry.identity.inode,
        Number(entry.identity.size),
      ]),
  )
  return {
    id: row.id,
    action: value.action,
    libraryId: value.libraryId,
    operationId: value.from?.operationId ?? null,
    digest: row.digest,
    expiresAt: row.expires_at,
    files: value.files,
    entries: value.entries.length,
    aliases: value.entries.filter((entry) => entry.slot.startsWith('alias-')).length,
    captions: value.entries.filter((entry) => entry.slot.startsWith('side-')).length,
    bytes: [...bytes.values()].reduce((a, b) => a + b, 0),
    note: value.note,
    explanation: value.action === 'recover' ? RECOVERY_EXPLANATION : QUARANTINE_EXPLANATION,
  }
}
export function putPreview(
  store: Store,
  fresh: Fresh,
  action: string,
  snapshot: unknown,
  noteText: string,
) {
  const actor = lifecycleAdministrator(store, fresh),
    now = Date.now(),
    key = id()
  store.run(
    'DELETE FROM media_quarantine_previews WHERE confirmed_at IS NULL AND expires_at<=?',
    now,
  )
  if (
    store.one(
      'SELECT COUNT(*) n FROM media_quarantine_previews WHERE profile_id=? AND confirmed_at IS NULL',
      actor.id,
    )!.n >= LIMITS.previewsPerProfile
  )
    fail(429, 'Finish or wait for an existing recovery review before creating another.')
  const checksum = hash({ key, actor: actor.id, account: actor.accountId, action, snapshot, now })
  store.run(
    'INSERT INTO media_quarantine_previews VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    key,
    actor.id,
    actor.accountId,
    action,
    JSON.stringify(snapshot),
    checksum,
    noteText,
    now,
    now + QUARANTINE_REVIEW_MS,
    null,
    null,
  )
  return store.one('SELECT * FROM media_quarantine_previews WHERE id=?', key)!
}

export async function previewLibraryQuarantine(store: Store, fresh: Fresh, input: unknown) {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(quarantineSchema, input)
  requireLifecycleActive(store)
  const snapshot = await captureQuarantine(store, fresh, value.fileIds, value.note)
  if (databaseReconcileReasons(store, snapshot.libraryId, snapshot.configuration).length)
    fail(409, RECONCILE_FIRST)
  // A shareable owner holds the sources through observation and the preview write.
  const owner = acquireMediaClaim(store, 'conversion', snapshot.scope)
  try {
    owner.check()
    const checked = await captureQuarantine(store, fresh, value.fileIds, value.note, false)
    if (!same(snapshot, checked)) invalid()
    return reviewDto(
      store.transaction(() => {
        owner.check()
        lifecycleAdministrator(store, fresh)
        requireLifecycleActive(store)
        if (
          bindingsDigest(store, checked.fileIds) !== checked.bindings ||
          keepsDigest(store) !== checked.keeps
        )
          invalid()
        activity(
          store,
          checked.fileIds.map((fileId) => store.one('SELECT * FROM files WHERE id=?', fileId)!),
        )
        return putPreview(store, fresh, 'quarantine', checked, checked.note)
      }),
    )
  } finally {
    owner.release()
  }
}

export async function previewLibraryRecovery(store: Store, fresh: Fresh, input: unknown) {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(recoverySchema, input)
  const op = operationRow(store, value.operationId)
  if (!op) fail(404, 'This recovery operation is unavailable.')
  const release = claimLibrary(store, op!.library_id)
  try {
    const { snapshot, journal } = await captureRecovery(store, fresh, value.operationId, value.note)
    try {
      if (mediaClaimConflict(store, 'lifecycle', snapshot.scope))
        fail(409, 'This media has unresolved ownership. Finish that work before recovery.')
      return reviewDto(
        store.transaction(() => {
          lifecycleAdministrator(store, fresh)
          if (bindingsDigest(store, snapshot.fileIds) !== snapshot.bindings) invalid()
          return putPreview(store, fresh, 'recover', snapshot, snapshot.note)
        }),
      )
    } finally {
      await journal?.close()
    }
  } finally {
    release()
  }
}

// ---------------------------------------------------------------------------
// Operations and DTOs.

function fileStates(store: Store, fileIds: string[]) {
  const states: Record<string, QuarantineFileState> = {}
  for (const fileId of fileIds) {
    const row = store.one('SELECT state FROM media_file_availability WHERE file_id=?', fileId)
    states[fileId] = (row?.state ?? 'available') as QuarantineFileState
  }
  return states
}
export function operationDto(store: Store, row: Row): QuarantineOperation {
  const snapshot = JSON.parse(row.snapshot) as Snapshot & { unmapped?: boolean }
  const result = JSON.parse(row.result || '{}') as Result
  const states = fileStates(store, snapshot.fileIds ?? [])
  const entries = result.entries ?? []
  const total =
    snapshot.action === 'recover'
      ? entries.length || snapshot.entries.length
      : (snapshot.entries?.length ?? entries.length)
  if (row.action === 'purge')
    // Removed entries are never rounded up; retained ones stay protected.
    return {
      id: row.id,
      action: 'purge',
      libraryId: row.library_id,
      state: row.state,
      files: (snapshot.files ?? []).map((file) => ({
        ...file,
        state: states[file.id] ?? 'unknown',
      })),
      entries: {
        total,
        moved: 0,
        original: 0,
        unknown: entries.filter((e) => e.place === 'unknown').length,
        removed: entries.filter((e) => e.place === 'removed').length,
        retained: entries.filter((e) => e.place === 'staged').length,
      },
      fromOperationId: snapshot.from?.operationId ?? null,
      message: row.message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      inProgress: running(store).operations.has(row.id),
      recoverable: false,
      unmapped: !!snapshot.unmapped,
    }
  return {
    id: row.id,
    action: row.action,
    libraryId: row.library_id,
    state: row.state,
    files: (snapshot.files ?? []).map((file) => ({ ...file, state: states[file.id] ?? 'unknown' })),
    entries: {
      total,
      moved: entries.filter((e) => e.place === (row.action === 'recover' ? 'original' : 'staged'))
        .length,
      original: entries.filter((e) => e.place === 'original').length,
      unknown: entries.filter((e) => e.place === 'unknown').length,
    },
    fromOperationId: snapshot.from?.operationId ?? null,
    message: row.message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    inProgress: running(store).operations.has(row.id),
    recoverable:
      row.action === 'quarantine' &&
      !snapshot.unmapped &&
      RETAINED.includes(row.state) &&
      !running(store).operations.has(row.id) &&
      (snapshot.fileIds ?? []).some((fileId) => {
        const current = store.one(
          `SELECT a.state,a.operation_id,o.action,o.snapshot FROM media_file_availability a
           LEFT JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`,
          fileId,
        )
        if (!current || current.state === 'available' || current.state === 'pending') return false
        // A partial recovery still refers to this quarantine's storage. A new
        // quarantine of the same file belongs exclusively to that newer action.
        // A purge that removed nothing returns exactly retained files to it.
        return (
          current.operation_id === row.id ||
          (current.action === 'recover' &&
            JSON.parse(current.snapshot).from?.operationId === row.id) ||
          (current.action === 'purge' &&
            current.state === 'quarantined' &&
            JSON.parse(current.snapshot).from?.operationId === row.id)
        )
      }),
    unmapped: !!snapshot.unmapped,
  }
}
export function lifecycleOperation(store: Store, fresh: Fresh, operationId: string) {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const row =
    operationRow(store, operationId) ?? fail(404, 'This recovery operation is unavailable.')
  return operationDto(store, row)
}
export function lifecycleOperations(
  store: Store,
  fresh: Fresh,
  libraryId: string,
  cursor: string | null,
): QuarantineOperationPage {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  let after: [number, string] | null = null
  if (cursor) {
    const match = /^(\d{1,16}):([a-f0-9]{32})$/.exec(cursor)
    if (!match) fail(400, 'Check the library recovery list fields.')
    after = [Number(match![1]), match![2]]
  }
  const rows = store.all(
    `SELECT * FROM media_quarantine_operations WHERE library_id=? ${after ? 'AND (created_at<? OR (created_at=? AND id<?))' : ''} ORDER BY created_at DESC,id DESC LIMIT ?`,
    libraryId,
    ...(after ? [after[0], after[0], after[1]] : []),
    LIMITS.page + 1,
  )
  const page = rows.slice(0, LIMITS.page)
  return {
    libraryId,
    items: page.map((row) => operationDto(store, row)),
    nextCursor: rows.length > LIMITS.page ? `${page.at(-1)!.created_at}:${page.at(-1)!.id}` : null,
  }
}
export function quarantineCandidates(
  store: Store,
  fresh: Fresh,
  libraryId: string,
  cursor: string | null,
): QuarantineCandidatePage {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  if (cursor !== null && !native.safeParse(cursor).success)
    fail(400, 'Check the library recovery list fields.')
  const rows = store.all(
    `SELECT f.* FROM files f JOIN titles t ON t.id=f.title_id
     WHERE f.library_id=? AND f.source='library' AND f.present=1 AND COALESCE(t.sample,0)=0
       AND NOT EXISTS (SELECT 1 FROM media_file_availability a WHERE a.file_id=f.id AND a.state<>'available')
       AND NOT EXISTS (SELECT 1 FROM download_files d WHERE d.file_id=f.id)
       ${cursor ? 'AND f.id>?' : ''}
     ORDER BY f.id LIMIT ?`,
    libraryId,
    ...(cursor ? [cursor] : []),
    LIMITS.page + 1,
  )
  const page = rows.slice(0, LIMITS.page)
  return {
    libraryId,
    items: page.map((file) => {
      const title = store.one('SELECT name FROM titles WHERE id=?', file.title_id)!
      const episode = file.episode_id
        ? store.one('SELECT name,season,number FROM episodes WHERE id=?', file.episode_id)
        : null
      const probe = store.one('SELECT size FROM library_probes WHERE path=?', file.path)
      const aliases = store.one(
        `SELECT COUNT(DISTINCT other.file_id) n FROM catalogued_file_identities mine
         JOIN catalogued_file_identities other ON other.device=mine.device AND other.inode=mine.inode
         JOIN files f ON f.id=other.file_id AND f.present=1 WHERE mine.file_id=?`,
        file.id,
      )!.n
      return {
        id: file.id,
        titleId: file.title_id,
        title: title.name,
        episode: episode ? `S${episode.season} E${episode.number} · ${episode.name}` : null,
        bytes: probe && /^\d{1,20}$/.test(probe.size) ? Number(probe.size) : null,
        aliases: Math.max(1, Number(aliases)),
        captions: store.one('SELECT COUNT(*) n FROM subtitles WHERE file_id=?', file.id)!.n,
        kept: filePermanentlyKept(store, file.id),
      }
    }),
    nextCursor: rows.length > LIMITS.page ? page.at(-1)!.id : null,
  }
}

export function audit(
  store: Store,
  operationId: string,
  profileId: string,
  kind: string,
  details: unknown,
) {
  store.run(
    'INSERT INTO media_quarantine_audit VALUES (?,?,?,?,?,?)',
    id(),
    operationId,
    profileId,
    kind,
    JSON.stringify(details),
    Date.now(),
  )
}
export function setAvailability(store: Store, fileId: string, state: string, operationId: string) {
  store.run(
    `INSERT INTO media_file_availability VALUES (?,?,?,?) ON CONFLICT(file_id) DO UPDATE SET
       state=excluded.state,operation_id=excluded.operation_id,updated_at=excluded.updated_at`,
    fileId,
    state,
    operationId,
    Date.now(),
  )
  store.run('UPDATE files SET present=? WHERE id=?', state === 'available' ? 1 : 0, fileId)
}
export function persistWitness(store: Store, libraryId: string, head: LifecycleJournalHead) {
  store.run(
    'UPDATE media_quarantine_journals SET sequence=?,hash=?,updated_at=? WHERE library_id=?',
    head.sequence,
    head.hash,
    Date.now(),
    libraryId,
  )
}

// ---------------------------------------------------------------------------
// Confirmation and the effect.

type Outcome = { state: QuarantineState; message: string; result: Result }
const MESSAGES: Record<QuarantineState, string> = {
  claimed: 'Prepared; no file has moved yet.',
  moving: 'Moving the reviewed files now.',
  quarantined: 'The reviewed files are retained in private recovery storage.',
  recovered: 'The retained files are back at their exact original locations.',
  // Purge only (media-purge.ts owns its messages); never produced by a move.
  purged: 'The reviewed retained files were permanently deleted.',
  'not-moved': 'Nothing was moved. Existing files are unchanged.',
  partial:
    'Only some reviewed files moved. Every file was preserved where it was observed; nothing was rolled back.',
  conflict: 'A location was occupied. Nothing was replaced; existing files are preserved.',
  unknown:
    'Lantern could not confirm where every file is now. They stay unavailable and protected until reconciliation.',
  interrupted: 'This operation was interrupted. Review reconciliation for this library.',
}

function outcomeOf(
  action: 'quarantine' | 'recover',
  snapshot: Snapshot,
  observed: Observation[] | null,
  results: ReviewedMoveResult[],
  uncertain: boolean,
  all: LifecycleEntry[],
): Outcome {
  if (!observed || observed.length !== all.length)
    return {
      state: 'unknown',
      message: MESSAGES.unknown,
      result: { entries: all.map((e) => ({ slot: e.slot, fileId: e.fileId, place: 'unknown' })) },
    }
  const entries = all.map((entry, index) => ({
    slot: entry.slot,
    fileId: entry.fileId,
    place: place(observed[index]),
  }))
  const files: Record<string, QuarantineFileState> = {}
  for (const fileId of snapshot.fileIds) {
    const own = entries.filter((e) => e.fileId === fileId)
    files[fileId] = own.some((e) => e.place === 'unknown')
      ? 'unknown'
      : own.every((e) => e.place === 'original')
        ? 'available'
        : own.every((e) => e.place === 'staged')
          ? 'quarantined'
          : 'partial'
  }
  const occupied = results.some((r) => r.reason === 'occupied')
  let state: QuarantineState
  if (uncertain || entries.some((e) => e.place === 'unknown')) state = 'unknown'
  else if (action === 'quarantine') {
    state = entries.every((e) => e.place === 'staged')
      ? 'quarantined'
      : entries.every((e) => e.place === 'original')
        ? occupied
          ? 'conflict'
          : 'not-moved'
        : 'partial'
  } else {
    const intended = new Set(snapshot.entries.map((e) => e.slot))
    const returned = entries.filter((e) => intended.has(e.slot) && e.place === 'original').length
    state = entries.every((e) => e.place === 'original')
      ? 'recovered'
      : returned === 0
        ? occupied
          ? 'conflict'
          : 'not-moved'
        : 'partial'
  }
  if (state === 'unknown')
    for (const key of Object.keys(files)) if (files[key] === 'available') files[key] = 'unknown'
  return { state, message: MESSAGES[state], result: { entries, files } }
}
const journalState = (state: QuarantineState) =>
  state === 'quarantined' ? 'staged' : state === 'recovered' ? 'restored' : state

async function effect(
  store: Store,
  fresh: Fresh,
  snapshot: Snapshot,
  operationId: string,
  itemId: string,
  epoch: number,
  config: QuarantineConfiguration,
  journal: MediaLifecycleJournal,
  claim: MediaClaim,
  profileId: string,
): Promise<Outcome> {
  const action = snapshot.action
  const files = () =>
    snapshot.fileIds.map(
      (fileId) => store.one('SELECT * FROM files WHERE id=?', fileId) ?? invalid(),
    )
  /** Synchronous fresh authority, ownership and evidence before every journal write and move. */
  const guard = () => {
    claim.check()
    lifecycleAdministrator(store, fresh)
    if (action === 'quarantine') requireLifecycleActive(store)
    const op = operationRow(store, operationId)
    if (!op || !['claimed', 'moving'].includes(op.state)) fail(409, 'This operation changed.')
    if (bindingsDigest(store, snapshot.fileIds) !== snapshot.bindings) invalid()
    if (action === 'quarantine') {
      if (keepsDigest(store) !== snapshot.keeps) invalid()
      activity(store, files())
    }
    for (const fileId of snapshot.fileIds) {
      const row = store.one(
        'SELECT state,operation_id FROM media_file_availability WHERE file_id=?',
        fileId,
      )
      if (!row || row.state !== 'pending' || row.operation_id !== operationId) invalid()
    }
  }
  // The full item whose locations are observed: the quarantine itself, or the
  // retained quarantine a recovery returns.
  const target = action === 'quarantine' ? { operationId, itemId } : snapshot.from!
  const all =
    action === 'quarantine'
      ? snapshot.entries
      : ((
          journal.item(target.operationId, target.itemId)?.intent.payload.value as {
            entries: LifecycleEntry[]
          }
        )?.entries ?? invalid())
  fault(store, 'before-intent')
  guard()
  // Fresh metadata identity of every source just before the durable intent.
  for (const entry of snapshot.entries) {
    const path =
      action === 'quarantine'
        ? join(config.sourceRoot, entry.sourceRelative)
        : join(config.root, stagedRelative(target.operationId, target.itemId, entry.slot))
    const root = action === 'quarantine' ? config.sourceRoot : config.root
    if (!same(await inspected(path, root), entry.identity)) invalid()
  }
  guard()
  const intent =
    action === 'quarantine'
      ? { operationId, itemId, epoch, action: 'quarantine' as const, entries: snapshot.entries }
      : {
          operationId,
          itemId,
          epoch,
          action: 'recover' as const,
          fromOperationId: target.operationId,
          fromItemId: target.itemId,
        }
  await journal.intent(intent, journal.head(), guard)
  store.transaction(() => {
    claim.check()
    persistWitness(store, snapshot.libraryId, journal.head())
    store.run(
      "UPDATE media_quarantine_operations SET state='moving',message=?,updated_at=? WHERE id=? AND state='claimed'",
      MESSAGES.moving,
      Date.now(),
      operationId,
    )
    audit(store, operationId, profileId, 'intent', { sequence: journal.head().sequence })
  })
  fault(store, 'after-intent')
  const results: ReviewedMoveResult[] = []
  let uncertain = false
  try {
    if (action === 'quarantine') await itemDirectories(config, operationId, itemId)
    for (const entry of snapshot.entries) {
      guard()
      const plan =
        action === 'quarantine'
          ? {
              sourceRoot: { path: config.sourceRoot, ...config.source },
              destinationRoot: { path: config.root, ...config.destination },
              sourceRelative: entry.sourceRelative,
              destinationRelative: stagedRelative(operationId, itemId, entry.slot),
              identity: entry.identity,
            }
          : {
              sourceRoot: { path: config.root, ...config.destination },
              destinationRoot: { path: config.sourceRoot, ...config.source },
              sourceRelative: stagedRelative(target.operationId, target.itemId, entry.slot),
              destinationRelative: entry.sourceRelative,
              identity: entry.identity,
            }
      let result: ReviewedMoveResult
      try {
        // The ONLY rename path: the helper inherits this verified flock as fd 3
        // and keeps it until it actually exits, even if this process dies.
        const lifetime = await journal.effectLease(guard)
        result = await moveReviewedFile(plan, {
          helper: config.helper,
          signal: claim.signal,
          check: guard,
          lifetime,
        })
      } catch (error) {
        if (error instanceof ReviewedMoveError && error.effect === 'not-started')
          result = { outcome: 'refused', reason: 'cancelled', attempted: false }
        else if (error instanceof ReviewedMoveError && error.completedResult) {
          // Authority changed after a fully reported, closed helper. Record its
          // observed outcome, but never grant permission for the next entry.
          results.push(error.completedResult)
          if (error.completedResult.outcome === 'uncertain') uncertain = true
          break
        } else {
          uncertain = true
          break
        }
      }
      results.push(result)
      if (result.outcome === 'moved') fault(store, 'after-move')
      if (result.outcome === 'uncertain') uncertain = true
      if (result.outcome !== 'moved') break
    }
  } catch {
    // Directory preparation or a guard failed before another move: observed below.
  }
  let observed: Observation[] | null = null
  try {
    observed = (await journal.observe(target.operationId, target.itemId, () =>
      claim.check(),
    )) as Observation[]
  } catch {
    observed = null
  }
  const outcome = outcomeOf(action, snapshot, observed, results, uncertain, all)
  try {
    // Evidence, not an effect: only ownership is required to record the truth.
    await journal.outcome(
      { operationId, itemId, epoch, state: journalState(outcome.state) as never },
      journal.head(),
      () => claim.check(),
    )
  } catch {
    // The journal stays ahead or unwritten; the projection below remains truthful.
  }
  fault(store, 'before-projection')
  return outcome
}

function project(
  store: Store,
  snapshot: Snapshot,
  operationId: string,
  profileId: string,
  outcome: Outcome,
  claim: MediaClaim,
  head: LifecycleJournalHead | null,
) {
  store.transaction(() => {
    claim.check()
    if (head) persistWitness(store, snapshot.libraryId, head)
    const files = outcome.result.files
    for (const fileId of snapshot.fileIds) {
      const state = files?.[fileId]
      if (state === 'available') {
        // Nothing of this file moved (or recovery returned all of it): exact prior state.
        const prior = snapshot.action === 'quarantine' ? snapshot.prior[fileId] : null
        if (prior && prior.state && prior.state !== 'available')
          setAvailability(store, fileId, prior.state, operationId)
        else setAvailability(store, fileId, 'available', operationId)
      } else setAvailability(store, fileId, state ?? 'unknown', operationId)
    }
    store.run(
      'UPDATE media_quarantine_operations SET state=?,message=?,result=?,updated_at=? WHERE id=?',
      outcome.state,
      outcome.message,
      JSON.stringify(outcome.result),
      Date.now(),
      operationId,
    )
    audit(store, operationId, profileId, 'projected', {
      state: outcome.state,
      sequence: head?.sequence ?? null,
    })
  })
}

/** Nothing moved before an intent: return every file to its exact prior availability. */
function abandon(
  store: Store,
  snapshot: Snapshot,
  operationId: string,
  profileId: string,
  message: string,
  claim: MediaClaim,
) {
  store.transaction(() => {
    claim.check()
    for (const fileId of snapshot.fileIds) {
      const prior = snapshot.prior[fileId]
      setAvailability(store, fileId, prior?.state ?? 'available', operationId)
      if (!prior?.state && !prior?.present)
        store.run('UPDATE files SET present=0 WHERE id=?', fileId)
    }
    store.run(
      "UPDATE media_quarantine_operations SET state='not-moved',message=?,result=?,updated_at=? WHERE id=?",
      message,
      JSON.stringify({}),
      Date.now(),
      operationId,
    )
    audit(store, operationId, profileId, 'not-moved', { message })
  })
}

export function receipt(store: Store, operationId: string, replayed: boolean): QuarantineReceipt {
  const row = operationRow(store, operationId)!
  const operation = operationDto(store, row)
  return { operation, replayed, currentState: operation.state }
}

async function confirmEffect(
  store: Store,
  fresh: Fresh,
  previewId: string,
  action: 'quarantine' | 'recover',
  value: { digest: string },
): Promise<string> {
  const preview = store.one('SELECT * FROM media_quarantine_previews WHERE id=?', previewId)!
  const reviewed = JSON.parse(preview.snapshot) as Snapshot
  const release = claimLibrary(store, reviewed.libraryId)
  let journal: MediaLifecycleJournal | undefined
  try {
    const config = await quarantineConfiguration(store, reviewed.libraryId)
    if (config.identity !== reviewed.configuration) fail(409, RECONCILE_FIRST)
    if (action === 'quarantine') requireLifecycleActive(store)
    lifecycleAdministrator(store, fresh)
    journal = await openLibraryJournal(store, config, () => lifecycleAdministrator(store, fresh))
    requireReconciled(store, reviewed.libraryId, config.identity, journal)
    // Fresh evidence after every wait, under the held journal flock.
    if (action === 'quarantine') {
      const checked = await captureQuarantine(store, fresh, reviewed.fileIds, reviewed.note)
      const { scope: _a, prior: _b, ...a } = checked
      const { scope: _c, prior: _d, ...b } = reviewed
      if (!same(a, b) || !same(checked.scope, reviewed.scope)) invalid()
    } else {
      const { snapshot: checked } = await captureRecovery(
        store,
        fresh,
        reviewed.from!.operationId,
        reviewed.note,
        journal,
      )
      if (!same(checked.entries, reviewed.entries) || !same(checked.observed, reviewed.observed))
        invalid()
      if (bindingsDigest(store, reviewed.fileIds) !== reviewed.bindings) invalid()
    }
    if (action === 'quarantine')
      for (const fileId of reviewed.fileIds) {
        const s = fileProtection(
          store,
          fileId,
          reviewed.entries.find((e) => e.fileId === fileId)?.identity,
        )
        if (s !== 'unprotected') invalid()
      }
    const operationId = id(),
      itemId = id()
    let actorId = ''
    let epoch = 0
    const head = journal.head()
    fault(store, 'before-claim')
    const claim = acquireMediaClaim(store, 'lifecycle', reviewed.scope, 30000, {
      beforeAcquire() {
        const actor = lifecycleAdministrator(store, fresh)
        actorId = actor.id
        const now = store.one(
          'SELECT * FROM media_quarantine_previews WHERE id=? AND profile_id=? AND account_id=?',
          previewId,
          actor.id,
          actor.accountId,
        )
        if (
          !now ||
          now.digest !== value.digest ||
          now.confirmed_at !== null ||
          now.expires_at <= Date.now()
        )
          fail(409, 'This review changed or expired. Review again.')
        if (action === 'quarantine') {
          requireLifecycleActive(store)
          if (keepsDigest(store) !== reviewed.keeps) invalid()
          activity(
            store,
            reviewed.fileIds.map((fileId) => store.one('SELECT * FROM files WHERE id=?', fileId)!),
          )
        }
        if (bindingsDigest(store, reviewed.fileIds) !== reviewed.bindings) invalid()
        if (!same(priorAvailability(store, reviewed.fileIds), reviewed.prior)) invalid()
        requireReconciled(store, reviewed.libraryId, config.identity)
        if (!same(witnessOf(journalRow(store, reviewed.libraryId)), head))
          fail(409, RECONCILE_FIRST)
      },
      acquired(reference) {
        epoch = Number(setting(store, 'media_lifecycle_epoch')) + 1
        store.run("UPDATE settings SET value=? WHERE key='media_lifecycle_epoch'", String(epoch))
        if (!journalRow(store, reviewed.libraryId))
          store.run(
            'INSERT INTO media_quarantine_journals VALUES (?,?,?,?,?,?)',
            reviewed.libraryId,
            config.identity,
            head.sequence,
            head.hash,
            Date.now(),
            setting(store, 'media_lifecycle_restored'),
          )
        const actor = lifecycleAdministrator(store, fresh)
        const now = Date.now()
        store.run(
          'INSERT INTO media_quarantine_operations(id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at,result) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          operationId,
          previewId,
          actor.id,
          actor.accountId,
          reviewed.libraryId,
          action,
          epoch,
          JSON.stringify({ ...reviewed, itemId }),
          'claimed',
          MESSAGES.claimed,
          reference.id,
          reference.owner,
          now,
          now,
          '{}',
        )
        store.run(
          'UPDATE media_quarantine_previews SET confirmed_at=?,operation_id=? WHERE id=?',
          now,
          operationId,
          previewId,
        )
        // Fail closed for every route BEFORE any move.
        for (const fileId of reviewed.fileIds)
          setAvailability(store, fileId, 'pending', operationId)
        audit(store, operationId, actor.id, 'claimed', { action, files: reviewed.fileIds.length })
      },
    })
    running(store).operations.add(operationId)
    try {
      let outcome: Outcome
      try {
        outcome = await effect(
          store,
          fresh,
          reviewed,
          operationId,
          itemId,
          epoch,
          config,
          journal,
          claim,
          actorId,
        )
      } catch (error) {
        // Before a durable intent nothing moved; a crash here leaves 'claimed' for reconciliation.
        if (!journal.item(operationId, itemId)) {
          abandon(
            store,
            reviewed,
            operationId,
            actorId,
            error instanceof HttpError
              ? `${MESSAGES['not-moved']} ${error.message}`
              : MESSAGES['not-moved'],
            claim,
          )
          return operationId
        }
        throw error
      }
      project(
        store,
        reviewed,
        operationId,
        actorId,
        outcome,
        claim,
        (() => {
          try {
            return journal.head()
          } catch {
            return null
          }
        })(),
      )
      return operationId
    } finally {
      running(store).operations.delete(operationId)
      // Every awaited helper has closed; a failed release stays protective.
      claim.release()
    }
  } finally {
    await journal?.close()
    release()
  }
}

export async function confirmLibraryAction(
  store: Store,
  fresh: Fresh,
  action: 'quarantine' | 'recover',
  previewId: string,
  input: unknown,
): Promise<QuarantineReceipt> {
  ensureQuarantineSchema(store)
  const actor = lifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  const preview = store.one(
    'SELECT * FROM media_quarantine_previews WHERE id=? AND profile_id=? AND account_id=? AND action=?',
    previewId,
    actor.id,
    actor.accountId,
    action,
  )
  if (!preview) fail(404, 'This review is unavailable.')
  if (preview!.digest !== value.digest) fail(409, 'This review changed. Review again.')
  const pending = running(store).confirms.get(previewId)
  if (pending) return receipt(store, await pending, true)
  if (preview!.confirmed_at !== null) {
    // Exact replay reports the stored operation now; it never repeats an effect.
    lifecycleAdministrator(store, fresh)
    return receipt(store, preview!.operation_id, true)
  }
  if (preview!.expires_at <= Date.now()) fail(409, 'This review expired. Review again.')
  const work = confirmEffect(store, fresh, previewId, action, value)
  running(store).confirms.set(previewId, work)
  try {
    return receipt(store, await work, false)
  } finally {
    running(store).confirms.delete(previewId)
  }
}

export const QUARANTINE_CONSUMER_MOUNTED = true
export { QUARANTINE_TERMINAL }
