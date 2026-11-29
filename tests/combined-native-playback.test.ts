import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Profile } from '../src/lib/types.ts'
import { provisionCombinedConversionSchema } from '../src/server/combined-conversion.ts'
import { provisionCombinedDownloadsSchema } from '../src/server/combined-downloads.ts'
import { startPartsPlayback } from '../src/server/episode-parts-playback.ts'
import { fileRecordOwner } from '../src/server/file-record-owner.ts'
import { streamFile } from '../src/server/library.ts'
import { startPlayback } from '../src/server/playback.ts'
import { Store } from '../src/server/store.ts'

test('combined review requires the three existing ownership groups', () => {
  const env = {
    LANTERN_FILE_RECORD_OWNER: 'lanternd',
    LANTERN_DEMO: 'false',
    LANTERN_NATIVE_ROUTES: 'library-scanning,combined-review,vod',
  }
  assert.throws(() => fileRecordOwner(env), /requires library-scanning, vod and jellyfin/)
  assert.equal(
    fileRecordOwner({
      ...env,
      LANTERN_NATIVE_ROUTES: env.LANTERN_NATIVE_ROUTES + ',jellyfin',
    }),
    'lanternd',
  )
})

test('Node refuses new VOD readers while Go can confirm a combined review', async (t) => {
  const routes = 'library-scanning,combined-review,vod,jellyfin'
  const previous = process.env.LANTERN_NATIVE_ROUTES
  process.env.LANTERN_NATIVE_ROUTES = routes
  t.after(() => {
    if (previous === undefined) delete process.env.LANTERN_NATIVE_ROUTES
    else process.env.LANTERN_NATIVE_ROUTES = previous
  })
  const store = new Store(':memory:', { demo: false, fileRecordOwner: 'lanternd' })
  t.after(() => store.close())
  const profile = {} as Profile
  const blocked = {
    status: 503,
    message: 'VOD playback is owned by lanternd during combined episode review.',
  }
  await assert.rejects(
    startPlayback(store, profile, 'device', { fileId: 'source', mode: 'auto' }),
    blocked,
  )
  await assert.rejects(
    startPartsPlayback(store, profile, 'device', 'show', {
      fileId: 'source',
      episodeId: 'episode',
      partsId: 'parts',
      partsContract: 1,
      mode: 'auto',
    }),
    blocked,
  )
  await assert.rejects(
    streamFile(store, profile, 'source', new Request('http://127.0.0.1/')),
    blocked,
  )
})

test('Node can provision the conversion journal at boot before enabling writes', (t) => {
  const store = new Store(':memory:', { demo: false })
  t.after(() => store.close())
  provisionCombinedConversionSchema(store)
  provisionCombinedConversionSchema(store)
  assert.deepEqual(
    store
      .all(
        "SELECT type, name FROM sqlite_master WHERE tbl_name='combined_episode_conversions' AND sql IS NOT NULL ORDER BY name",
      )
      .map(({ name, type }) => [name, type]),
    [
      ['combined_episode_conversions', 'table'],
      ['combined_episode_conversions_no_delete', 'trigger'],
      ['combined_episode_conversions_no_update', 'trigger'],
    ],
  )
})

test('Node provisions download review state and immutable imports at boot', (t) => {
  const store = new Store(':memory:', { demo: false })
  t.after(() => store.close())
  provisionCombinedDownloadsSchema(store)
  provisionCombinedDownloadsSchema(store)
  assert.deepEqual(
    store
      .all(
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'combined_download_%' ORDER BY name",
      )
      .map(({ name }) => name),
    ['combined_download_imports', 'combined_download_staging'],
  )
})
