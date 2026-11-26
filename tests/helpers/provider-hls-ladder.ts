import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { tvFixture } from './tv.ts'
import { rollingProvider, cacheFiles, type Encoded } from './provider-hls-timeshift.ts'
import { handleRequest } from '../../src/server/http.ts'
import { classifyChannel, refreshTv } from '../../src/server/tv.ts'
import { liveManager, settleLiveStreams } from '../../src/server/tv-sessions.ts'
import type { ProviderTimeshift } from '../../src/server/provider-hls-timeshift.ts'
import { fmp4Provider, type Fmp4Media } from './provider-fmp4.ts'

export async function ladderFixture(
  t: TestContext,
  media: Encoded[],
  options: {
    cacheMb?: number
    fmp4?: boolean
    lookahead?: boolean
    arrange?: (providers: Awaited<ReturnType<typeof rollingProvider>>[]) => void
  } = {},
) {
  const f = await tvFixture(t)
  const providers: Awaited<ReturnType<typeof rollingProvider>>[] = []
  for (let i = 0; i < media.length; i++) {
    const provider = options.fmp4
      ? await fmp4Provider(t, { media: media[i] as Fmp4Media, master: i === 0, window: 16 })
      : await rollingProvider(t, { media: media[i], master: i === 0, window: 16 })
    provider.state.frozen = 0
    providers.push(provider)
  }
  const dimensions = ['160x120', '320x240', '480x360']
  const master =
    '#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
    providers
      .map(
        (p, i) =>
          `#EXT-X-STREAM-INF:BANDWIDTH=${400000 * (i + 1)},RESOLUTION=${dimensions[i] ?? '640x480'},FRAME-RATE=25.000\n${p.root(false)}\n`,
      )
      .join('')
  providers[0].state.masterText = master
  options.arrange?.(providers)
  Object.assign(f.store.options, {
    iptvCacheRoot: join(f.root, 'live-cache'),
    iptvCacheBytes: (options.cacheMb ?? 768) * 1048576,
    iptvTimeshiftMinutes: '1',
    iptvAllowedOrigins: providers.map((p) => p.origin),
  })
  f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="guide-family",Ladder fixture\n${providers[0].root()}`
  await refreshTv(f.store, true)
  const channel = String(f.store.one('SELECT id FROM tv_channels WHERE present=1 AND sample=0')!.id)
  classifyChannel(f.store, f.owner, channel, 6)
  const native = () =>
    JSON.stringify(
      [
        'titles',
        'files',
        'progress',
        'viewing_sessions',
        'tv_channels',
        'dvr_recordings',
        'dvr_fragments',
      ].map((table) => f.store.all(`SELECT * FROM ${table} ORDER BY rowid`)),
    )
  const before = native(),
    hashes = () =>
      media.flatMap((m) => m.segments.map((b) => createHash('sha256').update(b).digest('hex')))
  const source = hashes()
  const get = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path.replace(/^\/api\//, ''), method, body))
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const r = await get(path, method, body),
      value = await r.json()
    assert.equal(r.status, 200, value.error)
    return value
  }
  const lease = await json(`tv/playback/${channel}?clock=1`, 'POST', {})
  const response = await get(lease.streamUrl)
  assert.equal(response.status, 200)
  await response.text()
  const archive = () =>
    liveManager(f.store).slots.values().next().value?.archive as ProviderTimeshift | undefined
  const until = async (check: () => boolean | Promise<boolean>, label: string) => {
    const end = Date.now() + 20000
    while (!(await check())) {
      assert.ok(Date.now() < end, label)
      await new Promise((r) => setTimeout(r, 30))
    }
  }
  const advance = async (n: number) => {
    for (const p of providers) p.state.frozen = n
    await until(() => {
      if (archive()) assert.ok(archive()!.active, archive()!.message ?? 'active ladder')
      const first = providers[0].state.segmentRequests[0] ?? 0
      return options.lookahead && n === first
        ? archive()?.lookahead === 1
        : (archive()?.diagnostics.entries ?? 0) >= n - first + 1 - (options.lookahead ? 1 : 0)
    }, 'aligned ladder reaches requested segment')
  }
  const finish = async () => {
    assert.equal(native(), before, 'catalogue, bindings, history and progress preserved')
    assert.deepEqual(hashes(), source, 'source bytes preserved')
    await json(`tv/session/${lease.id}`, 'DELETE', {})
    await settleLiveStreams(f.store)
    assert.equal(liveManager(f.store).cache?.reservedBytes ?? 0, 0)
    assert.deepEqual(await cacheFiles(f.store.options.iptvCacheRoot!), [])
  }
  return {
    ...f,
    media,
    providers,
    master,
    channel,
    get,
    json,
    lease,
    archive,
    until,
    advance,
    finish,
  }
}
