/**
 * Reviewed permanent removal of retained library entries (docs/library-purge.md).
 *
 * A purge is its own unrestricted-native-administrator review of ONE fully
 * retained quarantine operation, after the reviewed recovery window. It is
 * never implicit in quarantine, recovery, a missing keep, polling or startup,
 * and it is off by default behind its own reviewed setting.
 *
 * Order: fresh review checks; the per-library journal flock; an exclusive
 * lifecycle claim written atomically with immutable operation evidence and
 * `pending` availability; an fsynced v2 journal intent naming every slot and
 * its private hold; then, per entry, a fresh synchronous guard and the native
 * helper's `purge-v1` (inherited fd 3) followed by an fsynced removal receipt;
 * a metadata-only observation; an outcome; one short projection with immutable
 * tombstones. SQLite write transactions never span awaits, helpers or fsyncs.
 * Nothing is retried, rolled back or rematerialized. Paths, devices, inodes and
 * journal facts never leave the server.
 */
import { lstatSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import {
  DAY_MS,
  PURGE_DEFAULT_DWELL_DAYS,
  PURGE_DISABLE_EXPLANATION,
  PURGE_DWELL_DAYS,
  PURGE_ENABLE_EXPLANATION,
  PURGE_EXPLANATION,
  QUARANTINE_LIMITS as LIMITS,
  QUARANTINE_REVIEW_MS,
  type PurgePolicy,
  type PurgePolicyReceipt,
  type PurgePolicyReview,
  type PurgePolicyState,
  type PurgeReview,
  type QuarantineFile,
  type QuarantineFileState,
  type QuarantineOperation,
  type QuarantineReceipt,
  type QuarantineState,
} from '../lib/media-quarantine.ts'
import { Store, digest, fail, id, type Row, HttpError } from './store.ts'
import { resolveLibraries } from './library-sources.ts'
import { quarantineConfiguration, type QuarantineConfiguration } from './quarantine-config.ts'
import { ensureQuarantineSchema } from './media-quarantine-state.ts'
import { fileProtection, type RetainedKeepLocator } from './media-keep.ts'
import {
  acquireMediaClaim,
  mediaClaimConflict,
  type MediaClaim,
  type MediaClaimResource,
} from './media-claims.ts'
import type {
  LifecycleIdentity,
  LifecycleJournalHead,
  LifecycleOutcome,
  MediaLifecycleJournal,
  PurgeObservation,
} from './media-lifecycle-journal.ts'
import {
  purgeReviewedEntry,
  ReviewedPurgeError,
  type ReviewedPurgeResult,
} from './media-purge-filesystem.ts'
import {
  lifecycleAdministrator,
  requireLifecycleActive,
  type Fresh,
} from './media-lifecycle-policy.ts'
import {
  RECONCILE_FIRST,
  activity,
  audit,
  bindingsDigest,
  claimLibrary,
  confirmSchema,
  inspected,
  journalRow,
  keepsDigest,
  openLibraryJournal,
  operationRow,
  parse,
  persistWitness,
  putPreview,
  receipt,
  requireReconciled,
  running,
  scopes,
  setAvailability,
  setting,
  stagedRelative,
  witnessOf,
  type EntryPlace,
  type Snapshot,
} from './media-quarantine.ts'

const token = z.string().regex(/^[a-f0-9]{32}$/)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const invalid = (): never =>
  fail(409, 'The reviewed files or protection changed. Review the current state again.')
const marks = (values: unknown[]) => values.map(() => '?').join(',')
const inode = (identity: { device: string; inode: string }) =>
  `${identity.device}:${identity.inode}`
const kindOf = (slot: string) =>
  slot === 'main' ? 'media' : slot.startsWith('alias-') ? 'alias' : 'caption'

// ---------------------------------------------------------------------------
// The reviewed purge setting: off by default, its own revision and dwell.

const clocks = new WeakMap<Store, number>()
/**
 * Test-only offset for the recovery-window comparison alone (tests cannot wait
 * days and evidence rows are immutable). No HTTP field, Store option or
 * environment variable reaches it; review expiry, leases and receipts use the
 * real clock.
 */
export function setPurgeClockOffset(store: Store, offsetMs?: number) {
  if (offsetMs) clocks.set(store, offsetMs)
  else clocks.delete(store)
}
const windowNow = (store: Store) => Date.now() + (clocks.get(store) ?? 0)

export const PURGE_REFUSED_OFF =
  'Permanent removal is off. Review turning it on first; nothing was removed.'
const policyRow = (store: Store) =>
  store.one("SELECT * FROM media_purge_policy WHERE id='library'") ??
  fail(503, 'Permanent removal settings are unavailable.')
/** Same eligibility as lifecycle authority: an unrestricted native server administrator. */
function eligible(store: Store, profileId: string | null, accountId: string | null) {
  if (!profileId || !accountId || accountId === 'demo-household') return false
  const row = store.one(
    `SELECT p.is_manager,a.is_admin,a.age_limit FROM profiles p JOIN accounts a ON a.id=p.account_id
     WHERE p.id=? AND a.id=? AND p.disabled=0 AND a.disabled=0`,
    profileId,
    accountId,
  )
  return !!row && !!row.is_manager && !!row.is_admin && row.age_limit == null
}
function policyEvent(
  store: Store,
  revision: number,
  action: string,
  state: PurgePolicyState,
  dwellMs: number,
  actor: { id: string | null; accountId: string | null },
  reason: string | null,
) {
  store.run(
    'INSERT INTO media_purge_policy_events VALUES (?,?,?,?,?,?,?,?,?)',
    id(),
    revision,
    action,
    actor.id,
    actor.accountId,
    state,
    dwellMs,
    reason,
    Date.now(),
  )
}
/** The enabling administrator lost authority: pause, never reactivate on its own. */
function pauseIfOrphaned(store: Store) {
  const row = policyRow(store)
  if (row.state !== 'active' || eligible(store, row.profile_id, row.account_id)) return
  store.transaction(() => {
    const now = policyRow(store)
    if (now.state !== 'active' || now.revision !== row.revision) return
    store.run(
      "UPDATE media_purge_policy SET state='paused',revision=?,reason='administrator-changed',updated_at=? WHERE id='library'",
      row.revision + 1,
      Date.now(),
    )
    policyEvent(
      store,
      row.revision + 1,
      'paused',
      'paused',
      row.dwell_ms,
      { id: null, accountId: null },
      'administrator-changed',
    )
  })
}
const policyDto = (row: Row): PurgePolicy => ({
  state: row.state,
  revision: row.revision,
  dwellDays: Math.round(Number(row.dwell_ms) / DAY_MS),
  changedAt: row.updated_at ?? null,
  reason: row.reason ?? null,
})
export function purgePolicy(store: Store): PurgePolicy {
  ensureQuarantineSchema(store)
  pauseIfOrphaned(store)
  return policyDto(policyRow(store))
}
/** Synchronous and write-free: safe in guards and inside transactions. */
export function requirePurgeActive(store: Store, revision?: number) {
  const row = policyRow(store)
  if (row.state !== 'active') fail(409, PURGE_REFUSED_OFF)
  if (!eligible(store, row.profile_id, row.account_id))
    fail(409, 'Permanent removal is paused because the administrator who turned it on changed.')
  if (revision !== undefined && row.revision !== revision)
    fail(409, 'Permanent removal settings changed after this review. Review again.')
  const dwell = Number(row.dwell_ms)
  if (!Number.isSafeInteger(dwell) || dwell < PURGE_DWELL_DAYS.min * DAY_MS)
    fail(503, 'Permanent removal settings are invalid; nothing was removed.')
  return { revision: row.revision as number, dwellMs: dwell }
}

const policyPreviewSchema = z
  .object({
    action: z.enum(['enable', 'disable']),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    dwellDays: z.number().int().min(PURGE_DWELL_DAYS.min).max(PURGE_DWELL_DAYS.max).optional(),
  })
  .strict()
const allowed = (action: 'enable' | 'disable', state: PurgePolicyState) =>
  action === 'enable' ? state === 'off' || state === 'paused' : state !== 'off'
function policyReviewDto(row: Row): PurgePolicyReview {
  return {
    id: row.id,
    action: row.action,
    revision: row.revision,
    dwellDays: Math.round(Number(row.dwell_ms) / DAY_MS),
    digest: row.digest,
    expiresAt: row.expires_at,
    explanation: row.action === 'enable' ? PURGE_ENABLE_EXPLANATION : PURGE_DISABLE_EXPLANATION,
  }
}
export function previewPurgePolicy(store: Store, fresh: Fresh, input: unknown) {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(policyPreviewSchema, input)
  if (value.action === 'disable' && value.dwellDays !== undefined)
    fail(400, 'Check the permanent removal settings fields.')
  pauseIfOrphaned(store)
  // Removal depends on strict viewer admission; it is reviewed only while it is in force.
  if (value.action === 'enable') requireLifecycleActive(store)
  return store.transaction(() => {
    const actor = lifecycleAdministrator(store, fresh),
      row = policyRow(store),
      now = Date.now()
    if (row.revision !== value.expectedRevision)
      fail(409, 'Permanent removal settings changed. Review the current state again.')
    if (!allowed(value.action, row.state))
      fail(
        409,
        value.action === 'enable'
          ? 'Permanent removal is already on.'
          : 'Permanent removal is already off.',
      )
    store.run(
      'DELETE FROM media_purge_policy_previews WHERE confirmed_at IS NULL AND expires_at<=?',
      now,
    )
    if (
      store.one(
        'SELECT COUNT(*) n FROM media_purge_policy_previews WHERE profile_id=? AND confirmed_at IS NULL',
        actor.id,
      )!.n >= LIMITS.previewsPerProfile
    )
      fail(429, 'Finish or wait for an existing settings review before creating another.')
    const dwellMs =
      value.action === 'enable'
        ? (value.dwellDays ?? PURGE_DEFAULT_DWELL_DAYS) * DAY_MS
        : Number(row.dwell_ms)
    const key = id()
    store.run(
      'INSERT INTO media_purge_policy_previews VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      key,
      actor.id,
      actor.accountId,
      value.action,
      row.revision,
      dwellMs,
      digest(
        JSON.stringify({ key, actor: actor.id, account: actor.accountId, ...value, dwellMs, now }),
      ),
      now,
      now + QUARANTINE_REVIEW_MS,
      null,
      null,
    )
    return policyReviewDto(store.one('SELECT * FROM media_purge_policy_previews WHERE id=?', key)!)
  })
}
export function confirmPurgePolicy(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): PurgePolicyReceipt {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  const applied = store.transaction(() => {
    const actor = lifecycleAdministrator(store, fresh)
    const preview =
      store.one(
        'SELECT * FROM media_purge_policy_previews WHERE id=? AND profile_id=? AND account_id=?',
        previewId,
        actor.id,
        actor.accountId,
      ) ?? fail(404, 'This settings review is unavailable.')
    if (preview.digest !== value.digest)
      fail(409, 'This settings review changed. Review the current state again.')
    if (preview.confirmed_at !== null)
      return { action: preview.action, revision: preview.applied_revision, replayed: true }
    if (preview.expires_at <= Date.now()) fail(409, 'This settings review expired. Review again.')
    const row = policyRow(store)
    if (row.revision !== preview.revision || !allowed(preview.action, row.state))
      fail(409, 'Permanent removal settings changed after this review. Review again.')
    if (preview.action === 'enable') requireLifecycleActive(store)
    const revision = row.revision + 1,
      state: PurgePolicyState = preview.action === 'enable' ? 'active' : 'off'
    store.run(
      "UPDATE media_purge_policy SET state=?,revision=?,dwell_ms=?,profile_id=?,account_id=?,reason=?,updated_at=? WHERE id='library'",
      state,
      revision,
      preview.dwell_ms,
      actor.id,
      actor.accountId,
      preview.action,
      Date.now(),
    )
    policyEvent(store, revision, preview.action, state, preview.dwell_ms, actor, preview.action)
    store.run(
      'UPDATE media_purge_policy_previews SET confirmed_at=?,applied_revision=? WHERE id=?',
      Date.now(),
      revision,
      preview.id,
    )
    return { action: preview.action, revision, replayed: false }
  })
  const purge = purgePolicy(store)
  return {
    action: applied.action,
    appliedRevision: applied.revision,
    replayed: applied.replayed,
    superseded: purge.revision !== applied.revision,
    purge,
  }
}

// ---------------------------------------------------------------------------
// Protection: keeps on retained files are observed at their private location.

/**
 * A kept file Lantern itself retains is observed where it actually is (its
 * private slot), and a verified purge tombstone of every media name is the only
 * way to answer `absent`. Anything else stays unknown and therefore refuses.
 */
export function retainedKeepLocator(store: Store): RetainedKeepLocator {
  const roots = new Map(
    resolveLibraries(store)
      .libraries.filter((l) => l.quarantine)
      .map((l) => [l.id, resolve(l.quarantine!)]),
  )
  return (file) => {
    const current = store.one(
      `SELECT a.state,a.operation_id,o.action,o.snapshot FROM media_file_availability a
       JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`,
      file.id,
    )
    if (!current) return undefined
    const owner = JSON.parse(current.snapshot) as Snapshot & { itemId?: string }
    const quarantineId =
      current.action === 'quarantine' ? current.operation_id : owner.from?.operationId
    const quarantine = quarantineId ? operationRow(store, quarantineId) : undefined
    if (!quarantine || quarantine.action !== 'quarantine') return undefined
    const original = JSON.parse(quarantine.snapshot) as Snapshot & {
      itemId?: string
      unmapped?: boolean
    }
    if (!original.itemId || original.unmapped) return undefined
    const media = original.entries.filter(
      (e) => e.fileId === file.id && !e.slot.startsWith('side-'),
    )
    if (!media.length) return undefined
    const removed = removedSlots(store, quarantine.id)
    const live = media.filter((e) => !removed.has(e.slot))
    if (current.state === 'purged') return live.length ? undefined : 'absent'
    if (!['quarantined', 'partially-purged'].includes(current.state)) return undefined
    if (!live.length) return 'absent'
    const root = roots.get(file.library_id)
    if (!root) return undefined
    try {
      const s = lstatSync(
        join(root, stagedRelative(quarantine.id, original.itemId, live[0].slot)),
        {
          bigint: true,
        },
      )
      if (!s.isFile() || s.isSymbolicLink()) return undefined
      return {
        device: String(s.dev),
        inode: String(s.ino),
        size: String(s.size),
        mtime: String(s.mtimeNs),
      }
    } catch {
      return undefined
    }
  }
}
/** Slots of a quarantine item that verified purge receipts recorded as removed. */
function removedSlots(store: Store, quarantineId: string) {
  const slots = new Set<string>()
  for (const row of store.all(
    `SELECT t.slot,o.snapshot FROM media_purge_tombstones t JOIN media_quarantine_operations o
     ON o.id=t.operation_id WHERE o.action='purge'`,
  ))
    if ((JSON.parse(row.snapshot) as Snapshot).from?.operationId === quarantineId)
      slots.add(row.slot)
  return slots
}

// ---------------------------------------------------------------------------
// Review capture (metadata only; never an effect).

type PurgeEntry = {
  slot: string
  fileId: string
  /** Exact current identity; `links` is the CURRENT count before this purge. */
  identity: LifecycleIdentity
}
export type PurgeSnapshot = {
  action: 'purge'
  libraryId: string
  configuration: string
  from: { operationId: string; itemId: string }
  files: QuarantineFile[]
  fileIds: string[]
  /** Retained entries this purge removes: media and linked names first, then captions. */
  entries: PurgeEntry[]
  /** Every quarantine slot of each file (to tell full from partial removal). */
  slots: Record<string, string[]>
  /** Slots an earlier purge of this quarantine already removed (verified receipts). */
  removedBefore: string[]
  /** The recorded media identity each file's keep protection is checked with. */
  protect: Record<string, { device: string; inode: string }>
  bindings: string
  keeps: string
  note: string
  scope: MediaClaimResource[]
  prior: Record<string, { state: string; operationId: string; present: number }>
  retainedSince: number
  dwellMs: number
  policyRevision: number
  bytes: number
}
const purgeInput = z
  .object({ operationId: token, note: z.string().trim().max(LIMITS.note).default('') })
  .strict()
const SETTLED_EARLIER = ['purged', 'partial', 'not-moved']

/** Earlier purges of this quarantine item, each settled with known per-entry results. */
function earlierPurges(store: Store, journal: MediaLifecycleJournal, quarantine: Row) {
  const removed = new Set<string>(),
    ids: string[] = []
  for (const known of journal.knownItems()) {
    const intent = known.intent
    if (intent.action !== 'purge' || intent.fromOperationId !== quarantine.id) continue
    // Settled by its own projection or by reconciliation (which retired its
    // owner under this flock): no further receipt can arrive for it.
    const op = operationRow(store, intent.operationId)
    if (!op || !SETTLED_EARLIER.includes(op.state) || running(store).operations.has(op.id))
      fail(409, 'An earlier removal of these files is unconfirmed. Review reconciliation first.')
    for (const slot of known.removed) removed.add(slot)
    ids.push(intent.operationId)
  }
  return { removed, ids }
}

async function capturePurge(
  store: Store,
  fresh: Fresh,
  quarantineId: string,
  note: string,
  config: QuarantineConfiguration,
  journal: MediaLifecycleJournal,
): Promise<PurgeSnapshot> {
  lifecycleAdministrator(store, fresh)
  const op = operationRow(store, quarantineId)
  if (!op || op.action !== 'quarantine') fail(404, 'This retained operation is unavailable.')
  const original = JSON.parse(op!.snapshot) as Snapshot & { itemId?: string; unmapped?: boolean }
  if (original.unmapped || !original.itemId)
    fail(409, 'Journal evidence the database cannot map exactly is never removed.')
  // Known, fully retained state only: partial, conflict or unknown need resolution first.
  if (op!.state !== 'quarantined')
    fail(409, 'Only a fully retained operation can be reviewed for permanent removal.')
  if (config.identity !== original.configuration || config.libraryId !== op!.library_id)
    fail(409, RECONCILE_FIRST)
  requireReconciled(store, op!.library_id, config.identity, journal)
  const intent = journal.item(op!.id, original.itemId!)?.intent.payload
  if (
    !intent ||
    intent.kind !== 'intent' ||
    intent.value.action !== 'quarantine' ||
    !same(intent.value.entries, original.entries)
  )
    invalid()
  const recorded = original.entries
  const earlier = earlierPurges(store, journal, op!)
  // Exact current ownership: this quarantine, or an earlier settled purge of it.
  const purgeOwners = new Set(earlier.ids)
  const prior: PurgeSnapshot['prior'] = {}
  const live: string[] = []
  for (const fileId of original.fileIds) {
    const row = store.one(
      'SELECT a.state,a.operation_id,f.present FROM media_file_availability a JOIN files f ON f.id=a.file_id WHERE a.file_id=?',
      fileId,
    )
    const ok =
      row &&
      ((row.state === 'quarantined' &&
        (row.operation_id === op!.id || purgeOwners.has(row.operation_id))) ||
        (['partially-purged', 'purged'].includes(row.state) && purgeOwners.has(row.operation_id)))
    if (!ok)
      fail(
        409,
        'These files are not all exactly retained by this operation now. Resolve partial, conflict or unknown files first.',
      )
    if (row!.state === 'purged') continue
    prior[fileId] = { state: row!.state, operationId: row!.operation_id, present: row!.present }
    live.push(fileId)
  }
  if (!live.length) fail(409, 'Nothing retained by this operation remains to remove.')
  // The recovery window: a minimum time in private storage, never evidence of inactivity.
  const { revision, dwellMs } = requirePurgeActive(store)
  const retainedSince = Number(
    store.one('SELECT MAX(at) at FROM media_quarantine_audit WHERE operation_id=?', op!.id)?.at ??
      Number.NaN,
  )
  const now = windowNow(store)
  if (!Number.isFinite(retainedSince) || retainedSince > now)
    fail(409, 'When these files were retained cannot be established. Nothing was removed.')
  if (now < retainedSince + dwellMs)
    fail(409, 'The recovery window for these files has not ended. Nothing was removed.')
  // Removed slots stay removed; every other slot must be exactly where it was retained.
  const removedBefore = recorded.filter((e) => earlier.removed.has(e.slot))
  for (const e of removedBefore) {
    const at = await lstat(
      join(config.root, stagedRelative(op!.id, original.itemId!, e.slot)),
    ).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : error))
    if (at !== null) invalid()
  }
  const entries: PurgeEntry[] = []
  for (const e of recorded) {
    lifecycleAdministrator(store, fresh)
    if (earlier.removed.has(e.slot)) continue
    if (!live.includes(e.fileId)) invalid()
    const removedSiblings = removedBefore.filter(
      (r) => inode(r.identity) === inode(e.identity),
    ).length
    const expected = { ...e.identity, links: e.identity.links - removedSiblings }
    const actual = await inspected(
      join(config.root, stagedRelative(op!.id, original.itemId!, e.slot)),
      config.root,
    )
    // Same inode and bytes, and no name outside the reviewed entries (link count).
    if (!same(actual, expected)) invalid()
    entries.push({ slot: e.slot, fileId: e.fileId, identity: actual })
  }
  if (!entries.length) fail(409, 'Nothing retained by this operation remains to remove.')
  entries.sort(
    (a, b) => Number(kindOf(a.slot) === 'caption') - Number(kindOf(b.slot) === 'caption'),
  )
  const files = live.map(
    (fileId) => store.one('SELECT * FROM files WHERE id=?', fileId) ?? invalid(),
  )
  if (store.one(`SELECT 1 FROM download_files WHERE file_id IN (${marks(live)}) LIMIT 1`, ...live))
    fail(409, 'Download-client payloads are excluded from filesystem actions.')
  for (const file of files) {
    const title = store.one('SELECT sample FROM titles WHERE id=?', file.title_id)
    if (!title || title.sample) fail(403, 'Sample media is excluded from lifecycle actions.')
  }
  activity(store, files)
  const locator = retainedKeepLocator(store)
  const protect: PurgeSnapshot['protect'] = {}
  for (const fileId of live) {
    // The recorded media identity, even when an earlier purge removed that name.
    const media = recorded.find((e) => e.fileId === fileId && !e.slot.startsWith('side-'))
    if (!media) invalid()
    protect[fileId] = { device: media!.identity.device, inode: media!.identity.inode }
    const protection = fileProtection(store, fileId, protect[fileId], locator)
    if (protection !== 'unprotected')
      fail(
        409,
        protection === 'kept'
          ? 'Permanent protection prevents removing one of these files.'
          : 'File protection cannot be fully verified. Nothing was removed.',
      )
  }
  const slots: PurgeSnapshot['slots'] = {}
  for (const fileId of live)
    slots[fileId] = recorded.filter((e) => e.fileId === fileId).map((e) => e.slot)
  // Every remaining name of each inode is a reviewed entry, so this is the upper bound.
  const bytes = new Map(entries.map((e) => [inode(e.identity), Number(e.identity.size)]))
  return {
    action: 'purge',
    libraryId: op!.library_id,
    configuration: config.identity,
    from: { operationId: op!.id, itemId: original.itemId! },
    files: original.files.filter((file) => live.includes(file.id)),
    fileIds: live,
    entries,
    slots,
    removedBefore: removedBefore.map((e) => e.slot),
    protect,
    bindings: bindingsDigest(store, live),
    keeps: keepsDigest(store),
    note,
    scope: scopes(op!.library_id, recorded, live),
    prior,
    retainedSince,
    dwellMs,
    policyRevision: revision,
    bytes: [...bytes.values()].reduce((a, b) => a + b, 0),
  }
}

function purgeReviewDto(row: Row): PurgeReview {
  const value = JSON.parse(row.snapshot) as PurgeSnapshot
  const count = (kind: string) => value.entries.filter((e) => kindOf(e.slot) === kind).length
  return {
    id: row.id,
    action: 'purge',
    libraryId: value.libraryId,
    operationId: value.from.operationId,
    digest: row.digest,
    expiresAt: row.expires_at,
    files: value.files,
    entries: value.entries.length,
    media: count('media'),
    aliases: count('alias'),
    captions: count('caption'),
    alreadyRemoved: value.removedBefore.length,
    bytes: value.bytes,
    retainedSince: value.retainedSince,
    eligibleAt: value.retainedSince + value.dwellMs,
    dwellDays: Math.round(value.dwellMs / DAY_MS),
    note: value.note,
    explanation: PURGE_EXPLANATION,
  }
}

export async function previewLibraryPurge(store: Store, fresh: Fresh, input: unknown) {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(purgeInput, input)
  requireLifecycleActive(store)
  requirePurgeActive(store)
  const op = operationRow(store, value.operationId)
  if (!op || op.action !== 'quarantine') fail(404, 'This retained operation is unavailable.')
  const release = claimLibrary(store, op!.library_id)
  let journal: MediaLifecycleJournal | undefined
  try {
    const config = await quarantineConfiguration(store, op!.library_id)
    lifecycleAdministrator(store, fresh)
    journal = await openLibraryJournal(store, config, () => lifecycleAdministrator(store, fresh))
    const snapshot = await capturePurge(store, fresh, op!.id, value.note, config, journal)
    if (mediaClaimConflict(store, 'lifecycle', snapshot.scope))
      fail(409, 'This media has unresolved ownership. Finish that work before review.')
    return purgeReviewDto(
      store.transaction(() => {
        lifecycleAdministrator(store, fresh)
        requireLifecycleActive(store)
        requirePurgeActive(store, snapshot.policyRevision)
        if (
          bindingsDigest(store, snapshot.fileIds) !== snapshot.bindings ||
          keepsDigest(store) !== snapshot.keeps
        )
          invalid()
        return putPreview(store, fresh, 'purge', snapshot, snapshot.note)
      }),
    )
  } finally {
    await journal?.close()
    release()
  }
}

// ---------------------------------------------------------------------------
// Outcome classification (shared with reconciliation; observation only).

const MESSAGES: Partial<Record<QuarantineState, string>> = {
  claimed: 'Prepared; nothing has been removed yet.',
  moving: 'Permanently removing the reviewed retained files now.',
  purged:
    'The reviewed retained files were permanently deleted. Catalogue records and history are kept and marked as deleted.',
  'not-moved': 'Nothing was removed. The files stay retained and recoverable.',
  partial:
    'Only some retained entries were permanently deleted. The rest stay retained and protected; nothing deleted can be restored.',
  unknown:
    'Lantern could not confirm what was removed. These files stay unavailable and protected until reconciliation. Nothing is retried.',
}
export const purgeMessage = (state: QuarantineState) => MESSAGES[state] ?? MESSAGES.unknown!
type Outcome = {
  state: QuarantineState
  message: string
  result: {
    entries: { slot: string; fileId: string; place: EntryPlace }[]
    files: Record<string, QuarantineFileState>
  }
}
/**
 * `removed` needs a verified report (in memory or as a journal receipt) AND an
 * observation that the slot and its hold are both gone. `staged` needs the exact
 * retained inode with the link count its removed siblings explain, and no hold.
 * Everything else, including a lost report, is unknown.
 */
export function classifyPurge(
  entries: { slot: string; fileId: string; identity: LifecycleIdentity }[],
  observed: PurgeObservation[] | null,
  reported: Set<string>,
  fileIds: string[],
  slots: Record<string, string[]>,
  removedBefore: string[],
  prior: Record<string, { state: string }>,
): Outcome {
  const places = entries.map((entry, index) => {
    const o = observed?.[index]
    let where: EntryPlace = 'unknown'
    if (o && o.slot === entry.slot) {
      if (reported.has(entry.slot))
        where = o.staged === 'missing' && o.hold === 'missing' ? 'removed' : 'unknown'
      else {
        const siblings = entries.filter(
          (other) => inode(other.identity) === inode(entry.identity) && reported.has(other.slot),
        ).length
        where =
          o.staged === 'matches' &&
          o.hold === 'missing' &&
          o.links === entry.identity.links - siblings
            ? 'staged'
            : 'unknown'
      }
    }
    return { slot: entry.slot, fileId: entry.fileId, place: where }
  })
  const files: Record<string, QuarantineFileState> = {}
  for (const fileId of fileIds) {
    const own = places.filter((p) => p.fileId === fileId)
    const total = slots[fileId]?.length ?? own.length
    const removed =
      own.filter((p) => p.place === 'removed').length +
      (slots[fileId] ?? []).filter((slot) => removedBefore.includes(slot)).length
    files[fileId] = own.some((p) => p.place === 'unknown')
      ? 'unknown'
      : removed === total
        ? 'purged'
        : removed === 0
          ? ((prior[fileId]?.state ?? 'quarantined') as QuarantineFileState)
          : 'partially-purged'
  }
  const state: QuarantineState = places.some((p) => p.place === 'unknown')
    ? 'unknown'
    : places.every((p) => p.place === 'removed')
      ? 'purged'
      : places.every((p) => p.place === 'staged')
        ? 'not-moved'
        : 'partial'
  return { state, message: purgeMessage(state), result: { entries: places, files } }
}

// ---------------------------------------------------------------------------
// The effect.

export type PurgeFaultPhase =
  | 'before-claim'
  | 'before-intent'
  | 'after-intent'
  | 'after-removal'
  | 'after-receipt'
  | 'before-projection'
const faults = new WeakMap<Store, (phase: PurgeFaultPhase) => void>()
/** Test-only crash injection. No HTTP field, Store option or environment variable reaches it. */
export function setPurgeFaultHook(store: Store, hook?: (phase: PurgeFaultPhase) => void) {
  if (hook) faults.set(store, hook)
  else faults.delete(store)
}
const fault = (store: Store, phase: PurgeFaultPhase) => faults.get(store)?.(phase)
export const holdName = (operationId: string, slot: string) => `.hold-${operationId}-${slot}`

async function effect(
  store: Store,
  fresh: Fresh,
  snapshot: PurgeSnapshot,
  operationId: string,
  itemId: string,
  epoch: number,
  config: QuarantineConfiguration,
  journal: MediaLifecycleJournal,
  claim: MediaClaim,
  profileId: string,
): Promise<Outcome> {
  const locator = retainedKeepLocator(store)
  const rows = () =>
    snapshot.fileIds.map(
      (fileId) => store.one('SELECT * FROM files WHERE id=?', fileId) ?? invalid(),
    )
  /** Synchronous fresh authority, settings, ownership, keeps and evidence before every step. */
  const guard = () => {
    claim.check()
    lifecycleAdministrator(store, fresh)
    requireLifecycleActive(store)
    const { dwellMs } = requirePurgeActive(store, snapshot.policyRevision)
    if (dwellMs !== snapshot.dwellMs || windowNow(store) < snapshot.retainedSince + dwellMs)
      invalid()
    const op = operationRow(store, operationId)
    if (!op || !['claimed', 'moving'].includes(op.state)) fail(409, 'This operation changed.')
    if (bindingsDigest(store, snapshot.fileIds) !== snapshot.bindings) invalid()
    // A keep added after staging, or during any wait, blocks every further removal.
    if (keepsDigest(store) !== snapshot.keeps) invalid()
    activity(store, rows())
    for (const fileId of snapshot.fileIds) {
      const row = store.one(
        'SELECT state,operation_id FROM media_file_availability WHERE file_id=?',
        fileId,
      )
      if (!row || row.state !== 'pending' || row.operation_id !== operationId) invalid()
      if (fileProtection(store, fileId, snapshot.protect[fileId], locator) !== 'unprotected')
        invalid()
    }
  }
  const base = `items/${snapshot.from.operationId}/${snapshot.from.itemId}`
  fault(store, 'before-intent')
  guard()
  for (const entry of snapshot.entries)
    if (!same(await inspected(join(config.root, base, entry.slot), config.root), entry.identity))
      invalid()
  guard()
  await journal.intent(
    {
      operationId,
      itemId,
      epoch,
      action: 'purge',
      fromOperationId: snapshot.from.operationId,
      fromItemId: snapshot.from.itemId,
      entries: snapshot.entries.map((e) => ({
        slot: e.slot,
        hold: holdName(operationId, e.slot),
        identity: e.identity,
      })),
    },
    journal.head(),
    guard,
  )
  store.transaction(() => {
    claim.check()
    persistWitness(store, snapshot.libraryId, journal.head())
    store.run(
      "UPDATE media_quarantine_operations SET state='moving',message=?,updated_at=? WHERE id=? AND state='claimed'",
      purgeMessage('moving'),
      Date.now(),
      operationId,
    )
    audit(store, operationId, profileId, 'intent', { sequence: journal.head().sequence })
  })
  fault(store, 'after-intent')
  const reported = new Set<string>()
  // Current link count per inode: each verified removal lowers its siblings' by one.
  const links = new Map(snapshot.entries.map((e) => [inode(e.identity), e.identity.links]))
  const record = async (slot: string, result: ReviewedPurgeResult) => {
    if (result.outcome !== 'purged') return
    reported.add(slot)
    const entry = snapshot.entries.find((e) => e.slot === slot)!
    links.set(inode(entry.identity), links.get(inode(entry.identity))! - 1)
    fault(store, 'after-removal')
    // Evidence, not an effect: only ownership is required to record the truth.
    await journal.receipt(
      { operationId, itemId, epoch, slot, result: 'removed' },
      journal.head(),
      () => claim.check(),
    )
    fault(store, 'after-receipt')
  }
  try {
    for (const entry of snapshot.entries) {
      guard()
      let result: ReviewedPurgeResult
      try {
        // The ONLY removal path: the helper inherits this verified flock as fd 3.
        const lifetime = await journal.effectLease(guard)
        result = await purgeReviewedEntry(
          {
            root: { path: config.root, ...config.destination },
            itemRelative: base,
            slot: entry.slot,
            hold: holdName(operationId, entry.slot),
            identity: { ...entry.identity, links: links.get(inode(entry.identity))! },
          },
          { helper: config.helper, signal: claim.signal, check: guard, lifetime },
        )
      } catch (error) {
        if (error instanceof ReviewedPurgeError && error.effect === 'not-started') break
        if (error instanceof ReviewedPurgeError && error.completedResult) {
          // Authority changed after a fully reported, closed helper: record its
          // verified result, but never grant permission for the next entry.
          await record(entry.slot, error.completedResult)
          break
        }
        break
      }
      await record(entry.slot, result)
      if (result.outcome !== 'purged') break
    }
  } catch {
    // A guard or receipt failed before another removal: observed below.
  }
  let observed: PurgeObservation[] | null = null
  try {
    observed = await journal.observePurge(operationId, itemId, () => claim.check())
  } catch {
    observed = null
  }
  const outcome = classifyPurge(
    snapshot.entries,
    observed,
    reported,
    snapshot.fileIds,
    snapshot.slots,
    snapshot.removedBefore,
    snapshot.prior,
  )
  try {
    await journal.outcome(
      { operationId, itemId, epoch, state: outcome.state as LifecycleOutcome['state'] },
      journal.head(),
      () => claim.check(),
    )
  } catch {
    // The journal stays ahead or unwritten; the projection below remains truthful.
  }
  fault(store, 'before-projection')
  return outcome
}

/** Availability after a purge: tombstones, or the exact prior owner when nothing was removed. */
export function projectPurgeFiles(
  store: Store,
  snapshot: Pick<PurgeSnapshot, 'fileIds' | 'prior'>,
  operationId: string,
  outcome: Outcome,
  onlyIfOwned?: (fileId: string) => boolean,
) {
  const now = Date.now()
  for (const fileId of snapshot.fileIds) {
    if (onlyIfOwned && !onlyIfOwned(fileId)) continue
    const state = outcome.result.files[fileId] ?? 'unknown'
    const prior = snapshot.prior[fileId]
    if (prior && state === prior.state && prior.operationId)
      setAvailability(store, fileId, prior.state, prior.operationId)
    else setAvailability(store, fileId, state, operationId)
  }
  for (const entry of outcome.result.entries)
    if (entry.place === 'removed')
      store.run(
        'INSERT OR IGNORE INTO media_purge_tombstones VALUES (?,?,?,?,?)',
        operationId,
        entry.slot,
        entry.fileId,
        kindOf(entry.slot),
        now,
      )
}

function project(
  store: Store,
  snapshot: PurgeSnapshot,
  operationId: string,
  profileId: string,
  outcome: Outcome,
  claim: MediaClaim,
  head: LifecycleJournalHead | null,
) {
  store.transaction(() => {
    claim.check()
    if (head) persistWitness(store, snapshot.libraryId, head)
    projectPurgeFiles(store, snapshot, operationId, outcome)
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
      removed: outcome.result.entries.filter((e) => e.place === 'removed').length,
      sequence: head?.sequence ?? null,
    })
  })
}

/** Nothing was attempted before a durable intent: the exact prior owner returns. */
function abandon(
  store: Store,
  snapshot: PurgeSnapshot,
  operationId: string,
  profileId: string,
  message: string,
  claim: MediaClaim,
) {
  store.transaction(() => {
    claim.check()
    for (const fileId of snapshot.fileIds) {
      const prior = snapshot.prior[fileId]
      store.run(
        'UPDATE media_file_availability SET state=?,operation_id=?,updated_at=? WHERE file_id=?',
        prior.state,
        prior.operationId,
        Date.now(),
        fileId,
      )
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

async function confirmEffect(
  store: Store,
  fresh: Fresh,
  previewId: string,
  value: { digest: string },
): Promise<string> {
  const preview = store.one('SELECT * FROM media_quarantine_previews WHERE id=?', previewId)!
  const reviewed = JSON.parse(preview.snapshot) as PurgeSnapshot
  const release = claimLibrary(store, reviewed.libraryId)
  let journal: MediaLifecycleJournal | undefined
  try {
    const config = await quarantineConfiguration(store, reviewed.libraryId)
    if (config.identity !== reviewed.configuration) fail(409, RECONCILE_FIRST)
    requireLifecycleActive(store)
    requirePurgeActive(store, reviewed.policyRevision)
    lifecycleAdministrator(store, fresh)
    journal = await openLibraryJournal(store, config, () => lifecycleAdministrator(store, fresh))
    requireReconciled(store, reviewed.libraryId, config.identity, journal)
    // Fresh evidence after the body, lock and journal waits, under the held flock.
    const checked = await capturePurge(
      store,
      fresh,
      reviewed.from.operationId,
      reviewed.note,
      config,
      journal,
    )
    if (!same(checked, reviewed)) invalid()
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
        requireLifecycleActive(store)
        requirePurgeActive(store, reviewed.policyRevision)
        if (keepsDigest(store) !== reviewed.keeps) invalid()
        if (bindingsDigest(store, reviewed.fileIds) !== reviewed.bindings) invalid()
        for (const fileId of reviewed.fileIds) {
          const row = store.one(
            'SELECT state,operation_id FROM media_file_availability WHERE file_id=?',
            fileId,
          )
          const prior = reviewed.prior[fileId]
          if (!row || row.state !== prior.state || row.operation_id !== prior.operationId) invalid()
        }
        requireReconciled(store, reviewed.libraryId, config.identity)
        if (!same(witnessOf(journalRow(store, reviewed.libraryId)), head))
          fail(409, RECONCILE_FIRST)
      },
      acquired(reference) {
        epoch = Number(setting(store, 'media_lifecycle_epoch')) + 1
        store.run("UPDATE settings SET value=? WHERE key='media_lifecycle_epoch'", String(epoch))
        const actor = lifecycleAdministrator(store, fresh)
        const now = Date.now()
        store.run(
          'INSERT INTO media_quarantine_operations(id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at,result) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          operationId,
          previewId,
          actor.id,
          actor.accountId,
          reviewed.libraryId,
          'purge',
          epoch,
          JSON.stringify({ ...reviewed, itemId }),
          'claimed',
          purgeMessage('claimed'),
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
        for (const fileId of reviewed.fileIds)
          setAvailability(store, fileId, 'pending', operationId)
        audit(store, operationId, actor.id, 'claimed', {
          action: 'purge',
          files: reviewed.fileIds.length,
          entries: reviewed.entries.length,
        })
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
        // Before a durable intent nothing was attempted; a crash here leaves 'claimed'.
        if (!journal.item(operationId, itemId)) {
          abandon(
            store,
            reviewed,
            operationId,
            actorId,
            error instanceof HttpError
              ? `${purgeMessage('not-moved')} ${error.message}`
              : purgeMessage('not-moved'),
            claim,
          )
          return operationId
        }
        throw error
      }
      let head: LifecycleJournalHead | null = null
      try {
        head = journal.head()
      } catch {
        head = null
      }
      project(store, reviewed, operationId, actorId, outcome, claim, head)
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

export async function confirmLibraryPurge(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): Promise<QuarantineReceipt> {
  ensureQuarantineSchema(store)
  const actor = lifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  const preview = store.one(
    "SELECT * FROM media_quarantine_previews WHERE id=? AND profile_id=? AND account_id=? AND action='purge'",
    previewId,
    actor.id,
    actor.accountId,
  )
  if (!preview) fail(404, 'This review is unavailable.')
  if (preview!.digest !== value.digest) fail(409, 'This review changed. Review again.')
  const pending = running(store).confirms.get(previewId)
  if (pending) return receipt(store, await pending, true)
  if (preview!.confirmed_at !== null) {
    // Exact replay reports the stored operation now; it never repeats a removal.
    lifecycleAdministrator(store, fresh)
    return receipt(store, preview!.operation_id, true)
  }
  if (preview!.expires_at <= Date.now()) fail(409, 'This review expired. Review again.')
  const work = confirmEffect(store, fresh, previewId, value)
  running(store).confirms.set(previewId, work)
  try {
    return receipt(store, await work, false)
  } finally {
    running(store).confirms.delete(previewId)
  }
}

// ---------------------------------------------------------------------------
// Advisory DTO fields; every review re-establishes all facts.

export function withPurgeFields(store: Store, operation: QuarantineOperation): QuarantineOperation {
  if (operation.action !== 'quarantine') return operation
  const row = operationRow(store, operation.id)
  if (!row || row.state !== 'quarantined')
    return { ...operation, purgeable: false, purgeEligibleAt: null }
  const policy = policyRow(store)
  const since = Number(
    store.one('SELECT MAX(at) at FROM media_quarantine_audit WHERE operation_id=?', row.id)?.at ??
      Number.NaN,
  )
  const eligibleAt = Number.isFinite(since) ? since + Number(policy.dwell_ms) : null
  const owned = operation.files.every((file) => {
    const current = store.one(
      `SELECT a.state,a.operation_id,o.action,o.snapshot FROM media_file_availability a
       JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`,
      file.id,
    )
    if (!current) return false
    if (current.operation_id === row.id) return current.state === 'quarantined'
    return (
      current.action === 'purge' &&
      ['quarantined', 'partially-purged', 'purged'].includes(current.state) &&
      JSON.parse(current.snapshot).from?.operationId === row.id
    )
  })
  const remaining = operation.files.some((file) => file.state !== 'purged')
  return {
    ...operation,
    purgeEligibleAt: eligibleAt,
    purgeable:
      policy.state === 'active' &&
      eligible(store, policy.profile_id, policy.account_id) &&
      owned &&
      remaining &&
      !operation.inProgress &&
      eligibleAt !== null &&
      windowNow(store) >= eligibleAt,
  }
}
