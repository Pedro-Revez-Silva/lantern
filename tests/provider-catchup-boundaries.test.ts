/**
 * Provider catch-up boundaries through the production handler
 * (docs/provider-catchup.md): finite-layout refusals, interval proof for
 * content-limited profiles, quality caps, sealed lease-bound resources,
 * allowed hosts, and revocation on every heartbeat, hop and streamed pull.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectProfile } from '../src/server/domain.ts'
import { liveManager } from '../src/server/tv-sessions.ts'
import { refreshTv, tvSettings } from '../src/server/tv.ts'
import { setGuideMapping, tvManagement } from '../src/server/tv-guide.ts'
import { guideXml, listing } from './helpers/tv.ts'
import { catchupFixture, videoIds, range } from './helpers/provider-catchup.ts'

const settled = async (f: { store: any }) => {
  const manager = liveManager(f.store)
  await Promise.allSettled([...manager.slots.values()].map((s) => s.closing))
  return { sessions: manager.sessions.size, slots: manager.slots.size }
}
const wait = async (check: () => boolean | Promise<boolean>, what: string, timeout = 10000) => {
  const end = Date.now() + timeout
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('unsupported archive layouts, unproven intervals and caps are refused explicitly and leave nothing open', async (t) => {
  const f = await catchupFixture(t)
  await f.enable(1)
  const start = (title: string, profile = f.owner.id, extra: Record<string, unknown> = {}) =>
    f.json(
      'tv/catchup/playback',
      'POST',
      { channelId: f.channel, programmeId: f.programme(title).id, ...extra },
      profile,
    )
  const refused = async (
    title: string,
    status: number,
    pattern: RegExp,
    profile = f.owner.id,
    extra = {},
  ) => {
    const r = await start(title, profile, extra)
    assert.equal(r.status, status, `${title}: ${JSON.stringify(r.body)}`)
    assert.match(r.body.error, pattern)
    assert.doesNotMatch(r.body.error, /127\.0\.0\.1|secret/)
    assert.deepEqual(await settled(f), { sessions: 0, slots: 0 }, `${title} released its lease`)
  }
  // Provider media 2 s before the airing: unverified for limited profiles.
  f.archive('Misaligned past', [6, 7], {
    pdt: Date.parse(f.programme('Misaligned past').starts_at) - 2000,
  })
  await selectProfile(f.store, f.device, f.child.id)
  await refused('Misaligned past', 422, /could not be shown to stay within/, f.child.id)
  await selectProfile(f.store, f.device, f.owner.id)
  const adult = await start('Misaligned past')
  assert.equal(adult.status, 200)
  assert.equal(
    adult.body.alignment,
    'provider',
    'unrestricted playback says alignment is unverified',
  )
  assert.deepEqual(videoIds((await f.play(adult.body.streamUrl)).bytes), range(150, 50))
  await f.api(`tv/catchup/session/${adult.body.id}`, 'DELETE')
  // No PROGRAM-DATE-TIME at all: never assumed for limited profiles.
  f.archive('Misaligned past', [6, 7], { pdt: null })
  await selectProfile(f.store, f.device, f.child.id)
  await refused('Misaligned past', 422, /could not be shown/, f.child.id)
  await selectProfile(f.store, f.device, f.owner.id)
  // Fixed explanations; nothing is passed through untested.
  const cases: [string, Parameters<typeof f.archive>[2], RegExp][] = [
    ['AES-128', { head: '#EXT-X-KEY:METHOD=AES-128,URI="/k.key"' }, /encryption/],
    ['no ENDLIST', { endlist: false }, /not a finished programme playlist/],
    ['fMP4', { head: '#EXT-X-MAP:URI="/init.mp4"' }, /fragmented-MP4/],
    ['byte range', { perSegment: '#EXT-X-BYTERANGE:1000@0' }, /byte-range/],
    ['LL-HLS', { head: '#EXT-X-PART-INF:PART-TARGET=0.5' }, /low-latency/],
    ['gap', { perSegment: '#EXT-X-GAP' }, /missing media/],
    ['unknown tag', { head: '#EXT-X-DATERANGE:ID="ad"' }, /features Lantern does not support/],
  ]
  for (const [name, shape, pattern] of cases) {
    f.archive('Encrypted past', [8], shape)
    await refused('Encrypted past', 422, pattern)
    void name
  }
  const path = f.archivePath('Encrypted past')
  f.provider.archives.set(
    path,
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="en",URI="/a.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a"\n/v.m3u8\n',
  )
  await refused('Encrypted past', 422, /alternate audio, subtitle or caption/)
  // Much longer than the airing even for unrestricted viewers.
  f.provider.archives.set(
    path,
    `#EXTM3U\n#EXT-X-TARGETDURATION:60\n${'#EXTINF:60,\n/a/x.ts\n'.repeat(16)}#EXT-X-ENDLIST\n`,
  )
  await refused('Encrypted past', 422, /much longer than this programme/)
  // A segment on a host the configuration does not allow.
  f.provider.archives.set(
    path,
    '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://192.0.2.1/x.ts\n#EXT-X-ENDLIST\n',
  )
  await refused('Encrypted past', 409, /not allowed by the IPTV configuration/)
  // Missing archive.
  f.provider.archives.delete(path)
  await refused('Encrypted past', 502, /did not return this programme’s archive/)

  // Media checks at the actual client URL: wrong type and non-TS bytes.
  f.archive('Encrypted past', [8, 9])
  const typed = await start('Encrypted past')
  const lines = f.lines(await (await f.api(typed.body.streamUrl)).text())
  f.provider.types.set('/a/encrypted-past-8.ts', 'text/html')
  const html = await f.api(lines[0])
  assert.equal(html.status, 502)
  assert.match((await html.json()).error, /MPEG-TS segments only/)
  f.provider.types.delete('/a/encrypted-past-8.ts')
  f.provider.segments.set('/a/encrypted-past-9.ts', Buffer.from('<html>not media</html>'))
  assert.equal((await f.api(lines[1])).status, 502)
  await f.api(`tv/catchup/session/${typed.body.id}`, 'DELETE')

  // Quality caps: a master is filtered at lease start; no token exists above it.
  const fam = f.programme('Family past')
  f.archive('Family past', [2, 3, 4, 5])
  const low = f.archivePath('Family past')
  const lowText = f.provider.archives.get(low)!
  f.provider.archives.set('/variants/low.m3u8', lowText)
  f.provider.archives.set(
    '/variants/high.m3u8',
    lowText.replace(/family-past-(\d)/g, 'family-past-hi-$1'),
  )
  for (const n of [2, 3, 4, 5])
    f.provider.segments.set(`/a/family-past-hi-${n}.ts`, f.media.segments[n + 4])
  f.provider.archives.set(
    low,
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=320x240\n/variants/low.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=640x480\n/variants/high.m3u8\n',
  )
  const capped = await start('Family past', f.owner.id, { qualityCap: 240 })
  assert.equal(capped.status, 200, JSON.stringify(capped.body))
  assert.equal(capped.body.qualityCap, 240)
  const master = await (await f.api(capped.body.streamUrl)).text()
  assert.equal(f.lines(master).length, 1)
  assert.match(master, /RESOLUTION=320x240/)
  assert.doesNotMatch(master, /640x480|variants|127\.0\.0\.1/)
  assert.deepEqual(videoIds((await f.play(capped.body.streamUrl)).bytes), range(50, 100))
  // Tokens are sealed and bound to this lease: tampering or reuse elsewhere fails.
  const variantUrl = f.lines(master)[0]
  const tampered = variantUrl.replace(
    /resource=([A-Za-z0-9_-]{10})/,
    (_, s) => `resource=${s.split('').reverse().join('')}`,
  )
  assert.equal((await f.api(tampered)).status, 403)
  const other = await start('Family past', f.owner.id, { qualityCap: null })
  assert.equal(other.status, 200)
  const reuse = `/api/tv/catchup/stream/${other.body.id}?profile=${f.owner.id}&${variantUrl.split('&')[1]}`
  assert.equal((await f.api(reuse)).status, 403, 'a token of one lease cannot serve another')
  assert.equal(
    (await f.api(`${capped.body.streamUrl}&url=${encodeURIComponent('http://192.0.2.1/x')}`))
      .status,
    400,
  )
  await f.api(`tv/catchup/session/${other.body.id}`, 'DELETE')
  await f.api(`tv/catchup/session/${capped.body.id}`, 'DELETE')
  await refused('Family past', 422, /no version within the selected quality cap/, f.owner.id, {
    qualityCap: 100,
  })
  f.archive('Family past', [2, 3, 4, 5])
  await refused('Family past', 422, /single version without a declared resolution/, f.owner.id, {
    qualityCap: 240,
  })
  void fam
})

test('rights are rechecked on every pull, header and heartbeat; held reads are cut off and changes never resume', async (t) => {
  const f = await catchupFixture(t)
  f.archive('Family past', [2, 3, 4, 5])
  await f.enable(1)
  await selectProfile(f.store, f.device, f.child.id)
  const open = async () => {
    const lease = await f.json(
      'tv/catchup/playback',
      'POST',
      { channelId: f.channel, programmeId: f.programme('Family past').id },
      f.child.id,
    )
    assert.equal(lease.status, 200, JSON.stringify(lease.body))
    const urls = f.lines(
      await (await f.api(lease.body.streamUrl, 'GET', undefined, f.child.id)).text(),
    )
    return { lease: lease.body, urls }
  }
  // 1) A held provider body: the profile's limit drops below the channel mid-read.
  const held = f.hold('/a/family-past-3.ts')
  let { lease, urls } = await open()
  const response = await f.api(urls[1], 'GET', undefined, f.child.id)
  assert.equal(response.status, 200)
  const reader = response.body!.getReader()
  const first = await reader.read()
  assert.ok(first.value && first.value.length > 0)
  await held.opened
  f.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', f.child.id)
  await assert.rejects(async () => {
    while (!(await reader.read()).done) {}
  }, 'the next pull is refused')
  await held.closed
  await wait(() => !liveManager(f.store).sessions.has(lease.id), 'lease revoked')
  assert.equal((await f.api(lease.streamUrl, 'GET', undefined, f.child.id)).status, 410)
  held.release()
  f.provider.holds.clear()
  f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.child.id)
  assert.deepEqual(await settled(f), { sessions: 0, slots: 0 })

  // 2) Held response headers: the guide entry's rating changes while waiting.
  ;({ lease, urls } = await open())
  let releaseHeaders!: () => void
  f.provider.headerHolds.set('/a/family-past-4.ts', new Promise<void>((r) => (releaseHeaders = r)))
  const pending = f.api(urls[2], 'GET', undefined, f.child.id)
  await wait(
    () => f.provider.requests.filter((p) => p === '/a/family-past-4.ts').length > 0,
    'header wait',
  )
  f.state.guide = f.state.guide.replace(
    '<title>Family past</title><desc>Programme description</desc><category>Fixture</category><rating system="age"><value>6+</value></rating>',
    '<title>Family past</title><desc>Programme description</desc><category>Fixture</category><rating system="age"><value>16+</value></rating>',
  )
  await refreshTv(f.store, true)
  releaseHeaders()
  const late = await pending
  assert.ok([403, 409].includes(late.status), `held headers refused, got ${late.status}`)
  await wait(
    () => !liveManager(f.store).sessions.has(lease.id),
    'evidence change revoked the lease',
  )
  const masked = await f.json(`tv/catchup/${f.channel}`, 'GET', undefined, f.child.id)
  assert.ok(
    masked.body.programmes.every((p: any) => p.title !== 'Family past'),
    'now masked for the child',
  )
  f.provider.headerHolds.clear()

  // 3) Source and binding changes stale the decision for everyone; nothing resumes.
  await selectProfile(f.store, f.device, f.owner.id)
  const adult = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Family past').id,
  })
  assert.equal(adult.status, 200)
  f.state.playlist = f.playlist(undefined, `${f.providerOrigin}/live.m3u8?token=rotated-live-token`)
  await refreshTv(f.store, true)
  const beat = await f.json(`tv/catchup/session/${adult.body.id}`, 'POST', {})
  assert.equal(beat.status, 409)
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.reason, 'stale')
  let manage = await f.json('manage/tv-catchup')
  assert.equal(manage.body.channels[0].decision.state, 'stale')
  // Re-review after the change; a template change stales it again.
  await f.enable(1)
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.available, true)
  f.state.playlist = f.playlist(
    f.declaration.replace('{duration}', '{duration:60}'),
    `${f.providerOrigin}/live.m3u8?token=rotated-live-token`,
  )
  await refreshTv(f.store, true)
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.reason, 'stale')
  f.state.playlist = f.playlist(undefined, `${f.providerOrigin}/live.m3u8?token=rotated-live-token`)
  await refreshTv(f.store, true)
  assert.equal(
    (await f.json(`tv/catchup/${f.channel}`)).body.status.available,
    true,
    'the exact reviewed binding again',
  )
  // A guide mapping change stales it.
  setGuideMapping(f.store, f.owner, f.channel, {
    mode: 'none',
    reason: 'Fixture: guide removed',
    sourceRevision: tvManagement(f.store, f.owner).sourceRevision,
  })
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.reason, 'stale')
  setGuideMapping(f.store, f.owner, f.channel, {
    mode: 'auto',
    reason: 'Fixture: guide restored',
    sourceRevision: tvManagement(f.store, f.owner).sourceRevision,
  })
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.available, true)
  // A programme selection on the channel: an unselected archive never plays.
  const revision = tvSettings(f.store, f.owner).channels.find((c: any) => c.id === f.channel)!
    .programmeSource!.revision
  f.store.options.iptvProgramSelections = JSON.stringify([
    { channelId: f.channel, sourceRevision: revision, programmeId: 7 },
  ])
  assert.notEqual((await f.json(`tv/catchup/${f.channel}`)).body.status.available, true)
  f.store.options.iptvProgramSelections = undefined
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.available, true)

  // 4) The confirming administrator is demoted: paused, and promotion never resumes it.
  f.archive('Adult past', [6, 7])
  const resumed = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Adult past').id,
  })
  assert.equal(resumed.status, 200)
  f.store.run('UPDATE accounts SET is_admin=0 WHERE id=?', f.owner.accountId)
  assert.equal((await f.json(`tv/catchup/session/${resumed.body.id}`, 'POST', {})).status, 409)
  f.store.run('UPDATE accounts SET is_admin=1 WHERE id=?', f.owner.accountId)
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.reason, 'paused')
  manage = await f.json('manage/tv-catchup')
  assert.equal(manage.body.channels[0].decision.state, 'paused')
  assert.equal(manage.body.channels[0].decision.reason, 'actor')
  // 5) Disable is explicit and idempotent.
  await f.enable(1)
  const decision = (await f.json('manage/tv-catchup')).body.channels[0].decision.id
  assert.equal(
    (await f.json(`manage/tv-catchup/decisions/${decision}/disable`, 'POST', {})).status,
    200,
  )
  assert.equal(
    (await f.json(`manage/tv-catchup/decisions/${decision}/disable`, 'POST', {})).status,
    200,
  )
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.status.reason, 'unreviewed')
  assert.deepEqual(await settled(f), { sessions: 0, slots: 0 })
})

test('the reviewed window expires a lease at its boundary', async (t) => {
  const f = await catchupFixture(t, {
    programmes: (now) =>
      listing(now - 60000, now + 3600000, 'Family now') +
      listing(now - 3592000, now - 3300000, 'Edge past'),
  })
  f.archive('Edge past', [2, 3])
  await f.enable(1)
  const lease = await f.json('tv/catchup/playback', 'POST', {
    channelId: f.channel,
    programmeId: f.programme('Edge past').id,
  })
  assert.equal(lease.status, 200, JSON.stringify(lease.body))
  assert.equal(
    (await f.json(`tv/catchup/session/${lease.body.id}`, 'POST', {})).status,
    200,
    'the unchanged lease is usable before the reviewed boundary',
  )
  const edge = Date.parse(f.programme('Edge past').starts_at) + 3600000
  await wait(() => Date.now() > edge + 50, 'window edge', 15000)
  // Exercise the production sweep deterministically. Its interval may already
  // have run: a collected lease then truthfully says "ended", whereas an
  // uncollected lease can still give the specific window reason. The actual
  // invariant is timely refusal AND release of its tuner, not timer phase.
  liveManager(f.store).sweep()
  assert.deepEqual(await settled(f), { sessions: 0, slots: 0 })
  const beat = await f.json(`tv/catchup/session/${lease.body.id}`, 'POST', {})
  assert.equal(beat.status, 410)
  assert.match(beat.body.error, /This catch-up session has ended/)
  assert.equal((await f.json(`tv/catchup/${f.channel}`)).body.programmes.length, 0)
})
