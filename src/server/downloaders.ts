import { Store, fail, type Row } from './store.ts'
import { checkpoint } from './execution.ts'
import {
  qbJson,
  addTorrent,
  requireV2Client,
  serviceBase,
  type DownloadArtifact,
} from './acquisition-connectors.ts'
import {
  DOWNLOADER_LABELS,
  endpointDigest,
  selectedDownloader,
  type AcquisitionOptions,
  type DownloaderKind,
} from './acquisition-config.ts'
import {
  candidateIds,
  classify,
  type ProvenanceEntry,
  type TorrentIdentity,
} from './torrent-identity.ts'
import { transmissionDownloader, transmissionEndpoint } from './transmission.ts'
import { delugeConfig, delugeDownloader } from './deluge.ts'
import type { DownloaderStatus, JobDownloader } from '../lib/downloader.ts'
export type { DownloaderKind } from './acquisition-config.ts'
export { NotSubmitted } from './downloader-outcomes.ts'

/**
 * Backend-neutral view of one downloader entry. Each adapter derives it from its
 * own protocol; nothing here imitates another client's responses.
 */
export type DownloaderTorrent = {
  /** Stable client address for the payload: a full hash or qBittorrent TorrentID, never a numeric ID. */
  id: string
  progress: number
  complete: boolean
  failed: boolean
  /** Short alphanumeric state label; never free-form downloader text. */
  state: string
  savePath: string
}
export type DownloaderFile = {
  index: number
  name: string
  size: number
  complete: boolean
  selected: boolean
}
export type Located =
  | {
      status: 'verified'
      learned: { v1?: string; v2?: string }
      id: string
      torrent: DownloaderTorrent
      /** Evidence recorded the first time the downloader confirms this payload. */
      proof?: Omit<ProvenanceEntry, 'at'>[]
    }
  | { status: 'truncated'; id: string }
  | { status: 'conflict'; reason: string }
  | { status: 'absent' }
export type AddOutcome = 'accepted' | 'rejected' | 'duplicate' | 'uncertain' | { conflict: string }
export type LocateOptions = { scan: 'always' | 'throttled' | 'never'; jobId?: string }
/**
 * Optional reviewed save location for one add (an upgrade's server-owned child
 * destination). Absent, every adapter keeps the configured client root.
 */
export type AddPlacement = { savePath: string }
export interface Downloader {
  kind: DownloaderKind
  label: string
  /** Opaque digest of backend + endpoint; persisted per job, never returned to clients. */
  endpoint: string
  /** Capability checks that must pass before any mutation for this identity. */
  preflight(identity: TorrentIdentity): Promise<void>
  locate(identity: TorrentIdentity, options: LocateOptions): Promise<Located>
  /** The only mutation: a reviewed torrent add. */
  add(
    artifact: DownloadArtifact,
    tag: string,
    beforeMutation?: () => Promise<void>,
    placement?: AddPlacement,
  ): Promise<AddOutcome>
  files(torrent: DownloaderTorrent): Promise<DownloaderFile[]>
}

const options = (store: Store) => store.options as AcquisitionOptions

// ---------------------------------------------------------------- qBittorrent

const scans = new WeakMap<Store, Map<string, number>>()
const SCAN_PAGE = 200,
  SCAN_PAGES = 25
/**
 * Find a payload in qBittorrent by exact identity. `hashes=` only matches the
 * client's TorrentID (truncated v2 for v2/hybrid, v1 otherwise), and a hybrid added
 * from a v1 magnet is re-keyed once metadata arrives, so identities that may lack a
 * v2 hash fall back to a bounded paged scan matched on full infohash fields.
 */
export async function locateQbittorrent(
  store: Store,
  identity: TorrentIdentity,
  options: LocateOptions,
) {
  const ids = candidateIds(identity)
  const direct = classify(
    identity,
    await qbJson(store, `torrents/info?${new URLSearchParams({ hashes: ids.join('|') })}`),
  )
  if (direct.status !== 'absent' && direct.status !== 'truncated') return direct
  const mayLackV2 = !identity.v2 && !identity.complete
  if (!mayLackV2 || options.scan === 'never') return direct
  if (options.scan === 'throttled' && options.jobId) {
    let map = scans.get(store)
    if (!map) scans.set(store, (map = new Map()))
    if ((map.get(options.jobId) ?? 0) > Date.now()) return direct
    if (map.size > 1000) for (const [k, v] of map) if (v < Date.now()) map.delete(k)
    map.set(options.jobId, Date.now() + 300000)
  }
  const seen: Row[] = []
  for (let page = 0; page < SCAN_PAGES; page++) {
    checkpoint(store)
    const batch = await qbJson(
      store,
      `torrents/info?${new URLSearchParams({ sort: 'added_on', limit: String(SCAN_PAGE), offset: String(page * SCAN_PAGE) })}`,
    )
    // Only full infohash fields may establish identity from an unfiltered listing.
    seen.push(...batch.filter((t) => t && ('infohash_v1' in t || 'infohash_v2' in t)))
    if (batch.length < SCAN_PAGE) break
  }
  const scanned = classify(identity, seen)
  return scanned.status === 'absent' ? direct : scanned
}
const QB_SEEDING = /^(?:uploading|stalledUP|queuedUP|stoppedUP|pausedUP|forcedUP)$/
function qbTorrent(id: string, torrent: Row): DownloaderTorrent {
  return {
    id,
    progress: Math.max(0, Math.min(1, Number(torrent.progress) || 0)),
    complete:
      Number(torrent.progress) >= 1 &&
      Number(torrent.amount_left) === 0 &&
      QB_SEEDING.test(torrent.state),
    failed: ['error', 'missingFiles'].includes(torrent.state),
    state: String(torrent.state)
      .replace(/[^a-zA-Z0-9]/g, '')
      .slice(0, 40),
    savePath: String(torrent.save_path || ''),
  }
}
function qbittorrentDownloader(store: Store): Downloader {
  const endpoint = endpointDigest('qbittorrent', serviceBase(options(store).qbittorrentUrl).href)
  return {
    kind: 'qbittorrent',
    label: DOWNLOADER_LABELS.qbittorrent,
    endpoint,
    // libtorrent 1.2 builds cannot download v2-only torrents; hybrids keep their v1 path.
    preflight: async (identity) => {
      if (!identity.v1) await requireV2Client(store)
    },
    locate: async (identity, locate) => {
      const found = await locateQbittorrent(store, identity, locate)
      if (found.status === 'verified')
        return {
          status: 'verified',
          learned: found.learned,
          id: found.id,
          torrent: qbTorrent(found.id, found.torrent),
        }
      if (found.status === 'truncated') return { status: 'truncated', id: found.id }
      return found
    },
    add: (artifact, tag, beforeMutation, placement) =>
      addTorrent(store, artifact, tag, beforeMutation, placement?.savePath),
    files: async (torrent) =>
      // qBittorrent addresses torrents by TorrentID: truncated v2 for v2/hybrid payloads.
      (await qbJson(store, `torrents/files?${new URLSearchParams({ hash: torrent.id })}`))
        .filter((f) => f && typeof f.name === 'string' && Number.isSafeInteger(f.index))
        .map((f) => ({
          index: f.index,
          name: f.name,
          size: Number(f.size) || 0,
          complete: Number(f.progress) >= 1,
          selected: Number(f.priority) > 0,
        })),
  }
}

// ---------------------------------------------------------------- selection

/** The configured downloader. Unsupported selections and invalid endpoints fail closed. */
export function downloader(store: Store): Downloader {
  const kind = selectedDownloader(options(store))
  if (kind === 'qbittorrent') return qbittorrentDownloader(store)
  if (kind === 'transmission') return transmissionDownloader(store)
  if (kind === 'deluge') return delugeDownloader(store)
  return fail(503, 'Select a supported downloader (deluge, qbittorrent or transmission).')
}
/** Current selection without contacting the downloader; null when unusable. */
export function currentDownloader(store: Store) {
  const kind = selectedDownloader(options(store))
  if (!kind) return null
  try {
    const endpoint =
      kind === 'qbittorrent'
        ? endpointDigest(kind, serviceBase(options(store).qbittorrentUrl).href)
        : kind === 'transmission'
          ? endpointDigest(kind, transmissionEndpoint(options(store).transmissionUrl).href)
          : delugeConfig(options(store)).endpoint
    return { kind, label: DOWNLOADER_LABELS[kind], endpoint }
  } catch {
    return null
  }
}
export function downloaderStatus(store: Store): DownloaderStatus {
  const kind = selectedDownloader(options(store))
  return {
    backend: kind,
    label: kind ? DOWNLOADER_LABELS[kind] : 'Unsupported downloader selection',
    ready: !!currentDownloader(store),
  }
}

// ---------------------------------------------------------------- per-job binding

/**
 * Each job is bound to the backend and endpoint that received (or adopted) its
 * payload. Rows created before downloader selection existed were all dispatched to
 * qBittorrent; they read as a legacy qBittorrent binding and are pinned to the
 * qBittorrent endpoint the first time it verifies their full hash.
 */
const bindingTable = (name: string, guard = 'IF NOT EXISTS') => `
  CREATE TABLE ${guard} ${name} (
    job_id TEXT PRIMARY KEY REFERENCES download_jobs(id),
    backend TEXT NOT NULL CHECK (backend IN ('qbittorrent','transmission','deluge')),
    endpoint TEXT CHECK (endpoint IS NULL OR (length(endpoint)=32 AND endpoint NOT GLOB '*[^0-9a-f]*')),
    origin TEXT NOT NULL DEFAULT 'dispatch' CHECK (origin IN ('dispatch','legacy')),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`
export const DOWNLOADER_BINDING_SCHEMA = bindingTable('acquisition_downloader_bindings')
const BINDING_COLUMNS = 'job_id,backend,endpoint,origin,updated_at'
const bindingSql = (store: Store) =>
  store.one(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='acquisition_downloader_bindings'",
  )?.sql as string | undefined
/** The table predates Deluge: its backend CHECK cannot accept 'deluge'. */
const needsMigration = (sql: string | undefined) => !!sql && !/'deluge'/.test(sql)
/**
 * Rebuild a pre-Deluge binding table with the extended backend CHECK (SQLite cannot
 * alter a CHECK). Every row keeps its rowid, job, backend, endpoint, origin and
 * timestamp; indexes and triggers on the table are recreated. The rebuild is one
 * write transaction (a savepoint when the caller already holds one), re-checked
 * under the write lock so concurrent connections migrate once, and rolled back
 * entirely on any failure.
 */
export function migrateDownloaderBindingSchema(store: Store) {
  const nested = store.db.isTransaction
  const foreignKeys = !nested && Number(store.one('PRAGMA foreign_keys')?.foreign_keys) === 1
  // SQLite's documented table rebuild: foreign keys off outside the transaction.
  if (foreignKeys) store.db.exec('PRAGMA foreign_keys=OFF')
  try {
    store.db.exec(nested ? 'SAVEPOINT lantern_binding_schema' : 'BEGIN IMMEDIATE')
    try {
      const sql = bindingSql(store)
      if (needsMigration(sql)) {
        const extras = store.all(
          "SELECT sql FROM sqlite_master WHERE tbl_name='acquisition_downloader_bindings' AND type IN ('index','trigger') AND sql IS NOT NULL",
        )
        const before = Number(
          store.one('SELECT COUNT(*) n FROM acquisition_downloader_bindings')!.n,
        )
        // Pre-existing reference problems are carried over unchanged, never added.
        const broken = store.all('PRAGMA foreign_key_check(acquisition_downloader_bindings)').length
        // Never reuse a pre-existing scratch table: its presence aborts the migration.
        store.db.exec(bindingTable('acquisition_downloader_bindings_migrating', ''))
        store.run(
          `INSERT INTO acquisition_downloader_bindings_migrating (rowid,${BINDING_COLUMNS}) SELECT rowid,${BINDING_COLUMNS} FROM acquisition_downloader_bindings`,
        )
        store.db.exec('DROP TABLE acquisition_downloader_bindings')
        store.db.exec(
          'ALTER TABLE acquisition_downloader_bindings_migrating RENAME TO acquisition_downloader_bindings',
        )
        for (const extra of extras) store.db.exec(extra.sql)
        if (
          Number(store.one('SELECT COUNT(*) n FROM acquisition_downloader_bindings')!.n) !==
            before ||
          store.all('PRAGMA foreign_key_check(acquisition_downloader_bindings)').length !== broken
        )
          throw new Error('The downloader binding migration did not preserve every row.')
      } else if (!sql) store.db.exec(DOWNLOADER_BINDING_SCHEMA)
      store.db.exec(nested ? 'RELEASE lantern_binding_schema' : 'COMMIT')
    } catch (error) {
      store.db.exec(
        nested ? 'ROLLBACK TO lantern_binding_schema; RELEASE lantern_binding_schema' : 'ROLLBACK',
      )
      throw error
    }
  } finally {
    if (foreignKeys) store.db.exec('PRAGMA foreign_keys=ON')
  }
}
const ready = new WeakSet<Store>()
export function ensureDownloaderBindingSchema(store: Store) {
  if (ready.has(store)) return
  const sql = bindingSql(store)
  if (needsMigration(sql)) migrateDownloaderBindingSchema(store)
  else if (!sql) store.db.exec(DOWNLOADER_BINDING_SCHEMA)
  // A caller's rollback may undo either migration or creation. Only memoize
  // a committed schema; startup runs this outside any transaction.
  if (!store.db.isTransaction) ready.add(store)
}
export function jobBinding(store: Store, job: Row) {
  ensureDownloaderBindingSchema(store)
  const row = store.one('SELECT * FROM acquisition_downloader_bindings WHERE job_id=?', job.id)
  return row
    ? {
        backend: row.backend as DownloaderKind,
        endpoint: row.endpoint as string | null,
        legacy: row.origin === 'legacy',
        recorded: true,
      }
    : { backend: 'qbittorrent' as const, endpoint: null, legacy: true, recorded: false }
}
type Current = { kind: DownloaderKind; endpoint: string }
export function bindingState(
  store: Store,
  job: Row,
  current: Current | null = currentDownloader(store),
) {
  if (!current) return 'unconfigured' as const
  const bound = jobBinding(store, job)
  return bound.backend === current.kind && (bound.endpoint ?? current.endpoint) === current.endpoint
    ? ('current' as const)
    : ('changed' as const)
}
export const BINDING_CHANGED = 'This download is bound to a different downloader configuration'
export function bindingMessage(store: Store, job: Row) {
  const bound = jobBinding(store, job)
  return `${BINDING_CHANGED} (${DOWNLOADER_LABELS[bound.backend]}). It is not reconciled, imported or resubmitted on the current downloader; restore that configuration to continue.`
}
/** Fail closed unless the job belongs to the configured backend and endpoint. */
export function requireBinding(
  store: Store,
  job: Row,
  current: Current | null = currentDownloader(store),
) {
  const state = bindingState(store, job, current)
  if (state === 'unconfigured') fail(503, 'Complete the downloader configuration first.')
  if (state === 'changed') fail(409, bindingMessage(store, job))
}
/** Fail closed when the operator changed the downloader while a request was in flight. */
export function requireSameDownloader(store: Store, client: Current) {
  const current = currentDownloader(store)
  if (!current || current.kind !== client.kind || current.endpoint !== client.endpoint)
    fail(409, 'The downloader configuration changed during this request. Nothing was submitted.')
}
/** Record the backend that receives a dispatch. Callers check the existing binding first. */
export function bindJob(store: Store, jobId: string, current: Current) {
  ensureDownloaderBindingSchema(store)
  store.run(
    `INSERT INTO acquisition_downloader_bindings (job_id,backend,endpoint,origin) VALUES (?,?,?,'dispatch')
     ON CONFLICT(job_id) DO UPDATE SET backend=excluded.backend,endpoint=excluded.endpoint,origin='dispatch',updated_at=CURRENT_TIMESTAMP`,
    jobId,
    current.kind,
    current.endpoint,
  )
}
/** Pin a legacy qBittorrent row once that endpoint verified its full hash. */
export function pinLegacyBinding(store: Store, job: Row, current: Current) {
  const bound = jobBinding(store, job)
  if (bound.recorded || current.kind !== 'qbittorrent') return
  store.run(
    `INSERT OR IGNORE INTO acquisition_downloader_bindings (job_id,backend,endpoint,origin) VALUES (?,?,?,'legacy')`,
    job.id,
    current.kind,
    current.endpoint,
  )
}
export function jobDownloader(store: Store, job: Row): JobDownloader {
  const bound = jobBinding(store, job)
  return {
    backend: bound.backend,
    label: DOWNLOADER_LABELS[bound.backend],
    binding: bindingState(store, job),
    legacy: bound.legacy,
  }
}
