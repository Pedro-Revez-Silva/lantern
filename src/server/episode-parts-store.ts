/**
 * Durable state of reviewed multipart episodes (docs/episode-parts.md).
 *
 * Immutable membership: one `episode_part_sets` row per confirmed review and
 * one `episode_part_members` row per ordered member file. A member keeps its
 * catalogue row, rowid, path, bytes, binding, observations, scan record and
 * labels exactly as they were; this module only adds rows that reference them.
 * Progress, viewing associations and grants are source specific: they belong
 * to the complete multipart source, never to one member file.
 *
 * Lookups never create tables (old databases simply have no membership), so
 * standalone processes, the scanner and maintenance code can call them inside
 * their own transactions. The schema is created by `ensurePartsSchema`, which
 * remembers its work only once it is committed outside a caller's transaction.
 *
 * This module imports no playback, domain, version or segment module, so all
 * of them may import it without cycles.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { fail, type Row, type Store } from './store.ts'
import { inside, mediaPath } from './media-paths.ts'
import { ensureLibrarySchema, resolveLibraries, type ResolvedLibrary } from './library-sources.ts'
import { PARTS_LIMITS } from '../lib/episode-parts.ts'

/** Bound into every derived cache key, capability binding and review digest. */
export const PARTS_STORAGE_CONTRACT = 1
const GRANT_MS = 12 * 3600000

export const PARTS_REGISTERED =
  'This file is one reviewed part of a joined episode. It plays, keeps its history and changes only with that whole episode; nothing was changed.'
export const PARTS_IMPORT_REFUSAL =
  'This path is one reviewed part of a joined episode, so a download cannot replace or re-import it. Nothing was changed.'

// ------------------------------------------------------------------- schema

const tableCache = new WeakMap<Store, Set<string>>()
/** Whether a table exists, without creating anything. Positive answers are memoised. */
export function partsTable(store: Store, name: string) {
  const known = tableCache.get(store)
  if (known?.has(name)) return true
  const found = !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
  // A table created inside a transaction that later rolls back must not stay
  // remembered: only memoise what exists outside any open transaction.
  if (found && !store.db.isTransaction) {
    const set = known ?? new Set<string>()
    set.add(name)
    tableCache.set(store, set)
  }
  return found
}

const ensured = new WeakSet<Store>()
/** Idempotent; additive side tables only. Never changes an existing row. */
export function ensurePartsSchema(store: Store) {
  if (ensured.has(store)) return
  ensureLibrarySchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS episode_part_sets (
      id TEXT PRIMARY KEY,
      title_id TEXT NOT NULL REFERENCES titles(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      count INTEGER NOT NULL CHECK(count BETWEEN ${PARTS_LIMITS.minMembers} AND ${PARTS_LIMITS.maxMembers}),
      timeline TEXT NOT NULL, timeline_digest TEXT NOT NULL,
      mapping TEXT NOT NULL,
      episode_snapshot TEXT NOT NULL,
      contract INTEGER NOT NULL,
      actor_id TEXT NOT NULL REFERENCES profiles(id), actor_account_id TEXT NOT NULL,
      review_id TEXT NOT NULL UNIQUE, review_digest TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_part_sets_episode ON episode_part_sets(episode_id);
    CREATE INDEX IF NOT EXISTS episode_part_sets_title ON episode_part_sets(title_id);
    CREATE TABLE IF NOT EXISTS episode_part_members (
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND ${PARTS_LIMITS.maxMembers}),
      file_id TEXT NOT NULL UNIQUE REFERENCES files(id),
      file_rowid INTEGER NOT NULL,
      library_id TEXT NOT NULL, library_digest TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      device TEXT NOT NULL, inode TEXT NOT NULL, size TEXT NOT NULL, mtime TEXT NOT NULL,
      provenance_digest TEXT NOT NULL,
      facts TEXT NOT NULL,
      PRIMARY KEY(set_id,ordinal)
    );
    CREATE INDEX IF NOT EXISTS episode_part_members_identity ON episode_part_members(device,inode);
    CREATE TRIGGER IF NOT EXISTS episode_part_sets_no_update BEFORE UPDATE ON episode_part_sets
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_sets_no_delete BEFORE DELETE ON episode_part_sets
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_members_no_update BEFORE UPDATE ON episode_part_members
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_members_no_delete BEFORE DELETE ON episode_part_members
      BEGIN SELECT RAISE(ABORT,'Reviewed multipart episodes are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_part_progress (
      profile_id TEXT NOT NULL REFERENCES profiles(id),
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      title_id TEXT NOT NULL REFERENCES titles(id), item_id TEXT NOT NULL,
      position REAL NOT NULL, duration REAL NOT NULL, completed INTEGER NOT NULL,
      progress_order INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,set_id)
    );
    CREATE INDEX IF NOT EXISTS episode_part_progress_item ON episode_part_progress(profile_id,item_id,progress_order);
    CREATE TABLE IF NOT EXISTS episode_part_viewings (
      profile_id TEXT NOT NULL REFERENCES profiles(id), session_key TEXT NOT NULL,
      set_id TEXT NOT NULL REFERENCES episode_part_sets(id),
      title_id TEXT NOT NULL, item_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(profile_id,session_key)
    );
    CREATE TRIGGER IF NOT EXISTS episode_part_viewings_no_update BEFORE UPDATE ON episode_part_viewings
      BEGIN SELECT RAISE(ABORT,'Multipart viewing associations are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS episode_part_viewings_no_delete BEFORE DELETE ON episode_part_viewings
      BEGIN SELECT RAISE(ABORT,'Multipart viewing associations are immutable.'); END;
    CREATE TABLE IF NOT EXISTS episode_part_grants (
      token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL, device TEXT NOT NULL,
      set_id TEXT NOT NULL, title_id TEXT NOT NULL, item_id TEXT NOT NULL,
      timeline_digest TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS episode_part_grants_profile ON episode_part_grants(profile_id,created_at);
    CREATE TABLE IF NOT EXISTS episode_part_reviews (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      title_id TEXT NOT NULL, episode_id TEXT NOT NULL,
      data TEXT NOT NULL, digest TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      cancelled_at INTEGER, confirmed_at INTEGER, set_id TEXT
    );
    CREATE INDEX IF NOT EXISTS episode_part_reviews_profile ON episode_part_reviews(profile_id,created_at);
  `)
  // Created inside a caller's transaction, the tables vanish if it rolls back:
  // remember them only once committed (startup creates them outside any transaction).
  if (!store.db.isTransaction) ensured.add(store)
}

/**
 * Restore contract (inline in src/server/operations.ts for the standalone
 * CLI; tests keep both byte-identical). Confirmed membership, positions and
 * viewing associations are kept; pending reviews and grants never survive.
 */
export const PARTS_RESTORE_SQL = [
  'DELETE FROM episode_part_reviews WHERE confirmed_at IS NULL',
  'DELETE FROM episode_part_grants',
] as const

// ----------------------------------------------------------------- identity

export type PartsIdentity = { device: string; inode: string; size: string; mtime: string }
export function partsIdentityOf(path: string) {
  const info = statSync(path, { bigint: true })
  return {
    identity: {
      device: String(info.dev),
      inode: String(info.ino),
      size: String(info.size),
      mtime: String(info.mtimeNs),
    } satisfies PartsIdentity,
    nlink: Number(info.nlink),
    regular: info.isFile(),
  }
}
export const samePartsIdentity = (a: PartsIdentity, b: Row | PartsIdentity) =>
  a.device === b.device && a.inode === b.inode && a.size === b.size && a.mtime === b.mtime

export function partsLibraryDigest(library: ResolvedLibrary) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'episode-parts-library-v1',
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
export function partsLibraryFor(store: Store, libraryId: string, path?: string) {
  const library = resolveLibraries(store).libraries.find((l) => l.id === libraryId)
  if (!library || !library.online || library.problem || !library.physical) return null
  if (library.kind === 'movies') return null
  if (path && (!inside(library.physical, path) || library.exclusions.some((x) => inside(x, path))))
    return null
  return library
}

// --------------------------------------------------------------- membership

/** The membership row of this catalogue file, if it is a reviewed part. */
export function partsMemberByFile(store: Store, fileId: string) {
  if (!partsTable(store, 'episode_part_members')) return undefined
  return store.one('SELECT * FROM episode_part_members WHERE file_id=?', fileId)
}
/**
 * The membership whose attested path is `path` or whose physical identity is
 * `identity` (device and inode: hard links, renames and copies of the inode).
 */
export function partsMemberFor(
  store: Store,
  path: string,
  identity?: Pick<PartsIdentity, 'device' | 'inode'> | null,
) {
  if (!partsTable(store, 'episode_part_members')) return undefined
  return identity
    ? store.one(
        'SELECT * FROM episode_part_members WHERE path=? OR (device=? AND inode=?) LIMIT 1',
        path,
        identity.device,
        identity.inode,
      )
    : store.one('SELECT * FROM episode_part_members WHERE path=? LIMIT 1', path)
}
/** Resolves `path` (if it exists) and checks it and its identity against every member. */
export function partsMemberForPath(store: Store, path: string) {
  if (!partsTable(store, 'episode_part_members')) return undefined
  // No membership at all: no filesystem lookup needed (catalogue listings).
  if (!store.one('SELECT 1 FROM episode_part_members LIMIT 1')) return undefined
  let real = path,
    identity: PartsIdentity | null = null
  try {
    real = realpathSync(path)
    identity = partsIdentityOf(real).identity
  } catch {
    /* A missing path can still match an attested member path string. */
  }
  return (
    partsMemberFor(store, real, identity) ??
    (real !== path ? partsMemberFor(store, path) : undefined)
  )
}
/** True when this file or any link to its bytes is a reviewed part. */
export function partsMemberInvolved(store: Store, fileId: string, path: string) {
  return !!partsMemberByFile(store, fileId) || !!partsMemberForPath(store, path)
}
/** Shared refusal for import/correction paths: same message whatever the reason. */
export function assertNotPartsMember(store: Store, path: string, message: string, status = 409) {
  if (partsMemberForPath(store, path)) fail(status, message)
}
/** True when the episode has any reviewed multipart source, valid or not. */
export function partsManaged(store: Store, episodeId: string) {
  if (!partsTable(store, 'episode_part_sets')) return false
  return !!store.one('SELECT 1 FROM episode_part_sets WHERE episode_id=? LIMIT 1', episodeId)
}
export function partsSetById(store: Store, setId: string) {
  if (!partsTable(store, 'episode_part_sets')) return undefined
  return store.one('SELECT * FROM episode_part_sets WHERE id=?', setId)
}
export function partsMembers(store: Store, setId: string) {
  if (!partsTable(store, 'episode_part_members')) return []
  return store.all('SELECT * FROM episode_part_members WHERE set_id=? ORDER BY ordinal', setId)
}
export function partsSetsOfTitle(store: Store, titleId: string) {
  if (!partsTable(store, 'episode_part_sets')) return []
  return store.all('SELECT * FROM episode_part_sets WHERE title_id=? ORDER BY at,rowid', titleId)
}

export type PartsMemberValidity =
  { ok: true; path: string } | { ok: false; reason: 'missing' | 'replaced' | 'library' | 'binding' }
/**
 * Whether one member is attested now: the same present catalogue row and
 * rowid, still bound to the reviewed episode, the same canonical path inside
 * the same valid library configuration, a regular non-symlink file with the
 * exact reviewed stat identity. Nothing here re-attests changed bytes.
 */
export function partsMemberValidity(store: Store, set: Row, member: Row): PartsMemberValidity {
  const file = store.one(
    'SELECT rowid AS file_rowid,present,path,title_id,episode_id,library_id FROM files WHERE id=?',
    member.file_id,
  )
  if (!file || file.present !== 1 || file.path !== member.path)
    return { ok: false, reason: 'missing' }
  if (
    Number(file.file_rowid) !== Number(member.file_rowid) ||
    file.title_id !== set.title_id ||
    file.episode_id !== set.episode_id ||
    file.library_id !== member.library_id
  )
    return { ok: false, reason: 'binding' }
  const library = partsLibraryFor(store, member.library_id, member.path)
  if (!library || partsLibraryDigest(library) !== member.library_digest)
    return { ok: false, reason: 'library' }
  try {
    if (!lstatSync(member.path).isFile() || realpathSync(member.path) !== member.path)
      return { ok: false, reason: 'missing' }
    mediaPath(store, member.path)
    const now = partsIdentityOf(member.path)
    if (!now.regular) return { ok: false, reason: 'missing' }
    if (!samePartsIdentity(now.identity, member)) return { ok: false, reason: 'replaced' }
  } catch {
    return { ok: false, reason: 'missing' }
  }
  return { ok: true, path: member.path }
}
/** Every member valid: the whole logical source is available, else none of it is. */
export function partsSetValid(store: Store, set: Row) {
  const members = partsMembers(store, set.id)
  return (
    members.length === Number(set.count) &&
    members.every((m, i) => m.ordinal === i + 1 && partsMemberValidity(store, set, m).ok)
  )
}

/** Valid multipart sources of a title, keyed by episode, for the shared playable resolver. */
export function partsPlayables(store: Store, titleId: string) {
  const out: {
    set: Row
    members: Row[]
    duration: number
    order: number
  }[] = []
  for (const set of partsSetsOfTitle(store, titleId)) {
    if (!partsSetValid(store, set)) continue
    const members = partsMembers(store, set.id)
    out.push({
      set,
      members,
      duration: Number(JSON.parse(set.timeline).duration) || 0,
      order: Math.min(...members.map((m) => Number(m.file_rowid))),
    })
  }
  return out
}

// ---------------------------------------------------------- grants/history

const hash = (token: string) => createHash('sha256').update(token).digest('hex')
/** Issues a bounded, source-bound progress grant for one multipart playback start. */
export function issuePartsGrant(
  store: Store,
  input: { profileId: string; device: string; set: Row },
  now = Date.now(),
) {
  ensurePartsSchema(store)
  const token = randomBytes(24).toString('hex')
  store.transaction(() => {
    store.run('DELETE FROM episode_part_grants WHERE expires_at<?', now)
    store.run(
      'DELETE FROM episode_part_grants WHERE profile_id=? AND token_hash NOT IN (SELECT token_hash FROM episode_part_grants WHERE profile_id=? ORDER BY created_at DESC LIMIT 63)',
      input.profileId,
      input.profileId,
    )
    store.run(
      'INSERT INTO episode_part_grants (token_hash,profile_id,device,set_id,title_id,item_id,timeline_digest,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)',
      hash(token),
      input.profileId,
      input.device,
      input.set.id,
      input.set.title_id,
      input.set.episode_id,
      input.set.timeline_digest,
      now,
      now + GRANT_MS,
    )
  })
  return token
}
/** The grant row when `token` was issued to exactly this profile, device and source. */
export function partsGrantFor(
  store: Store,
  token: string,
  expected: { profileId: string; device: string; set: Row },
  now = Date.now(),
) {
  if (!/^[a-f0-9]{48}$/.test(token) || !partsTable(store, 'episode_part_grants')) return undefined
  const row = store.one('SELECT * FROM episode_part_grants WHERE token_hash=?', hash(token))
  if (
    !row ||
    row.expires_at <= now ||
    row.profile_id !== expected.profileId ||
    row.device !== expected.device ||
    row.set_id !== expected.set.id ||
    row.title_id !== expected.set.title_id ||
    row.item_id !== expected.set.episode_id ||
    row.timeline_digest !== expected.set.timeline_digest
  )
    return undefined
  return row
}
/** Multipart source a viewing-session key is bound to, if any. */
export function viewingParts(store: Store, profileId: string, key: string) {
  if (!partsTable(store, 'episode_part_viewings')) return undefined
  return store.one(
    'SELECT set_id FROM episode_part_viewings WHERE profile_id=? AND session_key=?',
    profileId,
    key,
  )?.set_id as string | undefined
}
/** Latest multipart progress order of one item for a profile (resume ordering). */
export function partsProgressOrder(
  store: Store,
  profileId: string,
  titleId: string,
  itemId: string,
) {
  if (!partsTable(store, 'episode_part_progress')) return null
  const row = store.one(
    'SELECT MAX(progress_order) n FROM episode_part_progress WHERE profile_id=? AND item_id=? AND title_id=?',
    profileId,
    itemId,
    titleId,
  )
  return row?.n == null ? null : Number(row.n)
}
