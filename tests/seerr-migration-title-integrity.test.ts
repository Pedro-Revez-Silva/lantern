import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digest, id } from '../src/server/store.ts'
import { ensureJellyfinMigrationSchema } from '../src/server/jellyfin-migration-store.ts'
import { TMDB, requestJson, seerrFixture } from './helpers/seerr-migration.ts'

type Fixture = Awaited<ReturnType<typeof seerrFixture>>
type Row = Record<string, any>

const json = (value: unknown) => ({
  status: 200,
  type: 'application/json',
  body: JSON.stringify(value),
})

const movieDetail = (tmdbId: number, extra: Row = {}): Row => ({
  id: tmdbId,
  adult: false,
  title: `Film ${tmdbId}`,
  originalTitle: `Film ${tmdbId}`,
  originalLanguage: 'en',
  overview: `Film ${tmdbId} overview.`,
  releaseDate: '2021-03-04',
  runtime: 101,
  genres: [{ id: 18, name: 'Drama' }],
  releases: { results: [{ iso_3166_1: 'PT', release_dates: [{ certification: 'M/12' }] }] },
  externalIds: { imdbId: `tt${String(tmdbId).padStart(7, '0')}` },
  ...extra,
})

const seriesDetail = (tmdbId: number, extra: Row = {}): Row => ({
  id: tmdbId,
  name: `Show ${tmdbId}`,
  originalName: `Show ${tmdbId}`,
  originalLanguage: 'en',
  overview: `Show ${tmdbId} overview.`,
  firstAirDate: '2019-09-09',
  contentRatings: { results: [{ iso_3166_1: 'PT', rating: '12' }] },
  seasons: [{ seasonNumber: 1, episodeCount: 8, name: 'Season 1' }],
  externalIds: { imdbId: `tt9${String(tmdbId).padStart(6, '0')}`, tvdbId: tmdbId + 100000 },
  ...extra,
})

const request = (
  requestId: number,
  kind: 'movie' | 'tv',
  tmdbId: number,
  by: number,
  seasons?: [number, number][],
) => ({
  id: requestId,
  status: 2,
  kind,
  tmdbId,
  mediaId: requestId + 1000,
  by,
  modifiedBy: 1,
  ...(seasons ? { seasons } : {}),
  createdAt: '2024-02-01T10:00:00.000Z',
  updatedAt: '2024-02-02T10:00:00.000Z',
})

function serveRequestMedia(f: Fixture, tvdb: Map<number, unknown>) {
  const shaped = (r: Row) => {
    const value: Row = requestJson(r as never, f.seerr.users)
    if (tvdb.has(r.id)) value.media = { ...value.media, tvdbId: tvdb.get(r.id) }
    return value
  }
  f.seerr.override = (path, url) => {
    const visible = [...f.seerr.requests].sort((a, b) => a.id - b.id)
    if (path === '/api/v1/request') {
      const take = Number(url.searchParams.get('take') ?? 10)
      const skip = Number(url.searchParams.get('skip') ?? 0)
      const all = visible.map(shaped)
      return json({
        pageInfo: {
          pages: Math.ceil(all.length / take),
          pageSize: take,
          results: all.length,
          page: Math.ceil(skip / take) + 1,
        },
        results: all.slice(skip, skip + take),
        serviceErrors: { radarr: [], sonarr: [] },
      })
    }
    const single = /^\/api\/v1\/request\/(\d+)$/.exec(path)
    if (single) {
      const found = visible.find((r) => r.id === Number(single[1]))
      return found ? json(shaped(found)) : { status: 404, body: '{}' }
    }
    return null
  }
}

async function reviewed(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', {})
  assert.equal(started.status, 201, started.text)
  const view = await f.drive(started.body.id)
  assert.equal(view.state, 'review', JSON.stringify(view))
  return view
}

const decide = (f: Fixture, migrationId: string, sourceUserId: string, profileId: string) =>
  f.call(`${f.base}/migrations/${migrationId}/users/${sourceUserId}`, 'POST', {
    decision: { kind: 'profile', profileId },
  })

async function planned(f: Fixture, migrationId: string) {
  const all = new Map<string, any>()
  for (let offset = 0; ; offset += 100) {
    const page = await f.call(`${f.base}/migrations/${migrationId}/requests?offset=${offset}`)
    assert.equal(page.status, 200, page.text)
    for (const r of page.body.items) all.set(r.sourceRequestId, r)
    if (offset + 100 >= page.body.total) return all
  }
}

const currentDigest = async (f: Fixture, migrationId: string) =>
  (await f.call(`${f.base}/migrations/${migrationId}`)).body.digest as string

async function confirm(f: Fixture, migrationId: string) {
  const result = await f.call(`${f.base}/migrations/${migrationId}/confirm`, 'POST', {
    digest: await currentDigest(f, migrationId),
    acknowledge: true,
  })
  assert.equal(result.status, 200, result.text)
}

const finalOutcomes = (f: Fixture, migrationId: string) =>
  Object.fromEntries(
    f.store
      .all(
        'SELECT source_request_id,outcome,detail FROM seerr_migration_requests WHERE migration_id=?',
        migrationId,
      )
      .map((r) => [r.source_request_id, r.outcome]),
  )

const titlesFor = (f: Fixture, kind: string, tmdbId: number) =>
  f.store.all(
    "SELECT * FROM titles WHERE kind=? AND json_extract(external_ids,'$.tmdb')=? ORDER BY id",
    kind,
    tmdbId,
  )

const createdIds = (f: Fixture, kind: string, tmdbId: number) => {
  const row = f.store.one(
    'SELECT t.external_ids FROM title_metadata m JOIN titles t ON t.id=m.title_id WHERE m.kind=? AND m.provider_id=?',
    kind,
    tmdbId,
  )
  return row ? JSON.parse(row.external_ids) : null
}

const createdCount = (f: Fixture, migrationId: string) =>
  Number(
    f.store.one('SELECT COUNT(*) n FROM seerr_imported_titles WHERE migration_id=?', migrationId)!
      .n,
  )

const SAFE = ['accounts', 'profiles', 'download_jobs', 'notifications', 'progress', 'files']

const snapshot = (f: Fixture) =>
  Object.fromEntries(SAFE.map((table) => [table, f.store.all(`SELECT * FROM ${table} ORDER BY 1`)]))

function settled(f: Fixture, migrationId: string, before: Row) {
  assert.deepEqual(snapshot(f), before)
  assert.deepEqual(
    f.effects.acquisition.filter((c) => /\/(prowlarr|qb)\//.test(c)),
    [],
  )
  assert.deepEqual(
    f.seerr.log.filter((l) => l.method !== 'GET'),
    [],
  )
  const imported = Number(
    f.store.one(
      "SELECT COUNT(DISTINCT interest_id) n FROM seerr_migration_requests WHERE migration_id=? AND outcome='imported'",
      migrationId,
    )!.n,
  )
  assert.equal(
    Number(
      f.store.one('SELECT COUNT(*) n FROM request_import_holds WHERE migration_id=?', migrationId)!
        .n,
    ),
    imported,
  )
}

test('a validated series TVDB id is kept, a TVDB id Seerr contradicts refuses that series for every person while other groups apply, and malformed ids are never authority', async (t) => {
  const f = await seerrFixture(t)
  const before = snapshot(f)
  serveRequestMedia(f, new Map([[37, '5004']]))
  f.seerr.titles.set(
    'tv:777001',
    seriesDetail(777001, { externalIds: { imdbId: 'tt9777001', tvdbId: '877001' } }),
  )
  f.seerr.titles.set(
    'tv:777002',
    seriesDetail(777002, { externalIds: { imdbId: 'tt9777002', tvdbId: 5555 } }),
  )
  f.seerr.titles.set(
    'tv:777003',
    seriesDetail(777003, { externalIds: { imdbId: 'tt9777003', tvdbId: 877003.5 } }),
  )
  f.seerr.titles.set('tv:777004', seriesDetail(777004))
  f.seerr.requests.push(
    request(31, 'tv', 777001, 1, [[1, 2]]),
    request(32, 'tv', 777002, 1, [[1, 2]]),
    request(33, 'tv', 777003, 1, [[1, 2]]),
    request(35, 'tv', 777002, 2, [[1, 2]]),
    request(36, 'tv', 777004, 1, [[1, 2]]),
    request(37, 'tv', 777004, 2, [[1, 2]]),
  )
  const view = await reviewed(f)
  assert.equal((await decide(f, view.id, '2', f.sofia)).status, 200)
  const plan = await planned(f, view.id)
  const disputed =
    'Seerr’s request names TVDB id 877002 for this series, but Seerr’s description of it names TVDB id 5555.'
  for (const n of ['32', '35']) {
    assert.equal(plan.get(n).outcome, 'title-identity-conflict', n)
    assert.equal(plan.get(n).detail, disputed, n)
  }
  assert.equal(plan.get('37'), undefined)
  assert.equal(
    f.store.one(
      "SELECT data FROM seerr_migration_requests WHERE migration_id=? AND source_request_id='37'",
      view.id,
    )!.data,
    'null',
  )
  for (const n of ['11', '15', '16', '31', '33', '36'])
    assert.equal(plan.get(n).outcome, 'import', n)
  assert.deepEqual(
    f.store
      .all(
        "SELECT tmdb_id,tvdb_id,tvdb_state FROM seerr_migration_titles WHERE migration_id=? AND kind='series' AND state='described' ORDER BY tmdb_id",
        view.id,
      )
      .map((r) => [r.tmdb_id, r.tvdb_id, r.tvdb_state]),
    [
      [TMDB.expanse, 280619, 'validated'],
      [777001, null, null],
      [777002, 5555, 'disputed'],
      [777003, null, null],
      [777004, 877004, 'validated'],
    ],
  )
  await confirm(f, view.id)
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = finalOutcomes(f, view.id)
  for (const n of ['32', '35']) assert.equal(outcomes[n], 'title-identity-conflict', n)
  assert.equal(outcomes['37'], 'source-unreadable')
  for (const n of ['11', '15', '16', '31', '33', '36']) assert.equal(outcomes[n], 'imported', n)
  assert.deepEqual(titlesFor(f, 'series', 777002), [])
  assert.deepEqual(createdIds(f, 'series', TMDB.expanse), {
    tmdb: TMDB.expanse,
    imdb: 'tt3230854',
    tvdb: 280619,
  })
  assert.deepEqual(createdIds(f, 'series', 777001), { tmdb: 777001, imdb: 'tt9777001' })
  assert.deepEqual(createdIds(f, 'series', 777003), { tmdb: 777003, imdb: 'tt9777003' })
  assert.deepEqual(createdIds(f, 'series', 777004), {
    tmdb: 777004,
    imdb: 'tt9777004',
    tvdb: 877004,
  })
  assert.deepEqual(createdIds(f, 'movie', TMDB.dune), { tmdb: TMDB.dune, imdb: 'tt0693134' })
  settled(f, view.id, before)
})

test('descriptors stored before the change keep their identity digest absent and are created without new evidence, and the digest covers that evidence', async (t) => {
  const f = await seerrFixture(t)
  const view = await reviewed(f)
  const withEvidence = await currentDigest(f, view.id)
  const evidence = f.store.all(
    'SELECT kind,tmdb_id,tvdb_id,tvdb_state,imdb_id FROM seerr_migration_titles WHERE migration_id=? ORDER BY kind,tmdb_id',
    view.id,
  )
  assert.ok(evidence.some((r) => r.imdb_id !== null && r.kind === 'movie'))
  assert.ok(evidence.some((r) => r.tvdb_state === 'validated'))
  const strip = () =>
    f.store.run(
      'UPDATE seerr_migration_titles SET tvdb_id=NULL,tvdb_state=NULL,imdb_id=NULL WHERE migration_id=?',
      view.id,
    )
  strip()
  const asStoredBefore = await currentDigest(f, view.id)
  assert.match(asStoredBefore, /^[a-f0-9]{64}$/)
  assert.notEqual(asStoredBefore, withEvidence)
  for (const r of evidence)
    f.store.run(
      'UPDATE seerr_migration_titles SET tvdb_id=?,tvdb_state=?,imdb_id=? WHERE migration_id=? AND kind=? AND tmdb_id=?',
      r.tvdb_id,
      r.tvdb_state,
      r.imdb_id,
      view.id,
      r.kind,
      r.tmdb_id,
    )
  assert.equal(await currentDigest(f, view.id), withEvidence)
  strip()
  const confirmed = await f.call(`${f.base}/migrations/${view.id}/confirm`, 'POST', {
    digest: asStoredBefore,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200, confirmed.text)
  assert.equal((await f.drive(view.id)).state, 'completed')
  assert.equal(finalOutcomes(f, view.id)['16'], 'imported')
  assert.deepEqual(createdIds(f, 'series', TMDB.expanse), {
    tmdb: TMDB.expanse,
    imdb: 'tt3230854',
  })
})

test('alternate IMDb and TVDB ids held natively or by another staged title refuse creation precisely in any letter case, for one person or several, and invalid ids are never authority', async (t) => {
  const f = await seerrFixture(t)
  const before = snapshot(f)
  serveRequestMedia(
    f,
    new Map<number, unknown>([
      [43, 9013],
      [44, 9013],
      [45, null],
      [46, 9016],
    ]),
  )
  const film = (n: number, imdb: string) =>
    f.seerr.titles.set(`movie:${n}`, movieDetail(n, { externalIds: { imdbId: imdb } }))
  film(777017, 'TT7770017')
  film(777018, 'tt7770017')
  film(777011, 'tt7770011')
  film(777012, 'Tt7770011')
  film(777019, 'ttx1')
  film(777020, 'TT7770020')
  const show = (n: number, tvdb: number) =>
    f.seerr.titles.set(
      `tv:${n}`,
      seriesDetail(n, { externalIds: { imdbId: `tt9${n}`, tvdbId: tvdb } }),
    )
  show(777013, 9013)
  show(777014, 9013)
  show(777015, 9015)
  show(777016, 9016)
  f.seerr.requests.push(
    request(41, 'movie', 777017, 1),
    request(42, 'movie', 777018, 1),
    request(43, 'tv', 777013, 1, [[1, 2]]),
    request(44, 'tv', 777014, 2, [[1, 2]]),
    request(45, 'tv', 777015, 1, [[1, 2]]),
    request(46, 'tv', 777016, 2, [[1, 2]]),
    request(47, 'movie', 777011, 1),
    request(48, 'movie', 777012, 2),
    request(49, 'movie', 777019, 1),
    request(50, 'movie', 777020, 1),
  )
  const imdbHolder = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Held IMDb','movie',2020,12,?)",
    imdbHolder,
    JSON.stringify({ imdb: 'TT0693134' }),
  )
  const tvdbHolder = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Held TVDB','series',2020,12,?)",
    tvdbHolder,
    JSON.stringify({ tvdb: 9015 }),
  )
  const jellyfinHolder = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Jellyfin TVDB','series',2020,12,'{}')",
    jellyfinHolder,
  )
  ensureJellyfinMigrationSchema(f.store)
  f.store.run(
    "INSERT INTO jellyfin_migration_provider_ids (title_id,provider,value,server_id,item_id,migration_id,at) VALUES (?,'tvdb','9016','server','item','migration',1)",
    jellyfinHolder,
  )
  const natives = f.store.all(
    'SELECT * FROM titles WHERE id IN (?,?,?) ORDER BY id',
    imdbHolder,
    tvdbHolder,
    jellyfinHolder,
  )
  const titles = Number(f.store.one('SELECT COUNT(*) n FROM titles')!.n)
  const view = await reviewed(f)
  assert.equal((await decide(f, view.id, '2', f.sofia)).status, 200)
  const plan = await planned(f, view.id)
  const expected: Record<string, string> = {
    '15': 'Another Lantern title already has IMDb id tt0693134.',
    '41': 'Another title in this move from Seerr has IMDb id tt7770017.',
    '42': 'Another title in this move from Seerr has IMDb id tt7770017.',
    '43': 'Another title in this move from Seerr has TVDB id 9013.',
    '44': 'Another title in this move from Seerr has TVDB id 9013.',
    '45': 'Another Lantern title already has TVDB id 9015.',
    '46': 'Another Lantern title already has TVDB id 9016.',
    '47': 'Another title in this move from Seerr has IMDb id tt7770011.',
    '48': 'Another title in this move from Seerr has IMDb id tt7770011.',
  }
  for (const [n, detail] of Object.entries(expected)) {
    assert.equal(plan.get(n).outcome, 'title-identity-conflict', n)
    assert.equal(plan.get(n).detail, detail, n)
  }
  assert.equal(plan.get('49').outcome, 'import')
  assert.equal(plan.get('50').outcome, 'import')
  assert.deepEqual(
    f.store
      .all(
        "SELECT tmdb_id,imdb_id FROM seerr_migration_titles WHERE migration_id=? AND kind='movie' AND tmdb_id IN (777017,777018,777012,777019,777020) ORDER BY tmdb_id",
        view.id,
      )
      .map((r) => [r.tmdb_id, r.imdb_id]),
    [
      [777012, 'tt7770011'],
      [777017, 'tt7770017'],
      [777018, 'tt7770017'],
      [777019, null],
      [777020, 'tt7770020'],
    ],
  )
  await confirm(f, view.id)
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = finalOutcomes(f, view.id)
  for (const n of Object.keys(expected)) assert.equal(outcomes[n], 'title-identity-conflict', n)
  for (const n of [TMDB.dune, 777011, 777012, 777017, 777018])
    assert.deepEqual(titlesFor(f, 'movie', n), [], `movie ${n}`)
  for (const n of [777013, 777014, 777015, 777016])
    assert.deepEqual(titlesFor(f, 'series', n), [], `series ${n}`)
  assert.equal(outcomes['49'], 'imported')
  assert.equal(outcomes['50'], 'imported')
  assert.deepEqual(createdIds(f, 'movie', 777019), { tmdb: 777019 })
  assert.deepEqual(createdIds(f, 'movie', 777020), { tmdb: 777020, imdb: 'tt7770020' })
  assert.deepEqual(
    f.store.all(
      'SELECT * FROM titles WHERE id IN (?,?,?) ORDER BY id',
      imdbHolder,
      tvdbHolder,
      jellyfinHolder,
    ),
    natives,
  )
  assert.equal(
    Number(f.store.one('SELECT COUNT(*) n FROM titles')!.n),
    titles + createdCount(f, view.id),
  )
  settled(f, view.id, before)
})

test('a native title that takes an IMDb or TVDB id after confirmation refuses only its own requests, and the rest of the apply step is imported', async (t) => {
  const f = await seerrFixture(t)
  const before = snapshot(f)
  f.seerr.titles.set('movie:777021', movieDetail(777021))
  f.seerr.requests.push(request(51, 'movie', 777021, 1))
  const view = await reviewed(f)
  assert.equal((await decide(f, view.id, '2', f.sofia)).status, 200)
  const plan = await planned(f, view.id)
  for (const n of ['11', '13', '15', '16', '51']) assert.equal(plan.get(n).outcome, 'import', n)
  await confirm(f, view.id)
  const imdbHolder = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Late IMDb','movie',2024,12,?)",
    imdbHolder,
    JSON.stringify({ imdb: 'tt0693134' }),
  )
  const tvdbHolder = id()
  f.store.run(
    "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,'Late TVDB','series',2015,16,?)",
    tvdbHolder,
    JSON.stringify({ tvdb: 280619 }),
  )
  const natives = f.store.all(
    'SELECT * FROM titles WHERE id IN (?,?) ORDER BY id',
    imdbHolder,
    tvdbHolder,
  )
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = finalOutcomes(f, view.id)
  assert.equal(outcomes['15'], 'title-identity-conflict')
  assert.equal(outcomes['16'], 'title-identity-conflict')
  for (const n of ['11', '13', '51']) assert.equal(outcomes[n], 'imported', n)
  assert.deepEqual(titlesFor(f, 'movie', TMDB.dune), [])
  assert.deepEqual(titlesFor(f, 'series', TMDB.expanse), [])
  assert.equal(titlesFor(f, 'movie', 777021).length, 1)
  assert.deepEqual(
    f.store.all('SELECT * FROM titles WHERE id IN (?,?) ORDER BY id', imdbHolder, tvdbHolder),
    natives,
  )
  assert.equal(
    Number(
      f.store.one(
        'SELECT COUNT(*) n FROM interests WHERE title_id IN (?,?)',
        imdbHolder,
        tvdbHolder,
      )!.n,
    ),
    0,
  )
  settled(f, view.id, before)
})

test('repeated season numbers are refused precisely at review and, when stored before the change, at apply without blocking the step', async (t) => {
  const f = await seerrFixture(t)
  const before = snapshot(f)
  const repeated = [
    { seasonNumber: 1, episodeCount: 8, name: 'Season 1' },
    { seasonNumber: 1, episodeCount: 8, name: 'Season 1' },
  ]
  f.seerr.titles.set('tv:777031', seriesDetail(777031, { seasons: repeated }))
  f.seerr.titles.set('tv:777032', seriesDetail(777032))
  f.seerr.titles.set('movie:777033', movieDetail(777033))
  f.seerr.requests.push(
    request(61, 'tv', 777031, 1, [[1, 2]]),
    request(62, 'tv', 777032, 1, [[1, 2]]),
    request(63, 'movie', 777033, 1),
  )
  const view = await reviewed(f)
  const plan = await planned(f, view.id)
  assert.equal(plan.get('61').outcome, 'title-unavailable')
  assert.equal(plan.get('61').detail, 'Seerr lists season 1 more than once for this series.')
  assert.equal(plan.get('62').outcome, 'import')
  assert.equal(plan.get('63').outcome, 'import')
  await confirm(f, view.id)
  const stored = f.store.one(
    "SELECT provider FROM seerr_migration_titles WHERE migration_id=? AND kind='series' AND tmdb_id=777032",
    view.id,
  )!
  const provider = JSON.parse(stored.provider)
  provider.seasons = [...provider.seasons, ...provider.seasons]
  f.store.run(
    "UPDATE seerr_migration_titles SET provider=?,fingerprint=? WHERE migration_id=? AND kind='series' AND tmdb_id=777032",
    JSON.stringify(provider),
    digest(JSON.stringify(provider)),
    view.id,
  )
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = finalOutcomes(f, view.id)
  assert.equal(outcomes['61'], 'title-unavailable')
  assert.equal(outcomes['62'], 'title-unavailable')
  assert.equal(
    f.store.one(
      "SELECT detail FROM seerr_migration_requests WHERE migration_id=? AND source_request_id='62'",
      view.id,
    )!.detail,
    'Seerr lists season 1 more than once for this series.',
  )
  for (const n of ['11', '63']) assert.equal(outcomes[n], 'imported', n)
  assert.deepEqual(titlesFor(f, 'series', 777031), [])
  assert.deepEqual(titlesFor(f, 'series', 777032), [])
  assert.equal(titlesFor(f, 'movie', 777033).length, 1)
  settled(f, view.id, before)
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

test('names are taken from the expected field and must not be blank, and consolidated titles count once while a confirmed review is not reinterpreted', async (t) => {
  const f = await seerrFixture(t)
  const before = snapshot(f)
  f.seerr.titles.set('movie:777041', movieDetail(777041, { title: '   ', name: 'Named' }))
  f.seerr.titles.set('tv:777042', seriesDetail(777042, { name: '', title: 'Titled' }))
  f.seerr.requests.push(
    request(71, 'movie', 777041, 1),
    request(72, 'tv', 777042, 1, [[1, 2]]),
    request(73, 'tv', 777043, 1, [[1, 2]]),
    request(74, 'tv', 777044, 1, [[1, 2]]),
  )
  const insert = (name: string, externalIds: Row) => {
    const titleId = id()
    f.store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,'series',2021,12,?)",
      titleId,
      name,
      JSON.stringify(externalIds),
    )
    f.store.run(
      "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,1,'Season 1',8,1)",
      titleId,
    )
    return titleId
  }
  const survivor = insert('Alias survivor', { tmdb: 777043 })
  const absorbed = insert('Alias absorbed', { tmdb: 777043 })
  await consolidate(f, survivor, absorbed)
  const reviewedTitle = insert('Reviewed', { tmdb: 777044 })
  const laterSurvivor = insert('Later survivor', {})
  const view = await reviewed(f)
  assert.equal((await decide(f, view.id, '2', f.sofia)).status, 200)
  const plan = await planned(f, view.id)
  assert.equal(plan.get('71').outcome, 'title-unavailable')
  assert.equal(plan.get('71').detail, 'Seerr gave this title no name.')
  assert.equal(plan.get('72').outcome, 'title-unavailable')
  assert.equal(plan.get('72').detail, 'Seerr gave this title no name.')
  assert.equal(plan.get('73').outcome, 'import')
  assert.equal(plan.get('73').titleId, survivor)
  assert.equal(plan.get('74').outcome, 'import')
  assert.equal(plan.get('74').titleId, reviewedTitle)
  assert.equal(plan.get('18').outcome, 'title-conflict')
  await confirm(f, view.id)
  f.store.run(
    'UPDATE titles SET external_ids=? WHERE id=?',
    JSON.stringify({ tmdb: 777044 }),
    laterSurvivor,
  )
  await consolidate(f, laterSurvivor, reviewedTitle)
  assert.equal((await f.drive(view.id)).state, 'completed')
  const outcomes = finalOutcomes(f, view.id)
  assert.equal(outcomes['71'], 'title-unavailable')
  assert.equal(outcomes['72'], 'title-unavailable')
  assert.equal(outcomes['73'], 'imported')
  assert.equal(outcomes['74'], 'changed-in-lantern')
  assert.equal(outcomes['18'], 'title-conflict')
  assert.deepEqual(titlesFor(f, 'movie', 777041), [])
  assert.deepEqual(titlesFor(f, 'series', 777042), [])
  assert.equal(
    Number(
      f.store.one(
        'SELECT COUNT(*) n FROM interests WHERE profile_id=? AND title_id=?',
        f.owner,
        survivor,
      )!.n,
    ),
    1,
  )
  assert.equal(
    Number(
      f.store.one(
        'SELECT COUNT(*) n FROM interests WHERE title_id IN (?,?)',
        reviewedTitle,
        laterSurvivor,
      )!.n,
    ),
    0,
  )
  settled(f, view.id, before)
})
