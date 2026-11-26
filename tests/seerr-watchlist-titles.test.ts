import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store, id } from '../src/server/store.ts'
import { configureAutomation } from '../src/server/jobs.ts'
import { profileDto } from '../src/server/domain.ts'
import { setWatchLater } from '../src/server/collections.ts'
import { optInNotificationDelivery } from '../src/server/notification-delivery.ts'
import { bindExternalIdentity } from '../src/server/external-identities.ts'
import { INSTANCE, TMDB, seerrFixture } from './helpers/seerr-migration.ts'

type Fixture = Awaited<ReturnType<typeof seerrFixture>>
type Entry = Record<string, unknown>
type Answer = { status: number; type?: string; body?: string; headers?: Record<string, string> }
type Detail = Entry | Answer | ((attempt: number) => Entry | Answer)

const W = 'manage/seerr-migration/watchlists'
const S3B_VIEW_KEYS = [
  'id',
  'state',
  'step',
  'serverName',
  'problem',
  'createdAt',
  'updatedAt',
  'completedAt',
  'digest',
  'confirmed',
  'people',
  'counts',
  'completeReplacement',
  'progress',
]
const UNANSWERED = 'Seerr could not answer this read. Try again shortly.'

const profileOf = (store: Store, profileId: string) =>
  profileDto(
    store.one(
      `SELECT p.*,a.name account_name,a.age_limit account_age_limit,a.can_request account_can_request,a.can_record account_can_record
       FROM profiles p JOIN accounts a ON a.id=p.account_id WHERE p.id=?`,
      profileId,
    )!,
  )

let rowId = 5000
const stored = (tmdbId: number, mediaType: 'movie' | 'tv'): Entry => ({
  id: rowId++,
  ratingKey: '',
  mediaType,
  title: `stored ${tmdbId}`,
  tmdbId,
  createdAt: '2024-05-01T10:00:00.000Z',
  updatedAt: '2024-05-01T10:00:00.000Z',
})

const json = (value: unknown): Answer => ({
  status: 200,
  type: 'application/json',
  body: JSON.stringify(value),
})

const film = (tmdbId: number, extra: Entry = {}): Entry => ({
  id: tmdbId,
  adult: false,
  title: `Film ${tmdbId}`,
  originalTitle: `Film ${tmdbId}`,
  originalLanguage: 'en',
  overview: `Film ${tmdbId} overview.`,
  releaseDate: '2021-03-04',
  runtime: 101,
  posterPath: `/p${tmdbId}.jpg`,
  backdropPath: `/b${tmdbId}.jpg`,
  genres: [{ id: 18, name: 'Drama' }],
  releases: {
    results: [{ iso_3166_1: 'PT', release_dates: [{ certification: 'M/12' }] }],
  },
  externalIds: { imdbId: `tt${String(tmdbId).padStart(7, '0')}` },
  ...extra,
})

const show = (tmdbId: number, extra: Entry = {}): Entry => ({
  id: tmdbId,
  name: `Show ${tmdbId}`,
  originalName: `Show ${tmdbId}`,
  originalLanguage: 'en',
  overview: `Show ${tmdbId} overview.`,
  firstAirDate: '2019-09-09',
  contentRatings: { results: [{ iso_3166_1: 'PT', rating: '12' }] },
  seasons: [{ seasonNumber: 1, episodeCount: 8, name: 'Season 1' }],
  externalIds: { imdbId: `tt${String(tmdbId).padStart(7, '0')}` },
  ...extra,
})

function serve(f: Fixture, lists: Record<string, Entry[]>, details: Record<string, Detail> = {}) {
  const attempts = new Map<string, number>()
  f.seerr.override = (path, url) => {
    const list = /^\/api\/v1\/user\/(\d+)\/watchlist$/.exec(path)
    if (list) {
      const page = Number(url.searchParams.get('page') ?? 1)
      const source = lists[list[1]]
      if (!source) return { status: 404, body: '{"message":"User not found"}' }
      return json({
        page,
        totalPages: Math.ceil(source.length / 20),
        totalResults: source.length,
        results: source.slice((page - 1) * 20, page * 20),
      })
    }
    const detail = /^\/api\/v1\/(movie|tv)\/(\d+)$/.exec(path)
    if (!detail) return null
    const key = `${detail[1]}:${detail[2]}`
    const answer = details[key]
    if (answer === undefined) return null
    const attempt = (attempts.get(key) ?? 0) + 1
    attempts.set(key, attempt)
    const value = typeof answer === 'function' ? answer(attempt) : answer
    return 'status' in value && typeof value.status === 'number' && !('id' in value)
      ? (value as Answer)
      : json(value)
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

async function drive(f: Fixture, moveId: string) {
  let view = (await f.call(`${W}/${moveId}`)).body
  for (let guard = 0; guard < 400 && ['reading', 'applying'].includes(view.state); guard++) {
    const result = await f.call(`${W}/${moveId}/steps`, 'POST', { step: view.step + 1 })
    if (result.status !== 200) throw new Error(`step ${result.status} ${result.text}`)
    view = result.body.move
  }
  return view
}

async function reviewed(f: Fixture, body: unknown = { createTitles: true }) {
  const started = await f.call(W, 'POST', body)
  assert.equal(started.status, 201, started.text)
  const view = await drive(f, started.body.id)
  assert.equal(view.state, 'review', JSON.stringify(view))
  return view
}

async function itemsOf(f: Fixture, moveId: string) {
  const all = new Map<string, any>()
  for (let offset = 0; ; offset += 100) {
    const page = await f.call(`${W}/${moveId}/items?filter=all&offset=${offset}`)
    assert.equal(page.status, 200, page.text)
    for (const i of page.body.items) all.set(`${i.sourceUserId}:${i.kind}:${i.tmdbId}`, i)
    if (offset + 100 >= page.body.total) return all
  }
}

const outcome = (items: Map<string, any>, key: string) => items.get(key)?.outcome

const confirm = (f: Fixture, moveId: string, digest: string) =>
  f.call(`${W}/${moveId}/confirm`, 'POST', { digest, acknowledge: true })

async function applied(f: Fixture, view: any) {
  const confirmed = await confirm(f, view.id, view.digest)
  assert.equal(confirmed.status, 200, confirmed.text)
  const done = await drive(f, view.id)
  assert.equal(done.state, 'completed', JSON.stringify(done))
  return done
}

const detailReads = (f: Fixture) =>
  f.seerr.log.filter((l) => /^\/api\/v1\/(movie|tv)\//.test(l.path)).map((l) => l.path)

const titleCount = (f: Fixture) => Number(f.store.one('SELECT COUNT(*) n FROM titles')!.n)

const titleByTmdb = (f: Fixture, kind: string, tmdbId: number) =>
  f.store.all(
    "SELECT * FROM titles WHERE kind=? AND json_extract(external_ids,'$.tmdb')=?",
    kind,
    tmdbId,
  )

const watchLater = (f: Fixture, profileId: string) =>
  f.store
    .all('SELECT title_id FROM watchlist WHERE profile_id=? ORDER BY title_id', profileId)
    .map((r) => r.title_id as string)

const SIDE_EFFECT_TABLES = [
  'interests',
  'request_decisions',
  'request_events',
  'download_jobs',
  'notifications',
  'favorites',
  'progress',
  'viewing_sessions',
  'files',
  'episodes',
]

const effectCounts = (store: Store) =>
  Object.fromEntries(
    SIDE_EFFECT_TABLES.map((table) => [
      table,
      Number(store.one(`SELECT COUNT(*) n FROM ${table}`)!.n),
    ]),
  )

function noEffects(f: Fixture, before: Record<string, number>) {
  assert.deepEqual(effectCounts(f.store), before)
  assert.deepEqual(
    f.effects.acquisition.filter((c) => /\/(prowlarr|qb)\//.test(c)),
    [],
  )
  assert.equal(f.effects.notifications.length, 0)
  assert.deepEqual(
    f.seerr.log.filter((l) => l.method !== 'GET'),
    [],
  )
  if (f.store.one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='request_import_holds'"))
    assert.equal(Number(f.store.one('SELECT COUNT(*) n FROM request_import_holds')!.n), 0)
}

function prepare(f: Fixture) {
  const automation = {
    acquisition: true,
    library: false,
    iptv: false,
    searchMinutes: 30,
    libraryMinutes: 60,
    iptvMinutes: 360,
  }
  configureAutomation(f.store, profileOf(f.store, f.owner), automation)
  optInNotificationDelivery(f.store, profileOf(f.store, f.owner))
  return effectCounts(f.store)
}

test('without the option a move is unchanged: no title details are read, missing titles stay listed and the view has no new fields', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  serve(f, {
    '1': [stored(TMDB.dune, 'movie'), stored(TMDB.expanse, 'tv'), stored(TMDB.heat, 'movie')],
  })
  const titles = titleCount(f)
  for (const body of [{}, { createTitles: false }]) {
    const view = await reviewed(f, body)
    assert.deepEqual(Object.keys(view), S3B_VIEW_KEYS)
    const items = await itemsOf(f, view.id)
    assert.equal(outcome(items, `1:movie:${TMDB.dune}`), 'title-not-in-lantern')
    assert.equal(outcome(items, `1:series:${TMDB.expanse}`), 'title-not-in-lantern')
    const done = await applied(f, view)
    assert.deepEqual(Object.keys(done), S3B_VIEW_KEYS)
    assert.equal(done.completeReplacement, false)
  }
  assert.deepEqual(detailReads(f), [])
  assert.equal(titleCount(f), titles)
  assert.equal(Number(f.store.one('SELECT COUNT(*) n FROM seerr_watchlist_titles')!.n), 0)
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM seerr_watchlist_moves WHERE create_titles=1')!.n),
    0,
  )
  assert.equal((await f.call(W, 'POST', { createTitles: 'yes' })).status, 400)
  assert.equal((await f.call(W, 'POST', { createTitles: true, extra: 1 })).status, 400)
  const sofia = await f.callAs(f.sofiaRaw, f.sofia, W, 'POST', { createTitles: true })
  assert.equal(sofia.status, 403)
  noEffects(f, before)
})

test('exact missing films and series are described once, created once as metadata only, and put on each eligible person’s Watch later', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  link(f, '4', f.kid)
  serve(
    f,
    {
      '1': [
        stored(TMDB.dune, 'movie'),
        stored(TMDB.expanse, 'tv'),
        stored(TMDB.expanse, 'movie'),
        stored(TMDB.unrated, 'movie'),
        stored(TMDB.heat, 'movie'),
      ],
      '2': [stored(TMDB.dune, 'movie')],
      '4': [stored(TMDB.dune, 'movie'), stored(TMDB.unrated, 'movie')],
    },
    { [`movie:${TMDB.expanse}`]: { status: 404, body: '{"message":"Not found"}' } },
  )
  const titles = titleCount(f)
  const view = await reviewed(f)
  assert.equal(view.createTitles, true)
  assert.equal(view.country, 'PT')
  assert.deepEqual(view.titles.counts, { described: 3, missing: 1 })
  assert.equal(view.titles.total, 4)
  assert.equal(view.titles.toCreate, 3)
  assert.equal(view.titles.failure, null)
  assert.deepEqual(
    detailReads(f).sort(),
    [
      `/api/v1/movie/${TMDB.dune}`,
      `/api/v1/movie/${TMDB.expanse}`,
      `/api/v1/movie/${TMDB.unrated}`,
      `/api/v1/tv/${TMDB.expanse}`,
    ].sort(),
  )
  assert.equal(titleCount(f), titles)
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, `1:movie:${TMDB.dune}`), 'create')
  assert.equal(items.get(`1:movie:${TMDB.dune}`).titleName, 'Dune: Part Two')
  assert.equal(items.get(`1:movie:${TMDB.dune}`).titleId, null)
  assert.equal(outcome(items, `1:series:${TMDB.expanse}`), 'create')
  assert.equal(outcome(items, `1:movie:${TMDB.expanse}`), 'title-missing-in-seerr')
  assert.equal(outcome(items, `1:movie:${TMDB.unrated}`), 'create')
  assert.equal(outcome(items, `1:movie:${TMDB.heat}`), 'add')
  assert.equal(outcome(items, `2:movie:${TMDB.dune}`), 'create')
  assert.equal(outcome(items, `4:movie:${TMDB.dune}`), 'not-classified-for-profile')
  assert.equal(outcome(items, `4:movie:${TMDB.unrated}`), 'not-classified-for-profile')

  const done = await applied(f, view)
  assert.equal(done.completeReplacement, false)
  assert.equal(done.counts.created, 4)
  assert.equal(titleCount(f), titles + 3)
  const [dune] = titleByTmdb(f, 'movie', TMDB.dune)
  const [expanse] = titleByTmdb(f, 'series', TMDB.expanse)
  const [unrated] = titleByTmdb(f, 'movie', TMDB.unrated)
  assert.deepEqual(titleByTmdb(f, 'movie', TMDB.expanse), [])
  assert.deepEqual(JSON.parse(dune.external_ids), { tmdb: TMDB.dune, imdb: 'tt0693134' })
  assert.equal(dune.age_rating, 12)
  assert.equal(dune.name, 'Dune: Part Two')
  assert.equal(dune.duration, 166 * 60)
  assert.deepEqual(JSON.parse(expanse.external_ids), {
    tmdb: TMDB.expanse,
    imdb: 'tt3230854',
    tvdb: 280619,
  })
  assert.equal(expanse.age_rating, 16)
  assert.equal(unrated.age_rating, null)
  assert.deepEqual(
    f.store
      .all(
        'SELECT number,episode_count FROM title_seasons WHERE title_id=? ORDER BY number',
        expanse.id,
      )
      .map((s) => [s.number, s.episode_count]),
    [
      [1, 10],
      [2, 13],
    ],
  )
  for (const title of [dune, expanse, unrated]) {
    const metadata = f.store.one('SELECT * FROM title_metadata WHERE title_id=?', title.id)!
    assert.equal(metadata.provider_id, JSON.parse(title.external_ids).tmdb)
    assert.doesNotMatch(JSON.stringify([title, metadata]), /127\.0\.0\.1|api\/v1|X-Api-Key|MTcz/)
    const dto = await f.call(`titles/${title.id}`)
    assert.equal(dto.status, 200, dto.text)
    assert.equal(dto.body.available, false)
    assert.equal(dto.body.playable, null)
  }
  assert.deepEqual(
    f.store
      .all(
        'SELECT kind,tmdb_id,title_id,actor_id FROM seerr_watchlist_creation_events ORDER BY seq',
      )
      .map((e) => [e.kind, e.tmdb_id, e.title_id, e.actor_id])
      .sort(),
    [
      ['movie', TMDB.dune, dune.id, f.owner],
      ['movie', TMDB.unrated, unrated.id, f.owner],
      ['series', TMDB.expanse, expanse.id, f.owner],
    ].sort(),
  )
  assert.deepEqual(watchLater(f, f.owner), [dune.id, expanse.id, unrated.id, f.titles.heat].sort())
  assert.deepEqual(watchLater(f, f.sofia), [dune.id])
  assert.deepEqual(watchLater(f, f.kid), [])
  const finished = await itemsOf(f, view.id)
  assert.equal(outcome(finished, `1:movie:${TMDB.dune}`), 'created')
  assert.equal(outcome(finished, `2:movie:${TMDB.dune}`), 'created')
  assert.equal(
    Number(
      f.store.one(
        "SELECT COUNT(*) n FROM seerr_watch_later_ownership WHERE state='owned' AND title_id=?",
        dune.id,
      )!.n,
    ),
    2,
  )

  const reads = detailReads(f).length
  const again = await reviewed(f)
  assert.deepEqual(detailReads(f).slice(reads), [`/api/v1/movie/${TMDB.expanse}`])
  assert.deepEqual(again.titles.counts, { missing: 1 })
  const second = await itemsOf(f, again.id)
  assert.equal(outcome(second, `1:movie:${TMDB.dune}`), 'kept')
  assert.equal(second.get(`1:movie:${TMDB.dune}`).titleId, dune.id)
  assert.equal(outcome(second, `2:movie:${TMDB.dune}`), 'kept')
  await applied(f, again)
  assert.equal(titleCount(f), titles + 3)
  noEffects(f, before)
})

test('unreadable, adult, mismatched, unnamed and identity-conflicting descriptions are refused precisely and nothing is invented', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  const heldImdb = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Held IMDb','movie',2001,12,?)",
    heldImdb,
    JSON.stringify({ imdb: 'tt0800003' }),
  )
  const heldTvdb = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Held TVDB','series',2001,12,?)",
    heldTvdb,
    JSON.stringify({ tvdb: 4004 }),
  )
  const native = f.store.all(
    'SELECT * FROM titles WHERE id IN (?,?) ORDER BY id',
    heldImdb,
    heldTvdb,
  )
  serve(
    f,
    {
      '1': [
        stored(800001, 'movie'),
        stored(800002, 'movie'),
        stored(800003, 'movie'),
        stored(800004, 'tv'),
        stored(800005, 'tv'),
        stored(800006, 'movie'),
        stored(800007, 'movie'),
        stored(800008, 'tv'),
      ],
    },
    {
      'movie:800001': film(800099),
      'movie:800002': film(800002, { adult: true }),
      'movie:800003': film(800003),
      'tv:800004': show(800004, { externalIds: { imdbId: 'tt9800004', tvdbId: 4004 } }),
      'tv:800005': show(800005, { externalIds: { imdbId: 'tt9800005', tvdbId: '123' } }),
      'movie:800006': film(800006, { title: null }),
      'movie:800007': { status: 200, type: 'application/json', body: '{"id":"800007"' },
      'tv:800008': show(800008, { externalIds: { imdbId: 'tt9800008', tvdbId: 3.5 } }),
    },
  )
  const titles = titleCount(f)
  const step = async () => {
    const started = await f.call(W, 'POST', { createTitles: true })
    let view = started.body
    for (;;) {
      const result = await f.call(`${W}/${view.id}/steps`, 'POST', { step: view.step + 1 })
      if (result.status !== 200) return { result, view }
      view = result.body.move
      if (view.state !== 'reading') return { result, view }
    }
  }
  const malformed = await step()
  assert.equal(malformed.result.status, 502)
  assert.equal(
    f.store.one("SELECT state FROM seerr_watchlist_titles WHERE kind='movie' AND tmdb_id=800007")!
      .state,
    'wanted',
  )
  assert.equal((await f.call(`${W}/${malformed.view.id}/cancel`, 'POST', {})).status, 200)
  serve(
    f,
    {
      '1': [
        stored(800001, 'movie'),
        stored(800002, 'movie'),
        stored(800003, 'movie'),
        stored(800004, 'tv'),
        stored(800005, 'tv'),
        stored(800006, 'movie'),
        stored(800008, 'tv'),
        stored(800009, 'movie'),
        stored(800012, 'tv'),
        stored(800014, 'tv'),
      ],
    },
    {
      'movie:800001': film(800099),
      'movie:800002': film(800002, { adult: true }),
      'movie:800003': film(800003),
      'tv:800004': show(800004, { externalIds: { imdbId: 'tt9800004', tvdbId: 4004 } }),
      'tv:800005': show(800005, { externalIds: { imdbId: 'tt9800005', tvdbId: '123' } }),
      'movie:800006': film(800006, { title: null }),
      'tv:800008': show(800008, { externalIds: { imdbId: 'tt9800008', tvdbId: 3.5 } }),
      'movie:800009': film(800009, { title: '   ', name: 'Named Instead' }),
      'tv:800012': show(800012, { name: '\t ' }),
      'tv:800014': show(800014, { name: ' ', title: 'Titled Instead' }),
    },
  )
  const view = await reviewed(f)
  assert.deepEqual(view.titles.counts, { unreadable: 5, adult: 1, described: 4 })
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, '1:movie:800001'), 'title-unreadable')
  assert.equal(outcome(items, '1:movie:800002'), 'title-adult')
  assert.equal(outcome(items, '1:movie:800003'), 'title-identity-conflict')
  assert.equal(outcome(items, '1:series:800004'), 'title-identity-conflict')
  assert.equal(outcome(items, '1:series:800005'), 'create')
  assert.equal(outcome(items, '1:movie:800006'), 'title-unreadable')
  assert.equal(outcome(items, '1:series:800008'), 'create')
  assert.equal(outcome(items, '1:movie:800009'), 'title-unreadable')
  assert.equal(outcome(items, '1:series:800012'), 'title-unreadable')
  assert.equal(outcome(items, '1:series:800014'), 'title-unreadable')
  assert.equal(view.titles.toCreate, 2)
  const done = await applied(f, view)
  assert.equal(done.completeReplacement, false)
  assert.equal(titleCount(f), titles + 2)
  assert.deepEqual(JSON.parse(titleByTmdb(f, 'series', 800005)[0].external_ids), {
    tmdb: 800005,
    imdb: 'tt9800005',
  })
  assert.deepEqual(JSON.parse(titleByTmdb(f, 'series', 800008)[0].external_ids), {
    tmdb: 800008,
    imdb: 'tt9800008',
  })
  for (const [kind, tmdb] of [
    ['movie', 800001],
    ['movie', 800099],
    ['movie', 800002],
    ['movie', 800003],
    ['series', 800004],
    ['movie', 800006],
    ['movie', 800009],
    ['series', 800012],
    ['series', 800014],
  ] as const)
    assert.deepEqual(titleByTmdb(f, kind, tmdb), [], `${kind}:${tmdb}`)
  assert.deepEqual(
    f.store.all('SELECT * FROM titles WHERE id IN (?,?) ORDER BY id', heldImdb, heldTvdb),
    native,
  )
  noEffects(f, before)
})

test('Seerr errors stop the describe step without writing, keep their meaning, and only repeated server errors let an administrator leave a title out', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  const answers: Answer[] = [
    { status: 500, body: '{"message":"Unable to retrieve movie."}' },
    { status: 500, body: '{"message":"Unable to retrieve movie."}' },
    { status: 404, body: '', headers: { 'x-pilot-guard': 'blocked' } },
    { status: 503, body: '' },
    { status: 502, body: '' },
  ]
  serve(
    f,
    { '1': [stored(800011, 'movie'), stored(800010, 'movie')] },
    {
      'movie:800011': film(800011),
      'movie:800010': (attempt) => answers[attempt - 1] ?? { status: 500, body: '' },
    },
  )
  const started = await f.call(W, 'POST', { createTitles: true })
  assert.equal(started.status, 201)
  const moveId = started.body.id
  let view = started.body
  const next = async () => {
    const result = await f.call(`${W}/${moveId}/steps`, 'POST', { step: view.step + 1 })
    view = (await f.call(`${W}/${moveId}`)).body
    return result
  }
  assert.equal((await next()).status, 200)
  assert.equal((await next()).status, 200)
  const wanted = () =>
    f.store
      .all('SELECT tmdb_id,state,server_errors FROM seerr_watchlist_titles ORDER BY position')
      .map((r) => [r.tmdb_id, r.state, r.server_errors])
  assert.deepEqual(wanted(), [
    [800011, 'wanted', 0],
    [800010, 'wanted', 0],
  ])
  const firstFailure = await next()
  assert.equal(firstFailure.status, 502)
  assert.equal(firstFailure.body.error ?? firstFailure.body.message, UNANSWERED)
  assert.deepEqual(wanted(), [
    [800011, 'wanted', 0],
    [800010, 'wanted', 1],
  ])
  assert.equal(view.titles.failure.serverErrors, 1)
  assert.equal(view.titles.failure.status, 500)
  assert.equal(view.titles.failure.canLeaveOut, false)
  const early = await f.call(`${W}/${moveId}/titles/movie/800010/leave-out`, 'POST', {
    acknowledge: true,
    revision: view.titles.failure.revision,
  })
  assert.equal(early.status, 409)

  assert.equal((await next()).status, 502)
  assert.equal(view.titles.failure.serverErrors, 2)
  assert.equal(view.titles.failure.canLeaveOut, true)
  const stale = view.titles.failure.revision

  const guarded = await next()
  assert.equal(guarded.status, 502)
  assert.equal(view.titles.failure.serverErrors, 0)
  assert.equal(view.titles.failure.canLeaveOut, false)
  const afterReset = await f.call(`${W}/${moveId}/titles/movie/800010/leave-out`, 'POST', {
    acknowledge: true,
    revision: stale,
  })
  assert.equal(afterReset.status, 409)

  assert.equal((await next()).status, 502)
  assert.equal((await next()).status, 502)
  assert.equal(view.titles.failure.serverErrors, 2)
  const revision = view.titles.failure.revision
  for (const [path, body, status] of [
    ['titles/movie/800010/leave-out', { acknowledge: true, revision: '0'.repeat(64) }, 409],
    ['titles/film/800010/leave-out', { acknowledge: true, revision }, 404],
    ['titles/movie/800011/leave-out', { acknowledge: true, revision }, 409],
    ['titles/movie/800010/leave-out', { acknowledge: false, revision }, 400],
  ] as const)
    assert.equal((await f.call(`${W}/${moveId}/${path}`, 'POST', body)).status, status, path)
  const refused = await f.callAs(
    f.sofiaRaw,
    f.sofia,
    `${W}/${moveId}/titles/movie/800010/leave-out`,
    'POST',
    { acknowledge: true, revision },
  )
  assert.equal(refused.status, 403)
  const left = await f.call(`${W}/${moveId}/titles/movie/800010/leave-out`, 'POST', {
    acknowledge: true,
    revision,
  })
  assert.equal(left.status, 200, left.text)
  assert.equal(left.body.duplicate, false)
  const repeat = await f.call(`${W}/${moveId}/titles/movie/800010/leave-out`, 'POST', {
    acknowledge: true,
    revision,
  })
  assert.equal(repeat.body.duplicate, true)
  assert.equal(
    f.store.one('SELECT decided_by FROM seerr_watchlist_titles WHERE tmdb_id=800010')!.decided_by,
    f.owner,
  )
  const review = await drive(f, moveId)
  assert.equal(review.state, 'review')
  const items = await itemsOf(f, moveId)
  assert.equal(outcome(items, '1:movie:800010'), 'title-source-error')
  assert.equal(outcome(items, '1:movie:800011'), 'create')
  assert.equal(detailReads(f).filter((p) => p === '/api/v1/movie/800011').length, 6)
  const done = await applied(f, review)
  assert.equal(done.completeReplacement, false)
  assert.deepEqual(titleByTmdb(f, 'movie', 800010), [])
  assert.equal(titleByTmdb(f, 'movie', 800011).length, 1)
  noEffects(f, before)
})

test('apply rechecks every created title: concurrent native creation, changed people and a changed country refuse without duplicating or overwriting', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  serve(f, {
    '1': [stored(TMDB.dune, 'movie'), stored(TMDB.expanse, 'tv')],
    '2': [stored(TMDB.dune, 'movie'), stored(TMDB.unrated, 'movie')],
  })
  const titles = titleCount(f)
  const view = await reviewed(f)
  const confirmed = await confirm(f, view.id, view.digest)
  assert.equal(confirmed.status, 200)
  const nativeExpanse = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'The Expanse (native)','series',2015,14,?)",
    nativeExpanse,
    JSON.stringify({ tmdb: TMDB.expanse }),
  )
  const nativeRow = f.store.one('SELECT * FROM titles WHERE id=?', nativeExpanse)
  f.store.run('UPDATE accounts SET age_limit=16 WHERE id=?', f.familyAccount)
  const done = await drive(f, view.id)
  assert.equal(done.state, 'completed')
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, `1:movie:${TMDB.dune}`), 'created')
  assert.equal(outcome(items, `1:series:${TMDB.expanse}`), 'changed-in-lantern')
  assert.equal(outcome(items, `2:movie:${TMDB.dune}`), 'changed-in-lantern')
  assert.equal(outcome(items, `2:movie:${TMDB.unrated}`), 'changed-in-lantern')
  assert.equal(done.completeReplacement, false)
  assert.equal(titleCount(f), titles + 2)
  assert.deepEqual(titleByTmdb(f, 'series', TMDB.expanse), [nativeRow])
  assert.deepEqual(titleByTmdb(f, 'movie', TMDB.unrated), [])
  const [dune] = titleByTmdb(f, 'movie', TMDB.dune)
  assert.deepEqual(watchLater(f, f.owner), [dune.id])
  assert.deepEqual(watchLater(f, f.sofia), [])
  assert.equal(Number(f.store.one('SELECT COUNT(*) n FROM seerr_watchlist_creation_events')!.n), 1)

  setWatchLater(f.store, profileOf(f.store, f.owner), dune.id, false)
  setWatchLater(f.store, profileOf(f.store, f.owner), dune.id, true)
  setWatchLater(f.store, profileOf(f.store, f.owner), dune.id, false)
  const reread = await reviewed(f)
  const kept = await itemsOf(f, reread.id)
  assert.equal(outcome(kept, `1:movie:${TMDB.dune}`), 'native-choice-kept')
  assert.equal(outcome(kept, `1:series:${TMDB.expanse}`), 'add')
  assert.equal(kept.get(`1:series:${TMDB.expanse}`).titleId, nativeExpanse)
  await applied(f, reread)
  assert.deepEqual(watchLater(f, f.owner), [nativeExpanse])
  assert.equal(titleByTmdb(f, 'movie', TMDB.dune).length, 1)

  const pinned = await reviewed(f)
  assert.equal(pinned.country, 'PT')
  ;(f.store.options as { metadataCountry?: string }).metadataCountry = 'US'
  const changed = await confirm(f, pinned.id, pinned.digest)
  assert.equal(changed.status, 409)
  assert.equal((await f.call(`${W}/${pinned.id}`)).body.state, 'stale')
  ;(f.store.options as { metadataCountry?: string }).metadataCountry = 'PT'
  assert.equal(titleCount(f), titles + 2)
  noEffects(f, before)
})

test('a describe phase resumes after a restart without re-reading, replays are duplicates, and created titles stay visible with Seerr disconnected', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  const ids = Array.from({ length: 12 }, (_, i) => 800100 + i)
  serve(
    f,
    { '1': ids.map((n) => stored(n, 'movie')) },
    Object.fromEntries(ids.map((n) => [`movie:${n}`, film(n)])),
  )
  const titles = titleCount(f)
  const started = await f.call(W, 'POST', { createTitles: true })
  const moveId = started.body.id
  const step = async (n: number) => f.call(`${W}/${moveId}/steps`, 'POST', { step: n })
  assert.equal((await step(1)).status, 200)
  assert.equal((await step(2)).status, 200)
  const third = await step(3)
  assert.equal(third.status, 200)
  assert.equal(detailReads(f).length, 10)
  assert.equal(third.body.move.titles.counts.wanted, 2)
  const replay = await step(3)
  assert.equal(replay.body.duplicate, true)
  assert.equal(replay.body.message, third.body.message)
  assert.equal(detailReads(f).length, 10)
  f.reopen()
  const view = await drive(f, moveId)
  assert.equal(view.state, 'review')
  assert.deepEqual(detailReads(f).sort(), ids.map((n) => `/api/v1/movie/${n}`).sort())
  assert.equal((await confirm(f, moveId, view.digest)).status, 200)
  const duplicate = await confirm(f, moveId, view.digest)
  assert.equal(duplicate.body.duplicate, true)
  const done = await drive(f, moveId)
  assert.equal(done.completeReplacement, true)
  assert.equal(titleCount(f), titles + 12)

  const reads = detailReads(f).length
  const rerun = await reviewed(f)
  assert.equal(detailReads(f).length, reads)
  assert.equal(rerun.titles.total, 0)
  assert.equal(rerun.counts.kept, 12)
  await applied(f, rerun)
  assert.equal(titleCount(f), titles + 12)

  const created = f.store
    .all('SELECT title_id FROM seerr_watchlist_creation_events ORDER BY title_id')
    .map((r) => r.title_id as string)
  const calls = f.seerr.log.length
  delete (f.storeOptions as any).seerrMigration
  f.reopen()
  const list = await f.call('list')
  assert.equal(list.status, 200, list.text)
  assert.deepEqual(
    list.body
      .map((t: any) => t.id)
      .filter((value: string) => created.includes(value))
      .sort(),
    created,
  )
  const one = await f.call(`titles/${created[0]}`)
  assert.equal(one.status, 200)
  assert.equal(one.body.available, false)
  assert.equal(f.seerr.log.length, calls)
  noEffects(f, before)
})

test('at most 1,000 new titles are described in one move; the rest are listed one by one and a cancelled move creates nothing', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  const many = Array.from({ length: 1000 }, (_, i) => 810000 + i)
  serve(
    f,
    {
      '1': many.map((n) => stored(n, 'movie')),
      '2': [stored(810000, 'movie'), stored(811000, 'movie')],
    },
    Object.fromEntries([...many, 811000].map((n) => [`movie:${n}`, film(n)])),
  )
  const titles = titleCount(f)
  const view = await reviewed(f)
  assert.deepEqual(view.titles.counts, { described: 1000, 'over-limit': 1 })
  assert.equal(detailReads(f).length, 1000)
  assert.ok(!detailReads(f).includes('/api/v1/movie/811000'))
  const refused = await f.call(`${W}/${view.id}/items?filter=refused&offset=0`)
  assert.deepEqual(
    refused.body.items.map((i: any) => [i.sourceUserId, i.tmdbId, i.outcome]),
    [['2', 811000, 'title-over-limit']],
  )
  assert.equal((await confirm(f, view.id, view.digest)).status, 200)
  const cancelled = await f.call(`${W}/${view.id}/cancel`, 'POST', {})
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.completeReplacement, false)
  assert.equal(cancelled.body.counts['not-applied'], 1001)
  assert.equal(titleCount(f), titles)
  assert.deepEqual(watchLater(f, f.owner), [])
  noEffects(f, before)
})

test('contradictory alternate identities are refused before anything is created, and a native collision after confirmation creates nothing', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  const imdb = (value: string) => ({ externalIds: { imdbId: value } })
  const tvdb = (n: number, value: number) => ({
    externalIds: { imdbId: `tt66${n}`, tvdbId: value },
  })
  serve(
    f,
    {
      '1': [
        stored(800201, 'movie'),
        stored(800202, 'movie'),
        stored(800203, 'tv'),
        stored(800204, 'tv'),
        stored(800205, 'movie'),
        stored(800207, 'movie'),
        stored(800208, 'tv'),
        stored(800210, 'movie'),
        stored(800211, 'tv'),
      ],
      '2': [stored(800206, 'movie'), stored(800209, 'tv')],
    },
    {
      'movie:800201': film(800201, imdb('tt7770001')),
      'movie:800202': film(800202, imdb('tt7770001')),
      'tv:800203': show(800203, tvdb(800203, 6006)),
      'tv:800204': show(800204, tvdb(800204, 6006)),
      'movie:800205': film(800205, imdb('tt7770005')),
      'movie:800206': film(800206, imdb('tt7770005')),
      'movie:800207': film(800207, imdb('tt7770007')),
      'tv:800208': show(800208, tvdb(800208, 6008)),
      'tv:800209': show(800209, tvdb(800209, 6008)),
      'movie:800210': film(800210, imdb('tt7770010')),
      'tv:800211': show(800211, tvdb(800211, 6011)),
    },
  )
  const titles = titleCount(f)
  const view = await reviewed(f)
  assert.deepEqual(view.titles.counts, { described: 11 })
  const conflicting = [
    '1:movie:800201',
    '1:movie:800202',
    '1:series:800203',
    '1:series:800204',
    '1:movie:800205',
    '2:movie:800206',
    '1:series:800208',
    '2:series:800209',
  ]
  const reviewedItems = await itemsOf(f, view.id)
  for (const key of conflicting)
    assert.equal(outcome(reviewedItems, key), 'title-identity-conflict', key)
  for (const key of ['1:movie:800207', '1:movie:800210', '1:series:800211'])
    assert.equal(outcome(reviewedItems, key), 'create', key)
  assert.equal(view.titles.toCreate, 3)

  assert.equal((await confirm(f, view.id, view.digest)).status, 200)
  const nativeImdb = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Native IMDb','movie',2003,12,?)",
    nativeImdb,
    JSON.stringify({ imdb: 'tt7770007' }),
  )
  const nativeTvdb = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Native TVDB','series',2003,12,?)",
    nativeTvdb,
    JSON.stringify({ tvdb: 6011 }),
  )
  const natives = f.store.all(
    'SELECT * FROM titles WHERE id IN (?,?) ORDER BY id',
    nativeImdb,
    nativeTvdb,
  )
  const done = await drive(f, view.id)
  assert.equal(done.state, 'completed')
  assert.equal(done.completeReplacement, false)
  const items = await itemsOf(f, view.id)
  for (const key of conflicting) assert.equal(outcome(items, key), 'title-identity-conflict', key)
  assert.equal(outcome(items, '1:movie:800207'), 'changed-in-lantern')
  assert.equal(outcome(items, '1:series:800211'), 'changed-in-lantern')
  assert.equal(outcome(items, '1:movie:800210'), 'created')
  assert.deepEqual(done.counts, {
    'title-identity-conflict': 8,
    'changed-in-lantern': 2,
    created: 1,
  })
  assert.equal(titleCount(f), titles + 3)
  for (const n of [800201, 800202, 800205, 800206, 800207])
    assert.deepEqual(titleByTmdb(f, 'movie', n), [], `movie:${n}`)
  for (const n of [800203, 800204, 800208, 800209, 800211])
    assert.deepEqual(titleByTmdb(f, 'series', n), [], `series:${n}`)
  const [created] = titleByTmdb(f, 'movie', 800210)
  assert.deepEqual(JSON.parse(created.external_ids), { tmdb: 800210, imdb: 'tt7770010' })
  for (const [kind, provider, value] of [
    ['movie', 'imdb', 'tt7770001'],
    ['movie', 'imdb', 'tt7770005'],
    ['movie', 'imdb', 'tt7770007'],
    ['series', 'tvdb', '6006'],
    ['series', 'tvdb', '6008'],
    ['series', 'tvdb', '6011'],
  ])
    assert.ok(
      Number(
        f.store.one(
          `SELECT COUNT(*) n FROM titles WHERE kind=? AND CAST(json_extract(external_ids,'$.${provider}') AS TEXT)=?`,
          kind,
          value,
        )!.n,
      ) <= 1,
      `${kind} ${provider} ${value}`,
    )
  assert.deepEqual(
    f.store.all('SELECT * FROM titles WHERE id IN (?,?) ORDER BY id', nativeImdb, nativeTvdb),
    natives,
  )
  assert.deepEqual(watchLater(f, f.owner), [created.id])
  assert.deepEqual(watchLater(f, f.sofia), [])
  assert.deepEqual(
    f.store
      .all('SELECT profile_id,kind,tmdb_id,title_id,state FROM seerr_watch_later_ownership')
      .map((r) => [r.profile_id, r.kind, r.tmdb_id, r.title_id, r.state]),
    [[f.owner, 'movie', 800210, created.id, 'owned']],
  )
  assert.deepEqual(
    f.store
      .all('SELECT kind,tmdb_id,title_id FROM seerr_watchlist_creation_events')
      .map((r) => [r.kind, r.tmdb_id, r.title_id]),
    [['movie', 800210, created.id]],
  )
  noEffects(f, before)
})

test('a title that answers again loses its earlier failures even when a later title fails in the same step, and a failed failure record never hides the Seerr error', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  serve(
    f,
    { '1': [stored(800041, 'movie'), stored(800042, 'movie')] },
    {
      'movie:800041': (attempt) => (attempt <= 2 ? { status: 500, body: '' } : film(800041)),
      'movie:800042': (attempt) =>
        attempt === 1
          ? { status: 503, body: '' }
          : attempt === 2
            ? { status: 502, body: '' }
            : film(800042),
    },
  )
  const started = await f.call(W, 'POST', { createTitles: true })
  const moveId = started.body.id
  let view = started.body
  const next = async () => {
    const result = await f.call(`${W}/${moveId}/steps`, 'POST', { step: view.step + 1 })
    view = (await f.call(`${W}/${moveId}`)).body
    return result
  }
  const rows = () =>
    f.store
      .all(
        'SELECT tmdb_id,state,server_errors,revision FROM seerr_watchlist_titles ORDER BY position',
      )
      .map((r) => [r.tmdb_id, r.state, r.server_errors, r.revision === null ? null : 'set'])
  assert.equal((await next()).status, 200)
  assert.equal((await next()).status, 200)
  assert.equal((await next()).status, 502)
  assert.equal((await next()).status, 502)
  assert.equal(view.titles.failure.tmdbId, 800041)
  assert.equal(view.titles.failure.canLeaveOut, true)
  const stale = view.titles.failure.revision

  const mixed = await next()
  assert.equal(mixed.status, 502)
  assert.equal(mixed.body.error, UNANSWERED)
  assert.deepEqual(rows(), [
    [800041, 'wanted', 0, null],
    [800042, 'wanted', 1, 'set'],
  ])
  assert.equal(view.titles.failure.tmdbId, 800042)
  assert.equal(view.titles.failure.serverErrors, 1)
  assert.equal(view.titles.failure.canLeaveOut, false)
  const refused = await f.call(`${W}/${moveId}/titles/movie/800041/leave-out`, 'POST', {
    acknowledge: true,
    revision: stale,
  })
  assert.equal(refused.status, 409)
  assert.equal(
    f.store.one('SELECT state FROM seerr_watchlist_titles WHERE tmdb_id=800041')!.state,
    'wanted',
  )

  const recorded = rows()
  f.store.db.exec(
    "CREATE TRIGGER s3c_bookkeeping_unavailable BEFORE UPDATE OF server_errors ON seerr_watchlist_titles BEGIN SELECT RAISE(ABORT, 'bookkeeping unavailable'); END",
  )
  const masked = await next()
  assert.equal(masked.status, 502)
  assert.equal(masked.body.error, UNANSWERED)
  assert.deepEqual(rows(), recorded)
  f.store.db.exec('DROP TRIGGER s3c_bookkeeping_unavailable')

  const review = await drive(f, moveId)
  assert.equal(review.state, 'review')
  const items = await itemsOf(f, moveId)
  assert.equal(outcome(items, '1:movie:800041'), 'create')
  assert.equal(outcome(items, '1:movie:800042'), 'create')
  const done = await applied(f, review)
  assert.equal(done.completeReplacement, true)
  assert.equal(titleByTmdb(f, 'movie', 800041).length, 1)
  assert.equal(titleByTmdb(f, 'movie', 800042).length, 1)
  noEffects(f, before)
})

test('a series description with repeated season numbers is refused as unreadable before review and never blocks the other titles at apply', async (t) => {
  const f = await seerrFixture(t)
  const before = prepare(f)
  link(f, '1', f.owner)
  link(f, '2', f.sofia)
  const repeated = [
    { seasonNumber: 1, episodeCount: 8, name: 'Season 1' },
    { seasonNumber: 1, episodeCount: 8, name: 'Season 1' },
  ]
  serve(
    f,
    {
      '1': [stored(800051, 'tv'), stored(800052, 'movie'), stored(800053, 'tv')],
      '2': [stored(800051, 'tv'), stored(800052, 'movie')],
    },
    {
      'tv:800051': show(800051, { seasons: repeated }),
      'movie:800052': film(800052),
      'tv:800053': show(800053, {
        seasons: [
          { seasonNumber: 0, episodeCount: 2, name: 'Specials' },
          { seasonNumber: 1, episodeCount: 8, name: 'Season 1' },
        ],
      }),
    },
  )
  const titles = titleCount(f)
  const view = await reviewed(f)
  assert.deepEqual(view.titles.counts, { unreadable: 1, described: 2 })
  const items = await itemsOf(f, view.id)
  assert.equal(outcome(items, '1:series:800051'), 'title-unreadable')
  assert.equal(outcome(items, '2:series:800051'), 'title-unreadable')
  assert.equal(outcome(items, '1:movie:800052'), 'create')
  assert.equal(outcome(items, '2:movie:800052'), 'create')
  assert.equal(outcome(items, '1:series:800053'), 'create')
  const done = await applied(f, view)
  assert.equal(done.completeReplacement, false)
  assert.deepEqual(done.counts, { 'title-unreadable': 2, created: 3 })
  assert.equal(titleCount(f), titles + 2)
  assert.deepEqual(titleByTmdb(f, 'series', 800051), [])
  const [film52] = titleByTmdb(f, 'movie', 800052)
  const [show53] = titleByTmdb(f, 'series', 800053)
  assert.deepEqual(watchLater(f, f.sofia), [film52.id])
  assert.deepEqual(
    f.store
      .all(
        'SELECT number,episode_count FROM title_seasons WHERE title_id=? ORDER BY number',
        show53.id,
      )
      .map((s) => [s.number, s.episode_count]),
    [
      [0, 2],
      [1, 8],
    ],
  )
  noEffects(f, before)
})
