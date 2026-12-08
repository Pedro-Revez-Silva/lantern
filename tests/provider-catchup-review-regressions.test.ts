import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Store } from '../src/server/store.ts'
import { selectProfile } from '../src/server/domain.ts'
import { refreshTv } from '../src/server/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  expandCatchup,
  parseCatchupMedia,
  CatchupPlaylistError,
} from '../src/server/tv-catchup-template.ts'
import { guideXml, listing } from './helpers/tv.ts'
import { catchupFixture, videoIds, range } from './helpers/provider-catchup.ts'

test('historical child access requires an exact declared guide end, including after refresh', async (t) => {
  const f = await catchupFixture(t, {
    programmes: (now) => {
      const at = (s: number) => now + s * 1000
      return (
        listing(at(-60), at(3600), 'Family now') +
        listing(at(-1200), null, 'Undeclared end') +
        listing(at(-300), at(-120), 'Next declared') +
        listing(at(-2400), at(-2100), 'Declared control')
      )
    },
  })
  const protectedBefore = f.protectedRows()
  const inferred = f.programme('Undeclared end'),
    control = f.programme('Declared control')
  assert.ok(inferred.ends_at, 'ordinary guide interpolation remains available to live TV')
  f.archive('Undeclared end', [2, 3, 4, 5])
  f.archive('Declared control', [6, 7, 8, 9])
  await f.enable(1)
  await selectProfile(f.store, f.device, f.child.id)
  const page = await f.json(`tv/catchup/${f.channel}`, 'GET', undefined, f.child.id)
  assert.equal(page.status, 200)
  const hidden = page.body.programmes.find((p: { id: string }) => p.id === inferred.id)
  assert.equal(hidden?.playable, false)
  assert.equal(hidden?.title, 'Restricted programme')
  const requests = f.archiveRequests()
  const denied = await f.json(
    'tv/catchup/playback',
    'POST',
    { channelId: f.channel, programmeId: inferred.id },
    f.child.id,
  )
  assert.equal(denied.status, 403)
  assert.equal(
    f.archiveRequests(),
    requests,
    'unknown historical end refuses before provider reads',
  )
  const allowed = await f.json(
    'tv/catchup/playback',
    'POST',
    { channelId: f.channel, programmeId: control.id },
    f.child.id,
  )
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
  assert.equal(allowed.body.alignment, 'verified')
  const played = await f.play(allowed.body.streamUrl, f.child.id)
  assert.deepEqual(videoIds(played.bytes), range(150, 100))

  // Same title/start/interval/rating, now only an inferred end: the lease's
  // evidence must change and cached media/heartbeats may not inherit permission.
  const toMs = (value: string) => Date.parse(value)
  f.state.guide = guideXml(
    listing(toMs(control.starts_at), null, 'Declared control') +
      listing(toMs(control.ends_at), toMs(control.ends_at) + 30000, 'Boundary') +
      listing(f.now - 60000, f.now + 3600000, 'Family now'),
  )
  await refreshTv(f.store, true)
  const heartbeat = await f.json(`tv/catchup/session/${allowed.body.id}`, 'POST', {}, f.child.id)
  assert.notEqual(heartbeat.status, 200)
  assert.notEqual((await f.api(played.urls[0], 'GET', undefined, f.child.id)).status, 200)
  assert.equal(f.protectedRows(), protectedBefore)
})

test('client ranges are derived from the same validated full MPEG-TS response', async (t) => {
  const f = await catchupFixture(t)
  f.store.options.iptvAllowedOrigins = [f.providerOrigin, f.origin]
  await refreshTv(f.store, true)
  const p = f.programme('Family past')
  f.state.resources.set('/x/range.ts', Buffer.alloc(800, 0x41))
  f.provider.archives.set(
    f.archivePath('Family past'),
    `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-PROGRAM-DATE-TIME:${p.starts_at}\n#EXTINF:1,\n${f.origin}/x/range.ts\n#EXT-X-ENDLIST\n`,
  )
  await f.enable(1)
  const lease = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: p.id,
  })
  assert.equal(lease.status, 200, JSON.stringify(lease.body))
  const url = f.lines(await (await f.api(lease.body.streamUrl)).text())[0]
  const request = (range: string, method = 'GET') =>
    handleRequest(
      f.store,
      new Request(f.request(url.replace(/^\/api\//, '')), {
        method,
        headers: { ...Object.fromEntries(f.request('x').headers), Range: range },
      }),
    )
  assert.equal((await request('bytes=0-63')).status, 502)
  const valid = f.media.segments[2]
  f.state.resources.set('/x/range.ts', valid)
  for (const [raw, from, end] of [
    ['bytes=0-63', 0, 64],
    ['bytes=188-399', 188, 400],
    ['bytes=7-23', 7, 24],
    ['bytes=-16', valid.length - 16, valid.length],
    ['bytes=123-', 123, valid.length],
  ] as const) {
    const response = await request(raw)
    assert.equal(response.status, 206, raw)
    assert.equal(response.headers.get('Content-Range'), `bytes ${from}-${end - 1}/${valid.length}`)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), valid.subarray(from, end))
  }
  const head = await request('bytes=7-23', 'HEAD')
  assert.equal(head.status, 206)
  assert.equal((await head.arrayBuffer()).byteLength, 0)
  assert.equal((await request(`bytes=${valid.length}-`)).status, 416)
  assert.equal((await request('bytes=99-1')).status, 416)
  assert.equal((await request('bytes=-0')).status, 416)
})

test('an upgraded guide keeps all old rows but never invents declared ends', async (t) => {
  const f = await catchupFixture(t)
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  const protectedBefore = f.protectedRows(),
    tables = [
      'tv_guide_programmes',
      'tv_programmes',
      'tv_programme_ratings',
      'tv_programme_episode_evidence',
    ],
    before = tables.map((name) => f.store.all(`SELECT rowid,* FROM ${name} ORDER BY rowid`))
  // A pre-increment database has these same eight/seven-column parent tables
  // and no end-provenance tables. No inference is promoted during startup.
  f.store.db.exec(
    'DROP TABLE IF EXISTS tv_programme_declared_ends; DROP TABLE IF EXISTS tv_guide_declared_ends',
  )
  const reopened = new Store(join(f.root, 'lantern.db'), { ...f.store.options })
  try {
    assert.deepEqual(
      tables.map((name) => reopened.all(`SELECT rowid,* FROM ${name} ORDER BY rowid`)),
      before,
    )
    assert.equal(reopened.one('SELECT COUNT(*) n FROM tv_guide_declared_ends')!.n, 0)
    assert.equal(reopened.one('SELECT COUNT(*) n FROM tv_programme_declared_ends')!.n, 0)
    assert.deepEqual(reopened.all('PRAGMA foreign_key_check'), [])
    assert.equal(reopened.one('PRAGMA integrity_check')!.integrity_check, 'ok')
  } finally {
    reopened.close()
  }
  await selectProfile(f.store, f.device, f.child.id)
  const body = { channelId: f.channel, programmeId: f.programme('Family past').id }
  const reads = f.archiveRequests()
  assert.equal((await f.json('tv/catchup/playback', 'POST', body, f.child.id)).status, 403)
  assert.equal(f.archiveRequests(), reads)
  // Fresh XMLTV evidence, not merely reopening the DB, makes the end known.
  await refreshTv(f.store, true)
  const allowed = await f.json('tv/catchup/playback', 'POST', body, f.child.id)
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body))
  assert.equal(f.protectedRows(), protectedBefore)
})

test('inward token combinations and coarse UTC fields never expand the requested interval', () => {
  const start = Date.UTC(2026, 10, 10, 10),
    end = start + 3600000,
    now = end + 7200000 + 30500
  const template = {
    mode: 'default' as const,
    source: 'http://provider/?off={offset:60}&dur={duration:60}',
    days: 1,
    tokens: [],
  }
  const url = new URL(expandCatchup(template, undefined, { start, end, now }, 'inward'))
  const implied = now - Number(url.searchParams.get('off')) * 60000
  assert.ok(implied >= start)
  assert.ok(implied + Number(url.searchParams.get('dur')) * 60000 <= end)
  assert.equal(
    expandCatchup(
      { ...template, source: 'http://provider/{utc:Y-m-d-H}/{duration:60}' },
      undefined,
      { start: start + 1800000, end: end + 1800000, now },
      'inward',
    ),
    'http://provider/2026-11-10-11/30',
  )
  assert.equal(
    expandCatchup(
      { ...template, source: 'http://provider/{Y}-{m}-{d}-{H}/{duration:60}' },
      undefined,
      { start: start + 1800000, end: end + 1800000, now },
      'inward',
    ),
    'http://provider/2026-11-10-11/30',
  )
  assert.equal(
    expandCatchup(
      { ...template, source: 'http://provider/{utc}-{utcend}' },
      undefined,
      { start: start + 500, end: end + 500, now },
      'inward',
    ),
    `http://provider/${start / 1000 + 1}-${end / 1000}`,
  )
  assert.throws(
    () =>
      expandCatchup(
        { ...template, source: 'http://provider/{utc:Y-m-d-H}' },
        undefined,
        { start: start + 1800000, end: start + 2700000, now },
        'inward',
      ),
    CatchupPlaylistError,
  )
  for (const divider of [1, 3, 7, 60, 300, 3600]) {
    const source = `http://provider/?start={utc}&end={utcend}&off={offset:${divider}}&dur={duration:${divider}}`
    const interval = { start: start + 500, end: end + 3600000 + 500, now }
    const u = new URL(expandCatchup({ ...template, source }, undefined, interval, 'inward'))
    const actualStart = now - Number(u.searchParams.get('off')) * divider * 1000
    assert.ok(actualStart >= interval.start)
    assert.ok(actualStart + Number(u.searchParams.get('dur')) * divider * 1000 <= interval.end)
  }
})

test('impossible provider calendar dates are refused while real leap dates and offsets work', () => {
  const playlist = (date: string) =>
    `#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:${date}\n#EXTINF:1,\na.ts\n#EXT-X-ENDLIST\n`
  for (const date of [
    '2026-02-30T00:00:00Z',
    '2026-02-29T00:00:00+01:00',
    '2100-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
  ])
    assert.throws(() => parseCatchupMedia(playlist(date)), CatchupPlaylistError)
  for (const date of [
    '2028-02-29T23:59:59Z',
    '2000-02-29T00:00:00+01:00',
    '2026-04-30T00:00:00-01:00',
  ])
    assert.equal(parseCatchupMedia(playlist(date)).segments[0].at, Date.parse(date))
})

test('an unrepresentable child archive interval refuses before provider or tuner admission', async (t) => {
  const f = await catchupFixture(t, {
    programmes: (now) => {
      const hour = now - (now % 3_600_000)
      return (
        listing(now - 60_000, now + 3_600_000, 'Family now') +
        listing(hour - 600_000, hour - 300_000, 'Family past')
      )
    },
  })
  f.state.playlist = f.playlist(
    `catchup="default" catchup-days="2" catchup-source="${f.providerOrigin}/coarse/{utc:Y-m-d-H}.m3u8"`,
  )
  await refreshTv(f.store, true)
  f.archive('Family past', [2, 3, 4, 5])
  const p = f.programme('Family past'),
    date = new Date(p.starts_at).toISOString().slice(0, 13).replace('T', '-')
  f.provider.archives.set(
    `/coarse/${date}.m3u8`,
    f.provider.archives.get(f.archivePath('Family past'))!,
  )
  await f.enable(2)
  await selectProfile(f.store, f.device, f.child.id)
  const reads = f.provider.requests.length
  const body = { channelId: f.channel, programmeId: p.id }
  const denied = await f.json('tv/catchup/playback', 'POST', body, f.child.id)
  assert.equal(denied.status, 409, JSON.stringify(denied.body))
  assert.match(denied.body.error, /within this programme/)
  assert.equal(f.provider.requests.length, reads)
  await selectProfile(f.store, f.device, f.owner.id)
  const adult = await f.json('tv/catchup/playback', 'POST', body)
  assert.equal(adult.status, 200, JSON.stringify(adult.body))
})

test('a segment deadline cancels a provider stalled inside a read without waiting for a next pull', async (t) => {
  const f = await catchupFixture(t)
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  const lease = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Family past').id,
  })
  assert.equal(lease.status, 200)
  const url = f.lines(await (await f.api(lease.body.streamUrl)).text())[0]
  const held = f.hold('/a/family-past-2.ts')
  const timeout = AbortSignal.timeout
  AbortSignal.timeout = (ms: number) => timeout(ms === 120000 ? 150 : ms)
  t.after(() => {
    AbortSignal.timeout = timeout
  })
  const response = await f.api(url)
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  assert.equal((await reader.read()).done, false)
  const result = reader.read().then(
    () => 'done',
    () => 'error',
  )
  assert.equal(
    await Promise.race([result, new Promise((r) => setTimeout(() => r('late'), 2000))]),
    'error',
  )
  assert.equal(
    await Promise.race([
      held.closed.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 2000)),
    ]),
    true,
  )
})
