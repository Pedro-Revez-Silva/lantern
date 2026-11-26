/**
 * Bounded operator evidence for exact archive assets, never authority to move
 * or delete them. No Store/app imports, schema writes or media writes. The
 * archive's shared lock excludes reviewed byte effects until all reads close;
 * fresh short SQLite snapshots catch publication/ownership changes during I/O.
 */
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { RecordingArchiveLock } from './recording-archive-lock.ts'
import { INVALID_RECORDING_REFERENCE_SQL } from './recording-media.ts'

export const RECORDING_ORPHAN_INSPECTION_LIMITS = {
  assets: 32,
  assetBytes: 24 * 1048576,
  minimumAgeHours: 24,
  claimResources: 256,
  referenceTracks: 64,
} as const

type Reason =
  | 'missing'
  | 'foreign-entry'
  | 'changed'
  | 'oversized'
  | 'content-mismatch'
  | 'recent'
  | 'clock-unknown'
  | 'referenced'
  | 'purged-reference'
  | 'reference-unknown'
  | 'indexes-unavailable'
  | 'claim-unknown'
  | 'claim-budget'
  | 'owned'
  | 'publication-pending'
  | 'claim-age'
  | 'restore-required'
  | 'managed-lifecycle'
  | 'unreferenced-old-unowned'

export type RecordingOrphanAssessment = {
  hash: string
  state: 'referenced' | 'protected' | 'unresolved' | 'review-candidate'
  reason: Reason
  bytes?: number
}
type Decision = Pick<RecordingOrphanAssessment, 'state' | 'reason'>
/** An internal producer can exclude only its fully attested current owner.
 * The callback runs in the SAME SQLite read/write snapshot as the assessment.
 * No HTTP or CLI input constructs this object. Ordinary inspection never uses it. */
export type OrphanMetadataOwner = {
  id: string
  owner: string
  valid: (database: DatabaseSync) => boolean
}
const unresolved = (reason: Reason): Decision => ({ state: 'unresolved', reason })
const protectedBy = (reason: Reason): Decision => ({ state: 'protected', reason })
const ARCHIVE = 'archive:recordings'
const hex = /^[a-f0-9]{64}$/
const normalize = (s: string) => s.replace(/\s+/g, ' ').trim()

function table(db: DatabaseSync, name: string) {
  const row = db.prepare('SELECT type FROM sqlite_master WHERE name=?').get(name)
  if (row && row.type !== 'table') throw new Error('Unsupported archive metadata.')
  return !!row
}
function indexedReferences(db: DatabaseSync, hash: string): Decision | null {
  const roles = [
    ['asset', 'dvr_fragment_asset'],
    ['init_asset', 'dvr_fragment_init'],
    ['key_asset', 'dvr_fragment_key'],
  ]
  for (const [column, index] of roles) {
    const columns = db
      .prepare(`PRAGMA index_info(${index})`)
      .all()
      .map((r) => r.name)
    if (columns.length !== 2 || columns[0] !== column || columns[1] !== 'track_id')
      return unresolved('indexes-unavailable')
  }
  const invalid = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND name='dvr_fragment_invalid_reference'",
    )
    .get()
  const predicate =
    typeof invalid?.sql === 'string' ? /\bWHERE\b([\s\S]+)$/i.exec(invalid.sql)?.[1] : null
  const invalidColumns = db.prepare('PRAGMA index_info(dvr_fragment_invalid_reference)').all()
  if (
    !predicate ||
    normalize(predicate) !== normalize(INVALID_RECORDING_REFERENCE_SQL) ||
    invalidColumns.length !== 1 ||
    invalidColumns[0].name !== 'track_id'
  )
    return unresolved('indexes-unavailable')
  // Malformed references never establish that an asset is unused. This
  // conservative inspection does not reinterpret even purged malformed rows.
  if (
    db
      .prepare(
        `SELECT track_id FROM dvr_fragments INDEXED BY dvr_fragment_invalid_reference WHERE ${INVALID_RECORDING_REFERENCE_SQL} LIMIT 1`,
      )
      .get()
  )
    return unresolved('reference-unknown')
  const media = table(db, 'dvr_recording_media')
  const owner = db.prepare(
    'SELECT t.recording_id,r.id existing FROM dvr_tracks t LEFT JOIN dvr_recordings r ON r.id=t.recording_id WHERE t.id=? LIMIT 2',
  )
  let seen = 0,
    purged = false
  for (const [column, index] of roles) {
    const first = db.prepare(
      `SELECT track_id FROM dvr_fragments INDEXED BY ${index} WHERE ${column} IS NOT NULL AND ${column}=? ORDER BY track_id LIMIT 1`,
    )
    const next = db.prepare(
      `SELECT track_id FROM dvr_fragments INDEXED BY ${index} WHERE ${column} IS NOT NULL AND ${column}=? AND track_id>? ORDER BY track_id LIMIT 1`,
    )
    let row = first.get(hash)
    while (row) {
      if (
        ++seen > RECORDING_ORPHAN_INSPECTION_LIMITS.referenceTracks ||
        typeof row.track_id !== 'string'
      )
        return unresolved('reference-unknown')
      const owners = owner.all(row.track_id)
      if (
        owners.length !== 1 ||
        typeof owners[0].recording_id !== 'string' ||
        owners[0].existing !== owners[0].recording_id
      )
        return unresolved('reference-unknown')
      const states = media
        ? db
            .prepare('SELECT state FROM dvr_recording_media WHERE recording_id=? LIMIT 2')
            .all(owners[0].recording_id)
        : []
      if (
        states.length > 1 ||
        states.some((m) => !['available', 'hidden', 'purged'].includes(String(m.state)))
      )
        return unresolved('reference-unknown')
      if (!states.length || states[0].state !== 'purged')
        return { state: 'referenced', reason: 'referenced' }
      // Raw references of purged recordings still belong to the reviewed
      // removal/return workflow. They are not orphan-cleanup candidates.
      purged = true
      row = next.get(hash, row.track_id)
    }
  }
  return purged ? protectedBy('purged-reference') : null
}

function ownership(
  db: DatabaseSync,
  hash: string,
  file: BigIntStats,
  now: number,
  own?: OrphanMetadataOwner,
): Decision | null {
  const claims = table(db, 'media_claims'),
    resources = table(db, 'media_claim_resources')
  // Older archives without owner history cannot prove publication quiescent.
  if (!claims || !resources) return unresolved('claim-unknown')
  // Bound query work as well as result size. Filtering only related rows can
  // otherwise walk arbitrarily many legacy NULL-parent file resources. This
  // read-only inspection refuses a larger owner graph instead of sampling it.
  if (
    db
      .prepare('SELECT 1 FROM media_claim_resources LIMIT 1 OFFSET ?')
      .get(RECORDING_ORPHAN_INSPECTION_LIMITS.claimResources)
  )
    return unresolved('claim-budget')
  if (
    db
      .prepare('SELECT 1 FROM media_claims LIMIT 1 OFFSET ?')
      .get(RECORDING_ORPHAN_INSPECTION_LIMITS.claimResources)
  )
    return unresolved('claim-budget')
  // A surviving owner with its scopes missing is unknown, not unowned. The
  // owner/resource budgets above also bound this indexed anti-join's work.
  if (
    db
      .prepare(
        `SELECT 1 FROM media_claims c WHERE NOT EXISTS
    (SELECT 1 FROM media_claim_resources r WHERE r.claim_id=c.id) LIMIT 1`,
      )
      .get()
  )
    return unresolved('claim-unknown')
  for (const [index, expected] of [
    ['media_claim_resources_target', ['scope', 'target_id']],
    ['media_claim_resources_library', ['library_id']],
    ['media_claim_resources_physical', ['device', 'inode']],
  ] as const) {
    const columns = db
      .prepare(`PRAGMA index_info(${index})`)
      .all()
      .map((r) => r.name)
    if (JSON.stringify(columns) !== JSON.stringify(expected)) return unresolved('claim-unknown')
  }
  // All rows, including expired owners, remain protective. A LIMIT refuses
  // incomplete evidence instead of scanning an unbounded ownership history.
  const rows = db
    .prepare(
      `SELECT c.id,c.owner,c.kind,c.created_at,r.scope,r.target_id,r.library_id,r.device,r.inode
    FROM media_claim_resources r LEFT JOIN media_claims c ON c.id=r.claim_id
    WHERE r.library_id=? OR (r.scope='library' AND r.target_id=?)
      OR (r.library_id IS NULL AND r.scope IN ('recording','asset'))
      OR (r.device=? AND r.inode=?) LIMIT ?`,
    )
    .all(
      ARCHIVE,
      ARCHIVE,
      String(file.dev),
      String(file.ino),
      RECORDING_ORPHAN_INSPECTION_LIMITS.claimResources + 1,
    )
  if (rows.length > RECORDING_ORPHAN_INSPECTION_LIMITS.claimResources)
    return unresolved('claim-budget')
  if (own && !own.valid(db)) return unresolved('claim-unknown')
  for (const row of rows) {
    if (own && row.id === own.id && row.owner === own.owner) continue
    if (
      ![
        'scan',
        'playback',
        'cache',
        'import',
        'conversion',
        'capture',
        'trim',
        'lifecycle',
      ].includes(String(row.kind)) ||
      !['library', 'recording', 'asset', 'file'].includes(String(row.scope)) ||
      typeof row.target_id !== 'string' ||
      !row.target_id ||
      typeof row.created_at !== 'number' ||
      !Number.isSafeInteger(row.created_at) ||
      row.created_at < 0 ||
      row.created_at > now
    )
      return unresolved('claim-unknown')
    if (row.kind === 'capture' || row.kind === 'trim') return protectedBy('publication-pending')
    if (
      (row.scope === 'library' && row.target_id === ARCHIVE) ||
      (row.scope === 'asset' && row.target_id === hash) ||
      (row.device === String(file.dev) && row.inode === String(file.ino))
    )
      return protectedBy('owned')
    // Even an unrelated archive owner must have started after this file's
    // last filesystem change; absence of a reference alone is insufficient.
    if (BigInt(row.created_at) * 1000000n <= latest(file)) return protectedBy('claim-age')
  }
  return null
}
export function recordingOrphanMetadata(
  db: DatabaseSync,
  hash: string,
  file: BigIntStats,
  now: number,
  owner?: OrphanMetadataOwner,
): Decision | null {
  const own = !db.isTransaction
  if (own) db.exec('BEGIN')
  try {
    if (db.prepare("SELECT 1 FROM settings WHERE key='recording_purge_restored'").get())
      return protectedBy('restore-required')
    return indexedReferences(db, hash) ?? ownership(db, hash, file, now, owner)
  } catch {
    return unresolved('reference-unknown')
  } finally {
    if (own) db.exec('ROLLBACK')
  }
}
const latest = (s: BigIntStats) =>
  [s.birthtimeNs, s.ctimeNs, s.mtimeNs].reduce((a, b) => (a > b ? a : b))
function same(a: BigIntStats, b: BigIntStats) {
  return (
    b.isFile() &&
    b.nlink === 1n &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.birthtimeNs === b.birthtimeNs
  )
}
async function checksum(file: FileHandle, signal?: AbortSignal) {
  const digest = createHash('sha256'),
    slab = Buffer.alloc(96 * 1024)
  let tail = Buffer.alloc(0),
    total = 0
  for (;;) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(slab)
    if (!bytesRead) break
    total += bytesRead
    if (total > RECORDING_ORPHAN_INSPECTION_LIMITS.assetBytes) return null
    // Content ids hash the BASE64 text, not the raw media. Short read sizes
    // need a carry, so padding occurs only at EOF, not between chunks.
    const bytes = tail.length
      ? Buffer.concat([tail, slab.subarray(0, bytesRead)])
      : slab.subarray(0, bytesRead)
    const whole = bytes.length - (bytes.length % 3)
    digest.update(bytes.subarray(0, whole).toString('base64'))
    tail = Buffer.from(bytes.subarray(whole))
  }
  digest.update(tail.toString('base64'))
  return digest.digest('hex')
}

/** Exact selected hashes only; no recursive walk, proposals, policy or effects. */
export async function inspectRecordingOrphans(options: {
  database: string
  recordingsRoot: string
  hashes: readonly string[]
  signal?: AbortSignal
}) {
  if (
    !Array.isArray(options.hashes) ||
    !options.hashes.length ||
    options.hashes.length > RECORDING_ORPHAN_INSPECTION_LIMITS.assets ||
    options.hashes.some((h) => typeof h !== 'string' || !hex.test(h)) ||
    new Set(options.hashes).size !== options.hashes.length
  )
    throw new Error('Choose 1–32 distinct recording asset hashes from archive inspection.')
  // The selected scope stays fixed across asynchronous reads, even if the
  // caller later changes its own array.
  const hashes = [...options.hashes]
  options.signal?.throwIfAborted()
  const db = new DatabaseSync(options.database, { readOnly: true })
  let lock: RecordingArchiveLock | undefined, directory: FileHandle | undefined
  const root = resolve(options.recordingsRoot)
  try {
    const identity = db
      .prepare("SELECT value FROM settings WHERE key='recording_storage_id'")
      .get()?.value
    if (typeof identity !== 'string')
      throw new Error('The archive does not belong to this database.')
    lock = new RecordingArchiveLock(root, identity, 'backup')
    directory = await open(
      join(root, 'assets'),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    const held = await directory.stat({ bigint: true })
    const check = async () => {
      options.signal?.throwIfAborted()
      lock!.check()
      const named = await lstat(join(root, 'assets'), { bigint: true })
      if (
        !named.isDirectory() ||
        named.isSymbolicLink() ||
        named.dev !== held.dev ||
        named.ino !== held.ino
      )
        throw new Error('Recording archive directories changed during inspection.')
    }
    await check()
    const managed = async () => {
      try {
        await lstat(join(root, 'lifecycle'))
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    }
    const assessments: RecordingOrphanAssessment[] = []
    const observed = new Map<string, BigIntStats>()
    for (const hash of hashes) {
      await check()
      let file: FileHandle | undefined
      const path = `/proc/self/fd/${directory.fd}/${hash}.bin`
      let decision: Decision, bytes: number | undefined
      try {
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const before = await file.stat({ bigint: true }),
          now = Date.now()
        if (!before.isFile() || before.nlink !== 1n) decision = unresolved('foreign-entry')
        else if (before.size > BigInt(RECORDING_ORPHAN_INSPECTION_LIMITS.assetBytes))
          decision = unresolved('oversized')
        else if (
          before.birthtimeNs <= 0n ||
          before.ctimeNs <= 0n ||
          before.mtimeNs <= 0n ||
          latest(before) >= BigInt(now + 1) * 1000000n
        )
          decision = unresolved('clock-unknown')
        else {
          bytes = Number(before.size)
          decision =
            recordingOrphanMetadata(db, hash, before, now) ??
            (latest(before) >=
            BigInt(now - RECORDING_ORPHAN_INSPECTION_LIMITS.minimumAgeHours * 3600000) * 1000000n
              ? protectedBy('recent')
              : { state: 'review-candidate', reason: 'unreferenced-old-unowned' })
          if (decision.state === 'review-candidate') {
            // Managed removal/return evidence is not orphan evidence. Never
            // bypass those journals by relabelling their leftovers as unused.
            if (await managed()) decision = protectedBy('managed-lifecycle')
          }
          if (decision.state === 'review-candidate') {
            const sum = await checksum(file, options.signal)
            const after = await file.stat({ bigint: true }),
              named = await lstat(path, { bigint: true })
            await check()
            if (!same(before, after) || !same(before, named)) decision = unresolved('changed')
            else if (sum !== hash) decision = unresolved('content-mismatch')
            else decision = recordingOrphanMetadata(db, hash, after, Date.now()) ?? decision
            if (decision.state === 'review-candidate' && (await managed()))
              decision = protectedBy('managed-lifecycle')
            if (decision.state === 'review-candidate') observed.set(hash, after)
          }
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') decision = unresolved(file ? 'changed' : 'missing')
        else if (code === 'ELOOP' || code === 'ENXIO') decision = unresolved('foreign-entry')
        else throw error
      } finally {
        await file?.close()
      }
      assessments.push({ hash, ...decision, ...(bytes === undefined ? {} : { bytes }) })
    }
    await check()
    if (await managed())
      for (const row of assessments)
        if (row.state === 'review-candidate') Object.assign(row, protectedBy('managed-lifecycle'))
    // An earlier candidate may gain a reference while a later one is being
    // hashed. Re-observe all names, then classify candidates in ONE final WAL
    // snapshot with no await. The observation never authorizes a later effect.
    for (const row of assessments)
      if (row.state === 'review-candidate') {
        try {
          if (
            !same(
              observed.get(row.hash)!,
              await lstat(`/proc/self/fd/${directory.fd}/${row.hash}.bin`, { bigint: true }),
            )
          )
            Object.assign(row, unresolved('changed'))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          Object.assign(row, unresolved('changed'))
        }
      }
    await check()
    const checkedAt = Date.now()
    db.exec('BEGIN')
    try {
      for (const row of assessments)
        if (row.state === 'review-candidate')
          Object.assign(
            row,
            recordingOrphanMetadata(db, row.hash, observed.get(row.hash)!, checkedAt) ?? {},
          )
    } finally {
      db.exec('ROLLBACK')
    }
    return {
      inspectionOnly: true as const,
      checkedAt,
      limits: RECORDING_ORPHAN_INSPECTION_LIMITS,
      assessments,
    }
  } finally {
    try {
      await directory?.close()
    } finally {
      try {
        lock?.close()
      } finally {
        db.close()
      }
    }
  }
}
