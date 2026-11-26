/**
 * Reviewed library quarantine and exact recovery through the production
 * handler, on-disk SQLite, generated media and the actual compiled helper
 * (docs/library-quarantine.md). Nothing is ever permanently deleted.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, mkdir, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { snapshot } from './helpers/file-bindings.ts'
import {
  decodedFrames,
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import { scanLibrary } from '../src/server/library.ts'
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
]
const secretsOf = (f: QuarantineFixture) => [f.root, f.q, f.films, f.helper, 'inode', 'device']
function assertPrivate(f: QuarantineFixture, text: string) {
  for (const secret of secretsOf(f)) assert.equal(text.includes(secret), false, `leaked ${secret}`)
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

test('quarantine makes every route unavailable and exact recovery restores identical playable bytes', async (t) => {
  const f = await quarantineFixture(t)
  const alpha = f.files.alpha
  const alias = join(f.films, 'Alias Alpha (2020).mp4')
  await link(f.paths.alpha, alias)
  await scanLibrary(f.store)
  const aliasId = f.store.one('SELECT id FROM files WHERE path=?', alias)!.id as string
  const subtitle = f.store.one('SELECT id FROM subtitles WHERE file_id=?', alpha.id)!.id as string
  const hashes = { media: await sha256(f.paths.alpha), caption: await sha256(f.caption) }
  ensureQuarantineSchema(f.store)
  const before = snapshot(f.store, HISTORY)
  const filesBefore = f.store.all('SELECT * FROM files ORDER BY id')
  assert.equal(await streamStatus(f, alpha.id), 200)
  assert.equal(await streamStatus(f, aliasId), 200)

  // Off by default: no review is possible until the policy is reviewed and confirmed.
  const off = await f.api('quarantine-previews', { fileIds: [alpha.id] })
  assert.equal(off.status, 409)
  const enabled = await f.enable()
  assert.equal(enabled.policy.state, 'active')
  assert.equal(enabled.policy.strictAdmission, true)

  const { review, receipt } = await f.quarantine([alpha.id])
  assert.equal(review.files.length, 2, 'the catalogued alias is disclosed')
  assert.equal(review.aliases, 1)
  assert.equal(review.captions, 1)
  assert.equal(review.entries, 3)
  assertPrivate(f, JSON.stringify(review))
  assert.equal(receipt.operation.state, 'quarantined', JSON.stringify(receipt))
  assert.equal(receipt.replayed, false)
  assertPrivate(f, JSON.stringify(receipt))
  // Nothing left at the original locations; the bytes live in private storage.
  assert.equal(await lstat(f.paths.alpha).catch(() => null), null)
  assert.equal(await lstat(alias).catch(() => null), null)
  assert.equal(await lstat(f.caption).catch(() => null), null)
  const op = receipt.operation.id
  const item = (await readdir(join(f.q, 'items', op)))[0]
  assert.equal(await sha256(join(f.q, 'items', op, item, 'main')), hashes.media)

  // Raw, alias, ranged, sidecar and playback routes all refuse.
  assert.equal(await streamStatus(f, alpha.id), 404)
  assert.equal(await streamStatus(f, aliasId), 404)
  assert.equal(await streamStatus(f, alpha.id, { Range: 'bytes=0-99' }), 404)
  assert.equal((await f.call(`subtitles/${subtitle}`)).status, 404)
  const play = await f.call('playback', { body: { fileId: alpha.id, mode: 'direct' } })
  assert.ok(play.status >= 400, play.text)
  // A rescan preserves rows/probes and never catalogues private staging.
  await scanLibrary(f.store)
  assert.equal(f.store.one('SELECT present FROM files WHERE id=?', alpha.id)!.present, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files WHERE path LIKE ?', `${f.q}%`)!.n, 0)

  // Exact confirm replay returns the stored operation and never moves again.
  const replay = await f.api(`quarantine-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.equal(replay.body.operation.id, op)

  const recovered = await f.recover(op)
  assert.equal(recovered.review.captions, 1)
  assert.equal(recovered.receipt.operation.state, 'recovered', JSON.stringify(recovered.receipt))
  assert.equal(await sha256(f.paths.alpha), hashes.media)
  assert.equal(await sha256(alias), hashes.media)
  assert.equal(await sha256(f.caption), hashes.caption)
  assert.equal((await lstat(alias)).ino, (await lstat(f.paths.alpha)).ino)
  // Strict admission stays on: untracked raw reads refuse, tracked playback serves.
  assert.equal(await streamStatus(f, alpha.id), 409)
  assert.equal((await f.call(`subtitles/${subtitle}`)).status, 200)
  const served = await f.playTracked(alpha.id)
  assert.equal(served.status, 200)
  const copy = join(f.root, 'served.mp4')
  await writeFile(copy, served.bytes!)
  assert.equal(await sha256(copy), hashes.media)
  assert.equal(await decodedFrames(copy), 36)
  // Identity, provenance and personal state are identical; only availability changed.
  assert.deepEqual(snapshot(f.store, HISTORY), before)
  assert.deepEqual(f.store.all('SELECT * FROM files ORDER BY id'), filesBefore)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_audit')!.n >= 6, true)
})

test('active, paused and pending owners refuse overlap; a disjoint source works; foreign claims survive cutover', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  // Another connection (standing in for another process) holds an untracked fence.
  const { Store } = await import('../src/server/store.ts')
  const peer = new Store(f.database, f.store.options)
  t.after(() => peer.close())
  const foreign = acquireMediaClaim(peer, 'playback', [
    { kind: 'file', id: f.files.gamma1.id, libraryId: 'shows' },
  ])
  await f.enable()
  // Local cutover is not global quiescence: the foreign row stays protective.
  assert.equal(f.store.one("SELECT COUNT(*) n FROM media_claims WHERE kind='playback'")!.n, 1)
  // A tracked paused session (no heartbeat, no stop) on alpha.
  const start = await f.call('playback', { body: { fileId: f.files.alpha.id, mode: 'direct' } })
  assert.equal(start.status, 200, start.text)
  const owned = await f.call(`playback/${start.body.id}/ownership`, {
    body: {},
    headers: { 'X-Lantern-Profile': f.ownerId },
  })
  assert.equal(owned.status, 200, owned.text)
  const refused = await f.api('quarantine-previews', { fileIds: [f.files.alpha.id] })
  assert.equal(refused.status, 409, refused.text)
  for (const [kind, scope] of [
    ['cache', { kind: 'file', id: f.files.beta.id, libraryId: 'films' }],
    ['import', { kind: 'file', id: f.files.beta.id, libraryId: 'films' }],
    ['conversion', { kind: 'file', id: f.files.beta.id, libraryId: 'films' }],
    ['scan', { kind: 'library', id: 'films' }],
    ['playback', { kind: 'file', id: f.files.beta.id, libraryId: 'films' }],
  ] as const) {
    const owner = acquireMediaClaim(f.store, kind, [scope])
    const r = await f.api('quarantine-previews', { fileIds: [f.files.beta.id] })
    owner.release()
    assert.equal(r.status, 409, `${kind}: ${r.text}`)
  }
  // Disjoint owners (a recording capture, a foreign show) do not block beta.
  const capture = acquireMediaClaim(f.store, 'capture', [
    { kind: 'recording', id: 'fixture-recording', libraryId: 'archive:recordings' },
  ])
  const done = await f.quarantine([f.files.beta.id])
  capture.release()
  assert.equal(done.receipt.operation.state, 'quarantined')
  await f.call(`playback/${start.body.id}/stop`, {
    body: {},
    headers: { 'X-Lantern-Profile': f.ownerId },
  })
  foreign.release()
  assert.equal(await lstat(f.paths.alpha).then(() => true), true)
})

test('a keep added mid-operation stops further moves: truthful partial caption, exact recovery with the keep kept', async (t) => {
  const f = await quarantineFixture(t)
  const hashes = { media: await sha256(f.paths.alpha), caption: await sha256(f.caption) }
  await f.enable()
  const { setQuarantineFaultHook } = await import('../src/server/media-quarantine.ts')
  setQuarantineFaultHook(f.store, (phase) => {
    if (phase !== 'after-move') return
    setQuarantineFaultHook(f.store)
    keepMedia(f.store, f.owner, {
      scope: { kind: 'file', id: f.files.beta.id },
      expectedRevision: 0,
      requestId: id(),
    })
  })
  const { receipt } = await f.quarantine([f.files.alpha.id])
  assert.equal(receipt.operation.state, 'partial', JSON.stringify(receipt.operation))
  assert.equal(receipt.operation.entries.moved, 1)
  assert.equal(receipt.operation.entries.original, 1)
  assert.equal(receipt.operation.files[0].state, 'partial')
  assert.match(receipt.operation.message, /nothing was rolled back/)
  assert.equal(await lstat(f.paths.alpha).catch(() => null), null)
  assert.equal(await sha256(f.caption), hashes.caption, 'the caption stayed where it was')
  assert.equal(await streamStatus(f, f.files.alpha.id), 404)
  // A keep on the retained file itself never prevents restoring it.
  keepMedia(f.store, f.owner, {
    scope: { kind: 'file', id: f.files.alpha.id },
    expectedRevision: 0,
    requestId: id(),
  })
  const { receipt: back } = await f.recover(receipt.operation.id)
  assert.equal(back.operation.state, 'recovered')
  assert.equal(await sha256(f.paths.alpha), hashes.media)
  assert.equal(
    f.store.one(
      "SELECT kept FROM media_keep_current WHERE scope='file' AND scope_id=?",
      f.files.alpha.id,
    )!.kept,
    1,
  )
  // Kept files cannot be moved again.
  const kept = await f.api('quarantine-previews', { fileIds: [f.files.alpha.id] })
  assert.equal(kept.status, 409)
})

test('occupied or missing original destinations refuse recovery without deleting anything', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  const nested = join(f.films, 'Nested')
  await mkdir(nested)
  const epsilon = join(nested, 'Epsilon (2018).mp4')
  await link(f.paths.beta, join(f.root, 'beta-copy.mp4'))
  const { copyFile } = await import('node:fs/promises')
  await copyFile(f.paths.beta, epsilon)
  await scanLibrary(f.store)
  const epsilonId = f.store.one('SELECT id FROM files WHERE path=?', epsilon)!.id as string
  const hash = await sha256(f.paths.alpha)
  await f.enable()
  const first = await f.quarantine([f.files.alpha.id])
  // A replacement occupies the original path: it is never replaced or removed.
  await writeFile(f.paths.alpha, 'unrelated occupant')
  const occupied = await f.api('recovery-previews', { operationId: first.receipt.operation.id })
  assert.equal(occupied.status, 409, occupied.text)
  assert.match(occupied.body.error, /occupied/)
  assert.equal(
    String(await (await import('node:fs/promises')).readFile(f.paths.alpha)),
    'unrelated occupant',
  )
  // The occupant itself stays unavailable while the retained identity is unresolved.
  assert.equal(await streamStatus(f, f.files.alpha.id), 404)
  // Review first, then an occupant appears before confirmation: refused under the flock.
  await rename(f.paths.alpha, join(f.root, 'occupant.bin'))
  const review = await f.ok('recovery-previews', { operationId: first.receipt.operation.id }, 201)
  await writeFile(f.paths.alpha, 'late occupant')
  const late = await f.api(`recovery-previews/${review.id}/confirm`, {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(late.status, 409, late.text)
  await rename(f.paths.alpha, join(f.root, 'late-occupant.bin'))
  const item = (await readdir(join(f.q, 'items', first.receipt.operation.id)))[0]
  assert.equal(await sha256(join(f.q, 'items', first.receipt.operation.id, item, 'main')), hash)
  const ok = await f.recover(first.receipt.operation.id)
  assert.equal(ok.receipt.operation.state, 'recovered')
  assert.equal(await sha256(f.paths.alpha), hash)
  // A missing original folder is never created.
  const second = await f.quarantine([epsilonId])
  const { rmdir } = await import('node:fs/promises')
  await rmdir(nested)
  const missing = await f.api('recovery-previews', { operationId: second.receipt.operation.id })
  assert.equal(missing.status, 409)
  assert.match(missing.body.error, /folder is missing/)
  await mkdir(nested)
  assert.equal((await f.recover(second.receipt.operation.id)).receipt.operation.state, 'recovered')
})

test('double confirm and a lost reply replay the one stored operation; reviews are bound to actor, digest and time', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  await f.enable()
  const review = await f.ok('quarantine-previews', { fileIds: [f.files.alpha.id] }, 201)
  const body = { digest: review.digest, acknowledge: true }
  const wrong = await f.api(`quarantine-previews/${review.id}/confirm`, {
    ...body,
    digest: 'f'.repeat(64),
  })
  assert.equal(wrong.status, 409)
  const unacknowledged = await f.api(`quarantine-previews/${review.id}/confirm`, {
    digest: review.digest,
  })
  assert.equal(unacknowledged.status, 400)
  const [a, b] = await Promise.all([
    f.api(`quarantine-previews/${review.id}/confirm`, body),
    f.api(`quarantine-previews/${review.id}/confirm`, body),
  ])
  assert.equal(a.status, 200, a.text)
  assert.equal(b.status, 200, b.text)
  assert.equal(a.body.operation.id, b.body.operation.id)
  assert.deepEqual([a.body.replayed, b.body.replayed].sort(), [false, true])
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 1)
  // A lost reply: the exact retry reports the stored truth, later too.
  const again = await f.api(`quarantine-previews/${review.id}/confirm`, body)
  assert.equal(again.body.replayed, true)
  assert.equal(again.body.currentState, 'quarantined')
  const status = await f.api(`operations/${a.body.operation.id}`)
  assert.equal(status.body.state, 'quarantined')
  // Another administrator cannot confirm or read this actor's review; expiry refuses.
  const beta = await f.ok('quarantine-previews', { fileIds: [f.files.beta.id] }, 201)
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', 'deputy', f.device)
  const foreign = await f.api(`quarantine-previews/${beta.id}/confirm`, {
    digest: beta.digest,
    acknowledge: true,
  })
  assert.equal(foreign.status, 404)
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.ownerId, f.device)
  f.store.run(
    'UPDATE media_quarantine_previews SET expires_at=? WHERE id=?',
    Date.now() - 1,
    beta.id,
  )
  const expired = await f.api(`quarantine-previews/${beta.id}/confirm`, {
    digest: beta.digest,
    acknowledge: true,
  })
  assert.equal(expired.status, 409)
  assert.equal(await lstat(f.paths.beta).then(() => true), true)
})

test('strict private API: uniform refusals, strict queries and bodies, private no-store answers', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  const ok = await f.api('status')
  assert.equal(ok.status, 200)
  assert.equal(ok.headers.get('cache-control'), 'private, no-store')
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
  assertPrivate(f, ok.text)
  assert.deepEqual(
    ok.body.libraries.map((l: { id: string; state: string }) => [l.id, l.state]),
    [
      ['films', 'ready'],
      ['shows', 'read-only'],
    ],
  )
  const refusals = new Set<string>()
  for (const profile of ['limited', f.guestId]) {
    f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', profile, f.device)
    for (const [path, body] of [
      ['status', undefined],
      ['candidates?library=films', undefined],
      ['quarantine-previews', { fileIds: [f.files.alpha.id] }],
      ['policy-previews', { action: 'enable', expectedRevision: 0 }],
    ] as const) {
      const r = await f.api(path, body)
      assert.equal(r.status, 403, `${profile} ${path}`)
      refusals.add(r.body.error)
    }
  }
  assert.equal(refusals.size, 1, 'one uniform refusal')
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.ownerId, f.device)
  for (const path of [
    'status?x=1',
    'candidates',
    'candidates?library=films&library=films',
    'candidates?library=films&extra=1',
    'candidates?library=FILMS',
    'operations?library=films&cursor=bad',
  ]) {
    const r = await f.api(path)
    assert.equal(r.status, 400, path)
  }
  assert.equal((await f.api('candidates?library=elsewhere')).status, 404)
  const write = (raw: string, path = 'policy-previews') =>
    f.call(`manage/media-lifecycle/${path}`, { raw })
  assert.equal(
    (await write('{"action":"enable","expectedRevision":0}', 'policy-previews?x=1')).status,
    400,
  )
  assert.equal((await write('')).status, 400)
  assert.equal((await write('{bad')).status, 400)
  assert.equal((await write('{"action":"enable","expectedRevision":0,"extra":1}')).status, 400)
  // Character count under the bound, actual UTF-8 bytes over it.
  const big = JSON.stringify({ fileIds: [f.files.alpha.id], note: 'é'.repeat(9000) })
  assert.ok(big.length < 16384 && Buffer.byteLength(big) > 16384)
  assert.equal((await write(big, 'quarantine-previews')).status, 413)
  const invalid = await f.call('manage/media-lifecycle/policy-previews', {
    raw: '{"action":"enable","expectedRevision":0,"x":"�"}'.replace('�', '\xff'),
  })
  assert.equal(invalid.status, 400)
  assert.equal((await f.api('unknown')).status, 404)
  const candidates = await f.api('candidates?library=films')
  assert.equal(candidates.status, 200)
  assert.ok(candidates.body.items.length >= 2)
  assertPrivate(f, candidates.text)
})

test('documented limit: a keep on a retained file holds other reviews until it is recovered', async (t) => {
  const f = await quarantineFixture(t, { caption: false })
  await f.enable()
  const { receipt } = await f.quarantine([f.files.alpha.id])
  keepMedia(f.store, f.owner, {
    scope: { kind: 'file', id: f.files.alpha.id },
    expectedRevision: 0,
    requestId: id(),
  })
  const held = await f.api('quarantine-previews', { fileIds: [f.files.beta.id] })
  assert.equal(held.status, 409)
  assert.match(held.body.error, /cannot be fully verified/)
  await f.recover(receipt.operation.id)
  assert.equal((await f.api('quarantine-previews', { fileIds: [f.files.beta.id] })).status, 201)
})
