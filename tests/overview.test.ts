import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tvFixture } from './helpers/tv.ts'
import { serverOverview } from '../src/server/overview.ts'
import { handleRequest } from '../src/server/http.ts'
import { selectProfile } from '../src/server/domain.ts'

test('administrator overview reports queue health without creating storage or exposing configuration values', async (t) => {
  const f = await tvFixture(t)
  const archive = join(f.root, 'offline-archive')
  f.store.options.recordingsRoot = archive
  f.store.options.metadataToken = 'public-overview-fixture-token'
  f.store.run(
    "INSERT INTO background_jobs (id,kind,target,signature,state,next_at,updated_at) VALUES (?,'library','overview','fixture','queued',0,0)",
    'a'.repeat(32),
  )
  const requests = f.state.requests.length
  const result = await serverOverview(f.store, f.owner)
  assert.equal(result.database.healthy, true)
  assert.ok(result.database.bytes > 0)
  assert.equal(result.archive.configured, true)
  assert.equal(result.archive.available, false)
  assert.equal(existsSync(archive), false)
  assert.equal(result.overdueJobs, 1)
  assert.equal(result.sources.metadata, true)
  assert.equal(f.state.requests.length, requests)
  assert.ok(!JSON.stringify(result).includes('public-overview-fixture-token'))
  assert.ok(!JSON.stringify(result).includes(f.origin))
  assert.ok(!JSON.stringify(result).includes(f.root))
  const response = await handleRequest(f.store, f.request('manage/status'))
  assert.equal(response.status, 200)
  const features = {
    acquisition: true,
    completedDownloadReview: true,
    mediaProtection: true,
    libraryLifecycle: true,
    recordingLifecycle: true,
    jellyfinMigration: true,
    jellyfinOrganisation: true,
    seerrMigration: true,
    historyImport: true,
  }
  assert.deepEqual((await response.json()).capabilities, features)
  const bootstrap = await handleRequest(f.store, new Request('http://lantern.local/api/bootstrap'))
  assert.equal(bootstrap.status, 200)
  assert.deepEqual((await bootstrap.json()).capabilities, features)
  await selectProfile(f.store, f.device, f.child.id)
  assert.equal((await handleRequest(f.store, f.request('manage/status'))).status, 403)
  assert.equal(
    (await handleRequest(f.store, new Request('http://lantern.local/api/manage/status'))).status,
    401,
  )
})
