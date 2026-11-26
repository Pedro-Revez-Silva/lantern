import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tvFixture, listing, guideXml } from './helpers/tv.ts'
import { refreshTv, tvGuide, classifyChannel } from '../src/server/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { selectProfile } from '../src/server/domain.ts'
import { startDvrRules, settleDvrRules } from '../src/server/dvr-rules.ts'

test('integrated rule endpoints wake the worker, deduplicate repeated passes and enforce profile access', async (t) => {
  const f = await tvFixture(t)
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlistId = 'guide-family'
  const start = Math.ceil(Date.now() / 1000) * 1000 + 3600000
  f.state.guide = guideXml(
    listing(start, start + 1800000, 'Family show') +
      listing(start + 86400000, start + 88200000, 'Family show'),
  )
  await refreshTv(f.store, true)
  const channel = (await tvGuide(f.store, f.owner)).channels[0]
  classifyChannel(f.store, f.owner, channel.id, 6)
  const worker = startDvrRules(f.store, 60000)
  try {
    await settleDvrRules(f.store)
    const response = await handleRequest(
      f.store,
      f.request('dvr-rules', 'POST', {
        channelId: channel.id,
        title: 'Family show',
        paddingBeforeSeconds: 120,
      }),
    )
    assert.equal(response.status, 201, await response.clone().text())
    const rule = await response.json()
    await settleDvrRules(f.store)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
    const again = await handleRequest(
      f.store,
      f.request(`dvr-rules/${rule.id}/evaluate`, 'POST', {}),
    )
    assert.equal(again.status, 200)
    await settleDvrRules(f.store)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
    assert.equal(
      (await handleRequest(f.store, f.request(`dvr-rules/${rule.id}`, 'POST', { enabled: false })))
        .status,
      200,
    )
    assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 2)
    await selectProfile(f.store, f.device, f.child.id)
    assert.equal((await handleRequest(f.store, f.request(`dvr-rules/${rule.id}`))).status, 404)
    assert.equal(
      (await handleRequest(f.store, f.request(`dvr-rules/${rule.id}`, 'POST', { enabled: true })))
        .status,
      404,
    )
    const list = await (await handleRequest(f.store, f.request('dvr-rules'))).json()
    assert.deepEqual(list.items, [])
  } finally {
    worker.stop()
    await settleDvrRules(f.store)
  }
})
