/**
 * Explicit, reviewed reconciliation of one library's quarantine journal with
 * the database (docs/library-quarantine.md). It observes the validated journal
 * and both locations under the journal flock; it never replays an intention,
 * moves, recovers or deletes a file. Confirmation re-observes under a fresh
 * flock and adopts exactly the reviewed projection. An old lifecycle owner is
 * retired only when its id, owner and complete scope match immutable operation
 * evidence, its lease lapsed, and the held flock proves no helper of it is
 * alive; an unrelated conflict rolls that retirement back atomically.
 * A purge is observed from its verified removal receipts and private holds
 * (docs/library-purge.md); a missing receipt stays unknown, and nothing is
 * ever removed, retried or rematerialized here.
 */
import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { z } from 'zod'
import {
  QUARANTINE_LIMITS as LIMITS,
  RECONCILIATION_EXPLANATION,
  type LifecycleLibrary,
  type LifecycleStatus,
  type QuarantineFile,
  type QuarantineFileState,
  type QuarantineState,
  type ReconciliationReason,
  type ReconciliationReceipt,
  type ReconciliationReview,
  DISABLE_EXPLANATION,
  ENABLE_EXPLANATION,
} from '../lib/media-quarantine.ts'
import { LIBRARY_ID_PATTERN } from '../lib/library-sources.ts'
import { Store, fail, id, type Row, HttpError } from './store.ts'
import { resolveLibraries } from './library-sources.ts'
import { quarantineConfiguration, type QuarantineConfiguration } from './quarantine-config.ts'
import { ensureQuarantineSchema } from './media-quarantine-state.ts'
import { acquireMediaClaim, type MediaClaimResource } from './media-claims.ts'
import {
  lifecycleIdentity,
  type LifecycleEntry,
  type LifecycleIdentity,
  type LifecycleJournalHead,
  type MediaLifecycleJournal,
  type PurgeIntent,
  type PurgeObservation,
} from './media-lifecycle-journal.ts'
import {
  classifyPurge,
  projectPurgeFiles,
  purgeMessage,
  type PurgeSnapshot,
} from './media-purge.ts'
import { lifecycleAdministrator, lifecyclePolicy, type Fresh } from './media-lifecycle-policy.ts'
import {
  claimLibrary,
  confirmSchema,
  databaseReconcileReasons,
  journalRow,
  openLibraryJournal,
  parse,
  place,
  putPreview,
  running,
  setAvailability,
  setting,
  stagedRelative,
  witnessOf,
  type EntryPlace,
  type Observation,
  type Snapshot,
} from './media-quarantine.ts'

type Item = {
  operationId: string
  itemId: string | null
  action: 'quarantine' | 'recover' | 'purge'
  recorded: QuarantineState | null
  inJournal: boolean
  epoch: number
  at: number
  target: { operationId: string; itemId: string } | null
  observed: (Observation | PurgeObservation)[] | null
  state: QuarantineState
  entries: { slot: string; fileId: string; place: EntryPlace }[]
  files: QuarantineFile[]
  fileStates: Record<string, QuarantineFileState>
  mapped: boolean
  scope: MediaClaimResource[]
  retire: { id: string; owner: string } | null
  /** Immutable evidence for an operation the database never recorded. */
  evidence: unknown
}
type ReconcileSnapshot = {
  libraryId: string
  configuration: string
  head: LifecycleJournalHead
  witness: LifecycleJournalHead
  nonce: string
  reasons: ReconciliationReason[]
  epoch: number
  items: Item[]
}
const librarySchema = z.object({ libraryId: z.string().regex(LIBRARY_ID_PATTERN) }).strict()
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const BLOCKING: ReconciliationReason[] = [
  'journal-ahead',
  'restored-database',
  'configuration-changed',
  'unfinished-operation',
]
const REVIEWABLE = ['claimed', 'moving', 'interrupted', 'unknown']

/** Unknown history is re-observed only while it still owns a current projection. */
function needsReview(store: Store, op: Row) {
  if (op.state !== 'unknown') return REVIEWABLE.includes(op.state)
  const snapshot = JSON.parse(op.snapshot) as Snapshot & { unmapped?: boolean }
  if (snapshot.unmapped || !snapshot.fileIds?.length) return true
  return snapshot.fileIds.some((fileId) => {
    const current = store.one(
      `SELECT a.operation_id,o.epoch FROM media_file_availability a
       LEFT JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`,
      fileId,
    )
    return (
      !current ||
      current.operation_id === op.id ||
      current.epoch == null ||
      Number(current.epoch) < Number(op.epoch)
    )
  })
}

/** Metadata-only observation for a recorded operation that never wrote an intent. */
async function observeUnwritten(
  config: QuarantineConfiguration,
  operationId: string,
  itemId: string,
  entries: LifecycleEntry[],
): Promise<Observation[]> {
  const at = async (path: string, expected: LifecycleIdentity) => {
    try {
      const s = await lstat(path, { bigint: true })
      return s.isFile() && !s.isSymbolicLink() && same(lifecycleIdentity(s), expected)
        ? ('matches' as const)
        : ('changed' as const)
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT'
        ? ('missing' as const)
        : ('unsafe' as const)
    }
  }
  const out: Observation[] = []
  for (const entry of entries)
    out.push({
      slot: entry.slot,
      source: await at(join(config.sourceRoot, entry.sourceRelative), entry.identity),
      staged: await at(
        join(config.root, stagedRelative(operationId, itemId, entry.slot)),
        entry.identity,
      ),
    })
  return out
}
function classify(
  action: 'quarantine' | 'recover',
  observed: Observation[] | null,
  all: LifecycleEntry[],
  fileIds: string[],
) {
  const entries = all.map((entry, index) => ({
    slot: entry.slot,
    fileId: entry.fileId,
    place:
      observed?.[index] && observed[index].slot === entry.slot
        ? place(observed[index])
        : ('unknown' as EntryPlace),
  }))
  const fileStates: Record<string, QuarantineFileState> = {}
  for (const fileId of fileIds) {
    const own = entries.filter((e) => e.fileId === fileId)
    fileStates[fileId] = own.some((e) => e.place === 'unknown')
      ? 'unknown'
      : own.every((e) => e.place === 'original')
        ? 'available'
        : own.every((e) => e.place === 'staged')
          ? 'quarantined'
          : 'partial'
  }
  let state: QuarantineState
  if (entries.some((e) => e.place === 'unknown')) state = 'unknown'
  else if (entries.every((e) => e.place === 'original'))
    state = action === 'quarantine' ? 'not-moved' : 'recovered'
  else if (entries.every((e) => e.place === 'staged'))
    state = action === 'quarantine' ? 'quarantined' : 'not-moved'
  else state = 'partial'
  if (state === 'unknown')
    for (const key of Object.keys(fileStates))
      if (fileStates[key] === 'available') fileStates[key] = 'unknown'
  return { entries, fileStates, state }
}
function scopeOf(libraryId: string, entries: LifecycleEntry[], fileIds: string[]) {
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
  return [...map.values()]
}
function claimResources(store: Store, claimId: string) {
  return store
    .all(
      'SELECT scope,target_id,library_id,device,inode FROM media_claim_resources WHERE claim_id=? ORDER BY ordinal',
      claimId,
    )
    .map((r) => ({
      kind: r.scope,
      id: r.target_id,
      libraryId: r.library_id ?? undefined,
      device: r.device ?? undefined,
      inode: r.inode ?? undefined,
    }))
}
const normal = (scope: MediaClaimResource[]) =>
  JSON.stringify(
    scope.map((r) => ({
      kind: r.kind,
      id: r.id,
      libraryId: r.kind === 'library' ? r.id : r.libraryId,
      device: r.device,
      inode: r.inode,
    })),
  )
/** Exact old lifecycle owner of this operation, or null when it was already released. */
function retirement(store: Store, op: Row, snapshot: Snapshot) {
  if (!op.claim_id || !op.claim_owner) return null
  const claim = store.one('SELECT * FROM media_claims WHERE id=?', op.claim_id)
  if (!claim) return null
  if (
    claim.owner !== op.claim_owner ||
    claim.kind !== 'lifecycle' ||
    normal(claimResources(store, claim.id)) !== normal(snapshot.scope)
  )
    fail(409, 'An unrelated owner protects this operation. Nothing was retired or changed.')
  if (claim.lease_until > Date.now())
    fail(
      409,
      'Another server process still renews this operation. Wait for it to finish; nothing was changed.',
    )
  return { id: claim.id as string, owner: claim.owner as string }
}

function proveFiles(
  store: Store,
  config: QuarantineConfiguration,
  entries: LifecycleEntry[],
): { fileIds: string[]; files: QuarantineFile[] } | null {
  const fileIds: string[] = []
  for (const entry of entries) {
    const path = join(config.sourceRoot, entry.sourceRelative)
    if (entry.slot.startsWith('side-')) {
      if (!store.one('SELECT 1 FROM subtitles WHERE file_id=? AND path=?', entry.fileId, path))
        return null
      continue
    }
    const file = store.one(
      "SELECT * FROM files WHERE id=? AND path=? AND library_id=? AND source='library'",
      entry.fileId,
      path,
      config.libraryId,
    )
    if (
      !file ||
      !store.one(
        'SELECT 1 FROM catalogued_file_identities WHERE file_id=? AND device=? AND inode=? LIMIT 1',
        entry.fileId,
        entry.identity.device,
        entry.identity.inode,
      )
    )
      return null
    fileIds.push(entry.fileId)
  }
  const files: QuarantineFile[] = []
  for (const fileId of fileIds) {
    const file = store.one('SELECT * FROM files WHERE id=?', fileId)!
    const title = store.one('SELECT id,name,sample FROM titles WHERE id=?', file.title_id)
    if (!title || title.sample) return null
    const episode = file.episode_id
      ? store.one('SELECT name,season,number FROM episodes WHERE id=?', file.episode_id)
      : null
    const media = entries.find((e) => e.fileId === fileId && !e.slot.startsWith('side-'))!
    files.push({
      id: fileId,
      titleId: title.id,
      title: title.name,
      episode: episode ? `S${episode.season} E${episode.number} · ${episode.name}` : null,
      libraryId: config.libraryId,
      bytes: Number(media.identity.size),
      aliases: entries.filter(
        (e) =>
          !e.slot.startsWith('side-') &&
          e.identity.device === media.identity.device &&
          e.identity.inode === media.identity.inode,
      ).length,
      captions: entries.filter((e) => e.fileId === fileId && e.slot.startsWith('side-')).length,
    })
  }
  return { fileIds, files }
}

/** A recorded purge whose intent never reached the journal attempted nothing. */
async function unwrittenPurge(
  store: Store,
  config: QuarantineConfiguration,
  op: Row,
  snapshot: PurgeSnapshot & { itemId: string },
): Promise<Item> {
  const base = `items/${snapshot.from.operationId}/${snapshot.from.itemId}`
  const entries: Item['entries'] = []
  for (const entry of snapshot.entries) {
    let place: EntryPlace = 'unknown'
    try {
      const s = await lstat(join(config.root, base, entry.slot), { bigint: true })
      if (s.isFile() && !s.isSymbolicLink() && same(lifecycleIdentity(s), entry.identity))
        place = 'staged'
    } catch {
      place = 'unknown'
    }
    entries.push({ slot: entry.slot, fileId: entry.fileId, place })
  }
  const unknown = entries.some((e) => e.place === 'unknown')
  const fileStates: Record<string, QuarantineFileState> = {}
  for (const fileId of snapshot.fileIds)
    fileStates[fileId] = entries.some((e) => e.fileId === fileId && e.place === 'unknown')
      ? 'unknown'
      : (snapshot.prior[fileId]?.state as QuarantineFileState)
  return {
    operationId: op.id,
    itemId: snapshot.itemId,
    action: 'purge',
    recorded: op.state,
    inJournal: false,
    epoch: op.epoch,
    at: op.created_at,
    target: snapshot.from,
    observed: null,
    state: unknown ? 'unknown' : 'not-moved',
    entries,
    files: snapshot.files,
    fileStates,
    mapped: true,
    scope: snapshot.scope,
    retire: retirement(store, op, snapshot as unknown as Snapshot),
    evidence: null,
  }
}

/** Observation of a journaled purge: receipts and holds only; never an effect. */
async function purgeItem(
  store: Store,
  config: QuarantineConfiguration,
  journal: MediaLifecycleJournal,
  intent: PurgeIntent,
  removed: string[],
  op: Row | undefined,
  ops: Map<string, Row>,
  mappedFiles: Map<string, { fileIds: string[]; files: QuarantineFile[] }>,
  record: NonNullable<ReturnType<MediaLifecycleJournal['item']>>,
  check: () => void,
): Promise<Item> {
  const target = { operationId: intent.fromOperationId, itemId: intent.fromItemId }
  const quarantine = journal.item(target.operationId, target.itemId)!.intent.payload.value as {
    entries: LifecycleEntry[]
  }
  const fileOf = new Map(quarantine.entries.map((e) => [e.slot, e.fileId]))
  const entries = intent.entries.map((e) => ({
    slot: e.slot,
    fileId: fileOf.get(e.slot)!,
    identity: e.identity,
  }))
  const observed = await journal.observePurge(intent.operationId, intent.itemId, check)
  const snapshot = op ? (JSON.parse(op.snapshot) as PurgeSnapshot & { unmapped?: boolean }) : null
  // Earlier purges of the same retained item, by their own verified receipts.
  const removedBefore = journal
    .knownItems()
    .filter(
      (k) =>
        k.intent.action === 'purge' &&
        k.intent.fromOperationId === target.operationId &&
        k.intent.epoch < intent.epoch,
    )
    .flatMap((k) => k.removed)
  const fileIds = [...new Set(entries.map((e) => e.fileId))]
  const slots: Record<string, string[]> = {}
  for (const fileId of fileIds)
    slots[fileId] = quarantine.entries.filter((e) => e.fileId === fileId).map((e) => e.slot)
  const parent = ops.get(target.operationId)
  const parentSnapshot = parent
    ? (JSON.parse(parent.snapshot) as Snapshot & { unmapped?: boolean })
    : null
  // A backup can predate BOTH operations. The same survey has already
  // proved the quarantine's mapping from its earlier journal entry.
  const parentMapping =
    parentSnapshot && !parentSnapshot.unmapped
      ? { fileIds: parentSnapshot.fileIds, files: parentSnapshot.files }
      : mappedFiles.get(target.operationId)
  const mapping =
    snapshot && !snapshot.unmapped
      ? { fileIds: snapshot.fileIds, files: snapshot.files }
      : parentMapping
        ? { fileIds, files: parentMapping.files.filter((f) => fileIds.includes(f.id)) }
        : null
  const outcome = classifyPurge(
    entries,
    observed,
    new Set(removed),
    fileIds,
    slots,
    removedBefore,
    snapshot?.prior ?? {},
  )
  const scope =
    snapshot?.scope ?? (mapping ? scopeOf(config.libraryId, quarantine.entries, fileIds) : [])
  return {
    operationId: intent.operationId,
    itemId: intent.itemId,
    action: 'purge',
    recorded: op?.state ?? null,
    inJournal: true,
    epoch: intent.epoch,
    at: record.intent.at,
    target,
    observed,
    state: outcome.state,
    entries: outcome.result.entries,
    files: mapping?.files ?? [],
    fileStates: outcome.result.files,
    mapped: !!mapping,
    scope,
    retire: op && snapshot ? retirement(store, op, snapshot as unknown as Snapshot) : null,
    evidence: op
      ? null
      : {
          action: 'purge',
          libraryId: config.libraryId,
          configuration: config.identity,
          files: mapping?.files ?? [],
          fileIds,
          entries,
          slots,
          removedBefore,
          from: target,
          itemId: intent.itemId,
          scope,
          prior: {},
          note: 'Recorded by reconciliation from journal evidence.',
          reconciled: true,
          unmapped: !mapping,
        },
  }
}

async function survey(
  store: Store,
  fresh: Fresh,
  config: QuarantineConfiguration,
  journal: MediaLifecycleJournal,
): Promise<ReconcileSnapshot> {
  const libraryId = config.libraryId,
    check = () => lifecycleAdministrator(store, fresh)
  const witness = witnessOf(journalRow(store, libraryId)),
    head = journal.head()
  const reasons = new Set<ReconciliationReason>(
    databaseReconcileReasons(store, libraryId, config.identity),
  )
  if (!same(head, witness)) reasons.add('journal-ahead')
  const known = journal.knownItems()
  if (reasons.has('configuration-changed') && known.length)
    fail(
      409,
      'This library’s recovery storage or folder changed while retained evidence exists. Restore the previous configuration; nothing was changed.',
    )
  const ops = new Map(
    store
      .all('SELECT * FROM media_quarantine_operations WHERE library_id=?', libraryId)
      .map((row) => [row.id as string, row]),
  )
  const items: Item[] = []
  const mappedFiles = new Map<string, { fileIds: string[]; files: QuarantineFile[] }>()
  const seen = new Set<string>()
  let epoch = Number(setting(store, 'media_lifecycle_epoch'))
  for (const entry of known) {
    epoch = Math.max(epoch, entry.intent.epoch)
    const record = journal.item(entry.intent.operationId, entry.intent.itemId)!
    const op = ops.get(entry.intent.operationId)
    const after =
      record.intent.sequence > witness.sequence ||
      (record.outcome?.sequence ?? 0) > witness.sequence ||
      Object.values(record.receipts ?? {}).some((r) => r.sequence > witness.sequence)
    // Settled before the database witness: already projected consistently.
    if (op && !after && !needsReview(store, op)) continue
    seen.add(entry.intent.operationId)
    if (entry.intent.action === 'purge') {
      items.push(
        await purgeItem(
          store,
          config,
          journal,
          entry.intent,
          entry.removed,
          op,
          ops,
          mappedFiles,
          record,
          check,
        ),
      )
      continue
    }
    const intent = entry.intent
    const target =
      intent.action === 'quarantine'
        ? { operationId: intent.operationId, itemId: intent.itemId }
        : { operationId: intent.fromOperationId, itemId: intent.fromItemId }
    const from = journal.item(target.operationId, target.itemId)?.intent.payload.value as
      { entries: LifecycleEntry[] } | undefined
    const all = from?.entries ?? []
    const observed = all.length
      ? ((await journal.observe(target.operationId, target.itemId, check)) as Observation[])
      : null
    let mapping: { fileIds: string[]; files: QuarantineFile[] } | null = null
    let snapshot: (Snapshot & { unmapped?: boolean }) | null = null
    if (op) {
      snapshot = JSON.parse(op.snapshot)
      if (!snapshot!.unmapped) mapping = { fileIds: snapshot!.fileIds, files: snapshot!.files }
    } else if (intent.action === 'quarantine') {
      mapping = proveFiles(store, config, all)
    } else {
      const parent = ops.get(target.operationId)
      const parentSnapshot = parent
        ? (JSON.parse(parent.snapshot) as Snapshot & { unmapped?: boolean })
        : null
      mapping =
        parentSnapshot && !parentSnapshot.unmapped
          ? { fileIds: parentSnapshot.fileIds, files: parentSnapshot.files }
          : (mappedFiles.get(target.operationId) ?? null)
    }
    if (mapping) mappedFiles.set(intent.operationId, mapping)
    const fileIds = mapping?.fileIds ?? []
    const { entries, fileStates, state } = classify(intent.action, observed, all, fileIds)
    const scope = mapping ? scopeOf(libraryId, all, fileIds) : []
    items.push({
      operationId: intent.operationId,
      itemId: intent.itemId,
      action: intent.action,
      recorded: op?.state ?? null,
      inJournal: true,
      epoch: intent.epoch,
      at: record.intent.at,
      target,
      observed,
      state,
      entries,
      files: mapping?.files ?? [],
      fileStates,
      mapped: !!mapping,
      scope,
      retire: op && snapshot ? retirement(store, op, snapshot) : null,
      evidence: op
        ? null
        : {
            action: intent.action,
            libraryId,
            configuration: config.identity,
            files: mapping?.files ?? [],
            fileIds,
            entries: intent.action === 'quarantine' ? all : [],
            itemId: intent.itemId,
            scope,
            prior: {},
            ...(intent.action === 'recover' ? { from: target } : {}),
            note: 'Recorded by reconciliation from journal evidence.',
            reconciled: true,
            unmapped: !mapping,
          },
    })
  }
  // Recorded operations that never reached the journal: nothing moved by them.
  for (const op of ops.values()) {
    if (seen.has(op.id) || !needsReview(store, op)) continue
    if (running(store).operations.has(op.id)) continue
    const snapshot = JSON.parse(op.snapshot) as Snapshot & { itemId?: string; unmapped?: boolean }
    if (op.action === 'purge' && !snapshot.unmapped && snapshot.itemId) {
      items.push(
        await unwrittenPurge(
          store,
          config,
          op,
          snapshot as unknown as PurgeSnapshot & { itemId: string },
        ),
      )
      continue
    }
    if (snapshot.unmapped || !snapshot.itemId) {
      items.push({
        operationId: op.id,
        itemId: null,
        action: op.action,
        recorded: op.state,
        inJournal: false,
        epoch: op.epoch,
        at: op.created_at,
        target: null,
        observed: null,
        state: 'unknown',
        entries: [],
        files: [],
        fileStates: {},
        mapped: false,
        scope: [],
        retire: null,
        evidence: null,
      })
      continue
    }
    const target =
      op.action === 'quarantine'
        ? { operationId: op.id, itemId: snapshot.itemId }
        : (snapshot.from ?? null)
    const all =
      op.action === 'quarantine'
        ? snapshot.entries
        : ((
            (target && journal.item(target.operationId, target.itemId)?.intent.payload.value) as
              { entries: LifecycleEntry[] } | undefined
          )?.entries ?? [])
    const observed =
      op.action === 'quarantine'
        ? await observeUnwritten(config, op.id, snapshot.itemId, all)
        : target && all.length
          ? ((await journal.observe(target.operationId, target.itemId, check)) as Observation[])
          : null
    const classified = classify(op.action, observed, all, snapshot.fileIds)
    // No intent means no move: anything but an exact original is unknown.
    const state: QuarantineState =
      classified.state === 'unknown'
        ? 'unknown'
        : op.action === 'quarantine'
          ? classified.state === 'not-moved'
            ? 'not-moved'
            : 'unknown'
          : 'not-moved'
    let fileStates = classified.fileStates
    if (op.action === 'recover' && state === 'not-moved') {
      fileStates = {}
      for (const fileId of snapshot.fileIds)
        fileStates[fileId] = (snapshot.prior[fileId]?.state ?? 'unknown') as QuarantineFileState
    }
    if (op.action === 'quarantine' && state === 'unknown')
      for (const key of Object.keys(fileStates))
        if (fileStates[key] === 'available') fileStates[key] = 'unknown'
    items.push({
      operationId: op.id,
      itemId: snapshot.itemId,
      action: op.action,
      recorded: op.state,
      inJournal: false,
      epoch: op.epoch,
      at: op.created_at,
      target,
      observed,
      state,
      entries: classified.entries,
      files: snapshot.files,
      fileStates,
      mapped: true,
      scope: snapshot.scope,
      retire: retirement(store, op, snapshot),
      evidence: null,
    })
  }
  if (items.length > LIMITS.reconcileItems)
    fail(413, 'Too many unresolved operations for one review. Existing files are preserved.')
  const reviewReasons = [...reasons]
  if (items.some((item) => item.recorded === 'unknown')) reviewReasons.push('unknown-operation')
  if (!reviewReasons.length) fail(409, 'This library does not need reconciliation.')
  return {
    libraryId,
    configuration: config.identity,
    head,
    witness,
    nonce: setting(store, 'media_lifecycle_restored'),
    reasons: reviewReasons,
    epoch,
    items,
  }
}

function reviewDto(row: Row): ReconciliationReview {
  const value = JSON.parse(row.snapshot) as ReconcileSnapshot
  return {
    id: row.id,
    libraryId: value.libraryId,
    digest: row.digest,
    expiresAt: row.expires_at,
    reasons: value.reasons,
    items: value.items.map((item) => ({
      operationId: item.operationId,
      action: item.action,
      recorded: item.recorded,
      observed: item.state,
      files: item.files,
      mapped: item.mapped,
      retiresOwner: !!item.retire,
    })),
    explanation: RECONCILIATION_EXPLANATION,
  }
}

export async function previewReconciliation(store: Store, fresh: Fresh, input: unknown) {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const value = parse(librarySchema, input)
  const release = claimLibrary(store, value.libraryId)
  let journal: MediaLifecycleJournal | undefined
  try {
    const config = await quarantineConfiguration(store, value.libraryId)
    journal = await openLibraryJournal(store, config, () => lifecycleAdministrator(store, fresh))
    const snapshot = await survey(store, fresh, config, journal)
    return reviewDto(
      store.transaction(() => {
        lifecycleAdministrator(store, fresh)
        if (!same(witnessOf(journalRow(store, value.libraryId)), snapshot.witness))
          fail(409, 'Recovery evidence changed during review. Review again.')
        return putPreview(store, fresh, 'reconcile', snapshot, '')
      }),
    )
  } finally {
    await journal?.close()
    release()
  }
}

function receiptOf(snapshot: ReconcileSnapshot, replayed: boolean): ReconciliationReceipt {
  return {
    libraryId: snapshot.libraryId,
    replayed,
    items: snapshot.items.map((item) => ({ operationId: item.operationId, state: item.state })),
  }
}
const MESSAGE: Partial<Record<QuarantineState, string>> = {
  quarantined: 'Reconciled: the reviewed files are retained in private recovery storage.',
  recovered: 'Reconciled: the retained files are at their exact original locations.',
  'not-moved': 'Reconciled: nothing was moved by this operation.',
  partial: 'Reconciled: only some files moved. Every file was preserved where it was observed.',
  unknown:
    'Reconciled as unknown: these files stay unavailable and protected. Existing evidence is preserved.',
}

export async function confirmReconciliation(
  store: Store,
  fresh: Fresh,
  previewId: string,
  input: unknown,
): Promise<ReconciliationReceipt> {
  ensureQuarantineSchema(store)
  const actor = lifecycleAdministrator(store, fresh)
  const value = parse(confirmSchema, input)
  const preview =
    store.one(
      "SELECT * FROM media_quarantine_previews WHERE id=? AND profile_id=? AND account_id=? AND action='reconcile'",
      previewId,
      actor.id,
      actor.accountId,
    ) ?? fail(404, 'This review is unavailable.')
  if (preview.digest !== value.digest) fail(409, 'This review changed. Review again.')
  const reviewed = JSON.parse(preview.snapshot) as ReconcileSnapshot
  if (preview.confirmed_at !== null) return receiptOf(reviewed, true)
  if (preview.expires_at <= Date.now()) fail(409, 'This review expired. Review again.')
  const release = claimLibrary(store, reviewed.libraryId)
  let journal: MediaLifecycleJournal | undefined
  try {
    const config = await quarantineConfiguration(store, reviewed.libraryId)
    if (config.identity !== reviewed.configuration)
      fail(409, 'Library configuration changed. Review again.')
    journal = await openLibraryJournal(store, config, () => lifecycleAdministrator(store, fresh))
    // Same flock owner class, fresh observation: the review must still be exact.
    const fresher = await survey(store, fresh, config, journal)
    if (!same(fresher, reviewed))
      fail(409, 'Recovery evidence changed after this review. Review again.')
    const scope = new Map<string, MediaClaimResource>()
    for (const item of reviewed.items)
      for (const resource of item.scope) scope.set(JSON.stringify(resource), resource)
    if (scope.size > 64)
      fail(413, 'Too many files for one reconciliation. Existing files are preserved.')
    const stale = () => {
      const actor = lifecycleAdministrator(store, fresh)
      const now = store.one('SELECT * FROM media_quarantine_previews WHERE id=?', previewId)
      if (
        !now ||
        now.confirmed_at !== null ||
        now.digest !== value.digest ||
        now.expires_at <= Date.now()
      )
        fail(409, 'This review changed or expired. Review again.')
      if (!same(witnessOf(journalRow(store, reviewed.libraryId)), reviewed.witness))
        fail(409, 'Recovery evidence changed after this review. Review again.')
      if (setting(store, 'media_lifecycle_restored') !== reviewed.nonce)
        fail(409, 'The database was restored again. Review again.')
      for (const item of reviewed.items) {
        const op = store.one(
          'SELECT state FROM media_quarantine_operations WHERE id=?',
          item.operationId,
        )
        if ((op?.state ?? null) !== item.recorded) fail(409, 'An operation changed. Review again.')
      }
      return actor
    }
    const apply = (profileId: string) => {
      const now = Date.now()
      for (const item of reviewed.items) {
        const message =
          item.action === 'purge'
            ? `Reconciled: ${purgeMessage(item.state)}`
            : (MESSAGE[item.state] ?? MESSAGE.unknown!)
        const result = { entries: item.entries, files: item.fileStates, reconciled: true }
        if (item.recorded !== null)
          store.run(
            'UPDATE media_quarantine_operations SET state=?,message=?,result=?,updated_at=? WHERE id=?',
            item.state,
            message,
            JSON.stringify(result),
            now,
            item.operationId,
          )
        else
          store.run(
            'INSERT INTO media_quarantine_operations(id,preview_id,profile_id,account_id,library_id,action,epoch,snapshot,state,message,claim_id,claim_owner,created_at,updated_at,result) VALUES (?,NULL,?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)',
            item.operationId,
            profileId,
            actor.accountId,
            reviewed.libraryId,
            item.action,
            item.epoch,
            JSON.stringify(item.evidence),
            item.state,
            item.mapped
              ? message
              : 'Journal evidence the database cannot map exactly. Retained files stay protected.',
            item.at,
            now,
            JSON.stringify({ ...result, unmapped: !item.mapped }),
          )
        const ownsProjection = (fileId: string) => {
          if (!store.one('SELECT 1 FROM files WHERE id=?', fileId)) return false
          const current = store.one(
            `SELECT a.operation_id,o.epoch FROM media_file_availability a
               LEFT JOIN media_quarantine_operations o ON o.id=a.operation_id WHERE a.file_id=?`,
            fileId,
          )
          if (
            current &&
            current.operation_id !== item.operationId &&
            (current.epoch == null || Number(current.epoch) >= item.epoch)
          )
            return false
          return true
        }
        if (item.mapped) {
          if (item.action === 'purge' && !item.inJournal) {
            const op = store.one(
              'SELECT snapshot FROM media_quarantine_operations WHERE id=?',
              item.operationId,
            )!
            // No journal intent means no deletion was attempted. Restore the
            // exact prior owner too, as the live no-effect projection does.
            projectPurgeFiles(
              store,
              JSON.parse(op.snapshot) as PurgeSnapshot,
              item.operationId,
              { state: item.state, message, result },
              ownsProjection,
            )
          } else {
            for (const [fileId, state] of Object.entries(item.fileStates))
              if (ownsProjection(fileId)) setAvailability(store, fileId, state, item.operationId)
          }
        }
        // Verified removals observed now become immutable tombstones; never undone.
        if (item.mapped && item.action === 'purge')
          for (const entry of item.entries)
            if (entry.place === 'removed')
              store.run(
                'INSERT OR IGNORE INTO media_purge_tombstones VALUES (?,?,?,?,?)',
                item.operationId,
                entry.slot,
                entry.fileId,
                entry.slot === 'main'
                  ? 'media'
                  : entry.slot.startsWith('alias-')
                    ? 'alias'
                    : 'caption',
                now,
              )
        store.run(
          'INSERT INTO media_quarantine_audit VALUES (?,?,?,?,?,?)',
          id(),
          item.operationId,
          profileId,
          'reconciled',
          JSON.stringify({ recorded: item.recorded, state: item.state, retired: !!item.retire }),
          now,
        )
      }
      store.run(
        `INSERT INTO media_quarantine_journals VALUES (?,?,?,?,?,?) ON CONFLICT(library_id) DO UPDATE SET
           configuration=excluded.configuration,sequence=excluded.sequence,hash=excluded.hash,
           updated_at=excluded.updated_at,restore_token=excluded.restore_token`,
        reviewed.libraryId,
        reviewed.configuration,
        reviewed.head.sequence,
        reviewed.head.hash,
        now,
        reviewed.nonce,
      )
      if (Number(setting(store, 'media_lifecycle_epoch')) < reviewed.epoch)
        store.run(
          "UPDATE settings SET value=? WHERE key='media_lifecycle_epoch'",
          String(reviewed.epoch),
        )
      store.run(
        'UPDATE media_quarantine_previews SET confirmed_at=?,operation_id=NULL WHERE id=?',
        now,
        previewId,
      )
    }
    const retire = () => {
      for (const item of reviewed.items) {
        if (!item.retire) continue
        const claim = store.one(
          'SELECT * FROM media_claims WHERE id=? AND owner=?',
          item.retire.id,
          item.retire.owner,
        )
        const op = store.one(
          'SELECT * FROM media_quarantine_operations WHERE id=?',
          item.operationId,
        )
        // Exact immutable evidence, a lapsed lease, and the held flock.
        if (
          !claim ||
          !op ||
          op.claim_id !== item.retire.id ||
          op.claim_owner !== item.retire.owner ||
          claim.kind !== 'lifecycle' ||
          claim.lease_until > Date.now() ||
          normal(claimResources(store, claim.id)) !== normal(JSON.parse(op.snapshot).scope)
        )
          fail(409, 'An old owner changed. Nothing was retired; review again.')
        store.run(
          'DELETE FROM media_claims WHERE id=? AND owner=?',
          item.retire.id,
          item.retire.owner,
        )
      }
    }
    if (scope.size) {
      let profileId = ''
      const owner = acquireMediaClaim(store, 'lifecycle', [...scope.values()], 30000, {
        beforeAcquire() {
          profileId = stale().id
          retire()
        },
        acquired() {
          apply(profileId)
        },
      })
      owner.release()
    } else
      store.transaction(() => {
        const current = stale()
        retire()
        apply(current.id)
      })
    // The database witness is committed first; only then does the journal accept new work.
    await journal.acceptReconciledHead(reviewed.head, () => lifecycleAdministrator(store, fresh))
    return receiptOf(reviewed, false)
  } finally {
    await journal?.close()
    release()
  }
}

// ---------------------------------------------------------------------------

export async function lifecycleStatus(store: Store, fresh: Fresh): Promise<LifecycleStatus> {
  ensureQuarantineSchema(store)
  lifecycleAdministrator(store, fresh)
  const policy = lifecyclePolicy(store)
  const libraries: LifecycleLibrary[] = []
  for (const library of resolveLibraries(store).libraries) {
    const retained = Number(
      store.one(
        "SELECT COUNT(*) n FROM media_file_availability a JOIN files f ON f.id=a.file_id WHERE f.library_id=? AND a.state<>'available'",
        library.id,
      )!.n,
    )
    const base = { id: library.id, name: library.name, retained }
    if (!library.quarantine) {
      libraries.push({
        ...base,
        state: 'read-only',
        message: 'Read-only for Lantern. No private recovery storage is configured.',
      })
      continue
    }
    let config: QuarantineConfiguration
    try {
      config = await quarantineConfiguration(store, library.id)
    } catch (error) {
      libraries.push({
        ...base,
        state: 'unavailable',
        message:
          error instanceof HttpError ? error.message : 'Recovery storage is unavailable now.',
      })
      continue
    }
    const reasons: string[] = databaseReconcileReasons(store, library.id, config.identity)
    if (
      store
        .all(
          "SELECT * FROM media_quarantine_operations WHERE library_id=? AND state='unknown'",
          library.id,
        )
        .some((op) => needsReview(store, op))
    )
      reasons.push('unknown-operation')
    // A used journal without any database witness (e.g. a restored older database).
    if (!journalRow(store, library.id)) {
      const log = await lstat(join(config.root, 'journal-v1.jsonl')).catch(() => null)
      if (log && log.size > 0) reasons.push('journal-ahead')
    }
    libraries.push({
      ...base,
      state: running(store).libraries.has(library.id)
        ? 'busy'
        : reasons.some(
              (reason) =>
                BLOCKING.includes(reason as ReconciliationReason) || reason === 'unknown-operation',
            )
          ? 'reconcile'
          : 'ready',
      message: running(store).libraries.has(library.id)
        ? 'A recovery action is in progress.'
        : reasons.length === 1 && reasons[0] === 'unknown-operation'
          ? 'Some retained files need reconciliation. Other exact files remain reviewable.'
          : reasons.length
            ? 'Review reconciliation before new file moves.'
            : 'Ready for reviewed actions.',
    })
  }
  lifecycleAdministrator(store, fresh)
  return {
    policy,
    libraries,
    enableExplanation: ENABLE_EXPLANATION,
    disableExplanation: DISABLE_EXPLANATION,
  }
}
