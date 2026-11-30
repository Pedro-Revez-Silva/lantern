import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { Store, seedDemo, id, digest } from '../src/server/store.ts'
import {
  active,
  profiles,
  attachAccount,
  selectProfile,
  requestTitle,
  requestDetails,
  titleDto,
  titleRow,
  saveProgress,
  setWatched,
} from '../src/server/domain.ts'
import { discover, importMetadata, loadSeason } from '../src/server/metadata.ts'
import { handleRequest } from '../src/server/http.ts'
import { scanLibrary } from '../src/server/library.ts'
import { saveSeriesSource } from '../src/server/series-matching.ts'

async function fixture(
  t: TestContext,
  seasonTwoEpisodes?: { episode_number: number; name: string }[],
) {
  const calls: { path: string; query: URLSearchParams; authorization?: string }[] = []
  const movie = {
    id: 42,
    title: 'A Native Story',
    original_title: 'A Native Story',
    original_language: 'en',
    release_date: '2025-01-02',
    runtime: 90,
    adult: false,
    overview: 'A discoverable story.',
    genres: [{ name: 'Adventure' }],
    poster_path: '/poster.jpg',
    backdrop_path: '/backdrop.jpg',
    release_dates: { results: [{ iso_3166_1: 'PT', release_dates: [{ certification: 'M/6' }] }] },
    external_ids: { imdb_id: 'tt1234567' },
    credits: {
      cast: [{ name: 'Alex', character: 'Lead' }],
      crew: [{ name: 'Lee', job: 'Director' }],
    },
    videos: { results: [{ type: 'Trailer', site: 'YouTube', official: true, key: 'abcdefghijk' }] },
  }
  const series = {
    id: 84,
    name: 'Shared Seasons',
    original_name: 'Shared Seasons',
    first_air_date: '2024-01-01',
    original_language: 'en',
    adult: false,
    seasons: [
      { season_number: 1, name: 'First season', episode_count: 1 },
      { season_number: 2, name: 'Second season', episode_count: 2 },
    ],
    content_ratings: { results: [{ iso_3166_1: 'PT', rating: 'M/12' }] },
  }
  const server = createServer((request, response) => {
    const u = new URL(request.url!, 'http://fixture')
    calls.push({
      path: u.pathname,
      query: u.searchParams,
      authorization: request.headers.authorization,
    })
    response.setHeader('Content-Type', 'application/json')
    if (u.pathname.includes('search/') || u.pathname.includes('trending/')) {
      response.end(
        JSON.stringify({
          total_pages: 2,
          results: [
            { ...movie, media_type: 'movie' },
            { ...series, media_type: 'tv' },
            { id: 12, name: 'Person', media_type: 'person' },
            { ...movie, id: 13, adult: true },
            { ...movie, id: 14, title: 'Unclassified', media_type: 'movie' },
          ],
        }),
      )
    } else if (u.pathname === '/3/movie/42') response.end(JSON.stringify(movie))
    else if (u.pathname === '/3/movie/14')
      response.end(JSON.stringify({ ...movie, id: 14, release_dates: {} }))
    else if (u.pathname === '/3/tv/84') response.end(JSON.stringify(series))
    else if (/^\/3\/tv\/84\/season\/[12]$/.test(u.pathname)) {
      const number = Number(u.pathname.at(-1))
      response.end(
        JSON.stringify({
          season_number: number,
          episodes:
            (number === 2 ? seasonTwoEpisodes : undefined) ??
            Array.from(
              { length: series.seasons.find((s) => s.season_number === number)!.episode_count },
              (_, i) => ({
                episode_number: i + 1,
                name: `Story ${number}.${i + 1}`,
              }),
            ),
        }),
      )
    } else {
      response.statusCode = 401
      response.end(JSON.stringify({ error: 'fixture-token-must-not-leak' }))
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  )
  const address = server.address() as { port: number }
  const store = new Store(':memory:', {
    demo: true,
    allowDemoAdministration: true,
    metadataToken: 'fixture-token-must-not-leak',
    metadataBaseUrl: `http://127.0.0.1:${address.port}/3/`,
  })
  await seedDemo(store)
  t.after(() => store.close())
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, 'demo-household')
  await selectProfile(store, device, 'pedro')
  const pedro = active(store, device),
    kids = profiles(store, device).find((p) => p.id === 'kids')!
  const req = (path: string, method = 'GET', body?: unknown, csrf = true) =>
    new Request(`http://lantern.local/api/${path}`, {
      method,
      headers: {
        Cookie: `lantern_device=${raw}`,
        Origin: 'http://lantern.local',
        ...(csrf ? { 'X-Lantern-Request': '1' } : {}),
      },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body: JSON.stringify(body ?? {}) }),
    })
  return { store, pedro, kids, device, calls, req, movie, series }
}
async function media(t: TestContext) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const dir = await mkdtemp(join(base, 'metadata-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('discovery is server-authenticated, cached, typed and guarded by native sessions', async (t) => {
  const { store, calls, req } = await fixture(t)
  assert.equal(
    (await handleRequest(store, new Request('http://lantern.local/api/discovery'))).status,
    401,
  )
  assert.equal(
    (
      await handleRequest(
        store,
        req('metadata/import', 'POST', { kind: 'movie', providerId: 42 }, false),
      )
    ).status,
    403,
  )
  for (let n = 0; n < 2; n++) {
    const response = await handleRequest(store, req('discovery?q=story&kind=all'))
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.deepEqual(
      data.results.map((r: any) => r.kind),
      ['movie', 'series', 'movie'],
    )
    assert.equal(JSON.stringify(data).includes('fixture-token'), false)
  }
  assert.equal(calls.length, 1)
  assert.equal(calls[0].authorization, 'Bearer fixture-token-must-not-leak')
  assert.equal(calls[0].query.get('include_adult'), 'false')
})
test('title HTTP responses tolerate incomplete stored details without rewriting identity, classification or source data', async (t) => {
  const { store, pedro, req } = await fixture(t)
  const title = await importMetadata(store, pedro, 'movie', 42)
  for (const details of [
    '{}',
    'null',
    '[]',
    '{invalid',
    JSON.stringify({
      originalLanguage: 'en',
      directors: [null, 'Known director'],
      cast: [null, { name: 'Known actor' }, { name: false }],
      trailer: 'javascript:invalid',
      providerId: 999,
    }),
  ]) {
    store.run('UPDATE title_metadata SET details=? WHERE title_id=?', details, title.id)
    const response = await handleRequest(store, req(`titles/${title.id}`))
    assert.equal(response.status, 200, await response.clone().text())
    const safe = await response.json()
    assert.equal(safe.id, title.id)
    assert.equal(safe.ageRating, title.ageRating)
    assert.equal(safe.metadata.providerId, 42)
    assert.equal(typeof safe.metadata.originalLanguage, 'string')
    assert.ok(Array.isArray(safe.metadata.directors))
    assert.ok(Array.isArray(safe.metadata.cast))
    assert.equal(safe.metadata.trailer, null)
    assert.equal(
      store.one('SELECT details FROM title_metadata WHERE title_id=?', title.id)!.details,
      details,
    )
  }
  const partial = titleDto(store, pedro, titleRow(store, pedro, title.id))
  assert.deepEqual(partial.metadata!.directors, ['Known director'])
  assert.deepEqual(partial.metadata!.cast, [{ name: 'Known actor', character: '' }])
  const refreshed = await importMetadata(store, pedro, 'movie', 42)
  assert.equal(refreshed.id, title.id)
  assert.equal(refreshed.metadata!.originalName, 'A Native Story')
  assert.deepEqual(refreshed.metadata!.directors, ['Lee'])
})
test('concurrent imports have one native identity and refresh preserves requests, progress and explicit classification', async (t) => {
  const { store, pedro, req } = await fixture(t)
  const titles = await Promise.all([
    importMetadata(store, pedro, 'movie', 42),
    importMetadata(store, pedro, 'movie', 42),
  ])
  const title = titles[0]
  assert.equal(titles[1].id, title.id)
  assert.equal(store.one('SELECT COUNT(*) n FROM title_metadata')!.n, 1)
  assert.equal(title.ageRating, 6)
  assert.equal(title.metadata!.trailer, 'https://www.youtube.com/watch?v=abcdefghijk')
  requestTitle(store, pedro, title.id)
  const interest = requestDetails(store, pedro, title.id).id
  saveProgress(store, pedro, title.id, title.id, 30, 90, false)
  assert.equal(
    (await handleRequest(store, req(`titles/${title.id}`, 'PATCH', { ageRating: null }))).status,
    200,
  )
  const refreshed = await importMetadata(store, pedro, 'movie', 42)
  assert.equal(refreshed.id, title.id)
  assert.equal(refreshed.ageRating, null)
  assert.equal(refreshed.position, 30)
  assert.equal(requestDetails(store, pedro, title.id).id, interest)
})
test('restricted discovery and import do not treat missing certification as safe', async (t) => {
  const { store, pedro, kids } = await fixture(t)
  assert.equal((await discover(store, kids, new URLSearchParams())).results.length, 0)
  await assert.rejects(importMetadata(store, kids, 'movie', 14), /not classified/)
  assert.equal(store.one('SELECT COUNT(*) n FROM title_metadata')!.n, 0)
  const title = await importMetadata(store, pedro, 'movie', 42)
  const discovery = await discover(store, kids, new URLSearchParams())
  assert.deepEqual(
    discovery.results.map((r) => r.titleId),
    [title.id],
  )
  await assert.rejects(importMetadata(store, kids, 'series', 84), /not classified/)
})
test('all-season readiness accounts for unloaded seasons and later imports retain episode identities', async (t) => {
  const { store, pedro, series } = await fixture(t)
  const title = await importMetadata(store, pedro, 'series', 84)
  assert.equal(title.seasons.length, 2)
  assert.equal(title.episodes.length, 1)
  assert.throws(() => setWatched(store, pedro, title.id, true), /Load all season/)
  requestTitle(store, pedro, title.id, [2])
  assert.deepEqual(requestDetails(store, pedro, title.id).seasons, [2])
  requestTitle(store, pedro, title.id)
  const dir = await media(t),
    path = join(dir, 'presence.mp4')
  await writeFile(path, 'presence')
  const insert = (ep: string) =>
    store.run(
      'INSERT OR IGNORE INTO files (id,title_id,episode_id,path,mime) VALUES (?,?,?,?,?)',
      ep,
      title.id,
      ep,
      `${path}-${ep}`,
      'video/mp4',
    )
  store.options.mediaRoot = dir
  const first = title.episodes[0]
  await writeFile(`${path}-${first.id}`, 'presence')
  insert(first.id)
  assert.equal(requestDetails(store, pedro, title.id).availability, 'partial')
  const loaded = await loadSeason(store, pedro, title.id, 2)
  const episodeIds = loaded.episodes.map((e) => e.id)
  assert.equal(loaded.episodes.length, 3)
  for (const ep of loaded.episodes.slice(1)) {
    await writeFile(`${path}-${ep.id}`, 'presence')
    insert(ep.id)
  }
  assert.equal(requestDetails(store, pedro, title.id).availability, 'ready')
  assert.deepEqual(
    (await loadSeason(store, pedro, title.id, 2)).episodes.map((e) => e.id),
    episodeIds,
  )
  series.seasons[1].episode_count = 3
  store.options.metadataLanguage = 'fr'
  const refreshed = await importMetadata(store, pedro, 'series', 84)
  assert.equal(refreshed.seasons[1].loaded, false)
  assert.equal(requestDetails(store, pedro, title.id).availability, 'partial')
  const expanded = await loadSeason(store, pedro, title.id, 2)
  assert.equal(expanded.episodes.length, 4)
  assert.deepEqual(
    expanded.episodes.slice(0, 3).map((e) => e.id),
    episodeIds,
  )
})
test('metadata linking is explicit, preserves native history and refuses scene/broadcast guesses', async (t) => {
  const { store, pedro, kids } = await fixture(t)
  requestTitle(store, pedro, 'sintel')
  const requestId = requestDetails(store, pedro, 'sintel').id
  await assert.rejects(
    importMetadata(store, kids, 'movie', 42, 'sintel'),
    /permission|administrator|household owner/i,
  )
  const linked = await importMetadata(store, pedro, 'movie', 42, 'sintel')
  assert.equal(linked.id, 'sintel')
  assert.equal(requestDetails(store, pedro, 'sintel').id, requestId)
  await assert.rejects(importMetadata(store, pedro, 'movie', 42, 'spring'), /already linked/)
  const before = store.all('SELECT id,season,number FROM episodes WHERE title_id=?', 'film-club')
  await assert.rejects(importMetadata(store, pedro, 'series', 84, 'film-club'), /scene\/broadcast/)
  assert.deepEqual(
    store.all('SELECT id,season,number FROM episodes WHERE title_id=?', 'film-club'),
    before,
  )
})
test('scanner reuses provider episode identities so files, requests and progress converge', async (t) => {
  const { store, pedro } = await fixture(t)
  const title = await importMetadata(store, pedro, 'series', 84)
  const ep = title.episodes[0]
  requestTitle(store, pedro, title.id, [1])
  saveProgress(store, pedro, title.id, ep.id, 20, 60, false)
  const dir = await media(t)
  store.options.mediaRoot = dir
  await writeFile(join(dir, 'Shared Seasons S01E01.mp4'), 'ffprobe-unreadable-presence-fixture')
  await assert.rejects(scanLibrary(store), /Review library source numbering/)
  saveSeriesSource(store, titleRow(store, pedro, title.id), pedro.id, {
    kind: 'library',
    indexerId: 0,
    group: '',
    name: 'Native library metadata',
    mode: 'native',
    evidence: 'These filenames use the provider episode order.',
  })
  await scanLibrary(store)
  store.run('UPDATE titles SET name=? WHERE id=?', 'Localized title', title.id)
  await scanLibrary(store)
  assert.equal(
    store.one(
      'SELECT COUNT(*) n FROM titles WHERE id NOT IN (SELECT id FROM titles WHERE sample=1)',
    )!.n,
    1,
  )
  const scanned = titleDto(store, pedro, titleRow(store, pedro, title.id))
  assert.equal(scanned.episodes[0].id, ep.id)
  assert.ok(scanned.episodes[0].fileId)
  assert.equal(scanned.episodes[0].position, 20)
  assert.equal(requestDetails(store, pedro, title.id).availability, 'ready')
  assert.equal(store.one('SELECT COUNT(*) n FROM episodes WHERE title_id=?', title.id)!.n, 1)
})
test('configuration and provider failures expose no credential or upstream error body', async (t) => {
  const { store, pedro, req } = await fixture(t)
  const response = await handleRequest(
    store,
    req('metadata/import', 'POST', { kind: 'movie', providerId: 900 }),
  )
  assert.equal(response.status, 502)
  assert.equal((await response.text()).includes('fixture-token'), false)
  store.options.metadataToken = undefined
  assert.equal((await discover(store, pedro, new URLSearchParams())).configured, false)
  await assert.rejects(importMetadata(store, pedro, 'movie', 42), /not configured/)
})

test('concurrent explicit matches cannot assign conflicting provider identities to one title', async (t) => {
  const { store, pedro } = await fixture(t)
  const result = await Promise.allSettled([
    importMetadata(store, pedro, 'movie', 42, 'sintel'),
    importMetadata(store, pedro, 'movie', 14, 'sintel'),
  ])
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(store.one('SELECT COUNT(*) n FROM title_metadata WHERE title_id=?', 'sintel')!.n, 1)
  const metadata = store.one(
    'SELECT provider_id,details FROM title_metadata WHERE title_id=?',
    'sintel',
  )!
  assert.equal(JSON.parse(metadata.details).providerId, metadata.provider_id)
})

test('metadata import preserves a manual classification committed before its write', async (t) => {
  const { store, pedro } = await fixture(t)
  const first = await importMetadata(store, pedro, 'movie', 42)
  const transaction = store.transaction.bind(store)
  store.transaction = (work) => {
    transaction(() => {
      store.run('UPDATE titles SET age_rating=18 WHERE id=?', first.id)
      store.run('INSERT INTO title_overrides (title_id) VALUES (?)', first.id)
    })
    return transaction(work)
  }
  const refreshed = await importMetadata(store, pedro, 'movie', 42)
  assert.equal(refreshed.ageRating, 18)
})

test('season load skips provider episode numbers outside the safe integer range', async (t) => {
  const { store, pedro, req } = await fixture(t, [
    { episode_number: 1, name: 'Ordinary episode' },
    { episode_number: Number.MAX_SAFE_INTEGER + 1, name: 'Oversized episode' },
    { episode_number: Number.MAX_SAFE_INTEGER, name: 'Largest safe episode' },
  ])
  const title = await importMetadata(store, pedro, 'series', 84)
  const response = await handleRequest(store, req(`metadata/${title.id}/seasons/2`, 'POST'))
  assert.equal(response.status, 200)
  assert.deepEqual(
    store
      .all(
        'SELECT number,name FROM episodes WHERE title_id=? AND season=2 ORDER BY number',
        title.id,
      )
      .map((row) => [row.number, row.name]),
    [
      [1, 'Ordinary episode'],
      [Number.MAX_SAFE_INTEGER, 'Largest safe episode'],
    ],
  )
  assert.equal(
    store.one('SELECT loaded FROM title_seasons WHERE title_id=? AND number=2', title.id)!.loaded,
    1,
  )
})

test('import stores trailers only when the provider key is a string', async (t) => {
  const { store, pedro, movie } = await fixture(t)
  Object.assign(movie.videos.results[0]!, { key: ['Abc12345xY_'] })
  const title = await importMetadata(store, pedro, 'movie', 42)
  assert.equal(title.metadata!.trailer, null)
  const { details } = store.one('SELECT details FROM title_metadata WHERE title_id=?', title.id)!
  assert.equal(JSON.parse(details).trailer, null)
})

test('malformed movie certifications leave the restricted catalogue unchanged', async (t) => {
  const { store, kids, pedro, device, req, movie } = await fixture(t)
  store.run(
    "INSERT INTO titles(id,name,kind,age_rating,overview,poster) VALUES('metadata-film','Rated film','movie',15,'Original overview','original.jpg')",
  )
  store.run(
    "INSERT INTO title_metadata(title_id,provider_id,kind,details) VALUES('metadata-film',42,'movie','{}')",
  )
  store.run('UPDATE profiles SET age_limit=15 WHERE id=?', kids.id)
  Object.assign(movie.release_dates, { results: {} })
  const before = store.one("SELECT * FROM titles WHERE id='metadata-film'")
  await selectProfile(store, device, kids.id)
  const restricted = await handleRequest(store, req('catalogue/page'))
  assert.equal(restricted.status, 200)
  const catalogueBefore = await restricted.json()
  assert.ok(catalogueBefore.items.some((item: { id: string }) => item.id === 'metadata-film'))
  await selectProfile(store, device, pedro.id)
  const refreshed = await handleRequest(
    store,
    req('metadata/import', 'POST', { kind: 'movie', providerId: 42 }),
  )
  assert.equal(refreshed.status, 500)
  assert.deepEqual(store.one("SELECT * FROM titles WHERE id='metadata-film'"), before)
  await selectProfile(store, device, kids.id)
  const catalogue = await handleRequest(store, req('catalogue/page'))
  assert.equal(catalogue.status, 200)
  assert.deepEqual(await catalogue.json(), catalogueBefore)
})
