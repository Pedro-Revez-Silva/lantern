import { test } from 'node:test'
import assert from 'node:assert/strict'
import { approvedScope } from '../src/server/acquisition.ts'
import { seerrFixture } from './helpers/seerr-migration.ts'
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
  restoreSeed,
  reviewed,
  route,
  seedBeforeRequestRead,
} from './helpers/seerr-request-routes.ts'

test('two byte-copied seeds whose Seerr answers differ only in one route fact give different review digests', async (t) => {
  const f = await seerrFixture(t)
  const seed = `${f.root}/seed.sqlite`
  const migrationId = await seedBeforeRequestRead(f, seed)
  const first = await digestAfterRead(f, migrationId)
  await restoreSeed(f, seed)
  route(f, 15, { serverId: 3 })
  const second = await digestAfterRead(f, migrationId)
  assert.equal(second === first, false)
})

test('a route-only change in Seerr between review and apply is reported as changed in Seerr and is not imported', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  const view = await reviewed(f)
  route(f, 15, { ...RECORDED, rootFolder: '/srv/other' })
  assert.equal((await confirmAndApply(f, view)).state, 'completed')
  const row = f.store.one(
    "SELECT outcome,interest_id FROM seerr_migration_requests WHERE migration_id=? AND source_request_id='15'",
    view.id,
  )!
  assert.equal(row.outcome, 'changed-in-seerr')
  assert.equal(row.interest_id, null)
  assert.equal(
    f.store.one("SELECT COUNT(*) n FROM seerr_request_imports WHERE source_request_id='15'")!.n,
    0,
  )
})

test('a held request whose Seerr route was recorded is refused when allowed with an empty body', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, RECORDED)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const refused = await allow(f, dune.id, {})
  assert.equal(refused.status, 409)
  assert.equal(allowedAt(f, dune.id), null)
  assert.equal(approvedScope(f.store, duneTitle(f)).approved, false)
})

test('approving a pending imported request whose Seerr route was recorded records the decision and keeps it held', async (t) => {
  const f = await seerrFixture(t)
  route(f, 13, { serverId: 1, languageProfileId: 2 })
  await importAll(f)
  const severance = interestOf(f, f.sofia, f.titles.severance)
  const approved = await f.call(`manage/review/${severance.id}`, 'POST', {
    state: 'approved',
    note: '',
  })
  assert.equal(approved.status, 200, approved.text)
  assert.equal(interestOf(f, f.sofia, severance.title_id).state, 'approved')
  assert.equal(allowedAt(f, severance.id) === null, true)
})

test('a recorded 4K hold allowed with only the quality acknowledgement stays held', async (t) => {
  const f = await seerrFixture(t)
  route(f, 22, RECORDED)
  await importAll(f)
  const fourK = interestOf(f, f.sofia, f.titles.blade)
  const refused = await allow(f, fourK.id, { acknowledgeQuality: true })
  assert.equal(refused.status, 409)
  assert.equal(allowedAt(f, fourK.id), null)
})

test('a hold carrying the former fixture route values is recorded and needs acknowledgement', async (t) => {
  const f = await seerrFixture(t)
  route(f, 15, FORMER_FIXTURE_ROUTE)
  await importAll(f)
  const dune = interestOf(f, f.sofia, duneTitle(f))
  const refused = await allow(f, dune.id, {})
  assert.equal(refused.status, 409)
  assert.equal(allowedAt(f, dune.id), null)
})
