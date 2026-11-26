import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { previewFixture, PREVIEW_BASE as BASE } from './helpers/combined-download-previews.ts'
async function reviewed(t: TestContext) {
  const f = await previewFixture(t)
  const c = await f.inspect()
  assert.equal(c.status, 200, c.text)
  const r = await f.propose(c.json.candidateId)
  assert.equal(r.status, 201, r.text)
  return {
    ...f,
    r: r.json,
    confirm: () =>
      f.call(`${BASE}/reviews/${r.json.id}/confirm`, 'POST', {
        digest: r.json.digest,
        acknowledge: true,
      }),
  }
}
test('unchanged import, replay, and immutable status survive actual receipt pruning', async (t) => {
  const f = await reviewed(t)
  const c = await f.confirm()
  assert.equal(c.status, 200, c.text)
  assert.equal(c.json.reviewId, f.r.id)
  assert.equal(c.json.reviewDigest, f.r.digest)
  assert.equal((await f.confirm()).json.replayed, true)
  // Age the staging receipt, then call the actual prune path with another eligible file inspection.
  f.store.run(
    'UPDATE combined_download_staging SET confirmed_at=?,expires_at=? WHERE id=?',
    Date.now() - 25 * 3600000,
    Date.now() - 25 * 3600000,
    f.r.id,
  )
  const ix = f.state.torrents[0].fileList.find((x) => x.name.endsWith('E05.mp4'))!.index
  assert.equal((await f.call(`${BASE}/jobs/${f.job.id}/candidates/${ix}`)).status, 200)
  assert.equal(f.store.one('SELECT 1 FROM combined_download_staging WHERE id=?', f.r.id), undefined)
  const status = await f.call(`${BASE}/reviews/${f.r.id}`)
  assert.equal(status.json.state, 'confirmed', status.text)
  assert.equal(status.json.receipt.setId, c.json.setId)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM combined_download_imports')!.n, 1)
})
test('episode rename after review refuses with no import (paired identity control)', async (t) => {
  const f = await reviewed(t)
  f.store.run("UPDATE episodes SET name='Renamed episode' WHERE id='preview-e1'")
  const c = await f.confirm()
  assert.equal(c.status, 409, c.text)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM combined_download_imports')!.n, 0)
})
test('title name changed after review must refuse exact reviewed title facts', async (t) => {
  const f = await reviewed(t)
  assert.equal(f.r.title.name, 'Preview Show')
  f.store.run("UPDATE titles SET name='Different displayed series' WHERE id='preview'")
  const c = await f.confirm()
  assert.equal(c.status, 409, 'exact displayed title changed since review')
})
test('strict query contract refuses unknown parameters', async (t) => {
  const f = await reviewed(t)
  const paths: [string, string, unknown?][] = [
    [`jobs/${f.job.id}/candidates/0`, 'GET'],
    [`reviews/${f.r.id}`, 'GET'],
    ['reviews', 'POST', { candidateId: f.r.candidate.candidateId, ranges: [], evidence: 'unused' }],
    [`reviews/${f.r.id}/confirm`, 'POST', { digest: f.r.digest, acknowledge: true }],
    [`reviews/${f.r.id}/cancel`, 'POST', {}],
  ]
  for (const query of ['unexpected=1', 'unexpected=1&unexpected=2'])
    for (const [path, method, body] of paths) {
      const response = await f.call(`${BASE}/${path}?${query}`, method, body)
      assert.equal(response.status, 400, response.text)
    }
  assert.equal(f.store.one('SELECT COUNT(*) n FROM combined_download_imports')!.n, 0)
  assert.equal((await f.call(`${BASE}/reviews/${f.r.id}`)).json.state, 'pending')
})
