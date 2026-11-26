import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { arrConfiguration } from '../src/server/arr-config.ts'
import { attachAccount, selectProfile } from '../src/server/domain.ts'
import { digest } from '../src/server/store.ts'
import { recordImportHold } from '../src/server/request-import-holds.ts'
import {
  CREDENTIAL,
  ORIGINAL,
  SEERR_INSTANCE,
  SENTINEL,
  seerrRadarr,
  seriesSetupFixture,
  setupFixture,
} from './helpers/arr-setup-fixture.ts'

type F = Awaited<ReturnType<typeof setupFixture>>

const ADD = 'POST /api/v3/series'
const MONITOR = 'PUT /api/v3/episode/monitor'
const SEARCH = 'POST /api/v3/command'

async function stored(f: F) {
  const files = await Promise.all(
    ['', '-wal', '-shm'].map((suffix) =>
      readFile(`${f.dbPath}${suffix}`).catch(() => Buffer.alloc(0)),
    ),
  )
  return Buffer.concat(files).toString('latin1')
}

async function linked(f: F) {
  assert.equal((await f.refresh()).status, 200)
  const link = await f.link()
  assert.equal(link.status, 200, link.text)
  return link
}

test('reading Seerr’s setup keeps no key or credential-bearing address, and the stored setup is read without contacting anyone', async (t) => {
  const f = await setupFixture(t)
  f.seerr.radarr.push(
    seerrRadarr({
      id: 1,
      name: 'Spare',
      hostname: `${CREDENTIAL}:${SENTINEL}@radarr.example`,
      port: 7878,
    }),
  )
  const refreshed = await f.refresh()
  assert.equal(refreshed.status, 200, refreshed.text)
  assert.ok(f.seerrLog.every((l) => !l.path.includes('radarr.example')))
  const servers = refreshed.body.snapshot.servers
  assert.deepEqual(
    servers.map((s: { serverId: number; address: unknown }) => [s.serverId, s.address]),
    [
      [0, { scheme: 'http', host: '127.0.0.1', port: f.radarrPort, basePath: '' }],
      [1, null],
    ],
  )
  assert.match(servers[1].addressProblem, /malformed or carries credentials/)
  const seerrCalls = f.seerrLog.length
  const radarrCalls = f.radarr.calls.length
  const view = await f.status()
  assert.equal(view.status, 200)
  assert.equal(f.seerrLog.length, seerrCalls)
  assert.equal(f.radarr.calls.length, radarrCalls)
  f.seerr.down = true
  const failed = await f.refresh()
  assert.equal(failed.status, 502)
  for (const text of [
    refreshed.text,
    view.text,
    failed.text,
    await stored(f),
    f.diagnostics.join('\n'),
  ]) {
    assert.equal(text.includes(SENTINEL), false)
    assert.equal(text.includes(CREDENTIAL), false)
  }
  assert.equal(f.trapLog.length, 0)
  assert.deepEqual(
    f.seerrLog.map((l) => l.path),
    [
      '/api/v1/settings/public',
      '/api/v1/settings/radarr',
      '/api/v1/settings/sonarr',
      '/api/v1/overrideRule',
      '/api/v1/settings/public',
    ],
  )
})

test('a link needs the administrator’s choice and a consistent target, and names every fact that does not match', async (t) => {
  for (const [name, change, pattern] of [
    ['port', { port: 1 }, /address for this server is not target “radarr”’s address/],
    ['scheme', { useSsl: true }, /address for this server is not target “radarr”’s address/],
    [
      'base path',
      { baseUrl: '/radarr' },
      /address for this server is not target “radarr”’s address/,
    ],
    [
      'profile name',
      { activeProfileName: 'Renamed' },
      /called “Renamed” in Seerr and “Any upgrades” on the target/,
    ],
    [
      'profile',
      { activeProfileId: 9, activeProfileName: 'Missing' },
      /quality profile 9 does not exist on the target/,
    ],
    [
      'root',
      { activeDirectory: '/elsewhere' },
      /default root folder is not a root folder the target reports/,
    ],
    ['tags', { tags: [1, 7] }, /default tags 7 do not exist on the target/],
  ] as const) {
    await t.test(name, async (st) => {
      const f = await setupFixture(st)
      f.seerr.radarr = [seerrRadarr({ port: f.radarrPort, activeDirectory: f.films, ...change })]
      assert.equal((await f.refresh()).status, 200)
      const link = await f.link()
      assert.equal(link.status, 409)
      assert.match(link.body.error, pattern)
      assert.deepEqual((await f.status()).body.links, [])
    })
  }
  await t.test('consistent', async (st) => {
    const f = await setupFixture(st)
    await linked(f)
    const links = (await f.status()).body.links
    assert.equal(links.length, 1)
    assert.equal(links[0].targetId, 'radarr')
    assert.equal(links[0].current, true)
    assert.deepEqual(
      f.radarr.calls.filter((c) => !c.startsWith('GET ')),
      [],
    )
  })
  await t.test('4K server', async (st) => {
    const f = await setupFixture(st)
    f.seerr.radarr = [seerrRadarr({ port: f.radarrPort, activeDirectory: f.films, is4k: true })]
    assert.equal((await f.refresh()).status, 200)
    const link = await f.link()
    assert.equal(link.status, 409)
    assert.match(link.body.error, /no native 4K route/)
  })
})

test('an operator-configured Seerr address links a server Lantern never contacts, and changing it requires linking again', async (t) => {
  const f = await setupFixture(t)
  f.seerr.radarr = [seerrRadarr({ port: f.trapPort, activeDirectory: f.films })]
  assert.equal((await f.refresh()).status, 200)
  const refused = await f.link()
  assert.equal(refused.status, 409)
  assert.match(refused.body.error, /address for this server is not target “radarr”’s address/)
  const targets = JSON.parse(arrConfigurationJson(f))
  targets[0].seerrAddresses = [`http://127.0.0.1:${f.trapPort}/`]
  f.store.close()
  f.reopen(undefined, { arr: { targets: JSON.stringify(targets) } })
  const link = await f.link()
  assert.equal(link.status, 200, link.text)
  const review = await f.review({
    qualityProfileId: 3,
    rootFolderPath: f.films,
    tags: [1],
    audio: ORIGINAL,
  })
  assert.equal(review.status, 200, review.text)
  assert.equal(review.body.review.state, 'pending')
  targets[0].seerrAddresses = [`http://127.0.0.1:${f.trapPort}/other/`]
  f.store.close()
  f.reopen(undefined, { arr: { targets: JSON.stringify(targets) } })
  const confirm = await f.confirm(review.body.review)
  assert.equal(confirm.status, 409)
  assert.match(confirm.body.error, /Link it again/)
  assert.equal(f.trapLog.length, 0)
  assert.deepEqual((await f.call('manage/arr')).body.routes, [])
})

function arrConfigurationJson(f: F) {
  return JSON.stringify(
    arrConfiguration(f.store).targets.map((x) => ({
      id: x.id,
      app: x.app,
      url: x.base.href,
      apiKeyFile: f.keyFile,
    })),
  )
}

test('only a proposal that passes the complete route check is eligible; Seerr’s upgrade-allowing default is refused and the route stays off', async (t) => {
  const f = await setupFixture(t)
  await linked(f)
  const defaults = await f.review()
  assert.equal(defaults.status, 200, defaults.text)
  const review = defaults.body.review
  assert.equal(review.state, 'refused')
  assert.equal(review.digest, null)
  assert.match(review.refusal, /allows upgrades/)
  assert.deepEqual(
    review.options
      .filter((o: { kind: string }) => o.kind === 'qualityProfile')
      .map((o: { label: string; eligible: boolean }) => [o.label, o.eligible]),
    [
      ['HD-1080p', true],
      ['Any upgrades', false],
      ['Original required', true],
    ],
  )
  const audio = await f.review({
    qualityProfileId: 3,
    rootFolderPath: f.films,
    tags: [1],
    audio: ORIGINAL,
  })
  const options = audio.body.review.options.filter(
    (o: { kind: string }) => o.kind === 'qualityProfile',
  )
  assert.deepEqual(
    options.map((o: { label: string; eligible: boolean }) => [o.label, o.eligible]),
    [
      ['HD-1080p', false],
      ['Any upgrades', false],
      ['Original required', true],
    ],
  )
  assert.match(options[0].reason, /can accept releases without custom format “Original audio”/)
  assert.equal(audio.body.review.state, 'pending')
  assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  assert.deepEqual(
    f.radarr.calls.filter((c) => !c.startsWith('GET ')),
    [],
  )
})

test('confirming a route from Seerr’s setup reads Seerr again, refuses changes and works afterwards with Seerr off', async (t) => {
  await t.test(
    'confirmed with the pinned digest, then used with Seerr switched off',
    async (st) => {
      const f = await setupFixture(st)
      await linked(f)
      const review = (
        await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
      ).body.review
      const reads = f.seerrLog.length
      const confirmed = await f.confirm(review)
      assert.equal(confirmed.status, 200, confirmed.text)
      assert.ok(f.seerrLog.length > reads)
      const route = (await f.call('manage/arr')).body.routes[0]
      const raw = await f.call('manage/arr/routes/review', 'POST', {
        translation: review.translation,
      })
      assert.equal(route.translationDigest, raw.body.review.digest)
      assert.notEqual(review.digest, raw.body.review.digest)
      assert.equal((await f.status()).body.reviews[0].state, 'confirmed')
      f.store.close()
      f.reopen(undefined, { seerrMigration: undefined })
      f.seerr.down = true
      const before = f.seerrLog.length
      f.approve('sintel')
      f.automation()
      await f.drive(6)
      assert.deepEqual(f.mutatingCalls(), ['POST /api/v3/movie'])
      assert.equal(f.seerrLog.length, before)
    },
  )
  await t.test('Seerr unreachable', async (st) => {
    const f = await setupFixture(st)
    await linked(f)
    const review = (
      await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
    ).body.review
    f.seerr.down = true
    const refused = await f.confirm(review)
    assert.equal(refused.status, 409)
    assert.match(refused.body.error, /Seerr could not be read/)
    assert.equal(refused.text.includes(SENTINEL), false)
    assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  })
  await t.test('Seerr’s setup changed', async (st) => {
    const f = await setupFixture(st)
    await linked(f)
    const review = (
      await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
    ).body.review
    f.seerr.radarr[0].preventSearch = true
    const refused = await f.confirm(review)
    assert.equal(refused.status, 409)
    assert.match(refused.body.error, /Seerr’s setup changed/)
    assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  })
  await t.test('Radarr changed', async (st) => {
    const f = await setupFixture(st)
    await linked(f)
    const review = (
      await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
    ).body.review
    f.radarr.tags.push({ id: 2, label: 'other' })
    const refused = await f.confirm(review)
    assert.equal(refused.status, 409)
    assert.match(refused.body.error, /changed since it was reviewed from Seerr’s setup/)
  })
  await t.test('Seerr switched off before confirming', async (st) => {
    const f = await setupFixture(st)
    await linked(f)
    const review = (
      await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
    ).body.review
    f.store.close()
    f.reopen(undefined, { seerrMigration: undefined })
    const refused = await f.confirm(review)
    assert.equal(refused.status, 409)
    assert.match(refused.body.error, /Seerr is not connected/)
  })
  await t.test('Seerr import configuration changed before confirming', async (st) => {
    const f = await setupFixture(st)
    await linked(f)
    const review = (
      await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
    ).body.review
    f.store.close()
    f.reopen(undefined, {
      seerrMigration: { ...f.seerrOptions.seerrMigration, url: `http://localhost:${f.seerrPort}/` },
    })
    const reads = f.seerrLog.length
    const refused = await f.confirm(review)
    assert.equal(refused.status, 409)
    assert.match(refused.body.error, /Seerr import configuration changed/)
    assert.equal(f.seerrLog.length, reads)
    assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  })
  await t.test(
    'Seerr import configuration changed while Seerr was read, checked inside the enabling transaction',
    async (st) => {
      const f = await setupFixture(st)
      await linked(f)
      const review = (
        await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
      ).body.review
      f.seerr.onRequest = (path) => {
        if (path !== '/api/v1/overrideRule') return
        ;(f.store.options as { seerrMigration?: unknown }).seerrMigration = {
          ...f.seerrOptions.seerrMigration,
          url: `http://localhost:${f.seerrPort}/`,
        }
      }
      const refused = await f.confirm(review)
      assert.equal(refused.status, 409)
      assert.match(refused.body.error, /Seerr import configuration changed/)
      assert.deepEqual((await f.call('manage/arr')).body.routes, [])
      assert.equal(
        f.store.one('SELECT state FROM arr_setup_reviews WHERE digest=?', review.digest)!.state,
        'pending',
      )
    },
  )
})

test('with the Seerr import removed, the stored setup stays visible as stored, source actions are refused and enabled routes keep working', async (t) => {
  const f = await setupFixture(t)
  await linked(f)
  const review = (
    await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
  ).body.review
  assert.equal((await f.confirm(review)).status, 200)
  const before = (await f.status()).body
  f.store.close()
  f.reopen(undefined, { seerrMigration: undefined })
  const reads = f.seerrLog.length
  const stored = (await f.status()).body
  assert.deepEqual(stored.configuration, { state: 'off' })
  assert.deepEqual(stored.source, { instance: SEERR_INSTANCE, state: 'stored' })
  assert.deepEqual(stored.snapshot, before.snapshot)
  assert.deepEqual(stored.links, before.links)
  assert.deepEqual(stored.reviews, before.reviews)
  assert.equal(stored.reviews[0].state, 'confirmed')
  for (const [path, body] of [
    ['manage/arr/setup/refresh', {}],
    [
      'manage/arr/setup/link',
      { app: 'radarr', serverId: 0, targetId: 'radarr', snapshotSha: stored.snapshot.sha },
    ],
    ['manage/arr/setup/unlink', { app: 'radarr', serverId: 0 }],
    ['manage/arr/setup/review', { app: 'radarr', serverId: 0 }],
  ] as const) {
    const refused = await f.call(path, 'POST', body)
    assert.equal(refused.status, 409, path)
    assert.match(refused.body.error, /Connect the Seerr import/)
  }
  assert.equal(f.seerrLog.length, reads)
  assert.deepEqual((await f.status()).body.links, before.links)
  assert.equal((await f.call('manage/arr')).body.routes.length, 1)
  const off = await f.call('manage/arr/routes/movie/standard/disable', 'POST', {})
  assert.equal(off.status, 200, off.text)
  assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  assert.equal(f.seerrLog.length, reads)
})

test('a restore marks a pending check from Seerr’s setup stale; it is never confirmed without a new check', async (t) => {
  const f = await setupFixture(t)
  await linked(f)
  const review = (
    await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
  ).body.review
  const backup = join(f.root, 'backup')
  await createBackup({ database: f.dbPath, destination: backup })
  const restored = join(f.root, 'restored')
  await restoreBackup({ source: backup, destination: restored })
  f.store.close()
  f.reopen(join(restored, 'lantern.sqlite'))
  f.store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    digest(f.ownerRaw),
    Date.now() + 86400000,
  )
  attachAccount(f.store, digest(f.ownerRaw), f.ownerAccount)
  await selectProfile(f.store, digest(f.ownerRaw), f.owner)
  const status = await f.status()
  assert.equal(status.status, 200, status.text)
  assert.equal(status.body.reviews[0].state, 'stale')
  const refused = await f.confirm(review)
  assert.equal(refused.status, 409)
  assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  assert.deepEqual(
    f.radarr.calls.filter((c) => !c.startsWith('GET ')),
    [],
  )
})

test('routes reviewed directly keep their behaviour and never contact Seerr, with or without the Seerr import', async (t) => {
  for (const seerr of [true, false]) {
    await t.test(seerr ? 'Seerr configured' : 'Seerr absent', async (st) => {
      const f = await setupFixture(st, { seerr })
      const enabled = await f.enableRoute()
      assert.equal(enabled.status, 200, enabled.text)
      const wrong = await f.call('manage/arr/routes/confirm', 'POST', {
        translation: f.translation(),
        digest: '0'.repeat(32),
        acknowledge: true,
      })
      assert.equal(wrong.status, 409)
      assert.equal(
        wrong.body.error,
        'Radarr or this route changed since it was reviewed. Review the route again.',
      )
      assert.equal(f.seerrLog.length, 0)
      const status = await f.status()
      assert.equal(status.status, 200)
      assert.equal(status.body.configuration.state, seerr ? 'ready' : 'off')
    })
  }
})

test('reusing Seerr’s defaults leaves imported requests held and reports per-request choices as unknown', async (t) => {
  const f = await setupFixture(t)
  const interestId = f.approve('sintel')
  recordImportHold(f.store, {
    interestId,
    instanceId: SEERR_INSTANCE,
    migrationId: 'm1',
    quality: 'standard',
    sourceStatuses: ['approved'],
    now: Date.now(),
  })
  const before = f.store.all('SELECT * FROM request_import_holds').map((r) => ({ ...r }))
  await linked(f)
  const review = (
    await f.review({ qualityProfileId: 3, rootFolderPath: f.films, tags: [1], audio: ORIGINAL })
  ).body.review
  assert.equal((await f.confirm(review)).status, 200)
  assert.deepEqual(
    f.store.all('SELECT * FROM request_import_holds').map((r) => ({ ...r })),
    before,
  )
  const status = (await f.status()).body
  assert.equal(status.heldRequests, 1)
  assert.ok(
    status.disclosures.some((d: { code: string }) => d.code === 'request-overrides-unknown'),
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM arr_submissions')!.n, 0)
})

test('only unrestricted administrators can read or change the setup', async (t) => {
  const f = await setupFixture(t)
  for (const [path, method] of [
    ['manage/arr/setup', 'GET'],
    ['manage/arr/setup/refresh', 'POST'],
    ['manage/arr/setup/review', 'POST'],
  ] as const) {
    const body = path.endsWith('refresh') ? {} : { app: 'radarr', serverId: 0 }
    const response = await f.call(path, method, method === 'POST' ? body : undefined, 'sofia')
    assert.equal(response.status, 403, `${path} ${response.text}`)
  }
  const owner = await f.status()
  assert.equal(owner.status, 200)
  assert.equal(owner.headers.get('cache-control'), 'private, no-store')
  assert.equal(f.seerrLog.length, 0)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM sqlite_master WHERE name LIKE 'arr_setup_%'")!.n,
    0,
  )
})

test('Seerr’s 4K servers, override rules and per-person tags are disclosed as not represented', async (t) => {
  const f = await setupFixture(t)
  f.seerr.radarr.push(
    seerrRadarr({
      id: 1,
      name: 'Radarr 4K',
      is4k: true,
      isDefault: false,
      port: f.radarrPort,
      tagRequests: true,
    }),
  )
  f.seerr.overrideRules = [
    { id: 4, radarrServiceId: 0, genre: '16', profileId: 1, rootFolder: f.films, tags: '1' },
    { id: 5, radarrServiceId: 0, keywords: '9', tags: '' },
    { id: 6, radarrServiceId: 0, language: 'fr', tags: null },
    { id: 7, radarrServiceId: 0, users: '2', tags: ' 3 , 4 ' },
    { id: 8, radarrServiceId: 0, genre: '18', tags: '2,,5,' },
    { id: 9, radarrServiceId: 0, genre: '18' },
  ]
  const status = (await f.refresh()).body
  assert.deepEqual(
    status.snapshot.overrideRules.map((r: { id: number; tags: number[] }) => [r.id, r.tags]),
    [
      [4, [1]],
      [5, []],
      [6, []],
      [7, [3, 4]],
      [8, [2, 5]],
      [9, []],
    ],
  )
  const codes = [...new Set(status.disclosures.map((d: { code: string }) => d.code))].sort()
  assert.deepEqual(codes, [
    '4k-not-represented',
    'override-rule-not-represented',
    'request-overrides-unknown',
    'request-tags-not-created',
  ])
  const kept = status.snapshot.sha
  f.seerr.overrideRules = [{ id: 10, radarrServiceId: 0, tags: '1;2' }]
  const malformed = await f.refresh()
  assert.equal(malformed.status, 502)
  assert.equal((await f.status()).body.snapshot.sha, kept)
  f.seerr.overrideRules = null
  const unread = (await f.refresh()).body
  assert.ok(unread.disclosures.some((d: { code: string }) => d.code === 'override-rules-unread'))
})

test('a standard Sonarr server is linked, refused with its upgrade-allowing default, confirmed from a reviewed choice and then used with Seerr off', async (t) => {
  const f = await seriesSetupFixture(t)
  assert.equal((await f.setup.refresh()).status, 200)
  const linked = await f.setup.link(0, 'sonarr', 'sonarr')
  assert.equal(linked.status, 200, linked.text)
  const defaults = (await f.setup.review(undefined, 0, 'sonarr')).body.review
  assert.equal(defaults.state, 'refused')
  assert.match(defaults.refusal, /allows upgrades/)
  assert.deepEqual(defaults.translation, {
    targetId: 'sonarr',
    kind: 'series',
    tier: 'standard',
    qualityProfileId: 2,
    rootFolderPath: f.sonarrRoot,
    tags: [1],
    seasonFolder: true,
    searchMissing: true,
    audio: {},
  })
  assert.deepEqual(
    defaults.options
      .filter((o: { kind: string }) => o.kind === 'qualityProfile')
      .map((o: { label: string; eligible: boolean }) => [o.label, o.eligible]),
    [
      ['HD-1080p', true],
      ['Any upgrades', false],
      ['Original required', true],
    ],
  )
  const review = (
    await f.setup.review(
      { qualityProfileId: 3, rootFolderPath: f.sonarrRoot, tags: [1], audio: ORIGINAL },
      0,
      'sonarr',
    )
  ).body.review
  assert.equal(review.state, 'pending')
  const confirmed = await f.setup.confirm(review)
  assert.equal(confirmed.status, 200, confirmed.text)
  const raw = await f.call('manage/arr/routes/review', 'POST', { translation: f.translation() })
  assert.equal(
    (await f.call('manage/arr')).body.series.routes[0].translationDigest,
    raw.body.review.digest,
  )
  assert.equal(f.trapLog.length, 0)
  f.store.close()
  f.reopen(undefined, { seerrMigration: undefined })
  f.seerr.down = true
  const reads = f.seerrLog.length
  f.seedSeries()
  f.approveSeasons('pioneers', [1])
  f.automation()
  await f.drive(8)
  assert.deepEqual(f.writes(), [ADD, MONITOR, SEARCH])
  assert.deepEqual(f.mutatingCalls(), [])
  assert.equal(f.seerrLog.length, reads)
  const all = [await stored(f as unknown as F), f.diagnostics.join('\n')]
  for (const text of all) assert.equal(text.includes(SENTINEL), false)
})

test('Sonarr and Radarr servers are never linked across apps, and a Sonarr check is refused when Sonarr or Seerr changed', async (t) => {
  await t.test('across apps', async (st) => {
    const f = await seriesSetupFixture(st)
    assert.equal((await f.setup.refresh()).status, 200)
    const series = await f.setup.link(0, 'radarr', 'sonarr')
    assert.equal(series.status, 409)
    assert.match(series.body.error, /is a Sonarr server and target “radarr” is not/)
    const movie = await f.setup.link(0, 'sonarr', 'radarr')
    assert.equal(movie.status, 409)
    assert.match(movie.body.error, /is a Radarr server and target “sonarr” is not/)
    assert.deepEqual((await f.setup.status()).body.links, [])
  })
  for (const [name, change, pattern] of [
    [
      'Sonarr changed',
      (f: Awaited<ReturnType<typeof seriesSetupFixture>>) => {
        f.sonarr.tags.push({ id: 2, label: 'other' })
      },
      /changed since it was reviewed from Seerr’s setup/,
    ],
    [
      'Seerr’s Sonarr setup changed',
      (f: Awaited<ReturnType<typeof seriesSetupFixture>>) => {
        f.seerr.sonarr[0].enableSeasonFolders = false
      },
      /Seerr’s setup changed/,
    ],
  ] as const) {
    await t.test(name, async (st) => {
      const f = await seriesSetupFixture(st)
      assert.equal((await f.setup.refresh()).status, 200)
      assert.equal((await f.setup.link(0, 'sonarr', 'sonarr')).status, 200)
      const review = (
        await f.setup.review(
          { qualityProfileId: 3, rootFolderPath: f.sonarrRoot, tags: [1], audio: ORIGINAL },
          0,
          'sonarr',
        )
      ).body.review
      change(f)
      const refused = await f.setup.confirm(review)
      assert.equal(refused.status, 409)
      assert.match(refused.body.error, pattern)
      assert.equal((await f.call('manage/arr')).body.series.routes.length, 0)
      assert.deepEqual(f.writes(), [])
    })
  }
})

test('Seerr defaults with more tags than a route can carry are refused, and no option is labelled eligible', async (t) => {
  const f = await setupFixture(t)
  const tags = Array.from({ length: 21 }, (_, i) => i + 1)
  for (const id of tags.slice(1)) f.radarr.tags.push({ id, label: `tag-${id}` })
  f.seerr.radarr = [
    seerrRadarr({
      port: f.radarrPort,
      activeDirectory: f.films,
      activeProfileId: 1,
      activeProfileName: 'HD-1080p',
      tags,
    }),
  ]
  await linked(f)
  const review = await f.review()
  assert.equal(review.status, 200, review.text)
  assert.equal(review.body.review.state, 'refused')
  assert.equal(review.body.review.digest, null)
  assert.equal(
    review.body.review.refusal,
    'This proposal has 21 tags, and a route can carry at most 20. Reduce the default tags for this server in Seerr, or review a route directly.',
  )
  assert.deepEqual(
    review.body.review.options.map((o: { eligible: boolean; reason: string }) => [
      o.eligible,
      o.reason,
    ]),
    review.body.review.options.map(() => [false, review.body.review.refusal]),
  )
  assert.deepEqual((await f.call('manage/arr')).body.routes, [])
  assert.deepEqual(f.mutatingCalls(), [])
})
