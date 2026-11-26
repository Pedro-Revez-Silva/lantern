import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, id } from '../src/server/store.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { profileDto } from '../src/server/domain.ts'
import { setWatchLater } from '../src/server/collections.ts'
import {
  optInNotificationDelivery,
  runNotificationDeliveryPass,
} from '../src/server/notification-delivery.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { INSTANCE, TMDB, protectedState, seerrFixture } from './helpers/seerr-migration.ts'

type Fixture = Awaited<ReturnType<typeof seerrFixture>>
type Entry = Record<string, unknown>
type Answer = { status: number; type?: string; body?: string }
type Source =
  | Entry[]
  | ((page: number) => Answer | { totalResults: number; results: Entry[]; totalPages?: number })

const W = 'manage/seerr-migration/watchlists'
const automation = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}

const profileOf = (store: Store, profileId: string) =>
  profileDto(
    store.one(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
      profileId,
    )!,
  )

let rowId = 1000
const stored = (tmdbId: number, mediaType: 'movie' | 'tv'): Entry => ({
  id: rowId++,
  ratingKey: '',
  mediaType,
  title: `stored ${tmdbId}`,
  tmdbId,
  createdAt: '2024-05-01T10:00:00.000Z',
  updatedAt: '2024-05-01T10:00:00.000Z',
})
const plex = (tmdbId: number | undefined, mediaType: 'movie' | 'tv'): Entry => ({
  id: tmdbId,
  ratingKey: `rk-${tmdbId}`,
  title: `plex ${tmdbId}`,
  mediaType,
  ...(tmdbId === undefined ? {} : { tmdbId }),
})

const json = (value: unknown): Answer => ({
  status: 200,
  type: 'application/json',
  body: JSON.stringify(value),
})

function serveWatchlists(f: Fixture, lists: Record<string, Source>) {
  f.seerr.override = (path, url) => {
    const match = /^\/api\/v1\/user\/(\d+)\/watchlist$/.exec(path)
    if (!match) return null
    const page = Number(url.searchParams.get('page') ?? 1)
    const source = lists[match[1]]
    if (!source) return { status: 404, body: '{"message":"User not found"}' }
    if (typeof source === 'function') {
      const answer = source(page)
      if ('status' in answer) return answer
      return json({
        page,
        totalPages: answer.totalPages ?? Math.ceil(answer.totalResults / 20),
        totalResults: answer.totalResults,
        results: answer.results,
      })
    }
    return json({
      page,
      totalPages: Math.ceil(source.length / 20),
      totalResults: source.length,
      results: source.slice((page - 1) * 20, page * 20),
    })
  }
}

const link = (f: Fixture, sourceUserId: string, profileId: string) =>
  bindExternalIdentity(f.store, {
    source: 'seerr',
    serverId: INSTANCE,
    kind: 'user',
    externalId: sourceUserId,
    nativeId: profileId,
  })

async function driveWatch(f: Fixture, moveId: string) {
  let view = (await f.call(`${W}/${moveId}`)).body
  for (let guard = 0; guard < 300 && ['reading', 'applying'].includes(view.state); guard++) {
    const result = await f.call(`${W}/${moveId}/steps`, 'POST', { step: view.step + 1 })
    if (result.status !== 200) throw new Error(`step ${result.status} ${result.text}`)
    view = result.body.move
  }
  return view
}

async function reviewedWatch(f: Fixture) {
  const started = await f.call(W, 'POST', {})
  assert.equal(started.status, 201, started.text)
  const view = await driveWatch(f, started.body.id)
  assert.equal(view.state, 'review', JSON.stringify(view))
  return view
}

async function itemsOf(f: Fixture, moveId: string) {
  const page = await f.call(`${W}/${moveId}/items?filter=all&offset=0`)
  assert.equal(page.status, 200, page.text)
  return new Map<string, any>(
    page.body.items.map((i: any) => [`${i.sourceUserId}:${i.kind}:${i.tmdbId}`, i]),
  )
}

const outcome = (items: Map<string, any>, key: string) => items.get(key)?.outcome

const confirmWatch = (f: Fixture, moveId: string, digest: string) =>
  f.call(`${W}/${moveId}/confirm`, 'POST', { digest, acknowledge: true })

async function completeWatch(f: Fixture) {
  const view = await reviewedWatch(f)
  assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
  const done = await driveWatch(f, view.id)
  assert.equal(done.state, 'completed')
  return done
}

const watchLater = (f: Fixture, profileId: string) =>
  f.store
    .all('SELECT title_id FROM watchlist WHERE profile_id=? ORDER BY title_id', profileId)
    .map((r) => r.title_id as string)

const ownership = (f: Fixture, profileId: string) =>
  Object.fromEntries(
    f.store
      .all(
        'SELECT kind,tmdb_id,state FROM seerr_watch_later_ownership WHERE profile_id=?',
        profileId,
      )
      .map((r) => [`${r.kind}:${r.tmdb_id}`, r.state]),
  )

const acquisitionCalls = (f: Fixture) =>
  f.effects.acquisition.filter((c) => /\/(prowlarr|qb)\//.test(c))

const effectCounts = (store: Store) =>
  Object.fromEntries(
    [
      'interests',
      'request_decisions',
      'request_events',
      'download_jobs',
      'notifications',
      'favorites',
      'progress',
      'viewing_sessions',
    ].map((table) => [table, Number(store.one(`SELECT COUNT(*) n FROM ${table}`)!.n)]),
  )

function seriesTitle(f: Fixture, tmdbId: number, name: string, age: number) {
  const titleId = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,'series',2020,?,?)",
    titleId,
    name,
    age,
    JSON.stringify({ tmdb: tmdbId }),
  )
  return titleId
}

test('linked people’s Seerr watchlists become owned Watch later entries with exact typed identities and no other effects', async (t) => {
  const f = await seerrFixture(t)
  configureAutomation(f.store, profileOf(f.store, f.owner), automation)
  optInNotificationDelivery(f.store, profileOf(f.store, f.owner))
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  link(f, '4', f.kid)
  const arrivalSeries = seriesTitle(f, TMDB.arrival, 'Arrival: The Series', 12)
  f.store.run('INSERT INTO watchlist VALUES (?,?)', f.owner, f.titles.blade)
  const missing = Array.from({ length: 17 }, (_, i) => stored(900100 + i, 'movie'))
  serveWatchlists(f, {
    '1': [
      stored(TMDB.arrival, 'movie'),
      stored(TMDB.arrival, 'tv'),
      stored(TMDB.heat, 'movie'),
      stored(TMDB.fight, 'movie'),
      stored(TMDB.blade, 'movie'),
      ...missing,
    ],
    '2': [
      stored(TMDB.sintel, 'movie'),
      { mediaType: 'person', tmdbId: 5 },
      stored(TMDB.sintel, 'movie'),
    ],
    '4': [stored(TMDB.sintel, 'movie')],
  })
  const before = effectCounts(f.store)
  const protectedBefore = protectedState(f.store)

  const view = await reviewedWatch(f)
  const people = new Map<string, any>(view.people.map((p: any) => [p.sourceUserId, p]))
  assert.deepEqual([...people.keys()], ['1', '2', '4'])
  assert.equal(people.get('1').state, 'read')
  assert.equal(people.get('1').total, 22)
  assert.equal(people.get('2').total, 3)
  assert.equal(people.get('2').unreadableItems, 1)
  assert.equal(people.get('2').duplicateItems, 1)
  assert.equal(people.get('1').fromPlex, false)
  const items = await itemsOf(f, view.id)
  assert.equal(items.size, 24)
  assert.equal(outcome(items, `1:movie:${TMDB.arrival}`), 'add')
  assert.equal(items.get(`1:movie:${TMDB.arrival}`).titleId, f.titles.arrival)
  assert.equal(outcome(items, `1:series:${TMDB.arrival}`), 'add')
  assert.equal(items.get(`1:series:${TMDB.arrival}`).titleId, arrivalSeries)
  assert.equal(outcome(items, `1:movie:${TMDB.heat}`), 'add')
  assert.equal(outcome(items, `1:movie:${TMDB.fight}`), 'title-conflict')
  assert.equal(outcome(items, `1:movie:${TMDB.blade}`), 'already-on-watch-later')
  for (let i = 0; i < 17; i++)
    assert.equal(outcome(items, `1:movie:${900100 + i}`), 'title-not-in-lantern')
  assert.equal(outcome(items, `2:movie:${TMDB.sintel}`), 'add')
  assert.equal(outcome(items, `4:movie:${TMDB.sintel}`), 'not-classified-for-profile')
  assert.deepEqual(watchLater(f, f.owner), [f.titles.blade])

  assert.equal((await confirmWatch(f, view.id, 'a'.repeat(64))).status, 409)
  assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
  assert.equal((await confirmWatch(f, view.id, view.digest)).body.duplicate, true)
  const done = await driveWatch(f, view.id)
  assert.equal(done.state, 'completed')
  assert.equal(done.completeReplacement, false)
  assert.deepEqual(
    watchLater(f, f.owner),
    [f.titles.blade, f.titles.arrival, arrivalSeries, f.titles.heat].sort(),
  )
  assert.deepEqual(watchLater(f, f.sofia), [f.titles.sintel])
  assert.deepEqual(watchLater(f, f.kid), [])
  assert.deepEqual(ownership(f, f.owner), {
    [`movie:${TMDB.arrival}`]: 'owned',
    [`series:${TMDB.arrival}`]: 'owned',
    [`movie:${TMDB.heat}`]: 'owned',
  })
  const after = await itemsOf(f, view.id)
  assert.equal(outcome(after, `1:movie:${TMDB.arrival}`), 'added')
  assert.equal(outcome(after, `1:movie:${900105}`), 'title-not-in-lantern')

  assert.deepEqual(effectCounts(f.store), before)
  const protectedAfter = protectedState(f.store)
  assert.deepEqual(protectedAfter.accounts, protectedBefore.accounts)
  assert.deepEqual(protectedAfter.profiles, protectedBefore.profiles)
  assert.ok(f.seerr.log.every((l) => l.method === 'GET'))
  assert.ok(
    f.seerr.log.every((l) =>
      /^\/api\/v1\/(settings\/public|user\/\d+\/watchlist\?page=\d+)$/.test(l.path),
    ),
    JSON.stringify(f.seerr.log.map((l) => l.path)),
  )
  const worker = new BackgroundWorker(f.store)
  for (let i = 0; i < 6; i++) await worker.runOnce()
  await runNotificationDeliveryPass(f.store)
  assert.deepEqual(acquisitionCalls(f), [])
  assert.deepEqual(f.effects.notifications, [])
  const reopened = f.reopen()
  const restarted = new BackgroundWorker(reopened)
  for (let i = 0; i < 6; i++) await restarted.runOnce()
  assert.deepEqual(acquisitionCalls(f), [])
  assert.deepEqual(effectCounts(reopened), before)
})

test('native Watch later choices win: earlier removals, same-millisecond removals and reassertions release ownership, and only owned items are withdrawn', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  const owner = () => profileOf(f.store, f.owner)
  const list: Entry[] = [
    stored(TMDB.arrival, 'movie'),
    stored(TMDB.sintel, 'movie'),
    stored(TMDB.heat, 'movie'),
    stored(TMDB.blade, 'movie'),
    stored(TMDB.severance, 'tv'),
  ]
  serveWatchlists(f, { '1': list })
  setWatchLater(f.store, owner(), f.titles.heat, false)

  const first = await reviewedWatch(f)
  const planned = await itemsOf(f, first.id)
  assert.equal(outcome(planned, `1:movie:${TMDB.heat}`), 'native-choice-kept')
  assert.equal(outcome(planned, `1:movie:${TMDB.arrival}`), 'add')
  assert.equal((await confirmWatch(f, first.id, first.digest)).status, 200)
  const realNow = Date.now
  const frozen = realNow()
  Date.now = () => frozen
  try {
    assert.equal((await driveWatch(f, first.id)).state, 'completed')
    setWatchLater(f.store, owner(), f.titles.arrival, false)
    setWatchLater(f.store, owner(), f.titles.sintel, false)
    setWatchLater(f.store, owner(), f.titles.sintel, true)
    setWatchLater(f.store, owner(), f.titles.severance, true)
  } finally {
    Date.now = realNow
  }
  assert.deepEqual(ownership(f, f.owner), {
    [`movie:${TMDB.arrival}`]: 'released',
    [`movie:${TMDB.sintel}`]: 'released',
    [`movie:${TMDB.blade}`]: 'owned',
    [`series:${TMDB.severance}`]: 'released',
  })

  list.splice(0, list.length, stored(TMDB.arrival, 'movie'), stored(TMDB.heat, 'movie'))
  const second = await reviewedWatch(f)
  const again = await itemsOf(f, second.id)
  assert.equal(outcome(again, `1:movie:${TMDB.arrival}`), 'native-choice-kept')
  assert.equal(outcome(again, `1:movie:${TMDB.heat}`), 'native-choice-kept')
  assert.equal(outcome(again, `1:movie:${TMDB.blade}`), 'withdraw')
  assert.equal(again.has(`1:movie:${TMDB.sintel}`), false)
  assert.equal(again.has(`1:series:${TMDB.severance}`), false)
  assert.equal((await confirmWatch(f, second.id, second.digest)).status, 200)
  assert.equal((await driveWatch(f, second.id)).state, 'completed')
  assert.deepEqual(watchLater(f, f.owner), [f.titles.sintel, f.titles.severance].sort())
  assert.equal(ownership(f, f.owner)[`movie:${TMDB.blade}`], 'withdrawn')

  list.splice(0, list.length, stored(TMDB.blade, 'movie'))
  await completeWatch(f)
  assert.deepEqual(
    watchLater(f, f.owner),
    [f.titles.sintel, f.titles.severance, f.titles.blade].sort(),
  )
  const repeat = await reviewedWatch(f)
  const unchanged = await itemsOf(f, repeat.id)
  assert.equal(outcome(unchanged, `1:movie:${TMDB.blade}`), 'kept')
  assert.equal(unchanged.size, 1)
  assert.equal((await confirmWatch(f, repeat.id, repeat.digest)).status, 200)
  const rows = f.store.all('SELECT * FROM watchlist ORDER BY rowid')
  assert.equal((await driveWatch(f, repeat.id)).state, 'completed')
  assert.deepEqual(f.store.all('SELECT * FROM watchlist ORDER BY rowid'), rows)
})

test('reading is bounded and truthful about drift, duplicates, unreadable entries, source errors, Plex fallback, missing people and oversized lists', async (t) => {
  const f = await seerrFixture(t)
  const spare = id()
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,is_manager) VALUES (?,?,'Spare','blue',0)",
    spare,
    f.ownerAccount,
  )
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  link(f, '3', f.member)
  link(f, '4', f.kid)
  link(f, '6', spare)
  const twenty = Array.from({ length: 20 }, (_, i) => stored(910000 + i, 'movie'))
  let firstCalls = 0
  let failed = false
  serveWatchlists(f, {
    '1': (page) => {
      if (page === 1 && !failed) {
        failed = true
        return { status: 500, body: '{"message":"Unable to retrieve watchlist."}' }
      }
      if (page === 1) firstCalls++
      return page === 1
        ? { totalResults: 21, results: twenty }
        : { totalResults: firstCalls === 1 ? 22 : 21, results: [stored(TMDB.arrival, 'movie')] }
    },
    '2': (page) =>
      page === 1
        ? { totalResults: 21, results: twenty }
        : { totalResults: 22, results: [stored(TMDB.sintel, 'movie')] },
    '4': [plex(TMDB.sintel, 'movie'), plex(undefined, 'movie')],
    '6': () => ({ totalResults: 1020, totalPages: 51, results: twenty }),
  })
  const started = await f.call(W, 'POST', {})
  assert.equal(started.status, 201)
  const failedStep = await f.call(`${W}/${started.body.id}/steps`, 'POST', { step: 1 })
  assert.equal(failedStep.status, 502)
  assert.equal((await f.call(`${W}/${started.body.id}`)).body.step, 0)
  const view = await driveWatch(f, started.body.id)
  assert.equal(view.state, 'review')
  const people = new Map<string, any>(view.people.map((p: any) => [p.sourceUserId, p]))
  assert.equal(people.get('1').state, 'read')
  assert.equal(people.get('1').total, 21)
  assert.equal(people.get('2').state, 'unreadable')
  assert.equal(people.get('3').state, 'missing-in-seerr')
  assert.equal(people.get('4').state, 'read')
  assert.equal(people.get('4').fromPlex, true)
  assert.equal(people.get('4').unreadableItems, 1)
  assert.equal(people.get('6').state, 'too-large')
  assert.equal(
    f.store.one(
      "SELECT restarts FROM seerr_watchlist_people WHERE move_id=? AND source_user_id='1'",
      view.id,
    )!.restarts,
    1,
  )
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, `1:movie:${TMDB.arrival}`), 'add')
  assert.equal(outcome(items, `4:movie:${TMDB.sintel}`), 'not-classified-for-profile')
  assert.equal([...items.keys()].filter((k) => /^[236]:/.test(k)).length, 0)
  assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
  const done = await driveWatch(f, view.id)
  assert.equal(done.completeReplacement, false)
  assert.deepEqual(watchLater(f, f.sofia), [])
  assert.deepEqual(watchLater(f, f.member), [])
  assert.deepEqual(watchLater(f, spare), [])
  assert.deepEqual(watchLater(f, f.owner), [f.titles.arrival])
})

test('apply rechecks each person and title, including households created from Seerr that cannot request', async (t) => {
  const f = await seerrFixture(t)
  const requestMove = (await f.call('manage/seerr-migration/migrations', 'POST', {})).body
  const reviewedRequests = await f.drive(requestMove.id)
  assert.equal(
    (
      await f.call(`manage/seerr-migration/migrations/${requestMove.id}/users/3`, 'POST', {
        decision: { kind: 'new-household', username: 'sam', name: 'Sam', ageLimit: null },
      })
    ).status,
    200,
  )
  const digest = (await f.call(`manage/seerr-migration/migrations/${requestMove.id}`)).body.digest
  assert.equal(
    (
      await f.call(`manage/seerr-migration/migrations/${requestMove.id}/confirm`, 'POST', {
        digest,
        acknowledge: true,
      })
    ).status,
    200,
  )
  assert.equal((await f.drive(reviewedRequests.id)).state, 'completed')
  const sam = f.store.one(
    "SELECT native_id FROM external_identities WHERE source='seerr' AND external_id='3'",
  )!.native_id as string
  assert.equal(profileOf(f.store, sam).canRequest, false)
  const list: Record<string, Entry[]> = {
    '1': [stored(TMDB.arrival, 'movie')],
    '3': [stored(TMDB.sintel, 'movie')],
  }
  serveWatchlists(f, list)
  const view = await reviewedWatch(f)
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, `1:movie:${TMDB.arrival}`), 'add')
  assert.equal(outcome(items, `3:movie:${TMDB.sintel}`), 'add')
  assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
  const arrivalIds = f.store.one(
    'SELECT external_ids FROM titles WHERE id=?',
    f.titles.arrival,
  )!.external_ids
  f.store.run("UPDATE titles SET external_ids='{}' WHERE id=?", f.titles.arrival)
  assert.equal((await driveWatch(f, view.id)).state, 'completed')
  const applied = await itemsOf(f, view.id)
  assert.equal(outcome(applied, `1:movie:${TMDB.arrival}`), 'changed-in-lantern')
  assert.equal(outcome(applied, `3:movie:${TMDB.sintel}`), 'added')
  assert.deepEqual(watchLater(f, f.owner), [])
  assert.deepEqual(watchLater(f, sam), [f.titles.sintel])
  assert.equal(profileOf(f.store, sam).canRequest, false)
  f.store.run('UPDATE titles SET external_ids=? WHERE id=?', arrivalIds, f.titles.arrival)

  list['3'] = [stored(TMDB.sintel, 'movie'), stored(TMDB.arrival, 'movie')]
  const next = await reviewedWatch(f)
  assert.equal(outcome(await itemsOf(f, next.id), `3:movie:${TMDB.arrival}`), 'add')
  assert.equal((await confirmWatch(f, next.id, next.digest)).status, 200)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', sam)
  assert.equal((await driveWatch(f, next.id)).state, 'completed')
  assert.equal(outcome(await itemsOf(f, next.id), `3:movie:${TMDB.arrival}`), 'changed-in-lantern')
  assert.deepEqual(watchLater(f, sam), [f.titles.sintel])
  f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', sam)

  const aged = await reviewedWatch(f)
  assert.equal(outcome(await itemsOf(f, aged.id), `3:movie:${TMDB.arrival}`), 'add')
  assert.equal((await confirmWatch(f, aged.id, aged.digest)).status, 200)
  const samAccount = f.store.one('SELECT account_id FROM profiles WHERE id=?', sam)!.account_id
  f.store.run('UPDATE accounts SET age_limit=6 WHERE id=?', samAccount)
  assert.equal((await driveWatch(f, aged.id)).state, 'completed')
  assert.equal(outcome(await itemsOf(f, aged.id), `3:movie:${TMDB.arrival}`), 'changed-in-lantern')
  assert.deepEqual(watchLater(f, sam), [f.titles.sintel])
  f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', samAccount)

  const rebinding = await reviewedWatch(f)
  assert.equal((await confirmWatch(f, rebinding.id, rebinding.digest)).status, 200)
  f.store.run(
    "DELETE FROM external_identities WHERE source='seerr' AND server_id=? AND external_id='3'",
    INSTANCE,
  )
  link(f, '3', f.member)
  assert.equal((await driveWatch(f, rebinding.id)).state, 'completed')
  assert.equal(
    outcome(await itemsOf(f, rebinding.id), `3:movie:${TMDB.arrival}`),
    'changed-in-lantern',
  )
  assert.deepEqual(watchLater(f, f.member), [])
})

test('a restored backup keeps owned Watch later and marks an unfinished watchlist move stale, and Watch later stays visible with Seerr disconnected', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  serveWatchlists(f, { '1': [stored(TMDB.arrival, 'movie')] })
  await completeWatch(f)
  const open = await f.call(W, 'POST', {})
  assert.equal(open.status, 201)
  f.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const backup = join(f.root, 'backup'),
    restoredRoot = join(f.root, 'restored')
  await createBackup({ database: f.dbPath, destination: backup })
  const result = await restoreBackup({ source: backup, destination: restoredRoot })
  const db = new DatabaseSync(result.database, { readOnly: true })
  try {
    assert.equal(
      db.prepare('SELECT state FROM seerr_watchlist_moves WHERE id=?').get(open.body.id)!.state,
      'stale',
    )
    assert.equal(
      db
        .prepare('SELECT COUNT(*) n FROM watchlist WHERE profile_id=? AND title_id=?')
        .get(f.owner, f.titles.arrival)!.n,
      1,
    )
    assert.equal(
      db.prepare('SELECT state FROM seerr_watch_later_ownership WHERE tmdb_id=?').get(TMDB.arrival)!
        .state,
      'owned',
    )
  } finally {
    db.close()
  }
  delete (f.storeOptions as any).seerrMigration
  f.reopen()
  const listed = await f.call('list')
  assert.equal(listed.status, 200, listed.text)
  assert.ok(JSON.stringify(listed.body).includes(f.titles.arrival))
  const refused = await f.call(W, 'POST', {})
  assert.equal(refused.status, 409)
  assert.equal((await f.call(W)).status, 200)
})

test('an owned entry missing from an incomplete snapshot is kept: unreadable or duplicate entries make removal uncertain', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  const list: Entry[] = [stored(TMDB.arrival, 'movie'), stored(TMDB.heat, 'movie')]
  serveWatchlists(f, { '1': list })
  await completeWatch(f)
  assert.deepEqual(ownership(f, f.owner), {
    [`movie:${TMDB.arrival}`]: 'owned',
    [`movie:${TMDB.heat}`]: 'owned',
  })
  for (const snapshot of [
    [stored(TMDB.arrival, 'movie'), { mediaType: 'movie', tmdbId: 'not-a-number' }],
    [stored(TMDB.arrival, 'movie'), stored(TMDB.arrival, 'movie')],
  ]) {
    list.splice(0, list.length, ...snapshot)
    const view = await reviewedWatch(f)
    const items = await itemsOf(f, view.id)
    assert.equal(outcome(items, `1:movie:${TMDB.heat}`), 'source-incomplete')
    assert.equal(outcome(items, `1:movie:${TMDB.arrival}`), 'kept')
    assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
    const done = await driveWatch(f, view.id)
    assert.equal(done.completeReplacement, false)
    assert.deepEqual(watchLater(f, f.owner), [f.titles.arrival, f.titles.heat].sort())
    assert.equal(ownership(f, f.owner)[`movie:${TMDB.heat}`], 'owned')
  }
})

test('a page shift that keeps the same total cannot withdraw an owned entry: two agreeing complete reads are required', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  serveWatchlists(f, {
    '1': [stored(TMDB.arrival, 'movie')],
    '2': [stored(TMDB.arrival, 'movie')],
  })
  await completeWatch(f)
  const fillers = Array.from({ length: 20 }, (_, i) => stored(920000 + i, 'movie'))
  const owned = stored(TMDB.arrival, 'movie')
  const added = stored(TMDB.heat, 'movie')
  const settled = [...fillers.slice(1), owned, added]
  const calls: Record<string, number[]> = { '1': [], '2': [] }
  const shifting = (user: string, shiftedPass: (pass: number) => boolean) => (page: number) => {
    calls[user].push(page)
    const shifted = shiftedPass(Math.floor((calls[user].length - 1) / 2))
    if (shifted && page === 1) return { totalResults: 21, results: fillers }
    if (shifted && page === 2) return { totalResults: 21, results: [added] }
    return { totalResults: 21, results: settled.slice((page - 1) * 20, page * 20) }
  }
  serveWatchlists(f, {
    '1': shifting('1', (pass) => pass === 0),
    '2': shifting('2', (pass) => pass % 2 === 0),
  })
  const view = await reviewedWatch(f)
  const people = new Map<string, any>(view.people.map((p: any) => [p.sourceUserId, p]))
  assert.equal(people.get('1').state, 'read')
  assert.equal(people.get('2').state, 'unreadable')
  assert.equal(
    f.store.one(
      "SELECT restarts,verified FROM seerr_watchlist_people WHERE move_id=? AND source_user_id='1'",
      view.id,
    )!.verified,
    1,
  )
  assert.ok(calls['1'].length <= 2 * 2 * 4)
  assert.ok(calls['2'].length <= 2 * 2 * 4)
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, `1:movie:${TMDB.arrival}`), 'kept')
  assert.equal(outcome(items, `1:movie:${TMDB.heat}`), 'add')
  assert.equal(
    [...items.keys()].some((k) => k.startsWith('2:')),
    false,
  )
  assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
  assert.equal((await driveWatch(f, view.id)).state, 'completed')
  assert.deepEqual(watchLater(f, f.owner), [f.titles.arrival, f.titles.heat].sort())
  assert.deepEqual(watchLater(f, f.sofia), [f.titles.arrival])
  assert.equal(ownership(f, f.sofia)[`movie:${TMDB.arrival}`], 'owned')
})

test('a native change on a series later consolidated into another still counts for the surviving title', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  const absorbed = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Severance (split)','series',2022,16,'{}')",
    absorbed,
  )
  const owner = profileOf(f.store, f.owner)
  setWatchLater(f.store, owner, absorbed, true)
  setWatchLater(f.store, owner, absorbed, false)
  const preview = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId: f.titles.severance,
    absorbedIds: [absorbed],
  })
  assert.equal(preview.status, 200, preview.text)
  assert.deepEqual(preview.body.conflicts, [])
  const merged = await f.call('manage/title-consolidations', 'POST', {
    survivorId: f.titles.severance,
    absorbedIds: [absorbed],
    digest: preview.body.digest,
  })
  assert.equal(merged.status, 200, merged.text)
  serveWatchlists(f, { '1': [stored(TMDB.severance, 'tv')] })
  const view = await reviewedWatch(f)
  assert.equal(
    outcome(await itemsOf(f, view.id), `1:series:${TMDB.severance}`),
    'native-choice-kept',
  )
  assert.equal((await confirmWatch(f, view.id, view.digest)).status, 200)
  assert.equal((await driveWatch(f, view.id)).state, 'completed')
  assert.deepEqual(watchLater(f, f.owner), [])
})

test('saving to Watch later without any Seerr move records only the native ledger', async (t) => {
  const f = await seerrFixture(t)
  delete (f.storeOptions as any).seerrMigration
  f.reopen()
  setWatchLater(f.store, profileOf(f.store, f.owner), f.titles.arrival, true)
  const toggled = await f.call(`list/${f.titles.heat}`, 'POST', {})
  assert.equal(toggled.status, 200, toggled.text)
  const tables = f.store
    .all(
      "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE 'seerr_watch%' OR name LIKE 'watch_later%') ORDER BY name",
    )
    .map((r) => r.name)
  assert.deepEqual(tables, ['watch_later_native_events'])
  assert.deepEqual(
    f.store
      .all(
        'SELECT title_id,saved FROM watch_later_native_events WHERE profile_id=? ORDER BY seq',
        f.owner,
      )
      .map((r) => [r.title_id, r.saved]),
    [
      [f.titles.arrival, 1],
      [f.titles.heat, 1],
    ],
  )
  assert.deepEqual(watchLater(f, f.owner), [f.titles.arrival, f.titles.heat].sort())
})

async function consolidate(f: Fixture, survivorId: string, absorbedId: string) {
  const preview = await f.call('manage/title-consolidations/preview', 'POST', {
    survivorId,
    absorbedIds: [absorbedId],
  })
  assert.equal(preview.status, 200, preview.text)
  assert.deepEqual(preview.body.conflicts, [])
  const merged = await f.call('manage/title-consolidations', 'POST', {
    survivorId,
    absorbedIds: [absorbedId],
    digest: preview.body.digest,
  })
  assert.equal(merged.status, 200, merged.text)
}

test('a series brought across can be consolidated later: ownership follows the survivor, consolidated identities resolve to it, and it is never withdrawn afterwards', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  const absorbed = seriesTitle(f, 4242, 'Severance (alternate)', 16)
  const duplicate = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Severance (duplicate)','series',2022,16,'{}')",
    duplicate,
  )
  const split = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Severance (split)','series',2022,16,'{}')",
    split,
  )
  const twinSurvivor = seriesTitle(f, 5151, 'Twin', 12)
  const twinAbsorbed = seriesTitle(f, 5151, 'Twin (split)', 12)
  const list: Entry[] = [stored(4242, 'tv'), stored(TMDB.severance, 'tv')]
  serveWatchlists(f, { '1': list })
  await completeWatch(f)
  assert.deepEqual(watchLater(f, f.owner), [absorbed, f.titles.severance].sort())

  f.store.run(
    'UPDATE titles SET external_ids=? WHERE id=?',
    JSON.stringify({ tmdb: 4242 }),
    duplicate,
  )
  const realNow = Date.now
  const rolledBack = realNow() - 86_400_000
  Date.now = () => rolledBack
  try {
    await consolidate(f, duplicate, absorbed)
    await consolidate(f, f.titles.severance, split)
  } finally {
    Date.now = realNow
  }
  const firstClaim = f.store.one('SELECT MIN(updated_at) n FROM seerr_watch_later_ownership')!.n
  for (const old of [absorbed, split])
    assert.ok(
      f.store.one('SELECT created_at FROM title_redirects WHERE old_id=?', old)!.created_at <
        firstClaim,
    )
  await consolidate(f, twinSurvivor, twinAbsorbed)
  assert.equal(
    f.store.one('SELECT title_id FROM seerr_watch_later_ownership WHERE tmdb_id=4242')!.title_id,
    duplicate,
  )
  assert.deepEqual(watchLater(f, f.owner), [duplicate, f.titles.severance].sort())

  list.splice(0, list.length, stored(4242, 'tv'), stored(TMDB.severance, 'tv'), stored(5151, 'tv'))
  const second = await reviewedWatch(f)
  const items = await itemsOf(f, second.id)
  assert.equal(outcome(items, '1:series:4242'), 'kept')
  assert.equal(items.get('1:series:4242').titleId, duplicate)
  assert.equal(outcome(items, `1:series:${TMDB.severance}`), 'kept')
  assert.equal(outcome(items, '1:series:5151'), 'add')
  assert.equal(items.get('1:series:5151').titleId, twinSurvivor)
  assert.equal((await confirmWatch(f, second.id, second.digest)).status, 200)
  assert.equal((await driveWatch(f, second.id)).state, 'completed')

  list.splice(0, list.length)
  const third = await reviewedWatch(f)
  const withdrawals = await itemsOf(f, third.id)
  assert.equal(outcome(withdrawals, '1:series:4242'), 'consolidated-kept')
  assert.equal(outcome(withdrawals, `1:series:${TMDB.severance}`), 'consolidated-kept')
  assert.equal(outcome(withdrawals, '1:series:5151'), 'withdraw')
  assert.equal((await confirmWatch(f, third.id, third.digest)).status, 200)
  const done = await driveWatch(f, third.id)
  assert.equal(done.completeReplacement, false)
  assert.deepEqual(watchLater(f, f.owner), [duplicate, f.titles.severance].sort())
})

test('apply compares the reviewed profile facts, so a withdrawal confirmed before a ceiling change is not applied, and refusals keep the move incomplete', async (t) => {
  const f = await seerrFixture(t)
  link(f, '2', f.sofia)
  const list: Entry[] = [stored(TMDB.heat, 'movie')]
  serveWatchlists(f, { '2': list })
  const first = await completeWatch(f)
  assert.equal(first.completeReplacement, true)
  assert.deepEqual(watchLater(f, f.sofia), [f.titles.heat])

  list.splice(0, list.length)
  const second = await reviewedWatch(f)
  assert.equal(outcome(await itemsOf(f, second.id), `2:movie:${TMDB.heat}`), 'withdraw')
  assert.equal((await confirmWatch(f, second.id, second.digest)).status, 200)
  f.store.run('UPDATE accounts SET age_limit=12 WHERE id=?', f.familyAccount)
  const applied = await driveWatch(f, second.id)
  assert.equal(outcome(await itemsOf(f, second.id), `2:movie:${TMDB.heat}`), 'changed-in-lantern')
  assert.equal(applied.completeReplacement, false)
  assert.deepEqual(watchLater(f, f.sofia), [f.titles.heat])

  list.splice(0, list.length, stored(TMDB.heat, 'movie'))
  const third = await reviewedWatch(f)
  assert.equal(
    outcome(await itemsOf(f, third.id), `2:movie:${TMDB.heat}`),
    'not-classified-for-profile',
  )
  assert.equal((await confirmWatch(f, third.id, third.digest)).status, 200)
  assert.equal((await driveWatch(f, third.id)).completeReplacement, false)

  f.store.run('UPDATE accounts SET age_limit=NULL WHERE id=?', f.familyAccount)
  list.splice(0, list.length)
  const fourth = await reviewedWatch(f)
  assert.equal(outcome(await itemsOf(f, fourth.id), `2:movie:${TMDB.heat}`), 'withdraw')
  assert.equal((await confirmWatch(f, fourth.id, fourth.digest)).status, 200)
  f.store.run('UPDATE seerr_watchlist_people SET reviewed_facts=NULL WHERE move_id=?', fourth.id)
  assert.equal((await driveWatch(f, fourth.id)).state, 'completed')
  assert.equal(outcome(await itemsOf(f, fourth.id), `2:movie:${TMDB.heat}`), 'changed-in-lantern')
  assert.deepEqual(watchLater(f, f.sofia), [f.titles.heat])
})

test('a list Seerr served from Plex is disclosed even when none of its entries can be read', async (t) => {
  const f = await seerrFixture(t)
  link(f, '1', f.owner)
  serveWatchlists(f, { '1': [plex(undefined, 'movie'), plex(undefined, 'tv')] })
  const view = await reviewedWatch(f)
  const person = view.people.find((p: any) => p.sourceUserId === '1')
  assert.equal(person.state, 'read')
  assert.equal(person.fromPlex, true)
  assert.equal(person.unreadableItems, 2)
  assert.equal(person.total, 2)
})
