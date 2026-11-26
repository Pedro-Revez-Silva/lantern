import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestDetails, requests } from '../src/server/domain.ts'
import { digest } from '../src/server/store.ts'
import {
  parseSourceRequest,
  sourceRequestFingerprint,
} from '../src/server/seerr-migration-source.ts'
import { TMDB, requestJson, seerrFixture, seerrUsers } from './helpers/seerr-migration.ts'
import {
  FORMER_FIXTURE_ROUTE,
  RECORDED,
  allow,
  allowedAt,
  confirmAndApply,
  digestAfterRead,
  duneTitle,
  importAll,
  interestOf,
  profileOf,
  restoreSeed,
  reviewed,
  route,
  seedBeforeRequestRead,
  singleReads,
  sourceRequestOf,
} from './helpers/seerr-request-routes.ts'

const DUNE_REQUEST = {
  id: 15,
  status: 2,
  kind: 'movie' as const,
  tmdbId: TMDB.dune,
  mediaId: 5,
  by: 2,
  modifiedBy: 1,
  createdAt: '2024-04-01T10:00:00.000Z',
  updatedAt: '2024-04-01T11:00:00.000Z',
}

test('the Seerr request record and its fingerprint are identical with and without route keys', () => {
  const users = seerrUsers()
  const plain = requestJson({ ...DUNE_REQUEST }, users)
  const routed = requestJson({ ...DUNE_REQUEST, route: RECORDED }, users)
  const omitted = requestJson(
    {
      ...DUNE_REQUEST,
      omitRoute: ['serverId', 'profileId', 'rootFolder', 'languageProfileId', 'tags'],
    },
    users,
  )
  const parsed = [plain, routed, omitted].map((raw) => parseSourceRequest(raw)!)
  assert.equal(JSON.stringify(parsed[1]) === JSON.stringify(parsed[0]), true)
  assert.deepEqual(parsed[1], parsed[0])
  assert.deepEqual(parsed[2], parsed[0])
  assert.equal(sourceRequestFingerprint(parsed[1]), sourceRequestFingerprint(parsed[0]))
  assert.equal(sourceRequestFingerprint(parsed[2]), sourceRequestFingerprint(parsed[0]))
})

test('the request record and fingerprint are byte-identical between the former and the current fixture route values', () => {
  const users = seerrUsers()
  const current = parseSourceRequest(requestJson({ ...DUNE_REQUEST }, users))!
  const former = parseSourceRequest(
    requestJson({ ...DUNE_REQUEST, route: FORMER_FIXTURE_ROUTE }, users),
  )!
  assert.equal(JSON.stringify(former), JSON.stringify(current))
  assert.equal(sourceRequestFingerprint(former), sourceRequestFingerprint(current))
})

test('two byte-copied seeds read with identical Seerr answers give the same review digest', async (t) => {
  const f = await seerrFixture(t)
  const seed = `${f.root}/seed.sqlite`
  const migrationId = await seedBeforeRequestRead(f, seed)
  const first = await digestAfterRead(f, migrationId)
  await restoreSeed(f, seed)
  const second = await digestAfterRead(f, migrationId)
  assert.equal(second, first)
})

test('a change Seerr makes only to a field Lantern never reads keeps the request unchanged at apply', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  f.seerr.override = (path) =>
    path === '/api/v1/request/15'
      ? {
          status: 200,
          type: 'application/json',
          body: JSON.stringify({
            ...requestJson(sourceRequestOf(f, 15), f.seerr.users),
            profileName: 'Ultra-HD',
            isAutoRequest: true,
          }),
        }
      : null
  assert.equal((await confirmAndApply(f, view)).state, 'completed')
  assert.equal(
    f.store.one(
      "SELECT outcome FROM seerr_migration_requests WHERE migration_id=? AND source_request_id='15'",
      view.id,
    )!.outcome,
    'imported',
  )
})

test('apply reads each Seerr request exactly once', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  const view = await reviewed(f)
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  const pending = Number(
    f.store.one(
      "SELECT COUNT(*) n FROM seerr_migration_requests WHERE migration_id=? AND outcome='import' AND applied_at IS NULL",
      view.id,
    )!.n,
  )
  const before = singleReads(f)
  assert.equal((await f.drive(view.id)).state, 'completed')
  assert.ok(pending > 0)
  assert.equal(singleReads(f) - before, pending)
})

test('an applied import keeps the same provenance columns it always had', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  const view = await importAll(f)
  const row = f.store.one(
    `SELECT instance_id,source_request_id,migration_id,kind,tmdb_id,quality,source_status,source_availability,seasons,
       requested_at,source_updated_at,requested_by,modified_by,fingerprint
     FROM seerr_request_imports WHERE source_request_id='15'`,
  )!
  const parsed = parseSourceRequest(requestJson(sourceRequestOf(f, 15), f.seerr.users))!
  assert.deepEqual(
    { ...row },
    {
      instance_id: f.seerr.instance,
      source_request_id: '15',
      migration_id: view.id,
      kind: 'movie',
      tmdb_id: TMDB.dune,
      quality: 'standard',
      source_status: parsed.status,
      source_availability: parsed.availability,
      seasons: '[]',
      requested_at: parsed.createdAt,
      source_updated_at: parsed.updatedAt,
      requested_by: '2',
      modified_by: '1',
      fingerprint: digest(JSON.stringify(parsed)),
    },
  )
})

test('a hold whose Seerr requests carry no route choice allows and releases on approval exactly as before', async (t) => {
  const f = await seerrFixture(t)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const allowed = await allow(f, dune.id, {})
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.hold.state, 'allowed')
  const severance = interestOf(f, f.sofia, f.titles.severance)
  const approved = await f.call(`manage/review/${severance.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(approved.status, 200, approved.text)
  assert.notEqual(allowedAt(f, severance.id), null)
})

test('the allow route still refuses unknown keys and accepts the earlier bodies', async (t) => {
  const f = await seerrFixture(t)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  assert.equal((await allow(f, dune.id, { unexpected: true })).status, 400)
  const fourK = interestOf(f, f.sofia, f.titles.blade)
  assert.equal((await allow(f, fourK.id, { acknowledgeQuality: true })).status, 200)
  assert.equal((await allow(f, dune.id, {})).status, 200)
})

test('earlier refusals keep their exact texts on holds whose Seerr route was recorded', async (t) => {
  const f = await seerrFixture(t)
  route(f, 22, RECORDED)
  route(f, 13, RECORDED)
  await importAll(f)
  const fourK = interestOf(f, f.sofia, f.titles.blade)
  const quality = await allow(f, fourK.id, {})
  assert.equal(quality.status, 409)
  assert.equal(String(quality.body.error).startsWith('This was asked for in 4K'), true)
  const severance = interestOf(f, f.sofia, f.titles.severance)
  const pending = await allow(f, severance.id, {})
  assert.equal(pending.status, 409)
  assert.match(pending.text, /waiting for approval/)
  f.store.run('UPDATE profiles SET can_request=0 WHERE id=?', f.sofia)
  const cannot = await allow(f, fourK.id, {})
  assert.equal(cannot.status, 409)
  assert.match(cannot.text, /can’t make requests/)
})

test('a recorded hold outside the requester’s libraries is refused with the library reason', async (t) => {
  const f = await seerrFixture(t)
  route(f, 22, RECORDED)
  await importAll(f)
  const status = (await f.call('manage/library-access')).body
  const current = status.scopes.find(
    (s: { subject: string; subjectId: string }) =>
      s.subject === 'account' && s.subjectId === f.familyAccount,
  )
  const narrowed = await f.call('manage/library-access', 'POST', {
    subject: 'account',
    subjectId: f.familyAccount,
    libraries: [],
    revision: current?.revision ?? 0,
  })
  assert.equal(narrowed.status, 200, narrowed.text)
  const fourK = interestOf(f, f.sofia, f.titles.blade)
  const refused = await allow(f, fourK.id, { acknowledgeQuality: true })
  assert.equal(refused.status, 409)
  assert.match(refused.text, /outside the libraries this person can use/)
})

test('holds can be listed and allowed with Seerr unconfigured, without any Seerr call', async (t) => {
  const f = await seerrFixture(t)
  await importAll(f)
  const calls = f.seerr.log.length
  delete (f.storeOptions as { seerrMigration?: unknown }).seerrMigration
  f.reopen()
  const page = await f.call(`${f.base}/holds?offset=0`)
  assert.equal(page.status, 200, page.text)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  assert.ok(page.body.items.some((h: { interestId: string }) => h.interestId === dune.id))
  assert.equal((await allow(f, dune.id, {})).status, 200)
  assert.equal(f.seerr.log.length, calls)
})

test('requesters and request managers never see Seerr route details', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const sofia = profileOf(f.store, f.sofia)
  const detail = JSON.stringify(requestDetails(f.store, sofia, duneTitle(f)))
  const listed = JSON.stringify(requests(f.store, sofia))
  const managed = await f.call('manage/requests')
  assert.equal(managed.status, 200, managed.text)
  assert.ok(detail.includes('importHold'))
  for (const text of [detail, listed, managed.text])
    for (const key of ['seerrRoutes', 'serverId', 'rootFolder', '/srv/films', 'routeDigest'])
      assert.equal(text.includes(key), false)
})

test('allowing or refusing an imported hold contacts no downloader, indexer or Seerr', async (t) => {
  const f = await seerrFixture(t)
  route(f, 22, RECORDED)
  await importAll(f)
  const seerrCalls = f.seerr.log.length
  const effects = f.effects.acquisition.length
  const dune = interestOf(f, f.sofia, duneTitle(f))
  await allow(f, dune.id, {})
  await allow(f, interestOf(f, f.sofia, f.titles.blade).id, { acknowledgeQuality: true })
  assert.equal(f.seerr.log.length, seerrCalls)
  assert.equal(f.effects.acquisition.length, effects)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 0)
})
