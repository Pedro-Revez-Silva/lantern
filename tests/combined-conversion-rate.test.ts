import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'

test('frame-probing conversion inspection has the same bounded request budget as registration inspection', async (t) => {
  for (const kind of ['candidates', 'conversions'])
    await t.test(kind, async (t) => {
      const f = await tvFixture(t)
      // A well-formed missing staging token exercises the production route and
      // budget without repeatedly decoding synthetic media just to count calls.
      const path = `manage/combined-episodes/${kind}/${'0'.repeat(32)}`
      for (let n = 0; n < 20; n++) {
        const response = await handleRequest(f.store, f.request(path))
        await response.text()
        assert.equal(response.status, 404)
      }
      const refused = await handleRequest(f.store, f.request(path))
      await refused.text()
      assert.equal(refused.status, 429)
    })
  await t.test('lightweight title metadata keeps its existing budget', async (t) => {
    const f = await tvFixture(t)
    for (let n = 0; n < 25; n++) {
      const response = await handleRequest(
        f.store,
        f.request('manage/combined-episodes/titles/missing'),
      )
      await response.text()
      assert.equal(response.status, 404)
    }
    const inspection = await handleRequest(
      f.store,
      f.request(`manage/combined-episodes/conversions/${'0'.repeat(32)}`),
    )
    await inspection.text()
    assert.equal(
      inspection.status,
      404,
      'cheap metadata must not exhaust the separate expensive conversion budget',
    )
  })
})
