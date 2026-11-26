import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digest } from '../src/server/store.ts'
import { allowHeldRequest } from '../src/server/request-import-holds.ts'
import type { StoredRouteFact } from '../src/server/seerr-migration-source.ts'
import type { SeerrRouteDisclosure, SeerrRouteOrigin } from '../src/lib/seerr-migration.ts'
import { seerrFixture } from './helpers/seerr-migration.ts'
import {
  RECORDED,
  allow,
  allowedAt,
  confirm,
  duneTitle,
  heldItem,
  importAll,
  interestOf,
  profileOf,
  reviewed,
  route,
} from './helpers/seerr-request-routes.ts'

const READABLE =
  'Seerr’s request record has route details for this request (shown above). Lantern will look using its own settings, not those details.'
const UNREADABLE =
  'Some of Seerr’s route details for this request could not be read, so they can’t be shown. Lantern will look using its own settings.'
const MIXED =
  'Seerr’s request record has route details for this request (shown above), and some could not be read. Lantern will look using its own settings, not those details.'
const CHANGED = 'Seerr’s route details for this request changed. Review them again.'

type Reader = {
  ROUTE_VERSION: number
  routeStateOf: (facts: StoredRouteFact[]) => string
  sourceRoute: (
    raw: unknown,
    kind: 'movie' | 'series',
  ) => { canonical: string; digest: string; state: string }
}
type Texts = {
  ROUTE_NOTE_TEXT: string
  routeOriginText: (origin: SeerrRouteOrigin) => string
  routeAcknowledgementLabel: (disclosure: SeerrRouteDisclosure) => string
}

const reader = async () =>
  (await import('../src/server/seerr-migration-source.ts')) as unknown as Reader
const texts = async () => (await import('../src/lib/seerr-migration.ts')) as unknown as Texts

const facts = (canonical: string) =>
  (JSON.parse(canonical) as { fields: Record<string, StoredRouteFact> }).fields

test('the route reader keeps values, explicit no-choice and missing keys apart for films and series', async () => {
  const { ROUTE_VERSION, sourceRoute } = await reader()
  const film = sourceRoute(
    { serverId: 0, profileId: 4, rootFolder: '/movies', languageProfileId: 9, tags: [1, 2] },
    'movie',
  )
  assert.equal(
    film.canonical,
    JSON.stringify({
      v: 1,
      kind: 'movie',
      fields: {
        serverId: { f: 'value', v: 0 },
        profileId: { f: 'value', v: 4 },
        rootFolder: { f: 'value', v: '/movies' },
        languageProfileId: { f: 'not-applicable' },
        tags: { f: 'value', v: [1, 2] },
      },
    }),
  )
  assert.equal(film.digest, digest(film.canonical))
  assert.equal(film.state, 'recorded')
  const series = sourceRoute(
    { serverId: null, profileId: null, rootFolder: null, languageProfileId: null, tags: null },
    'series',
  )
  assert.deepEqual(facts(series.canonical), {
    serverId: { f: 'unset' },
    profileId: { f: 'unset' },
    rootFolder: { f: 'unset' },
    languageProfileId: { f: 'unset' },
    tags: { f: 'unset' },
  })
  assert.equal(series.state, 'no-choice')
  const missing = sourceRoute({ serverId: null }, 'series')
  assert.deepEqual(facts(missing.canonical), {
    serverId: { f: 'unset' },
    profileId: { f: 'absent' },
    rootFolder: { f: 'absent' },
    languageProfileId: { f: 'absent' },
    tags: { f: 'absent' },
  })
  assert.equal(missing.state, 'incomplete')
  assert.equal(ROUTE_VERSION, 1)
})

test('the route reader keeps nothing of an unreadable field', async () => {
  const { sourceRoute } = await reader()
  const cases: [string, Record<string, unknown>, string][] = [
    ['text id', { serverId: '2' }, 'serverId'],
    ['negative id', { serverId: -1 }, 'serverId'],
    ['too large id', { profileId: 2147483648 }, 'profileId'],
    ['zero profile', { profileId: 0 }, 'profileId'],
    ['fractional id', { profileId: 1.5 }, 'profileId'],
    ['empty folder', { rootFolder: '' }, 'rootFolder'],
    ['control character', { rootFolder: '/movies\u0000/x' }, 'rootFolder'],
    ['long folder', { rootFolder: `/${'a'.repeat(1024)}` }, 'rootFolder'],
    ['fractional tag', { tags: [1.5] }, 'tags'],
    ['text tags', { tags: '1,2' }, 'tags'],
    ['too many tags', { tags: Array.from({ length: 101 }, (_, i) => i) }, 'tags'],
  ]
  for (const [name, raw, field] of cases) {
    const read = sourceRoute(raw, 'movie')
    assert.equal(Object.hasOwn(facts(read.canonical)[field], 'v'), false)
    assert.deepEqual(facts(read.canonical)[field], { f: 'unreadable' }, name)
    assert.equal(read.state, 'malformed', name)
    for (const value of Object.values(raw))
      if (typeof value === 'string' && value.length > 1)
        assert.equal(read.canonical.includes(value), false, name)
  }
})

test('an empty tag list is the record’s no-tags value and server id zero is a value', async () => {
  const { sourceRoute } = await reader()
  const read = sourceRoute({ serverId: 0, tags: [] }, 'movie')
  assert.deepEqual(facts(read.canonical).serverId, { f: 'value', v: 0 })
  assert.equal(facts(read.canonical).tags.f, 'value')
  assert.deepEqual(facts(read.canonical).tags, { f: 'value', v: [] })
  assert.equal(read.state, 'recorded')
})

test('a film’s language profile is not applicable whatever Seerr sends', async () => {
  const { sourceRoute } = await reader()
  for (const value of [3, null, 'x', undefined]) {
    const raw: Record<string, unknown> = { serverId: null }
    if (value !== undefined) raw.languageProfileId = value
    assert.deepEqual(facts(sourceRoute(raw, 'movie').canonical).languageProfileId, {
      f: 'not-applicable',
    })
  }
})

test('the origin state follows unreadable, then value, then missing, then no choice', async () => {
  const { routeStateOf } = await reader()
  const value: StoredRouteFact = { f: 'value', v: 1 }
  assert.equal(routeStateOf([{ f: 'unreadable' }, value, { f: 'absent' }]), 'malformed')
  assert.equal(routeStateOf([value, { f: 'absent' }, { f: 'unset' }]), 'recorded')
  assert.equal(routeStateOf([{ f: 'absent' }, { f: 'unset' }]), 'incomplete')
  assert.equal(routeStateOf([{ f: 'unset' }, { f: 'unset' }]), 'no-choice')
})

test('the route reader never keeps Seerr’s current names or media service ids', async () => {
  const { sourceRoute } = await reader()
  const read = sourceRoute(
    {
      serverId: 1,
      profileName: 'HD-1080p',
      isAutoRequest: true,
      media: { serviceId: 5, externalServiceId: 77 },
    },
    'movie',
  )
  for (const text of ['HD-1080p', 'profileName', 'isAutoRequest', 'serviceId', '77'])
    assert.equal(read.canonical.includes(text), false, text)
})

test('a hold brought across before route details were kept shows them as not recorded and needs no acknowledgement', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  f.store.run(
    "UPDATE seerr_request_imports SET route=NULL,route_state=NULL,route_version=NULL,route_digest=NULL WHERE source_request_id='15'",
  )
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const held = await heldItem(f, dune.id)
  assert.deepEqual(held.seerrRoutes, {
    origins: [
      {
        instanceId: f.seerr.instance,
        sourceRequestId: '15',
        asOf: held.seerrRoutes.origins[0].asOf,
        state: 'not-recorded',
        version: null,
        fields: null,
      },
    ],
    acknowledgement: { required: false, digest: null },
  })
  assert.equal((await allow(f, dune.id, {})).status, 200)
})

test('the review digest lists only the requests that carry route details', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  const digestNow = async () => (await f.call(`${f.base}/migrations/${view.id}`)).body.digest
  const all = await digestNow()
  f.store.run(
    "UPDATE seerr_migration_requests SET route=NULL,route_digest=NULL WHERE migration_id=? AND source_request_id='15'",
    view.id,
  )
  const one = await digestNow()
  f.store.run(
    'UPDATE seerr_migration_requests SET route=NULL,route_digest=NULL WHERE migration_id=?',
    view.id,
  )
  const none = await digestNow()
  assert.equal(new Set([all, one, none]).size, 3)
})

test('an applied import stores the reviewed route bytes', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  const view = await reviewed(f)
  const reviewedRow = f.store.one(
    "SELECT route,route_digest FROM seerr_migration_requests WHERE migration_id=? AND source_request_id='15'",
    view.id,
  )!
  await confirm(f, view)
  await f.drive(view.id)
  const imported = f.store.one(
    "SELECT route,route_state,route_version,route_digest FROM seerr_request_imports WHERE source_request_id='15'",
  )!
  assert.deepEqual(
    { ...imported },
    {
      route: reviewedRow.route,
      route_state: 'recorded',
      route_version: 1,
      route_digest: reviewedRow.route_digest,
    },
  )
})

test('the review and the report count requests by route state and explain them', async (t) => {
  const f = await seerrFixture(t)
  const { ROUTE_NOTE_TEXT } = await texts()
  route(f, 15, RECORDED)
  route(f, 14, { serverId: 'x' })
  f.seerr.requests.find((r) => r.id === 20)!.omitRoute = ['tags']
  const view = await reviewed(f)
  const read = Number(
    f.store.one(
      "SELECT COUNT(*) n FROM seerr_migration_requests WHERE migration_id=? AND data<>'null'",
      view.id,
    )!.n,
  )
  assert.deepEqual(view.routeSummary, {
    recorded: 1,
    malformed: 1,
    incomplete: 1,
    noChoice: read - 3,
    notRecorded: 0,
  })
  await confirm(f, view)
  await f.drive(view.id)
  const report = (await f.call(`${f.base}/migrations/${view.id}/report`)).body
  const states = f.store
    .all(
      "SELECT route_state FROM seerr_request_imports WHERE migration_id=? AND outcome='imported'",
      view.id,
    )
    .map((r) => r.route_state)
  const count = (state: string) => states.filter((s) => s === state).length
  assert.deepEqual(report.routeSummary, {
    recorded: count('recorded'),
    malformed: count('malformed'),
    incomplete: count('incomplete'),
    noChoice: count('no-choice'),
    notRecorded: 0,
  })
  assert.ok(report.limits.includes(ROUTE_NOTE_TEXT))
})

test('a request read without route details still applies when only its route changes', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  f.store.run(
    "UPDATE seerr_migration_requests SET route=NULL,route_digest=NULL WHERE migration_id=? AND source_request_id='15'",
    view.id,
  )
  const legacy = (await f.call(`${f.base}/migrations/${view.id}`)).body
  route(f, 15, RECORDED)
  await confirm(f, legacy)
  await f.drive(view.id)
  const outcome = f.store.one(
    "SELECT outcome FROM seerr_migration_requests WHERE migration_id=? AND source_request_id='15'",
    view.id,
  )!.outcome
  assert.equal(outcome, 'imported')
  assert.equal(
    f.store.one("SELECT route FROM seerr_request_imports WHERE source_request_id='15'")!.route,
    null,
  )
})

test('a hold lists one route entry per Seerr request, without combining requests that disagree', async (t) => {
  const f = await seerrFixture(t)
  route(f, 11, { serverId: 1, rootFolder: '/films-a' })
  route(f, 12, { serverId: 4, rootFolder: '/films-4k' })
  await importAll(f)
  const arrival = interestOf(f, f.owner, f.titles.arrival)
  const held = await heldItem(f, arrival.id)
  assert.equal(held.seerrRoutes.origins.length, 2)
  assert.deepEqual(
    held.seerrRoutes.origins.map((o: SeerrRouteOrigin) => [
      o.sourceRequestId,
      o.state,
      o.fields!.serverId,
      o.fields!.rootFolder,
    ]),
    [
      ['11', 'recorded', { fact: 'value', value: 1 }, { fact: 'value', value: '/films-a' }],
      ['12', 'recorded', { fact: 'value', value: 4 }, { fact: 'value', value: '/films-4k' }],
    ],
  )
  assert.equal(held.seerrRoutes.acknowledgement.required, true)
  assert.match(held.seerrRoutes.acknowledgement.digest, /^[a-f0-9]{64}$/)
})

test('acknowledgement is required only for recorded or unreadable Seerr routes', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, { serverId: 'bad' })
  f.seerr.requests.find((r) => r.id === 22)!.omitRoute = ['tags']
  await importAll(f)
  const dune = await heldItem(f, interestOf(f, f.sofia, duneTitle(f)).id)
  assert.equal(dune.seerrRoutes.origins[0].state, 'malformed')
  assert.equal(dune.seerrRoutes.acknowledgement.required, true)
  const blade = await heldItem(f, interestOf(f, f.sofia, f.titles.blade).id)
  assert.equal(blade.seerrRoutes.origins[0].state, 'incomplete')
  assert.equal(blade.seerrRoutes.acknowledgement.required, false)
  assert.equal(blade.seerrRoutes.acknowledgement.digest, null)
  const arrival = await heldItem(f, interestOf(f, f.owner, f.titles.arrival).id)
  assert.deepEqual(
    arrival.seerrRoutes.origins.map((o: SeerrRouteOrigin) => o.state),
    ['no-choice', 'no-choice'],
  )
  assert.equal(arrival.seerrRoutes.acknowledgement.required, false)
})

test('route details are listed from Lantern’s own records with Seerr unconfigured', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const calls = f.seerr.log.length
  delete (f.storeOptions as { seerrMigration?: unknown }).seerrMigration
  f.reopen()
  const held = await heldItem(f, interestOf(f, f.sofia, duneTitle(f)).id)
  assert.equal(held.seerrRoutes.origins[0].state, 'recorded')
  assert.deepEqual(held.seerrRoutes.origins[0].fields.rootFolder, {
    fact: 'value',
    value: '/srv/films',
  })
  assert.equal(f.seerr.log.length, calls)
})

test('a hold whose Seerr route could not be read at all says so and claims no route value', async (t) => {
  const f = await seerrFixture(t)
  const { routeAcknowledgementLabel, routeOriginText } = await texts()
  route(f, 15, { serverId: 'x', profileId: -1, rootFolder: '', tags: 'a' })
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const held = await heldItem(f, dune.id)
  assert.equal(
    routeOriginText(held.seerrRoutes.origins[0]),
    'Seerr’s route details for this request could not be read.',
  )
  assert.equal(
    routeAcknowledgementLabel(held.seerrRoutes),
    'Look for it with Lantern’s own settings; the unreadable Seerr details are not used',
  )
  const refused = await allow(f, dune.id, {})
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error === UNREADABLE, true)
})

test('readable and partly unreadable Seerr routes use their own refusal texts and labels', async (t) => {
  const f = await seerrFixture(t)
  const { routeAcknowledgementLabel, routeOriginText } = await texts()
  route(f, 15, RECORDED)
  route(f, 22, { serverId: 1, tags: 'x' })
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const blade = interestOf(f, f.sofia, f.titles.blade)
  const duneHeld = await heldItem(f, dune.id)
  assert.equal(
    routeOriginText(duneHeld.seerrRoutes.origins[0]),
    'server #2 · quality profile #7 · folder /srv/films · tags #3.',
  )
  assert.equal(
    routeAcknowledgementLabel(duneHeld.seerrRoutes),
    'Look for it with Lantern’s own settings, not the Seerr details above',
  )
  assert.equal((await allow(f, dune.id, {})).body.error, READABLE)
  const bladeHeld = await heldItem(f, blade.id)
  assert.equal(
    routeOriginText(bladeHeld.seerrRoutes.origins[0]),
    'server #1 · quality profile no choice · folder no choice · tags could not be read.',
  )
  const mixed = await allow(f, blade.id, { acknowledgeQuality: true })
  assert.equal(mixed.status, 409)
  assert.equal(mixed.body.error, MIXED)
})

test('allowing with the acknowledgement and the current digest releases the hold', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const held = await heldItem(f, dune.id)
  const allowed = await allow(f, dune.id, {
    acknowledgeRoute: true,
    routeDigest: held.seerrRoutes.acknowledgement.digest,
  })
  assert.equal(allowed.status, 200, allowed.text)
  assert.equal(allowed.body.hold.state, 'allowed')
})

test('a current digest without the acknowledgement, or with it set to false, is refused', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const digestNow = (await heldItem(f, dune.id)).seerrRoutes.acknowledgement.digest
  for (const body of [
    { routeDigest: digestNow },
    { acknowledgeRoute: false, routeDigest: digestNow },
  ]) {
    const refused = await allow(f, dune.id, body)
    assert.equal(refused.status, 409)
    assert.equal(refused.body.error, READABLE)
    assert.equal(allowedAt(f, dune.id), null)
  }
})

test('the acknowledgement without a digest is refused as changed', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const refused = await allow(f, dune.id, { acknowledgeRoute: true })
  assert.equal(refused.status, 409)
  assert.equal(refused.body.error, CHANGED)
  assert.equal(allowedAt(f, dune.id), null)
})

test('a digest shown before the hold changed is refused and the hold stays', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const changes: (() => void)[] = [
    () =>
      f.store.run(
        "UPDATE seerr_request_imports SET source_updated_at='2025-01-01T00:00:00.000Z' WHERE source_request_id='15'",
      ),
    () =>
      f.store.run(
        `UPDATE seerr_request_imports SET route=replace(route,'/srv/films','/srv/other') WHERE source_request_id='15'`,
      ),
    () =>
      f.store.run(
        `INSERT INTO seerr_request_imports (instance_id,source_request_id,migration_id,interest_id,title_id,profile_id,outcome,kind,tmdb_id,
          quality,source_status,source_availability,seasons,requested_at,source_updated_at,requested_by,modified_by,modified_by_profile,fingerprint,imported_at,
          route,route_state,route_version,route_digest)
         SELECT instance_id,'99',migration_id,interest_id,title_id,profile_id,outcome,kind,tmdb_id,quality,source_status,source_availability,seasons,
          requested_at,source_updated_at,requested_by,modified_by,modified_by_profile,fingerprint,imported_at,route,route_state,route_version,route_digest
         FROM seerr_request_imports WHERE source_request_id='15'`,
      ),
  ]
  for (const change of changes) {
    const shown = (await heldItem(f, dune.id)).seerrRoutes.acknowledgement.digest
    change()
    const refused = await allow(f, dune.id, { acknowledgeRoute: true, routeDigest: shown })
    assert.equal(refused.status, 409)
    assert.equal(refused.body.error, CHANGED)
    assert.equal(allowedAt(f, dune.id), null)
  }
})

test('the digest is computed again inside the allow transaction', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const admin = profileOf(f.store, f.owner)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const shown = (await heldItem(f, dune.id)).seerrRoutes.acknowledgement.digest
  const store = f.store
  const enter = store.transaction.bind(store)
  let entered = 0
  store.transaction = (<T>(fn: () => T) => {
    store.transaction = enter
    entered++
    return enter(() => {
      store.run(
        "UPDATE seerr_request_imports SET source_updated_at='2025-02-02T00:00:00.000Z' WHERE source_request_id='15'",
      )
      return fn()
    })
  }) as typeof store.transaction
  const allowRoute = allowHeldRequest as unknown as (
    ...args: [
      typeof store,
      typeof admin,
      string,
      boolean,
      { acknowledged: boolean; digest: string },
    ]
  ) => unknown
  let refusal: string | null = null
  try {
    allowRoute(store, admin, dune.id, false, { acknowledged: true, digest: shown })
  } catch (error) {
    refusal = (error as Error).message
  }
  assert.equal(refusal === CHANGED, true)
  assert.equal(entered, 1)
  assert.equal(allowedAt(f, dune.id), null)
})

test('the same transaction wrapper with no change releases the hold', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const admin = profileOf(f.store, f.owner)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const shown = (await heldItem(f, dune.id)).seerrRoutes.acknowledgement.digest
  const store = f.store
  const enter = store.transaction.bind(store)
  let entered = 0
  store.transaction = (<T>(fn: () => T) => {
    store.transaction = enter
    entered++
    return enter(() => fn())
  }) as typeof store.transaction
  const allowRoute = allowHeldRequest as unknown as (
    ...args: [
      typeof store,
      typeof admin,
      string,
      boolean,
      { acknowledged: boolean; digest: string },
    ]
  ) => { state: string }
  const hold = allowRoute(store, admin, dune.id, false, { acknowledged: true, digest: shown })
  assert.equal(entered, 1)
  assert.equal(hold.state, 'allowed')
})

test('a malformed digest or acknowledgement is refused as a bad request', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  for (const body of [
    { acknowledgeRoute: true, routeDigest: 'abc' },
    { acknowledgeRoute: true, routeDigest: 'G'.repeat(64) },
    { acknowledgeRoute: 'yes', routeDigest: 'a'.repeat(64) },
  ])
    assert.equal((await allow(f, dune.id, body)).status, 400, JSON.stringify(body))
  assert.equal(allowedAt(f, dune.id), null)
})

test('earlier refusals come first even with a valid route acknowledgement', async (t) => {
  const f = await seerrFixture(t)
  route(f, 22, RECORDED)
  route(f, 13, RECORDED)
  await importAll(f)
  const blade = interestOf(f, f.sofia, f.titles.blade)
  const bladeDigest = (await heldItem(f, blade.id)).seerrRoutes.acknowledgement.digest
  const quality = await allow(f, blade.id, { acknowledgeRoute: true, routeDigest: bladeDigest })
  assert.equal(quality.status, 409)
  assert.match(quality.body.error, /This was asked for in 4K/)
  const severance = interestOf(f, f.sofia, f.titles.severance)
  const severanceDigest = (await heldItem(f, severance.id)).seerrRoutes.acknowledgement.digest
  const pending = await allow(f, severance.id, {
    acknowledgeRoute: true,
    routeDigest: severanceDigest,
  })
  assert.equal(pending.status, 409)
  assert.match(pending.body.error, /waiting for approval/)
})

test('the daily allowance still applies after a valid route acknowledgement', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  f.store.run('UPDATE accounts SET request_limit=0 WHERE id=?', f.familyAccount)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const shown = (await heldItem(f, dune.id)).seerrRoutes.acknowledgement.digest
  const refused = await allow(f, dune.id, { acknowledgeRoute: true, routeDigest: shown })
  assert.equal(refused.status, 429)
  assert.equal(allowedAt(f, dune.id), null)
})

test('acknowledged and refused route releases contact no downloader, indexer or Seerr', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const seerrCalls = f.seerr.log.length
  const effects = f.effects.acquisition.length
  const dune = interestOf(f, f.sofia, duneTitle(f))
  await allow(f, dune.id, {})
  const shown = (await heldItem(f, dune.id)).seerrRoutes.acknowledgement.digest
  assert.equal(
    (await allow(f, dune.id, { acknowledgeRoute: true, routeDigest: shown })).status,
    200,
  )
  assert.equal(f.seerr.log.length, seerrCalls)
  assert.equal(f.effects.acquisition.length, effects)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
})
