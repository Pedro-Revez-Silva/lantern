import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DOWNLOAD_REFUSALS } from '../src/server/combined-downloads.ts'
import { recheckNativePlayback } from '../src/server/vod-involvement.ts'
import { downloadFixture, PATH } from './helpers/combined-downloads.ts'

function preservePlaybackEnvironment(t: TestContext) {
  const keys = ['LANTERN_NATIVE_ROUTES', 'LANTERN_VOD_INVOLVEMENT_SOCKET'] as const
  const previous = keys.map((key) => process.env[key])
  t.after(() => {
    for (const [i, key] of keys.entries()) {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    }
  })
}

test('native VOD requires a private socket and an explicit negative involvement answer', async (t) => {
  preservePlaybackEnvironment(t)
  const root = await mkdtemp(join(tmpdir(), 'lantern-ipc-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'involves')
  process.env.LANTERN_VOD_INVOLVEMENT_SOCKET = path
  process.env.LANTERN_NATIVE_ROUTES = 'all'
  const query = { fileIds: ['file'], episodeIds: ['episode'] }
  const refused = { status: 409, message: 'Playback is involved.' }
  const check = () => recheckNativePlayback(query, refused.message)
  assert.equal(check(), undefined)

  process.env.LANTERN_NATIVE_ROUTES = 'all,vod'
  await assert.rejects(check()!, refused)
  let answer = 'no\n'
  const server = createServer({ allowHalfOpen: true }, (connection) => {
    let request = ''
    connection.setEncoding('utf8')
    connection.on('data', (piece: string) => (request += piece))
    connection.once('end', () => {
      assert.deepEqual(JSON.parse(request), query)
      connection.end(answer)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  try {
    await chmod(path, 0o600)
    await check()
    answer = 'yes\n'
    await assert.rejects(check()!, refused)
    answer = 'no\nextra'
    await assert.rejects(check()!, refused)
    answer = 'no\n'
    await chmod(path, 0o666)
    await assert.rejects(check()!, refused)
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
  await assert.rejects(check()!, refused)
})

test('combined-download inspection releases its claim and writes no candidate when lanternd is unreachable', async (t) => {
  preservePlaybackEnvironment(t)
  const fixture = await downloadFixture(t)
  process.env.LANTERN_NATIVE_ROUTES = 'vod'
  process.env.LANTERN_VOD_INVOLVEMENT_SOCKET = join(fixture.root, 'missing-involvement-socket')
  const response = await fixture.request(
    'GET',
    `${PATH}/jobs/${fixture.job.id}/candidates/${fixture.index}`,
  )
  assert.equal(response.status, 409)
  assert.deepEqual(response.data, { error: DOWNLOAD_REFUSALS.playing })
  assert.equal(fixture.count('combined_download_staging'), 0)
  assert.equal(fixture.count('media_claims'), 0)
})
