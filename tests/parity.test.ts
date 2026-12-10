import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { gzipSync } from 'node:zlib'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, digest, id, seedDemo } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  profiles,
  selectProfile,
  catalogue,
  feed,
  requestTitle,
  requestDetails,
  requestContext,
  setWatched,
  setRequestPolicy,
  managedRequests,
  reviewRequest,
  withdrawRequest,
  saveProgress,
} from '../src/server/domain.ts'
import { followingEpisode } from '../src/lib/series.ts'
import { requestEpisode } from '../src/lib/requests.ts'
import { handleRequest } from '../src/server/http.ts'
import {
  parseM3u,
  parseXmltv,
  xmltvTime,
  refreshTv,
  tvGuide,
  tvChannel,
  favoriteChannel,
  classifyChannel,
} from '../src/server/tv.ts'

async function fixture(t: TestContext) {
  const store = new Store(':memory:', { demo: true, allowDemoAdministration: true })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  return {
    store,
    device,
    cookie: `lantern_device=${raw}`,
    pedro: active(store, device),
    sofia: profiles(store, device).find((p) => p.id === 'sofia')!,
    kids: profiles(store, device).find((p) => p.id === 'kids')!,
  }
}
function req(path: string, cookie?: string, method = 'GET', body?: unknown, profile?: string) {
  return new Request(`http://lantern.local/api/${path}`, {
    method,
    headers: {
      'X-Lantern-Request': '1',
      'Content-Type': 'application/json',
      Origin: 'http://lantern.local',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(profile ? { 'X-Lantern-Profile': profile } : {}),
    },
    ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
  })
}
async function files(t: TestContext, store: Store) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'parity-'))
  store.options.mediaRoot = dir
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const [fileId, title, episode, duration] of [
    ['movie', 'sintel', null, 52],
    ['ep1', 'film-club', 'film-club-1', 52],
    ['ep2', 'film-club', 'film-club-2', 33],
  ] as const) {
    const path = join(dir, `${fileId}.mp4`)
    await writeFile(path, 'file-presence-fixture')
    store.run(
      'INSERT INTO files (id,title_id,episode_id,path,mime,duration) VALUES (?,?,?,?,?,?)',
      fileId,
      title,
      episode,
      path,
      'video/mp4',
      duration,
    )
  }
}
test('library favourites, filters and played controls stay personal and keep catalogue identities', async (t) => {
  const { store, pedro, sofia, kids, cookie } = await fixture(t)
  await files(t, store)
  assert.equal(
    (await handleRequest(store, req('favorites/sintel', cookie, 'POST', { favorite: true })))
      .status,
    200,
  )
  assert.deepEqual(
    catalogue(store, pedro, { favorite: 'true' }).map((x) => x.id),
    ['sintel'],
  )
  assert.equal(catalogue(store, sofia, { favorite: 'true' }).length, 0)
  assert.equal(
    (await handleRequest(store, req('watched/sintel', cookie, 'POST', { watched: true }))).status,
    200,
  )
  assert.ok(
    catalogue(store, pedro, { watched: 'watched', year: '2010', library: 'true' }).some(
      (x) => x.id === 'sintel',
    ),
  )
  assert.ok(!catalogue(store, sofia, { watched: 'watched' }).some((x) => x.id === 'sintel'))
  assert.throws(() => setWatched(store, kids, 'sintel', true), /not available/)
  store.run('UPDATE files SET present=0 WHERE title_id=?', 'sintel')
  assert.ok(
    catalogue(store, pedro, { library: 'true', favorite: 'true' }).some(
      (x) => x.id === 'sintel' && !x.available && x.completed,
    ),
  )
  setWatched(store, pedro, 'sintel', false)
  assert.equal(catalogue(store, pedro).find((x) => x.id === 'sintel')!.position, 0)
  assert.ok(requestDetails(store, pedro, 'sintel'))
})
test('next-up survives completing an episode and series watched controls are episode-scoped', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  await files(t, store)
  setWatched(store, pedro, 'film-club', true, 'film-club-1')
  assert.ok(feed(store, pedro).nextUp.some((x) => x.id === 'film-club'))
  assert.ok(!feed(store, sofia).nextUp.some((x) => x.id === 'film-club'))
  setWatched(store, pedro, 'film-club', true)
  assert.ok(catalogue(store, pedro).find((x) => x.id === 'film-club')!.completed)
  assert.ok(!feed(store, pedro).nextUp.some((x) => x.id === 'film-club'))
  setWatched(store, pedro, 'film-club', false, 'film-club-1')
  const episodes = catalogue(store, pedro).find((x) => x.id === 'film-club')!.episodes
  assert.equal(episodes[0].completed, false)
  assert.equal(episodes[1].completed, true)
  assert.throws(() => setWatched(store, pedro, 'film-club', true, 'invented'), /unavailable/)
})
test('season requests distinguish complete requested scope from partial shared availability', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  await files(t, store)
  store.run(
    "INSERT INTO episodes VALUES ('second-season','film-club',2,1,'An unavailable episode')",
  )
  requestTitle(store, pedro, 'film-club', [1])
  assert.equal(requestDetails(store, pedro, 'film-club').status, 'ready')
  requestTitle(store, sofia, 'film-club', [1, 2])
  const hers = requestDetails(store, sofia, 'film-club')
  assert.equal(hers.availability, 'partial')
  assert.equal(hers.status, 'partial')
  assert.equal(hers.title.available, true)
  assert.equal(hers.title.requestAvailability, 'partial')
  assert.ok(!feed(store, sofia).ready.some((t) => t.id === 'film-club'))
  assert.deepEqual(hers.seasons, [1, 2])
  assert.throws(() => requestTitle(store, pedro, 'film-club', []), /valid seasons/)
  assert.throws(() => requestTitle(store, pedro, 'film-club', [9]), /valid seasons/)
  assert.throws(() => requestTitle(store, pedro, 'sintel', [1]), /valid seasons/)
  const before = requestDetails(store, pedro, 'film-club').events.length
  requestTitle(store, pedro, 'film-club', [1])
  assert.equal(requestDetails(store, pedro, 'film-club').events.length, before)
  requestTitle(store, pedro, 'film-club', null)
  assert.equal(requestDetails(store, pedro, 'film-club').availability, 'partial')
  assert.ok(
    requestDetails(store, pedro, 'film-club').events.some((e) => e.kind === 'scope-updated'),
  )
})
test('next-up does not silently jump over a missing episode', async (t) => {
  const { store, pedro } = await fixture(t)
  await files(t, store)
  store.run("INSERT INTO episodes VALUES ('later','film-club',1,3,'A later episode')")
  store.run("UPDATE files SET episode_id='later' WHERE id='ep2'")
  setWatched(store, pedro, 'film-club', true, 'film-club-1')
  const title = catalogue(store, pedro).find((t) => t.id === 'film-club')!
  assert.equal(title.available, true)
  assert.equal(title.requestAvailability, 'partial')
  assert.equal(title.fileId, null)
  assert.ok(!feed(store, pedro).nextUp.some((t) => t.id === 'film-club'))
})

async function laterSeasons(t: TestContext) {
  const f = await fixture(t)
  await files(t, f.store)
  for (const [episode, season, number] of [
    ['five-one', 5, 1],
    ['five-two', 5, 2],
    ['six-one', 6, 1],
  ] as const)
    f.store.run(
      'INSERT INTO episodes VALUES (?,?,?,?,?)',
      episode,
      'film-club',
      season,
      number,
      `Season ${season} episode ${number}`,
    )
  for (const [season, count] of [
    [1, 2],
    [5, 2],
    [6, 1],
  ])
    f.store.run(
      'INSERT INTO title_seasons VALUES (?,?,?,?,1)',
      'film-club',
      season,
      `Season ${season}`,
      count,
    )
  f.store.run("UPDATE files SET episode_id='five-one',duration=120 WHERE id='ep1'")
  f.store.run("UPDATE files SET episode_id='five-two',duration=120 WHERE id='ep2'")
  requestTitle(f.store, f.pedro, 'film-club', [5])
  return { ...f, title: () => catalogue(f.store, f.pedro).find((x) => x.id === 'film-club')! }
}

test('later-season requests start in scope and actual profile activity owns resume and request links', async (t) => {
  const { store, pedro, sofia, title } = await laterSeasons(t)
  assert.equal(title().playEpisodeId, 'five-one')
  assert.equal(title().playbackAction, 'start')
  assert.equal(title().requestCompleted, false)
  assert.ok(feed(store, pedro).ready.some((x) => x.id === 'film-club'))
  assert.equal(
    catalogue(store, sofia).find((x) => x.id === 'film-club')!.playEpisodeId,
    'film-club-1',
  )
  saveProgress(store, pedro, 'film-club', 'five-two', 35, 120, false, 'later-two')
  saveProgress(store, pedro, 'film-club', 'five-one', 12, 120, false, 'later-one')
  saveProgress(store, pedro, 'film-club', 'five-two', 46, 120, false, 'later-two')
  // Neither insertion order nor second-resolution timestamps can select the old episode.
  store.run("UPDATE progress SET updated_at='2026-01-01 00:00:00' WHERE title_id='film-club'")
  assert.equal(title().playEpisodeId, 'five-two')
  assert.equal(title().position, 46)
  assert.equal(title().fileId, 'ep2')
  assert.equal(title().playbackAction, 'resume')
  assert.equal(requestEpisode(requestDetails(store, pedro, 'film-club')), 'five-two')
  const home = feed(store, pedro)
  assert.equal(home.continuing.find((x) => x.id === 'film-club')!.playEpisodeId, 'five-two')
  assert.equal(home.featured!.id, 'film-club')
  assert.ok(!feed(store, sofia).continuing.some((x) => x.id === 'film-club'))
  saveProgress(store, sofia, 'film-club', 'five-one', 9, 120, false)
  assert.equal(catalogue(store, sofia).find((x) => x.id === 'film-club')!.playEpisodeId, 'five-one')
  assert.equal(title().playEpisodeId, 'five-two')
})

test('later-season next-up follows chronology, stops at missing files and resumes replays', async (t) => {
  const { store, pedro, title } = await laterSeasons(t)
  saveProgress(store, pedro, 'film-club', 'five-one', 120, 120, true)
  assert.equal(title().playEpisodeId, 'five-two')
  assert.equal(title().playbackAction, 'next')
  assert.ok(feed(store, pedro).nextUp.some((x) => x.id === 'film-club'))
  store.run("UPDATE files SET present=0 WHERE id='ep2'")
  assert.equal(title().playEpisodeId, 'five-two')
  assert.equal(title().fileId, null)
  assert.equal(title().playbackAction, 'choose')
  assert.ok(!feed(store, pedro).nextUp.some((x) => x.id === 'film-club'))
  store.run("UPDATE files SET present=1 WHERE id='ep2'")
  saveProgress(store, pedro, 'film-club', 'five-two', 120, 120, true)
  assert.equal(title().playEpisodeId, 'six-one')
  assert.equal(title().playbackAction, 'choose')
  saveProgress(store, pedro, 'film-club', 'five-one', 3, 120, false, 'rewatch')
  assert.equal(title().playbackAction, 'resume')
  assert.equal(title().position, 3)
  assert.ok(feed(store, pedro).continuing.some((x) => x.id === 'film-club'))
  for (const position of [0.5, 119.5]) {
    saveProgress(store, pedro, 'film-club', 'five-one', position, 120, false, 'rewatch')
    assert.equal(title().position, position)
    assert.ok(feed(store, pedro).continuing.some((x) => x.id === 'film-club'))
  }
  store.run("UPDATE files SET present=0 WHERE id='ep1'")
  assert.equal(title().position, 119.5)
  assert.equal(title().playbackAction, 'choose')
  assert.ok(!feed(store, pedro).continuing.some((x) => x.id === 'film-club'))
  assert.equal(
    store.one(
      "SELECT COUNT(*) count FROM viewing_sessions WHERE profile_id='pedro' AND title_id='film-club'",
    )!.count,
    3,
  )
})

test('the ready shelf tracks requested-season completion independently of shared availability and whole-series history', async (t) => {
  const { store, pedro, sofia, title } = await laterSeasons(t)
  requestTitle(store, sofia, 'film-club', [5])
  setWatched(store, pedro, 'film-club', true, 'five-one')
  setWatched(store, pedro, 'film-club', true, 'five-two')
  assert.equal(title().requestCompleted, true)
  assert.equal(title().completed, false)
  assert.equal(title().requestAvailability, 'ready')
  assert.equal(title().requested, true)
  assert.equal(requestDetails(store, pedro, 'film-club').status, 'ready')
  assert.ok(!feed(store, pedro).ready.some((x) => x.id === 'film-club'))
  assert.ok(feed(store, sofia).ready.some((x) => x.id === 'film-club'))
  setWatched(store, pedro, 'film-club', false, 'five-one')
  assert.equal(title().playEpisodeId, 'five-one')
  assert.equal(title().position, 0)
  assert.equal(title().requestCompleted, false)
  assert.ok(feed(store, pedro).ready.some((x) => x.id === 'film-club'))
  setWatched(store, pedro, 'film-club', true, 'five-one')
  requestTitle(store, pedro, 'film-club', [5, 6])
  assert.equal(title().requestCompleted, false)
  assert.equal(title().requestAvailability, 'partial')
  store.run("UPDATE files SET present=0 WHERE title_id='film-club'")
  assert.equal(title().episodes.find((e) => e.id === 'five-two')!.completed, true)
  assert.equal(title().requested, true)
})

test('unloaded metadata blocks completion and next-up without skipping to another season', async (t) => {
  const { store, pedro, title } = await laterSeasons(t)
  setWatched(store, pedro, 'film-club', true, 'five-one')
  setWatched(store, pedro, 'film-club', true, 'five-two')
  store.run("UPDATE title_seasons SET loaded=0 WHERE title_id='film-club' AND number=5")
  assert.equal(title().requestCompleted, false)
  assert.equal(title().requestAvailability, 'partial')
  assert.equal(title().playEpisodeId, null)
  assert.equal(title().playbackAction, 'choose')
  assert.equal(title().playSeason, 5)
  assert.throws(() => setWatched(store, pedro, 'film-club', true), /Load all season/)
  const current = title().episodes.find((e) => e.id === 'five-two')!
  assert.equal(followingEpisode(title().episodes, title().seasons, current).episode, null)
  store.run(
    "UPDATE title_seasons SET loaded=1,episode_count=3 WHERE title_id='film-club' AND number=5",
  )
  assert.equal(title().requestCompleted, false)
  assert.equal(title().playEpisodeId, null)
  store.run("INSERT INTO episodes VALUES ('five-three','film-club',5,3,'Still missing')")
  assert.equal(title().playEpisodeId, 'five-three')
  assert.equal(title().fileId, null)
  assert.equal(
    followingEpisode(title().episodes, title().seasons, current).episode!.id,
    'five-three',
  )
})

test('whole-series resets start at the beginning and identical manual actions preserve activity order', async (t) => {
  const { store, pedro, title } = await laterSeasons(t)
  saveProgress(store, pedro, 'film-club', 'five-two', 27, 120, false)
  setWatched(store, pedro, 'film-club', false)
  assert.equal(title().playEpisodeId, 'film-club-1')
  const before = store.all(
    "SELECT * FROM progress WHERE profile_id='pedro' AND title_id='film-club' ORDER BY item_id",
  )
  const history = store.all(
    "SELECT * FROM viewing_sessions WHERE profile_id='pedro' AND title_id='film-club'",
  )
  setWatched(store, pedro, 'film-club', false)
  assert.deepEqual(
    store.all(
      "SELECT * FROM progress WHERE profile_id='pedro' AND title_id='film-club' ORDER BY item_id",
    ),
    before,
  )
  assert.deepEqual(
    store.all("SELECT * FROM viewing_sessions WHERE profile_id='pedro' AND title_id='film-club'"),
    history,
  )
})

test('native next-up does not cross an unknown numbered episode even when later files exist', async (t) => {
  const { store, pedro, title } = await laterSeasons(t)
  store.run("UPDATE episodes SET number=3 WHERE id='five-two'")
  saveProgress(store, pedro, 'film-club', 'five-one', 120, 120, true)
  assert.equal(title().playEpisodeId, null)
  assert.equal(title().playbackAction, 'choose')
  assert.equal(title().playSeason, 5)
  assert.ok(!feed(store, pedro).nextUp.some((x) => x.id === 'film-club'))
  assert.equal(
    followingEpisode(
      title().episodes,
      title().seasons,
      title().episodes.find((e) => e.id === 'five-one')!,
    ).blocked,
    true,
  )
})

test('ordinary resume can be outside the requested scope while request Watch remains personal', async (t) => {
  const { store, pedro, title } = await laterSeasons(t)
  saveProgress(store, pedro, 'film-club', 'five-two', 45, 120, false)
  saveProgress(store, pedro, 'film-club', 'film-club-1', 15, 120, false)
  assert.equal(title().playEpisodeId, 'film-club-1')
  assert.equal(title().requestEpisodeId, 'five-two')
  assert.equal(requestEpisode(requestDetails(store, pedro, 'film-club')), 'five-two')
  assert.equal(title().position, 15)
  assert.equal(title().playbackAction, 'choose')
  assert.equal(requestDetails(store, pedro, 'film-club').availability, 'ready')
})

test('continue watching sorts by latest native activity rather than release year', async (t) => {
  const { store, pedro } = await laterSeasons(t)
  saveProgress(store, pedro, 'film-club', 'five-one', 7, 120, false, 'recent-series')
  saveProgress(store, pedro, 'sintel', 'sintel', 5, 52, false, 'recent-movie')
  assert.deepEqual(
    feed(store, pedro)
      .continuing.slice(0, 2)
      .map((x) => x.id),
    ['sintel', 'film-club'],
  )
  saveProgress(store, pedro, 'film-club', 'five-one', 8, 120, false, 'recent-series')
  assert.deepEqual(
    feed(store, pedro)
      .continuing.slice(0, 2)
      .map((x) => x.id),
    ['film-club', 'sintel'],
  )
})

test('existing SQLite progress migrates intact and new activity order survives restart', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'progress-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'lantern.db')
  const original = new Store(path, { demo: true })
  await seedDemo(original)
  original.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,updated_at) VALUES ('pedro','film-club-1','film-club',12,120,'2026-01-01 00:00:00'),('pedro','film-club-2','film-club',31,120,'2026-01-02 00:00:00')",
  )
  original.db.exec('DROP INDEX progress_activity; ALTER TABLE progress DROP COLUMN activity_order')
  original.close()
  let store = new Store(path, { demo: true })
  const actor = { id: 'pedro', ageLimit: null } as Awaited<ReturnType<typeof fixture>>['pedro']
  assert.equal(
    catalogue(store, actor).find((x) => x.id === 'film-club')!.playEpisodeId,
    'film-club-2',
  )
  assert.deepEqual(
    store
      .all("SELECT item_id,position FROM progress WHERE title_id='film-club' ORDER BY item_id")
      .map((r) => [r.item_id, r.position]),
    [
      ['film-club-1', 12],
      ['film-club-2', 31],
    ],
  )
  saveProgress(store, actor, 'film-club', 'film-club-1', 23, 120, false, 'new-native-session')
  const order = store.one(
    "SELECT activity_order FROM progress WHERE profile_id='pedro' AND item_id='film-club-1'",
  )!.activity_order
  assert.ok(order > 0)
  store.close()
  store = new Store(path, { demo: true })
  t.after(() => store.close())
  assert.equal(
    catalogue(store, actor).find((x) => x.id === 'film-club')!.playEpisodeId,
    'film-club-1',
  )
  assert.equal(
    store.one(
      "SELECT activity_order FROM progress WHERE profile_id='pedro' AND item_id='film-club-1'",
    )!.activity_order,
    order,
  )
  assert.equal(
    store.one("SELECT position FROM viewing_sessions WHERE session_key='new-native-session'")!
      .position,
    23,
  )
})
test('approval policy, reasoned decisions and re-requesting are native and admin enforced', async (t) => {
  const { store, pedro, sofia, cookie, device } = await fixture(t)
  setRequestPolicy(store, pedro, 'demo-household', true)
  assert.ok(requestContext(store, sofia, 'cosmos-laundromat').requiresApproval)
  requestTitle(store, sofia, 'cosmos-laundromat')
  const request = requestDetails(store, sofia, 'cosmos-laundromat')
  assert.equal(request.status, 'pending-approval')
  assert.ok(
    managedRequests(store, pedro).some(
      (r) => r.id === request.id && r.requestedBy.name === 'Maya',
    ),
  )
  assert.throws(() => managedRequests(store, sofia), /household owner/)
  assert.throws(() => reviewRequest(store, sofia, request.id, 'approved', ''), /household owner/)
  assert.throws(() => reviewRequest(store, pedro, request.id, 'declined', ''), /reason/)
  reviewRequest(store, pedro, request.id, 'declined', 'Choose a different edition.')
  assert.equal(requestDetails(store, sofia, 'cosmos-laundromat').review.note, 'Choose a different edition.')
  assert.equal(requestDetails(store, sofia, 'cosmos-laundromat').status, 'declined')
  requestTitle(store, sofia, 'cosmos-laundromat')
  assert.equal(requestDetails(store, sofia, 'cosmos-laundromat').id, request.id)
  assert.equal(requestDetails(store, sofia, 'cosmos-laundromat').status, 'pending-approval')
  reviewRequest(store, pedro, request.id, 'approved', 'Looks good.')
  assert.equal(requestDetails(store, sofia, 'cosmos-laundromat').status, 'requested')
  await selectProfile(store, device, 'sofia')
  assert.equal((await handleRequest(store, req('manage/requests', cookie))).status, 403)
  assert.equal(
    (
      await handleRequest(
        store,
        req(`manage/review/${request.id}`, cookie, 'POST', { state: 'declined', note: 'No.' }),
      )
    ).status,
    403,
  )
  withdrawRequest(store, sofia, 'cosmos-laundromat')
  assert.throws(() => reviewRequest(store, pedro, request.id, 'approved', ''), /withdrawn/)
})
test('legacy progress verifies the active profile after acquiring the write lock', async (t) => {
  const { store, cookie, device } = await fixture(t)
  const before = store.all("SELECT * FROM progress WHERE item_id='sintel' ORDER BY profile_id")
  const transaction = store.transaction.bind(store)
  store.transaction = (work) => {
    store.run("UPDATE devices SET active_profile_id='sofia' WHERE token=?", device)
    return transaction(work)
  }
  const response = await handleRequest(
    store,
    req('progress/sintel', cookie, 'POST', {
      itemId: 'sintel',
      position: 10,
      duration: 100,
      completed: false,
    }),
  )
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'The active profile changed.' })
  assert.deepEqual(
    store.all("SELECT * FROM progress WHERE item_id='sintel' ORDER BY profile_id"),
    before,
  )
})
test('review and withdrawal recheck interest state after acquiring the write lock', async (t) => {
  const { store, pedro, sofia } = await fixture(t)
  requestTitle(store, sofia, 'cosmos-laundromat')
  const request = requestDetails(store, sofia, 'cosmos-laundromat')
  const transaction = store.transaction.bind(store)
  store.transaction = (work) => {
    store.run('UPDATE interests SET withdrawn=1 WHERE id=?', request.id)
    return transaction(work)
  }
  assert.throws(() => reviewRequest(store, pedro, request.id, 'declined', 'Later'), /withdrawn/)
  store.run('UPDATE interests SET withdrawn=0 WHERE id=?', request.id)
  withdrawRequest(store, sofia, 'cosmos-laundromat')
  assert.equal(
    store.one("SELECT COUNT(*) n FROM request_events WHERE kind IN ('withdrawn','declined')")!.n,
    0,
  )
})
test('M3U parsing handles quoted commas, relative paths, groups and rejects unsupported sources', () => {
  const channels = parseM3u(
    '#EXTM3U\n#EXTINF:-1 tvg-id="news" tvg-name="News, One" group-title="News",News, One\n/live.m3u8?token=fixture\n#EXTINF:-1 tvg-id="radio",Radio\n#EXTGRP:Audio\nhttps://media.example/radio.m3u8\n#EXTINF:-1,Unsupported\nudp://239.0.0.1:1234',
    'https://media.example/channels.m3u',
  )
  assert.equal(channels.length, 2)
  assert.equal(channels[0].name, 'News, One')
  assert.equal(channels[0].group, 'News')
  assert.equal(channels[0].url, 'https://media.example/live.m3u8?token=fixture')
  assert.equal(channels[1].group, 'Audio')
  assert.throws(() => parseM3u('not a playlist'), /extended M3U/)
  assert.throws(() => parseM3u('#EXTM3U\n#EXTINF:-1,Bad\nfile:///etc/passwd'), /No supported/)
})
test('XMLTV timezone conversion, missing stop inference and XML entity restrictions', () => {
  assert.equal(xmltvTime('20261025120000 +0100'), '2026-10-25T11:00:00.000Z')
  assert.equal(xmltvTime('20261025120000'), '2026-10-25T12:00:00.000Z')
  assert.equal(xmltvTime('20260230120000 +0000'), null)
  const guide = parseXmltv(
    '<?xml version="1.0"?><!DOCTYPE tv SYSTEM "xmltv.dtd"><tv><programme channel="news" start="20261025120000 +0100"><title>News &amp; Weather</title></programme><programme channel="news" start="20261025130000 +0100" stop="20261025140000 +0100"><title>Later</title></programme></tv>',
  )
  assert.equal(guide[0].title, 'News & Weather')
  assert.equal(guide[0].end, guide[1].start)
  assert.throws(() => parseXmltv('<!DOCTYPE tv [<!ENTITY x "boom">]><tv/>'), /entity/)
  assert.throws(() => parseXmltv('<tv><programme></tv>'), /valid XML/)
})
async function provider(t: TestContext, options: { basic?: boolean; gzip?: boolean } = {}) {
  let failed = false,
    badGuide = false
  const now = new Date(Date.now() - 60000)
      .toISOString()
      .replace(/[-:T.Z]/g, '')
      .slice(0, 14),
    later = new Date(Date.now() + 3600000)
      .toISOString()
      .replace(/[-:T.Z]/g, '')
      .slice(0, 14)
  const server = createServer((request, response) => {
    if (
      options.basic &&
      request.headers.authorization !== `Basic ${Buffer.from('public:fixture').toString('base64')}`
    ) {
      response.statusCode = 401
      response.end()
      return
    }
    const path = request.url!.split('?')[0]
    if (path === '/channels.m3u') {
      response.setHeader('Content-Type', 'text/plain')
      response.end(
        failed
          ? 'bad playlist'
          : `#EXTM3U\n#EXTINF:-1 tvg-id="news" group-title="News",Test News\n${options.basic ? '' : origin}/master.m3u8?token=fixture-provider-token`,
      )
    } else if (path === '/guide.xml') {
      response.setHeader('Content-Type', options.gzip ? 'application/gzip' : 'application/xml')
      const text = badGuide
        ? 'bad guide'
        : `<tv><programme channel="news" start="${now} +0000" stop="${later} +0000"><title>On now</title><desc>Fixture programme</desc></programme></tv>`
      response.end(options.gzip ? gzipSync(text) : text)
    } else if (path === '/master.m3u8') {
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      response.end(
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nvariant/main.m3u8',
      )
    } else if (path === '/variant/main.m3u8') {
      response.setHeader('Content-Type', 'application/vnd.apple.mpegurl')
      response.end(
        '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-KEY:METHOD=AES-128,URI="../key.bin"\n#EXT-X-MAP:URI="../init.mp4"\n#EXTINF:4,\n../segment.ts\n#EXT-X-ENDLIST',
      )
    } else if (path === '/key.bin') {
      response.setHeader('Content-Type', 'application/octet-stream')
      response.end(Buffer.alloc(16))
    } else if (path === '/init.mp4' || path === '/segment.ts') {
      response.setHeader('Content-Type', path.endsWith('mp4') ? 'video/mp4' : 'video/mp2t')
      response.end('media-fixture')
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  return {
    origin,
    fail: () => {
      failed = true
    },
    badGuide: () => {
      badGuide = true
    },
  }
}
test('IPTV import keeps provider URLs server-side, preserves channel policy and personal favourites', async (t) => {
  const { store, pedro, sofia, kids } = await fixture(t),
    source = await provider(t)
  store.options.iptvPlaylist = `${source.origin}/channels.m3u`
  store.options.iptvGuide = `${source.origin}/guide.xml`
  await refreshTv(store, true)
  const guide = await tvGuide(store, pedro),
    channel = guide.channels[0]
  assert.equal(channel.name, 'Test News')
  assert.equal(channel.now?.title, 'On now')
  assert.ok(channel.available)
  assert.ok(!JSON.stringify(guide).includes('fixture-provider-token'))
  assert.ok(!JSON.stringify(store.all('SELECT * FROM tv_channels')).includes(source.origin))
  assert.equal((await tvGuide(store, kids)).channels.length, 0)
  classifyChannel(store, pedro, channel.id, 6)
  favoriteChannel(store, pedro, channel.id, true)
  assert.equal((await tvGuide(store, pedro, { favorite: 'true' })).channels.length, 1)
  assert.equal((await tvGuide(store, sofia, { favorite: 'true' })).channels.length, 0)
  await refreshTv(store, true)
  assert.equal((await tvGuide(store, kids)).channels[0].ageRating, 6)
  assert.equal((await tvGuide(store, pedro, { favorite: 'true' })).channels[0].id, channel.id)
  source.badGuide()
  await refreshTv(store, true)
  assert.equal((await tvChannel(store, pedro, channel.id)).now?.title, 'On now')
  assert.match((await tvGuide(store, pedro)).warning!, /guide/)
  source.fail()
  await refreshTv(store, true)
  assert.ok((await tvChannel(store, pedro, channel.id)).available)
  assert.match((await tvGuide(store, pedro)).warning!, /could not be refreshed/)
})
test('authenticated HLS rewrites variant, key, map and segment URLs; tokens cannot cross profiles', async (t) => {
  const { store, pedro, cookie, device } = await fixture(t),
    source = await provider(t)
  store.options.iptvPlaylist = `${source.origin}/channels.m3u`
  const channel = (await tvGuide(store, pedro)).channels[0]
  assert.equal((await handleRequest(store, req(`tv/stream/${channel.id}`))).status, 401)
  const master = await handleRequest(store, req(`tv/stream/${channel.id}`, cookie))
  assert.equal(master.status, 200)
  const text = await master.text()
  const repeated = await (await handleRequest(store, req(`tv/stream/${channel.id}`, cookie))).text()
  assert.equal(repeated, text, 'Repeated playlist refreshes keep resource URLs stable')
  const head = await handleRequest(store, req(`tv/stream/${channel.id}`, cookie, 'HEAD'))
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')
  assert.ok(!text.includes(source.origin))
  assert.ok(!text.includes('fixture-provider-token'))
  const variant = text.split('\n').find((line) => line.startsWith('/api/'))!
  const playlist = await (await handleRequest(store, req(variant.slice(5), cookie))).text()
  const uris = [...playlist.matchAll(/URI="([^"]+)"/g)].map((m) => m[1])
  const segment = playlist.split('\n').find((line) => line.startsWith('/api/'))!
  for (const uri of [...uris, segment])
    assert.equal((await handleRequest(store, req(uri.slice(5), cookie))).status, 200)
  const broken = new URL(segment, 'http://lantern.local')
  broken.searchParams.set('resource', 'tampered')
  assert.equal(
    (await handleRequest(store, req(broken.pathname.slice(5) + broken.search, cookie))).status,
    403,
  )
  await selectProfile(store, device, 'sofia')
  assert.equal((await handleRequest(store, req(segment.slice(5), cookie))).status, 409)
  const copied = new URL(segment, 'http://lantern.local')
  copied.searchParams.set('profile', 'sofia')
  assert.equal(
    (await handleRequest(store, req(copied.pathname.slice(5) + copied.search, cookie))).status,
    403,
  )
})
test('IPTV Basic authentication follows same-origin resources and compressed guides are decoded', async (t) => {
  const { store, pedro, cookie } = await fixture(t),
    source = await provider(t, { basic: true, gzip: true })
  const origin = source.origin.replace('http://', 'http://public:fixture@')
  store.options.iptvPlaylist = `${origin}/channels.m3u`
  store.options.iptvGuide = `${origin}/guide.xml`
  const channel = (await tvGuide(store, pedro)).channels[0]
  assert.equal(channel.now?.title, 'On now')
  const master = await (await handleRequest(store, req(`tv/stream/${channel.id}`, cookie))).text()
  assert.ok(!master.includes('public:fixture'))
  const variant = master.split('\n').find((line) => line.startsWith('/api/'))!
  const playlist = await (await handleRequest(store, req(variant.slice(5), cookie))).text()
  const segment = playlist.split('\n').find((line) => line.startsWith('/api/'))!
  assert.equal((await handleRequest(store, req(segment.slice(5), cookie))).status, 200)
})
test('IPTV stream host allowlist is enforced and unconfigured/demo catalogues stay separate', async (t) => {
  const { store, pedro, kids, cookie } = await fixture(t)
  const demo = await tvGuide(store, pedro)
  assert.equal(demo.source, 'demo')
  assert.equal(demo.channels.length, 2)
  assert.equal((await tvGuide(store, kids)).channels.length, 1)
  const source = await provider(t)
  store.options.iptvPlaylist = `${source.origin}/channels.m3u`
  const guide = await tvGuide(store, pedro)
  assert.equal(guide.channels.length, 1)
  assert.ok(!guide.channels[0].sample)
  const server = createServer((_, response) =>
    response.end('#EXTM3U\n#EXTINF:-1,Forbidden\nhttp://other-host.invalid/live.m3u8'),
  )
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  store.options.iptvPlaylist = `http://127.0.0.1:${(server.address() as { port: number }).port}/list`
  await refreshTv(store, true)
  const forbidden = (await tvGuide(store, pedro)).channels[0]
  assert.equal(forbidden.available, false)
  assert.equal((await handleRequest(store, req(`tv/stream/${forbidden.id}`, cookie))).status, 403)
  store.options.iptvPlaylist = undefined
  store.options.demo = false
  assert.equal((await tvGuide(store, pedro)).source, 'not-configured')
  assert.equal((await tvGuide(store, pedro)).channels.length, 0)
})
