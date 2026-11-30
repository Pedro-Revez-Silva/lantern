/**
 * Metadata sources management (docs/metadata-sources.md).
 *
 * Two independent sources, both managed only by an unrestricted native server
 * administrator:
 *
 *  - TMDB: the existing direct connection (`metadata.ts`). This module only
 *    reports whether it is configured and runs an explicit health check; Link
 *    metadata and discovery are unchanged.
 *  - Jellyfin import: reviewed, batch imports of descriptive metadata and
 *    artwork from a read-only Jellyfin connection (`jellyfin-source.ts`) for
 *    titles ALREADY in Lantern's catalogue. A Jellyfin item matches only when
 *    its reported file path maps, through one operator-configured library
 *    mapping, to the exact path of a present catalogued Lantern file whose
 *    current filesystem identity equals the last scan observation. Names,
 *    years, inodes alone and episode numbers never establish a match.
 *
 * What a confirmed import may change: a title's name/year (scan-derived
 * titles only), overview, genres, poster and backdrop, plus provenance
 * (`metadata_source_links`, `metadata_source_changes`). Never changed: title
 * and episode ids, episode numbering, files, provider identities
 * (`title_metadata`/`external_ids`), age classification and its lock,
 * progress, history, requests, lists and profiles.
 *
 * A review is a bounded batch; images are downloaded while reviewing and kept
 * with the review, so confirmation makes no image request. Confirmation pins
 * the Jellyfin server id again, re-verifies file identities, then rechecks
 * the administrator, configuration, review digest/expiry, native facts and
 * provenance inside one write transaction. Nothing runs automatically.
 */
import { lstat, realpath, stat } from 'node:fs/promises'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  METADATA_SOURCES_LIMITS as LIMITS,
  METADATA_SOURCES_PATH as PATH,
  type ArtState,
  type ArtworkSlot,
  type BrowsePage,
  type FieldChange,
  type ImportReceipt,
  type ItemState,
  type MetadataSourceKind,
  type MetadataSourceReview,
  type MetadataSourcesStatus,
  type ReviewIdentity,
  type ReviewItem,
  type ReviewState,
  type SourceCheck,
} from '../lib/metadata-sources.ts'
import { Store, digest, fail, id, HttpError, type Row } from './store.ts'
import { profileDto } from './domain.ts'
import { mediaPath } from './media-paths.ts'
import { confirmedJellyfinFields, provider } from './metadata.ts'
import {
  artworkSchemaPresent,
  artworkStoreBytes,
  artworkUrl,
  ensureArtworkSchema,
  publishArtwork,
  type CheckedImage,
} from './artwork-store.ts'
import {
  jellyfinConfiguration,
  jellyfinEpisodes,
  jellyfinImage,
  jellyfinPage,
  jellyfinServer,
  mapJellyfinPath,
  type JellyfinConfig,
  type JellyfinItem,
  type JellyfinMapping,
} from './jellyfin-source.ts'

export const METADATA_SOURCES_REFUSED =
  'Metadata sources are managed by an unrestricted native server administrator.'
const STALE =
  'The Jellyfin connection, its library mappings or its server changed since this review. Review again; nothing was changed.'
const CATALOGUE_CHANGED =
  'Lantern’s catalogue changed while Jellyfin was being read. Review again; nothing was changed.'

// ------------------------------------------------------------- clock (tests)
const clocks = new WeakMap<Store, number>()
/** Test hook: shift this store's review clock. */
export function setMetadataSourcesClock(store: Store, offsetMs: number) {
  if (offsetMs) clocks.set(store, offsetMs)
  else clocks.delete(store)
}
const now = (store: Store) => Date.now() + (clocks.get(store) ?? 0)
type StatIdentity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint }
const stats = new WeakMap<Store, (path: string) => StatIdentity>()
/** Test hook: report this store's file identities (e.g. a union filesystem's top-bit inode). */
export function setMetadataSourcesStat(store: Store, fn: ((path: string) => StatIdentity) | null) {
  if (fn) stats.set(store, fn)
  else stats.delete(store)
}

// ----------------------------------------------------------------- authority
type Fresh = () => Profile
/** Fresh, synchronous authority; call after every body, network, filesystem or lock wait. */
export function metadataAdministrator(store: Store, fresh: Fresh): Profile {
  const actor = fresh()
  if (actor.accountId === 'demo-household' || actor.ageLimit !== null)
    fail(403, METADATA_SOURCES_REFUSED)
  const row = store.one(
    `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,
       a.can_record account_can_record,a.is_admin account_admin
     FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0`,
    actor.id,
    actor.accountId,
  )
  if (!row || !row.is_manager || !row.account_admin || profileDto(row).ageLimit !== null)
    fail(403, METADATA_SOURCES_REFUSED)
  return actor
}

// -------------------------------------------------------------------- schema
const ensured = new WeakSet<Store>()
/** Idempotent; new tables only. Created on the first administrator action. */
export function ensureMetadataSourcesSchema(store: Store) {
  if (ensured.has(store)) return
  ensureArtworkSchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS metadata_source_reviews (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      config_revision TEXT NOT NULL, server_id TEXT NOT NULL, server_name TEXT NOT NULL, server_version TEXT NOT NULL,
      library_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('movie','series')),
      start INTEGER NOT NULL, total INTEGER NOT NULL, fields TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
      confirmed_at INTEGER, receipt TEXT
    );
    CREATE INDEX IF NOT EXISTS metadata_source_reviews_profile ON metadata_source_reviews(profile_id,state);
    CREATE TABLE IF NOT EXISTS metadata_source_review_art (
      review_id TEXT NOT NULL REFERENCES metadata_source_reviews(id), ref TEXT NOT NULL,
      slot TEXT NOT NULL CHECK(slot IN ('poster','backdrop')), sha256 TEXT NOT NULL, mime TEXT NOT NULL,
      width INTEGER NOT NULL, height INTEGER NOT NULL, bytes BLOB NOT NULL,
      PRIMARY KEY(review_id,ref,slot)
    );
    CREATE TABLE IF NOT EXISTS metadata_source_links (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), title_id TEXT NOT NULL REFERENCES titles(id),
      library_id TEXT NOT NULL, change_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS metadata_source_links_title ON metadata_source_links(source,server_id,title_id);
    CREATE TABLE IF NOT EXISTS metadata_source_changes (
      id TEXT PRIMARY KEY, review_id TEXT NOT NULL, title_id TEXT NOT NULL REFERENCES titles(id),
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      actor_id TEXT NOT NULL, actor_account_id TEXT NOT NULL,
      fields TEXT NOT NULL, before TEXT NOT NULL, after TEXT NOT NULL, at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS metadata_source_changes_at ON metadata_source_changes(at);
    CREATE TABLE IF NOT EXISTS metadata_source_identities (
      source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('movie','series')), provider TEXT NOT NULL CHECK(provider='tmdb'),
      provider_id INTEGER NOT NULL CHECK(provider_id>0), title_id TEXT NOT NULL REFERENCES titles(id),
      review_id TEXT NOT NULL, change_id TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY(source,server_id,item_id,provider)
    );
    CREATE INDEX IF NOT EXISTS metadata_source_identities_provider ON metadata_source_identities(kind,provider,provider_id);
    CREATE INDEX IF NOT EXISTS metadata_source_identities_title ON metadata_source_identities(title_id);
  `)
  for (const table of [
    'metadata_source_links',
    'metadata_source_changes',
    'metadata_source_identities',
  ])
    store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Imported metadata provenance is immutable.'); END;
    `)
  if (!store.db.isTransaction) ensured.add(store)
}
const schemaPresent = (store: Store) =>
  ensured.has(store) ||
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_source_reviews'")

/** Restore contract (operations.ts island): unconfirmed reviews never survive a restore. */
export const METADATA_SOURCES_RESTORE_SQL = [
  "UPDATE metadata_source_reviews SET state='restored' WHERE state='pending'",
  'DELETE FROM metadata_source_review_art',
]

// -------------------------------------------------------------------- checks
const checks = new WeakMap<Store, { tmdb?: SourceCheck; jellyfin?: SourceCheck }>()
const checkOf = (store: Store) => {
  let value = checks.get(store)
  if (!value) checks.set(store, (value = {}))
  return value
}
/** Server messages are written to be safe; anything else gets a fixed text. */
const safeMessage = (error: unknown, fallback: string) =>
  error instanceof HttpError ? error.message : fallback

function ready(store: Store): JellyfinConfig {
  const configured = jellyfinConfiguration(store)
  if (configured.state === 'off')
    return fail(503, 'The Jellyfin import is not configured on this server.')
  if (configured.state === 'invalid') return fail(503, configured.problem)
  return configured.config
}

// -------------------------------------------------------------------- status
export function metadataSourcesStatus(store: Store, fresh: Fresh): MetadataSourcesStatus {
  const actor = metadataAdministrator(store, fresh)
  const configured = jellyfinConfiguration(store)
  const remembered = checks.get(store) ?? {}
  const present = schemaPresent(store)
  const libraries =
    configured.state === 'ready'
      ? configured.config.mappings.map((m) => ({
          id: m.library,
          name: m.name,
          kind: m.kind,
          online: m.online,
          batches: present
            ? store
                .all(
                  `SELECT kind,start,total,payload,receipt,confirmed_at FROM metadata_source_reviews
                   WHERE state='confirmed' AND config_revision=? AND library_id=? ORDER BY confirmed_at DESC LIMIT 50`,
                  configured.config.revision,
                  m.library,
                )
                .map((r) => ({
                  kind: r.kind as MetadataSourceKind,
                  start: r.start as number,
                  count: (JSON.parse(r.payload) as unknown[]).length,
                  total: r.total as number,
                  applied: (JSON.parse(r.receipt) as ImportReceipt).titles,
                  at: r.confirmed_at as number,
                }))
            : [],
        }))
      : []
  const pending = present
    ? store.one(
        "SELECT id,digest,expires_at FROM metadata_source_reviews WHERE profile_id=? AND account_id=? AND state='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 1",
        actor.id,
        actor.accountId,
        now(store),
      )
    : undefined
  return {
    tmdb: {
      configured: !!store.options.metadataToken,
      language: store.options.metadataLanguage || 'en',
      country: store.options.metadataCountry || 'PT',
      check: remembered.tmdb ?? null,
    },
    jellyfin: {
      configured: configured.state !== 'off',
      problem: configured.state === 'invalid' ? configured.problem : null,
      check: remembered.jellyfin ?? null,
      libraries,
    },
    pending: pending
      ? { id: pending.id, digest: pending.digest, expiresAt: pending.expires_at }
      : null,
    recent: present
      ? store
          .all(
            `SELECT c.id,c.at,c.title_id,c.fields,t.name FROM metadata_source_changes c JOIN titles t ON t.id=c.title_id
             ORDER BY c.at DESC,c.id LIMIT 20`,
          )
          .map((r) => ({
            id: r.id,
            at: r.at,
            titleId: r.title_id,
            titleName: r.name,
            fields: JSON.parse(r.fields),
          }))
      : [],
  }
}

/** Explicit TMDB health check through the existing provider client. */
export async function checkTmdb(store: Store, fresh: Fresh) {
  metadataAdministrator(store, fresh)
  let result: SourceCheck
  if (!store.options.metadataToken)
    result = {
      ok: false,
      at: Date.now(),
      message: 'TMDB is not configured. Set LANTERN_TMDB_TOKEN and restart Lantern.',
    }
  else
    try {
      const data = await provider(store, 'configuration')
      result =
        data.images && typeof data.images === 'object'
          ? { ok: true, at: Date.now(), message: 'TMDB answered with this server’s token.' }
          : { ok: false, at: Date.now(), message: 'TMDB returned an unexpected answer.' }
    } catch (error) {
      result = {
        ok: false,
        at: Date.now(),
        message: safeMessage(error, 'TMDB could not be reached.'),
      }
    }
  metadataAdministrator(store, fresh)
  checkOf(store).tmdb = result
  return metadataSourcesStatus(store, fresh)
}

/** Explicit, read-only Jellyfin check: authenticated server identity only. */
export async function checkJellyfin(store: Store, fresh: Fresh) {
  metadataAdministrator(store, fresh)
  let result: SourceCheck
  try {
    const config = ready(store)
    const server = await jellyfinServer(store, config)
    result = {
      ok: true,
      at: Date.now(),
      message: 'Jellyfin accepted the import key.',
      server: { name: server.name, version: server.version },
    }
  } catch (error) {
    result = {
      ok: false,
      at: Date.now(),
      message: safeMessage(error, 'Jellyfin could not be reached.'),
      server: null,
    }
  }
  metadataAdministrator(store, fresh)
  checkOf(store).jellyfin = result
  return metadataSourcesStatus(store, fresh)
}

// ----------------------------------------------------------- native matching
const canon = (value: unknown) => {
  if (typeof value !== 'string' || !/^-?\d{1,20}$/.test(value)) return null
  const n = BigInt(value)
  if (n < -(1n << 63n) || n > (1n << 64n) - 1n) return null
  // mergerfs and other union filesystems can report the top inode bit as a sign.
  return BigInt.asUintN(64, n).toString()
}
type Identity = { device: string; inode: string; size: string; mtime: string }
type FileFact = { fileId: string; path: string; identity: Identity }

/** Present catalogued library rows at exactly this path. */
const fileRows = (store: Store, path: string) =>
  store.all(
    `SELECT f.id,f.path,f.title_id,f.episode_id,f.library_id,t.kind FROM files f JOIN titles t ON t.id=f.title_id
     WHERE f.path=? AND f.present=1 AND f.source='library'`,
    path,
  )
const probeIdentity = (store: Store, path: string, library: string): Identity | null => {
  const row = store.one('SELECT * FROM library_probes WHERE path=? AND library_id=?', path, library)
  if (!row) return null
  const device = canon(row.device),
    inode = canon(row.inode)
  return device && inode
    ? { device, inode, size: String(row.size), mtime: String(row.mtime) }
    : null
}

/**
 * The file at `path` now: a regular, non-symlinked file whose real path is
 * itself, inside an authorised library, with the identity observed by the
 * last scan. Returns a refusal reason or the identity.
 */
export async function currentIdentity(
  store: Store,
  path: string,
  library: string,
): Promise<{ identity: Identity } | { refusal: ItemState; reason: string }> {
  const changed = {
    refusal: 'changed' as const,
    reason:
      'This Lantern file changed since the last library scan. Scan the library, then review again.',
  }
  try {
    const link = await lstat(path, { bigint: true })
    if (!link.isFile() || link.isSymbolicLink()) return changed
    if ((await realpath(path)) !== path) return changed
    const info = await (stats.get(store) ?? ((p: string) => stat(p, { bigint: true })))(path)
    if (mediaPath(store, path) !== path)
      return { refusal: 'unavailable', reason: 'This Lantern file is not readable now.' }
    const observed = probeIdentity(store, path, library)
    const identity = {
      device: canon(String(info.dev))!,
      inode: canon(String(info.ino))!,
      size: String(info.size),
      mtime: String(info.mtimeNs),
    }
    if (
      !observed ||
      observed.device !== identity.device ||
      observed.inode !== identity.inode ||
      observed.size !== identity.size ||
      observed.mtime !== identity.mtime
    )
      return changed
    return { identity }
  } catch {
    return { refusal: 'unavailable', reason: 'This Lantern file is not readable now.' }
  }
}

/** Recheck the bounded attesting files after BEGIN IMMEDIATE has acquired its lock. */
export function identityAtCommit(store: Store, file: FileFact, library: string) {
  try {
    const link = lstatSync(file.path, { bigint: true })
    if (!link.isFile() || link.isSymbolicLink() || realpathSync(file.path) !== file.path)
      return false
    if (mediaPath(store, file.path) !== file.path) return false
    const info = (stats.get(store) ?? ((p: string) => statSync(p, { bigint: true })))(file.path)
    const actual: Identity = {
      device: canon(String(info.dev))!,
      inode: canon(String(info.ino))!,
      size: String(info.size),
      mtime: String(info.mtimeNs),
    }
    return (
      JSON.stringify(actual) === JSON.stringify(file.identity) &&
      JSON.stringify(probeIdentity(store, file.path, library)) === JSON.stringify(file.identity)
    )
  } catch {
    return false
  }
}

/** Everything a confirmation relies on for one title, from SQL only. */
function nativeFacts(store: Store, titleId: string, files: FileFact[]) {
  const title = store.one(
    'SELECT id,name,kind,year,overview,genres,age_rating,poster,backdrop,external_ids FROM titles WHERE id=?',
    titleId,
  )
  return digest(
    JSON.stringify({
      title,
      override: !!store.one('SELECT 1 FROM title_overrides WHERE title_id=?', titleId),
      provider:
        store.one('SELECT provider_id,kind FROM title_metadata WHERE title_id=?', titleId) ?? null,
      attached:
        !!store.one(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_attachments'",
        ) && !!store.one('SELECT 1 FROM metadata_attachments WHERE title_id=?', titleId),
      art: artworkSchemaPresent(store)
        ? store.all('SELECT slot,sha256 FROM title_artwork WHERE title_id=? ORDER BY slot', titleId)
        : [],
      files: files.map((f) => ({
        row:
          store.one(
            'SELECT id,path,title_id,episode_id,present,source,library_id FROM files WHERE id=?',
            f.fileId,
          ) ?? null,
        identity: f.identity,
      })),
    }),
  )
}

type Planned = {
  ref: string
  jellyfinId: string | null
  sourceName: string
  sourceYear: number | null
  state: ItemState
  reason: string | null
  title: { id: string; name: string; year: number } | null
  changes: FieldChange[]
  apply: { name?: string; year?: number; overview?: string; genres?: string[] }
  kept: string[]
  files: FileFact[]
  otherEpisodes: number
  art: Record<
    ArtworkSlot,
    {
      state: ArtState
      sha256: string | null
      mime: string | null
      size: number
      current: string
    }
  >
  native: string | null
  identity?: ReviewIdentity | null
  /** In memory only while reviewing. */
  tags?: Record<ArtworkSlot, string | null>
}
const refOf = (server: string, item: string) => digest(`jellyfin:${server}:${item}`).slice(0, 32)
const noArt = (current = '') => ({
  state: 'skipped' as ArtState,
  sha256: null,
  mime: null,
  size: 0,
  current,
})

const linkFor = (store: Store, server: string, item: string) =>
  schemaPresent(store)
    ? store.one(
        "SELECT title_id FROM metadata_source_links WHERE source='jellyfin' AND server_id=? AND item_id=?",
        server,
        item,
      )
    : undefined
const linkOfTitle = (store: Store, server: string, titleId: string) =>
  schemaPresent(store)
    ? store.one(
        "SELECT item_id FROM metadata_source_links WHERE source='jellyfin' AND server_id=? AND title_id=?",
        server,
        titleId,
      )
    : undefined

function refuse(plan: Planned, state: ItemState, reason: string) {
  plan.state = state
  plan.reason = reason
  plan.changes = []
  plan.apply = {}
  return plan
}

/** Provider identity and provenance conflicts, from SQL only. */
function identityConflict(
  store: Store,
  server: string,
  item: Pick<JellyfinItem, 'id' | 'tmdb'>,
  titleId: string,
) {
  const linked = linkFor(store, server, item.id)
  if (linked && linked.title_id !== titleId)
    return 'This Jellyfin item was imported for another Lantern title. Nothing is moved between titles.'
  const owned = linkOfTitle(store, server, titleId)
  if (owned && owned.item_id !== item.id)
    return 'This Lantern title was imported from another Jellyfin item. Nothing is rebound.'
  const title = store.one('SELECT external_ids FROM titles WHERE id=?', titleId)!
  const known =
    (store.one('SELECT provider_id FROM title_metadata WHERE title_id=?', titleId)?.provider_id as
      number | undefined) ??
    (Number(JSON.parse(title.external_ids || '{}').tmdb) || undefined)
  if (item.tmdb && known && item.tmdb !== known)
    return 'Jellyfin and Lantern identify this as different TMDB titles. Nothing is merged; review the TMDB link separately.'
  return null
}

function sameNameElsewhere(
  store: Store,
  titleId: string,
  kind: string,
  name: string,
  year: number,
) {
  return !!store.one(
    'SELECT 1 FROM titles WHERE id<>? AND kind=? AND lower(name)=lower(?) AND year=? LIMIT 1',
    titleId,
    kind,
    name,
    year,
  )
}

function explicitTmdb(store: Store, titleId: string) {
  const linked = store.one('SELECT provider_id FROM title_metadata WHERE title_id=?', titleId)
  if (linked) return Number(linked.provider_id)
  const external = store.one('SELECT external_ids FROM titles WHERE id=?', titleId)
  return Number(JSON.parse(external?.external_ids || '{}').tmdb) || null
}

function identityProblem(
  store: Store,
  server: string,
  item: string,
  titleId: string,
  kind: MetadataSourceKind,
  providerId: number,
) {
  const recorded = store.all(
    "SELECT provider_id,title_id FROM metadata_source_identities WHERE source='jellyfin' AND server_id=? AND item_id=? AND provider='tmdb'",
    server,
    item,
  )
  if (recorded.some((r) => Number(r.provider_id) !== providerId || r.title_id !== titleId))
    return 'This Jellyfin item was recorded with another TMDB title or Lantern title before. Nothing is changed.'
  if (
    store.one(
      "SELECT 1 FROM metadata_source_identities WHERE title_id=? AND provider='tmdb' AND provider_id<>?",
      titleId,
      providerId,
    )
  )
    return 'This Lantern title is already matched to a different TMDB title. Nothing is changed.'
  const others = store.one(
    `SELECT 1 FROM titles t WHERE t.id<>? AND t.kind=? AND (
       t.id IN (SELECT title_id FROM title_metadata WHERE kind=? AND provider_id=?)
       OR (json_valid(t.external_ids) AND CAST(json_extract(t.external_ids,'$.tmdb') AS TEXT)=?)
       OR t.id IN (SELECT title_id FROM metadata_source_identities WHERE kind=? AND provider='tmdb' AND provider_id=?)
     ) LIMIT 1`,
    titleId,
    kind,
    kind,
    providerId,
    String(providerId),
    kind,
    providerId,
  )
  if (others)
    return 'Another Lantern title is already matched to this TMDB title. Nothing is merged.'
  return null
}

function proposeIdentity(
  store: Store,
  plan: Planned,
  server: string,
  item: JellyfinItem,
  titleId: string,
  kind: MetadataSourceKind,
) {
  ensureMetadataSourcesSchema(store)
  const base = { kind, provider: 'tmdb' as const, providerId: item.tmdb }
  if (!item.tmdb) {
    plan.identity = { ...base, state: 'missing' }
    return null
  }
  if (explicitTmdb(store, titleId) === item.tmdb) {
    plan.identity = { ...base, state: 'linked' }
    return null
  }
  const problem = identityProblem(store, server, item.id, titleId, kind, item.tmdb)
  if (problem) return problem
  plan.identity = {
    ...base,
    state: store.one(
      "SELECT 1 FROM metadata_source_identities WHERE source='jellyfin' AND server_id=? AND item_id=? AND provider='tmdb'",
      server,
      item.id,
    )
      ? 'recorded'
      : 'new',
  }
  return null
}

function proposeDetails(store: Store, plan: Planned, item: JellyfinItem, title: Row) {
  const locked =
    !!store.one('SELECT 1 FROM title_metadata WHERE title_id=?', title.id) ||
    (!!store.one(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata_attachments'",
    ) &&
      !!store.one('SELECT 1 FROM metadata_attachments WHERE title_id=?', title.id))
  const confirmed = locked ? confirmedJellyfinFields(store, title.id) : new Set<string>()
  const canReview = (field: string) => !locked || confirmed.has(field)
  if (locked) {
    if (!['name', 'year', 'overview', 'genres'].some(canReview)) {
      plan.kept.push('Name, year, overview and genres stay with this title’s TMDB identity.')
      return
    }
    plan.kept.push(
      'Details not previously confirmed from Jellyfin stay with this title’s TMDB identity.',
    )
  }
  const name = canReview('name') ? item.name : title.name
  const year = canReview('year') ? (item.year ?? title.year) : title.year
  if (name !== title.name || year !== title.year) {
    if (!String(title.id).startsWith('library-'))
      plan.kept.push(
        'Name and year are kept: Lantern matches new library files to this title by them.',
      )
    else if (sameNameElsewhere(store, title.id, title.kind, name, year))
      plan.kept.push('Name and year are kept: another Lantern title already has them.')
    else {
      if (name !== title.name) {
        plan.changes.push({ field: 'name', before: title.name, after: name })
        plan.apply.name = name
      }
      if (year !== title.year) {
        plan.changes.push({
          field: 'year',
          before: title.year ? String(title.year) : '',
          after: String(year),
        })
        plan.apply.year = year
      }
    }
  }
  if (canReview('overview') && item.overview.trim() && item.overview !== title.overview) {
    plan.changes.push({ field: 'overview', before: title.overview, after: item.overview })
    plan.apply.overview = item.overview
  }
  const genres = JSON.parse(title.genres || '[]') as string[]
  if (
    canReview('genres') &&
    item.genres.length &&
    JSON.stringify(item.genres) !== JSON.stringify(genres)
  ) {
    plan.changes.push({ field: 'genres', before: genres.join(', '), after: item.genres.join(', ') })
    plan.apply.genres = item.genres
  }
}

type Batch = {
  config: JellyfinConfig
  mapping: JellyfinMapping
  server: { id: string; name: string; version: string }
  kind: MetadataSourceKind
  fields: { artwork: boolean; details: boolean; identity?: boolean }
  guard: () => void
}

/** Matches one page of Jellyfin items to native titles. SQL + filesystem, no writes. */
async function planItems(
  store: Store,
  batch: Batch,
  items: (JellyfinItem | null)[],
  start: number,
) {
  const { mapping, server, kind, guard } = batch
  const plans: Planned[] = []
  for (const [index, item] of items.entries()) {
    const plan: Planned = {
      ref: item ? refOf(server.id, item.id) : digest(`invalid:${start}:${index}`).slice(0, 32),
      jellyfinId: item?.id ?? null,
      sourceName: item?.name || 'Unreadable Jellyfin item',
      sourceYear: item?.year ?? null,
      state: 'ready',
      reason: null,
      title: null,
      changes: [],
      apply: {},
      kept: [],
      files: [],
      otherEpisodes: 0,
      art: { poster: noArt(), backdrop: noArt() },
      native: null,
      tags: { poster: item?.poster ?? null, backdrop: item?.backdrop ?? null },
    }
    plans.push(plan)
    if (!item || !item.valid) {
      refuse(plan, 'unavailable', 'Jellyfin returned incomplete details for this item.')
      continue
    }
    if (!item.path) {
      refuse(plan, 'unavailable', 'Jellyfin did not report where this item’s files are.')
      continue
    }
    const local = mapJellyfinPath(mapping, item.path)
    if (!local) {
      refuse(plan, 'unmatched', 'Its files are outside the mapped Jellyfin library folder.')
      continue
    }
    let candidates: { path: string; row: Row }[] = []
    if (kind === 'movie') {
      const rows = fileRows(store, local)
      if (rows.length > 1) {
        refuse(plan, 'conflict', 'This file belongs to several Lantern titles.')
        continue
      }
      if (!rows.length) {
        refuse(
          plan,
          'unmatched',
          'Lantern has no catalogued file at this path. Scan the library first.',
        )
        continue
      }
      candidates = [{ path: local, row: rows[0] }]
    } else {
      const episodes = await jellyfinEpisodes(store, batch.config, server.id, item.id, guard)
      guard()
      if (!episodes) {
        refuse(
          plan,
          'unavailable',
          `This series has more than ${LIMITS.seriesEpisodes} episodes in Jellyfin and cannot be attested in one review.`,
        )
        continue
      }
      for (const episode of episodes) {
        const path = mapJellyfinPath(mapping, episode.path)
        const rows = path ? fileRows(store, path) : []
        if (rows.length > 1) {
          refuse(plan, 'conflict', 'An episode file belongs to several Lantern titles.')
          break
        }
        if (rows.length) candidates.push({ path: path!, row: rows[0] })
        else plan.otherEpisodes++
      }
      if (plan.state === 'conflict') continue
      if (!candidates.length) {
        refuse(
          plan,
          'unmatched',
          'No catalogued Lantern episode file belongs to this series. Scan the library first.',
        )
        continue
      }
    }
    const titles = [...new Set(candidates.map((c) => c.row.title_id as string))]
    if (titles.length > 1) {
      refuse(plan, 'conflict', 'Its files belong to several Lantern titles. Nothing is merged.')
      continue
    }
    if (candidates.some((c) => c.row.library_id !== mapping.library)) {
      refuse(plan, 'unmatched', 'Its files are catalogued in another Lantern library.')
      continue
    }
    if (
      candidates.some((c) =>
        kind === 'movie'
          ? c.row.kind !== 'movie' || c.row.episode_id
          : c.row.kind !== 'series' || !c.row.episode_id,
      )
    ) {
      refuse(
        plan,
        'conflict',
        kind === 'movie'
          ? 'Lantern catalogues this file as a series episode.'
          : 'Lantern catalogues these files as a film.',
      )
      continue
    }
    // Identity of the exact paths (bounded for long series); never by inode alone.
    const verify = [...candidates]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .slice(0, kind === 'movie' ? 1 : LIMITS.verifiedEpisodeFiles)
    for (const candidate of verify) {
      const current = await currentIdentity(store, candidate.path, mapping.library)
      if ('refusal' in current) {
        refuse(plan, current.refusal, current.reason)
        break
      }
      plan.files.push({
        fileId: candidate.row.id,
        path: candidate.path,
        identity: current.identity,
      })
    }
    guard()
    if (plan.state !== 'ready') continue
    const title = store.one('SELECT * FROM titles WHERE id=?', titles[0])!
    plan.title = { id: title.id, name: title.name, year: title.year }
    plan.art.poster.current = title.poster
    plan.art.backdrop.current = title.backdrop
    const conflict = identityConflict(store, server.id, item, title.id)
    if (conflict) {
      refuse(plan, 'conflict', conflict)
      continue
    }
    if (batch.fields.details) proposeDetails(store, plan, item, title)
    if (batch.fields.identity) {
      const problem = proposeIdentity(store, plan, server.id, item, title.id, kind)
      if (problem) refuse(plan, 'conflict', problem)
    }
  }
  const claimed = new Map<string, Planned[]>()
  for (const p of plans)
    if (p.state === 'ready' && p.identity?.state === 'new') {
      const key = `${p.identity.kind}:${p.identity.providerId}`
      claimed.set(key, [...(claimed.get(key) ?? []), p])
    }
  for (const group of claimed.values())
    if (group.length > 1)
      for (const p of group)
        refuse(
          p,
          'conflict',
          'Several Jellyfin items in this review report the same TMDB title. Nothing is matched.',
        )
  // One native title, one Jellyfin item: duplicates in a page are refused together.
  const byTitle = new Map<string, Planned[]>()
  for (const p of plans)
    if (p.title && p.state === 'ready')
      byTitle.set(p.title.id, [...(byTitle.get(p.title.id) ?? []), p])
  for (const group of byTitle.values())
    if (group.length > 1)
      for (const p of group)
        refuse(p, 'conflict', 'Several Jellyfin items match this Lantern title. Nothing is merged.')
  // Two proposals must not give two titles the same name and year.
  const names = new Map<string, Planned[]>()
  for (const p of plans)
    if (p.state === 'ready' && (p.apply.name !== undefined || p.apply.year !== undefined)) {
      const key = `${(p.apply.name ?? p.title!.name).toLowerCase()}|${p.apply.year ?? p.title!.year}`
      names.set(key, [...(names.get(key) ?? []), p])
    }
  for (const group of names.values())
    if (group.length > 1)
      for (const p of group) {
        delete p.apply.name
        delete p.apply.year
        p.changes = p.changes.filter((c) => c.field !== 'name' && c.field !== 'year')
        p.kept.push('Name and year are kept: another item in this review proposes the same ones.')
      }
  for (const p of plans) if (p.title) p.native = nativeFacts(store, p.title.id, p.files)
  return plans
}

/** Downloads the images that would change, a few at a time. */
async function fetchArtwork(store: Store, batch: Batch, plans: Planned[]) {
  const staged = new Map<string, CheckedImage>()
  if (!batch.fields.artwork) return staged
  const jobs: { plan: Planned; slot: ArtworkSlot }[] = []
  for (const plan of plans)
    if (plan.state === 'ready')
      for (const slot of ['poster', 'backdrop'] as const) jobs.push({ plan, slot })
  let next = 0
  const worker = async () => {
    while (next < jobs.length) {
      const { plan, slot } = jobs[next++]
      const fetched = await jellyfinImage(
        store,
        batch.config,
        plan.jellyfinId!,
        slot,
        plan.tags?.[slot] ?? null,
      )
      batch.guard()
      const art = plan.art[slot]
      if (fetched.state !== 'ok') {
        art.state = fetched.state
        continue
      }
      const currentSha = artworkSchemaPresent(store)
        ? store.one(
            'SELECT sha256 FROM title_artwork WHERE title_id=? AND slot=?',
            plan.title!.id,
            slot,
          )?.sha256
        : undefined
      if (
        currentSha === fetched.image.sha256 &&
        art.current === artworkUrl(plan.title!.id, slot, fetched.image.sha256)
      ) {
        art.state = 'same'
        continue
      }
      art.state = 'new'
      art.sha256 = fetched.image.sha256
      art.mime = fetched.image.mime
      art.size = fetched.image.bytes.length
      staged.set(`${plan.ref}:${slot}`, fetched.image)
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
  return staged
}

const publicItem = (reviewId: string, pending: boolean, p: Planned): ReviewItem => ({
  ref: p.ref,
  sourceName: p.sourceName,
  sourceYear: p.sourceYear,
  state: p.state,
  reason: p.reason,
  title: p.title,
  changes: p.changes,
  kept: p.kept,
  files: p.files.length,
  otherEpisodes: p.otherEpisodes,
  identity: p.identity ?? null,
  artwork: Object.fromEntries(
    (['poster', 'backdrop'] as const).map((slot) => [
      slot,
      {
        state: p.art[slot].state,
        current: p.art[slot].current,
        preview:
          pending && p.art[slot].state === 'new'
            ? `/api/${PATH}/reviews/${reviewId}/art/${p.ref}/${slot}`
            : null,
      },
    ]),
  ) as ReviewItem['artwork'],
})

function reviewDto(store: Store, row: Row): MetadataSourceReview {
  const plans = JSON.parse(row.payload) as Planned[]
  let state = row.state as ReviewState
  if (state === 'pending' && row.expires_at <= now(store)) state = 'expired'
  const library = jellyfinConfiguration(store)
  const name =
    (library.state === 'ready' &&
      library.config.mappings.find((m) => m.library === row.library_id)?.name) ||
    row.library_id
  return {
    id: row.id,
    digest: row.digest,
    state,
    library: { id: row.library_id, name },
    kind: row.kind,
    start: row.start,
    total: row.total,
    fields: { identity: false, ...JSON.parse(row.fields) },
    server: { name: row.server_name, version: row.server_version },
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    counts: {
      ready: plans.filter((p) => p.state === 'ready').length,
      current: plans.filter((p) => p.state === 'current').length,
      refused: plans.filter((p) => p.state !== 'ready' && p.state !== 'current').length,
    },
    items: plans.map((p) => publicItem(row.id, state === 'pending', p)),
    receipt: row.receipt ? JSON.parse(row.receipt) : null,
    canConfirm: state === 'pending' && plans.some((p) => p.state === 'ready'),
  }
}

// -------------------------------------------------------------------- browse
const kindAllowed = (mapping: JellyfinMapping, kind: MetadataSourceKind) =>
  mapping.kind === 'mixed' || (mapping.kind === 'movies') === (kind === 'movie')
function chooseMapping(config: JellyfinConfig, library: string, kind: MetadataSourceKind) {
  const mapping = config.mappings.find((m) => m.library === library)
  if (!mapping) return fail(404, 'This library is not mapped to Jellyfin.')
  if (!mapping.online) return fail(503, 'This Lantern library is offline. Nothing was read.')
  if (!kindAllowed(mapping, kind))
    return fail(400, 'This library does not hold this kind of title.')
  return mapping
}

/** Read-only page of Jellyfin items with a catalogue hint. Writes nothing. */
export async function browseJellyfin(
  store: Store,
  fresh: Fresh,
  input: { library: string; kind: MetadataSourceKind; start: number },
): Promise<BrowsePage> {
  metadataAdministrator(store, fresh)
  const config = ready(store)
  const mapping = chooseMapping(config, input.library, input.kind)
  const guard = () => {
    metadataAdministrator(store, fresh)
    const again = jellyfinConfiguration(store)
    if (again.state !== 'ready' || again.config.revision !== config.revision) fail(409, STALE)
  }
  const server = await jellyfinServer(store, config)
  guard()
  const limit = input.kind === 'movie' ? LIMITS.movieBatch : LIMITS.seriesBatch
  const page = await jellyfinPage(
    store,
    config,
    server.id,
    mapping,
    input.kind === 'movie' ? 'Movie' : 'Series',
    input.start,
    limit,
  )
  guard()
  return {
    library: mapping.library,
    kind: input.kind,
    start: input.start,
    total: page.total,
    items: page.items.map((item, index) => {
      if (!item || !item.valid)
        return {
          ref: digest(`invalid:${input.start}:${index}`).slice(0, 32),
          name: item?.name || 'Unreadable Jellyfin item',
          year: null,
          hasPoster: false,
          hasBackdrop: false,
          match: 'no-path' as const,
          titleName: null,
        }
      const local = mapJellyfinPath(mapping, item.path)
      let titleName: string | null = null
      if (local) {
        const rows =
          input.kind === 'movie'
            ? fileRows(store, local)
            : store.all(
                `SELECT DISTINCT t.name FROM files f JOIN titles t ON t.id=f.title_id
                 WHERE f.path>? AND f.path<? AND f.present=1 AND f.source='library' LIMIT 2`,
                `${local}/`,
                `${local}0`,
              )
        if (rows.length === 1)
          titleName =
            input.kind === 'movie'
              ? (store.one('SELECT name FROM titles WHERE id=?', rows[0].title_id)?.name ?? null)
              : rows[0].name
      }
      return {
        ref: refOf(server.id, item.id),
        name: item.name,
        year: item.year,
        hasPoster: !!item.poster,
        hasBackdrop: !!item.backdrop,
        match: !item.path
          ? ('no-path' as const)
          : !local
            ? ('outside' as const)
            : titleName
              ? ('catalogued' as const)
              : ('not-catalogued' as const),
        titleName,
      }
    }),
  }
}

// -------------------------------------------------------------------- review
const reviewInput = z
  .object({
    library: z.string().min(1).max(32),
    kind: z.enum(['movie', 'series']),
    start: z.number().int().min(0).max(1_000_000),
    fields: z
      .object({ artwork: z.boolean(), details: z.boolean(), identity: z.boolean().optional() })
      .strict(),
  })
  .strict()
  .refine((v) => v.fields.artwork || v.fields.details || v.fields.identity === true)

function prune(store: Store) {
  const at = now(store)
  store.run(
    "DELETE FROM metadata_source_review_art WHERE review_id IN (SELECT id FROM metadata_source_reviews WHERE state<>'pending' OR expires_at<=?)",
    at,
  )
  store.run(
    "DELETE FROM metadata_source_reviews WHERE state<>'confirmed' AND created_at<? AND id NOT IN (SELECT review_id FROM metadata_source_review_art)",
    at - 86400000,
  )
}

export async function createReview(store: Store, fresh: Fresh, raw: unknown) {
  const actor = metadataAdministrator(store, fresh)
  const parsed = reviewInput.safeParse(raw)
  if (!parsed.success) return fail(400, 'Choose a library, a kind and what to import.')
  const input = parsed.data
  const config = ready(store)
  const mapping = chooseMapping(config, input.library, input.kind)
  const guard = () => {
    const again = metadataAdministrator(store, fresh)
    if (again.id !== actor.id) fail(409, 'The active profile changed.')
    const current = jellyfinConfiguration(store)
    if (current.state !== 'ready' || current.config.revision !== config.revision) fail(409, STALE)
  }
  const server = await jellyfinServer(store, config)
  guard()
  const page = await jellyfinPage(
    store,
    config,
    server.id,
    mapping,
    input.kind === 'movie' ? 'Movie' : 'Series',
    input.start,
    input.kind === 'movie' ? LIMITS.movieBatch : LIMITS.seriesBatch,
  )
  guard()
  if (!page.items.length) return fail(404, 'Jellyfin has no items on this page of the library.')
  const batch: Batch = { config, mapping, server, kind: input.kind, fields: input.fields, guard }
  const plans = await planItems(store, batch, page.items, input.start)
  const staged = await fetchArtwork(store, batch, plans)
  guard()
  for (const p of plans)
    if (
      p.state === 'ready' &&
      !p.changes.length &&
      !Object.values(p.art).some((a) => a.state === 'new') &&
      p.identity?.state !== 'new'
    )
      p.state = 'current'
  for (const p of plans) delete p.tags
  const reviewId = id()
  const created = now(store)
  const fields = {
    artwork: input.fields.artwork,
    details: input.fields.details,
    ...(input.fields.identity ? { identity: true } : {}),
  }
  const digestValue = digest(
    JSON.stringify({
      reviewId,
      profile: actor.id,
      account: actor.accountId,
      config: config.revision,
      server: server.id,
      library: mapping.library,
      kind: input.kind,
      start: input.start,
      total: page.total,
      fields,
      plans,
    }),
  )
  ensureMetadataSourcesSchema(store)
  store.transaction(() => {
    guard()
    // Native facts must still be what was planned against.
    for (const p of plans)
      if (p.title && p.native !== nativeFacts(store, p.title.id, p.files))
        fail(409, CATALOGUE_CHANGED)
    prune(store)
    for (const old of store.all(
      "SELECT id FROM metadata_source_reviews WHERE profile_id=? AND account_id=? AND state='pending'",
      actor.id,
      actor.accountId,
    )) {
      store.run("UPDATE metadata_source_reviews SET state='superseded' WHERE id=?", old.id)
      store.run('DELETE FROM metadata_source_review_art WHERE review_id=?', old.id)
    }
    store.run(
      `INSERT INTO metadata_source_reviews (id,digest,profile_id,account_id,config_revision,server_id,server_name,server_version,
        library_id,kind,start,total,fields,payload,state,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
      reviewId,
      digestValue,
      actor.id,
      actor.accountId,
      config.revision,
      server.id,
      server.name,
      server.version,
      mapping.library,
      input.kind,
      input.start,
      page.total,
      JSON.stringify(fields),
      JSON.stringify(plans),
      created,
      created + LIMITS.reviewMinutes * 60000,
    )
    for (const [key, image] of staged) {
      const [ref, slot] = key.split(':')
      store.run(
        'INSERT INTO metadata_source_review_art (review_id,ref,slot,sha256,mime,width,height,bytes) VALUES (?,?,?,?,?,?,?,?)',
        reviewId,
        ref,
        slot,
        image.sha256,
        image.mime,
        image.width,
        image.height,
        image.bytes,
      )
    }
  })
  return {
    status: 201,
    body: reviewDto(
      store,
      store.one('SELECT * FROM metadata_source_reviews WHERE id=?', reviewId)!,
    ),
  }
}

function ownReview(store: Store, actor: Profile, reviewId: string) {
  if (!schemaPresent(store)) return fail(404, 'This review is not available.')
  return (
    store.one(
      'SELECT * FROM metadata_source_reviews WHERE id=? AND profile_id=? AND account_id=?',
      reviewId,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is not available.')
  )
}

export function getReview(store: Store, fresh: Fresh, reviewId: string) {
  const actor = metadataAdministrator(store, fresh)
  return reviewDto(store, ownReview(store, actor, reviewId))
}

const confirmInput = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()

const replay = (row: Row): ImportReceipt => ({ ...JSON.parse(row.receipt), duplicate: true })
function refusePending(store: Store, row: Row) {
  if (row.state === 'confirmed') return
  if (row.state !== 'pending')
    fail(
      409,
      row.state === 'restored'
        ? 'This review was made before a restore. Review again; nothing was changed.'
        : 'This review is no longer current. Review again; nothing was changed.',
    )
  if (row.expires_at <= now(store))
    fail(409, 'This review expired. Review again; nothing was changed.')
}

export async function confirmReview(store: Store, fresh: Fresh, reviewId: string, raw: unknown) {
  const actor = metadataAdministrator(store, fresh)
  const parsed = confirmInput.safeParse(raw)
  if (!parsed.success) return fail(400, 'Acknowledge the reviewed changes to confirm them.')
  const initial = ownReview(store, actor, reviewId)
  if (initial.digest !== parsed.data.digest)
    return fail(409, 'This review changed. Reload it before confirming.')
  if (initial.state === 'confirmed') return { status: 200, body: replay(initial) }
  refusePending(store, initial)
  const plans = (JSON.parse(initial.payload) as Planned[]).filter((p) => p.state === 'ready')
  if (!plans.length) return fail(409, 'This review has nothing to apply.')
  const config = ready(store)
  if (config.revision !== initial.config_revision) return fail(409, STALE)
  const guard = () => {
    const again = metadataAdministrator(store, fresh)
    if (again.id !== actor.id) fail(409, 'The active profile changed.')
    const current = jellyfinConfiguration(store)
    if (current.state !== 'ready' || current.config.revision !== initial.config_revision)
      fail(409, STALE)
  }
  // The same Jellyfin server must still answer for these items.
  const server = await jellyfinServer(store, config)
  guard()
  if (server.id !== initial.server_id) return fail(409, STALE)
  // Exact files again, outside the transaction (no filesystem wait while it is open).
  const library = initial.library_id as string
  for (const plan of plans)
    for (const file of plan.files) {
      const current = await currentIdentity(store, file.path, library)
      if (
        'refusal' in current ||
        JSON.stringify(current.identity) !== JSON.stringify(file.identity)
      ) {
        guard()
        return fail(
          409,
          'A reviewed Lantern file changed since the review. Scan the library, then review again; nothing was changed.',
        )
      }
    }
  guard()
  const at = now(store)
  const receipt = store.transaction(() => {
    guard()
    const row = ownReview(store, actor, reviewId)
    if (row.digest !== parsed.data.digest)
      fail(409, 'This review changed. Reload it before confirming.')
    if (row.state === 'confirmed') return replay(row)
    refusePending(store, row)
    for (const plan of plans) {
      if (plan.files.some((file) => !identityAtCommit(store, file, library)))
        fail(
          409,
          'A reviewed Lantern file changed while confirmation waited. Scan the library, then review again; nothing was changed.',
        )
      if (plan.native !== nativeFacts(store, plan.title!.id, plan.files))
        fail(
          409,
          'A reviewed Lantern title changed since the review. Review again; nothing was changed.',
        )
      if (
        // Provider identity itself is part of the native facts above.
        identityConflict(store, row.server_id, { id: plan.jellyfinId!, tmdb: null }, plan.title!.id)
      )
        fail(409, 'Another import linked one of these titles since the review. Review again.')
      if (
        (plan.apply.name !== undefined || plan.apply.year !== undefined) &&
        sameNameElsewhere(
          store,
          plan.title!.id,
          row.kind,
          plan.apply.name ?? plan.title!.name,
          plan.apply.year ?? plan.title!.year,
        )
      )
        fail(409, 'Another Lantern title now has a reviewed name and year. Review again.')
      if (
        plan.identity?.state === 'new' &&
        identityProblem(
          store,
          row.server_id,
          plan.jellyfinId!,
          plan.title!.id,
          row.kind,
          plan.identity.providerId!,
        )
      )
        fail(
          409,
          'Another import or link matched this TMDB title since the review. Review again; nothing was changed.',
        )
    }
    const art = store.all(
      'SELECT ref,slot,sha256,mime,width,height,bytes FROM metadata_source_review_art WHERE review_id=?',
      reviewId,
    )
    const newBytes = art
      .filter(
        (a, i, all) =>
          all.findIndex((b) => b.sha256 === a.sha256) === i &&
          !store.one('SELECT 1 FROM artwork_blobs WHERE sha256=?', a.sha256),
      )
      .reduce((n, a) => n + (a.bytes as Uint8Array).length, 0)
    if (artworkStoreBytes(store) + newBytes > LIMITS.storeBytes)
      fail(507, 'Lantern’s imported artwork storage is full. Nothing was changed.')
    let posters = 0,
      backdrops = 0,
      details = 0,
      identities = 0
    for (const plan of plans) {
      const titleId = plan.title!.id
      const before = store.one(
        'SELECT name,year,overview,genres,poster,backdrop FROM titles WHERE id=?',
        titleId,
      )!
      const changeId = id()
      const after: Row = { ...before }
      if (plan.apply.name !== undefined) after.name = plan.apply.name
      if (plan.apply.year !== undefined) after.year = plan.apply.year
      if (plan.apply.overview !== undefined) after.overview = plan.apply.overview
      if (plan.apply.genres !== undefined) after.genres = JSON.stringify(plan.apply.genres)
      const fields = plan.changes.map((c) => c.field as string)
      if (plan.changes.length) details++
      for (const slot of ['poster', 'backdrop'] as const) {
        if (plan.art[slot].state !== 'new') continue
        const image = art.find((a) => a.ref === plan.ref && a.slot === slot)
        if (!image || image.sha256 !== plan.art[slot].sha256)
          fail(409, 'This review’s images are no longer available. Review again.')
        after[slot] = publishArtwork(store, {
          titleId,
          slot,
          image: {
            sha256: image!.sha256,
            mime: image!.mime,
            width: image!.width,
            height: image!.height,
            bytes: image!.bytes as Uint8Array,
          },
          source: 'jellyfin',
          server: row.server_id,
          item: plan.jellyfinId!,
          changeId,
          at,
        })
        fields.push(slot)
        if (slot === 'poster') posters++
        else backdrops++
      }
      if (fields.length)
        store.run(
          'UPDATE titles SET name=?,year=?,overview=?,genres=?,poster=?,backdrop=? WHERE id=?',
          after.name,
          after.year,
          after.overview,
          after.genres,
          after.poster,
          after.backdrop,
          titleId,
        )
      if (plan.identity?.state === 'new') {
        store.run(
          `INSERT INTO metadata_source_identities (source,server_id,item_id,kind,provider,provider_id,title_id,review_id,change_id,actor_id,at)
           VALUES ('jellyfin',?,?,?,'tmdb',?,?,?,?,?,?)`,
          row.server_id,
          plan.jellyfinId,
          row.kind,
          plan.identity.providerId,
          titleId,
          reviewId,
          changeId,
          actor.id,
          at,
        )
        fields.push('identity')
        identities++
      }
      if (!linkFor(store, row.server_id, plan.jellyfinId!))
        store.run(
          "INSERT INTO metadata_source_links (source,server_id,item_id,kind,title_id,library_id,change_id,at) VALUES ('jellyfin',?,?,?,?,?,?,?)",
          row.server_id,
          plan.jellyfinId,
          row.kind,
          titleId,
          row.library_id,
          changeId,
          at,
        )
      store.run(
        `INSERT INTO metadata_source_changes (id,review_id,title_id,source,server_id,item_id,actor_id,actor_account_id,fields,before,after,at)
         VALUES (?,?,?,'jellyfin',?,?,?,?,?,?,?,?)`,
        changeId,
        reviewId,
        titleId,
        row.server_id,
        plan.jellyfinId,
        actor.id,
        actor.accountId,
        JSON.stringify(fields),
        JSON.stringify(before),
        JSON.stringify(after),
        at,
      )
    }
    const result: ImportReceipt = {
      reviewId,
      digest: row.digest,
      at,
      titles: plans.length,
      posters,
      backdrops,
      details,
      ...(JSON.parse(row.fields).identity === true ? { identities } : {}),
      duplicate: false,
    }
    store.run(
      "UPDATE metadata_source_reviews SET state='confirmed',confirmed_at=?,receipt=? WHERE id=?",
      at,
      JSON.stringify(result),
      reviewId,
    )
    store.run('DELETE FROM metadata_source_review_art WHERE review_id=?', reviewId)
    return result
  })
  return { status: 200, body: receipt }
}

const discardInput = z.object({ digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
export function discardReview(store: Store, fresh: Fresh, reviewId: string, raw: unknown) {
  const actor = metadataAdministrator(store, fresh)
  const parsed = discardInput.safeParse(raw)
  if (!parsed.success) return fail(400, 'Check the fields and try again.')
  return store.transaction(() => {
    metadataAdministrator(store, fresh)
    const row = ownReview(store, actor, reviewId)
    if (row.digest !== parsed.data.digest) fail(409, 'This review changed. Reload it.')
    if (row.state === 'pending') {
      store.run("UPDATE metadata_source_reviews SET state='discarded' WHERE id=?", reviewId)
      store.run('DELETE FROM metadata_source_review_art WHERE review_id=?', reviewId)
    }
    return reviewDto(store, ownReview(store, actor, reviewId))
  })
}

/** Staged image of the administrator's own pending review. */
export function reviewArt(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  ref: string,
  slot: ArtworkSlot,
) {
  const actor = metadataAdministrator(store, fresh)
  const row = ownReview(store, actor, reviewId)
  const art =
    row.state === 'pending' && row.expires_at > now(store)
      ? store.one(
          'SELECT mime,bytes FROM metadata_source_review_art WHERE review_id=? AND ref=? AND slot=?',
          reviewId,
          ref,
          slot,
        )
      : undefined
  if (!art) return fail(404, 'This image is not available.')
  return new Response(new Uint8Array(art.bytes), {
    status: 200,
    headers: {
      'Content-Type': art.mime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  })
}

// --------------------------------------------------------------------- route
const REVIEW = new RegExp(
  `^${PATH}/reviews/([a-f0-9]{32})(?:/(confirm|discard)|/art/([a-f0-9]{32})/(poster|backdrop))?$`,
)
/**
 * Native unrestricted administrators only. Clients send library ids, a kind,
 * a page start and review ids: never a URL, key, path or Jellyfin item id.
 */
export async function routeMetadataSources(context: {
  store: Store
  fresh: Fresh
  method: string
  path: string
  query: URLSearchParams
  parse: <T>(schema: z.ZodType<T>) => Promise<T>
}): Promise<{ body: unknown; status: number } | Response | null> {
  const { store, fresh, method, path, query, parse } = context
  if (path !== PATH && !path.startsWith(`${PATH}/`)) return null
  // Refuse before consuming a body; every operation repeats fresh authority.
  metadataAdministrator(store, fresh)
  const keys = [...query.keys()]
  const only = (...allowed: string[]) => {
    if (keys.some((k) => !allowed.includes(k)) || keys.some((k) => query.getAll(k).length !== 1))
      fail(400, 'Check the fields and try again.')
  }
  if (method === 'GET' && path === PATH) {
    only()
    return { status: 200, body: metadataSourcesStatus(store, fresh) }
  }
  if (method === 'GET' && path === `${PATH}/jellyfin/items`) {
    only('library', 'kind', 'start')
    const kind = query.get('kind'),
      library = query.get('library') ?? '',
      start = Number(query.get('start') ?? '0')
    if (
      (kind !== 'movie' && kind !== 'series') ||
      !/^[a-z0-9-]{1,32}$/.test(library) ||
      !Number.isSafeInteger(start) ||
      start < 0 ||
      start > 1_000_000
    )
      fail(400, 'Check the fields and try again.')
    return {
      status: 200,
      body: await browseJellyfin(store, fresh, {
        library,
        kind: kind as MetadataSourceKind,
        start,
      }),
    }
  }
  const review = REVIEW.exec(path)
  if (method === 'GET' && review && review[3]) {
    only()
    return reviewArt(store, fresh, review[1], review[3], review[4] as ArtworkSlot)
  }
  if (method === 'GET' && review && !review[2]) {
    only()
    return { status: 200, body: getReview(store, fresh, review[1]) }
  }
  only()
  if (method === 'POST' && path === `${PATH}/tmdb/check`) {
    await parse(z.unknown())
    return { status: 200, body: await checkTmdb(store, fresh) }
  }
  if (method === 'POST' && path === `${PATH}/jellyfin/check`) {
    await parse(z.unknown())
    return { status: 200, body: await checkJellyfin(store, fresh) }
  }
  if (method === 'POST' && path === `${PATH}/reviews`)
    return await createReview(store, fresh, await parse(z.unknown()))
  if (method === 'POST' && review?.[2] === 'confirm')
    return await confirmReview(store, fresh, review[1], await parse(z.unknown()))
  if (method === 'POST' && review?.[2] === 'discard')
    return { status: 200, body: discardReview(store, fresh, review[1], await parse(z.unknown())) }
  return fail(404, 'Unknown metadata sources endpoint.')
}
