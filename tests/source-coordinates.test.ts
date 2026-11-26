/**
 * Reviewed absolute-number and air-date source aliases
 * (docs/source-coordinate-aliases.md). Real SQLite, the production
 * `handleRequest`, deterministic local Prowlarr/qBittorrent models from
 * tests/helpers/acquisition.ts and tiny real ffmpeg media. No real services.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir, rename, stat } from 'node:fs/promises'
import { backup } from 'node:sqlite'
import { fixture, video } from './helpers/acquisition.ts'
import { Store, digest } from '../src/server/store.ts'
import {
  canonicalCoordinate,
  recognizeCoordinate,
  validCalendarDate,
} from '../src/lib/source-coordinates.ts'
import {
  classifySourceNumbering,
  sourceNumbers,
  saveSeriesSource,
  saveEpisodeAlias,
  seriesReleaseMatch,
  matchDownloadedEpisode,
  matchingContext,
  matchingSignature,
  sourceQueries,
} from '../src/server/series-matching.ts'
import { confirmCoordinateAlias, previewCoordinateAlias } from '../src/server/source-coordinates.ts'
import {
  active,
  requestTitle,
  requestDetails,
  saveProgress,
  selectProfile,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { searchReleases, dispatchRelease, importDownload } from '../src/server/acquisition.ts'
import { acquisitionPolicy } from '../src/server/acquisition-policy.ts'
import { BackgroundWorker, configureAutomation } from '../src/server/jobs.ts'
import { scanLibrary } from '../src/server/library.ts'
import { handleRequest } from '../src/server/http.ts'

const EVIDENCE = 'Checked against the broadcaster episode guide.'
const enabled = {
  acquisition: true,
  library: false,
  iptv: false,
  searchMinutes: 30,
  libraryMinutes: 60,
  iptvMinutes: 360,
}
type F = Awaited<ReturnType<typeof setup>>
async function setup(t: TestContext, persistent = false) {
  const f = await fixture(t, persistent)
  f.store.run("UPDATE interests SET withdrawn=1 WHERE title_id<>'film-club'")
  f.policy('film-club')
  f.store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('film-club',1,'Season 1',2,1),('film-club',2,'Season 2',2,1)",
  )
  f.store.run(
    "INSERT INTO episodes VALUES ('fc-s2e1','film-club',2,1,'Second season opener'),('fc-s2e2','film-club',2,2,'Second season finale')",
  )
  requestTitle(f.store, f.pedro, 'film-club', [1, 2])
  return { ...f, worker: new BackgroundWorker(f.store) }
}
function rule(
  f: F,
  mode: 'native' | 'aliases' | 'review' = 'native',
  kind: 'library' | 'prowlarr' = 'prowlarr',
  group = '',
  indexerId = 7,
) {
  const context = saveSeriesSource(f.store, titleRow(f.store, f.pedro, 'film-club'), f.pedro.id, {
    kind,
    indexerId: kind === 'library' ? 0 : indexerId,
    group,
    name: `Reviewed ${kind} ${group || 'default'} ${indexerId}`,
    mode,
    evidence: 'Reviewed source numbering against native metadata.',
  })
  return context.sources.find(
    (s) =>
      s.kind === kind &&
      s.group === group.toLowerCase() &&
      s.indexerId === (kind === 'library' ? 0 : indexerId),
  )!
}
const revisionOf = (f: F, sourceId: string) =>
  f.store.one('SELECT revision FROM series_sources WHERE id=?', sourceId)!.revision as string
const fresh = (f: F) => () => active(f.store, f.device)
/** Direct preview → confirm (bulk setup; HTTP boundaries are tested separately). */
function alias(
  f: F,
  sourceId: string,
  kind: 'absolute' | 'date',
  value: string,
  episodeId: string | null,
) {
  const preview = previewCoordinateAlias(f.store, f.pedro, 'film-club', {
    sourceId,
    sourceRevision: revisionOf(f, sourceId),
    kind,
    value,
    episodeId,
    evidence: EVIDENCE,
  })
  return confirmCoordinateAlias(f.store, fresh(f), 'film-club', preview.id, {
    digest: preview.digest,
    acknowledge: true,
  })
}
const count = (store: Store, table: string) =>
  Number(store.one(`SELECT COUNT(*) n FROM ${table}`)!.n)
const snapshot = (store: Store, tables: string[]) =>
  digest(JSON.stringify(tables.map((t) => store.all(`SELECT * FROM ${t} ORDER BY rowid`))))
const release = (title: string, indexerId = 7) => ({ title, indexerId })
function forceDue(store: Store) {
  store.run('UPDATE background_jobs SET next_at=0')
}

// ---------------------------------------------------------------- recognition

test('recognition accepts only the documented single absolute and ISO date forms', () => {
  const absolute = (name: string, value: string) =>
    assert.deepEqual(
      (recognizeCoordinate(name) as { coordinate?: unknown }).coordinate,
      { kind: 'absolute', value },
      name,
    )
  absolute('Show - 07', '7')
  absolute('[Group] Show Name - 107 [1080p][ABCD1234]', '107')
  absolute('Show - 1080 (1080p)', '1080')
  absolute('Show (2023) - 12 - Episode Title 3', '12')
  absolute('Show - 00', '0')
  const date = (name: string, value: string) =>
    assert.deepEqual(
      (recognizeCoordinate(name) as { coordinate?: unknown }).coordinate,
      { kind: 'date', value },
      name,
    )
  date('Show.Name.2024.01.05.Guest.1080p', '2024-01-05')
  date('Show - 2024-02-29 - Leap Day', '2024-02-29')
  date('Show 2000-02-29', '2000-02-29')
  for (const name of [
    'Show 2024',
    'Show (2019) 1080p',
    'Show - 1080p',
    'Show - 720i',
    'Show - 7',
    'Show - 12345',
    'Show - 2024',
    'Show.107.720p',
    'Show E07',
    'Show x264 10bit AAC2.0 - DDP5.1',
    '07 - Pilot',
    'Show - 07th Anniversary',
    'Show 20240105',
    'Show 2024-01.05',
    'Blade Runner 2049 (2017)',
    'Film - 2049 (2017)',
  ])
    assert.equal(recognizeCoordinate(name).kind, 'none', name)
  for (const name of [
    'Show - 07-08',
    'Show - 07 ~ 08',
    'Show - 07 & 08',
    'Show - 07+08',
    'Show - 07v2',
    'Show - 07.5',
    'Show - 07 - 08',
    'Show 2024-01-05 2024-01-06',
    'Show - 2024-01-05 - 07',
    'Show 2023-02-29',
    'Show 2024-13-01',
    'Show 2024-04-31',
    'Show 1900-02-29',
    'Show - 01 [Batch]',
    'Show - 01 Complete',
  ])
    assert.equal(recognizeCoordinate(name).kind, 'ambiguous', name)
  assert.equal(validCalendarDate(2024, 2, 29), true)
  assert.equal(validCalendarDate(2100, 1, 1), false)
  assert.equal(canonicalCoordinate('absolute', '007'), '7')
  assert.equal(canonicalCoordinate('absolute', '-1'), null)
  assert.equal(canonicalCoordinate('absolute', '1e3'), null)
  assert.equal(canonicalCoordinate('absolute', '10000'), null)
  assert.equal(canonicalCoordinate('date', '2024-1-5'), null)
  assert.equal(canonicalCoordinate('date', '2024-02-30'), null)
  assert.equal(canonicalCoordinate('date', '2024.01.05'), null)
})

test('absolute/date numbering never mixes with season markers and legacy parsing is unchanged', () => {
  for (const name of [
    'Show S01E07 - 07',
    'Show.S01E03.2024.01.05',
    'Show S2 - 07',
    'Show Season 2 - 01',
    'Show.S01-S02 - 07',
  ]) {
    const n = classifySourceNumbering(name)
    assert.equal(n.kind, 'unknown', name)
    assert.equal((n as { coordinate?: true }).coordinate, true, name)
  }
  assert.deepEqual(sourceNumbers('Show.S06E13.1080p'), { kind: 'episode', season: 6, number: 13 })
  assert.deepEqual(sourceNumbers('Show.Season.2.720p'), { kind: 'seasons', seasons: [2] })
  // The legacy contract never turns a coordinate into a season or episode.
  assert.equal(sourceNumbers('Show - 07').kind, 'unknown')
  assert.equal(sourceNumbers('Show.2026.10.26').kind, 'unknown')
  assert.equal(classifySourceNumbering('Show.2026.10.26').kind, 'coordinate')
})

// ------------------------------------------------------------- review/confirm

test('an absolute alias needs an explicit reviewed confirmation; preview and refusals write nothing', async (t) => {
  const f = await setup(t)
  const source = rule(f, 'native')
  const tables = [
    'series_sources',
    'episode_aliases',
    'episode_coordinate_aliases',
    'episode_coordinate_changes',
    'series_matching_audit',
  ]
  // Native rule alone never interprets an absolute number.
  const r = release('Blender Film Club 2026 - 03 English 720p')
  assert.equal(seriesReleaseMatch(f.store, 'film-club', r, [1, 2]).automatic, false)
  const signature = matchingSignature(f.store, 'film-club')
  const before = snapshot(f.store, tables.slice(0, 2))
  const post = (path: string, body: unknown, profile = 'pedro') =>
    handleRequest(
      f.store,
      f.req(`series/film-club/matching/coordinates/${path}`, 'POST', body, profile),
    )
  const body = {
    sourceId: source.id,
    sourceRevision: source.revision,
    kind: 'absolute',
    value: '003',
    episodeId: 'fc-s2e1',
    evidence: EVIDENCE,
  }
  const response = await post('previews', body)
  assert.equal(response.status, 201)
  const preview = await response.json()
  assert.deepEqual(preview.coordinate, { kind: 'absolute', value: '3' })
  assert.deepEqual(preview.current, { state: 'none' })
  assert.equal(preview.proposed.episode.id, 'fc-s2e1')
  assert.equal(preview.effects.futureOnly, true)
  assert.equal(JSON.stringify(preview).includes(f.root), false)
  // Reviewing changed nothing: no alias, same revision and policy signature.
  assert.equal(snapshot(f.store, tables.slice(0, 2)), before)
  assert.equal(count(f.store, 'episode_coordinate_aliases'), 0)
  assert.equal(matchingSignature(f.store, 'film-club'), signature)
  // Strict bodies, wrong digest, missing acknowledgement, unknown review.
  assert.equal((await post('previews', { ...body, extra: 1 })).status, 400)
  assert.equal((await post('previews', { ...body, value: '2024-01-05' })).status, 400)
  assert.equal((await post('previews', { ...body, kind: 'date', value: '2024-02-30' })).status, 400)
  assert.equal((await post('previews', { ...body, episodeId: 'sintel' })).status, 400)
  assert.equal((await post('previews', { ...body, sourceRevision: 'a'.repeat(32) })).status, 409)
  assert.equal(
    (await post(`previews/${preview.id}/confirm`, { digest: 'b'.repeat(64), acknowledge: true }))
      .status,
    409,
  )
  assert.equal(
    (await post(`previews/${preview.id}/confirm`, { digest: preview.digest })).status,
    400,
  )
  assert.equal(
    (
      await post(`previews/${'c'.repeat(32)}/confirm`, {
        digest: preview.digest,
        acknowledge: true,
      })
    ).status,
    404,
  )
  // A later preview by the same profile supersedes the earlier review.
  const second = await (await post('previews', body)).json()
  assert.equal(
    (await post(`previews/${preview.id}/confirm`, { digest: preview.digest, acknowledge: true }))
      .status,
    404,
  )
  assert.equal(count(f.store, 'episode_coordinate_aliases'), 0)
  const confirmed = await post(`previews/${second.id}/confirm`, {
    digest: second.digest,
    acknowledge: true,
  })
  assert.equal(confirmed.status, 200)
  const receipt = await confirmed.json()
  assert.equal(receipt.replayed, false)
  assert.equal(receipt.current.superseded, false)
  assert.equal(receipt.to.episode.id, 'fc-s2e1')
  assert.notEqual(revisionOf(f, source.id), source.revision)
  assert.equal(receipt.revision, revisionOf(f, source.id))
  assert.notEqual(matchingSignature(f.store, 'film-club'), signature)
  const match = seriesReleaseMatch(f.store, 'film-club', r, [1, 2])
  assert.equal(match.automatic, true)
  assert.deepEqual(match.episodeIds, ['fc-s2e1'])
  assert.deepEqual(match.nativeSeasons, [2])
  assert.deepEqual(match.sourceSeasons, [])
  assert.deepEqual(match.sourceCoordinate, { kind: 'absolute', value: '3' })
  // A lost reply: confirming again is idempotent and honest about now.
  const afterFirst = snapshot(f.store, tables)
  const replay = await (
    await post(`previews/${second.id}/confirm`, { digest: second.digest, acknowledge: true })
  ).json()
  assert.equal(replay.replayed, true)
  assert.equal(replay.changeId, receipt.changeId)
  assert.equal(snapshot(f.store, tables), afterFirst)
  // A later change supersedes it; the replay never claims the old map is current.
  alias(f, source.id, 'absolute', '3', 'fc-s2e2')
  const late = await (
    await post(`previews/${second.id}/confirm`, { digest: second.digest, acknowledge: true })
  ).json()
  assert.equal(late.replayed, true)
  assert.equal(late.to.episode.id, 'fc-s2e1')
  assert.equal(late.current.superseded, true)
  assert.equal(late.current.state.episode.id, 'fc-s2e2')
  // Append-only audit and existing history list.
  assert.equal(count(f.store, 'episode_coordinate_changes'), 2)
  assert.throws(() => f.store.run('DELETE FROM episode_coordinate_changes'), /append-only/)
  assert.throws(
    () => f.store.run("UPDATE episode_coordinate_changes SET evidence='x'"),
    /append-only/,
  )
  const context = matchingContext(f.store, 'film-club')
  assert.equal(context.coordinateHistory.length, 2)
  assert.ok(context.audit.some((a) => a.action === 'coordinate-alias'))
  assert.deepEqual(
    context.sources[0].coordinates!.map((a) => [a.kind, a.value, a.episodeId]),
    [['absolute', '3', 'fc-s2e2']],
  )
})

test('stale source, mapping, target, expiry, profile, authority and age access refuse without writes', async (t) => {
  const f = await setup(t)
  const source = rule(f, 'aliases')
  const tables = [
    'series_sources',
    'episode_coordinate_aliases',
    'episode_coordinate_changes',
    'series_matching_audit',
  ]
  const review = (value: string, episodeId: string | null = 'fc-s2e1') =>
    previewCoordinateAlias(f.store, f.pedro, 'film-club', {
      sourceId: source.id,
      sourceRevision: revisionOf(f, source.id),
      kind: 'absolute',
      value,
      episodeId,
      evidence: EVIDENCE,
    })
  const accept = (p: { id: string; digest: string }, now?: number) =>
    confirmCoordinateAlias(
      f.store,
      fresh(f),
      'film-club',
      p.id,
      { digest: p.digest, acknowledge: true },
      now,
    )
  const refuses = (p: { id: string; digest: string }, pattern: RegExp, now?: number) => {
    const before = snapshot(f.store, tables)
    assert.throws(() => accept(p, now), pattern)
    assert.equal(snapshot(f.store, tables), before)
  }
  // Expiry.
  let p = review('5')
  refuses(p, /expired/, p.expiresAt + 1)
  // Another numbering change of the same source after review.
  p = review('5')
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 9,
    number: 9,
    episodeId: null,
    evidence: 'Unrelated reviewed legacy coordinate.',
  })
  refuses(p, /numbering changed/)
  // The target episode changes identity coordinates after review.
  p = review('5')
  f.store.run("UPDATE episodes SET number=7 WHERE id='fc-s2e1'")
  refuses(p, /episode changed/)
  f.store.run("UPDATE episodes SET number=1 WHERE id='fc-s2e1'")
  // Age access is rechecked at confirmation.
  p = review('5')
  f.store.run("UPDATE profiles SET age_limit=6 WHERE id='pedro'")
  refuses(p, /not available/)
  f.store.run("UPDATE profiles SET age_limit=NULL WHERE id='pedro'")
  // Authority is rechecked at confirmation.
  p = review('5')
  f.store.run("UPDATE profiles SET is_manager=0 WHERE id='pedro'")
  refuses(p, /household owner/)
  f.store.run("UPDATE profiles SET is_manager=1 WHERE id='pedro'")
  // Over HTTP, a profile switch before confirmation refuses (checked against the device).
  p = review('5')
  await selectProfile(f.store, f.device, 'sofia')
  const before = snapshot(f.store, tables)
  const switched = await handleRequest(
    f.store,
    f.req(`series/film-club/matching/coordinates/previews/${p.id}/confirm`, 'POST', {
      digest: p.digest,
      acknowledge: true,
    }),
  )
  assert.equal(switched.status, 409)
  assert.equal(snapshot(f.store, tables), before)
  const other = await handleRequest(
    f.store,
    f.req(
      `series/film-club/matching/coordinates/previews/${p.id}/confirm`,
      'POST',
      { digest: p.digest, acknowledge: true },
      'sofia',
    ),
  )
  assert.equal(other.status, 403)
  await selectProfile(f.store, f.device, 'pedro')
  // A different title id cannot confirm this review.
  assert.throws(
    () =>
      confirmCoordinateAlias(f.store, fresh(f), 'sintel', p.id, {
        digest: p.digest,
        acknowledge: true,
      }),
    /unavailable/,
  )
  // Finally the same review still applies exactly once.
  assert.equal(accept(p).replayed, false)
  assert.equal(accept(p).replayed, true)
  assert.equal(count(f.store, 'episode_coordinate_changes'), 1)
})

test('one source keeps one explicit coordinate per native episode across schemes; do-not-match is explicit', async (t) => {
  const f = await setup(t)
  const source = rule(f, 'native')
  alias(f, source.id, 'absolute', '13', 'fc-s2e1')
  assert.throws(
    () =>
      previewCoordinateAlias(f.store, f.pedro, 'film-club', {
        sourceId: source.id,
        sourceRevision: revisionOf(f, source.id),
        kind: 'date',
        value: '2024-01-05',
        episodeId: 'fc-s2e1',
        evidence: EVIDENCE,
      }),
    /Absolute episode 13 of this source already maps/,
  )
  assert.throws(
    () =>
      saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
        sourceId: source.id,
        season: 2,
        number: 1,
        episodeId: 'fc-s2e1',
        evidence: 'Legacy alias to the same native episode.',
      }),
    /Absolute episode 13 of this source already maps/,
  )
  saveEpisodeAlias(f.store, 'film-club', f.pedro.id, {
    sourceId: source.id,
    season: 6,
    number: 1,
    episodeId: 'fc-s2e2',
    evidence: 'Legacy alias that already targets the finale.',
  })
  assert.throws(() => alias(f, source.id, 'absolute', '14', 'fc-s2e2'), /Source S6 E1/)
  // Another source keeps its own namespace.
  const other = rule(f, 'aliases', 'prowlarr', '', 9)
  alias(f, other.id, 'absolute', '14', 'fc-s2e1')
  // Explicit do-not-match supersedes a mapping; reapplying the same state is refused.
  alias(f, source.id, 'absolute', '13', null)
  assert.throws(() => alias(f, source.id, 'absolute', '13', null), /already has that mapping/)
  const r = release('Blender Film Club 2026 - 13 English 720p')
  assert.equal(seriesReleaseMatch(f.store, 'film-club', r, null).automatic, false)
  assert.match(seriesReleaseMatch(f.store, 'film-club', r, null).message, /no reviewed native/)
  // The freed episode can now take another coordinate of the same source.
  alias(f, source.id, 'date', '2024-01-05', 'fc-s2e1')
})

test('matching keeps identity, indexer, group, mode and requested native-season gates', async (t) => {
  const f = await setup(t)
  const wide = rule(f, 'native'),
    group = rule(f, 'aliases', 'prowlarr', 'grp')
  alias(f, wide.id, 'absolute', '7', 'fc-s2e1')
  alias(f, group.id, 'date', '2024-01-05', 'fc-s2e2')
  const absolute = release('Blender Film Club 2026 - 07 English 720p')
  assert.deepEqual(seriesReleaseMatch(f.store, 'film-club', absolute, [2]).episodeIds, ['fc-s2e1'])
  // Absolute 7 maps to a known season-2 episode: a season-1-only request does not cover it.
  const scoped = seriesReleaseMatch(f.store, 'film-club', absolute, [1])
  assert.equal(scoped.automatic, false)
  assert.match(scoped.message, /outside the approved request scope/)
  // Another indexer has no rule; the group rule does not see a wide alias.
  assert.equal(
    seriesReleaseMatch(f.store, 'film-club', release(absolute.title, 8), null).automatic,
    false,
  )
  assert.equal(
    seriesReleaseMatch(f.store, 'film-club', release(`${absolute.title}-GRP`), null).automatic,
    false,
  )
  const dated = release('Blender Film Club 2026 2024.01.05 English 720p-GRP')
  assert.deepEqual(seriesReleaseMatch(f.store, 'film-club', dated, null).episodeIds, ['fc-s2e2'])
  assert.equal(
    seriesReleaseMatch(f.store, 'film-club', release(dated.title.replace('-GRP', '')), null)
      .automatic,
    false,
  )
  for (const title of [
    'Blender Film Club 2026 - 07-08 English 720p',
    'Blender Film Club 2026 - 07v2 English 720p',
    'Blender Film Club 2026 S02 - 07 English 720p',
    'Blender Film Club 2026 2024.02.30 English 720p-GRP',
    'Blender Film Club 2026 - 08 English 720p',
  ])
    assert.equal(
      seriesReleaseMatch(f.store, 'film-club', release(title), null).automatic,
      false,
      title,
    )
  // Review mode pauses everything, including explicit coordinate aliases.
  saveSeriesSource(f.store, titleRow(f.store, f.pedro, 'film-club'), f.pedro.id, {
    kind: 'prowlarr',
    indexerId: 7,
    group: '',
    name: 'Paused',
    mode: 'review',
    evidence: 'Pausing this source while it is checked.',
  })
  assert.equal(seriesReleaseMatch(f.store, 'film-club', absolute, null).automatic, false)
  assert.equal(
    matchDownloadedEpisode(f.store, 'film-club', absolute, 'payload/Blender Film Club - 07.mp4')
      .episodeId,
    null,
  )
  // An old client re-saving the source (no coordinate fields) keeps the saved aliases.
  saveSeriesSource(f.store, titleRow(f.store, f.pedro, 'film-club'), f.pedro.id, {
    kind: 'prowlarr',
    indexerId: 7,
    group: '',
    name: 'Resumed',
    mode: 'native',
    evidence: 'Resuming this source after checking it.',
  })
  assert.deepEqual(seriesReleaseMatch(f.store, 'film-club', absolute, [2]).episodeIds, ['fc-s2e1'])
  // Missing native episodes are searched by their source coordinate, never an invented season.
  const queries = sourceQueries(f.store, titleRow(f.store, f.pedro, 'film-club'), [
    { id: 'fc-s2e1', season: 2, number: 1 },
  ]).map((q) => q.query)
  assert.ok(queries.includes('Blender Film Club 2026 07'), queries.join('|'))
})

// ------------------------------------------------------------------ acquisition

test('an absolute release is acquired automatically and imported with exact coordinate provenance', async (t) => {
  const f = await setup(t)
  const source = rule(f, 'native')
  alias(f, source.id, 'absolute', '13', 'fc-s2e1')
  saveProgress(f.store, f.pedro, 'film-club', 'film-club-1', 20, 60, false)
  const progress = snapshot(f.store, ['progress', 'viewing_sessions'])
  f.state.releaseTitle = 'Blender Film Club 2026 - 13 English 720p'
  configureAutomation(f.store, f.pedro, enabled)
  await f.worker.runOnce()
  assert.equal(f.state.addCalls, 1)
  assert.deepEqual(JSON.parse(f.store.one('SELECT scope FROM download_jobs')!.scope), [2])
  f.state.files = [await video(f.root, 'eng', 'payload/Blender Film Club - 13.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  forceDue(f.store)
  await f.worker.runOnce()
  await f.worker.runOnce()
  const file = f.store.one("SELECT * FROM files WHERE source='download'")!
  assert.equal(file.episode_id, 'fc-s2e1')
  const provenance = f.store.one('SELECT * FROM file_episode_sources')!
  assert.equal(provenance.source_id, source.id)
  assert.equal(provenance.source_season, null)
  assert.equal(provenance.source_episode, null)
  assert.equal(provenance.episode_id, 'fc-s2e1')
  const coordinate = f.store.one('SELECT * FROM file_episode_coordinates')!
  assert.deepEqual(
    [coordinate.file_id, coordinate.scheme, coordinate.coordinate, coordinate.episode_id],
    [file.id, 'absolute', '13', 'fc-s2e1'],
  )
  assert.equal(coordinate.source_revision, revisionOf(f, source.id))
  const audit = JSON.parse(
    f.store.one("SELECT details FROM acquisition_audit WHERE action='file-import'")!.details,
  )
  assert.deepEqual(audit.numbering.sourceCoordinate, { kind: 'absolute', value: '13' })
  assert.equal(snapshot(f.store, ['progress', 'viewing_sessions']), progress)
  // The exact native episode is playable through the normal catalogue API.
  const title = titleDto(f.store, f.pedro, titleRow(f.store, f.pedro, 'film-club'))
  const episode = title.episodes.find((e) => e.id === 'fc-s2e1')!
  assert.equal(episode.fileId, file.id)
  assert.equal(episode.position, 0)
  const play = await handleRequest(f.store, f.req('playback', 'POST', { fileId: file.id }))
  assert.equal(play.status, 200)
  assert.equal(snapshot(f.store, ['progress', 'viewing_sessions']), progress)
  // A later alias change applies only in future: the file and its proof stay as they are.
  const kept = snapshot(f.store, ['files', 'file_episode_sources', 'file_episode_coordinates'])
  alias(f, source.id, 'absolute', '13', 'fc-s2e2')
  assert.equal(
    snapshot(f.store, ['files', 'file_episode_sources', 'file_episode_coordinates']),
    kept,
  )
})

test('an alias change during import inspection refuses before any file reference is written', async (t) => {
  const f = await setup(t)
  const source = rule(f, 'native')
  alias(f, source.id, 'absolute', '13', 'fc-s2e1')
  f.state.releaseTitle = 'Blender Film Club 2026 - 13 English 720p'
  const search = await searchReleases(f.store, f.pedro, 'film-club')
  // A change after search invalidates the cached selection.
  alias(f, source.id, 'date', '2024-01-05', 'fc-s2e2')
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'film-club', search.results[0].id, '', [2]),
    /policy changed/,
  )
  const again = await searchReleases(f.store, f.pedro, 'film-club')
  const job = await dispatchRelease(f.store, f.pedro, 'film-club', again.results[0].id, '', [2])
  f.state.files = [await video(f.root, 'eng', 'payload/Blender Film Club - 13.mp4')]
  Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
  f.state.beforeFiles = async () => {
    f.state.beforeFiles = null
    alias(f, source.id, 'absolute', '13', null)
  }
  await assert.rejects(
    importDownload(f.store, f.pedro, job.id, [
      { index: 0, episodeId: 'fc-s2e1', audioEvidence: '' },
    ]),
    /policy changed/,
  )
  assert.equal(count(f.store, 'files'), 0)
  assert.equal(count(f.store, 'file_episode_coordinates'), 0)
  // The download now needs its release reviewed against the new mapping; nothing guesses.
  assert.equal(
    matchDownloadedEpisode(
      f.store,
      'film-club',
      { title: f.state.releaseTitle, indexerId: 7 },
      'Blender Film Club - 13.mp4',
    ).episodeId,
    null,
  )
  assert.notEqual(
    acquisitionPolicy(f.store, titleRow(f.store, f.pedro, 'film-club')).signature,
    JSON.parse(f.store.one('SELECT policy FROM download_jobs WHERE id=?', job.id)!.policy)
      .signature,
  )
})

test('versioned date releases remain review-only through real search and dispatch', async (t) => {
  const f = await setup(t)
  const source = rule(f, 'aliases')
  alias(f, source.id, 'date', '2024-01-05', 'fc-s2e1')
  for (const name of [
    'Show 2024-01-05v2',
    'Show 2024.01.05V3 [720p]',
    'Show 2024-01-05 v2 English',
    'Show 2024-01-05.v2.720p',
  ])
    assert.equal(recognizeCoordinate(name).kind, 'ambiguous', name)
  f.state.releaseTitle = 'Blender Film Club 2026 2024-01-05v2 English 720p'
  const search = await searchReleases(f.store, f.pedro, 'film-club')
  assert.equal(search.results[0].series!.automatic, false)
  assert.deepEqual(search.results[0].series!.episodeIds, [])
  await assert.rejects(
    dispatchRelease(f.store, f.pedro, 'film-club', search.results[0].id, '', [2]),
    /evidence before dispatching/,
  )
  assert.equal(f.state.addCalls, 0)
  assert.equal(count(f.store, 'download_jobs'), 0)
  // The ordinary date still passes the same source, scope and acquisition gates.
  f.state.releaseTitle = 'Blender Film Club 2026 2024-01-05 English 720p'
  const ordinary = await searchReleases(f.store, f.pedro, 'film-club')
  assert.equal(ordinary.results[0].series!.automatic, true)
  await dispatchRelease(f.store, f.pedro, 'film-club', ordinary.results[0].id, '', [2])
  assert.equal(f.state.addCalls, 1)
})

test('unreviewed, ambiguous and season-mixed payloads stay in review', async (t) => {
  for (const [name, filename] of [
    ['unmapped', 'Blender Film Club - 14.mp4'],
    ['combined', 'Blender Film Club - 13-14.mp4'],
    ['mixed', 'Blender Film Club S02E01 - 13.mp4'],
  ])
    await t.test(name, async (t) => {
      const f = await setup(t)
      const source = rule(f, 'native')
      alias(f, source.id, 'absolute', '13', 'fc-s2e1')
      f.state.releaseTitle = 'Blender Film Club 2026 - 13 English 720p'
      configureAutomation(f.store, f.pedro, enabled)
      await f.worker.runOnce()
      f.state.files = [await video(f.root, 'eng', `payload/${filename}`)]
      Object.assign(f.state.torrent!, { progress: 1, amount_left: 0, state: 'uploading' })
      forceDue(f.store)
      await f.worker.runOnce()
      assert.equal(
        f.store.one("SELECT state FROM background_jobs WHERE target='film-club'")!.state,
        'review',
      )
      assert.equal(count(f.store, 'files'), 0)
    })
})

// ---------------------------------------------------------------------- library

async function libraryFixture(t: TestContext, kind: 'series' | 'mixed' | 'movies' = 'series') {
  const f = await setup(t, true)
  const root = join(f.root, `library-${kind}`)
  await mkdir(root)
  f.store.options.libraries = [{ id: 'shows', name: 'Shows', path: root, kind }]
  f.store.options.downloadRoot = join(f.root, 'downloads')
  await mkdir(f.store.options.downloadRoot)
  return { ...f, library: root }
}

test('a library scan binds a reviewed absolute/date file to the existing episode with exact provenance', async (t) => {
  const f = await libraryFixture(t, 'series')
  const source = rule(f, 'aliases', 'library')
  alias(f, source.id, 'absolute', '13', 'fc-s2e1')
  alias(f, source.id, 'date', '2024-01-05', 'fc-s2e2')
  await video(f.library, 'eng', '[Fansub] Blender Film Club - 13 [720p].mp4')
  await video(f.library, 'eng', 'Blender.Film.Club.2024.01.05.Guest.mp4')
  await video(f.library, 'eng', 'Blender Film Club - 14.mp4')
  await video(f.library, 'eng', 'Blender Film Club - 15-16.mp4')
  const titles = count(f.store, 'titles'),
    episodes = count(f.store, 'episodes')
  const scan = await scanLibrary(f.store)
  assert.equal(scan.libraries[0].files, 2)
  assert.equal(scan.libraries[0].skipped, 2)
  assert.equal(count(f.store, 'titles'), titles)
  assert.equal(count(f.store, 'episodes'), episodes)
  const bound = f.store.all(
    "SELECT f.id,f.episode_id,c.scheme,c.coordinate,s.source_season,s.source_episode,s.source_id FROM files f JOIN file_episode_sources s ON s.file_id=f.id JOIN file_episode_coordinates c ON c.file_id=f.id WHERE f.source='library' ORDER BY f.episode_id",
  )
  assert.deepEqual(
    bound.map((b) => [
      b.episode_id,
      b.scheme,
      b.coordinate,
      b.source_season,
      b.source_episode,
      b.source_id,
    ]),
    [
      ['fc-s2e1', 'absolute', '13', null, null, source.id],
      ['fc-s2e2', 'date', '2024-01-05', null, null, source.id],
    ],
  )
  // Rescans keep bindings and proof even after the alias changes.
  const kept = snapshot(f.store, ['files', 'file_episode_sources', 'file_episode_coordinates'])
  alias(f, source.id, 'absolute', '13', null)
  await scanLibrary(f.store)
  assert.equal(
    snapshot(f.store, ['files', 'file_episode_sources', 'file_episode_coordinates']),
    kept,
  )
  // A same-name move carries the binding and its coordinate proof to the new file id.
  const from = join(f.library, 'Blender.Film.Club.2024.01.05.Guest.mp4')
  const info = await stat(from)
  await mkdir(join(f.library, 'moved'))
  await rename(from, join(f.library, 'moved', 'Blender.Film.Club.2024.01.05.Guest.mp4'))
  const moved = await scanLibrary(f.store)
  assert.equal(moved.libraries[0].reused, 2)
  const carried = f.store.one(
    "SELECT f.id,f.episode_id,c.coordinate FROM files f JOIN file_episode_coordinates c ON c.file_id=f.id WHERE f.path LIKE '%moved%'",
  )!
  assert.deepEqual([carried.episode_id, carried.coordinate], ['fc-s2e2', '2024-01-05'])
  assert.equal(
    (await stat(join(f.library, 'moved', 'Blender.Film.Club.2024.01.05.Guest.mp4'))).ino,
    info.ino,
  )
  // Restart and an online SQLite backup keep aliases, provenance and history.
  const context = matchingContext(f.store, 'film-club')
  const proof = snapshot(f.store, ['file_episode_coordinates', 'episode_coordinate_changes'])
  const copy = join(f.root, 'backup.sqlite')
  await backup(f.store.db, copy)
  const options = { ...f.store.options }
  f.store.close()
  for (const path of [join(f.root, 'native.sqlite'), copy]) {
    const reopened = new Store(path, options)
    try {
      assert.deepEqual(matchingContext(reopened, 'film-club'), context)
      assert.equal(
        snapshot(reopened, ['file_episode_coordinates', 'episode_coordinate_changes']),
        proof,
      )
    } finally {
      reopened.close()
    }
  }
})

test('unmapped coordinate files never become films or episodes; movie libraries keep film parsing', async (t) => {
  await t.test('mixed', async (t) => {
    const f = await libraryFixture(t, 'mixed')
    rule(f, 'native', 'library')
    await video(f.library, 'eng', 'Blender Film Club - 21.mp4')
    await video(f.library, 'eng', 'Daily Show 2024-03-01.mp4')
    await video(f.library, 'eng', 'Blender Film Club 2024-02-30.mp4')
    await video(f.library, 'eng', 'Blade Runner 2049 (2017).mp4')
    const titles = count(f.store, 'titles')
    const scan = await scanLibrary(f.store)
    assert.equal(scan.libraries[0].skipped, 3)
    assert.equal(count(f.store, 'titles'), titles + 1)
    assert.deepEqual(
      f.store.all("SELECT kind FROM titles WHERE id LIKE 'library-%'").map((r) => r.kind),
      ['movie'],
    )
    assert.equal(count(f.store, 'file_episode_coordinates'), 0)
  })
  await t.test('movies', async (t) => {
    const f = await libraryFixture(t, 'movies')
    const source = rule(f, 'native', 'library')
    alias(f, source.id, 'absolute', '21', 'fc-s2e1')
    await video(f.library, 'eng', 'Blender Film Club - 21.mp4')
    await scanLibrary(f.store)
    // A movie library is never interpreted as episodes.
    assert.equal(count(f.store, 'file_episode_coordinates'), 0)
    assert.equal(
      f.store.one("SELECT episode_id FROM files WHERE source='library'")!.episode_id,
      null,
    )
  })
})

test('a mapping change while a scan awaits media inspection commits nothing for that library', async (t) => {
  const f = await libraryFixture(t, 'series')
  const source = rule(f, 'aliases', 'library')
  alias(f, source.id, 'absolute', '13', 'fc-s2e1')
  await video(f.library, 'eng', 'Blender Film Club - 13.mp4')
  const one = f.store.one.bind(f.store)
  let fired = false
  f.store.one = ((sql: string, ...values: never[]) => {
    const row = one(sql, ...values)
    if (!fired && sql.startsWith('SELECT episode_id,evidence FROM episode_coordinate_aliases')) {
      fired = true
      // Runs while the scanner awaits FFprobe for this file.
      setImmediate(() => alias(f, source.id, 'absolute', '13', 'fc-s2e2'))
    }
    return row
  }) as typeof f.store.one
  await assert.rejects(
    scanLibrary(f.store),
    /numbering for a series in Shows changed during the scan/,
  )
  assert.equal(fired, true)
  assert.equal(count(f.store, 'files'), 0)
  assert.equal(count(f.store, 'file_episode_coordinates'), 0)
  f.store.one = one
  await scanLibrary(f.store)
  assert.equal(
    f.store.one("SELECT episode_id FROM files WHERE source='library'")!.episode_id,
    'fc-s2e2',
  )
})

test('coordinate scans recheck source selection after probes, including newly added group rules', async (t) => {
  for (const variant of ['paused', 'different-target', 'unrelated-group'] as const)
    await t.test(variant, async (t) => {
      const f = await libraryFixture(t)
      const source = rule(f, 'aliases', 'library')
      alias(f, source.id, 'absolute', '13', 'fc-s2e1')
      await video(f.library, 'eng', 'Blender Film Club - 13 -GROUP.mp4')
      const one = f.store.one.bind(f.store)
      let changed = false
      f.store.one = ((sql: string, ...values: never[]) => {
        const row = one(sql, ...values)
        if (
          !changed &&
          sql.startsWith('SELECT episode_id,evidence FROM episode_coordinate_aliases')
        ) {
          changed = true
          setImmediate(() => {
            const specific = rule(
              f,
              variant === 'different-target' ? 'aliases' : 'review',
              'library',
              variant === 'unrelated-group' ? 'OTHER' : 'GROUP',
            )
            if (variant === 'different-target') alias(f, specific.id, 'absolute', '13', 'fc-s2e2')
          })
        }
        return row
      }) as typeof f.store.one
      if (variant === 'unrelated-group') {
        await scanLibrary(f.store)
        assert.equal(f.store.one('SELECT episode_id FROM files')!.episode_id, 'fc-s2e1')
      } else {
        await assert.rejects(
          scanLibrary(f.store),
          /numbering for a series in Shows changed during the scan/,
        )
        assert.equal(count(f.store, 'files'), 0)
        assert.equal(count(f.store, 'file_episode_sources'), 0)
        assert.equal(count(f.store, 'file_episode_coordinates'), 0)
        f.store.one = one
        await scanLibrary(f.store)
        if (variant === 'paused') assert.equal(count(f.store, 'files'), 0)
        else assert.equal(f.store.one('SELECT episode_id FROM files')!.episode_id, 'fc-s2e2')
      }
      assert.equal(changed, true)
    })
})

test('older databases and clients keep working; viewer DTOs expose no coordinate internals', async (t) => {
  const f = await setup(t)
  // The legacy routes and payload shapes still work before any coordinate table exists.
  assert.equal(
    f.store.one("SELECT name FROM sqlite_master WHERE name='episode_coordinate_aliases'"),
    undefined,
  )
  const context = await (await handleRequest(f.store, f.req('series/film-club/matching'))).json()
  assert.deepEqual(context.sources, [])
  const saved = await handleRequest(
    f.store,
    f.req('series/film-club/matching/sources', 'POST', {
      kind: 'prowlarr',
      indexerId: 7,
      name: 'Legacy client',
      mode: 'native',
      evidence: 'Saved by a client without coordinate fields.',
    }),
  )
  assert.equal(saved.status, 200)
  const legacy = (await saved.json()).sources[0]
  assert.deepEqual(legacy.aliases, [])
  assert.deepEqual(legacy.coordinates, [])
  const legacyAlias = await handleRequest(
    f.store,
    f.req('series/film-club/matching/aliases', 'POST', {
      sourceId: legacy.id,
      season: 6,
      number: 1,
      episodeId: 'fc-s2e1',
      evidence: 'Legacy season/episode alias still saves.',
    }),
  )
  assert.equal(legacyAlias.status, 200)
  assert.deepEqual(
    seriesReleaseMatch(
      f.store,
      'film-club',
      release('Blender Film Club 2026 S06E01 English 720p'),
      null,
    ).episodeIds,
    ['fc-s2e1'],
  )
  // Viewer-facing title and request payloads carry no coordinate or source details.
  const source = rule(f, 'aliases', 'prowlarr', '', 9)
  alias(f, source.id, 'absolute', '42', 'fc-s2e2')
  const title = JSON.stringify(
    await (await handleRequest(f.store, f.req('titles/film-club'))).json(),
  )
  for (const secret of ['episode_coordinate', EVIDENCE, source.id, 'fixture-prowlarr-key'])
    assert.equal(title.includes(secret), false, secret)
  assert.equal(
    JSON.stringify(requestDetails(f.store, f.pedro, 'film-club')).includes(EVIDENCE),
    false,
  )
})
