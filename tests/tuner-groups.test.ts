/**
 * Provider tuner-group budgets (LANTERN_IPTV_TUNER_GROUPS). Production
 * handleRequest/Store/DvrWorker against isolated loopback providers. Assertions
 * stay small: no whole Store, DTO or provider dumps.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tvFixture } from './helpers/tv.ts'
import { handleRequest } from '../src/server/http.ts'
import { digest, Store } from '../src/server/store.ts'
import {
  refreshTv,
  recordingSourceKey,
  recordingConfigurationKey,
  recordingTunerAssignment,
} from '../src/server/tv.ts'
import { liveManager, peekLiveAggregate } from '../src/server/tv-sessions.ts'
import { parseTunerGroups, TUNER_GROUP_LIMITS } from '../src/server/tv-tuner-groups.ts'
import { DvrWorker, scheduleRecording, recordingDetails } from '../src/server/dvr.ts'
import { dvrPlan } from '../src/server/dvr-plan.ts'
import { forecastCaptures, type PlannedCapture } from '../src/lib/dvr-plan.ts'
import { selectProfile } from '../src/server/domain.ts'

const SECRET_HOST = 'private-provider-host.example'
const reasonOf = (raw: string) => {
  const r = parseTunerGroups(raw)
  assert.equal(r.state, 'invalid', raw.slice(0, 80))
  return (r as { reason: string }).reason
}
const group = (over: Record<string, unknown> = {}) => ({
  id: 'main',
  name: 'Main',
  origins: [`https://${SECRET_HOST}`],
  tuners: 2,
  ...over,
})
const wait = async (check: () => boolean | Promise<boolean>, what: string, ms = 10000) => {
  const end = Date.now() + ms
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('the strict parser normalizes canonical origins and rejects malformed input without echoing it', () => {
  for (const absent of [undefined, null, '', '   '])
    assert.equal(parseTunerGroups(absent).state, 'not-configured')
  const ok = parseTunerGroups(
    JSON.stringify([
      group({ origins: ['HTTPS://Private-Provider-Host.example:443/', 'http://10.0.0.5:80'] }),
      group({ id: 'cdn-2', name: 'Second', origins: ['http://[::1]:8080'], tuners: 16 }),
    ]),
  )
  assert.equal(ok.state, 'configured')
  if (ok.state !== 'configured') return
  assert.deepEqual(ok.policy.groups[0].origins, [`https://${SECRET_HOST}`, 'http://10.0.0.5'])
  assert.equal(ok.policy.byOrigin.get('http://[::1]:8080')?.id, 'cdn-2')
  const cases: [string, RegExp][] = [
    ['{not json', /not valid JSON/],
    ['[]', /array of 1 to 16/],
    [JSON.stringify(group()), /array of 1 to 16/],
    [
      JSON.stringify(
        Array.from({ length: 17 }, (_, i) =>
          group({ id: `g${i}`, origins: [`https://h${i}.example`] }),
        ),
      ),
      /array of 1 to 16/,
    ],
    [JSON.stringify(['x']), /group 1 must be an object/],
    [JSON.stringify([{ ...group(), extra: 1 }]), /exactly id, name, origins and tuners/],
    [JSON.stringify([{ id: 'a', name: 'A', origins: [`https://${SECRET_HOST}`] }]), /exactly/],
    [JSON.stringify([group({ id: 'Main' })]), /group 1 id/],
    [JSON.stringify([group({ id: 'a'.repeat(33) })]), /group 1 id/],
    [JSON.stringify([group({ id: '-a' })]), /group 1 id/],
    [
      JSON.stringify([group(), group({ origins: ['https://other.example'] })]),
      /group 2 id duplicates/,
    ],
    [JSON.stringify([group({ name: '' })]), /name must be/],
    [JSON.stringify([group({ name: ' padded ' })]), /name must be/],
    [JSON.stringify([group({ name: 'x'.repeat(81) })]), /name must be/],
    [JSON.stringify([group({ name: 'bad\nname' })]), /name must be/],
    [JSON.stringify([group({ tuners: 0 })]), /tuners must be an integer from 1 to 16/],
    [JSON.stringify([group({ tuners: 17 })]), /tuners must be/],
    [JSON.stringify([group({ tuners: 1.5 })]), /tuners must be/],
    [JSON.stringify([group({ tuners: '2' })]), /tuners must be/],
    [JSON.stringify([group({ origins: [] })]), /origins must list 1 to 16/],
    [
      JSON.stringify([
        group({ origins: Array.from({ length: 17 }, (_, i) => `https://h${i}.example`) }),
      ]),
      /origins must list/,
    ],
    [
      JSON.stringify([group({ origins: [`https://${SECRET_HOST}/live`] })]),
      /group 1 origin 1 must be an exact/,
    ],
    [
      JSON.stringify([group({ origins: [`https://${SECRET_HOST}/?token=secret`] })]),
      /origin 1 must be an exact/,
    ],
    [JSON.stringify([group({ origins: [`https://${SECRET_HOST}#frag`] })]), /must be an exact/],
    [
      JSON.stringify([group({ origins: [`https://user:pass@${SECRET_HOST}`] })]),
      /must be an exact/,
    ],
    [JSON.stringify([group({ origins: [`ftp://${SECRET_HOST}`] })]), /must be an exact/],
    [JSON.stringify([group({ origins: [`${SECRET_HOST}`] })]), /must be an exact/],
    [JSON.stringify([group({ origins: [`https://${SECRET_HOST} `] })]), /must be an exact/],
    [JSON.stringify([group({ origins: [42] })]), /must be an exact/],
    [
      JSON.stringify([
        group({ origins: [`https://${SECRET_HOST}`, `HTTPS://${SECRET_HOST}:443`] }),
      ]),
      /group 1 origin 2 is already assigned/,
    ],
    [
      JSON.stringify([group(), group({ id: 'other', origins: [`https://${SECRET_HOST}:443/`] })]),
      /group 2 origin 1 is already assigned/,
    ],
    [
      JSON.stringify([group({ name: 'x'.repeat(TUNER_GROUP_LIMITS.bytes) })]),
      /exceeds 16384 bytes/,
    ],
  ]
  for (const [raw, expected] of cases) {
    const reason = reasonOf(raw)
    assert.match(reason, expected, raw.slice(0, 80))
    assert.ok(
      !reason.includes(SECRET_HOST) && !reason.includes('secret') && !reason.includes('pass'),
    )
  }
  // Prototype keys cannot be smuggled in.
  assert.equal(
    parseTunerGroups(
      '[{"__proto__":{},"id":"a","name":"A","origins":["https://a.example"],"tuners":1}]',
    ).state,
    'invalid',
  )
})

type Provider = Awaited<ReturnType<typeof provider>>
async function provider(t: TestContext) {
  const state = {
    opens: new Map<string, number>(),
    gates: new Map<string, { gate: Promise<'ok' | 'fail'>; hit: boolean }>(),
    redirectTo: '',
    closed: 0,
  }
  const server = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://provider')
    state.opens.set(u.pathname, (state.opens.get(u.pathname) ?? 0) + 1)
    res.once('close', () => state.closed++)
    const held = state.gates.get(u.pathname)
    if (held) {
      held.hit = true
      if ((await held.gate) === 'fail') {
        res.statusCode = 503
        return res.end()
      }
    }
    const hop = /^\/hop\/(\w+)\.m3u8$/.exec(u.pathname)
    if (hop) {
      res.writeHead(302, { Location: `${state.redirectTo}/c/${hop[1]}.m3u8` })
      return res.end()
    }
    const master = /^\/c\/(\w+)\.m3u8$/.exec(u.pathname)
    if (master) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      return res.end(
        `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nmedia/${master[1]}.m3u8`,
      )
    }
    if (/^\/c\/media\/\w+\.m3u8$/.test(u.pathname)) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      return res.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST')
    }
    res.statusCode = 404
    res.end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((r) => server.close(() => r()))
  })
  const hold = (path: string) => {
    let release!: (mode: 'ok' | 'fail') => void
    const entry = { gate: new Promise<'ok' | 'fail'>((r) => (release = r)), hit: false }
    state.gates.set(path, entry)
    return {
      entry,
      release: (mode: 'ok' | 'fail' = 'ok') => {
        state.gates.delete(path)
        release(mode)
      },
    }
  }
  return { state, hold, port, opens: (path: string) => state.opens.get(path) ?? 0 }
}
/** Two provider groups (A: budget 1, B: budget 2), an unmatched fallback channel, global 3. */
async function groupsFixture(t: TestContext, persistent = false) {
  const f = await tvFixture(t, persistent)
  const a = await provider(t),
    b = await provider(t)
  // One loopback origin per provider, separate from the playlist host.
  const A = `http://127.0.0.1:${a.port}`,
    Bloop = `http://127.0.0.1:${b.port}`
  a.state.redirectTo = Bloop
  f.store.options.iptvGuide = undefined
  f.store.options.iptvTuners = 3
  f.store.options.recordingsRoot = join(f.root, 'archive')
  f.store.options.iptvAllowedOrigins = [A, Bloop]
  const entries: [string, string][] = [
    ['A1', `${A}/c/a1.m3u8?token=provider-secret-a`],
    ['A2', `${A}/c/a2.m3u8`],
    ['B1', `${Bloop}/c/b1.m3u8`],
    ['B2', `${Bloop}/c/b2.m3u8`],
    // Original channel origin is A; the provider redirects the stream to B.
    ['Hop', `${A}/hop/hop.m3u8`],
    ['U1', `${f.origin}/master.m3u8?unmatched`],
  ]
  f.state.playlist =
    '#EXTM3U\n' +
    entries
      .map(([name, url]) => `#EXTINF:-1 tvg-id="${name}" group-title="Provider B",${name}\n${url}`)
      .join('\n')
  const policy = (alpha = 1, beta = 2, extra: Record<string, unknown> = {}) =>
    JSON.stringify([
      { id: 'alpha', name: 'Alpha provider', origins: [A], tuners: alpha, ...extra },
      { id: 'beta', name: 'Beta provider', origins: [Bloop], tuners: beta },
    ])
  f.store.options.iptvTunerGroups = policy()
  await refreshTv(f.store, true)
  const ids = Object.fromEntries(
    f.store
      .all('SELECT id,name FROM tv_channels WHERE present=1 AND sample=0')
      .map((r) => [r.name, r.id]),
  ) as Record<string, string>
  const api = (path: string, method = 'GET', body?: unknown) =>
    handleRequest(f.store, f.request(path, method, body))
  const play = (name: string) => api(`tv/playback/${ids[name]}`, 'POST')
  const status = async () => (await (await api('tv/manage')).json()).tuners
  const used = async () => {
    const s = await status()
    return Object.fromEntries([
      ...s.tunerGroups.groups.map((g: { id: string; used: number }) => [g.id, g.used]),
      ['fallback', s.tunerGroups.fallbackUsed],
      ['total', s.used],
    ])
  }
  return { ...f, a, b, A, B: Bloop, ids, api, play, status, used, policy }
}
const apiPath = (p: string) => p.replace(/^\/api\//, '')
const errorOf = async (r: Response) => ((await r.json()) as { error: string }).error

test('without the setting every live and DVR source binding is byte-for-byte unchanged', async (t) => {
  const f = await groupsFixture(t)
  f.store.options.iptvTunerGroups = undefined
  const o = f.store.options,
    signature = digest(JSON.stringify([o.iptvPlaylist, o.iptvGuide, o.iptvAllowedOrigins])),
    address = `${f.A}/c/a1.m3u8?token=provider-secret-a`
  assert.equal(recordingSourceKey(f.store, f.ids.A1), digest(`${signature}:${address}`))
  const config = digest(`${signature}:${f.ids.A1}:${f.A}`)
  assert.equal(recordingConfigurationKey(f.store, f.ids.A1), config)
  // An unmatched channel under a configured policy keeps the historical binding too.
  f.store.options.iptvTunerGroups = f.policy()
  assert.equal(
    recordingConfigurationKey(f.store, f.ids.U1),
    digest(`${signature}:${f.ids.U1}:${f.origin}`),
  )
  // Grouped channels bind group identity only: budgets and names never change it.
  const grouped = recordingConfigurationKey(f.store, f.ids.A1),
    live = recordingSourceKey(f.store, f.ids.A1)
  assert.notEqual(grouped, config)
  f.store.options.iptvTunerGroups = f.policy(3, 1, { name: 'Renamed provider' })
  assert.equal(recordingConfigurationKey(f.store, f.ids.A1), grouped)
  assert.equal(recordingSourceKey(f.store, f.ids.A1), live)
  // Without groups the global limit alone applies, as before.
  f.store.options.iptvTunerGroups = undefined
  for (const name of ['A1', 'A2', 'B1']) assert.equal((await f.play(name)).status, 200)
  const busy = await f.play('B2')
  assert.equal(busy.status, 409)
  assert.equal(await errorOf(busy), 'All live TV tuners are busy. Stop another channel and retry.')
  const s = await f.status()
  assert.equal(s.tunerGroups.state, 'not-configured')
  assert.ok(s.channels.every((c: { tunerGroup: unknown }) => c.tunerGroup === null))
})

test('two provider groups saturate independently under the global cap; same-channel viewers share', async (t) => {
  const f = await groupsFixture(t)
  const a1 = await f.play('A1')
  assert.equal(a1.status, 200)
  const first = await a1.json()
  // A second viewer of the same channel and source attaches without a new slot.
  assert.equal((await f.play('A1')).status, 200)
  const blocked = await f.play('A2')
  assert.equal(blocked.status, 409)
  const message = await errorOf(blocked)
  assert.match(message, /provider are busy/)
  assert.ok(!message.includes('127.0.0.1') && !message.includes('Alpha'))
  // An implicit stream request is refused before any provider open.
  assert.equal((await f.api(`tv/stream/${f.ids.A2}`)).status, 409)
  assert.equal(f.a.opens('/c/a2.m3u8'), 0)
  // Another group still admits up to its own budget.
  assert.equal((await f.play('B1')).status, 200)
  assert.equal((await f.play('B2')).status, 200)
  assert.deepEqual(await f.used(), { alpha: 1, beta: 2, fallback: 0, total: 3 })
  // The global cap still governs unmatched channels.
  const global = await f.play('U1')
  assert.equal(global.status, 409)
  assert.match(await errorOf(global), /^All live TV tuners are busy/)
  const status = await f.status()
  assert.equal(status.viewers, 4)
  const text = JSON.stringify(status)
  for (const secret of [f.A, f.B, 'provider-secret', '/c/', 'origins'])
    assert.ok(!text.includes(secret), secret)
  assert.deepEqual(
    status.tunerGroups.groups.map((g: { name: string; limit: number }) => [g.name, g.limit]),
    [
      ['Alpha provider', 1],
      ['Beta provider', 2],
    ],
  )
  // Releasing frees both the group and the global slot exactly once.
  const sessions = [...liveManager(f.store).sessions.values()].filter(
    (s) => s.identity.channel === f.ids.A1,
  )
  for (const s of sessions) {
    assert.equal((await f.api(`tv/session/${s.id}`, 'DELETE')).status, 200)
    assert.equal((await f.api(`tv/session/${s.id}`, 'DELETE')).status, 200)
  }
  assert.deepEqual(await f.used(), { alpha: 0, beta: 2, fallback: 0, total: 2 })
  assert.equal((await f.play('A2')).status, 200)
  assert.equal((await f.api(`tv/session/${first.id}`, 'POST')).status, 410)
  assert.equal((await f.play('U1')).status, 409)
})

test('budget and name changes keep admitted slots and keys; lowered budgets only affect new slots', async (t) => {
  const f = await groupsFixture(t)
  const b1 = await (await f.play('B1')).json()
  const b2 = await (await f.play('B2')).json()
  const key = recordingSourceKey(f.store, f.ids.B1)
  f.store.options.iptvTunerGroups = f.policy(1, 1, { name: 'Alpha renamed' })
  assert.equal(recordingSourceKey(f.store, f.ids.B1), key)
  // Existing slots are never preempted, and extra viewers attach without a new slot.
  assert.equal((await f.api(`tv/session/${b1.id}`, 'POST')).status, 200)
  assert.equal((await f.api(`tv/session/${b2.id}`, 'POST')).status, 200)
  assert.equal((await f.play('B1')).status, 200)
  const s = await f.status()
  const beta = s.tunerGroups.groups.find((g: { id: string }) => g.id === 'beta')
  assert.deepEqual([beta.used, beta.limit], [2, 1])
  assert.equal(s.tunerGroups.groups[0].name, 'Alpha renamed')
  // New claims use the current limits: B2 stops, B1 still holds the reduced budget.
  await f.api(`tv/session/${b2.id}`, 'DELETE')
  assert.equal((await f.api(`tv/stream/${f.ids.B2}`)).status, 409)
  assert.equal(f.b.opens('/c/b2.m3u8'), 0)
  assert.equal((await f.play('A1')).status, 200)
})

test('requests cannot choose a group; redirects and resources keep the original channel group', async (t) => {
  const f = await groupsFixture(t)
  const a1 = await (await f.play('A1')).json()
  // Neither query parameters nor a forged session move Hop (origin A) into beta.
  for (const query of ['?group=beta', '?tunerGroup=beta&profile=x', `?session=${a1.id}`]) {
    const r = await f.api(`tv/stream/${f.ids.Hop}${query}`)
    assert.ok([403, 409].includes(r.status), `${query}: ${r.status}`)
  }
  assert.equal(f.a.opens('/hop/hop.m3u8'), 0)
  await f.api(`tv/session/${a1.id}`, 'DELETE')
  // Hop redirects to provider B but is still charged to alpha.
  const manifest = await f.api(`tv/stream/${f.ids.Hop}`)
  assert.equal(manifest.status, 200, await manifest.clone().text())
  assert.equal(f.b.opens('/c/hop.m3u8'), 1)
  assert.deepEqual(await f.used(), { alpha: 1, beta: 0, fallback: 0, total: 1 })
  const child = (await manifest.text()).split('\n').find((l) => l.startsWith('/api/'))!
  assert.match(child, /resource=/)
  const resource = await f.api(apiPath(child))
  assert.equal(resource.status, 200)
  assert.match(await resource.text(), /#EXTM3U/)
  assert.equal(f.b.opens('/c/media/hop.m3u8'), 1)
  assert.deepEqual(await f.used(), { alpha: 1, beta: 0, fallback: 0, total: 1 })
  // A resource token cannot be replayed against another channel or group.
  const forged = apiPath(child).replace(f.ids.Hop, f.ids.B1)
  assert.equal((await f.api(forged)).status, 403)
  // A1 shares alpha with Hop and is refused; beta remains free.
  assert.equal((await f.play('A1')).status, 409)
  assert.equal((await f.play('B1')).status, 200)
})

test('assignment changes revoke stale leases and tokens instead of moving their allocation', async (t) => {
  const f = await groupsFixture(t)
  const opened = await (await f.play('A1')).json()
  const manifest = await f.api(apiPath(opened.streamUrl))
  assert.equal(manifest.status, 200)
  const child = (await manifest.text()).split('\n').find((l) => l.startsWith('/api/'))!
  const b1 = await (await f.play('B1')).json()
  const alphaKey = recordingSourceKey(f.store, f.ids.A1)
  // A's origin moves to beta: a different group identity, so a different source.
  f.store.options.iptvTunerGroups = JSON.stringify([
    { id: 'beta', name: 'Beta provider', origins: [f.B, f.A], tuners: 2 },
  ])
  assert.notEqual(recordingSourceKey(f.store, f.ids.A1), alphaKey)
  const opens = f.a.opens('/c/media/a1.m3u8')
  assert.equal((await f.api(apiPath(child))).status, 403)
  assert.equal(f.a.opens('/c/media/a1.m3u8'), opens)
  assert.ok([403, 409].includes((await f.api(`tv/session/${opened.id}`, 'POST')).status))
  // The stale alpha slot is released, not re-charged to beta; B1 is unaffected.
  assert.deepEqual(await f.used(), { beta: 1, fallback: 0, total: 1 })
  assert.equal((await f.api(`tv/session/${b1.id}`, 'POST')).status, 200)
  // New claims are charged to the current group.
  assert.equal((await f.play('A1')).status, 200)
  assert.deepEqual(await f.used(), { beta: 2, fallback: 0, total: 2 })
  assert.equal((await f.play('A2')).status, 409)
})

test('an invalid setting fails before any provider open and revokes existing sessions safely', async (t) => {
  const f = await groupsFixture(t)
  const opened = await (await f.play('A1')).json()
  await (await f.play('B1')).json()
  const before = [...f.a.state.opens.values(), ...f.b.state.opens.values()].reduce(
    (n, v) => n + v,
    0,
  )
  f.store.options.iptvTunerGroups = `[{"id":"alpha","name":"Alpha","origins":["https://${SECRET_HOST}/path"],"tuners":1}]`
  for (const r of [
    await f.play('A2'),
    await f.api(`tv/stream/${f.ids.A1}`),
    await f.api(apiPath(opened.streamUrl)),
    await f.api(`tv/session/${opened.id}`, 'POST'),
  ]) {
    assert.ok([503, 403].includes(r.status), String(r.status))
    const message = await errorOf(r)
    assert.ok(!message.includes(SECRET_HOST) && !message.includes('/path'))
  }
  assert.equal((await f.play('U1')).status, 503)
  const scheduled = await f.api(`recordings/${f.ids.A1}/schedule`, 'POST', { durationSeconds: 60 })
  assert.equal(scheduled.status, 503)
  assert.equal(
    [...f.a.state.opens.values(), ...f.b.state.opens.values()].reduce((n, v) => n + v, 0),
    before,
  )
  const s = await f.status()
  assert.equal(s.used, 0)
  assert.equal(s.tunerGroups.state, 'invalid')
  assert.match(s.tunerGroups.error, /LANTERN_IPTV_TUNER_GROUPS.*group 1 origin 1/)
  assert.ok(!JSON.stringify(s).includes(SECRET_HOST))
  const plan = dvrPlan(f.store, f.owner)
  assert.deepEqual([plan.complete, plan.reason], [false, 'tuner-groups-invalid'])
  // Correcting the setting restores admission under the original bindings.
  f.store.options.iptvTunerGroups = f.policy()
  assert.equal((await f.play('A1')).status, 200)
})

test('a setting that becomes invalid or reassigns during a delayed provider open is refused and cleaned up', async (t) => {
  const f = await groupsFixture(t)
  await (await f.play('B1')).json()
  for (const change of ['reassign', 'invalid'] as const) {
    f.store.options.iptvTunerGroups = f.policy()
    const held = f.a.hold('/c/a1.m3u8')
    const pending = f.api(`tv/stream/${f.ids.A1}`)
    await wait(() => held.entry.hit, 'provider open')
    // The starting slot counts against its group while the provider responds.
    assert.equal((await f.play('A2')).status, 409)
    const closedBefore = f.a.state.closed
    f.store.options.iptvTunerGroups =
      change === 'invalid'
        ? '{"broken"'
        : JSON.stringify([{ id: 'beta', name: 'Beta provider', origins: [f.B, f.A], tuners: 2 }])
    held.release('ok')
    const response = await pending
    assert.equal(response.status, change === 'invalid' ? 503 : 409, change)
    await wait(() => f.a.state.closed > closedBefore, 'provider response closed')
    // The refused implicit session is swept. A reassignment keeps the unaffected
    // beta slot; an invalid setting revokes every provider slot.
    const s = await f.status()
    if (change === 'invalid') assert.equal(s.used, 0)
    else
      assert.deepEqual(
        [s.used, s.tunerGroups.groups.map((g: { id: string; used: number }) => [g.id, g.used])],
        [1, [['beta', 1]]],
      )
    f.store.options.iptvTunerGroups = f.policy()
    if (change === 'invalid') assert.equal((await f.play('B1')).status, 200)
  }
})

test('live viewers and real DVR captures share group capacity, contend and release exactly once', async (t) => {
  const f = await groupsFixture(t)
  const live = await (await f.play('A1')).json()
  const scheduled = await scheduleRecording(f.store, f.owner, f.ids.A2, { durationSeconds: 120 })
  const worker = new DvrWorker(f.store)
  await worker.tick()
  await worker.settled()
  let saved = recordingDetails(f.store, f.owner, scheduled.id)
  assert.equal(saved.state, 'scheduled')
  assert.match(saved.message ?? '', /provider are busy/)
  assert.equal(f.a.opens('/c/a2.m3u8'), 0)
  // Release the live viewer; the capture now admits and holds alpha while probing.
  await f.api(`tv/session/${live.id}`, 'DELETE')
  f.store.run('UPDATE dvr_recordings SET retry_at=0 WHERE id=?', scheduled.id)
  const held = f.a.hold('/c/a2.m3u8')
  await worker.tick()
  await wait(() => held.entry.hit, 'capture provider open')
  assert.equal((await f.play('A1')).status, 409)
  assert.equal((await f.play('B1')).status, 200)
  // A live viewer of the recorded channel shares the capture's slot.
  const shared = await (await f.play('A2')).json()
  assert.deepEqual(await f.used(), { alpha: 1, beta: 1, fallback: 0, total: 2 })
  await f.api(`tv/session/${shared.id}`, 'DELETE')
  held.release('fail')
  await worker.settled()
  saved = recordingDetails(f.store, f.owner, scheduled.id)
  assert.equal(saved.state, 'failed', saved.message ?? '')
  assert.deepEqual(await f.used(), { alpha: 0, beta: 1, fallback: 0, total: 1 })
  assert.equal((await f.play('A1')).status, 200)
  // Numeric-only changes keep the recording's binding and its events.
  const events = f.store.one(
    'SELECT COUNT(*) n FROM dvr_events WHERE recording_id=?',
    scheduled.id,
  )!.n
  const bound = f.store.one('SELECT source_key FROM dvr_recordings WHERE id=?', scheduled.id)!
  f.store.options.iptvTunerGroups = f.policy(2, 1, { name: 'Alpha relabelled' })
  assert.equal(recordingConfigurationKey(f.store, f.ids.A2), bound.source_key)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM dvr_events WHERE recording_id=?', scheduled.id)!.n,
    events,
  )
})

test('a capture refused by invalid configuration during its probe releases its slot without touching another group', async (t) => {
  const f = await groupsFixture(t)
  const scheduled = await scheduleRecording(f.store, f.owner, f.ids.A1, { durationSeconds: 120 })
  const held = f.a.hold('/c/a1.m3u8')
  const worker = new DvrWorker(f.store)
  await worker.tick()
  await wait(() => held.entry.hit, 'capture provider open')
  assert.deepEqual((await f.used()).alpha, 1)
  f.store.options.iptvTunerGroups = '[1]'
  held.release('ok')
  await worker.settled()
  const saved = recordingDetails(f.store, f.owner, scheduled.id)
  assert.equal(saved.state, 'failed')
  assert.match(saved.message ?? '', /tuner groups are misconfigured/)
  assert.ok(!(saved.message ?? '').includes('127.0.0.1'))
  f.store.options.iptvTunerGroups = f.policy()
  assert.deepEqual(await f.used(), { alpha: 0, beta: 0, fallback: 0, total: 0 })
})

test('closing pipelines keep both capacities until cleanup, then release once', async (t) => {
  const f = await groupsFixture(t)
  const opened = await (await f.play('A1')).json()
  const manager = liveManager(f.store),
    slot = manager.sessions.get(opened.id)!.slot
  // Deterministic stand-in for a native pipeline whose shutdown is in progress.
  let finish!: () => void
  const closing = new Promise<void>((r) => (finish = r))
  slot.transport = { close: () => closing } as unknown as typeof slot.transport
  let pending: Promise<Response> | null = null
  let settled = false
  try {
    await f.api(`tv/session/${opened.id}`, 'DELETE')
    assert.ok(slot.closing)
    assert.equal((await f.play('A2')).status, 409)
    assert.equal((await f.api(`tv/stream/${f.ids.A1}`)).status, 503)
    pending = f.play('A1').then((response) => {
      settled = true
      return response
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(settled, false, 'explicit retunes wait while the closing slot remains charged')
    assert.equal(manager.groupUsed('alpha'), 1)
  } finally {
    // Always finish, so a failed assertion cannot leave cleanup waiting forever.
    finish()
  }
  const reopened = await pending!
  assert.equal(reopened.status, 200)
  const replacement = await reopened.json()
  assert.equal(manager.groupUsed('alpha'), 1)
  await f.api(`tv/session/${replacement.id}`, 'DELETE')
  assert.equal(manager.groupUsed('alpha'), 0)
  assert.equal((await f.play('A2')).status, 200)
  // Store close releases every remaining slot.
  f.store.close()
  assert.equal(manager.slots.size, 0)
})

test('content and profile checks still apply before admission, and metrics stay aggregate', async (t) => {
  const f = await groupsFixture(t)
  const fresh = new Store(':memory:', { demo: false, iptvTunerGroups: f.policy() })
  try {
    assert.equal(peekLiveAggregate(fresh), null)
    // The manager itself refuses any claim while the setting is invalid.
    fresh.options.iptvTunerGroups = '[{}]'
    const identity = { channel: 'c', source: 's', profile: 'p', device: 'd', group: null }
    assert.throws(() => liveManager(fresh).claim(identity, () => {}), { status: 503 })
    assert.equal(liveManager(fresh).slots.size, 0)
  } finally {
    fresh.close()
  }
  await selectProfile(f.store, f.device, f.child.id)
  // Unclassified channels stay unavailable for the restricted profile; no slot is charged.
  assert.equal((await f.play('A1')).status, 404)
  assert.equal((await f.api(`tv/stream/${f.ids.B1}`)).status, 404)
  assert.equal(f.b.opens('/c/b1.m3u8'), 0)
  assert.equal(liveManager(f.store).slots.size, 0)
  assert.equal((await f.api('tv/manage')).status, 403)
  await selectProfile(f.store, f.device, f.owner.id)
  await f.play('A1')
  const aggregate = peekLiveAggregate(f.store)!
  assert.deepEqual(Object.keys(aggregate).sort(), [
    'cacheLimitBytes',
    'cacheReservedBytes',
    'limit',
    'transports',
    'used',
    'videoModes',
    'viewers',
  ])
  assert.deepEqual([aggregate.used, aggregate.limit], [1, 3])
  const metrics = await f.api('manage/metrics')
  assert.equal(metrics.status, 200)
  const text = await metrics.text()
  for (const secret of ['Alpha provider', 'Beta provider', '"alpha"', '"beta"', f.A])
    assert.ok(!text.includes(secret), secret)
  assert.equal(liveManager(f.store).sessions.size, 1)
})

const cap = (
  id: string,
  channelId: string,
  startsAt: number,
  endsAt: number,
  group: string | null,
  priority = 50,
  active = false,
): PlannedCapture => ({
  id,
  channelId,
  startsAt,
  endsAt,
  priority,
  active,
  group,
  sourceKey: 'source',
  createdAt: 0,
})
test('forecasts apply group budgets with sharing, priorities and non-preemption; no groups is identical', () => {
  const budgets = new Map([
    ['alpha', 1],
    ['beta', 2],
  ])
  const rows = [
    cap('a-low', 'a1', 10, 40, 'alpha', 10),
    cap('a-high', 'a2', 10, 30, 'alpha', 90),
    cap('a-shared', 'a2', 15, 25, 'alpha', 0),
    cap('b-one', 'b1', 10, 40, 'beta'),
    cap('b-two', 'b2', 10, 40, 'beta'),
    cap('fallback', 'u1', 10, 40, null),
  ]
  const grouped = new Map(forecastCaptures(rows, 4, 0, budgets).map((r) => [r.id, r]))
  assert.equal(grouped.get('a-high')!.state, 'ready')
  assert.equal(grouped.get('a-shared')!.state, 'ready')
  assert.deepEqual(
    [grouped.get('a-low')!.state, grouped.get('a-low')!.captureStartsAt],
    ['delayed', 30],
  )
  assert.equal(grouped.get('b-one')!.state, 'ready')
  assert.equal(grouped.get('b-two')!.state, 'ready')
  assert.equal(grouped.get('fallback')!.state, 'ready')
  // The global limit still binds across groups.
  const tight = new Map(forecastCaptures(rows, 2, 0, budgets).map((r) => [r.id, r]))
  assert.equal(tight.get('fallback')!.state, 'conflict')
  // An active capture keeps its slot after a budget reduction; a later high priority waits.
  const active = [
    cap('running', 'b1', 0, 30, 'beta', 0, true),
    cap('urgent', 'b2', 5, 20, 'beta', 100),
  ]
  const reduced = forecastCaptures(active, 4, 5, new Map([['beta', 1]]))
  assert.deepEqual(Object.fromEntries(reduced.map((r) => [r.id, r.state])), {
    running: 'capturing',
    urgent: 'conflict',
  })
  // A group absent from the budgets admits nothing.
  assert.equal(forecastCaptures([cap('x', 'c', 0, 10, 'gone')], 4, 0, budgets)[0].state, 'conflict')
  // Without budgets, group fields are ignored and results match the historical simulation.
  const plain = rows.map(({ group: _group, ...r }) => r)
  assert.deepEqual(forecastCaptures(rows, 2, 0), forecastCaptures(plain, 2, 0))
  assert.deepEqual(forecastCaptures(rows, 1, 0), forecastCaptures(plain, 1, 0, undefined))
})

test('the server forecast uses runtime group assignment and is honest about unknown or stale mappings', async (t) => {
  const f = await groupsFixture(t, true)
  const one = await scheduleRecording(f.store, f.owner, f.ids.A1, { durationSeconds: 600 })
  const two = await scheduleRecording(f.store, f.owner, f.ids.A2, { durationSeconds: 600 })
  f.store.run('UPDATE dvr_recordings SET priority=90 WHERE id=?', two.id)
  const plan = dvrPlan(f.store, f.owner)
  assert.deepEqual([plan.complete, plan.tunerGroups, plan.reason], [true, true, undefined])
  const states = Object.fromEntries(plan.items.map((i) => [i.id, i.state]))
  assert.deepEqual([states[two.id], states[one.id]], ['ready', 'conflict'])
  assert.ok(!JSON.stringify(plan).includes(String(f.a.port)))
  // Numeric changes keep bindings and only change the simulation.
  f.store.options.iptvTunerGroups = f.policy(2, 2)
  assert.ok(dvrPlan(f.store, f.owner).items.every((i) => i.state === 'ready'))
  const bound = f.store.one('SELECT source_key FROM dvr_recordings WHERE id=?', one.id)!.source_key
  assert.deepEqual(recordingTunerAssignment(f.store, f.ids.A1, bound), { group: 'alpha' })
  assert.equal(recordingTunerAssignment(f.store, f.ids.A1, 'stale-binding'), null)
  // Without groups the forecast is the historical one (no new fields).
  f.store.options.iptvTunerGroups = undefined
  const historical = dvrPlan(f.store, f.owner)
  assert.deepEqual(
    [historical.complete, 'tunerGroups' in historical, 'reason' in historical],
    [true, false, false],
  )
  // A changed assignment leaves the schedules' group unknown: no promise is made.
  f.store.options.iptvTunerGroups = JSON.stringify([
    { id: 'beta', name: 'Beta provider', origins: [f.B, f.A], tuners: 2 },
  ])
  assert.deepEqual(
    (({ complete, reason, items }) => [complete, reason, items.length])(dvrPlan(f.store, f.owner)),
    [false, 'source-unresolved', 0],
  )
  // After restart the runtime source is not loaded; the plan never fetches a provider.
  f.store.options.iptvTunerGroups = f.policy()
  const reopened = new Store(f.path, { ...f.store.options })
  try {
    const requests = f.state.requests.length,
      opens = f.a.state.opens.size
    const unknown = dvrPlan(reopened, f.owner)
    assert.deepEqual([unknown.complete, unknown.reason], [false, 'source-unresolved'])
    assert.equal(f.state.requests.length, requests)
    assert.equal(f.a.state.opens.size, opens)
    await refreshTv(reopened, true)
    assert.equal(dvrPlan(reopened, f.owner).complete, true)
  } finally {
    reopened.close()
  }
})
