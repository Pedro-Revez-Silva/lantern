import assert from 'node:assert/strict'
import { copyFile, rm } from 'node:fs/promises'
import { profileDto } from '../../src/server/domain.ts'
import type { Store } from '../../src/server/store.ts'
import { TMDB, seerrFixture } from './seerr-migration.ts'

export type Fixture = Awaited<ReturnType<typeof seerrFixture>>

export const RECORDED = { serverId: 2, profileId: 7, rootFolder: '/srv/films', tags: [3] }

export const FORMER_FIXTURE_ROUTE = {
  serverId: 0,
  profileId: 4,
  rootFolder: '/movies',
  languageProfileId: null,
  tags: [],
}

export const profileOf = (store: Store, profileId: string) =>
  profileDto(
    store.one(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
      profileId,
    )!,
  )

export const sourceRequestOf = (f: Fixture, requestId: number) =>
  f.seerr.requests.find((r) => r.id === requestId)!

export const route = (f: Fixture, requestId: number, values: Record<string, unknown>) => {
  sourceRequestOf(f, requestId).route = values
}

export async function reviewed(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, JSON.stringify(started.body))
  const view = await f.drive(started.body.id)
  assert.equal(view.state, 'review', JSON.stringify(view))
  await f.call(`${f.base}/migrations/${view.id}/users/2`, 'POST', {
    decision: { kind: 'profile', profileId: f.sofia },
  })
  return (await f.call(`${f.base}/migrations/${view.id}`)).body
}

export async function confirm(f: Fixture, view: { id: string; digest: string }) {
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: view.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
}

export async function confirmAndApply(f: Fixture, view: { id: string; digest: string }) {
  await confirm(f, view)
  return f.drive(view.id)
}

export async function importAll(f: Fixture) {
  const view = await reviewed(f)
  assert.equal((await confirmAndApply(f, view)).state, 'completed')
  return view
}

export const interestOf = (f: Fixture, profileId: string, titleId: string) =>
  f.store.one(
    'SELECT i.*,d.state,d.seasons FROM interests i JOIN request_decisions d ON d.interest_id=i.id WHERE i.profile_id=? AND i.title_id=?',
    profileId,
    titleId,
  )!

export const duneTitle = (f: Fixture) =>
  f.store.one(
    "SELECT title_id FROM title_metadata WHERE kind='movie' AND provider_id=?",
    TMDB.dune,
  )!.title_id as string

export const allowedAt = (f: Fixture, interestId: string) =>
  f.store.one('SELECT allowed_at FROM request_import_holds WHERE interest_id=?', interestId)
    ?.allowed_at ?? null

export const allow = (f: Fixture, interestId: string, body: unknown) =>
  f.call(`${f.base}/holds/${interestId}/allow`, 'POST', body)

export async function heldItem(f: Fixture, interestId: string) {
  const page = await f.call(`${f.base}/holds?offset=0`)
  assert.equal(page.status, 200, page.text)
  return page.body.items.find((h: { interestId: string }) => h.interestId === interestId)
}

export const singleReads = (f: Fixture) =>
  f.seerr.log.filter((entry) => /^\/api\/v1\/request\/\d+/.test(entry.path)).length

export async function seedBeforeRequestRead(f: Fixture, seedPath: string) {
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, started.text)
  let view = (await f.call(`${f.base}/migrations/${started.body.id}`)).body
  for (let guard = 0; guard < 50 && view.phase === 'users'; guard++) {
    const result = await f.call(`${f.base}/migrations/${view.id}/steps`, 'POST', {
      step: view.step + 1,
    })
    assert.equal(result.status, 200, result.text)
    view = result.body.migration
  }
  assert.equal(view.phase, 'requests')
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM seerr_migration_requests WHERE migration_id=?', view.id)!.n,
    0,
  )
  f.store.close()
  await copyFile(f.dbPath, seedPath)
  f.reopen()
  return view.id as string
}

export async function restoreSeed(f: Fixture, seedPath: string) {
  f.store.close()
  await rm(`${f.dbPath}-wal`, { force: true })
  await rm(`${f.dbPath}-shm`, { force: true })
  await copyFile(seedPath, f.dbPath)
  f.reopen()
}

export async function digestAfterRead(f: Fixture, migrationId: string) {
  const view = await f.drive(migrationId)
  assert.equal(view.state, 'review', JSON.stringify(view))
  return view.digest as string
}
