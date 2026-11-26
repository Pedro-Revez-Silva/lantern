/**
 * Exact durable owners for the reviewed orphan producer. Evidence is committed
 * in the claim acquisition transaction and is never rewritten or removed.
 * Expiry alone never retires a filesystem owner: settlement also takes the
 * original archive inode's exclusive lock, excluding surviving fd-3 helpers.
 * This module neither authorizes an action nor projects a journal outcome.
 */
import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { Store, fail, type Row } from './store.ts'
import {
  acquireMediaClaim,
  ensureMediaClaimSchema,
  RECORDING_ARCHIVE_SCOPE_ID,
  type MediaClaimReference,
} from './media-claims.ts'
import { RecordingArchiveLock } from './recording-archive-lock.ts'
import type { OrphanArchive } from './recording-orphan-filesystem.ts'
import { orphanItemSchema, readOrphanJournal } from './recording-orphan-journal.ts'
// Reviewed permanent removal of staged orphans (docs/recording-orphan-purge.md)
// uses this same exact owner registry with its own distinct journal format.
import { readOrphanPurgeJournal } from './recording-orphan-purge-journal.ts'
import { purgePaths, readPurgeStructure } from './recording-purge-fs.ts'
import type { OrphanMetadataOwner } from './recording-orphan-inventory.ts'

const HEX = /^[a-f0-9]{32}$/
const digits = z.string().regex(/^\d{1,20}$/)
const planSchema = z
  .object({
    archive: z.string().regex(HEX),
    operation: z.string().regex(HEX),
    action: z.enum(['stage', 'recover', 'purge']),
    from: z.string().regex(HEX).nullable(),
    items: z.array(orphanItemSchema).min(1).max(8),
  })
  .strict()
/** Stage/recover move plans and purge plans (items owned by `from`, like recovery). */
type OwnedPlan = z.infer<typeof planSchema>
type Binding = ReturnType<OrphanArchive['ownershipBinding']>
/** The held exclusive archive session of a staging/recovery or a removal. */
type HeldArchive = Pick<OrphanArchive, 'ownershipBinding' | 'close'>
const bindingSchema = z
  .object({
    root: z.string().min(1).max(4096),
    archive: z.string().regex(HEX),
    directoryDevice: digits,
    directoryInode: digits,
    markerDevice: digits,
    markerInode: digits,
  })
  .strict()
const lost = () => fail(409, 'Orphan media protection changed or expired. Review again.')
const has = (db: DatabaseSync) =>
  !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recording_orphan_claims'")
    .get()
const ready = new WeakSet<Store>()

/** Only the explicit reviewed producer initializes this schema, outside transactions. */
export function ensureRecordingOrphanClaimSchema(store: Store) {
  if (ready.has(store)) return
  if (store.db.isTransaction) fail(503, 'Initialize orphan protection before this transaction.')
  ensureMediaClaimSchema(store)
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS recording_orphan_claims (
      claim_id TEXT PRIMARY KEY, owner TEXT NOT NULL,
      archive TEXT NOT NULL, operation TEXT NOT NULL,
      binding TEXT NOT NULL, plan TEXT NOT NULL, resources TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS recording_orphan_claim_operation
      ON recording_orphan_claims(operation);
    CREATE TRIGGER IF NOT EXISTS recording_orphan_claim_no_update
      BEFORE UPDATE ON recording_orphan_claims BEGIN SELECT RAISE(ABORT,'Immutable orphan owner evidence'); END;
    CREATE TRIGGER IF NOT EXISTS recording_orphan_claim_no_delete
      BEFORE DELETE ON recording_orphan_claims BEGIN SELECT RAISE(ABORT,'Immutable orphan owner evidence'); END;
  `)
  ready.add(store)
}
const resourceRows = (db: DatabaseSync, claim: string) =>
  db
    .prepare(
      'SELECT ordinal,scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal LIMIT 9',
    )
    .all(claim)
function resources(plan: OwnedPlan) {
  return plan.items.map((item, ordinal) => ({
    ordinal,
    scope: 'asset',
    target_id: item.hash,
    library_id: RECORDING_ARCHIVE_SCOPE_ID,
    device: item.identity.device,
    inode: item.identity.inode,
  }))
}
function decoded(row: Row) {
  try {
    if (
      !HEX.test(row.claim_id) ||
      !HEX.test(row.owner) ||
      !HEX.test(row.operation) ||
      !HEX.test(row.archive) ||
      !Number.isSafeInteger(row.at) ||
      row.at < 0 ||
      typeof row.binding !== 'string' ||
      row.binding.length > 8192 ||
      typeof row.plan !== 'string' ||
      row.plan.length > 16384 ||
      typeof row.resources !== 'string' ||
      row.resources.length > 8192
    )
      return null
    const binding = bindingSchema.parse(JSON.parse(row.binding))
    const raw = JSON.parse(row.plan)
    // Bound child traversal before handing data to the schema validator.
    if (!Array.isArray(raw?.items) || raw.items.length < 1 || raw.items.length > 8) return null
    const plan = planSchema.parse(raw)
    if (
      binding.archive !== row.archive ||
      plan.archive !== row.archive ||
      plan.operation !== row.operation ||
      resolve(binding.root) !== binding.root ||
      JSON.stringify(binding) !== row.binding ||
      JSON.stringify(plan) !== row.plan ||
      JSON.stringify(resources(plan)) !== row.resources ||
      new Set(plan.items.map((i) => i.hash)).size !== plan.items.length ||
      new Set(plan.items.map((i) => `${i.owner}/${i.item}`)).size !== plan.items.length ||
      (plan.action === 'stage'
        ? plan.from !== null || plan.items.some((i) => i.owner !== plan.operation)
        : !plan.from ||
          plan.from === plan.operation ||
          plan.items.some((i) => i.owner !== plan.from))
    )
      return null
    return { binding, plan }
  } catch {
    return null
  }
}
/** Entire positive scope, including ordinals and physical aliases, must match. */
function exact(db: DatabaseSync, evidence: Row, live: boolean) {
  if (!has(db) || !decoded(evidence)) return false
  const saved = db
    .prepare('SELECT * FROM recording_orphan_claims WHERE claim_id=?')
    .get(evidence.claim_id)
  if (!saved || JSON.stringify(saved) !== JSON.stringify(evidence)) return false
  const row = db.prepare('SELECT * FROM media_claims WHERE id=?').get(evidence.claim_id)
  return (
    !!row &&
    row.owner === evidence.owner &&
    row.kind === 'lifecycle' &&
    row.created_at === evidence.at &&
    Number.isSafeInteger(row.lease_until) &&
    Number(row.lease_until) >= evidence.at &&
    (!live || Number(row.lease_until) > Date.now()) &&
    JSON.stringify(resourceRows(db, evidence.claim_id)) === evidence.resources
  )
}
function currentArchive(store: Store, binding: Binding) {
  return (
    !!store.options.recordingsRoot &&
    resolve(store.options.recordingsRoot) === binding.root &&
    store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value ===
      binding.archive
  )
}

export type RecordingOrphanOwner = {
  reference: MediaClaimReference
  metadataOwner: OrphanMetadataOwner
  check: () => void
  /** Abort/await every read and helper before releasing either exclusion. */
  close: () => Promise<boolean>
}

/**
 * `guard` already holds archive exclusion and prepared the exact native plan.
 * `fresh` rechecks authority, policy, references and eligibility under the new
 * database lock. It must not await, read media bytes or start child processes.
 */
export function acquireRecordingOrphanOwner(
  store: Store,
  guard: HeldArchive,
  input: OwnedPlan,
  fresh: () => void,
): RecordingOrphanOwner {
  ensureRecordingOrphanClaimSchema(store)
  const plan = planSchema.parse(input)
  const binding = guard.ownershipBinding()
  if (!currentArchive(store, binding) || plan.archive !== binding.archive) lost()
  let reference!: MediaClaimReference, evidence!: Row
  const claim = acquireMediaClaim(
    store,
    'lifecycle',
    plan.items.map((item) => ({
      kind: 'asset',
      id: item.hash,
      libraryId: RECORDING_ARCHIVE_SCOPE_ID,
      device: item.identity.device,
      inode: item.identity.inode,
    })),
    30000,
    {
      beforeAcquire: () => {
        const value: unknown = fresh()
        if (value !== undefined) {
          if (value instanceof Promise) void value.catch(() => {})
          fail(500, 'Orphan ownership requires synchronous fresh checks.')
        }
        if (
          !currentArchive(store, binding) ||
          JSON.stringify(guard.ownershipBinding()) !== JSON.stringify(binding)
        )
          lost()
      },
      acquired: (ref) => {
        reference = ref
        const row = store.one('SELECT * FROM media_claims WHERE id=?', ref.id)!
        store.run(
          'INSERT INTO recording_orphan_claims VALUES (?,?,?,?,?,?,?,?)',
          ref.id,
          ref.owner,
          binding.archive,
          plan.operation,
          JSON.stringify(binding),
          JSON.stringify(plan),
          JSON.stringify(resources(plan)),
          row.created_at,
        )
        evidence = store.one('SELECT * FROM recording_orphan_claims WHERE claim_id=?', ref.id)!
        if (!exact(store.db, evidence, true)) lost()
      },
    },
  )
  const check = () => {
    claim.check()
    if (!currentArchive(store, binding) || !exact(store.db, evidence, true)) lost()
  }
  let closing: Promise<boolean> | undefined
  return {
    reference,
    metadataOwner: { ...reference, valid: (db) => !store.closed && exact(db, evidence, true) },
    check,
    close: () =>
      (closing ??= (async () => {
        try {
          await guard.close()
        } finally {
          // Failure/closure preserves a durable fence and stops renewal. A later
          // owner can settle only this exact evidence under archive exclusion.
          claim.abandon()
        }
        if (store.closed || !exact(store.db, evidence, false)) return false
        return claim.release()
      })()),
  }
}

/**
 * Reconciliation preparation only. No projection, replay or retry. A paused
 * old owner cannot commit after its exact row is retired. A live or changed
 * owner, another archive inode, foreign claim or invalid journal stays fenced.
 */
export async function settleRecordingOrphanOwners(store: Store, operations?: readonly string[]) {
  if (
    operations &&
    (!operations.length ||
      operations.length > 32 ||
      operations.some((id) => !HEX.test(id)) ||
      new Set(operations).size !== operations.length)
  )
    fail(400, 'Choose at most 32 exact orphan operations to reconcile.')
  if (!store.closed && store.db.isTransaction)
    fail(503, 'Orphan owner settlement must run outside a database transaction.')
  if (store.closed || !has(store.db)) return { retired: 0, protected: 0 }
  const rows = store.all(
    `SELECT k.* FROM recording_orphan_claims k JOIN media_claims c
    ON c.id=k.claim_id WHERE c.lease_until<=?
    ${operations ? `AND k.operation IN (${operations.map(() => '?').join(',')})` : ''}
    ORDER BY k.at,k.claim_id LIMIT 32`,
    Date.now(),
    ...(operations ?? []),
  )
  if (!rows.length) return { retired: 0, protected: 0 }
  const root = store.options.recordingsRoot
  const archive = store.one("SELECT value FROM settings WHERE key='recording_storage_id'")?.value
  if (!root || typeof archive !== 'string' || !HEX.test(archive)) lost()
  const lock = new RecordingArchiveLock(root!, archive, 'removal')
  try {
    const path = resolve(root!)
    const directory = lstatSync(path, { bigint: true }),
      marker = lock.inheritedDescriptor()
    const binding: Binding = {
      root: path,
      archive,
      directoryDevice: String(directory.dev),
      directoryInode: String(directory.ino),
      markerDevice: marker.device,
      markerInode: marker.inode,
    }
    const paths = purgePaths(path),
      layout = await readPurgeStructure(paths, archive)
    let retired = 0,
      protectedCount = 0
    for (const row of rows) {
      lock.check()
      const data = decoded(row)
      if (
        !data ||
        JSON.stringify(data.binding) !== JSON.stringify(binding) ||
        !exact(store.db, row, false)
      ) {
        protectedCount++
        continue
      }
      if (layout?.journalPresent) {
        try {
          // Each owner is matched only against its own format's exact journal.
          const journal =
            data.plan.action === 'purge'
              ? await readOrphanPurgeJournal(paths, archive, row.operation)
              : await readOrphanJournal(paths, archive, row.operation)
          if (
            journal.begin.claim.id !== row.claim_id ||
            journal.begin.claim.owner !== row.owner ||
            journal.begin.action !== data.plan.action ||
            journal.begin.from !== data.plan.from ||
            JSON.stringify(journal.begin.items) !== JSON.stringify(data.plan.items)
          ) {
            protectedCount++
            continue
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            protectedCount++
            continue
          }
        }
      }
      const changed = store.transaction(() => {
        lock.check()
        if (!currentArchive(store, binding) || !exact(store.db, row, false)) return false
        return (
          Number(
            store.run(
              "DELETE FROM media_claims WHERE id=? AND owner=? AND kind='lifecycle' AND lease_until<=?",
              row.claim_id,
              row.owner,
              Date.now(),
            ).changes,
          ) === 1
        )
      })
      changed ? retired++ : protectedCount++
    }
    return { retired, protected: protectedCount }
  } finally {
    lock.close()
  }
}
