import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir, rename, writeFile, symlink } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { fixture, video, torrent } from './helpers/acquisition.ts'
import { Store } from '../src/server/store.ts'
import {
  sourceNumbers,
  saveSeriesSource,
  saveEpisodeAlias,
  saveSourceSeason,
  seriesReleaseMatch,
  matchDownloadedEpisode,
  sourceQueries,
  matchingContext,
  matchingSignature,
  findSeriesSource,
} from '../src/server/series-matching.ts'
import {
  requestTitle,
  requestDetails,
  titleRow,
  saveProgress,
  selectProfile,
} from '../src/server/domain.ts'
import { searchReleases, dispatchRelease, importDownload } from '../src/server/acquisition.ts'
import { torrentHash } from '../src/server/acquisition-connectors.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { scanLibrary } from '../src/server/library.ts'
import { handleRequest } from '../src/server/http.ts'
import { requestEpisode } from '../src/lib/requests.ts'

const enabled = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}
async function setup(t: TestContext, persistent = false) {
  const f = await fixture(t, persistent)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'film-club'")
  f.policy('film-club')
  f.store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('film-club',1,'Season 1',2,1)",
  )
  requestTitle(f.store, f.pedro, 'film-club', [1])
  f.state.releaseTitle = 'Blender Film Club 2026 S01 English 720p'
  return { ...f, worker: new BackgroundWorker(f.store) }
}
function rule(
  f: Awaited<ReturnType<typeof setup>>,
  mode: 'native' | 'aliases' | 'review' = 'native',
  kind: 'library' | 'prowlarr' = 'prowlarr',
  group = '',
) {
  const context = saveSeriesSource(f.store, titleRow(f.store, f.pedro, 'film-club'), f.pedro.id, {
    kind,
    indexerId: kind === 'library' ? 0 : 7,
    group,
    name: `Reviewed ${kind} ${group || 'default'}`,
    mode,
    evidence: 'Reviewed source numbering against native metadata.',
  })
  return context.sources.find((s) => s.kind === kind && s.group === group.toLowerCase())!
}
function release(title = 'Blender Film Club 2026 S01 English 720p') {
  return { title, indexerId: 7 }
}
function forceDue(store: Store) {
  store.run('UPDATE background_jobs SET next_at=0')
}
function queue(store: Store) {
  return store.one("SELECT * FROM background_jobs WHERE target='film-club'")!
}
function episode(f: Awaited<ReturnType<typeof setup>>, id: string, season: number, number: number) {
  f.store.run(
    'INSERT INTO episodes VALUES (?,?,?,?,?)',
    id,
    'film-club',
    season,
    number,
    `Native S${season}E${number}`,
  )
}

test('number parser distinguishes episodes, season ranges and unsafe combined/date/absolute forms', () => {
  assert.deepEqual(sourceNumbers('Show.S06E13.1080p'), { kind: 'episode', season: 6, number: 13 })
  assert.deepEqual(sourceNumbers('Show.6x13.720p'), { kind: 'episode', season: 6, number: 13 })
  assert.deepEqual(sourceNumbers('Show.S01-S03.Complete'), { kind: 'seasons', seasons: [1, 2, 3] })
  assert.deepEqual(sourceNumbers('Show.Season.2.720p'), { kind: 'seasons', seasons: [2] })
  for (const name of [
    'Show.S01E01E02',
    'Show.S01E01-E02',
    'Show.S01E01-02',
    'Show.S01E01.S02E01',
    'Show.S01-S02.S03',
    'Show.2026.10.26',
    'Show.013.720p',
    'Show.S03-S01',
  ])
    assert.equal(sourceNumbers(name).kind, 'unknown', name)
})

test('native packs need complete metadata and cannot exceed approved native scope', async (t) => {
  const f = await setup(t)
  assert.equal(seriesReleaseMatch(f.store, 'film-club', release(), [1]).automatic, false)
  rule(f)
  const match = seriesReleaseMatch(f.store, 'film-club', release(), [1])
  assert.equal(match.automatic, true)
  assert.deepEqual(match.episodeIds, ['film-club-1', 'film-club-2'])
  assert.equal(seriesReleaseMatch(f.store, 'film-club', release(), [2]).automatic, false)
  f.store.run("UPDATE title_seasons SET episode_count=3 WHERE title_id='film-club'")
  assert.equal(seriesReleaseMatch(f.store, 'film-club', release(), [1]).automatic, false)
})

test('a reviewed scene coordinate maps to the intended native episode even when the same numbers exist natively', async (t) => {
  const f = await setup(t)
  episode(f, 'native-five', 5, 13)
  episode(f, 'native-six', 6, 13)
  const source = rule(f, 'aliases')
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    number: 13,
    episodeId: 'native-five',
    evidence: 'Scene S06E13 is native S05E13, not the native S06E13 entry.',
  })
  const r = release('Blender Film Club 2026 S06E13 English 720p')
  const match = seriesReleaseMatch(f.store, 'film-club', r, [5])
  assert.equal(match.automatic, true)
  assert.deepEqual(match.episodeIds, ['native-five'])
  assert.equal(
    matchDownloadedEpisode(f.store, 'film-club', r, 'Show.S06E13.mp4').episodeId,
    'native-five',
  )
  assert.equal(seriesReleaseMatch(f.store, 'film-club', r, [6]).automatic, false)
  const queries = sourceQueries(f.store, titleRow(f.store, f.pedro, 'film-club'), [
    { id: 'native-five', season: 5, number: 13 },
  ])
  assert.match(queries[0].query, /S06/)
  assert.doesNotMatch(queries[0].query, /S05/)
  assert.equal(f.store.one('SELECT season FROM episodes WHERE id=?', 'native-five')!.season, 5)
})

test('alias packs require full declared source coverage; blocked and duplicate mappings stay explicit', async (t) => {
  const f = await setup(t),
    source = rule(f, 'aliases')
  const alias = (number: number, episodeId: string | null) =>
    saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
      sourceId: source.id,
      season: 6,
      number,
      episodeId,
      evidence: 'Reviewed source-to-native alias.',
    })
  alias(1, 'film-club-1')
  assert.equal(
    seriesReleaseMatch(
      f.store,
      'film-club',
      release('Blender Film Club 2026 S06 English 720p'),
      [1],
    ).automatic,
    false,
  )
  saveSourceSeason(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    episodeCount: 2,
    evidence: 'The source season contains exactly two episodes.',
  })
  assert.equal(
    seriesReleaseMatch(
      f.store,
      'film-club',
      release('Blender Film Club 2026 S06 English 720p'),
      [1],
    ).automatic,
    false,
  )
  assert.throws(() => alias(2, 'film-club-1'), /Another source coordinate/)
  alias(2, 'film-club-2')
  assert.equal(
    seriesReleaseMatch(
      f.store,
      'film-club',
      release('Blender Film Club 2026 S06 English 720p'),
      [1],
    ).automatic,
    true,
  )
  const before = matchingSignature(f.store, 'film-club')
  alias(2, null)
  assert.notEqual(matchingSignature(f.store, 'film-club'), before)
  assert.equal(
    seriesReleaseMatch(
      f.store,
      'film-club',
      release('Blender Film Club 2026 S06 English 720p'),
      [1],
    ).automatic,
    false,
  )
  assert.ok(matchingContext(f.store, 'film-club').audit.length >= 4)
})

test('source/group rules isolate namespaces and title words cannot masquerade as pack markers', async (t) => {
  const f = await setup(t)
  rule(f, 'native')
  const blocked = rule(f, 'review', 'prowlarr', 'bad-group')
  assert.equal(
    findSeriesSource(f.store, 'film-club', 'prowlarr', 7, 'Show.S01-BAD-GROUP[site].mkv')!.id,
    blocked.id,
  )
  assert.equal(
    seriesReleaseMatch(
      f.store,
      'film-club',
      release('Blender Film Club 2026 S01 English 720p-BAD-GROUP'),
      [1],
    ).automatic,
    false,
  )
  assert.equal(
    seriesReleaseMatch(f.store, 'film-club', { ...release(), indexerId: 8 }, [1]).automatic,
    false,
  )
  f.store.run("UPDATE titles SET name='S01' WHERE id='film-club'")
  assert.equal(
    seriesReleaseMatch(f.store, 'film-club', release('S01 2026 Complete English 720p'), [1])
      .automatic,
    false,
  )
})

test('mapping revisions invalidate cached selection and stop a stale import before file references are written', async (t) => {
  const f = await setup(t),
    source = rule(f)
  let search = await searchReleases(f.store, f.pedro, 'film-club')
  assert.equal(search.results[0].warnings.length, 0)
  rule(f)
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'film-club', search.results[0].id, '', [1]),
    /policy changed/,
  )
  search = await searchReleases(f.store, f.pedro, 'film-club')
  const job = await dispatchRelease(f.store, f.pedro, 'film-club', search.results[0].id, '', [1])
  f.state.files = [await video(f.root, 'eng', 'payload/Show.S01E01.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  f.state.beforeFiles = async () => {
    f.state.beforeFiles = null
    saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
      sourceId: source.id,
      season: 1,
      number: 1,
      episodeId: 'film-club-2',
      evidence: 'A new review changed this source coordinate.',
    })
  }
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [
      { index: 0, episodeId: 'film-club-1', audioEvidence: '' },
    ]),
    /policy changed during inspection/,
  )
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
})

test('background season-pack acquisition imports every mapped file and preserves personal progress', async (t) => {
  const f = await setup(t)
  rule(f)
  saveProgress(f.store, f.pedro, 'film-club', 'film-club-1', 20, 60, false)
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
  assert.match(f.state.searchQueries[0].get('query')!, /S01/)
  f.state.files = [
    await video(f.root, 'eng', 'payload/Show.S01E01.mp4'),
    { ...(await video(f.root, 'eng', 'payload/Show.S01E02.mp4')), index: 1 },
  ]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  await f.worker.runOnce()
  assert.equal(queue(f.store).state, 'completed')
  assert.equal(requestDetails(f.store, f.pedro, 'film-club').availability, 'ready')
  assert.equal(f.store.one("SELECT COUNT(*) n FROM files WHERE title_id='film-club'")!.n, 2)
  assert.equal(
    f.store.one("SELECT position FROM progress WHERE item_id='film-club-1'")!.position,
    20,
  )
  assert.equal(f.state.addCalls, 1)
  assert.ok(
    f.store
      .all("SELECT details FROM acquisition_audit WHERE action='file-import'")
      .every((a) => JSON.parse(a.details).numbering.episodeId),
  )
})

test('a scene-numbered episode is acquired and imported under the reviewed native season', async (t) => {
  const f = await setup(t)
  episode(f, 'five-thirteen', 5, 13)
  episode(f, 'six-thirteen', 6, 13)
  f.store.run("INSERT INTO title_seasons VALUES ('film-club',5,'Season 5',1,1)")
  requestTitle(f.store, f.pedro, 'film-club', [5])
  const source = rule(f, 'aliases')
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    number: 13,
    episodeId: 'five-thirteen',
    evidence: 'Source scene episode maps to the reviewed native episode.',
  })
  f.state.releaseTitle = 'Blender Film Club 2026 S06E13 English 720p'
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
  assert.deepEqual(JSON.parse(f.store.one('SELECT scope FROM download_jobs')!.scope), [5])
  f.state.files = [await video(f.root, 'eng', 'payload/Show.S06E13.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  await f.worker.runOnce()
  assert.equal(f.store.one('SELECT episode_id FROM files')!.episode_id, 'five-thirteen')
  const provenance = f.store.one('SELECT * FROM file_episode_sources')!
  assert.equal(provenance.source_season, 6)
  assert.equal(provenance.source_episode, 13)
  assert.equal(provenance.episode_id, 'five-thirteen')
  assert.equal(queue(f.store).state, 'completed')
  const request = requestDetails(f.store, f.pedro, 'film-club')
  assert.equal(requestEpisode(request), 'five-thirteen')
  assert.equal(requestEpisode({ ...request, seasons: [6] }), undefined)
})

test('completed payload association does not prevent acquisition of a newly requested season', async (t) => {
  const f = await setup(t)
  rule(f)
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  f.state.files = [
    await video(f.root, 'eng', 'payload/Show.S01E01.mp4'),
    { ...(await video(f.root, 'eng', 'payload/Show.S01E02.mp4')), index: 1 },
  ]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  await f.worker.runOnce()
  assert.equal(queue(f.store).state, 'completed')
  episode(f, 'season-two', 2, 1)
  f.store.run("INSERT INTO title_seasons VALUES ('film-club',2,'Season 2',1,1)")
  requestTitle(f.store, f.pedro, 'film-club', [1, 2])
  f.state.torrents = [f.state.torrent!]
  f.state.artifact = Buffer.from(torrent.toString().replace('movie.mp4', 'other.mp4'))
  f.state.infoHash = torrentHash(f.state.artifact)
  f.state.releaseTitle = 'Blender Film Club 2026 S02 English 720p'
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 2)
  assert.match(f.state.searchQueries.at(-1)!.get('query')!, /S02/)
  f.state.files = [await video(f.root, 'eng', 'payload/Show.S02E01.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  await f.worker.runOnce()
  assert.equal(queue(f.store).state, 'completed')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM download_jobs')!.n, 2)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 3)
})

test('unmapped or combined payloads do not become ready through automatic import', async (t) => {
  for (const filename of ['Show.S01E01E02.mp4', 'Show.S02E01.mp4'])
    await t.test(filename, async (t) => {
      const f = await setup(t)
      rule(f)
      configureAutomation(f.store, f.pedro, enabled)
      await f.worker.runOnce()
      f.state.files = [await video(f.root, 'eng', `payload/${filename}`)]
      Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
      forceDue(f.store)
      await f.worker.runOnce()
      assert.equal(queue(f.store).state, 'review')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
    })
})

test('library aliases preserve native identity and a failed later scan preserves prior file presence', async (t) => {
  const f = await setup(t)
  episode(f, 'native-five', 5, 13)
  episode(f, 'native-six', 6, 13)
  const root = join(f.root, 'library')
  await mkdir(root)
  f.store.options.mediaRoot = root
  f.store.options.downloadRoot = join(f.root, 'downloads')
  await mkdir(f.store.options.downloadRoot)
  const source = rule(f, 'aliases', 'library')
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    number: 13,
    episodeId: 'native-five',
    evidence: 'Reviewed library scene-to-native mapping.',
  })
  await video(root, 'eng', 'Blender Film Club S06E13.mp4')
  await scanLibrary(f.store)
  assert.equal(f.store.one('SELECT episode_id FROM files')!.episode_id, 'native-five')
  const provenance = f.store.one('SELECT * FROM file_episode_sources')!
  assert.equal(provenance.source_season, 6)
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    number: 13,
    episodeId: 'native-six',
    evidence: 'A later rule affects future files; the existing binding is retained.',
  })
  await scanLibrary(f.store)
  assert.equal(f.store.one('SELECT episode_id FROM files')!.episode_id, 'native-five')
  assert.deepEqual(f.store.one('SELECT * FROM file_episode_sources'), provenance)
  assert.ok(
    matchingContext(f.store, 'film-club').audit.some(
      (a) => JSON.parse(a.details).revision === provenance.source_revision,
    ),
  )
  await video(root, 'eng', 'Blender Film Club S06E14.mp4')
  await assert.rejects(scanLibrary(f.store), /Review library source numbering/)
  assert.equal(f.store.one('SELECT present FROM files')!.present, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episodes WHERE season=6 AND number=14')!.n, 0)
})

test('mapping endpoints enforce current administrator, title ownership and bounded evidence', async (t) => {
  const f = await setup(t)
  assert.equal((await handleRequest(f.store, f.req('series/film-club/matching'))).status, 200)
  assert.equal((await handleRequest(f.store, f.req('series/sintel/matching'))).status, 400)
  const bad = await handleRequest(
    f.store,
    f.req('series/film-club/matching/sources', 'POST', {
      kind: 'prowlarr',
      indexerId: 7,
      group: '',
      name: 'Bad',
      mode: 'native',
      evidence: '',
    }),
  )
  assert.equal(bad.status, 400)
  await selectProfile(f.store, f.device, 'sofia')
  assert.equal(
    (await handleRequest(f.store, f.req('series/film-club/matching', 'GET', undefined, 'sofia')))
      .status,
    403,
  )
  assert.equal((await handleRequest(f.store, f.req('series/film-club/matching'))).status, 409)
})

test('a request scope change during validation cannot import the old native season', async (t) => {
  const f = await setup(t)
  rule(f)
  episode(f, 'second-season', 2, 1)
  f.store.run("INSERT INTO title_seasons VALUES ('film-club',2,'Season 2',1,1)")
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  f.state.files = [await video(f.root, 'eng', 'payload/Show.S01E01.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  f.state.beforeFiles = async () => {
    f.state.beforeFiles = null
    requestTitle(f.store, f.pedro, 'film-club', [2])
  }
  forceDue(f.store)
  await f.worker.runOnce()
  assert.equal(queue(f.store).state, 'review')
  assert.match(queue(f.store).message, /approved season scope changed/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
})

test('current administrator visibility is rechecked even when another profile keeps an approved interest', async (t) => {
  const f = await setup(t)
  rule(f)
  requestTitle(f.store, f.sofia, 'film-club', [1])
  configureAutomation(f.store, f.pedro, enabled)
  f.state.beforeArtifact = async () => {
    f.store.run('UPDATE profiles SET age_limit=8 WHERE id=?', f.pedro.id)
  }
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 0)
  assert.equal(queue(f.store).state, 'review')
  assert.ok(requestDetails(f.store, f.sofia, 'film-club'))
})

test('unloaded provider episodes are fetched natively before planning an approved season', async (t) => {
  const f = await setup(t)
  rule(f)
  f.store.run("INSERT INTO title_seasons VALUES ('film-club',2,'Season 2',1,0)")
  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('film-club',84,'series',?)",
    JSON.stringify({ originalName: 'Blender Film Club', originalLanguage: 'en' }),
  )
  requestTitle(f.store, f.pedro, 'film-club', [2])
  f.state.releaseTitle = 'Blender Film Club 2026 S02 English 720p'
  const calls: string[] = []
  const provider = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-metadata-token')
    calls.push(req.url!)
    res.setHeader('Content-Type', 'application/json')
    res.end(
      JSON.stringify({
        season_number: 2,
        episodes: [
          { id: 8421, episode_number: 1, name: 'Native second-season episode', runtime: 20 },
        ],
      }),
    )
  })
  await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r))
  t.after(
    () =>
      new Promise<void>((r) => {
        provider.closeAllConnections()
        provider.close(() => r())
      }),
  )
  Object.assign(f.store.options, {
    metadataToken: 'fixture-metadata-token',
    metadataBaseUrl: `http://127.0.0.1:${(provider.address() as { port: number }).port}/`,
  })
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(calls.length, 1)
  assert.match(calls[0], /tv\/84\/season\/2/)
  assert.ok(
    f.store.one("SELECT id FROM episodes WHERE title_id='film-club' AND season=2 AND number=1"),
  )
  assert.equal(f.state.addCalls, 1)
  assert.match(f.state.searchQueries[0].get('query')!, /S02/)
})

test('the best candidate survives bounded-cache eviction while several reviewed sources are searched', async (t) => {
  const f = await setup(t)
  rule(f)
  for (const indexerId of [8, 9])
    saveSeriesSource(f.store, titleRow(f.store, f.pedro, 'film-club'), f.pedro.id, {
      kind: 'prowlarr',
      indexerId,
      group: '',
      name: `Reviewed indexer ${indexerId}`,
      mode: 'native',
      evidence: 'This source uses the native numbering.',
    })
  let calls = 0
  f.state.beforeSearch = async () => {
    const indexerId = [7, 8, 9][calls++]
    f.state.searchResults = Array.from({ length: 200 }, (_, i) => ({
      title: `Blender Film Club 2026 S01E01 English ${indexerId === 7 ? '720' : '480'}p-G${i}`,
      indexerId,
      size: 1000000,
      seeders: 5,
      protocol: 'torrent',
      infoHash: f.state.infoHash,
      downloadUrl: `magnet:?xt=urn:btih:${f.state.infoHash}`,
    }))
  }
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(f.state.searchQueries.length, 3)
  assert.equal(f.state.addCalls, 1)
  assert.equal(f.store.one('SELECT indexer_id FROM download_jobs')!.indexer_id, 7)
})

test('source aliases, file provenance and personal history survive restart and a missing payload', async (t) => {
  const f = await setup(t, true)
  episode(f, 'persist-five', 5, 13)
  episode(f, 'persist-six', 6, 13)
  f.store.run("INSERT INTO title_seasons VALUES ('film-club',5,'Season 5',1,1)")
  requestTitle(f.store, f.pedro, 'film-club', [5])
  const source = rule(f, 'aliases')
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    number: 13,
    episodeId: 'persist-five',
    evidence: 'Persisted source six to native five mapping.',
  })
  saveProgress(f.store, f.pedro, 'film-club', 'persist-five', 20, 60, false)
  f.state.releaseTitle = 'Blender Film Club 2026 S06E13 English 720p'
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  f.state.files = [await video(f.root, 'eng', 'payload/Show.S06E13.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  await f.worker.runOnce()
  const mapping = matchingContext(f.store, 'film-club'),
    provenance = f.store.one('SELECT * FROM file_episode_sources')!,
    interest = requestDetails(f.store, f.pedro, 'film-club').id
  const options = { ...f.store.options }
  f.store.close()
  const reopened = new Store(join(f.root, 'native.sqlite'), options)
  t.after(() => reopened.close())
  assert.deepEqual(matchingContext(reopened, 'film-club'), mapping)
  assert.deepEqual(reopened.one('SELECT * FROM file_episode_sources'), provenance)
  assert.equal(requestDetails(reopened, f.pedro, 'film-club').id, interest)
  assert.equal(
    reopened.one("SELECT position FROM progress WHERE item_id='persist-five'")!.position,
    20,
  )
  assert.deepEqual(
    seriesReleaseMatch(reopened, 'film-club', release(f.state.releaseTitle), [5]).episodeIds,
    ['persist-five'],
  )
  const path = join(f.root, f.state.files[0].name)
  await rename(path, path + '.offline')
  assert.equal(requestDetails(reopened, f.pedro, 'film-club').availability, 'unavailable')
  await new BackgroundWorker(reopened).runOnce()
  assert.equal(queue(reopened).state, 'review')
  assert.equal(f.state.addCalls, 1)
  assert.deepEqual(reopened.one('SELECT * FROM file_episode_sources'), provenance)
})

test('automatic import cannot validate a concat wrapper that follows media outside the payload root', async (t) => {
  const f = await setup(t)
  rule(f)
  const root = join(f.root, 'downloads')
  await mkdir(root)
  f.store.options.downloadRoot = root
  await video(f.root, 'eng', 'private.mp4')
  const outside = join(f.root, 'outside.ts')
  await promisify(execFile)('ffmpeg', [
    '-v',
    'error',
    '-i',
    join(f.root, 'private.mp4'),
    '-c',
    'copy',
    '-f',
    'mpegts',
    '-y',
    outside,
  ])
  await mkdir(join(root, 'payload'))
  await symlink(outside, join(root, 'payload', 'link.ts'))
  await writeFile(
    join(root, 'payload', 'Show.S01E01.mp4'),
    "ffconcat version 1.0\nfile 'link.ts'\nduration 1.0\n",
  )
  f.state.files = [
    { index: 0, name: 'payload/Show.S01E01.mp4', size: 100, progress: 1, priority: 1 },
  ]
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  assert.equal(queue(f.store).state, 'review')
  assert.equal(f.store.one('SELECT COUNT(*) n FROM files')!.n, 0)
})

test('numbering rule edits re-read earlier rules and alias targets after acquiring the writer lock', async (t) => {
  const f = await setup(t, true)
  const other = new Store(join(f.root, 'native.sqlite'), f.store.options)
  t.after(() => other.close())
  const source = rule(f, 'native', 'library')
  const transaction = f.store.transaction.bind(f.store)
  const title = titleRow(f.store, f.pedro, 'film-club')
  const sourceInput = {
    kind: 'library',
    indexerId: 0,
    group: '',
    name: 'Updated library rule',
    mode: 'aliases',
    evidence: 'Observed numbering rules.',
  } as const
  f.store.transaction = (write) => {
    other.run(
      "UPDATE series_sources SET evidence='Committed by another writer' WHERE id=?",
      source.id,
    )
    return transaction(write)
  }
  const updated = saveSeriesSource(f.store, title, f.pedro.id, sourceInput)
  assert.equal(
    JSON.parse(updated.audit[0].details).previous.evidence,
    'Committed by another writer',
  )
  f.store.transaction = (write) => {
    other.run(
      'INSERT INTO episode_aliases VALUES (?,?,?,?,?)',
      source.id,
      2,
      3,
      'film-club-1',
      'Committed under another coordinate',
    )
    return transaction(write)
  }
  assert.throws(
    () =>
      saveEpisodeAlias(f.store, title.id, f.pedro.id, {
        sourceId: source.id,
        season: 2,
        number: 4,
        episodeId: 'film-club-1',
        evidence: 'Observed source numbering.',
      }),
    /Another source coordinate already maps to this native episode/,
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM episode_aliases WHERE source_id=?', source.id)?.n,
    1,
  )
  f.store.transaction = (write) => {
    const replace = other.transaction.bind(other)
    replace(() => {
      other.run('DELETE FROM episode_aliases WHERE source_id=?', source.id)
      other.run('DELETE FROM series_matching_audit WHERE source_id=?', source.id)
      other.run('DELETE FROM series_sources WHERE id=?', source.id)
    })
    return transaction(write)
  }
  assert.throws(
    () =>
      saveSourceSeason(f.store, title.id, f.pedro.id, {
        sourceId: source.id,
        season: 2,
        episodeCount: 12,
        evidence: 'Observed source numbering.',
      }),
    /This series source is unavailable/,
  )
})

test('new season and episode classifications recheck the winning library source before committing', async (t) => {
  for (const existingRule of [false, true]) {
    await t.test(
      existingRule ? 'a group rule replaces a generic rule' : 'the first rule is added',
      async (t) => {
        const f = await setup(t, true)
        const secondWriter = new Store(join(f.root, 'native.sqlite'), f.store.options)
        t.after(() => secondWriter.close())
        const root = join(f.root, 'library')
        await mkdir(root)
        f.store.options.mediaRoot = root
        f.store.options.downloadRoot = join(f.root, 'downloads')
        await mkdir(f.store.options.downloadRoot, { recursive: true })
        episode(f, 'numbering-fence-episode', 6, 13)
        if (existingRule) rule(f, 'native', 'library')
        await video(root, 'eng', 'Blender Film Club S06E13-GROUP.mp4')
        const all = f.store.all.bind(f.store)
        let changed = false
        f.store.all = ((sql: string, ...values: never[]) => {
          const rows = all(sql, ...values)
          if (
            !changed &&
            sql.startsWith('SELECT * FROM series_sources WHERE title_id=? AND kind=?')
          ) {
            changed = true
            secondWriter.run(
              'INSERT INTO series_sources (id,title_id,kind,release_group,name,mode,evidence,revision,actor_id) VALUES (?,?,?,?,?,?,?,?,?)',
              'new-group-rule',
              'film-club',
              'library',
              'group',
              'New rule',
              'review',
              'Review needed for this group.',
              'new-revision',
              f.pedro.id,
            )
          }
          return rows
        }) as typeof f.store.all
        await assert.rejects(
          scanLibrary(f.store),
          /Episode numbering for a series .* changed during the scan/,
        )
        assert.equal(changed, true)
        assert.equal(f.store.one('SELECT COUNT(*) n FROM files')?.n, 0)
        assert.equal(f.store.one('SELECT COUNT(*) n FROM file_episode_sources')?.n, 0)
      },
    )
  }
})
