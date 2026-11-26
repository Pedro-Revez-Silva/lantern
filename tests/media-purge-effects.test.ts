/**
 * Reviewed permanent removal (docs/library-purge.md) through the production
 * handler, on-disk SQLite, generated media and the actual compiled helper.
 * The recovery window is passed only with the test-only clock offset.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { snapshot } from './helpers/file-bindings.ts'
import {
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import {
  afterWindow,
  availability,
  enablePurge,
  itemDirectory,
  purge,
} from './helpers/library-purge.ts'
import { scanLibrary } from '../src/server/library.ts'
import { confirmKeepRelease, keepMedia, previewKeepRelease } from '../src/server/media-keep.ts'
import { setPurgeFaultHook } from '../src/server/media-purge.ts'
import { id } from '../src/server/store.ts'
import { ensureQuarantineSchema } from '../src/server/media-quarantine-state.ts'

after(releaseHelper)
const HISTORY = [
  'progress',
  'viewing_sessions',
  'episodes',
  'titles',
  'file_episode_sources',
  'media_version_labels',
  'media_version_progress',
  'library_probes',
  'subtitles',
  'catalogued_file_identities',
  'media_keep_current',
  'media_keep_changes',
  'media_quarantine_audit',
]
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )
function assertPrivate(f: QuarantineFixture, text: string) {
  for (const secret of [f.root, f.q, f.films, f.helper, 'inode', 'device', '.hold-', 'journal'])
    assert.equal(text.includes(secret), false, `leaked ${secret}`)
}
async function streamStatus(
  f: QuarantineFixture,
  fileId: string,
  headers?: Record<string, string>,
) {
  const response = await f.request(`stream/${fileId}`, { headers })
  await response.arrayBuffer().catch(() => {})
  return response.status
}
async function retained(t: Parameters<typeof quarantineFixture>[0]) {
  const f = await quarantineFixture(t)
  const alias = join(f.films, 'Alias Alpha (2020).mp4')
  await link(f.paths.alpha, alias)
  await scanLibrary(f.store)
  const aliasId = f.store.one('SELECT id FROM files WHERE path=?', alias)!.id as string
  ensureQuarantineSchema(f.store)
  await f.enable()
  const { receipt } = await f.quarantine([f.files.alpha.id])
  assert.equal(receipt.operation.state, 'quarantined')
  return { f, alias, aliasId, op: receipt.operation.id as string }
}

test('a dwell-qualified reviewed purge removes exactly the retained entries, keeps every row and refuses every route', async (t) => {
  const { f, alias, aliasId, op } = await retained(t)
  const subtitle = f.store.one('SELECT id FROM subtitles WHERE file_id=?', f.files.alpha.id)!
    .id as string
  const item = await itemDirectory(f, op)
  const mainHash = await sha256(join(item, 'main'))
  const before = snapshot(
    f.store,
    HISTORY.filter((t) => t !== 'media_quarantine_audit'),
  )
  const filesBefore = f.store.all('SELECT * FROM files ORDER BY id')
  const quarantineBefore = f.store.one('SELECT * FROM media_quarantine_operations WHERE id=?', op)

  // Off by default: no review, and the operation is not offered.
  const off = await f.api('purge-previews', { operationId: op })
  assert.equal(off.status, 409, off.text)
  assert.match(off.body.error, /Permanent removal is off/)
  const listed = await f.api('operations?library=films')
  assert.equal(listed.body.items[0].purgeable, false)
  const status = await f.api('status')
  assert.equal(status.body.purge.state, 'off')
  assert.equal(status.body.purge.dwellDays, 7)

  const enabled = enablePurge(f)
  assert.equal(enabled.purge.state, 'active')
  assert.equal(enabled.purge.dwellDays, 7)
  // Before the recovery window ends: refused, nothing changed.
  const early = await f.api('purge-previews', { operationId: op })
  assert.equal(early.status, 409, early.text)
  assert.match(early.body.error, /recovery window/)
  assert.equal(await sha256(join(item, 'main')), mainHash)

  afterWindow(f)
  assert.equal((await f.api('operations?library=films')).body.items[0].purgeable, true)
  // The upper bound: each inode once (main and its alias share one), plus the caption.
  const sizes = (await lstat(join(item, 'main'))).size + (await lstat(join(item, 'side-0'))).size
  const { review, receipt } = await purge(f, op)
  assert.equal(review.files.length, 2)
  assert.equal(review.entries, 3)
  assert.deepEqual([review.media, review.aliases, review.captions], [1, 1, 1])
  assert.equal(review.alreadyRemoved, 0)
  assert.equal(review.bytes, sizes)
  assert.match(review.explanation, /cannot be undone/)
  assertPrivate(f, JSON.stringify(review))
  assert.equal(receipt.operation.action, 'purge')
  assert.equal(receipt.operation.state, 'purged', JSON.stringify(receipt.operation))
  assert.equal(receipt.operation.entries.removed, 3)
  assert.equal(receipt.operation.entries.retained, 0)
  assertPrivate(f, JSON.stringify(receipt))

  // The bytes and every hold are gone; the private item directory stays (empty).
  assert.deepEqual(await readdir(item), [])
  assert.equal(await exists(f.paths.alpha), false)
  assert.equal(await exists(alias), false)
  for (const fileId of [f.files.alpha.id, aliasId])
    assert.deepEqual(availability(f, fileId), {
      state: 'purged',
      operation_id: receipt.operation.id,
    })
  assert.equal(
    f.store.one(
      'SELECT COUNT(*) n FROM media_purge_tombstones WHERE operation_id=?',
      receipt.operation.id,
    )!.n,
    3,
  )
  // Native rows, identities, history and the quarantine's immutable evidence are unchanged.
  assert.deepEqual(
    snapshot(
      f.store,
      HISTORY.filter((t) => t !== 'media_quarantine_audit'),
    ),
    before,
  )
  assert.deepEqual(f.store.all('SELECT * FROM files ORDER BY id'), filesBefore)
  const after_ = f.store.one('SELECT * FROM media_quarantine_operations WHERE id=?', op)!
  assert.equal(after_.state, quarantineBefore!.state)
  assert.equal(after_.snapshot, quarantineBefore!.snapshot)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  // Every route refuses, including aliases, ranges and captions.
  assert.equal(await streamStatus(f, f.files.alpha.id), 404)
  assert.equal(await streamStatus(f, aliasId), 404)
  assert.equal(await streamStatus(f, f.files.alpha.id, { Range: 'bytes=0-9' }), 404)
  assert.equal((await f.call(`subtitles/${subtitle}`)).status, 404)
  const play = await f.call('playback', { body: { fileId: f.files.alpha.id, mode: 'direct' } })
  assert.ok(play.status >= 400, play.text)
  // Recovery of a purged operation is impossible; it is not offered.
  const historical = (await f.api(`operations/${op}`)).body
  assert.equal(historical.recoverable, false)
  assert.equal(historical.purgeable, false)
  assert.equal(historical.files[0].state, 'purged')
  assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
  assert.equal((await f.api('purge-previews', { operationId: op })).status, 409)

  // Exact replay returns the original receipt; no second effect or audit.
  const audits = f.store.one('SELECT COUNT(*) n FROM media_quarantine_audit')!.n
  const replay = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.operation.id, receipt.operation.id)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_audit')!.n, audits)
  // Purge evidence is v2; earlier quarantine lines stay byte-identical v1.
  const lines = (await readFile(join(f.q, 'journal-v1.jsonl'), 'utf8')).trim().split('\n')
  const formats = lines.map((l) => [JSON.parse(l).format, JSON.parse(l).payload.kind])
  assert.deepEqual(formats.slice(0, 2), [
    ['lantern-quarantine-journal-v1', 'intent'],
    ['lantern-quarantine-journal-v1', 'outcome'],
  ])
  assert.equal(formats.filter(([, k]) => k === 'receipt').length, 3)
  assert.ok(formats.slice(2).every(([v]) => v === 'lantern-quarantine-journal-v2'))

  // The purged id/path stay fenced; its former inode number no longer hides unrelated files.
  const former = f.store.one(
    'SELECT device,inode FROM catalogued_file_identities WHERE file_id=?',
    f.files.alpha.id,
  )!
  const { lifecycleFileUnavailable } = await import('../src/server/media-availability.ts')
  assert.equal(
    lifecycleFileUnavailable(f.store, {
      path: join(f.films, 'Unrelated (2024).mp4'),
      device: String(former.device),
      inode: String(former.inode),
    }),
    false,
  )
  assert.equal(lifecycleFileUnavailable(f.store, { path: f.paths.alpha }), true)
  assert.equal(lifecycleFileUnavailable(f.store, { fileId: aliasId }), true)
  // A replacement at the original path is never re-attested or served.
  await writeFile(f.paths.alpha, 'replacement bytes')
  await scanLibrary(f.store)
  assert.deepEqual(availability(f, f.files.alpha.id)!.state, 'purged')
  assert.equal(f.store.one('SELECT present FROM files WHERE id=?', f.files.alpha.id)!.present, 0)
  assert.equal(await streamStatus(f, f.files.alpha.id), 404)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE path LIKE ?', `${f.q}%`)!.n, 0)
})

test('a keep added after staging blocks removal at review, at confirm and during the claim wait', async (t) => {
  const { f, op } = await retained(t)
  const item = await itemDirectory(f, op)
  const hash = await sha256(join(item, 'main'))
  enablePurge(f)
  afterWindow(f)
  const keep = (scope: { kind: 'title' | 'file' | 'episode'; id: string }) =>
    keepMedia(f.store, f.owner, { scope, expectedRevision: 0, requestId: id() })
  const release = (scope: { kind: 'title' | 'file'; id: string }) => {
    const revision = f.store.one(
      'SELECT revision FROM media_keep_current WHERE scope=? AND scope_id=?',
      scope.kind,
      scope.id,
    )!.revision as number
    const review = previewKeepRelease(f.store, f.owner, { scope, expectedRevision: revision })
    confirmKeepRelease(f.store, f.owner, review.id, { digest: review.digest, acknowledge: true })
  }
  // (1) At review: a title keep added after staging.
  keep({ kind: 'title', id: f.files.alpha.title_id })
  const refused = await f.api('purge-previews', { operationId: op })
  assert.equal(refused.status, 409, refused.text)
  assert.match(refused.body.error, /Permanent protection/)
  release({ kind: 'title', id: f.files.alpha.title_id })
  // (2) Between review and confirm: a keep on the linked name's file id.
  const aliasFile = f.store.one('SELECT id FROM files WHERE path LIKE ?', '%Alias Alpha%')!
    .id as string
  const review = await f.ok('purge-previews', { operationId: op }, 201)
  keep({ kind: 'file', id: aliasFile })
  const late = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(late.status, 409, late.text)
  release({ kind: 'file', id: aliasFile })
  // (3) During the wait for the claim transaction (after every earlier check).
  const third = await f.ok('purge-previews', { operationId: op }, 201)
  setPurgeFaultHook(f.store, (phase) => {
    if (phase !== 'before-claim') return
    setPurgeFaultHook(f.store)
    keep({ kind: 'title', id: f.files.alpha.title_id })
  })
  const waited = await f.api(`purge-previews/${third.id}/confirm`, {
    digest: third.digest,
    acknowledge: true,
  })
  assert.equal(waited.status, 409, waited.text)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM media_quarantine_operations WHERE action='purge'")!.n,
    0,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.equal(await sha256(join(item, 'main')), hash)
  assert.deepEqual((await readdir(item)).sort(), ['alias-0', 'main', 'side-0'])
})

test('a keep on ANOTHER retained file is observed in private storage, not treated as unprotected or unknown', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  ensureQuarantineSchema(f.store)
  await f.enable()
  const one = (await f.quarantine([f.files.alpha.id])).receipt.operation.id
  const two = (await f.quarantine([f.files.beta.id])).receipt.operation.id
  // Kept while retained: its original path is empty, but Lantern knows where it is.
  keepMedia(f.store, f.owner, {
    scope: { kind: 'file', id: f.files.beta.id },
    expectedRevision: 0,
    requestId: id(),
  })
  enablePurge(f)
  afterWindow(f)
  const kept = await f.api('purge-previews', { operationId: two })
  assert.equal(kept.status, 409)
  assert.match(kept.body.error, /Permanent protection/)
  const { receipt } = await purge(f, one)
  assert.equal(receipt.operation.state, 'purged', JSON.stringify(receipt.operation))
  // The kept file is untouched and still recoverable.
  const back = await f.recover(two)
  assert.equal(back.receipt.operation.state, 'recovered')
  assert.equal(await exists(f.paths.beta), true)
})
