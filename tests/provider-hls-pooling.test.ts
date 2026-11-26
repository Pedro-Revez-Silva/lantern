// In-flight provider-HLS read sharing through the real Store, production
// handleRequest and DVR source, against gated loopback provider fixtures.
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'
import { getEventListeners, setMaxListeners } from 'node:events'
import { Store, id, digest, fail } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  refreshTv,
  openRecordingSource,
  recordingConfigurationKey,
  classifyChannel,
} from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { withExecution } from '../src/server/execution.ts'
import {
  peekProviderHlsPool,
  setProviderHlsPoolLimitsForTest,
  providerHlsPoolDefaults,
  pooledProviderRead,
  type ProviderRead,
} from '../src/server/provider-hls-pool.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
function gate() {
  let release!: () => void
  const promise = new Promise<void>((r) => (release = r))
  return { promise, release }
}
async function until(condition: () => boolean, message = 'condition') {
  const end = Date.now() + 4000
  while (!condition()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${message}`)
    await new Promise((r) => setTimeout(r, 2))
  }
}
const sha = (data: Uint8Array | string) => digest(Buffer.from(data).toString('base64'))

const MASTER =
  '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhigh.m3u8\n'
const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n'

async function setup(
  t: TestContext,
  options: { channels?: (origin: string) => string[]; limits?: object } = {},
) {
  const f = await tvFixture(t)
  if (options.limits) setProviderHlsPoolLimitsForTest(f.store, options.limits)
  const routes = new Map<string, Handler>(),
    hits = new Map<string, number>(),
    aborted = new Map<string, number>(),
    auth: string[] = []
  const server = createServer(async (req, res) => {
    const path = new URL(req.url!, 'http://provider').pathname
    hits.set(path, (hits.get(path) ?? 0) + 1)
    if (req.headers.authorization) auth.push(req.headers.authorization)
    res.on('close', () => {
      if (!res.writableFinished) aborted.set(path, (aborted.get(path) ?? 0) + 1)
    })
    const handler = routes.get(path)
    if (!handler) {
      res.statusCode = 404
      res.end()
      return
    }
    await handler(req, res)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const releases: (() => void)[] = []
  t.after(async () => {
    for (const release of releases) release()
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })
  const held = () => {
    const g = gate()
    releases.push(g.release)
    return g
  }
  f.store.options.iptvAllowedOrigins = [origin]
  f.store.options.iptvTuners = 8
  const addresses = options.channels?.(origin) ?? [`${origin}/live/master.m3u8?token=dynamic-a`]
  f.state.playlist =
    '#EXTM3U\n' +
    addresses
      .map(
        (address, i) =>
          `#EXTINF:-1 tvg-id="${i ? `extra-${i}` : 'guide-family'}",${i ? `Extra ${i}` : 'Family fixture'}\n${address}`,
      )
      .join('\n')
  await refreshTv(f.store, true)
  const channels = f.store
    .all('SELECT id FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number')
    .map((r) => String(r.id))
  // Guide-mapped and classified, so the age-limited child may watch channel 0.
  classifyChannel(f.store, f.owner, channels[0], 6)
  // A second household device, with the age-limited child profile active.
  const raw = id() + id(),
    device = digest(raw)
  f.store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  const account = f.store.one('SELECT account_id FROM profiles WHERE id=?', f.owner.id)!.account_id
  attachAccount(f.store, device, account)
  await selectProfile(f.store, device, f.child.id)
  const call = (who: 'owner' | 'child', path: string, init: { signal?: AbortSignal } = {}) =>
    new Request(`http://lantern.local/api/${path}`, {
      headers: {
        Cookie: `lantern_device=${who === 'owner' ? ownerRaw(f) : raw}`,
        'X-Lantern-Request': '1',
        Origin: 'http://lantern.local',
        'X-Lantern-Profile': who === 'owner' ? f.owner.id : f.child.id,
      },
      signal: init.signal,
    })
  const get = (who: 'owner' | 'child', path: string, init: { signal?: AbortSignal } = {}) =>
    handleRequest(f.store, call(who, path, init))
  const links = (text: string) =>
    text
      .split('\n')
      .filter((l) => l.startsWith('/api/'))
      .map((l) => l.slice(5))
  return { f, routes, hits, aborted, auth, origin, held, channels, get, links }
}
// The fixture's owner cookie value is private to the helper; reuse it via its request.
function ownerRaw(f: Awaited<ReturnType<typeof tvFixture>>) {
  return /lantern_device=([^;]+)/.exec(f.request('tv').headers.get('Cookie')!)![1]
}
const pool = (s: { f: { store: Parameters<typeof peekProviderHlsPool>[0] } }) =>
  peekProviderHlsPool(s.f.store)
async function idle(s: Parameters<typeof pool>[0]) {
  await until(() => {
    const p = pool(s)
    return !p || (p.entries === 0 && p.reservedBytes === 0 && p.waiting === 0 && p.readers === 0)
  }, 'pool to settle')
}
const playlist =
  (body: string, extra: Record<string, string> = {}): Handler =>
  (_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Content-Length': Buffer.byteLength(body),
      ...extra,
    })
    res.end(body)
  }

test('overlapping viewers share one upstream root read; caps and tokens stay per viewer', async (t) => {
  const s = await setup(t)
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MASTER)(req, res)
  })
  const channel = s.channels[0]
  assert.equal(pool(s), null, 'no pool before the first provider read')
  const owner = s.get('owner', `tv/stream/${channel}`),
    child = s.get('child', `tv/stream/${channel}?cap=360`)
  await until(() => pool(s)?.waiting === 2, 'both viewers to wait on one read')
  await until(() => s.hits.get('/live/master.m3u8') === 1, 'the shared upstream request')
  g.release()
  const [a, b] = await Promise.all([owner, child])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  const [ta, tb] = [await a.text(), await b.text()]
  assert.equal(s.hits.get('/live/master.m3u8'), 1, 'one upstream read for both viewers')
  assert.equal(s.links(ta).length, 2, 'owner sees every rung')
  assert.equal(s.links(tb).length, 1, 'the child cap removes the 1080p rung')
  assert.match(s.links(tb)[0], /cap=360/)
  assert.ok(!ta.includes('cap='))
  const tokens = (text: string) => s.links(text).map((l) => new URL(l, 'http://x').searchParams)
  assert.notEqual(tokens(ta)[0].get('resource'), tokens(tb)[0].get('resource'))
  assert.equal(tokens(ta)[0].get('profile'), s.f.owner.id)
  assert.equal(tokens(tb)[0].get('profile'), s.f.child.id)
  assert.ok(!ta.includes(s.origin) && !tb.includes(s.origin), 'provider addresses stay opaque')
  const stats = pool(s)!
  assert.equal(stats.started, 1)
  assert.equal(stats.shared, 1)
  await idle(s)

  // A later read is fresh: no post-completion reuse.
  s.routes.set('/live/master.m3u8', playlist(MASTER.replace('640x360', '640x361')))
  const later = await (await s.get('owner', `tv/stream/${channel}`)).text()
  assert.equal(s.hits.get('/live/master.m3u8'), 2)
  assert.match(later, /^#EXTM3U/)
  assert.equal(pool(s)!.started, 2)
})

test('resources join mid-body with identical bytes; later reads and rotating keys are fresh', async (t) => {
  const s = await setup(t)
  const channel = s.channels[0]
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  s.routes.set('/live/low.m3u8', playlist(MEDIA + '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'))
  const segment = Buffer.alloc(200_000, 7)
  segment.write('public-segment-fixture')
  const half = gate()
  s.routes.set('/live/seg.ts', async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': segment.length })
    res.write(segment.subarray(0, 100_000))
    await half.promise
    res.end(segment.subarray(100_000))
  })
  let key = 0
  s.routes.set('/live/key.bin', (_req, res) => {
    const body = Buffer.alloc(16, ++key)
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': 16 })
    res.end(body)
  })
  const variant = async (who: 'owner' | 'child') => {
    const root = await (await s.get(who, `tv/stream/${channel}`)).text()
    const media = await (await s.get(who, s.links(root)[0])).text()
    return s.links(media)
  }
  const [ownerLinks, childLinks] = [await variant('owner'), await variant('child')]
  const segmentOf = (links: string[]) => links.find((l) => !l.includes('key'))!
  // EXT-X-KEY URIs are rewritten in place inside the tag line.
  const keyOf = (who: 'owner' | 'child') => async () => {
    const root = await (await s.get(who, `tv/stream/${channel}`)).text()
    const media = await (await s.get(who, s.links(root)[0])).text()
    return /URI="\/api\/([^"]+)"/.exec(media)![1]
  }
  const first = await s.get('owner', segmentOf(ownerLinks))
  assert.equal(first.status, 200)
  await until(() => pool(s)?.readers === 1, 'the first viewer to be reading')
  const second = await s.get('child', segmentOf(childLinks))
  assert.equal(second.status, 200)
  half.release()
  const [x, y] = [Buffer.from(await first.arrayBuffer()), Buffer.from(await second.arrayBuffer())]
  assert.equal(s.hits.get('/live/seg.ts'), 1, 'the mid-body joiner replays the shared read')
  assert.equal(sha(x), sha(segment))
  assert.equal(sha(y), sha(segment))
  assert.equal(first.headers.get('Content-Length'), String(segment.length))
  assert.equal(second.headers.get('Content-Type'), 'video/mp2t')
  assert.equal(second.headers.get('Cache-Control'), 'private, no-store')
  await idle(s)

  // Rotating keys: sequential reads never reuse a completed response.
  const ownerKey = await keyOf('owner')()
  const k1 = Buffer.from(await (await s.get('owner', ownerKey)).arrayBuffer())
  const k2 = Buffer.from(await (await s.get('owner', ownerKey)).arrayBuffer())
  assert.notEqual(sha(k1), sha(k2))
  assert.equal(s.hits.get('/live/key.bin'), 2)
  await idle(s)
})

test('live viewers and a DVR capture share root and resource reads; DVR reads raw bytes', async (t) => {
  const s = await setup(t)
  const channel = s.channels[0]
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MASTER)(req, res)
  })
  const capture = openRecordingSource(
    s.f.store,
    channel,
    s.f.owner.id,
    'pool-probe',
    recordingConfigurationKey(s.f.store, channel),
    () => s.f.owner,
    new AbortController().signal,
  )
  const live = s.get('child', `tv/stream/${channel}`)
  await until(() => pool(s)?.waiting === 2, 'live and DVR to wait on one root read')
  g.release()
  const source = await capture
  t.after(() => source.close())
  const liveText = await (await live).text()
  assert.equal(s.hits.get('/live/master.m3u8'), 1)
  assert.equal((await source.read(source.root)).toString(), MASTER, 'DVR keeps raw bytes')
  assert.equal(s.links(liveText).length, 2)

  const media = s.held()
  s.routes.set('/live/low.m3u8', async (_req, res) => {
    await media.promise
    // Unknown length: shared within the playlist bound.
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
    res.end(MEDIA)
  })
  const dvrRead = source.read(source.resolve('low.m3u8', source.root))
  const liveRead = s.get('child', s.links(liveText)[0])
  await until(() => pool(s)?.waiting === 2, 'live and DVR to wait on one resource read')
  media.release()
  assert.equal((await dvrRead).toString(), MEDIA)
  assert.equal((await liveRead).status, 200)
  assert.equal(s.hits.get('/live/low.m3u8'), 1)
  await idle(s)
})

test('distinct channel, query, authentication and range contexts never coalesce', async (t) => {
  const s = await setup(t, {
    channels: (o) => {
      const auth = o.replace('http://', 'http://viewer:public-fixture@')
      return [
        `${o}/live/master.m3u8?token=a`,
        `${o}/live/master.m3u8?token=a`,
        `${o}/live/master.m3u8?token=b`,
        `${auth}/live/master.m3u8?token=a`,
      ]
    },
  })
  assert.equal(s.channels.length, 4)
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MASTER)(req, res)
  })
  const pending = s.channels.map((c) => s.get('owner', `tv/stream/${c}`))
  await until(() => s.hits.get('/live/master.m3u8') === 4, 'four separate upstream reads')
  assert.equal(pool(s)!.shared, 0)
  g.release()
  const responses = await Promise.all(pending)
  assert.deepEqual(
    responses.map((r) => r.status),
    [200, 200, 200, 200],
  )
  assert.equal(s.auth.length, 1, 'only the authenticated channel sends Basic credentials')
  assert.equal(s.auth[0], `Basic ${Buffer.from('viewer:public-fixture').toString('base64')}`)
  await Promise.all(responses.map((r) => r.text()))
  await idle(s)

  // Ranges: different ranges are separate reads; identical ranges share a 206.
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  s.routes.set('/live/low.m3u8', playlist(MEDIA))
  const data = Buffer.from('0123456789abcdefghij')
  const r = s.held()
  s.routes.set('/live/seg.ts', async (req, res) => {
    await r.promise
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')!
    const part = data.subarray(Number(m[1]), Number(m[2]) + 1)
    res.writeHead(206, {
      'Content-Type': 'video/mp2t',
      'Content-Length': part.length,
      'Content-Range': `bytes ${m[1]}-${m[2]}/${data.length}`,
    })
    res.end(part)
  })
  const root = await (await s.get('owner', `tv/stream/${s.channels[0]}`)).text()
  const media = await (await s.get('owner', s.links(root)[0])).text()
  const seg = s.links(media)[0]
  const ranged = (range: string) =>
    handleRequest(
      s.f.store,
      new Request(`http://lantern.local/api/${seg}`, {
        headers: {
          Cookie: `lantern_device=${ownerRaw(s.f)}`,
          'X-Lantern-Request': '1',
          Origin: 'http://lantern.local',
          Range: range,
        },
      }),
    )
  const parts = [ranged('bytes=0-4'), ranged('bytes=0-4'), ranged('bytes=5-9')]
  await until(() => s.hits.get('/live/seg.ts') === 2, 'two distinct range reads')
  await until(() => pool(s)?.waiting === 3, 'three range waiters')
  r.release()
  const out = await Promise.all(parts)
  assert.deepEqual(
    out.map((x) => x.status),
    [206, 206, 206],
  )
  const texts = await Promise.all(out.map((x) => x.text()))
  assert.deepEqual(texts, ['01234', '01234', '56789'])
  assert.equal(out[0].headers.get('Content-Range'), 'bytes 0-4/20')
  assert.equal(s.hits.get('/live/seg.ts'), 2)
  await idle(s)
})

test('creator abort keeps a valid follower; the last waiter leaving cancels upstream', async (t) => {
  const s = await setup(t)
  const channel = s.channels[0]
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  const g = s.held()
  const body = Buffer.from('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n')
  s.routes.set('/live/low.m3u8', async (req, res) => {
    await g.promise
    await playlist(body.toString())(req, res)
  })
  const linkOf = async (who: 'owner' | 'child') =>
    s.links(await (await s.get(who, `tv/stream/${channel}`)).text())[0]
  const [ownerLink, childLink] = [await linkOf('owner'), await linkOf('child')]
  const creator = new AbortController()
  const first = s.get('owner', ownerLink, { signal: creator.signal })
  await until(() => pool(s)?.waiting === 1, 'creator waiting')
  const follower = s.get('child', childLink)
  await until(() => pool(s)?.waiting === 2, 'follower waiting')
  creator.abort()
  await until(() => pool(s)?.waiting === 1, 'creator detached')
  assert.notEqual((await first).status, 200, 'an aborted subscriber receives no bytes')
  g.release()
  const kept = await follower
  assert.equal(kept.status, 200)
  assert.match(await kept.text(), /^#EXTM3U/)
  assert.equal(s.hits.get('/live/low.m3u8'), 1)
  assert.equal(s.aborted.get('/live/low.m3u8') ?? 0, 0, 'the follower kept the upstream read')
  await idle(s)

  // Every waiter leaving cancels the upstream request.
  const g2 = s.held()
  s.routes.set('/live/low.m3u8', async (req, res) => {
    await g2.promise
    await playlist(body.toString())(req, res)
  })
  const a = new AbortController(),
    b = new AbortController()
  const p1 = s.get('owner', ownerLink, { signal: a.signal }),
    p2 = s.get('child', childLink, { signal: b.signal })
  await until(() => pool(s)?.waiting === 2, 'both waiting')
  a.abort()
  b.abort()
  await Promise.all([p1, p2])
  await until(() => s.aborted.get('/live/low.m3u8') === 1, 'upstream to be cancelled')
  assert.equal(s.hits.get('/live/low.m3u8'), 2)
  await idle(s)
})

test('late profile, lease and DVR owner revocation refuse only that subscriber', async (t) => {
  const s = await setup(t)
  const channel = s.channels[0]
  let g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MASTER)(req, res)
  })
  // Profile revocation while waiting.
  const owner = s.get('owner', `tv/stream/${channel}`),
    child = s.get('child', `tv/stream/${channel}`)
  await until(() => pool(s)?.waiting === 2, 'two waiters')
  s.f.store.run('UPDATE profiles SET age_limit=3 WHERE id=?', s.f.child.id)
  g.release()
  const [a, b] = await Promise.all([owner, child])
  assert.equal(a.status, 200)
  assert.equal(b.status, 404, 'the revoked child is refused alone')
  assert.ok(!(await b.text()).includes('EXTM3U'))
  assert.equal(s.hits.get('/live/master.m3u8'), 1)
  s.f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', s.f.child.id)
  await idle(s)

  // Lease revocation: the owner stops its explicit session while waiting.
  g = s.held()
  const playback = await (
    await handleRequest(s.f.store, s.f.request(`tv/playback/${channel}`, 'POST'))
  ).json()
  const leased = s.get('owner', `tv/stream/${channel}?session=${playback.id}`),
    other = s.get('child', `tv/stream/${channel}`)
  await until(() => pool(s)?.waiting === 2, 'leased and other waiter')
  assert.equal(
    (await handleRequest(s.f.store, s.f.request(`tv/session/${playback.id}`, 'DELETE'))).status,
    200,
  )
  g.release()
  const [l, o] = await Promise.all([leased, other])
  assert.equal(l.status, 499, 'the stopped session receives no bytes')
  assert.equal(o.status, 200)
  assert.equal(s.hits.get('/live/master.m3u8'), 2)
  await o.text()
  await idle(s)

  // DVR owner revocation while a live viewer shares the read.
  g = s.held()
  let ownerAllowed = true
  const capture = openRecordingSource(
    s.f.store,
    channel,
    s.f.owner.id,
    'revoked-probe',
    recordingConfigurationKey(s.f.store, channel),
    () => {
      if (!ownerAllowed) throw Object.assign(new Error('owner revoked'), { status: 403 })
      return s.f.owner
    },
    new AbortController().signal,
  ).catch((error) => error)
  const live = s.get('child', `tv/stream/${channel}`)
  await until(() => pool(s)?.waiting === 2, 'DVR and live waiting')
  ownerAllowed = false
  g.release()
  const refused = await capture
  assert.equal(refused.message, 'owner revoked')
  assert.equal((await live).status, 200)
  assert.equal(s.hits.get('/live/master.m3u8'), 3)
  await idle(s)
})

test('a shared redirect held across invalidation opens no next hop for any subscriber', async (t) => {
  const s = await setup(t, { channels: (o) => [`${o}/hop.m3u8`] })
  const channel = s.channels[0]
  const g = s.held()
  let next = 0
  s.routes.set('/hop.m3u8', async (_req, res) => {
    await g.promise
    res.writeHead(302, { Location: '/final.m3u8' })
    res.end()
  })
  s.routes.set('/final.m3u8', (req, res) => {
    next++
    return playlist(MASTER)(req, res)
  })
  s.f.store.options.iptvTunerGroups = JSON.stringify([
    { id: 'a', name: 'A', origins: [s.origin], tuners: 4 },
  ])
  await refreshTv(s.f.store, true)
  const pending = [s.get('owner', `tv/stream/${channel}`), s.get('child', `tv/stream/${channel}`)]
  await until(() => pool(s)?.waiting === 2, 'both waiting on the redirect')
  s.f.store.options.iptvTunerGroups = '[1]'
  g.release()
  assert.deepEqual(
    (await Promise.all(pending)).map((r) => r.status),
    [503, 503],
  )
  assert.equal(next, 0, 'no next-hop request after invalidation')
  assert.equal(s.hits.get('/hop.m3u8'), 1)
  await idle(s)
  liveManager(s.f.store).sweep()
  assert.equal(liveManager(s.f.store).slots.size, 0)
})

for (const [name, handler, shared] of [
  ['no-store', { 'Cache-Control': 'no-store' }, false],
  ['private', { 'Cache-Control': 'max-age=1, private' }, false],
  ['Set-Cookie', { 'Set-Cookie': 'provider=1' }, false],
  ['unaccounted Vary', { Vary: 'Cookie' }, false],
  ['Vary *', { Vary: '*' }, false],
  ['gzip', { 'Content-Encoding': 'gzip' }, false],
  ['accounted Vary', { Vary: 'Accept-Encoding' }, true],
  ['no-cache', { 'Cache-Control': 'no-cache' }, true],
] as const) {
  test(`header eligibility: ${name} ${shared ? 'shares' : 'falls back without duplicate leader work'}`, async (t) => {
    const s = await setup(t)
    const channel = s.channels[0]
    s.routes.set('/live/master.m3u8', playlist(MASTER))
    const linkOf = async (who: 'owner' | 'child') =>
      s.links(await (await s.get(who, `tv/stream/${channel}`)).text())[0]
    const [ownerLink, childLink] = [await linkOf('owner'), await linkOf('child')]
    const g = s.held()
    s.routes.set('/live/low.m3u8', async (_req, res) => {
      await g.promise
      const gz = 'Content-Encoding' in handler
      const data = gz ? gzipSync(MEDIA) : Buffer.from(MEDIA)
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': data.length,
        ...handler,
      })
      res.end(data)
    })
    const first = s.get('owner', ownerLink)
    await until(() => pool(s)?.waiting === 1, 'leader waiting')
    const second = s.get('child', childLink)
    await until(() => pool(s)?.waiting === 2, 'follower waiting')
    g.release()
    const out = await Promise.all([first, second])
    assert.deepEqual(
      out.map((r) => r.status),
      [200, 200],
    )
    const texts = await Promise.all(out.map((r) => r.text()))
    for (const text of texts) assert.match(text, /^#EXTM3U\n#EXT-X-TARGETDURATION:4/)
    assert.equal(s.hits.get('/live/low.m3u8'), shared ? 1 : 2)
    assert.equal(pool(s)!.declined, shared ? 0 : 1)
    assert.equal(pool(s)!.started, 3, 'two roots plus one shared or declined read')
    await idle(s)
  })
}

test('unknown-length and oversized media keep direct streaming; saturation bypasses honestly', async (t) => {
  const s = await setup(t, { limits: { resourceBytes: 1000 } })
  const channel = s.channels[0]
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  s.routes.set('/live/low.m3u8', playlist(MEDIA))
  const linkOf = async (who: 'owner' | 'child') => {
    const root = await (await s.get(who, `tv/stream/${channel}`)).text()
    return s.links(await (await s.get(who, s.links(root)[0])).text())[0]
  }
  const [ownerSeg, childSeg] = [await linkOf('owner'), await linkOf('child')]
  for (const [label, size, declared] of [
    ['unknown length', 500, false],
    ['oversized', 5000, true],
  ] as const) {
    const g = s.held()
    const data = Buffer.alloc(size, 3)
    const before = s.hits.get('/live/seg.ts') ?? 0
    s.routes.set('/live/seg.ts', async (_req, res) => {
      await g.promise
      res.writeHead(200, {
        'Content-Type': 'video/mp2t',
        ...(declared ? { 'Content-Length': data.length } : {}),
      })
      res.write(data.subarray(0, 100))
      res.end(data.subarray(100))
    })
    const first = s.get('owner', ownerSeg)
    await until(() => pool(s)?.waiting === 1, `${label} leader`)
    const second = s.get('child', childSeg)
    await until(() => pool(s)?.waiting === 2, `${label} follower`)
    g.release()
    const out = await Promise.all([first, second])
    for (const r of out) {
      assert.equal(r.status, 200, label)
      assert.equal(sha(Buffer.from(await r.arrayBuffer())), sha(data), label)
    }
    assert.equal(out[0].headers.get('Content-Length'), declared ? String(size) : null)
    assert.equal(s.hits.get('/live/seg.ts'), before + 2, `${label}: leader once, follower direct`)
    await idle(s)
  }
  assert.equal(pool(s)!.declined, 2)
})

test('a full pool sends new reads directly and keeps no capacity afterwards', async (t) => {
  const s = await setup(t, {
    channels: (o) => [`${o}/live/master.m3u8?token=a`, `${o}/live/master.m3u8?token=b`],
    limits: { entries: 1 },
  })
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MASTER)(req, res)
  })
  const a = s.get('owner', `tv/stream/${s.channels[0]}`)
  await until(() => pool(s)?.entries === 1, 'first entry')
  const b = s.get('owner', `tv/stream/${s.channels[1]}`)
  await until(() => s.hits.get('/live/master.m3u8') === 2, 'direct bypass read')
  assert.equal(pool(s)!.bypassed, 1)
  g.release()
  const out = await Promise.all([a, b])
  assert.deepEqual(
    out.map((r) => r.status),
    [200, 200],
  )
  await Promise.all(out.map((r) => r.text()))
  await idle(s)
  assert.equal(pool(s)!.entries, 0)
})

test('shared reads are bounded by their deadline and Store disposal', async (t) => {
  const s = await setup(t, { limits: { deadlineMs: 150 } })
  const channel = s.channels[0]
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  const root = await (await s.get('owner', `tv/stream/${channel}`)).text()
  const link = s.links(root)[0]
  // Headers arrive, then the body stalls beyond the deadline.
  s.routes.set('/live/low.m3u8', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
    res.write('#EXTM3U\n')
  })
  const stalled = await s.get('owner', link)
  assert.notEqual(stalled.status, 200, 'a stalled playlist read is refused, not left hanging')
  await until(() => s.aborted.get('/live/low.m3u8') === 1, 'stalled upstream cancelled')
  await idle(s)
  assert.equal(pool(s)!.reservedBytes, 0)

  // Disposal: closing the Store cancels shared work and drops the pool.
  const g = s.held()
  s.routes.set('/live/low.m3u8', async (req, res) => {
    await g.promise
    await playlist(MEDIA)(req, res)
  })
  const pending = s.get('owner', link).catch(() => null)
  await until(() => pool(s)?.waiting === 1, 'waiting before close')
  s.f.store.close()
  await pending
  assert.equal(pool(s), null)
  await until(() => s.aborted.get('/live/low.m3u8') === 2, 'upstream cancelled on close')
})

test('an unknown-length DVR playlist above the shared bound is read directly within its own bound', async (t) => {
  const s = await setup(t, { limits: { manifestBytes: 64 } })
  const channel = s.channels[0]
  s.routes.set('/live/master.m3u8', playlist(MASTER.slice(0, 60)))
  const long = MEDIA + '#EXTINF:4,\nseg2.ts\n'.repeat(10)
  s.routes.set('/live/low.m3u8', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
    res.end(long)
  })
  const source = await openRecordingSource(
    s.f.store,
    channel,
    s.f.owner.id,
    'overflow-probe',
    recordingConfigurationKey(s.f.store, channel),
    () => s.f.owner,
    new AbortController().signal,
  )
  t.after(() => source.close())
  assert.equal((await source.read(source.resolve('low.m3u8', source.root))).toString(), long)
  assert.equal(s.hits.get('/live/low.m3u8'), 2, 'one shared attempt, then one direct read')
  await idle(s)
})

test('aggregate status never creates the pool and exposes only counts and limits', async (t) => {
  const s = await setup(t)
  const manage = async () =>
    (await (await handleRequest(s.f.store, s.f.request('tv/manage'))).json()).tuners
  assert.equal((await manage()).providerHls, null)
  assert.equal(pool(s), null, 'reading status does not instantiate the pool')
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  await (await s.get('owner', `tv/stream/${s.channels[0]}`)).text()
  await idle(s)
  const status = (await manage()).providerHls
  assert.deepEqual(Object.keys(status).sort(), [
    'bypassed',
    'declined',
    'entries',
    'inFlight',
    'limits',
    'pendingPulls',
    'readers',
    'reservedBytes',
    'shared',
    'started',
    'waiting',
  ])
  assert.equal(status.limits.bytes, providerHlsPoolDefaults.bytes)
  const text = JSON.stringify(status)
  for (const secret of [s.origin, s.channels[0], s.f.owner.id, 'token', 'master'])
    assert.ok(!text.includes(secret), 'status carries no provider, channel or profile details')
  for (const value of Object.values(status))
    if (typeof value !== 'object') assert.equal(typeof value, 'number')
})

test("a creator's job execution context never reaches shared work at later hops", async (t) => {
  const s = await setup(t, { channels: (o) => [`${o}/hop.m3u8`] })
  const channel = s.channels[0]
  const g = s.held()
  s.routes.set('/hop.m3u8', async (_req, res) => {
    await g.promise
    res.writeHead(302, { Location: '/live/master.m3u8' })
    res.end()
  })
  s.routes.set('/live/master.m3u8', playlist(MASTER))
  let cancelled = false
  const job = new AbortController()
  const capture = withExecution(
    {
      signal: job.signal,
      checkpoint: () => {
        if (cancelled) throw Object.assign(new Error('job cancelled'), { status: 499 })
      },
      linkDownload: () => {},
    },
    () =>
      openRecordingSource(
        s.f.store,
        channel,
        s.f.owner.id,
        'context-probe',
        recordingConfigurationKey(s.f.store, channel),
        () => s.f.owner,
        new AbortController().signal,
      ),
  )
  await until(() => pool(s)?.waiting === 1, 'creator waiting on the redirect')
  const live = s.get('child', `tv/stream/${channel}`)
  await until(() => pool(s)?.waiting === 2, 'follower waiting')
  cancelled = true
  g.release()
  assert.equal((await live).status, 200, 'the follower is unaffected by the creator job')
  const source = await capture
  source.close()
  assert.equal(s.hits.get('/live/master.m3u8'), 1)
  await idle(s)
})

test('module: shared source validation stops work before the next hop even when subscribers pass', async (t) => {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let valid = true,
    hops = 0
  const g = gate()
  const read = (): ProviderRead => ({
    channel: 'c',
    source: 's',
    url: 'http://provider.invalid/a',
    range: null,
    kind: 'resource',
    validate: () => {
      if (!valid) fail(409, 'The channel source changed. Reload the channel.')
    },
    check: () => {},
    signal: new AbortController().signal,
    open: async (_signal, assertCurrent) => {
      assertCurrent()
      hops++
      await g.promise
      assertCurrent() // the next hop of a redirect
      hops++
      return { response: new Response('#EXTM3U\n'), url: 'http://provider.invalid/a' }
    },
  })
  const direct = () => assert.fail('no direct fallback expected')
  const both = [read(), read()].map((r) =>
    pooledProviderRead(store, r, direct).then(
      () => 200,
      (e) => e.status,
    ),
  )
  await until(() => peekProviderHlsPool(store)?.waiting === 2, 'two module subscribers')
  valid = false
  g.release()
  assert.deepEqual(await Promise.all(both), [409, 409])
  assert.equal(hops, 1, 'no next hop after the source changed')
  await until(() => peekProviderHlsPool(store)!.entries === 0, 'module entry settled')
})

// Independent review regressions. Direct controls explicitly retain their prior semantics.
test('regression: completed declined root reads release their live-slot abort listeners', async (t) => {
  const s = await setup(t)
  s.routes.set('/live/master.m3u8', playlist(MEDIA, { 'Cache-Control': 'private' }))
  await (await s.get('owner', `tv/stream/${s.channels[0]}`)).text()
  const slot = [...liveManager(s.f.store).sessions.values()][0].slot
  setMaxListeners(0, slot.controller.signal)
  const baseline = getEventListeners(slot.controller.signal, 'abort').length
  const samples: number[] = []
  for (let i = 0; i < 40; i++) {
    const response = await s.get('owner', `tv/stream/${s.channels[0]}`)
    assert.equal(response.status, 200)
    await response.text()
    if (i === 19 || i === 39)
      samples.push(getEventListeners(slot.controller.signal, 'abort').length - baseline)
  }
  await idle(s)
  assert.deepEqual(samples, [0, 0])
})

for (const direct of [false, true]) {
  test(`regression: profile revoked after published media headers (${direct ? 'direct' : 'shared'})`, async (t) => {
    const s = await setup(t)
    s.routes.set('/live/master.m3u8', playlist(MEDIA))
    const channel = s.channels[0]
    const ownerLink = s.links(await (await s.get('owner', `tv/stream/${channel}`)).text())[0]
    const childLink = s.links(await (await s.get('child', `tv/stream/${channel}`)).text())[0]
    const g = s.held()
    s.routes.set('/live/seg.ts', async (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'video/mp2t',
        'Content-Length': 16,
        ...(direct ? { 'Cache-Control': 'private' } : {}),
      })
      res.write(Buffer.alloc(8, 1))
      await g.promise
      res.end(Buffer.alloc(8, 2))
    })
    const [owner, child] = await Promise.all([s.get('owner', ownerLink), s.get('child', childLink)])
    const reader = child.body!.getReader()
    const first = await reader.read()
    assert.equal(first.value!.length, 8)
    s.f.store.run('UPDATE profiles SET age_limit=3 WHERE id=?', s.f.child.id)
    liveManager(s.f.store).sweep()
    const resumed = reader.read()
    g.release()
    if (direct) {
      const next = await resumed
      assert.equal(next.value!.length, 8)
      assert.equal(next.value![0], 2)
      await reader.read()
    } else {
      await assert.rejects(resumed, /not available|not allowed|restricted|channel/i)
    }
    assert.equal((await owner.arrayBuffer()).byteLength, 16)
    const refused = await s.get('child', childLink)
    assert.equal(refused.status, 404)
    await idle(s)
  })
}

test('regression: cancelled replay pulls release pending wakes while a valid reader survives', async (t) => {
  const s = await setup(t)
  s.routes.set('/live/master.m3u8', playlist(MEDIA))
  const link = s.links(await (await s.get('owner', `tv/stream/${s.channels[0]}`)).text())[0]
  const g = s.held()
  s.routes.set('/live/seg.ts', async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': 16 })
    res.write(Buffer.alloc(8, 1))
    await g.promise
    res.end(Buffer.alloc(8, 2))
  })
  const keeper = await s.get('owner', link)
  for (let i = 0; i < 128; i++) {
    const response = await s.get('owner', link)
    const reader = response.body!.getReader()
    assert.equal((await reader.read()).value!.length, 8)
    const pending = reader.read()
    await new Promise<void>((r) => setImmediate(r))
    assert.equal(pool(s)!.pendingPulls, 1, 'one active replay wait')
    await reader.cancel()
    await pending
    await new Promise<void>((r) => setImmediate(r))
    assert.equal(pool(s)!.pendingPulls, 0, 'cancelled pull no longer retained')
    assert.equal(pool(s)!.readers, 1, 'the survivor remains attached')
  }
  g.release()
  assert.equal((await keeper.arrayBuffer()).byteLength, 16)
  await idle(s)
})

test('regression: declined overlap never counts two direct responses as served by sharing', async (t) => {
  const s = await setup(t)
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MEDIA, { 'Cache-Control': 'private' })(req, res)
  })
  const a = s.get('owner', `tv/stream/${s.channels[0]}`)
  const b = s.get('child', `tv/stream/${s.channels[0]}`)
  await until(() => pool(s)?.waiting === 2)
  g.release()
  for (const response of await Promise.all([a, b])) {
    assert.equal(response.status, 200)
    await response.text()
  }
  await idle(s)
  assert.equal(s.hits.get('/live/master.m3u8'), 2)
  assert.equal(pool(s)!.shared, 0)
})

test('regression: departed creator hands private response to valid follower without reopening', async (t) => {
  const s = await setup(t)
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MEDIA, { 'Cache-Control': 'private' })(req, res)
  })
  const controller = new AbortController()
  const a = s
    .get('owner', `tv/stream/${s.channels[0]}`, { signal: controller.signal })
    .catch(() => null)
  const b = s.get('child', `tv/stream/${s.channels[0]}`)
  await until(() => pool(s)?.waiting === 2)
  controller.abort()
  await until(() => pool(s)?.waiting === 1)
  g.release()
  const follower = await b
  assert.equal(follower.status, 200)
  assert.match(await follower.text(), /^#EXTM3U/)
  await a
  assert.equal(s.hits.get('/live/master.m3u8'), 1)
  await idle(s)
})

for (const direct of [false, true]) {
  test(`regression: stopped root lease during playlist body (${direct ? 'direct' : 'shared'})`, async (t) => {
    const s = await setup(t)
    const channel = s.channels[0]
    const g = s.held()
    const header = gate()
    s.routes.set('/live/master.m3u8', async (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': Buffer.byteLength(MEDIA),
        ...(direct ? { 'Cache-Control': 'private' } : {}),
      })
      res.write(MEDIA.slice(0, 8))
      header.release()
      await g.promise
      res.end(MEDIA.slice(8))
    })
    const playback = await (
      await handleRequest(s.f.store, s.f.request(`tv/playback/${channel}`, 'POST'))
    ).json()
    const a = s.get('owner', `tv/stream/${channel}?session=${playback.id}`)
    const b = s.get('child', `tv/stream/${channel}`)
    await header.promise
    if (!direct) await until(() => pool(s)?.readers === 2)
    else await until(() => s.hits.get('/live/master.m3u8') === 2)
    // Let both handlers reach their stalled body reads before lease cancellation.
    await new Promise<void>((r) => setImmediate(r))
    assert.equal(
      (await handleRequest(s.f.store, s.f.request(`tv/session/${playback.id}`, 'DELETE'))).status,
      200,
    )
    assert.equal(liveManager(s.f.store).sessions.has(playback.id), false)
    g.release()
    const [owner, child] = await Promise.all([a, b])
    assert.equal(owner.status, direct ? 200 : 499)
    if (direct) assert.match(await owner.text(), /^#EXTM3U/)
    assert.equal(child.status, 200)
    await child.text()
    await idle(s)
  })
}

for (const outcome of ['complete', 'cancel', 'error'] as const) {
  test(`regression: declined streaming response releases its abort link on ${outcome}`, async (t) => {
    const s = await setup(t)
    const g = s.held()
    const uri = `${s.origin}/live/seg.ts`
    s.routes.set('/live/seg.ts', async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': 16 })
      res.write(Buffer.alloc(8, 1))
      await g.promise
      if (outcome === 'error') res.destroy()
      else res.end(Buffer.alloc(8, 2))
    })
    const caller = new AbortController()
    const result = await pooledProviderRead(
      s.f.store,
      {
        channel: s.channels[0],
        source: 'handoff-lifecycle',
        url: uri,
        range: null,
        kind: 'root',
        signal: caller.signal,
        validate: () => {},
        check: () => {},
        open: async (signal, check) => {
          check()
          const response = await fetch(uri, { signal })
          check()
          return { response, url: uri }
        },
      },
      async () => assert.fail('the already-open root response must not be fetched twice'),
    )
    const reader = result.response.body!.getReader()
    assert.equal((await reader.read()).value!.length, 8)
    assert.equal(
      getEventListeners(caller.signal, 'abort').length,
      1,
      'active direct body is linked',
    )
    if (outcome === 'cancel') {
      await reader.cancel()
      await until(() => s.aborted.get('/live/seg.ts') === 1, 'provider body to be cancelled')
      g.release()
    } else if (outcome === 'error') {
      const refused = assert.rejects(reader.read())
      g.release()
      await refused
    } else {
      const rest = reader.read()
      g.release()
      assert.equal((await rest).value!.length, 8)
      assert.equal((await reader.read()).done, true)
    }
    assert.equal(getEventListeners(caller.signal, 'abort').length, 0, 'finished body keeps no link')
    assert.equal(s.hits.get('/live/seg.ts'), 1)
    await idle(s)
  })
}

test('regression: a refused overlap never increases the completed-sharing total', async (t) => {
  const s = await setup(t)
  const g = s.held()
  s.routes.set('/live/master.m3u8', async (req, res) => {
    await g.promise
    await playlist(MEDIA)(req, res)
  })
  const owner = s.get('owner', `tv/stream/${s.channels[0]}`)
  const child = s.get('child', `tv/stream/${s.channels[0]}`)
  await until(() => pool(s)?.waiting === 2)
  s.f.store.run('UPDATE profiles SET age_limit=3 WHERE id=?', s.f.child.id)
  g.release()
  const [a, b] = await Promise.all([owner, child])
  assert.equal(a.status, 200)
  await a.text()
  assert.equal(b.status, 404)
  await idle(s)
  assert.equal(s.hits.get('/live/master.m3u8'), 1)
  assert.equal(pool(s)!.shared, 0)
})
