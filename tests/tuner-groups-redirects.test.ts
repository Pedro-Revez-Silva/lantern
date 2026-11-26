// Redirect races through real HTTP/Store with loopback media providers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { refreshTv, openRecordingSource, recordingConfigurationKey } from '../src/server/tv.ts'
import { liveManager } from '../src/server/tv-sessions.ts'

function gate() {
  let release!: () => void
  const promise = new Promise<void>((r) => (release = r))
  return { promise, release }
}
for (const path of ['implicit', 'explicit', 'resource', 'dvr', 'dvr-resource'] as const) {
  test(`redirect wait invalidation: ${path}`, { timeout: 10000 }, async (t) => {
    const f = await tvFixture(t)
    const hit = gate(),
      resume = gate()
    let media = 0,
      redirected = 0
    const server = createServer(async (req, res) => {
      if (req.url === '/hop.m3u8') {
        redirected++
        hit.release()
        await resume.promise
        res.writeHead(302, { Location: '/final.m3u8' })
        res.end()
      } else {
        media++
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
        res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST')
      }
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    t.after(async () => {
      resume.release()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    })
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    f.store.options.iptvGuide = undefined
    f.store.options.iptvAllowedOrigins = [origin]
    const policy = JSON.stringify([{ id: 'a', name: 'A', origins: [origin, f.origin], tuners: 1 }])
    f.store.options.iptvTunerGroups = policy
    f.state.playlist = `#EXTM3U\n#EXTINF:-1 tvg-id="${f.state.playlistId}" group-title="Family",Family fixture\n${path.endsWith('resource') ? f.origin + '/master.m3u8' : origin + '/hop.m3u8'}`
    await refreshTv(f.store, true)
    if (path === 'dvr-resource')
      f.state.resources.set(
        '/master.m3u8',
        `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n${origin}/hop.m3u8`,
      )
    let pending: Promise<number>
    if (path === 'dvr' || path === 'dvr-resource')
      pending = (async () => {
        const source = await openRecordingSource(
          f.store,
          f.channel.id,
          f.owner.id,
          'probe',
          recordingConfigurationKey(f.store, f.channel.id),
          () => f.owner,
          new AbortController().signal,
        )
        try {
          if (path === 'dvr-resource') await source.read(origin + '/hop.m3u8')
          return 200
        } finally {
          source.close()
        }
      })().catch((error) => error.status)
    else {
      let url = `tv/stream/${f.channel.id}`
      if (path === 'explicit') {
        const response = await handleRequest(
          f.store,
          f.request(`tv/playback/${f.channel.id}`, 'POST'),
        )
        assert.equal(response.status, 200)
        const playback = await response.json()
        url += `?session=${playback.id}`
      }
      if (path === 'resource') {
        f.state.resources.set(
          '/master.m3u8',
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n${origin}/hop.m3u8`,
        )
        const root = await handleRequest(f.store, f.request(url))
        assert.equal(root.status, 200)
        url = (await root.text())
          .split('\n')
          .find((l) => l.startsWith('/api/'))!
          .slice(5)
      }
      pending = handleRequest(f.store, f.request(url)).then((r) => r.status)
    }
    await hit.promise
    f.store.options.iptvTunerGroups = '[1]'
    resume.release()
    assert.equal(await pending, 503)
    assert.equal(redirected, 1)
    // No next-hop media work may begin after invalidation.
    assert.equal(media, 0, 'stale redirect must not open the next media URL')
    liveManager(f.store).sweep()
    assert.equal(liveManager(f.store).slots.size, 0)
  })
}
test(
  'production refresh moves the original source group while a redirect is pending',
  { timeout: 10000 },
  async (t) => {
    const f = await tvFixture(t)
    const hit = gate(),
      resume = gate()
    let media = 0
    const server = createServer(async (req, res) => {
      if (req.url === '/hop.m3u8') {
        hit.release()
        await resume.promise
        res.writeHead(302, { Location: '/final.m3u8' })
        res.end()
      } else {
        media++
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
        res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST')
      }
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    t.after(async () => {
      resume.release()
      server.closeAllConnections()
      await new Promise<void>((r) => server.close(() => r()))
    })
    const a = `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      b = f.origin
    f.store.options.iptvGuide = undefined
    f.store.options.iptvAllowedOrigins = [a]
    f.store.options.iptvTunerGroups = JSON.stringify([
      { id: 'a', name: 'A', origins: [a], tuners: 1 },
      { id: 'b', name: 'B', origins: [b], tuners: 1 },
    ])
    const listing = (address: string) =>
      `#EXTM3U\n#EXTINF:-1 tvg-id="${f.state.playlistId}",Family fixture\n${address}\n#EXTINF:-1 tvg-id="second",Second\n${b}/master.m3u8`
    f.state.playlist = listing(a + '/hop.m3u8')
    await refreshTv(f.store, true)
    const second = f.store.one("SELECT id FROM tv_channels WHERE name='Second'")!.id
    assert.equal(
      (await handleRequest(f.store, f.request(`tv/playback/${second}`, 'POST'))).status,
      200,
    )
    const pending = handleRequest(f.store, f.request(`tv/stream/${f.channel.id}`))
    await hit.promise
    // No option mutation here: ordinary provider playlist edit + shipped refresh route.
    f.state.playlist = listing(b + '/master.m3u8')
    assert.equal((await handleRequest(f.store, f.request('tv/refresh', 'POST'))).status, 200)
    resume.release()
    assert.equal((await pending).status, 409)
    assert.equal(media, 0, 'stale redirect must not open the next media URL')
    assert.equal(
      (await handleRequest(f.store, f.request(`tv/playback/${f.channel.id}`, 'POST'))).status,
      409,
    )
  },
)
