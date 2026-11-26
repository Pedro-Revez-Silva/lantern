import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { importMetadata } from '../src/server/metadata.ts'
import { seriesTvdb, tvdbIdentity } from '../src/server/arr-series-identity.ts'
import { arrFixture } from './helpers/arr-fixture.ts'

test('the TVDB identity is kept only as a validated positive integer and a later disagreement is recorded, never overwritten', () => {
  const data = (tvdb_id: unknown) => ({ external_ids: { tvdb_id } })
  assert.deepEqual(tvdbIdentity({}, 'series', data(7001)), { tvdb: 7001 })
  assert.deepEqual(tvdbIdentity({}, 'movie', data(7001)), {})
  for (const invalid of [0, -1, 1.5, '7001x', null, undefined, 2 ** 60])
    assert.deepEqual(tvdbIdentity({}, 'series', data(invalid)), {}, String(invalid))
  assert.deepEqual(tvdbIdentity({ tvdb: 7001 }, 'series', data(7001)), {})
  assert.deepEqual(tvdbIdentity({ tvdb: 7001 }, 'series', data(7002)), { tvdb_conflict: 7002 })
  assert.deepEqual(tvdbIdentity({ tvdb: 7001 }, 'series', data(null)), {})
  assert.deepEqual(seriesTvdb({ external_ids: '{"tmdb":1,"tvdb":7001}' }), { tvdb: 7001 })
  assert.match(
    (
      seriesTvdb({ external_ids: '{"tmdb":1,"tvdb":7001,"tvdb_conflict":7002}' }) as {
        problem: string
      }
    ).problem,
    /two different TVDB identities/,
  )
  assert.match(
    (seriesTvdb({ external_ids: '{"tmdb":1}' }) as { problem: string }).problem,
    /no TVDB identity/,
  )
})

test('only genuine positive integers are provider TVDB ids, and only those or canonical decimal strings are stored ones', () => {
  const data = (tvdb_id: unknown) => ({ external_ids: { tvdb_id } })
  for (const malformed of [
    true,
    false,
    [7001],
    '7001',
    '0x10',
    '1e3',
    ' 7001',
    7001.5,
    NaN,
    Infinity,
    {},
    '',
  ])
    assert.deepEqual(tvdbIdentity({}, 'series', data(malformed)), {}, JSON.stringify(malformed))
  assert.deepEqual(tvdbIdentity({ tvdb: '7001' }, 'series', data(7001)), {})
  assert.deepEqual(tvdbIdentity({ tvdb: true }, 'series', data(1)), { tvdb_conflict: 1 })
  assert.deepEqual(tvdbIdentity({ tvdb: [7001] }, 'series', data(7001)), { tvdb_conflict: 7001 })
  assert.deepEqual(tvdbIdentity({ tvdb: '0x10' }, 'series', data(16)), { tvdb_conflict: 16 })
  const stored = (tvdb: unknown) => seriesTvdb({ external_ids: JSON.stringify({ tmdb: 1, tvdb }) })
  assert.deepEqual(stored(7001), { tvdb: 7001 })
  assert.deepEqual(stored('7001'), { tvdb: 7001 })
  for (const malformed of [
    true,
    [7001],
    '0x10',
    '07001',
    ' 7001',
    '1e3',
    '7001.0',
    0,
    -1,
    1.5,
    '9007199254740993',
  ])
    assert.match(
      (stored(malformed) as { problem: string }).problem,
      /not a positive whole number/,
      JSON.stringify(malformed),
    )
})

test('importing and refreshing a series retains its provider TVDB identity; films and earlier identities are unchanged', async (t) => {
  let tvdb: unknown = 7001
  const series = () => ({
    id: 84,
    name: 'Shared Seasons',
    original_name: 'Shared Seasons',
    first_air_date: '2024-01-01',
    original_language: 'en',
    adult: false,
    seasons: [{ season_number: 1, name: 'First season', episode_count: 1 }],
    content_ratings: { results: [{ iso_3166_1: 'PT', rating: 'M/12' }] },
    external_ids: { imdb_id: 'tt7654321', tvdb_id: tvdb },
  })
  const movie = {
    id: 42,
    title: 'A Native Story',
    original_language: 'en',
    release_date: '2025-01-02',
    runtime: 90,
    adult: false,
    release_dates: { results: [{ iso_3166_1: 'PT', release_dates: [{ certification: 'M/6' }] }] },
    external_ids: { imdb_id: 'tt1234567', tvdb_id: 99 },
  }
  let calls = 0
  const server = createServer((request, response) => {
    calls++
    const path = new URL(request.url!, 'http://fixture').pathname
    response.setHeader('Content-Type', 'application/json')
    if (path === '/3/tv/84') return response.end(JSON.stringify(series()))
    if (path === '/3/tv/84/season/1')
      return response.end(
        JSON.stringify({ season_number: 1, episodes: [{ episode_number: 1, name: 'Pilot' }] }),
      )
    if (path === '/3/movie/42') return response.end(JSON.stringify(movie))
    response.statusCode = 404
    response.end('{}')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => new Promise<void>((r) => server.close(() => r())))
  const port = (server.address() as { port: number }).port
  const f = await arrFixture(t, {
    extraOptions: {
      metadataToken: 'fixture-metadata-token',
      metadataBaseUrl: `http://127.0.0.1:${port}/3/`,
    },
  })
  const imported = await importMetadata(f.store, f.ownerProfile(), 'series', 84)
  const ids = () =>
    JSON.parse(f.store.one('SELECT external_ids FROM titles WHERE id=?', imported.id)!.external_ids)
  assert.deepEqual(ids(), { tmdb: 84, imdb: 'tt7654321', tvdb: 7001 })
  const fresh = () => {
    f.store.close()
    f.reopen()
  }
  tvdb = null
  fresh()
  await importMetadata(f.store, f.ownerProfile(), 'series', 84)
  assert.deepEqual(ids(), { tmdb: 84, imdb: 'tt7654321', tvdb: 7001 })
  tvdb = 7002
  fresh()
  await importMetadata(f.store, f.ownerProfile(), 'series', 84)
  assert.deepEqual(ids(), { tmdb: 84, imdb: 'tt7654321', tvdb: 7001, tvdb_conflict: 7002 })
  const seriesCalls = calls
  tvdb = 7001
  fresh()
  await importMetadata(f.store, f.ownerProfile(), 'series', 84)
  assert.ok(calls > seriesCalls)
  assert.deepEqual(ids(), { tmdb: 84, imdb: 'tt7654321', tvdb: 7001, tvdb_conflict: 7002 })
  const film = await importMetadata(f.store, f.ownerProfile(), 'movie', 42)
  assert.deepEqual(
    JSON.parse(f.store.one('SELECT external_ids FROM titles WHERE id=?', film.id)!.external_ids),
    { tmdb: 42, imdb: 'tt1234567' },
  )
})
