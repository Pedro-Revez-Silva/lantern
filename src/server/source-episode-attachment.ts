import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import { z } from 'zod'
import type { Profile } from '../lib/types.ts'
import {
  ATTACHMENT_BATCH_LIMIT,
  type AttachmentEntry,
  type AttachmentPlan,
  type AttachmentTarget,
  type AttachmentReceipt,
} from '../lib/source-episode-attachment.ts'
import { Store, digest, fail, id, type Row } from './store.ts'
import { mapJellyfinPath, type JellyfinConfig } from './jellyfin-source.ts'
import { sourceItemsByIds, fingerprint, type SourceItem } from './jellyfin-migration-source.ts'
import { stagedItem } from './jellyfin-migration-match.ts'
import { mediaPath, inside } from './media-paths.ts'
import { probe, sidecarFiles } from './library.ts'
import { classifySourceNumbering } from './series-matching.ts'
import { claimFor } from './episode-segments.ts'
import { lifecycleFileUnavailable } from './media-availability.ts'
import { recordCatalogueIdentity } from './catalogue-identities.ts'
import { bindExternalIdentity, lookupExternalIdentity } from './external-identities.ts'
import { consolidatedTitleIds, currentTitleId } from './title-consolidation.ts'
import { executionSignal } from './execution.ts'
import { acquireMediaClaim, type MediaClaim } from './media-claims.ts'

export const SOURCE_ATTACHMENT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS source_episode_attachments (
    file_id TEXT PRIMARY KEY REFERENCES files(id), batch_id TEXT NOT NULL, migration_id TEXT NOT NULL,
    source TEXT NOT NULL, server_id TEXT NOT NULL, item_id TEXT NOT NULL,
    title_id TEXT NOT NULL, episode_id TEXT NOT NULL, created_episode INTEGER NOT NULL,
    source_season INTEGER NOT NULL, source_episode INTEGER NOT NULL,
    path TEXT NOT NULL, identity TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS source_episode_attachment_batches (
    id TEXT PRIMARY KEY, migration_id TEXT NOT NULL, digest TEXT NOT NULL UNIQUE,
    receipt TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL
  );
`

const ensured = new WeakSet<Store>()
export function ensureSourceAttachmentSchema(store: Store) {
  if (ensured.has(store)) return
  store.db.exec(SOURCE_ATTACHMENT_SCHEMA)
  if (!store.db.isTransaction) ensured.add(store)
}

export const attachmentsPresent = (store: Store) =>
  ensured.has(store) ||
  !!store.one(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_episode_attachments'",
  )

export type AttachmentDeps = {
  administrator: () => Profile
  review: (migrationId: string) => Row
  config: (migration: Row) => JellyfinConfig
  pin: (config: JellyfinConfig, migration: Row) => Promise<void>
  now: () => number
}

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
}
const SCANNER_MARKER = /[ ._-](?:S\d{1,3}[ ._-]*E\d{1,4}|\d{1,3}x\d{1,4})/i
const UNNUMBERED = (() => {
  const empty = classifySourceNumbering('')
  return empty.kind === 'unknown' ? empty.reason : ''
})()

const REFUSALS = {
  missing: 'This item is not an uncatalogued episode of this review.',
  numbers:
    'Jellyfin gives this item no single season and episode number. Lantern does not guess one.',
  multi: 'Jellyfin treats this file as several episodes. Review its boundaries instead.',
  changed: 'This item changed in Jellyfin after the review. Start a new migration.',
  gone: 'Jellyfin no longer has this item.',
  outside: 'The file is outside the folders mapped to this Lantern library.',
  notFile: 'The file is missing, not a regular file, or a link. Nothing is attached.',
  unavailable: 'Lantern keeps this file out of its library. Nothing is attached.',
  catalogued: 'Lantern already catalogues this file. Scan the library and start again.',
  claimed: 'Lantern keeps this file as combined episodes. Nothing is attached.',
  moved: 'This file looks like a catalogued file that moved. Scan the library first.',
  scannable: 'Lantern can number this file from its name. Scan the library and start again.',
  disagrees: 'The file name gives a different season or episode than Jellyfin. Nothing is guessed.',
  series:
    'Jellyfin’s series does not match exactly one Lantern series through files both hold. Consolidate it, or attach after its first episode is catalogued.',
  library: 'The Lantern series keeps its files in a different library.',
  occupied: 'That Lantern episode already has a file. Adding another version is a separate review.',
  idTaken: 'The episode id Lantern would use is already taken. Nothing is attached.',
  probe: 'Lantern’s media prober cannot read this file. Nothing is attached.',
  duplicate: 'Another file in this batch is for the same episode.',
  invalid: 'Jellyfin’s answer for this item was incomplete. Nothing is attached.',
  anchors:
    'The files that prove this series changed in Lantern after the review. Start a new migration.',
  scanning: 'A library scan is running. Add these files after it finishes.',
} as const

type Checked = {
  entry: AttachmentEntry
  row: Row
  item: SourceItem
  path: string | null
  library: string
  identity: { device: string; inode: string; size: string; mtime: string } | null
  subtitles: { path: string; language: string; label: string }[]
  basis?: Row[]
}

const itemRef = (migrationId: string, itemId: string) =>
  digest(`${migrationId}:${itemId}`).slice(0, 32)

function filenameRefusal(path: string, item: SourceItem) {
  const filename = basename(path, extname(path))
  const classified = classifySourceNumbering(filename)
  if (SCANNER_MARKER.test(filename))
    return classified.kind === 'episode'
      ? REFUSALS.scannable
      : classified.kind === 'unknown'
        ? classified.reason
        : REFUSALS.multi
  if (classified.kind === 'coordinate') return null
  if (classified.kind === 'episode')
    return classified.season === item.season && classified.number === item.episode
      ? null
      : REFUSALS.disagrees
  if (classified.kind === 'unknown' && classified.reason === UNNUMBERED && !classified.coordinate)
    return null
  return classified.kind === 'unknown' ? classified.reason : REFUSALS.multi
}

type SeriesProof = { title: Row | null; basis: Row[]; refusal: string | null }

function nativeSeries(
  store: Store,
  migrationId: string,
  seriesId: string | null,
  library: string,
): SeriesProof {
  if (!seriesId) return { title: null, basis: [], refusal: REFUSALS.series }
  const anchors = store.all(
    `SELECT i.item_id,i.file_id,i.title_id,i.episode_id,f.title_id file_title,f.episode_id file_episode,
       f.present,f.library_id,b.revision binding
     FROM jellyfin_migration_items i LEFT JOIN files f ON f.id=i.file_id
     LEFT JOIN file_binding_current b ON b.file_id=i.file_id
     WHERE i.migration_id=? AND i.kind='episode' AND i.match='exact' AND json_extract(i.snapshot,'$.seriesId')=?
     ORDER BY i.item_id`,
    migrationId,
    seriesId,
  )
  const basis = anchors.map((a) => ({
    item: a.item_id,
    file: a.file_id,
    title: a.file_title ?? null,
    episode: a.file_episode ?? null,
    present: a.present ?? null,
    library: a.library_id ?? null,
    binding: a.binding ?? null,
  }))
  const changed = anchors.some(
    (a) =>
      a.present !== 1 ||
      a.file_episode !== a.episode_id ||
      a.library_id !== library ||
      currentTitleId(store, a.file_title) !== currentTitleId(store, a.title_id),
  )
  if (changed) return { title: null, basis, refusal: REFUSALS.anchors }
  const titles = new Set(anchors.map((a) => currentTitleId(store, a.file_title as string)))
  if (titles.size !== 1) return { title: null, basis, refusal: REFUSALS.series }
  const [titleId] = titles
  const title = consolidatedTitleIds(store).has(titleId)
    ? null
    : (store.one("SELECT * FROM titles WHERE id=? AND kind='series'", titleId) ?? null)
  return { title, basis, refusal: title ? null : REFUSALS.series }
}

const ACTIVE_SCAN = `SELECT 1 FROM media_claims c JOIN media_claim_resources r ON r.claim_id=c.id
  WHERE c.kind='scan' AND r.scope='library' AND r.target_id=? LIMIT 1`

function scanRunning(store: Store, library: string) {
  return (
    !!store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_claims'") &&
    !!store.one(ACTIVE_SCAN, library)
  )
}

function episodeTarget(
  store: Store,
  title: Row,
  season: number,
  number: number,
): { refusal: string } | { target: AttachmentTarget } {
  const existing = store.one(
    'SELECT * FROM episodes WHERE title_id=? AND season=? AND number=?',
    title.id,
    season,
    number,
  )
  if (existing) {
    if (store.one('SELECT 1 FROM files WHERE episode_id=?', existing.id))
      return { refusal: REFUSALS.occupied }
    return {
      target: {
        titleId: title.id,
        titleName: title.name,
        episodeId: existing.id as string,
        episodeName: existing.name as string,
        creates: false,
      },
    }
  }
  const episodeId = `${title.id}-s${season}e${number}`
  if (store.one('SELECT 1 FROM episodes WHERE id=?', episodeId))
    return { refusal: REFUSALS.idTaken }
  return {
    target: {
      titleId: title.id,
      titleName: title.name,
      episodeId,
      episodeName: `Episode ${number}`,
      creates: true,
    },
  }
}

async function checkFile(
  store: Store,
  config: JellyfinConfig,
  row: Row,
  item: SourceItem,
  signal: AbortSignal,
): Promise<
  Omit<Checked, 'entry' | 'row' | 'item'> & {
    refusal: string | null
    probed: { duration: number | null; resolution: string | null }
  }
> {
  const library = row.library_id as string
  const none = (refusal: string) => ({
    path: null,
    library,
    identity: null,
    subtitles: [],
    refusal,
    probed: { duration: null, resolution: null },
  })
  const mapping = config.mappings.find((m) => m.library === library)
  const local = mapping ? mapJellyfinPath(mapping, item.path) : null
  if (!mapping || !local) return none(REFUSALS.outside)
  const link = await lstat(local, { bigint: true }).catch(() => null)
  if (!link || !link.isFile() || link.isSymbolicLink()) return none(REFUSALS.notFile)
  if (
    lifecycleFileUnavailable(store, {
      path: local,
      device: String(link.dev),
      inode: String(link.ino),
    })
  )
    return none(REFUSALS.unavailable)
  let verified: string
  try {
    verified = mediaPath(store, local)
  } catch {
    return none(REFUSALS.notFile)
  }
  const root = await realpath(mapping.local).catch(() => null)
  if (!root || !inside(root, verified) || verified !== local) return none(REFUSALS.outside)
  if (!MIME[extname(verified).toLowerCase()]) return none(REFUSALS.notFile)
  const naming = filenameRefusal(verified, item)
  if (naming) return none(naming)
  const info = await stat(verified, { bigint: true })
  const identity = {
    device: String(info.dev),
    inode: String(info.ino),
    size: String(info.size),
    mtime: String(info.mtimeNs),
  }
  if (store.one('SELECT 1 FROM files WHERE path=?', verified)) return none(REFUSALS.catalogued)
  if (claimFor(store, verified, identity)) return none(REFUSALS.claimed)
  const moved = store
    .all(
      'SELECT path FROM library_probes WHERE device=? AND inode=? AND size=? AND mtime=? AND path<>?',
      identity.device,
      identity.inode,
      identity.size,
      identity.mtime,
      verified,
    )
    .some((other) => store.one('SELECT 1 FROM files WHERE path=?', other.path))
  if (moved) return none(REFUSALS.moved)
  const result = await probe(verified, AbortSignal.any([executionSignal(store, 10000), signal]))
  const after = await stat(verified, { bigint: true }).catch(() => null)
  if (
    !after ||
    String(after.dev) !== identity.device ||
    String(after.ino) !== identity.inode ||
    String(after.size) !== identity.size ||
    String(after.mtimeNs) !== identity.mtime
  )
    return none(REFUSALS.notFile)
  if (!result.ok) return none(REFUSALS.probe)
  const entries = await readdir(dirname(verified), { withFileTypes: true }).catch(() => [])
  const subtitles = await sidecarFiles(store, verified, entries, (path) => inside(root, path))
  return {
    path: verified,
    library,
    identity,
    subtitles,
    refusal: null,
    probed: { duration: result.duration, resolution: result.resolution },
  }
}

const refsSchema = z.object({
  refs: z
    .array(z.string().regex(/^[a-f0-9]{32}$/))
    .min(1)
    .max(ATTACHMENT_BATCH_LIMIT),
})
const previewSchema = refsSchema.strict()
const confirmSchema = refsSchema.extend({ digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()

async function plan(
  store: Store,
  deps: AttachmentDeps,
  migrationId: string,
  refs: string[],
): Promise<{ plan: AttachmentPlan; checked: Checked[]; migration: Row; claim: MediaClaim }> {
  deps.administrator()
  ensureSourceAttachmentSchema(store)
  const migration = deps.review(migrationId)
  const config = deps.config(migration)
  await deps.pin(config, migration)
  const wanted = [...new Set(refs)]
  const rows = new Map(
    store
      .all(
        "SELECT * FROM jellyfin_migration_items WHERE migration_id=? AND kind='episode' AND match='unmatched'",
        migration.id,
      )
      .map((row) => [itemRef(migration.id, row.item_id), row] as const)
      .filter(([ref]) => wanted.includes(ref)),
  )
  const libraries = [...new Set([...rows.values()].map((row) => row.library_id as string))]
  if (libraries.some((library) => scanRunning(store, library))) fail(409, REFUSALS.scanning)
  const claim = acquireMediaClaim(
    store,
    'import',
    libraries.map((library) => ({ kind: 'library' as const, id: library })),
  )
  try {
    return await planWithClaim(store, deps, migration, config, wanted, rows, claim)
  } catch (error) {
    claim.release()
    throw error
  }
}

async function planWithClaim(
  store: Store,
  deps: AttachmentDeps,
  migration: Row,
  config: JellyfinConfig,
  wanted: string[],
  rows: Map<string, Row>,
  claim: MediaClaim,
): Promise<{ plan: AttachmentPlan; checked: Checked[]; migration: Row; claim: MediaClaim }> {
  const current = await sourceItemsByIds(
    store,
    config,
    migration.server_id,
    [...rows.values()].map((row) => row.item_id as string),
  )
  const checked: Checked[] = []
  for (const ref of wanted) {
    const row = rows.get(ref)
    const base = (item: SourceItem | null, refusal: string | null): AttachmentEntry => ({
      ref,
      sourceName: item?.name ?? '',
      season: item?.season ?? null,
      episode: item?.episode ?? null,
      file: item?.path ? basename(item.path) : '',
      duration: null,
      resolution: null,
      target: null,
      refusal,
    })
    if (!row) {
      checked.push({
        entry: base(null, REFUSALS.missing),
        row: {},
        item: {} as SourceItem,
        path: null,
        library: '',
        identity: null,
        subtitles: [],
      })
      continue
    }
    const item = stagedItem(row)
    const live = current.get(row.item_id)
    const refusal = !live
      ? REFUSALS.gone
      : !item.valid || !live.valid
        ? REFUSALS.invalid
        : fingerprint(live) !== row.fingerprint
          ? REFUSALS.changed
          : item.season === null || item.episode === null
            ? REFUSALS.numbers
            : item.episodeEnd !== null && item.episodeEnd !== item.episode
              ? REFUSALS.multi
              : null
    if (refusal) {
      checked.push({
        entry: base(item, refusal),
        row,
        item,
        path: null,
        library: row.library_id,
        identity: null,
        subtitles: [],
      })
      continue
    }
    const proof = nativeSeries(store, migration.id, item.seriesId || null, row.library_id)
    const title = proof.title
    if (proof.refusal || !title) {
      checked.push({
        entry: base(item, proof.refusal ?? REFUSALS.series),
        row,
        item,
        path: null,
        library: row.library_id,
        identity: null,
        subtitles: [],
        basis: proof.basis,
      })
      continue
    }
    if (
      store.one(
        'SELECT 1 FROM files WHERE title_id=? AND (library_id IS NULL OR library_id<>?)',
        title.id,
        row.library_id,
      )
    ) {
      checked.push({
        entry: base(item, REFUSALS.library),
        row,
        item,
        path: null,
        library: row.library_id,
        identity: null,
        subtitles: [],
      })
      continue
    }
    const target = episodeTarget(store, title, item.season!, item.episode!)
    if ('refusal' in target) {
      checked.push({
        entry: base(item, target.refusal),
        row,
        item,
        path: null,
        library: row.library_id,
        identity: null,
        subtitles: [],
      })
      continue
    }
    claim.check()
    const file = await checkFile(store, config, row, item, claim.signal)
    claim.check()
    checked.push({
      entry: {
        ...base(item, file.refusal),
        duration: file.probed.duration,
        resolution: file.probed.resolution,
        target: target.target,
      },
      row,
      item,
      path: file.path,
      library: file.library,
      identity: file.identity,
      subtitles: file.subtitles,
      basis: proof.basis,
    })
  }
  const byEpisode = new Map<string, number>()
  for (const c of checked)
    if (c.entry.target)
      byEpisode.set(c.entry.target.episodeId, (byEpisode.get(c.entry.target.episodeId) ?? 0) + 1)
  for (const c of checked)
    if (c.entry.target && byEpisode.get(c.entry.target.episodeId)! > 1 && !c.entry.refusal)
      c.entry.refusal = REFUSALS.duplicate
  const entries = checked.map((c) => c.entry)
  const planDigest = digest(
    JSON.stringify({
      migration: migration.id,
      entries,
      files: checked.map((c) => [
        c.path,
        c.identity,
        c.row.fingerprint ?? null,
        c.subtitles,
        c.basis ?? null,
      ]),
    }),
  )
  return {
    plan: {
      migrationId: migration.id,
      entries,
      digest: planDigest,
      canConfirm: entries.every((e) => !e.refusal),
    },
    checked,
    migration,
    claim,
  }
}

export async function previewAttachments(
  store: Store,
  deps: AttachmentDeps,
  migrationId: string,
  raw: unknown,
): Promise<AttachmentPlan> {
  const input = previewSchema.parse(raw)
  const reviewed = await plan(store, deps, migrationId, input.refs)
  reviewed.claim.release()
  return reviewed.plan
}

const receiptOf = (row: Row, alreadyApplied: boolean): AttachmentReceipt => ({
  ...JSON.parse(row.receipt),
  alreadyApplied,
})

export async function confirmAttachments(
  store: Store,
  deps: AttachmentDeps,
  migrationId: string,
  raw: unknown,
): Promise<AttachmentReceipt> {
  const input = confirmSchema.parse(raw)
  ensureSourceAttachmentSchema(store)
  const earlier = store.one(
    'SELECT * FROM source_episode_attachment_batches WHERE digest=?',
    input.digest,
  )
  if (earlier) {
    deps.administrator()
    return receiptOf(earlier, true)
  }
  const reviewed = await plan(store, deps, migrationId, input.refs)
  try {
    return commit(store, deps, migrationId, input.digest, reviewed)
  } finally {
    reviewed.claim.release()
  }
}

function commit(
  store: Store,
  deps: AttachmentDeps,
  migrationId: string,
  batchDigest: string,
  reviewed: Awaited<ReturnType<typeof plan>>,
): AttachmentReceipt {
  if (reviewed.plan.digest !== batchDigest)
    fail(
      409,
      'These files changed since you reviewed them. Review them again; nothing was attached.',
    )
  const refused = reviewed.plan.entries.find((e) => e.refusal)
  if (refused) fail(409, refused.refusal!)
  return store.transaction(() => {
    const profile = deps.administrator()
    const again = store.one(
      'SELECT * FROM source_episode_attachment_batches WHERE digest=?',
      batchDigest,
    )
    if (again) return receiptOf(again, true)
    reviewed.claim.check()
    const migration = deps.review(migrationId)
    deps.config(migration)
    for (const c of reviewed.checked) {
      if (scanRunning(store, c.library)) fail(409, REFUSALS.scanning)
      const proof = nativeSeries(store, migration.id, c.item.seriesId || null, c.library)
      if (
        proof.refusal ||
        proof.title?.id !== c.entry.target!.titleId ||
        JSON.stringify(proof.basis) !== JSON.stringify(c.basis ?? null)
      )
        fail(409, REFUSALS.anchors)
    }
    const at = deps.now()
    const batchId = id()
    const attached: AttachmentReceipt['attached'] = []
    for (const c of reviewed.checked) {
      const target = c.entry.target!
      const path = c.path!
      const now = statSync(path, { bigint: true, throwIfNoEntry: false })
      if (
        !now ||
        String(now.dev) !== c.identity!.device ||
        String(now.ino) !== c.identity!.inode ||
        String(now.size) !== c.identity!.size ||
        String(now.mtimeNs) !== c.identity!.mtime ||
        store.one('SELECT 1 FROM files WHERE path=?', path) ||
        currentTitleId(store, target.titleId) !== target.titleId ||
        !store.one("SELECT 1 FROM titles WHERE id=? AND kind='series'", target.titleId)
      )
        fail(
          409,
          'A file or its Lantern series changed while it was checked. Nothing was attached.',
        )
      const episode = store.one('SELECT * FROM episodes WHERE id=?', target.episodeId)
      if (target.creates) {
        if (
          episode ||
          store.one(
            'SELECT 1 FROM episodes WHERE title_id=? AND season=? AND number=?',
            target.titleId,
            c.item.season,
            c.item.episode,
          )
        )
          fail(
            409,
            'A Lantern episode appeared while the files were checked. Nothing was attached.',
          )
        store.run(
          'INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)',
          target.episodeId,
          target.titleId,
          c.item.season,
          c.item.episode,
          target.episodeName,
        )
      } else if (
        !episode ||
        episode.title_id !== target.titleId ||
        store.one('SELECT 1 FROM files WHERE episode_id=?', target.episodeId)
      )
        fail(
          409,
          'That Lantern episode changed while the files were checked. Nothing was attached.',
        )
      const fileId = `file-${digest(path).slice(0, 24)}`
      if (store.one('SELECT 1 FROM files WHERE id=?', fileId))
        fail(409, 'The file id Lantern would use is already taken. Nothing was attached.')
      store.run(
        `INSERT INTO files (id,title_id,episode_id,path,mime,duration,resolution,present,source,library_id)
         VALUES (?,?,?,?,?,?,?,1,'library',?)`,
        fileId,
        target.titleId,
        target.episodeId,
        path,
        MIME[extname(path).toLowerCase()],
        c.entry.duration ?? 0,
        c.entry.resolution,
        c.library,
      )
      store.run(
        `INSERT INTO library_probes (path,library_id,device,inode,size,mtime,ok,duration,resolution,probed_at) VALUES (?,?,?,?,?,?,1,?,?,?)
         ON CONFLICT(path) DO UPDATE SET library_id=excluded.library_id,device=excluded.device,inode=excluded.inode,size=excluded.size,
           mtime=excluded.mtime,ok=excluded.ok,duration=excluded.duration,resolution=excluded.resolution,probed_at=excluded.probed_at`,
        path,
        c.library,
        c.identity!.device,
        c.identity!.inode,
        c.identity!.size,
        c.identity!.mtime,
        c.entry.duration ?? 0,
        c.entry.resolution,
        at,
      )
      for (const sub of c.subtitles)
        store.run(
          'INSERT INTO subtitles VALUES (?,?,?,?,?)',
          digest(`${fileId}:${sub.path}`).slice(0, 32),
          fileId,
          sub.path,
          sub.language,
          sub.label,
        )
      recordCatalogueIdentity(store, fileId, { path, ...c.identity! })
      for (const [kind, externalId, nativeId] of [
        ['episode', c.item.id, target.episodeId],
        ['media-source', c.item.mediaSourceId, fileId],
      ] as const)
        if (
          externalId &&
          !lookupExternalIdentity(store, {
            source: 'jellyfin',
            serverId: migration.server_id,
            kind,
            externalId,
          })
        )
          bindExternalIdentity(store, {
            source: 'jellyfin',
            serverId: migration.server_id,
            kind,
            externalId,
            nativeId,
          })
      store.run(
        `INSERT INTO source_episode_attachments (file_id,batch_id,migration_id,source,server_id,item_id,title_id,episode_id,created_episode,source_season,source_episode,path,identity,actor_id,at)
         VALUES (?,?,?,'jellyfin',?,?,?,?,?,?,?,?,?,?,?)`,
        fileId,
        batchId,
        migration.id,
        migration.server_id,
        c.item.id,
        target.titleId,
        target.episodeId,
        target.creates ? 1 : 0,
        c.item.season,
        c.item.episode,
        path,
        JSON.stringify(c.identity),
        profile.id,
        at,
      )
      attached.push({
        ref: c.entry.ref,
        fileId,
        episodeId: target.episodeId,
        titleId: target.titleId,
      })
    }
    const receipt: AttachmentReceipt = {
      id: batchId,
      migrationId: migration.id,
      attached,
      appliedAt: at,
      alreadyApplied: false,
    }
    store.run(
      'INSERT INTO source_episode_attachment_batches (id,migration_id,digest,receipt,actor_id,at) VALUES (?,?,?,?,?,?)',
      batchId,
      migration.id,
      batchDigest,
      JSON.stringify(receipt),
      profile.id,
      at,
    )
    return receipt
  })
}

export function attachedSinceReview(store: Store, migrationId: string) {
  return (
    attachmentsPresent(store) &&
    !!store.one(
      'SELECT 1 FROM source_episode_attachments WHERE migration_id=? LIMIT 1',
      migrationId,
    )
  )
}

export function attachable(row: Row) {
  if (row.kind !== 'episode' || row.match !== 'unmatched') return false
  const item = stagedItem(row)
  return (
    item.valid &&
    item.season !== null &&
    item.episode !== null &&
    (item.episodeEnd === null || item.episodeEnd === item.episode)
  )
}
