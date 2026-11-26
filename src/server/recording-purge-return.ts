/**
 * Reviewed return of staged recording media (docs/recording-purge-return.md).
 * When an incomplete removal moved media into private storage but removed
 * none of it, this explicit, reviewed action moves those exact inodes back with
 * the native no-clobber `move-v1` and returns the recordings to their exact
 * prior hidden state. It never recovers, plays, removes, copies or overwrites
 * anything and works with keeps and with removal off or paused.
 *
 * Order: unrestricted native administrator after the body; the archive's
 * exclusive `.owner` flock before any journal or projection read, held until
 * every helper and descriptor closed; the whole snapshot recomputed from the
 * filesystem and compared to the review; a positive lifecycle claim on every
 * recording whose fence rechecks every database fact; one short transaction
 * recording the immutable return; a fsynced per-return journal. Per bounded
 * batch: an atomic claim on the exact asset scopes, content and identity
 * verification, a fsynced intent, then per item a fresh guard, `move-v1` with
 * the lock inherited as fd 3 and a fsynced receipt. Only a proved complete
 * return (every required asset of every recording present) projects hidden.
 */
import { z } from 'zod'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  RECORDING_PURGE_RETURN_EXPLANATION,
  RECORDING_PURGE_RETURN_REVIEW_MS,
  recordingPurgeReturnReasonText,
  type RecordingPurgeReturn,
  type RecordingPurgeReturnAvailability,
  type RecordingPurgeReturnCounts,
  type RecordingPurgeReturnReason,
  type RecordingPurgeReturnReceipt,
  type RecordingPurgeReturnReview,
  type RecordingPurgeReturnState,
} from '../lib/recording-purge-return.ts'
import { RECORDING_PURGE_LIMITS as LIMITS } from '../lib/recording-purge.ts'
import { Store, HttpError, digest, fail, id, type Row } from './store.ts'
import { acquireMediaClaim, mediaClaimConflict, type MediaClaim } from './media-claims.ts'
import { archiveAssetScope, recordingMediaScope } from './archive-claims.ts'
import { recordingStorage } from './dvr-storage.ts'
import { RecordingArchiveLock } from './recording-archive-lock.ts'
import {
  ownHide,
  recordingLifecycleAdministrator,
  storageFingerprint,
  trimPending,
  type Fresh,
} from './recording-lifecycle.ts'
import {
  PurgeHelperError,
  PurgeLayoutError,
  ensurePurgeLayout,
  identitySchema,
  purgePaths,
  runPurgeHelper,
  type AssetIdentity,
  type PurgePaths,
} from './recording-purge-fs.ts'
import {
  ReturnJournal,
  observeReturnItem,
  publishedIdentity,
  readReturnJournal,
  verifyPublished,
  verifySlot,
  type ReturnJournalItem,
  type ReturnJournalState,
} from './recording-purge-return-fs.ts'
import {
  ensureRecordingPurgeSchema,
  recordingPurgeInternals as P,
  recordingPurgeSchemaExists,
} from './recording-purge.ts'

const TERMINAL = ['complete', 'partial', 'failed', 'cancelled', 'blocked']
const HEX32 = /^[a-f0-9]{32}$/
const HEX64 = /^[a-f0-9]{64}$/
const LEASE = 120000
const SCHEMA_VERSION = '1'
const BATCH = 64
type Outcome =
  'pending' | 'returned' | 'matching' | 'in-place' | 'staged' | 'in-use' | 'conflict' | 'unknown'
type Action = 'move' | 'matching' | 'in-place'
type PlanItem = {
  hash: string
  owner: string
  item: string
  identity: AssetIdentity
  action: Action
  /** Published identity bound by the review (matching and in-place), null for a move. */
  published: AssetIdentity | null
  bytes: number
}

// ---------------------------------------------------------------- schema

const has = (store: Store, name: string) =>
  !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
export const recordingPurgeReturnSchemaExists = (store: Store) =>
  has(store, 'recording_purge_return_progress')
const ready = new WeakSet<Store>()
const IMMUTABLE = [
  'recording_purge_returns',
  'recording_purge_return_recordings',
  'recording_purge_return_audit',
]
function schemaVersion(store: Store) {
  const version = store.one(
    "SELECT value FROM settings WHERE key='recording_purge_return_schema'",
  )?.value
  if (version !== undefined && version !== SCHEMA_VERSION)
    fail(
      503,
      'Recording return data was written by a different Lantern version. Nothing was changed.',
    )
}
/** Initialize outside other transactions; requires the removal schema first. */
export function ensureRecordingPurgeReturnSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction)
    fail(503, 'Recording return must be initialized before this transaction.')
  schemaVersion(store)
  ensureRecordingPurgeSchema(store)
  store.transaction(() => {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_purge_return_reviews (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, account_id TEXT NOT NULL,
      operation_id TEXT NOT NULL, snapshot TEXT NOT NULL, digest TEXT NOT NULL, note TEXT NOT NULL,
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, confirmed_at INTEGER, return_id TEXT
    );
    CREATE TABLE IF NOT EXISTS recording_purge_returns (
      id TEXT PRIMARY KEY, action TEXT NOT NULL CHECK(action IN ('return','adopted')),
      review_id TEXT NOT NULL, operation_id TEXT NOT NULL, chain TEXT NOT NULL,
      profile_id TEXT, account_id TEXT, note TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_purge_return_recordings (
      return_id TEXT NOT NULL REFERENCES recording_purge_returns(id), ordinal INTEGER NOT NULL,
      recording_id TEXT NOT NULL, purged_revision INTEGER, prior_state TEXT, prior_operation_id TEXT,
      PRIMARY KEY(return_id,recording_id)
    );
    CREATE TABLE IF NOT EXISTS recording_purge_return_items (
      return_id TEXT NOT NULL REFERENCES recording_purge_returns(id), ordinal INTEGER NOT NULL,
      hash TEXT NOT NULL, owner TEXT NOT NULL, item_id TEXT NOT NULL, identity TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('move','matching','in-place')), bytes INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('pending','returned','matching','in-place','staged','in-use','conflict','unknown')),
      updated_at INTEGER NOT NULL, PRIMARY KEY(return_id,owner,item_id)
    );
    CREATE TABLE IF NOT EXISTS recording_purge_return_progress (
      return_id TEXT PRIMARY KEY REFERENCES recording_purge_returns(id),
      state TEXT NOT NULL CHECK(state IN ('running','returned','not-returned','unknown','interrupted')),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS recording_purge_return_audit (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, return_id TEXT,
      recording_id TEXT, profile_id TEXT, account_id TEXT, detail TEXT
    );
    INSERT OR IGNORE INTO settings(key,value) VALUES ('recording_purge_return_schema','${SCHEMA_VERSION}');
  `)
    for (const table of IMMUTABLE)
      store.db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Recording return evidence is immutable.'); END;`)
  })
  ready.add(store)
}

/**
 * Restore contract, repeated inline in operations.ts so the offline CLI imports
 * no runtime module: unconfirmed return reviews are forgotten and running
 * returns become interrupted, with no byte action and no claim of a result.
 */
export const RECORDING_PURGE_RETURN_RESTORE_SQL = [
  'DELETE FROM recording_purge_return_reviews WHERE confirmed_at IS NULL',
  "UPDATE recording_purge_return_progress SET state='interrupted',updated_at=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE state='running'",
]

const now = () => Date.now()
const administrator = (store: Store, fresh: Fresh) => recordingLifecycleAdministrator(store, fresh)
const confirmSchema = z
  .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), acknowledge: z.literal(true) })
  .strict()
const previewSchema = z
  .object({ operationId: z.string().regex(HEX32), note: z.string().max(LIMITS.note).optional() })
  .strict()
const parse = <T>(schema: z.ZodType<T>, value: unknown) => {
  const result = schema.safeParse(value)
  return result.success ? result.data : fail(400, 'Check the recording return fields.')
}
const refusal = (reasons: RecordingPurgeReturnReason[]) =>
  `This media cannot be returned now. ${[...new Set(reasons)].map((r) => recordingPurgeReturnReasonText[r]).join(' ')} Nothing was changed.`
class Refused extends Error {
  readonly reasons: RecordingPurgeReturnReason[]
  constructor(reasons: RecordingPurgeReturnReason[]) {
    super(refusal(reasons))
    this.reasons = reasons
  }
}
const refuse = (reasons: RecordingPurgeReturnReason[]): never => {
  throw new Refused(reasons)
}
const asHttp = <T>(work: () => T): T => {
  try {
    return work()
  } catch (error) {
    if (error instanceof Refused) fail(409, error.message)
    throw error
  }
}
const asHttpAsync = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Refused) fail(409, error.message)
    throw error
  }
}

// --------------------------------------------------------- chain facts

/** The root and every continuation linked to it (bounded). */
function chainOf(store: Store, root: string) {
  const out: Row[] = []
  const queue = [root]
  while (queue.length && out.length <= 64) {
    const next = queue.shift()!
    const row = P.operationRow(store, next)
    if (!row) continue
    out.push(row)
    for (const later of store.all(
      'SELECT id FROM recording_purge_operations WHERE from_operation_id=? ORDER BY created_at,id',
      next,
    ))
      queue.push(later.id)
  }
  if (out.length > 64) fail(503, 'This removal has too many continuations to review here.')
  return out
}
const progressOf = (store: Store, operation: string) =>
  (store.one('SELECT state FROM recording_purge_progress WHERE operation_id=?', operation)?.state ??
    'interrupted') as string
const returnsOf = (store: Store, root: string) =>
  recordingPurgeReturnSchemaExists(store)
    ? store.all(
        `SELECT r.id,p.state FROM recording_purge_returns r JOIN recording_purge_return_progress p ON p.return_id=r.id
         WHERE r.operation_id=? ORDER BY r.created_at,r.id`,
        root,
      )
    : []
/** A reviewed or adopted return touched this chain: continuation would act on returned bytes. */
export function recordingPurgeReturnTouched(store: Store, root: string) {
  return returnsOf(store, root).length > 0
}
const parseIdentity = (value: unknown): AssetIdentity | null => {
  if (typeof value !== 'string') return null
  try {
    const parsed = identitySchema.safeParse(JSON.parse(value))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

type Facts = {
  root: string
  archive: string
  storage: string
  chain: [string, string][]
  rows: string
  recordings: {
    id: string
    title: string
    revision: number
    operationId: string
    prior: { state: string; operation: string | null }
    source: string
  }[]
  required: string[]
  items: { hash: string; owner: string; item: string; identity: AssetIdentity }[]
}
/**
 * Synchronous database facts of a chain. Throws Refused with every safe reason.
 * `claims` also checks conflicting recording owners (off inside our own claim).
 */
function chainFacts(store: Store, rootId: string, claims: boolean): Facts {
  const reasons: RecordingPurgeReturnReason[] = []
  if (!store.options.recordingsRoot) reasons.push('storage-unconfigured')
  if (P.reconcileReasons(store).length) reasons.push('reconcile-required')
  const root = P.operationRow(store, rootId)
  if (!root) refuse(['not-purged'])
  if (root!.from_operation_id) refuse(['not-purged'])
  const chain = chainOf(store, rootId)
  const local = P.localRuns(store)
  const states = chain.map((op): [string, string] => [op.id, progressOf(store, op.id)])
  if (states.some(([op, state]) => ['running', 'interrupted'].includes(state) || local.has(op)))
    reasons.push('running')
  if (
    returnsOf(store, rootId).some(
      (r) => ['running', 'interrupted'].includes(r.state) || local.has(r.id),
    )
  )
    reasons.push('running')
  const rows: Row[] = []
  for (const op of chain)
    rows.push(
      ...store.all(
        'SELECT * FROM recording_purge_assets WHERE operation_id=? ORDER BY ordinal',
        op.id,
      ),
    )
  if (rows.some((r) => r.outcome === 'removed')) reasons.push('removed')
  if (rows.some((r) => ['unknown', 'missing', 'pending'].includes(r.outcome)))
    reasons.push('unconfirmed')
  const recordings: Facts['recordings'] = []
  const required = new Set<string>()
  const members = store.all(
    'SELECT * FROM recording_purge_operation_items WHERE operation_id=? ORDER BY ordinal',
    rootId,
  )
  if (!members.length) reasons.push('not-purged')
  for (const item of members) {
    const r = store.one('SELECT * FROM dvr_recordings WHERE id=?', item.recording_id)
    if (!r) {
      reasons.push('not-purged')
      continue
    }
    const m = P.media(store, r.id)
    if (m.state !== 'purged' || m.operationId !== rootId) reasons.push('not-purged')
    if (!TERMINAL.includes(r.state) || r.lease_owner) reasons.push('not-finished')
    if (trimPending(store, r.id)) reasons.push('trim-pending')
    if (claims && mediaClaimConflict(store, 'lifecycle', [recordingMediaScope(r.id)]))
      reasons.push('in-use')
    if (
      !(item.prior_state === 'hidden' && ownHide(store, item.prior_operation_id)) &&
      !(root!.action === 'adopted' && item.prior_state === 'available')
    )
      reasons.push('no-prior-hide')
    const fragments = store.all(
      'SELECT f.asset,f.init_asset,f.key_asset FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      r.id,
    )
    const empty = store.one(
      'SELECT t.id FROM dvr_tracks t WHERE t.recording_id=? AND NOT EXISTS (SELECT 1 FROM dvr_fragments f WHERE f.track_id=t.id) LIMIT 1',
      r.id,
    )
    if (!r.master || !fragments.length || empty) reasons.push('incomplete')
    for (const f of fragments)
      for (const hash of [f.asset, f.init_asset, f.key_asset])
        if (hash === null) continue
        else if (typeof hash !== 'string' || !HEX64.test(hash)) reasons.push('incomplete')
        else required.add(hash)
    const fragmentStats = store.one(
      'SELECT COUNT(*) n,MAX(f.rowid) last FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      r.id,
    )!
    recordings.push({
      id: r.id,
      title: String(r.title),
      revision: m.revision,
      operationId: m.operationId ?? '',
      prior: { state: item.prior_state, operation: item.prior_operation_id ?? null },
      source: digest(
        JSON.stringify([
          r.profile_id,
          r.channel_id,
          r.state,
          r.ends_at,
          r.lease_owner ?? null,
          r.master ?? null,
          fragmentStats.n,
          fragmentStats.last,
        ]),
      ),
    })
  }
  if (reasons.length) refuse(reasons)
  // Every private copy this chain recorded. Equal hashes remain distinct
  // physical items: returning one must never consume or hide another copy.
  const items = new Map<string, Facts['items'][number]>()
  for (const r of rows) {
    if (!r.owner || !r.item_id) continue
    const identity = parseIdentity(r.identity)
    if (!identity || !HEX32.test(r.owner) || !HEX32.test(r.item_id)) refuse(['unconfirmed'])
    const key = `${r.owner}/${r.item_id}`
    const known = items.get(key)
    if (
      known &&
      (known.hash !== r.hash || JSON.stringify(known.identity) !== JSON.stringify(identity))
    )
      refuse(['unconfirmed'])
    items.set(key, { hash: r.hash, owner: r.owner, item: r.item_id, identity: identity! })
  }
  return {
    root: rootId,
    archive: P.archiveIdentity(store),
    storage: storageFingerprint(store),
    chain: states,
    rows: digest(
      JSON.stringify(
        rows.map((r) => [
          r.operation_id,
          r.ordinal,
          r.hash,
          r.outcome,
          r.owner,
          r.item_id,
          r.identity,
        ]),
      ),
    ),
    recordings,
    required: [...required].sort(),
    items: [...items.values()].sort((a, b) =>
      `${a.hash}/${a.owner}/${a.item}`.localeCompare(`${b.hash}/${b.owner}/${b.item}`),
    ),
  }
}
const factsDigest = (f: Facts) => digest(JSON.stringify(f))

type Snapshot = {
  kind: 'return'
  root: string
  facts: string
  recordings: { id: string; title: string }[]
  plan: PlanItem[]
  present: string
  required: number
  /** A live return must create a fresh recoverable hide, never invent an old one. */
  rehideAfterRestore?: true
}
/**
 * Under the exclusive archive lock: the exact plan from the filesystem.
 * `verify` reads content (review and batches); otherwise metadata only, so any
 * change of identity makes the confirmation differ from its review.
 */
async function snapshotOf(
  store: Store,
  paths: PurgePaths,
  root: string,
  verify: boolean,
): Promise<Snapshot> {
  const facts = chainFacts(store, root, true)
  const plan: PlanItem[] = []
  const covered = new Set<string>()
  const primaryMoves = new Map<string, AssetIdentity>()
  for (const [n, item] of facts.items.entries()) {
    if (n % 64 === 63) await new Promise((r) => setImmediate(r))
    const observed = await observeReturnItem(paths, item)
    if (observed === 'unknown') refuse(['unconfirmed'])
    const slot =
      observed === 'returned'
        ? null
        : await lstat(join(paths.items, item.owner, item.item, 'main'), { bigint: true })
    const bytes = slot ? Number(slot.blocks * 512n) : 0
    if (observed !== 'returned') {
      if (verify && (await verifySlot(paths, item)).state !== 'ok') refuse(['unconfirmed'])
    }
    let action: Action, published: AssetIdentity | null
    if (observed === 'returned') {
      action = 'in-place'
      published = item.identity
    } else if (observed === 'staged') {
      const primary = primaryMoves.get(item.hash)
      // The first verified copy supplies the absent published name. Further
      // copies stay private and must match that exact prospective inode after
      // the first move succeeds; they are never moved over it or removed.
      action = primary ? 'matching' : 'move'
      published = primary ?? null
      if (!primary) primaryMoves.set(item.hash, item.identity)
    } else {
      const current = await publishedIdentity(paths, item.hash)
      if (!current || current === 'foreign') refuse(['conflict'])
      if (
        verify &&
        (await verifyPublished(paths, item.hash, current as AssetIdentity)).state !== 'ok'
      )
        refuse(['conflict'])
      action = 'matching'
      published = current as AssetIdentity
    }
    covered.add(item.hash)
    plan.push({ ...item, action, published, bytes })
  }
  const present: [string, AssetIdentity][] = []
  for (const [n, hash] of facts.required.entries()) {
    if (n % 128 === 127) await new Promise((r) => setImmediate(r))
    if (covered.has(hash)) continue
    const current = await publishedIdentity(paths, hash)
    if (!current || current === 'foreign') refuse(['incomplete'])
    present.push([hash, current as AssetIdentity])
  }
  return {
    kind: 'return',
    root,
    facts: factsDigest(facts),
    recordings: facts.recordings.map((r) => ({ id: r.id, title: r.title })),
    plan,
    present: digest(JSON.stringify(present)),
    required: facts.required.length,
    ...(facts.recordings.some((r) => r.prior.state === 'available')
      ? { rehideAfterRestore: true as const }
      : {}),
  }
}
/** Metadata-only completeness of every required asset of these recordings, under the lock. */
async function requiredComplete(store: Store, paths: PurgePaths, recordings: string[]) {
  for (const recording of recordings) {
    const fragments = store.all(
      'SELECT f.asset,f.init_asset,f.key_asset FROM dvr_fragments f JOIN dvr_tracks t ON t.id=f.track_id WHERE t.recording_id=?',
      recording,
    )
    if (!fragments.length) return false
    const hashes = new Set<string>()
    for (const f of fragments)
      for (const hash of [f.asset, f.init_asset, f.key_asset])
        if (hash === null) continue
        else if (typeof hash !== 'string' || !HEX64.test(hash)) return false
        else hashes.add(hash)
    let n = 0
    for (const hash of hashes) {
      if (++n % 128 === 0) await new Promise((r) => setImmediate(r))
      const current = await publishedIdentity(paths, hash)
      if (!current || current === 'foreign') return false
    }
  }
  return true
}

// ------------------------------------------------------------- DTOs

function returnDto(store: Store, row: Row): RecordingPurgeReturn {
  const state = (store.one(
    'SELECT state FROM recording_purge_return_progress WHERE return_id=?',
    row.id,
  )?.state ?? 'interrupted') as RecordingPurgeReturnState
  const counts: RecordingPurgeReturnCounts = {
    items: 0,
    returned: 0,
    matching: 0,
    inPlace: 0,
    staged: 0,
    inUse: 0,
    conflict: 0,
    unknown: 0,
    stillPrivate: 0,
    privateBytes: 0,
  }
  for (const a of store.all(
    'SELECT outcome,bytes FROM recording_purge_return_items WHERE return_id=?',
    row.id,
  )) {
    counts.items++
    const o = a.outcome as Outcome
    if (o === 'returned') counts.returned++
    else if (o === 'in-place') counts.inPlace++
    else {
      if (o === 'matching') counts.matching++
      else if (o === 'staged' || o === 'pending') counts.staged++
      else if (o === 'in-use') counts.inUse++
      else if (o === 'conflict') counts.conflict++
      else counts.unknown++
      counts.stillPrivate++
      counts.privateBytes += a.bytes
    }
  }
  return {
    id: row.id,
    operationId: row.operation_id,
    createdAt: row.created_at,
    note: row.note,
    state,
    active: P.localRuns(store).has(row.id),
    recordings: store
      .all(
        'SELECT i.recording_id,r.title FROM recording_purge_return_recordings i LEFT JOIN dvr_recordings r ON r.id=i.recording_id WHERE i.return_id=? ORDER BY i.ordinal',
        row.id,
      )
      .map((i) => ({
        recordingId: i.recording_id,
        title: i.title == null ? 'Unknown recording' : String(i.title),
        current: i.title == null ? ('purged' as const) : P.media(store, i.recording_id).state,
      })),
    counts,
  }
}
const returnRow = (store: Store, value: string) =>
  store.one('SELECT * FROM recording_purge_returns WHERE id=?', value)
function receipt(store: Store, value: string, replayed: boolean): RecordingPurgeReturnReceipt {
  const row = returnRow(store, value) ?? fail(503, 'This receipt is unavailable.')
  return { return: returnDto(store, row), replayed }
}
export function recordingPurgeReturn(store: Store, fresh: Fresh, value: string) {
  administrator(store, fresh)
  if (!HEX32.test(value) || !recordingPurgeReturnSchemaExists(store))
    fail(404, 'This return is unavailable.')
  const row = returnRow(store, value) ?? fail(404, 'This return is unavailable.')
  const dto = returnDto(store, row)
  administrator(store, fresh)
  return dto
}
/** Advisory offer on the recording page, from database facts only. */
export function recordingPurgeReturnAvailability(
  store: Store,
  recording: string,
): RecordingPurgeReturnAvailability | null {
  if (!recordingPurgeSchemaExists(store)) return null
  const latestRow = recordingPurgeReturnSchemaExists(store)
    ? store.one(
        `SELECT r.* FROM recording_purge_returns r JOIN recording_purge_return_recordings i ON i.return_id=r.id
         WHERE i.recording_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT 1`,
        recording,
      )
    : null
  const latest = latestRow ? returnDto(store, latestRow) : null
  const m = P.media(store, recording)
  if (m.state !== 'purged' || !m.operationId)
    return { canReview: false, reasons: ['not-purged'], latest }
  let reasons: RecordingPurgeReturnReason[] = []
  try {
    chainFacts(store, m.operationId, true)
  } catch (error) {
    if (error instanceof Refused) reasons = [...new Set(error.reasons)]
    else if (error instanceof HttpError) reasons = ['unconfirmed']
    else throw error
  }
  return { canReview: !reasons.length, reasons, latest }
}

// --------------------------------------------------------------- review

function reviewDto(row: Row): RecordingPurgeReturnReview {
  const s = JSON.parse(row.snapshot) as Snapshot
  return {
    id: row.id,
    operationId: row.operation_id,
    digest: row.digest,
    expiresAt: row.expires_at,
    items: s.recordings.map((r) => ({ recordingId: r.id, title: r.title })),
    counts: {
      move: s.plan.filter((p) => p.action === 'move').length,
      matching: s.plan.filter((p) => p.action === 'matching').length,
      inPlace: s.plan.filter((p) => p.action === 'in-place').length,
      required: s.required,
    },
    note: row.note,
    explanation: s.rehideAfterRestore
      ? 'This backup predates the earlier hide. Put the intact kept media back unchanged, then leave the recordings hidden under this review. Recover them separately to play them. No media is removed, copied or overwritten, and removal settings stay as they are.'
      : RECORDING_PURGE_RETURN_EXPLANATION,
  }
}
function pendingReviews(store: Store, profile: string, at: number) {
  store.run(
    'DELETE FROM recording_purge_return_reviews WHERE confirmed_at IS NULL AND expires_at<=?',
    at,
  )
  const n = store.one(
    'SELECT COUNT(*) n FROM recording_purge_return_reviews WHERE profile_id=? AND confirmed_at IS NULL',
    profile,
  )!.n
  if (n >= LIMITS.previewsPerProfile)
    fail(429, 'Finish or wait for an existing return review before creating another.')
}

export async function previewRecordingPurgeReturn(
  store: Store,
  fresh: Fresh,
  input: unknown,
): Promise<RecordingPurgeReturnReview> {
  administrator(store, fresh)
  const value = parse(previewSchema, input)
  if (!recordingPurgeSchemaExists(store) || !P.operationRow(store, value.operationId))
    fail(404, 'This operation is unavailable.')
  ensureRecordingPurgeReturnSchema(store)
  const note = (value.note ?? '').trim()
  // Database facts first: a refusal never takes the archive lock.
  asHttp(() => chainFacts(store, value.operationId, true))
  const storage = recordingStorage(store)
  await storage.usage()
  const paths = purgePaths(storage.root)
  const lock = P.lockArchive(store)
  let snapshot: Snapshot
  try {
    await P.assertJournalKnown(store, paths)
    snapshot = await asHttpAsync(() => snapshotOf(store, paths, value.operationId, true))
  } catch (error) {
    if (error instanceof PurgeLayoutError) fail(503, error.message)
    throw error
  } finally {
    lock.close()
  }
  administrator(store, fresh)
  return store.transaction(() => {
    const actor = administrator(store, fresh),
      at = now()
    const facts = asHttp(() => chainFacts(store, value.operationId, true))
    if (factsDigest(facts) !== snapshot.facts)
      fail(
        409,
        'This removal or its recordings changed while the review was prepared. Review again.',
      )
    pendingReviews(store, actor.id, at)
    const key = id(),
      serial = JSON.stringify(snapshot)
    store.run(
      'INSERT INTO recording_purge_return_reviews VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.operationId,
      serial,
      digest(
        JSON.stringify({
          key,
          action: 'return',
          actor: actor.id,
          account: actor.accountId,
          root: value.operationId,
          snapshot: serial,
          note,
          at,
        }),
      ),
      note,
      at,
      at + RECORDING_PURGE_RETURN_REVIEW_MS,
      null,
      null,
    )
    return reviewDto(store.one('SELECT * FROM recording_purge_return_reviews WHERE id=?', key)!)
  })
}

// --------------------------------------------------------------- confirm

class Replay extends Error {
  readonly value: string
  constructor(value: string) {
    super('replay')
    this.value = value
  }
}
class Stop extends Error {}
function loadReview(store: Store, fresh: Fresh, reviewId: string, digestValue: string) {
  const actor = administrator(store, fresh)
  const review =
    store.one(
      'SELECT * FROM recording_purge_return_reviews WHERE id=? AND profile_id=? AND account_id=?',
      reviewId,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is unavailable.')
  if (review.digest !== digestValue)
    fail(409, 'This review changed. Review the current state again.')
  return { actor, review }
}
function audit(
  store: Store,
  kind: string,
  value: string | null,
  recording: string | null,
  actor: { id: string | null; accountId: string | null },
  detail: string | null = null,
) {
  store.run(
    'INSERT INTO recording_purge_return_audit VALUES (?,?,?,?,?,?,?,?)',
    id(),
    now(),
    kind,
    value,
    recording,
    actor.id,
    actor.accountId,
    detail,
  )
}

export async function confirmRecordingPurgeReturn(
  store: Store,
  fresh: Fresh,
  reviewId: string,
  input: unknown,
): Promise<RecordingPurgeReturnReceipt> {
  administrator(store, fresh)
  const value = parse(confirmSchema, input)
  if (!recordingPurgeReturnSchemaExists(store)) fail(404, 'This review is unavailable.')
  ensureRecordingPurgeReturnSchema(store)
  const first = loadReview(store, fresh, reviewId, value.digest).review
  if (first.confirmed_at !== null) return receipt(store, first.return_id, true)
  const reviewed = JSON.parse(first.snapshot) as Snapshot
  const storage = recordingStorage(store)
  await storage.usage()
  const paths = purgePaths(storage.root)
  const returnId = id()
  let lock: RecordingArchiveLock | undefined, claim: MediaClaim | undefined
  /** Fresh rights, expiry, the lock and every database fact; synchronous. */
  const fence = (claimed: boolean) => {
    const { actor, review } = loadReview(store, fresh, reviewId, value.digest)
    if (review.confirmed_at !== null) throw new Replay(review.return_id)
    if (review.expires_at <= now()) fail(409, 'This review expired. Review again.')
    lock!.check()
    const facts = asHttp(() => chainFacts(store, reviewed.root, !claimed))
    if (factsDigest(facts) !== reviewed.facts)
      fail(409, 'This removal, its recordings or their media changed. Review again.')
    return { actor, facts }
  }
  let settleLocal!: () => void
  P.localRuns(store).set(returnId, new Promise<void>((r) => (settleLocal = r)))
  const forget = () => {
    P.localRuns(store).delete(returnId)
    settleLocal()
  }
  const replayAfter = (error: unknown) => {
    if (error instanceof Replay) return receipt(store, error.value, true)
    const latest = store.one(
      'SELECT confirmed_at,return_id FROM recording_purge_return_reviews WHERE id=?',
      reviewId,
    )
    if (latest?.confirmed_at != null && error instanceof HttpError && error.status === 409) {
      loadReview(store, fresh, reviewId, value.digest)
      return receipt(store, latest.return_id, true)
    }
    return null
  }
  let facts: Facts
  try {
    // Exclusive archive ownership before any journal or projection read.
    lock = P.lockArchive(store)
    await P.assertJournalKnown(store, paths)
    const current = await asHttpAsync(() => snapshotOf(store, paths, reviewed.root, false))
    administrator(store, fresh)
    if (JSON.stringify(current) !== JSON.stringify(reviewed)) {
      fence(false)
      fail(409, 'The kept media or its place in the archive changed. Review again.')
    }
    facts = fence(false).facts
    claim = acquireMediaClaim(
      store,
      'lifecycle',
      facts.recordings.map((r) => recordingMediaScope(r.id)),
      LEASE,
      { beforeAcquire: () => void fence(false), acquired: P.claimEvidence(store, returnId) },
    )
  } catch (error) {
    claim?.release()
    lock?.close()
    forget()
    if (error instanceof PurgeLayoutError) fail(503, error.message)
    const replayed = replayAfter(error)
    if (replayed) return replayed
    throw error
  }
  try {
    store.transaction(() => {
      claim!.check()
      const { actor, facts: current } = fence(true)
      const at = now()
      store.run(
        'INSERT INTO recording_purge_returns VALUES (?,?,?,?,?,?,?,?,?)',
        returnId,
        'return',
        reviewId,
        reviewed.root,
        JSON.stringify(current.chain.map(([op]) => op)),
        actor.id,
        actor.accountId,
        first.note,
        at,
      )
      store.run("INSERT INTO recording_purge_return_progress VALUES (?,'running',?)", returnId, at)
      current.recordings.forEach((r, ordinal) => {
        store.run(
          'INSERT INTO recording_purge_return_recordings VALUES (?,?,?,?,?,?)',
          returnId,
          ordinal,
          r.id,
          r.revision,
          r.prior.state,
          r.prior.operation,
        )
        audit(store, 'return-started', returnId, r.id, actor)
      })
      reviewed.plan.forEach((p, ordinal) =>
        store.run(
          'INSERT INTO recording_purge_return_items VALUES (?,?,?,?,?,?,?,?,?,?)',
          returnId,
          ordinal,
          p.hash,
          p.owner,
          p.item,
          JSON.stringify(p.identity),
          p.action,
          p.bytes,
          p.action === 'in-place' ? 'in-place' : 'pending',
          at,
        ),
      )
      store.run(
        'UPDATE recording_purge_return_reviews SET confirmed_at=?,return_id=? WHERE id=? AND confirmed_at IS NULL',
        at,
        returnId,
        reviewId,
      )
    })
  } catch (error) {
    claim!.release()
    lock!.close()
    forget()
    const replayed = replayAfter(error)
    if (replayed) return replayed
    throw error
  }
  const work = runReturn(store, fresh, {
    id: returnId,
    root: reviewed.root,
    chain: facts!.chain.map(([op]) => op),
    recordings: facts!.recordings.map((r) => r.id),
    plan: reviewed.plan,
    lock: lock!,
    claim: claim!,
    paths,
    actorId: first.profile_id as string,
  })
  P.localRuns(store).set(returnId, work)
  void work.finally(forget)
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work,
    new Promise<void>((r) => (timer = setTimeout(r, P.replyWaitMs(store)))),
  ])
  clearTimeout(timer)
  return receipt(store, returnId, false)
}

// --------------------------------------------------------------- effects

type Run = {
  id: string
  root: string
  chain: string[]
  recordings: string[]
  plan: PlanItem[]
  lock: RecordingArchiveLock
  claim: MediaClaim
  paths: PurgePaths
  actorId: string
}
const setOutcome = (store: Store, value: string, item: PlanItem, outcome: Outcome) =>
  store.transaction(() => {
    store.run(
      'UPDATE recording_purge_return_items SET outcome=?,updated_at=? WHERE return_id=? AND owner=? AND item_id=?',
      outcome,
      now(),
      value,
      item.owner,
      item.item,
    )
  })
/** Observation of one not-yet-settled item. Content is read only to tell equal bytes from a conflict. */
async function observedOutcome(paths: PurgePaths, item: PlanItem): Promise<Outcome> {
  const observed = await observeReturnItem(paths, item)
  if (observed === 'returned') return item.action === 'in-place' ? 'in-place' : 'returned'
  if (observed === 'staged') return 'staged'
  if (observed === 'unknown') return 'unknown'
  const verified = await verifyPublished(paths, item.hash, null)
  return verified.state === 'ok' ? 'matching' : 'conflict'
}

async function runReturn(store: Store, fresh: Fresh, run: Run) {
  const helper = P.helperPath(store)
  const signal = store.lifecycle.signal
  const claims = new Set<MediaClaim>()
  let journal: ReturnJournal | undefined
  let interrupted = false
  /** Fresh, synchronous authority and ownership before every effect. No I/O. */
  const guard = () => {
    if (store.closed) throw new Stop()
    try {
      const actor = administrator(store, fresh)
      if (actor.id !== run.actorId) throw new Stop()
      if (P.restoredMarker(store)) throw new Stop()
      run.claim.check()
      run.lock.check()
    } catch {
      throw new Stop()
    }
  }
  const yieldTurn = () => new Promise<void>((r) => setImmediate(r))
  const work = run.plan.filter((p) => p.action !== 'in-place')
  const primaryMoves = new Map(run.plan.filter((p) => p.action === 'move').map((p) => [p.hash, p]))
  try {
    let stopped = false
    try {
      guard()
      await ensurePurgeLayout(run.paths, P.archiveIdentity(store))
      await P.point(store, 'return-claimed', { operation: run.id })
      journal = await ReturnJournal.create(
        run.paths,
        P.archiveIdentity(store),
        run.id,
        {
          kind: 'begin',
          root: run.root,
          chain: run.chain,
          recordings: run.recordings,
        },
        new Set(run.plan.map((p) => p.hash)).size !== run.plan.length,
      )
      await P.point(store, 'return-journal', { operation: run.id })
    } catch (error) {
      stopped = true
      if (!(error instanceof Stop)) throw error
    }
    for (let start = 0, batch = 0; !stopped && start < work.length; start += BATCH, batch++) {
      await yieldTurn()
      const slice = work.slice(start, start + BATCH)
      const batchClaims: MediaClaim[] = []
      const retain = (claim: MediaClaim) => {
        claims.add(claim)
        batchClaims.push(claim)
      }
      try {
        guard()
        const owned = new Set<PlanItem>()
        try {
          retain(
            acquireMediaClaim(
              store,
              'lifecycle',
              [...new Set(slice.map((p) => p.hash))].map(archiveAssetScope),
              LEASE,
              { beforeAcquire: guard, acquired: P.claimEvidence(store, run.id) },
            ),
          )
          slice.forEach((p) => owned.add(p))
        } catch (error) {
          if (error instanceof Stop || !(error instanceof HttpError) || error.status !== 409)
            throw error
          for (const p of slice) {
            await yieldTurn()
            if ([...owned].some((other) => other.hash === p.hash)) {
              owned.add(p)
              continue
            }
            try {
              retain(
                acquireMediaClaim(store, 'lifecycle', [archiveAssetScope(p.hash)], LEASE, {
                  beforeAcquire: guard,
                  acquired: P.claimEvidence(store, run.id),
                }),
              )
              owned.add(p)
            } catch (e) {
              if (e instanceof Stop || !(e instanceof HttpError) || e.status !== 409) throw e
              setOutcome(store, run.id, p, 'in-use')
              stopped = true
            }
          }
        }
        if (stopped) throw new Stop()
        // Under that ownership: exact identity and content, and the published name.
        const plan: ReturnJournalItem[] = []
        for (const p of slice) {
          await yieldTurn()
          guard()
          const observed = await observeReturnItem(run.paths, p)
          let action: 'move' | 'matching' | null = null
          if (observed === 'staged' && p.action === 'move') {
            if ((await verifySlot(run.paths, p)).state === 'ok') action = 'move'
          } else if (observed === 'staged' && p.action === 'matching') {
            const primary = primaryMoves.get(p.hash)
            if (
              primary &&
              JSON.stringify(primary.identity) === JSON.stringify(p.published) &&
              (await verifySlot(run.paths, p)).state === 'ok' &&
              (await verifySlot(run.paths, primary)).state === 'ok'
            )
              action = 'matching'
          } else if (observed === 'occupied') {
            const expected = p.action === 'matching' ? p.published : null
            if ((await verifyPublished(run.paths, p.hash, expected)).state === 'ok')
              action = 'matching'
          }
          if (!action) {
            setOutcome(store, run.id, p, await observedOutcome(run.paths, p))
            throw new Stop()
          }
          plan.push({ hash: p.hash, owner: p.owner, item: p.item, identity: p.identity, action })
        }
        guard()
        await journal!.append({ kind: 'intent', batch, items: plan })
        await P.point(store, 'return-intent', { operation: run.id })
        for (const [n, j] of plan.entries()) {
          await yieldTurn()
          guard()
          const p = slice[n]
          if (j.action === 'matching') {
            // A duplicate may have awaited a primary move earlier in this
            // batch. Never claim matching until those bytes are published.
            if ((await verifyPublished(run.paths, p.hash, p.published)).state !== 'ok') {
              setOutcome(store, run.id, p, await observedOutcome(run.paths, p))
              throw new Stop()
            }
            setOutcome(store, run.id, p, 'matching')
            continue
          }
          const state = { receipt: false }
          let outcome: Outcome
          try {
            outcome = await moveBack(store, run, helper, signal, journal!, p, guard, state)
          } catch (error) {
            outcome = await observedOutcome(run.paths, p).catch(() => 'unknown' as const)
            setOutcome(store, run.id, p, outcome)
            throw error
          }
          setOutcome(store, run.id, p, outcome)
          if (outcome !== 'returned') throw new Stop()
        }
      } catch (error) {
        stopped = true
        if (!(error instanceof Stop)) throw error
      } finally {
        // Every helper and observation of this batch has closed.
        for (const claim of batchClaims) if (claim.release()) claims.delete(claim)
        recordingStorage(store).invalidateUsage()
      }
    }
  } catch {
    // Journal, helper or database failure: explicit reconciliation settles it.
    interrupted = true
  } finally {
    try {
      await journal?.close()
    } catch {
      interrupted = true
    }
    try {
      if (!store.closed) {
        if (interrupted)
          store.run(
            "UPDATE recording_purge_return_progress SET state='interrupted',updated_at=? WHERE return_id=? AND state='running'",
            now(),
            run.id,
          )
        else await settleReturn(store, run.paths, run.id, null)
      }
    } catch {
      try {
        if (!store.closed)
          store.run(
            "UPDATE recording_purge_return_progress SET state='interrupted',updated_at=? WHERE return_id=? AND state='running'",
            now(),
            run.id,
          )
      } catch {}
    }
    // Release only after every helper and descriptor closed. A failed release
    // leaves a protective row for reconciliation.
    for (const c of claims) c.release()
    run.claim.release()
    run.lock.close()
    recordingStorage(store).invalidateUsage()
  }
}

/** One item: native no-clobber rename of the exact private inode back to its published name. */
async function moveBack(
  store: Store,
  run: Run,
  helper: string,
  signal: AbortSignal,
  journal: ReturnJournal,
  p: PlanItem,
  guard: () => void,
  state: { receipt: boolean },
): Promise<Outcome> {
  const lifecycle = await lstat(run.paths.lifecycle, { bigint: true })
  const root = await lstat(run.paths.root, { bigint: true })
  const id6 = [p.identity.device, p.identity.inode, p.identity.size, p.identity.mtime, '1']
  let moved
  try {
    moved = await runPurgeHelper(
      'move',
      [
        run.paths.lifecycle,
        run.paths.root,
        `items/${p.owner}/${p.item}/main`,
        `assets/${p.hash}.bin`,
        String(lifecycle.dev),
        String(lifecycle.ino),
        String(root.dev),
        String(root.ino),
        ...id6,
      ],
      { helper, lock: run.lock, check: guard, signal },
    )
  } catch (error) {
    if (error instanceof PurgeHelperError && error.effect === 'not-started')
      return observedOutcome(run.paths, p)
    // Permission was sent but the report was not verified: observe, never retry.
    const observed = await observedOutcome(run.paths, p)
    return observed === 'returned' ? 'returned' : 'unknown'
  }
  if (moved.outcome === 'refused') return observedOutcome(run.paths, p)
  if (moved.outcome !== 'moved') {
    const observed = await observedOutcome(run.paths, p)
    return observed === 'returned' || observed === 'matching' || observed === 'conflict'
      ? observed
      : 'unknown'
  }
  await P.point(store, 'return-moved', { operation: run.id, hash: p.hash })
  await journal.append({ kind: 'receipt', hash: p.hash, item: p.item, result: 'returned' })
  state.receipt = true
  await P.point(store, 'return-receipt', { operation: run.id, hash: p.hash })
  return observedOutcome(run.paths, p)
}

/**
 * Settle one return under the exclusive archive lock: pending items from
 * observation, then, only when every item is returned, matching or in place
 * and every required asset is published, one transaction moves the recordings
 * from the exact purged projection to their recorded prior state.
 */
async function settleReturn(
  store: Store,
  paths: PurgePaths,
  value: string,
  actor: { id: string | null; accountId: string | null } | null,
) {
  const items = store.all(
    'SELECT * FROM recording_purge_return_items WHERE return_id=? ORDER BY ordinal',
    value,
  )
  const observed = new Map<string, Outcome>()
  for (const row of items)
    if (row.outcome === 'pending')
      observed.set(
        `${row.owner}/${row.item_id}`,
        await observedOutcome(paths, {
          hash: row.hash,
          owner: row.owner,
          item: row.item_id,
          identity: parseIdentity(row.identity)!,
          action: row.action,
          published: null,
          bytes: row.bytes,
        }).catch(() => 'unknown' as const),
      )
  const recordings = store
    .all(
      'SELECT recording_id FROM recording_purge_return_recordings WHERE return_id=? ORDER BY ordinal',
      value,
    )
    .map((r) => r.recording_id as string)
  const outcomes = items.map(
    (row) => observed.get(`${row.owner}/${row.item_id}`) ?? (row.outcome as Outcome),
  )
  const complete =
    outcomes.every((o) => ['returned', 'matching', 'in-place'].includes(o)) &&
    (await requiredComplete(store, paths, recordings))
  applySettlement(store, value, observed, complete, actor)
}
/** Synchronous; inside or outside a transaction. Applies only a proved complete return. */
function applySettlement(
  store: Store,
  value: string,
  observed: Map<string, Outcome>,
  complete: boolean,
  actor: { id: string | null; accountId: string | null } | null,
) {
  const apply = () => {
    const progress = store.one(
      'SELECT state FROM recording_purge_return_progress WHERE return_id=?',
      value,
    )
    if (!progress || !['running', 'interrupted'].includes(progress.state)) return
    for (const [key, outcome] of observed) {
      const [owner, item] = key.split('/')
      store.run(
        "UPDATE recording_purge_return_items SET outcome=?,updated_at=? WHERE return_id=? AND owner=? AND item_id=? AND outcome='pending'",
        outcome,
        now(),
        value,
        owner,
        item,
      )
    }
    const outcomes = store
      .all('SELECT outcome FROM recording_purge_return_items WHERE return_id=?', value)
      .map((r) => r.outcome as Outcome)
    const row = returnRow(store, value)!
    let state: RecordingPurgeReturnState = outcomes.includes('unknown')
      ? 'unknown'
      : complete
        ? 'returned'
        : 'not-returned'
    if (state === 'returned' && !project(store, value, row.operation_id)) state = 'not-returned'
    store.run(
      'UPDATE recording_purge_return_progress SET state=?,updated_at=? WHERE return_id=?',
      state,
      now(),
      value,
    )
    audit(store, 'return-settled', value, null, actor ?? { id: null, accountId: null }, state)
  }
  if (store.db.isTransaction) apply()
  else store.transaction(apply)
}
/**
 * All or nothing: every recording must still be purged by the root at the
 * revision this return recorded (or, for an adopted return, by the root at
 * all). Each returns to the root's recorded prior state; nothing else changes.
 */
function project(store: Store, value: string, root: string) {
  const members = store.all(
    'SELECT * FROM recording_purge_return_recordings WHERE return_id=? ORDER BY ordinal',
    value,
  )
  const plan: {
    recording: string
    state: 'hidden' | 'available'
    operation: string
    revision: number
    freshHide?: true
  }[] = []
  for (const m of members) {
    const current = store.one(
      'SELECT * FROM dvr_recording_media WHERE recording_id=?',
      m.recording_id,
    )
    if (!current || current.state !== 'purged' || current.operation_id !== root) {
      // A live return requires the exact purged projection it reviewed.
      if (m.purged_revision !== null) return false
      // Adoption: that root projected nothing for this recording; it stays as it is.
      continue
    }
    if (m.purged_revision !== null && current.revision !== m.purged_revision) return false
    const prior = store.one(
      'SELECT prior_state,prior_operation_id FROM recording_purge_operation_items WHERE operation_id=? AND recording_id=?',
      root,
      m.recording_id,
    )
    if (!prior) return false
    if (prior.prior_state === 'hidden' && ownHide(store, prior.prior_operation_id))
      plan.push({
        recording: m.recording_id,
        state: 'hidden',
        operation: prior.prior_operation_id,
        revision: current.revision,
      })
    else if (prior.prior_state === 'available' && m.purged_revision === null)
      // Adoption only: a restored database from before the hide returns to its own state.
      plan.push({
        recording: m.recording_id,
        state: 'available',
        operation: value,
        revision: current.revision,
      })
    else if (prior.prior_state === 'available' && P.operationRow(store, root)?.action === 'adopted')
      // The restored DB predates the old hide. This reviewed return creates a
      // NEW hide after completeness is proved; it never fabricates old history
      // or makes the media playable without the existing recovery review.
      plan.push({
        recording: m.recording_id,
        state: 'hidden',
        operation: value,
        revision: current.revision,
        freshHide: true,
      })
    else return false
  }
  const freshHidden = plan.filter((p) => p.freshHide)
  if (freshHidden.length) {
    const decision = returnRow(store, value)!
    store.run(
      'INSERT INTO recording_lifecycle_operations VALUES (?,?,?,?,?,?,?,?)',
      value,
      'hide',
      `return:${value}`,
      null,
      decision.profile_id,
      decision.account_id,
      'Kept media returned after a pre-hide backup restore; recover separately.',
      now(),
    )
    for (const [ordinal, p] of freshHidden.entries()) {
      store.run(
        'INSERT INTO recording_lifecycle_operation_items VALUES (?,?,?,?,?,?,?,?)',
        value,
        ordinal,
        p.recording,
        'purged',
        root,
        p.revision,
        'hidden',
        p.revision + 1,
      )
      store.run(
        'INSERT INTO recording_lifecycle_audit VALUES (?,?,?,?,?,?,?,?,?)',
        id(),
        now(),
        'returned-hidden',
        value,
        p.recording,
        decision.profile_id,
        decision.account_id,
        'hidden',
        p.revision + 1,
      )
    }
  }
  for (const p of plan) {
    const changed = store.run(
      "UPDATE dvr_recording_media SET state=?,operation_id=?,revision=?,updated_at=? WHERE recording_id=? AND state='purged' AND operation_id=? AND revision=?",
      p.state,
      p.operation,
      p.revision + 1,
      now(),
      p.recording,
      root,
      p.revision,
    ).changes
    if (changed !== 1) fail(409, 'A recording changed while its media was returned.')
  }
  return true
}

// -------------------------------------------------------- reconciliation

/** Returns running elsewhere or interrupted: the archive needs reconciliation. */
export function interruptedRecordingPurgeReturns(store: Store) {
  if (!recordingPurgeReturnSchemaExists(store)) return []
  const local = P.localRuns(store)
  return store
    .all(
      "SELECT return_id FROM recording_purge_return_progress WHERE state IN ('running','interrupted') ORDER BY return_id",
    )
    .map((r) => r.return_id as string)
    .filter((value) => !local.has(value))
}
export const knownRecordingPurgeReturn = (store: Store, value: string) =>
  recordingPurgeReturnSchemaExists(store) && !!returnRow(store, value)

export type ReturnReconcile = {
  settle: {
    id: string
    items: { owner: string; item: string; observed: Outcome }[]
    complete: boolean
  }[]
  adopt: {
    id: string
    root: string
    chain: string[]
    recordings: string[]
    items: (ReturnJournalItem & { observed: Outcome; bytes: number })[]
    complete: boolean
  }[]
}
/** Under the exclusive lock, read-only: interrupted returns and unknown return journals. */
export async function recordingPurgeReturnReconcileSnapshot(
  store: Store,
  paths: PurgePaths,
  journals: ReturnJournalState[],
): Promise<ReturnReconcile> {
  const settle: ReturnReconcile['settle'] = []
  for (const value of interruptedRecordingPurgeReturns(store)) {
    const items: ReturnReconcile['settle'][number]['items'] = []
    const rows = store.all(
      'SELECT * FROM recording_purge_return_items WHERE return_id=? ORDER BY ordinal',
      value,
    )
    for (const row of rows) {
      await new Promise((r) => setImmediate(r))
      if (row.outcome !== 'pending') continue
      items.push({
        owner: row.owner,
        item: row.item_id,
        observed: await observedOutcome(paths, {
          hash: row.hash,
          owner: row.owner,
          item: row.item_id,
          identity: parseIdentity(row.identity)!,
          action: row.action,
          published: null,
          bytes: row.bytes,
        }),
      })
    }
    const outcomes = rows.map(
      (row) =>
        items.find((i) => i.owner === row.owner && i.item === row.item_id)?.observed ??
        (row.outcome as Outcome),
    )
    const recordings = store
      .all(
        'SELECT recording_id FROM recording_purge_return_recordings WHERE return_id=? ORDER BY ordinal',
        value,
      )
      .map((r) => r.recording_id as string)
    settle.push({
      id: value,
      items,
      complete:
        outcomes.every((o) => ['returned', 'matching', 'in-place'].includes(o)) &&
        (await requiredComplete(store, paths, recordings)),
    })
  }
  const adopt: ReturnReconcile['adopt'] = []
  for (const journal of [...journals].sort(
    (a, b) => a.firstAt - b.firstAt || a.id.localeCompare(b.id),
  )) {
    if (knownRecordingPurgeReturn(store, journal.id)) continue
    const items: ReturnReconcile['adopt'][number]['items'] = []
    for (const item of journal.items.values()) {
      await new Promise((r) => setImmediate(r))
      const slot = await lstat(join(paths.items, item.owner, item.item, 'main'), {
        bigint: true,
      }).catch(() => null)
      items.push({
        ...item,
        bytes: slot ? Number(slot.blocks * 512n) : 0,
        observed: await observedOutcome(paths, { ...item, published: null, bytes: 0 }),
      })
    }
    const recordings = journal.begin.recordings.filter(
      (r) => !!store.one('SELECT 1 FROM dvr_recordings WHERE id=?', r),
    )
    adopt.push({
      id: journal.id,
      root: journal.begin.root,
      chain: journal.begin.chain,
      recordings: journal.begin.recordings,
      items,
      // Completeness is the observed archive: every required asset published.
      complete:
        recordings.length === journal.begin.recordings.length &&
        items.every((i) => ['returned', 'matching'].includes(i.observed)) &&
        (await requiredComplete(store, paths, recordings)),
    })
  }
  return { settle, adopt }
}
export const readRecordingPurgeReturnJournal = readReturnJournal

/** Inside the reconciliation transaction, after removal journals were adopted. */
export function applyRecordingPurgeReturnReconcile(
  store: Store,
  snapshot: ReturnReconcile,
  reviewId: string,
  actor: { id: string; accountId: string },
) {
  if (!snapshot.settle.length && !snapshot.adopt.length) return
  if (!recordingPurgeReturnSchemaExists(store))
    fail(503, 'Recording return data must be initialized first.')
  const at = now()
  for (const a of snapshot.adopt) {
    if (returnRow(store, a.id)) continue
    store.run(
      'INSERT INTO recording_purge_returns VALUES (?,?,?,?,?,?,?,?,?)',
      a.id,
      'adopted',
      reviewId,
      a.root,
      JSON.stringify(a.chain),
      actor.id,
      actor.accountId,
      'Recorded from the archive (return).',
      at,
    )
    store.run("INSERT INTO recording_purge_return_progress VALUES (?,'interrupted',?)", a.id, at)
    a.recordings.forEach((recording, ordinal) => {
      const prior = store.one(
        'SELECT prior_state,prior_operation_id FROM recording_purge_operation_items WHERE operation_id=? AND recording_id=?',
        a.root,
        recording,
      )
      store.run(
        'INSERT INTO recording_purge_return_recordings VALUES (?,?,?,?,?,?)',
        a.id,
        ordinal,
        recording,
        null,
        prior?.prior_state ?? null,
        prior?.prior_operation_id ?? null,
      )
      audit(store, 'return-adopted', a.id, recording, actor)
    })
    a.items.forEach((item, ordinal) =>
      store.run(
        'INSERT OR IGNORE INTO recording_purge_return_items VALUES (?,?,?,?,?,?,?,?,?,?)',
        a.id,
        ordinal,
        item.hash,
        item.owner,
        item.item,
        JSON.stringify(item.identity),
        item.action,
        item.bytes,
        item.observed,
        at,
      ),
    )
    applySettlement(store, a.id, new Map(), a.complete, actor)
  }
  for (const s of snapshot.settle)
    applySettlement(
      store,
      s.id,
      new Map(s.items.map((i) => [`${i.owner}/${i.item}`, i.observed])),
      s.complete,
      actor,
    )
}
export const recordingPurgeReturnFindings = (snapshot: ReturnReconcile | undefined) => {
  const findings: string[] = []
  for (const a of snapshot?.adopt ?? []) {
    const returned = a.items.filter((i) => i.observed === 'returned').length
    findings.push(
      a.complete
        ? `An earlier return this database does not know put back ${returned} media item${returned === 1 ? '' : 's'}; the recordings return to their earlier state.`
        : `An earlier return this database does not know is incomplete (${returned} media item${returned === 1 ? '' : 's'} put back); the recordings stay unavailable.`,
    )
  }
  for (const s of snapshot?.settle ?? [])
    findings.push(
      s.complete
        ? 'An interrupted return is complete; the recordings return to their earlier hidden state.'
        : 'An interrupted return is incomplete; the recordings stay unavailable and the rest stays private.',
    )
  return findings
}
