/** Reviewed metadata only: a preview moves nothing (docs/library-quarantine.md). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, link } from 'node:fs/promises'
import { join } from 'node:path'
import { bindingFixture, snapshot, sha256 } from './helpers/file-bindings.ts'
import {
  previewLibraryQuarantine,
  QUARANTINE_CONSUMER_MOUNTED,
} from '../src/server/media-quarantine.ts'
import { acquireMediaClaim } from '../src/server/media-claims.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import { HttpError, id } from '../src/server/store.ts'
import { scanLibrary } from '../src/server/library.ts'
import {
  confirmLifecyclePolicy,
  previewLifecyclePolicy,
} from '../src/server/media-lifecycle-policy.ts'

const code = (n: number) => (e: unknown) => e instanceof HttpError && e.status === n
async function configured(t: Parameters<typeof bindingFixture>[0]) {
  const f = await bindingFixture(t),
    q = join(f.root, 'private-recovery')
  await mkdir(q, { mode: 0o700 })
  const libraries = f.store.options.libraries as { id: string; quarantine?: string }[]
  libraries.find((l) => l.id === 'films')!.quarantine = q
  // Previews need the reviewed enablement and this process's strict-admission cutover.
  const review = previewLifecyclePolicy(f.store, f.owner, { action: 'enable', expectedRevision: 0 })
  await confirmLifecyclePolicy(f.store, f.owner, review.id, {
    digest: review.digest,
    acknowledge: true,
  })
  return { ...f, q }
}

test('an exact manual review exposes safe facts without moving bytes or changing catalogue/history', async (t) => {
  const f = await configured(t),
    before = snapshot(f.store),
    hash = await sha256(f.paths.alpha)
  const review = await previewLibraryQuarantine(f.store, f.owner, {
    fileIds: [f.files.alpha.id],
    note: 'Explicit generated-file decision',
  })
  assert.equal(QUARANTINE_CONSUMER_MOUNTED, true)
  assert.match(review.id, /^[a-f0-9]{32}$/)
  assert.match(review.digest, /^[a-f0-9]{64}$/)
  assert.equal(review.action, 'quarantine')
  assert.equal(review.entries, 1)
  assert.equal(review.files[0].id, f.files.alpha.id)
  assert.equal(review.files[0].title, 'Alpha')
  assert.ok(review.bytes > 0)
  assert.ok(review.expiresAt > Date.now())
  assert.match(review.explanation, /Nothing is permanently deleted/)
  for (const secret of [f.root, f.paths.alpha, f.q])
    assert.equal(JSON.stringify(review).includes(secret), false)
  assert.deepEqual(snapshot(f.store), before)
  assert.equal(await sha256(f.paths.alpha), hash)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_previews')!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 0)
})

test('permanent protection, current owners, recent activity and restricted actors refuse a review', async (t) => {
  const f = await configured(t),
    input = { fileIds: [f.files.alpha.id] },
    before = await sha256(f.paths.alpha)
  await assert.rejects(
    previewLibraryQuarantine(f.store, () => f.profile('limited'), input),
    code(403),
  )
  const owner = acquireMediaClaim(f.store, 'playback', [
    { kind: 'file', id: f.files.alpha.id, libraryId: 'films' },
  ])
  try {
    await assert.rejects(previewLibraryQuarantine(f.store, f.owner, input), code(409))
  } finally {
    owner.release()
  }
  f.store.run(
    'INSERT INTO progress(profile_id,item_id,title_id,position,duration) VALUES (?,?,?,?,?)',
    f.ownerId,
    f.files.alpha.title_id,
    f.files.alpha.title_id,
    0,
    3,
  )
  await assert.rejects(previewLibraryQuarantine(f.store, f.owner, input), code(409))
  // Keeping a different title blocks its own candidate, independently of history.
  keepMedia(f.store, f.owner, {
    scope: { kind: 'file', id: f.files.beta.id },
    expectedRevision: 0,
    requestId: id(),
  })
  await assert.rejects(
    previewLibraryQuarantine(f.store, f.owner, { fileIds: [f.files.beta.id] }),
    code(409),
  )
  assert.equal(await sha256(f.paths.alpha), before)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_previews')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})

test('catalogued aliases are disclosed together and an unknown hard link never enters a review', async (t) => {
  const f = await configured(t),
    alias = join(f.films, 'Alias Alpha (2020).mp4')
  await link(f.paths.alpha, alias)
  await assert.rejects(
    previewLibraryQuarantine(f.store, f.owner, { fileIds: [f.files.alpha.id] }),
    code(409),
  )
  await scanLibrary(f.store)
  const review = await previewLibraryQuarantine(f.store, f.owner, { fileIds: [f.files.alpha.id] })
  assert.equal(review.files.length, 2)
  assert.equal(review.entries, 2)
  assert.ok(review.files.every((file) => file.aliases === 2))
  assert.equal(await sha256(f.paths.alpha), await sha256(alias))
  assert.equal(f.store.one('SELECT COUNT(*) n FROM media_claims')!.n, 0)
})
