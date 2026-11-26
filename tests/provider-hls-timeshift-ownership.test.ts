/**
 * Provider-HLS pause/rewind (docs/provider-hls-timeshift.md) through the real
 * Store, production handleRequest, live manager, provider pool and DVR,
 * against a loopback synthetic rolling provider built from real FFmpeg media
 * whose luma encodes each source second. No real provider is contacted.
 */
import { test, before, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tvFixture } from './helpers/tv.ts'
import { encodeRamp, rollingProvider, type Encoded } from './helpers/provider-hls-timeshift.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, classifyChannel } from '../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../src/server/tv-sessions.ts'
import type { ProviderTimeshift } from '../src/server/provider-hls-timeshift.ts'
import { id, digest } from '../src/server/store.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'

const MiB = 1048576
let media: Encoded
before(async () => {
  media = await encodeRamp({ seconds: 90 })
})

const apiPath = (path: string) => (path.startsWith('/api/') ? path.slice(5) : path)
const links = (text: string) => text.split('\n').filter((l) => l.startsWith('/api/'))
async function wait(check: () => boolean | Promise<boolean>, what: string, timeout = 30000) {
  const until = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > until) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

type Setup = {
  window?: number
  master?: boolean
  minutes?: string
  speed?: number
  cacheMB?: number
  media?: Encoded
}
async function setup(t: TestContext, options: Setup = {}) {
  const f = await tvFixture(t)
  const provider = await rollingProvider(t, {
    media: options.media ?? media,
    speed: options.speed ?? 4,
    master: options.master,
    window: options.window,
  })
  const { store } = f
  store.options.iptvCacheRoot = join(f.root, 'live-cache')
  store.options.iptvTuners = 2
  store.options.iptvCacheBytes = (options.cacheMB ?? 1024) * MiB
  store.options.iptvTimeshiftMinutes = options.minutes ?? '1'
  store.options.iptvAllowedOrigins = [provider.origin]
  store.options.recordingsRoot = join(f.root, 'archive')
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family" group-title="Family",Family fixture\n${provider.root()}`
  await refreshTv(store, true)
  const channel = String(
    store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0 ORDER BY number')!.id,
  )
  classifyChannel(store, f.owner, channel, 6)
  // A second household device (owner profile unless switched).
  const raw2 = id() + id(),
    device2 = digest(raw2)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device2, Date.now() + 86400000)
  attachAccount(store, device2, f.owner.accountId)
  await selectProfile(store, device2, f.owner.id)
  const second = (path: string, method = 'GET', body?: unknown) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw2}`,
        'X-Lantern-Request': '1',
        'Content-Type': 'application/json',
        Origin: 'http://lantern.local',
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  const json = async (r: Response) => {
    const text = await r.text()
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  const call = async (request: Request, status = 200) => {
    const r = await handleRequest(store, request)
    const body = await json(r)
    assert.equal(r.status, status, typeof body === 'string' ? body.slice(0, 300) : body.error)
    return body
  }
  const get = (request: Request) => handleRequest(store, request)
  const manager = liveManager(store)
  const archive = () =>
    [...manager.slots.values()].find((s) => s.channel === channel)?.archive as
      ProviderTimeshift | undefined
  const status = (lease: string, who = f.request) => call(who(`tv/timeshift/${lease}`))
  const ready = (lease: string, who = f.request, seconds = 6) =>
    wait(async () => {
      const s = await status(lease, who)
      return s.available && s.window.live - s.window.oldest >= seconds
    }, `${seconds} s of provider buffer`)
  const reason = (lease: string, expected: string, who = f.request) =>
    wait(async () => (await status(lease, who)).reason === expected, `reason ${expected}`)
  const settle = async () => {
    // Implicit legacy leases have no stop call; they would otherwise idle out.
    for (const [token, session] of manager.sessions) if (session.implicit) manager.release(token)
    await wait(() => manager.slots.size === 0, 'slot release', 15000)
    await settleLiveStreams(store)
  }
  return {
    ...f,
    provider,
    channel,
    device2,
    second,
    call,
    get,
    manager,
    archive,
    status,
    ready,
    reason,
    settle,
  }
}
async function play(s: Awaited<ReturnType<typeof setup>>, who = s.request) {
  const lease = await s.call(who(`tv/playback/${s.channel}`, 'POST'))
  const root = await s.get(who(apiPath(lease.streamUrl)))
  assert.equal(root.status, 200)
  return { lease, root: await root.text() }
}
import fsPromises from 'node:fs/promises'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

test('unsupported SPS dimensions are refused before starting the frame decoder', async (t) => {
  const oversized = await encodeRamp({ seconds: 2, size: '4096x4096', fps: 1, gop: 1 })
  const original = childProcess.spawn
  let decoders = 0
  childProcess.spawn = ((...args: Parameters<typeof original>) => {
    if (
      String(args[0]).endsWith('ffprobe') &&
      Array.isArray(args[1]) &&
      args[1].includes('-count_frames')
    )
      decoders++
    return original(...args)
  }) as typeof original
  syncBuiltinESMExports()
  try {
    const s = await setup(t, { media: oversized, speed: 1 })
    const { lease } = await play(s)
    await s.reason(lease.id, 'provider')
    assert.equal(decoders, 0, 'unsupported headers never reach frame decoding')
    assert.equal(s.archive()!.diagnostics.entries, 0)
  } finally {
    childProcess.spawn = original
    syncBuiltinESMExports()
  }
})

test('a snapshot stream rechecks current source, lease membership and expiry on each pull', async (t) => {
  for (const kind of ['source', 'release', 'expiry'] as const)
    await t.test(kind, async (t) => {
      const s = await setup(t, { speed: 2 })
      const { lease } = await play(s)
      await play(s, s.second)
      await s.ready(lease.id)
      const view = await s.call(s.request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
      const url = links(await (await s.get(s.request(apiPath(view.streamUrl)))).text())[0]
      const response = await s.get(s.request(apiPath(url)))
      assert.equal(response.status, 200)
      if (kind === 'source')
        s.store.options.iptvAllowedOrigins = [s.provider.origin, 'http://synthetic-change.invalid']
      if (kind === 'release') await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
      if (kind === 'expiry') s.manager.sessions.get(lease.id)!.last = Date.now() - 45001
      const reader = response.body!.getReader()
      try {
        await assert.rejects(
          reader.read(),
          (error: unknown) =>
            !!error &&
            typeof error === 'object' &&
            'status' in error &&
            [403, 409, 410].includes(Number(error.status)),
        )
      } finally {
        await reader.cancel().catch(() => {})
        s.manager.sweep()
      }
    })
})

test('closing a pending snapshot open retains ownership until the acquired handle closes', async (t) => {
  const s = await setup(t, { speed: 2 })
  const { lease } = await play(s)
  await s.ready(lease.id)
  const owner = s.archive()!
  const view = await s.call(s.request(`tv/timeshift/${lease.id}`, 'POST', { oldest: true }))
  const url = links(await (await s.get(s.request(apiPath(view.streamUrl)))).text())[0]
  const original = fsPromises.open
  let handle: fsPromises.FileHandle | undefined,
    release!: () => void,
    reached = false
  const gate = new Promise<void>((r) => (release = r))
  fsPromises.open = (async (...args: any[]) => {
    const h = await (original as any)(...args)
    if (String(args[0]).includes(s.root) && /seg0-\d+\.ts$/.test(String(args[0]))) {
      handle = h
      reached = true
      await gate
    }
    return h
  }) as typeof original
  syncBuiltinESMExports()
  let reading: Promise<Response> | undefined
  try {
    reading = s.get(s.request(apiPath(url)))
    await wait(() => reached, 'pending local open')
    await s.call(s.request(`tv/session/${lease.id}`, 'DELETE'))
    await wait(
      () => owner.state === 'stopped' && owner.diagnostics.timers === 0,
      'cancelled reader',
    )
    assert.equal(owner.diagnostics.readers, 1, 'outstanding open remains owned')
    assert.ok(s.manager.cache!.reservedBytes > 0, 'pending handle keeps cache charged')
    release()
    assert.notEqual((await reading).status, 200)
    await s.settle()
    await assert.rejects(handle!.stat(), { code: 'EBADF' })
    assert.equal(owner.diagnostics.readers, 0)
    assert.equal(s.manager.cache!.reservedBytes, 0)
  } finally {
    release()
    fsPromises.open = original
    syncBuiltinESMExports()
    await reading?.catch(() => {})
    await handle?.close().catch(() => {})
  }
})
