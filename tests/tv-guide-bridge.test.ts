import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { selectProfile } from '../src/server/domain.ts'
import { refreshTv, tvChannel } from '../src/server/tv.ts'
import { startTvGuideBridge } from '../src/server/tv-guide-bridge.ts'
import { tvFixture } from './helpers/tv.ts'

async function fromBridge(
  socketPath: string,
  device: string,
  profile: string,
  channel: string,
  path = '/v1',
) {
  const query = new URLSearchParams({ device, profile, channel })
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = request({ socketPath, path: path + '?' + query.toString() }, (res) => {
      res.setEncoding('utf8')
      let parts = ''
      res.on('data', (part) => (parts += part))
      res.on('error', reject)
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode!, body: JSON.parse(parts) })
        } catch (error) {
          reject(error)
        }
      })
    })
    req.on('error', reject)
    req.end()
  })
}

test('guide bridge publishes the same catalog generation without provider addresses', async (t) => {
  const f = await tvFixture(t)
  const directory = mkdtempSync(join(tmpdir(), 'tv-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const socket = join(directory, 'guide.sock')
  const bridge = startTvGuideBridge(f.store, socket)
  assert.ok(bridge)
  await once(bridge, 'listening')
  assert.equal(statSync(socket).mode & 0o777, 0o600)
  assert.equal(startTvGuideBridge(f.store, socket), undefined)
  await refreshTv(f.store, true)

  const first = await fromBridge(socket, f.device, f.owner.id, f.channel.id)
  assert.equal(first.status, 200)
  assert.equal(first.body.version, 1)
  assert.match(first.body.generation, /^[a-f0-9]{32}$/)
  assert.equal(
    first.body.generation,
    f.store.one("SELECT value FROM settings WHERE key='tv_native_refresh_generation'")!.value,
  )
  const channel = await tvChannel(f.store, f.owner, f.channel.id)
  assert.deepEqual(first.body.channels[channel.id], {
    available: channel.available,
    format: channel.format,
    revision: channel.classificationRevision,
  })
  assert.ok(!JSON.stringify(first.body).includes(f.origin))
  assert.ok(!JSON.stringify(first.body).includes('public-provider-fixture'))
  const search = await fromBridge(socket, f.device, f.owner.id, f.channel.id, '/v1/programmes')
  assert.equal(search.status, 200)
  assert.deepEqual(search.body.programmeSource, { loaded: true, problem: false })
  assert.match(search.body.channels[channel.id].configuration, /^[a-f0-9]{64}$/)
  assert.ok(!Object.hasOwn(search.body.channels[channel.id], 'revision'))

  f.state.badPlaylist = true
  await refreshTv(f.store, true)
  const retained = await fromBridge(socket, f.device, f.owner.id, f.channel.id)
  assert.equal(retained.body.generation, first.body.generation)
  assert.equal(retained.body.channels[channel.id].available, true)
  assert.match(retained.body.warning, /Previous channel data is retained/)

  await selectProfile(f.store, f.device, f.child.id)
  assert.deepEqual(await fromBridge(socket, f.device, f.owner.id, f.channel.id), {
    status: 409,
    body: { error: 'The active profile changed. Reload the channel.' },
  })
  const child = await fromBridge(socket, f.device, f.child.id, f.channel.id)
  assert.equal(child.status, 200)
  assert.equal(child.body.administrator, false)
  assert.ok(!Object.hasOwn(child.body.channels[channel.id], 'revision'))
})
