/** Real encrypted rolling media, SQLite and production HTTP routes; no outside services. */
import { before, test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import { join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { tvFixture } from './helpers/tv.ts'
import {
  encodeRamp,
  rollingProvider,
  cacheFiles,
  frameIds,
  type Encoded,
} from './helpers/provider-hls-timeshift.ts'
import { handleRequest } from '../src/server/http.ts'
import { classifyChannel, refreshTv } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import type { ProviderTimeshift } from '../src/server/provider-hls-timeshift.ts'
import { setWatched } from '../src/server/domain.ts'

let clear: Encoded, reordered: Encoded
before(async () => {
  clear = await encodeRamp({ seconds: 20, frameIds: true })
  reordered = await encodeRamp({ seconds: 20, frameIds: true, bframes: 2 })
})
const sequence = 4294967297
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex')
// Public deterministic fixture material, independent of the product IV/parser helpers.
const keyFor = (n: number) =>
  createHash('sha256').update(`public AES fixture key ${n}`).digest().subarray(0, 16)
const ivFor = (n: number, explicit: boolean) => {
  const iv = Buffer.alloc(16)
  iv.writeBigUInt64BE(BigInt(explicit ? 100 + n : sequence + n), 8)
  return iv
}
const encrypt = (bytes: Buffer, n: number, explicit: boolean) => {
  const cipher = createCipheriv('aes-128-cbc', keyFor(n), ivFor(n, explicit))
  return Buffer.concat([cipher.update(bytes), cipher.final()])
}
async function wait(check: () => boolean | Promise<boolean>, label: string) {
  const until = Date.now() + 15000
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`Timed out: ${label}`)
    await new Promise((r) => setTimeout(r, 30))
  }
}
async function fixture(
  t: TestContext,
  options: { bframes?: boolean; master?: boolean; sameUri?: boolean; mixed?: boolean } = {},
) {
  const f = await tvFixture(t)
  const media = options.bframes ? reordered : clear
  const provider = await rollingProvider(t, { media, sequence, window: 16, master: options.master })
  provider.state.frozen = 0
  const mode = (n: number) =>
    options.mixed && n % 3 === 0 ? 'none' : n % 2 ? 'explicit' : 'implicit'
  const keyPath = (n: number) =>
    `/keys/${options.sameUri ? 'current' : n}.bin?access=public-fixture-key-token`
  provider.state.playlist = (text) =>
    text
      .replace('VERSION:3', 'VERSION:5')
      .replace(/(#EXTINF:[^\n]+\n\/seg\/(\d+)\.ts[^\n]*\n)/g, (block, _copy, number) => {
        const n = Number(number),
          kind = mode(n)
        const tag =
          kind === 'none'
            ? 'METHOD=NONE'
            : `METHOD=AES-128,URI="${keyPath(n)}",KEYFORMAT="identity",KEYFORMATVERSIONS="1"${kind === 'explicit' ? `,IV=0x${ivFor(n, true).toString('hex')}` : ''}`
        return `#EXT-X-KEY:${tag}\n${block}`
      })
  provider.state.content = (n) =>
    mode(n) === 'none' ? media.segments[n] : encrypt(media.segments[n], n, mode(n) === 'explicit')
  const keyReads: number[] = []
  provider.state.resource = (req, res) => {
    const path = new URL(req.url!, provider.origin).pathname
    const match = /^\/keys\/(current|\d+)\.bin$/.exec(path)
    if (!match) return false
    const n = match[1] === 'current' ? provider.state.segmentRequests.at(-1)! : Number(match[1])
    keyReads.push(n)
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': '16',
      'Cache-Control': 'private, no-store',
    })
    res.end(keyFor(n))
    return true
  }
  f.store.options.iptvCacheRoot = join(f.root, 'live-cache')
  f.store.options.iptvCacheBytes = 512 * 1048576
  f.store.options.iptvTimeshiftMinutes = '1'
  f.store.options.iptvAllowedOrigins = [provider.origin]
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Encrypted fixture\n${provider.root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  f.store.run(
    'INSERT INTO titles(id,name,age_rating) VALUES(?,?,?)',
    'protected-film',
    'Protected fixture',
    6,
  )
  setWatched(f.store, f.owner, 'protected-film', true)
  const protectedState = () =>
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'interests',
        'acquisitions',
        'request_decisions',
        'request_events',
        'collections',
        'collection_titles',
        'recommendation_feedback',
      ].map((table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
    )
  const baseline = protectedState()
  const sourceHashes = media.segments.map(digest)
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path.replace(/^\/api\//, ''), method, body))
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const r = await get(path, method, body),
      data = await r.json()
    assert.equal(r.status, 200, data.error)
    return data
  }
  let lease: { id: string; streamUrl: string }
  const start = async () => {
    lease = await json(`tv/playback/${channel}?clock=1`, 'POST', {})
    const r = await get(lease.streamUrl)
    assert.equal(r.status, 200)
    await r.text()
    return lease
  }
  const archive = () =>
    liveManager(f.store).slots.values().next().value?.archive as ProviderTimeshift | undefined
  const status = () => json(`tv/timeshift/${lease.id}`)
  const advance = async (n: number) => {
    provider.state.frozen = n
    const published = options.bframes ? n - 1 : n
    if (published < 0) await wait(() => keyReads.includes(n), 'first held encrypted segment')
    else
      await wait(
        async () =>
          (await cacheFiles(f.store.options.iptvCacheRoot!)).some((p) =>
            p.endsWith(`seg0-${String(published).padStart(9, '0')}.ts`),
          ),
        `encrypted segment ${n} published`,
      )
    assert.ok(archive()?.active, archive()?.message ?? 'archive remains active')
  }
  const stop = async (alreadyStopped = false) => {
    assert.equal(protectedState(), baseline, 'no catalogue or personal-state writes')
    assert.deepEqual(media.segments.map(digest), sourceHashes)
    if (!alreadyStopped) await json(`tv/session/${lease.id}`, 'DELETE')
    await settleLiveStreams(f.store)
    assert.equal(liveManager(f.store).cache?.reservedBytes ?? 0, 0)
    assert.deepEqual(await cacheFiles(f.store.options.iptvCacheRoot!), [])
  }
  return {
    ...f,
    provider,
    media,
    keyReads,
    mode,
    keyPath,
    get,
    json,
    start,
    status,
    archive,
    advance,
    stop,
  }
}

test('AES media rotates implicit/explicit keys, resets to clear, and snapshots contain only decoded exact source bytes', async (t) => {
  const s = await fixture(t, { mixed: true, master: true })
  await s.start()
  for (let n = 0; n <= 10; n++) await s.advance(n)
  assert.equal((await s.status()).available, true)
  const view = await s.json(
    `tv/timeshift/${liveManager(s.store).sessions.keys().next().value}`,
    'POST',
    { oldest: true },
  )
  let playlist = await (await s.get(view.streamUrl)).text()
  const links = (text: string) => text.split('\n').filter((line) => line.startsWith('/api/'))
  if (playlist.includes('#EXT-X-STREAM-INF'))
    playlist = await (await s.get(links(playlist)[0])).text()
  assert.doesNotMatch(playlist, /EXT-X-KEY|keys\/|access=|provider|public-fixture/)
  const urls = links(playlist)
  assert.ok(urls.length >= 9)
  for (let n = 0; n < urls.length; n++) {
    const r = await s.get(urls[n])
    assert.equal(r.status, 200)
    const bytes = Buffer.from(await r.arrayBuffer())
    assert.equal(digest(bytes), digest(s.media.segments[n]), 'clear bytes match source exactly')
    if ([0, 1, urls.length - 1].includes(n)) {
      const file = join(s.root, `decoded-${n}.ts`)
      await writeFile(file, bytes)
      assert.deepEqual(
        await frameIds(file),
        Array.from({ length: 25 }, (_, frame) => n * 25 + frame),
      )
    }
  }
  assert.deepEqual(
    s.keyReads,
    Array.from({ length: 11 }, (_, n) => n).filter((n) => s.mode(n) !== 'none'),
  )
  const files = await cacheFiles(s.store.options.iptvCacheRoot!)
  assert.ok(
    files.every((file) => /\/seg0-\d+\.ts$/.test(file)),
    'keys, ciphertext and provider names are never written',
  )
  await s.stop()
})

test('an unchanged key URI is fetched afresh for each segment, including B-frame lookahead', async (t) => {
  const s = await fixture(t, { sameUri: true, bframes: true })
  const lease = await s.start()
  for (let n = 0; n <= 10; n++) await s.advance(n)
  assert.deepEqual(
    s.keyReads,
    Array.from({ length: 11 }, (_, n) => n),
  )
  const view = await s.json(`tv/timeshift/${lease.id}`, 'POST', { oldest: true })
  assert.equal(view.presentationDelay, 0.08)
  const playlist = await (await s.get(view.streamUrl)).text()
  const urls = playlist.split('\n').filter((line) => line.startsWith('/api/'))
  for (const n of [0, 1, urls.length - 1]) {
    const r = await s.get(urls[n]),
      file = join(s.root, `bframes-${n}.ts`)
    await writeFile(file, Buffer.from(await r.arrayBuffer()))
    assert.deepEqual(
      await frameIds(file),
      Array.from({ length: 25 }, (_, frame) => n * 25 + frame),
    )
  }
  await s.stop()
})

test('invalid keys, padding, encrypted structure and unsupported key redirects never publish bytes', async (t) => {
  const cases = [
    'short',
    'long',
    'cookie',
    'encoding',
    'bad-padding',
    'bad-media',
    'outside-origin',
  ] as const
  for (const kind of cases)
    await t.test(kind, async (t) => {
      const s = await fixture(t)
      const original = s.provider.state.resource!
      let outsideRequests = 0
      if (kind === 'bad-padding') {
        s.provider.state.content = (n) => {
          const bytes = encrypt(s.media.segments[n], n, false)
          // Flip the previous block's final byte to make the final padding byte zero.
          const padding = 16 - (s.media.segments[n].length % 16)
          bytes[bytes.length - 17] ^= padding
          return bytes
        }
      } else if (kind === 'bad-media')
        s.provider.state.content = (n) => encrypt(Buffer.alloc(188 * 4), n, false)
      else
        s.provider.state.resource = async (req, res) => {
          const path = new URL(req.url!, s.provider.origin).pathname
          if (path === '/forbidden') {
            outsideRequests++
            res.end()
            return true
          }
          if (!path.startsWith('/keys/')) return original(req, res)
          if (kind === 'outside-origin') {
            res.writeHead(302, {
              Location: `http://localhost:${new URL(s.provider.origin).port}/forbidden`,
            })
            res.end()
          } else {
            const bytes =
              kind === 'short'
                ? keyFor(0).subarray(0, 15)
                : kind === 'long'
                  ? Buffer.alloc(17)
                  : keyFor(0)
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              ...(kind === 'cookie' ? { 'Set-Cookie': 'public-fixture=value' } : {}),
              ...(kind === 'encoding' ? { 'Content-Encoding': 'gzip' } : {}),
            })
            res.end(bytes)
          }
          return true
        }
      await s.start()
      await wait(() => !!s.archive() && !s.archive()!.active, 'safe encrypted-stream refusal')
      const status = await s.status()
      assert.equal(status.available, false)
      assert.doesNotMatch(
        JSON.stringify(status),
        /keys\/|localhost|127\.0\.0\.1|public-fixture-key-token|bad decrypt/,
      )
      assert.equal(outsideRequests, 0)
      assert.equal(
        (await cacheFiles(s.store.options.iptvCacheRoot!)).filter((p) => /\.ts$/.test(p)).length,
        0,
      )
      await s.stop()
    })
})

test('source and access changes during key waits revoke the buffer and cancel pending key work', async (t) => {
  for (const change of ['restriction', 'source', 'stop'] as const)
    await t.test(change, async (t) => {
      const s = await fixture(t)
      let entered = false,
        closed = false
      const original = s.provider.state.resource!
      s.provider.state.resource = (req, res) => {
        if (!req.url!.startsWith('/keys/')) return original(req, res)
        entered = true
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.write(keyFor(0).subarray(0, 8))
        res.once('close', () => {
          closed = true
        })
        return true
      }
      const lease = await s.start()
      await wait(() => entered, 'pending key body')
      if (change === 'restriction')
        s.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', s.owner.id)
      else if (change === 'source') {
        s.state.playlist = s.state.playlist!.replace('public-root', 'changed-public-root')
        await refreshTv(s.store, true)
      } else await s.json(`tv/session/${lease.id}`, 'DELETE')
      await wait(() => closed, 'key read cancelled')
      assert.deepEqual(await cacheFiles(s.store.options.iptvCacheRoot!), [])
      if (change !== 'stop') await s.stop()
      else await s.stop(true)
    })
})

test('an overlapping sequence cannot be relabelled with another encryption key or IV', async (t) => {
  const s = await fixture(t)
  await s.start()
  await s.advance(0)
  const original = s.provider.state.playlist!
  s.provider.state.playlist = (text, n) =>
    original(text, n).replace('/keys/0.bin', '/keys/replacement.bin')
  await wait(() => s.archive()?.state === 'interrupted', 'key relabel interrupted')
  assert.equal(s.provider.state.hits.has('/keys/replacement.bin'), false)
  assert.match(s.archive()!.message!, /changed/)
  await s.stop()
})

test('key-server HTTP failures are read interruptions rather than unsupported key lengths', async (t) => {
  for (const code of [401, 403, 404, 429, 503])
    await t.test(`initial HTTP ${code}`, async (t) => {
      const s = await fixture(t)
      s.provider.state.resource = (req, res) => {
        if (!req.url!.startsWith('/keys/')) return false
        res.writeHead(code, { 'Content-Type': 'application/octet-stream', 'Content-Length': '16' })
        res.end(keyFor(0))
        return true
      }
      await s.start()
      await wait(() => !!s.archive() && !s.archive()!.active, 'failed key read ends startup')
      assert.equal(s.archive()!.state, 'interrupted')
      assert.match(s.archive()!.message!, /could not be read/)
      assert.doesNotMatch(s.archive()!.message!, /16 bytes|stream type|keys\/|public-fixture/)
      await s.stop()
    })
  await t.test('HTTP failure after buffering', async (t) => {
    const s = await fixture(t)
    await s.start()
    for (let n = 0; n <= 8; n++) await s.advance(n)
    assert.equal((await s.status()).available, true)
    const original = s.provider.state.resource!
    s.provider.state.resource = (req, res) => {
      if (!req.url!.startsWith('/keys/')) return original(req, res)
      res.writeHead(503)
      res.end('Unavailable')
      return true
    }
    s.provider.state.frozen = 9
    await wait(
      () => s.archive()?.state === 'interrupted',
      'failed key read interrupts existing buffer',
    )
    assert.match(s.archive()!.message!, /could not be read/)
    assert.doesNotMatch(s.archive()!.message!, /16 bytes/)
    await s.stop()
  })
})
