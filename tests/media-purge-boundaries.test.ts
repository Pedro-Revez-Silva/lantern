/**
 * Reviewed purge boundaries (docs/library-purge.md): partial outcomes and an
 * explicit follow-up, changing link counts, owners, stale/expired/double
 * confirms, settings revisions and uniform authority refusal. Production
 * handler, on-disk SQLite, generated media and the real compiled helper.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import {
  afterWindow,
  availability,
  disablePurge,
  enablePurge,
  itemDirectory,
  purge,
} from './helpers/library-purge.ts'
import { scanLibrary } from '../src/server/library.ts'
import { confirmKeepRelease, keepMedia, previewKeepRelease } from '../src/server/media-keep.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { Store, id } from '../src/server/store.ts'
import { ensureQuarantineSchema } from '../src/server/media-quarantine-state.ts'
import { setPurgeFaultHook } from '../src/server/media-purge.ts'

after(releaseHelper)
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  )
async function retained(t: Parameters<typeof quarantineFixture>[0], alias = true) {
  const f = await quarantineFixture(t)
  let aliasId = ''
  if (alias) {
    await link(f.paths.alpha, join(f.films, 'Alias Alpha (2020).mp4'))
    await scanLibrary(f.store)
    aliasId = f.store.one(
      'SELECT id FROM files WHERE path=?',
      join(f.films, 'Alias Alpha (2020).mp4'),
    )!.id as string
  }
  ensureQuarantineSchema(f.store)
  await f.enable()
  const op = (await f.quarantine([f.files.alpha.id])).receipt.operation.id as string
  enablePurge(f)
  afterWindow(f)
  return { f, op, aliasId, item: await itemDirectory(f, op) }
}
const keepTitle = (f: QuarantineFixture) =>
  keepMedia(f.store, f.owner, {
    scope: { kind: 'title', id: f.files.alpha.title_id },
    expectedRevision: 0,
    requestId: id(),
  })
function releaseTitle(f: QuarantineFixture) {
  const revision = f.store.one(
    "SELECT revision FROM media_keep_current WHERE scope='title' AND scope_id=?",
    f.files.alpha.title_id,
  )!.revision as number
  const review = previewKeepRelease(f.store, f.owner, {
    scope: { kind: 'title', id: f.files.alpha.title_id },
    expectedRevision: revision,
  })
  confirmKeepRelease(f.store, f.owner, review.id, { digest: review.digest, acknowledge: true })
}

test('a keep added during the effect stops further removal: truthful partial, no rollback, explicit follow-up', async (t) => {
  const { f, op, aliasId, item } = await retained(t)
  const caption = await sha256(join(item, 'side-0'))
  setPurgeFaultHook(f.store, (phase) => {
    if (phase !== 'after-receipt') return
    setPurgeFaultHook(f.store)
    keepTitle(f)
  })
  const { receipt } = await purge(f, op)
  const operation = receipt.operation
  assert.equal(operation.state, 'partial', JSON.stringify(operation))
  assert.deepEqual(
    [operation.entries.removed, operation.entries.retained, operation.entries.unknown],
    [1, 2, 0],
  )
  assert.match(operation.message, /Only some retained entries were permanently deleted/)
  // Slot `main` (the first file by id) was removed; its linked name (now the
  // inode's only name) and the caption stay exactly.
  const entries = JSON.parse(
    f.store.one('SELECT snapshot FROM media_quarantine_operations WHERE id=?', op)!.snapshot,
  ).entries as { slot: string; fileId: string }[]
  const first = entries.find((e) => e.slot === 'main')!.fileId
  const second = first === aliasId ? f.files.alpha.id : aliasId
  assert.deepEqual((await readdir(item)).sort(), ['alias-0', 'side-0'])
  assert.equal((await lstat(join(item, 'alias-0'))).nlink, 1)
  assert.equal(await sha256(join(item, 'side-0')), caption)
  // Its file is fully deleted unless it also owns the retained caption (Alpha).
  assert.equal(
    availability(f, first)!.state,
    first === f.files.alpha.id ? 'partially-purged' : 'purged',
  )
  // The other file lost nothing: back to its exact prior owner.
  assert.deepEqual(availability(f, second), { state: 'quarantined', operation_id: op })
  // Nothing removed comes back; recovery of the operation is refused.
  assert.equal((await f.api('recovery-previews', { operationId: op })).status, 409)
  // While the keep stands, a follow-up purge refuses.
  const kept = await f.api('purge-previews', { operationId: op })
  assert.equal(kept.status, 409, kept.text)
  // A reviewed keep release, then an explicit follow-up of only what remains.
  releaseTitle(f)
  const follow = await purge(f, op)
  assert.equal(follow.review.alreadyRemoved, 1)
  assert.equal(follow.review.entries, 2)
  assert.equal(follow.receipt.operation.state, 'purged', JSON.stringify(follow.receipt.operation))
  assert.deepEqual(await readdir(item), [])
  for (const fileId of [f.files.alpha.id, aliasId])
    assert.equal(availability(f, fileId)!.state, 'purged')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_purge_tombstones')!.n, 3)
})

test('a link count that changes is never truncated through: review, confirm and helper refuse and preserve both names', async (t) => {
  const { f, op, item } = await retained(t)
  const hash = await sha256(join(item, 'main'))
  // An unreviewed name outside private storage (same filesystem) refuses review.
  const outside = join(f.root, 'outside-link.mp4')
  await link(join(item, 'main'), outside)
  const refused = await f.api('purge-previews', { operationId: op })
  assert.equal(refused.status, 409, refused.text)
  const { rm } = await import('node:fs/promises')
  await rm(outside)
  // Reviewed exactly, then a name appears after the durable intent: the helper refuses.
  const review = await f.ok('purge-previews', { operationId: op }, 201)
  const { linkSync } = await import('node:fs')
  setPurgeFaultHook(f.store, (phase) => {
    if (phase !== 'after-intent') return
    setPurgeFaultHook(f.store)
    linkSync(join(item, 'main'), outside)
  })
  const receipt = await f.ok(
    `purge-previews/${review.id}/confirm`,
    { digest: review.digest, acknowledge: true },
    200,
  )
  // The helper refused (nothing attempted), but an unreviewed name now exists:
  // the observed link count is unexplained, so the outcome is unknown, not success.
  assert.equal(receipt.operation.state, 'unknown', JSON.stringify(receipt.operation))
  assert.equal(receipt.operation.entries.removed, 0)
  assert.equal(await sha256(join(item, 'main')), hash)
  assert.equal(await sha256(outside), hash)
  assert.equal((await lstat(outside)).nlink, 3)
  assert.equal(availability(f, f.files.alpha.id)!.state, 'unknown')
  assert.equal((await f.api('status')).body.libraries[0].state, 'reconcile')
  // Once the extra name is gone, reconciliation observes; it removes nothing.
  await rm(outside)
  const { review: observed } = await f.reconcile()
  assert.equal(observed.items.length, 1)
  assert.equal(observed.items[0].action, 'purge')
  assert.equal(observed.items[0].observed, 'not-moved')
  assert.deepEqual(availability(f, f.files.alpha.id)!.state, 'quarantined')
  assert.equal((await f.api(`operations/${op}`)).body.recoverable, true)
  assert.equal((await f.recover(op)).receipt.operation.state, 'recovered')
  assert.equal(await sha256(f.paths.alpha), hash)
})

test('active, paused, pending and foreign owners protect retained files from removal', async (t) => {
  const { f, op, item } = await retained(t, false)
  const hash = await sha256(join(item, 'main'))
  const peer = new Store(f.database, f.store.options)
  t.after(() => peer.close())
  for (const [kind, scope, store] of [
    ['playback', { kind: 'file', id: f.files.alpha.id, libraryId: 'films' }, f.store],
    ['cache', { kind: 'file', id: f.files.alpha.id, libraryId: 'films' }, f.store],
    ['scan', { kind: 'library', id: 'films' }, f.store],
    ['import', { kind: 'file', id: f.files.alpha.id, libraryId: 'films' }, peer],
  ] as const) {
    const owner = acquireMediaClaim(store, kind, [scope])
    const r = await f.api('purge-previews', { operationId: op })
    owner.release()
    assert.equal(r.status, 409, `${kind}: ${r.text}`)
  }
  // A claim taken after review but before confirm (another process) also refuses.
  const review = await f.ok('purge-previews', { operationId: op }, 201)
  const foreign = acquireMediaClaim(peer, 'playback', [
    { kind: 'file', id: f.files.alpha.id, libraryId: 'films' },
  ])
  const late = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  foreign.release()
  assert.equal(late.status, 409, late.text)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM media_quarantine_operations WHERE action='purge'")!.n,
    0,
  )
  assert.equal(await sha256(join(item, 'main')), hash)
  assert.deepEqual(availability(f, f.files.alpha.id), { state: 'quarantined', operation_id: op })
})

test('stale, expired, changed-setting and concurrent double confirms; lost replies replay exactly', async (t) => {
  const { f, op, item } = await retained(t, false)
  const hash = await sha256(join(item, 'main'))
  const review = await f.ok('purge-previews', { operationId: op }, 201)
  const stale = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: 'f'.repeat(64),
    acknowledge: true,
  })
  assert.equal(stale.status, 409)
  const unacknowledged = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: review.digest,
  })
  assert.equal(unacknowledged.status, 400)
  f.store.run(
    'UPDATE media_quarantine_previews SET expires_at=? WHERE id=?',
    Date.now() - 1,
    review.id,
  )
  const expired = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(expired.status, 409)
  // A settings revision after review (off, then on with a different window) refuses.
  const fresh = await f.ok('purge-previews', { operationId: op }, 201)
  disablePurge(f)
  assert.equal((await f.api('purge-previews', { operationId: op })).status, 409)
  enablePurge(f, 3)
  const changed = await f.api(`purge-previews/${fresh.id}/confirm`, {
    digest: fresh.digest,
    acknowledge: true,
  })
  assert.equal(changed.status, 409, changed.text)
  assert.equal(await sha256(join(item, 'main')), hash)
  // Two concurrent exact confirms: one effect; the other reports it as a replay.
  const final = await f.ok('purge-previews', { operationId: op }, 201)
  const body = { digest: final.digest, acknowledge: true }
  const [a, b] = await Promise.all([
    f.api(`purge-previews/${final.id}/confirm`, body),
    f.api(`purge-previews/${final.id}/confirm`, body),
  ])
  assert.deepEqual([a.status, b.status], [200, 200])
  assert.equal(a.body.operation.id, b.body.operation.id)
  assert.deepEqual([a.body.replayed, b.body.replayed].sort(), [false, true])
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM media_quarantine_operations WHERE action='purge'")!.n,
    1,
  )
  // A lost reply: the same exact request later returns the original receipt.
  const later = await f.api(`purge-previews/${final.id}/confirm`, body)
  assert.equal(later.body.replayed, true)
  assert.equal(later.body.currentState, 'purged')
})

test('hidden and non-admin profiles get one uniform refusal; enabling admin demoted pauses purge', async (t) => {
  const { f, op } = await retained(t, false)
  const review = await f.ok('purge-previews', { operationId: op }, 201)
  const routes = [
    ['purge-previews', { operationId: op }],
    [`purge-previews/${review.id}/confirm`, { digest: review.digest, acknowledge: true }],
    ['purge-policy-previews', { action: 'disable', expectedRevision: 1 }],
  ] as const
  const answers = new Set<string>()
  for (const change of [
    `UPDATE accounts SET is_admin=0 WHERE id='${f.account}'`,
    `UPDATE profiles SET age_limit=12 WHERE id='${f.ownerId}'`,
  ]) {
    f.store.run(change)
    for (const [path, body] of routes) {
      const r = await f.api(path, body)
      assert.equal(r.status, 403, `${path}: ${r.text}`)
      answers.add(r.text)
      // Malformed bodies are never read before the refusal.
      const raw = await f.call(`manage/media-lifecycle/${path}`, { raw: '{not json' })
      assert.equal(raw.status, 403)
      answers.add(raw.text)
    }
    f.store.run(`UPDATE accounts SET is_admin=1 WHERE id='${f.account}'`)
    f.store.run(`UPDATE profiles SET age_limit=NULL WHERE id='${f.ownerId}'`)
  }
  assert.equal(answers.size, 1, [...answers].join('\n'))
  // Demotion of the enabling administrator pauses purge; it never resumes by itself.
  f.store.run(`UPDATE accounts SET is_admin=0 WHERE id='${f.account}'`)
  const peer = new Store(f.database, f.store.options)
  t.after(() => peer.close())
  const { purgePolicy } = await import('../src/server/media-purge.ts')
  assert.equal(purgePolicy(peer).state, 'paused')
  f.store.run(`UPDATE accounts SET is_admin=1 WHERE id='${f.account}'`)
  assert.equal((await f.api('status')).body.purge.state, 'paused')
  const blocked = await f.api(`purge-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(blocked.status, 409)
  assert.equal(await exists(join(await itemDirectory(f, op), 'main')), true)
  // The settings review validates the window (same parser as HTTP).
  const { previewPurgePolicy, purgePolicy: current } = await import('../src/server/media-purge.ts')
  for (const dwellDays of [0, 366, 1.5, '7'])
    assert.throws(
      () =>
        previewPurgePolicy(f.store, f.owner, {
          action: 'enable',
          expectedRevision: current(f.store).revision,
          dwellDays,
        }),
      (e: { status?: number }) => e.status === 400,
    )
})
