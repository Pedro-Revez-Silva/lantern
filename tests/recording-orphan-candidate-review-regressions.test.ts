import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rename, mkdir, rmdir } from 'node:fs/promises'
import { candidateFixture } from './helpers/recording-orphan-candidates.ts'
import { setRecordingOrphanCandidateTestHooks as hooks } from '../src/server/recording-orphan-candidates.ts'
const tick = () => new Promise<void>((r) => setImmediate(r))

test('control: serial duplicate continuation returns the same page', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(90)
  const p1 = await f.browse()
  const a = await f.browse(p1.body.next)
  const b = await f.browse(p1.body.next)
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  assert.equal(b.body.replayed, true)
  assert.deepEqual(b.body.items, a.body.items)
  assert.equal(b.body.page, a.body.page)
})
test('safety: overlapping duplicate continuation must replay one page', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(90)
  const p1 = await f.browse()
  let entered!: () => void, release!: () => void
  const seen = new Promise<void>((r) => (entered = r)),
    gate = new Promise<void>((r) => (release = r))
  let locks = 0
  hooks(f.store, {
    point: async (name) => {
      if (name === 'locked') {
        locks++
        entered()
        await gate
      }
    },
  })
  const a = f.browse(p1.body.next)
  await seen
  const b = f.browse(p1.body.next)
  await tick()
  await tick()
  release()
  const [x, y] = await Promise.all([a, b])
  hooks(f.store, {})
  assert.equal(locks, 1, 'only one continuation operation reaches the lock window')
  assert.equal(x.status, 200)
  assert.equal(y.status, 200)
  assert.equal(x.body.page, y.body.page, 'same token must not produce different pages')
  assert.deepEqual(x.body.items, y.body.items)
})
test('control: advancing after assets replacement invalidates', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(90)
  const p = await f.browse()
  await rename(f.assets, f.assets + '-old')
  await mkdir(f.assets)
  try {
    assert.equal((await f.browse(p.body.next)).status, 410)
  } finally {
    await rmdir(f.assets)
    await rename(f.assets + '-old', f.assets)
  }
})
test('safety: replay after assets replacement must invalidate too', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(90)
  const p = await f.browse()
  const p2 = await f.browse(p.body.next)
  assert.equal(p2.status, 200)
  await rename(f.assets, f.assets + '-old')
  await mkdir(f.assets)
  try {
    const r = await f.browse(p.body.next)
    assert.equal(r.status, 410, 'cached page is still bound to archive inode')
  } finally {
    await rmdir(f.assets)
    await rename(f.assets + '-old', f.assets)
  }
})

test('unhooked concurrent requests for one continuation return one page', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(90)
  const p = await f.browse()
  const replies = await Promise.all([
    f.browse(p.body.next),
    f.browse(p.body.next),
    f.browse(p.body.next),
  ])
  for (const r of replies) {
    assert.equal(r.status, 200)
    assert.equal(r.body.page, 2)
    assert.deepEqual(r.body.items, replies[0].body.items)
  }
  assert.equal(replies.filter((r) => r.body.replayed === false).length, 1)
})

test('finished last-page replay still succeeds after its handles close', async (t) => {
  const f = await candidateFixture(t)
  await f.plant(30)
  let page = await f.browse()
  while (page.body.next) page = await f.browse(page.body.next)
  assert.equal(page.status, 200)
  assert.ok(page.body.cursor)
  assert.equal(page.body.next, null)
  const replay = await f.browse(page.body.cursor)
  assert.equal(replay.status, 200)
  assert.equal(replay.body.replayed, true)
  assert.deepEqual(replay.body.items, page.body.items)
})
