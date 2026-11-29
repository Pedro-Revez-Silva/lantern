import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lockNodeSubtitleOwner } from '../src/server/file-record-owner.ts'
import { handleRequest } from '../src/server/http.ts'
import { ensureSubtitleOwnerSchema } from '../src/server/subtitle-owner.ts'
import {
  protectSubtitleRequests,
  subtitleRequestOwner,
} from '../src/server/subtitle-request-owner.ts'
import { tvFixture } from './helpers/tv.ts'

test('subtitle owner cutover requires its named group and writer setting together', () => {
  assert.equal(subtitleRequestOwner({ LANTERN_NATIVE_ROUTES: 'all' }), 'node')
  assert.equal(
    subtitleRequestOwner({
      LANTERN_NATIVE_ROUTES: 'all, subtitle-owner',
      LANTERN_SUBTITLE_REQUEST_OWNER: 'lanternd',
    }),
    'lanternd',
  )
  assert.throws(() => subtitleRequestOwner({ LANTERN_NATIVE_ROUTES: 'subtitle-owner' }), /together/)
  assert.throws(
    () => subtitleRequestOwner({ LANTERN_SUBTITLE_REQUEST_OWNER: 'lanternd' }),
    /together/,
  )
})

test('Node refuses subtitle owner requests and SQL while Go owns that database', async (t) => {
  const f = await tvFixture(t, true)
  f.store.options.subtitleRequestOwner = 'lanternd'
  ensureSubtitleOwnerSchema(f.store)
  protectSubtitleRequests(f.store)
  const reply = await handleRequest(f.store, f.request('manage/subtitle-owner', 'GET'))
  assert.equal(reply.status, 503)
  assert.match(await reply.text(), /owned by lanternd/)
  assert.throws(
    () =>
      f.store.run(
        "INSERT INTO subtitle_owner_policy(id,state,revision,updated_at) VALUES (1,'on',1,1)",
      ),
    /owned by lanternd/,
  )
  const unlock = lockNodeSubtitleOwner(f.path)
  try {
    assert.throws(() => lockNodeSubtitleOwner(f.path), /lock subtitle request ownership/)
  } finally {
    unlock()
  }
})
