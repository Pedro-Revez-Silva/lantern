import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  active,
  profiles,
  saveProgress,
  setWatched,
} from '../src/server/domain.ts'
import {
  createHistoryPreview,
  historyPreview,
  decideHistoryPreview,
  commitHistoryImport,
  historyImportOverview,
  routeHistoryImport,
  unlinkHistorySource,
  ensureHistoryImportSchema,
  parseSourceTime,
} from '../src/server/history-import.ts'
import {
  HISTORY_SNAPSHOT_FORMAT,
  HISTORY_PREVIEW_TTL_MS,
  type HistoryImportPreview,
} from '../src/lib/history-import.ts'
import type { Profile } from '../src/lib/types.ts'
import { handleRequest } from '../src/server/http.ts'

const T = 10_000_000
const NOW = Date.UTC(2026, 10, 7, 12)
const iso = (ms: number) => new Date(ms).toISOString()

async function fixture(t: TestContext, path?: string) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'history-import-'))
  const file = path ?? ':memory:'
  const store = new Store(file === 'persistent' ? join(root, 'lantern.db') : file, { demo: false })
  t.after(async () => {
    if (!store.closed) store.close()
    await rm(root, { recursive: true, force: true })
  })
  const account = await createAccount(store, 'history-admin', 'public-history-fixture', 'History')
  const childId = id()
  store.run(
    'INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES (?,?,?,?,?)',
    childId,
    account,
    'Child',
    'blue',
    12,
  )
  const raw = id() + id()
  const device = digest(raw)
  store.run(
    'INSERT INTO devices (token,expires_at) VALUES (?,?)',
    device,
    Date.now() + 30 * 86400000,
  )
  attachAccount(store, device, account)
  const owner = profiles(store, device).find((p) => p.isManager)!
  await selectProfile(store, device, owner.id)
  const child = profiles(store, device).find((p) => p.id === childId)!
  seedCatalogue(store)
  return { store, owner, child, device, raw, root, fresh: () => active(store, device) }
}
function seedCatalogue(store: Store) {
  const title = (
    titleId: string,
    name: string,
    kind: 'movie' | 'series',
    age: number | null,
    tmdb: number | null,
    imdb?: string,
  ) => {
    store.run(
      'INSERT INTO titles (id,name,kind,age_rating,duration,external_ids) VALUES (?,?,?,?,?,?)',
      titleId,
      name,
      kind,
      age,
      kind === 'movie' ? 6000 : 0,
      JSON.stringify({ ...(tmdb ? { tmdb } : {}), ...(imdb ? { imdb } : {}) }),
    )
    if (tmdb)
      store.run(
        'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
        titleId,
        tmdb,
        kind,
        '{}',
      )
  }
  title('matrix', 'The Matrix', 'movie', 16, 603, 'tt0133093')
  title('family', 'Family Film', 'movie', 6, 100, 'tt0000100')
  title('adult', 'Adult Film', 'movie', 18, 200)
  title('dup-a', 'Twin A', 'movie', 6, null, 'tt7777777')
  title('dup-b', 'Twin B', 'movie', 6, null, 'tt7777777')
  title('split', 'Split Identity', 'movie', 6, 300, 'tt0000300')
  title('other-split', 'Other', 'movie', 6, null, 'tt0000301')
  title('show', 'Family Show', 'series', 12, 1399, 'tt0944947')
  title('imdb-show', 'IMDb Show', 'series', 6, null, 'tt5555555')
  store.run(
    'INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,?,?,?,?),(?,?,?,?,?)',
    'show',
    1,
    'Season 1',
    3,
    1,
    'show',
    2,
    'Season 2',
    8,
    0,
  )
  for (const [episodeId, titleId, season, number] of [
    ['s1e1', 'show', 1, 1],
    ['s1e2', 'show', 1, 2],
    ['s1e3', 'show', 1, 3],
    ['i1e1', 'imdb-show', 1, 1],
  ] as const)
    store.run(
      'INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,?,?,?)',
      episodeId,
      titleId,
      season,
      number,
      `Episode ${number}`,
    )
}
type Item = Record<string, unknown>
const movie = (key: string, ids: Item, data: Partial<Item> = {}, extra: Item = {}): Item => ({
  key,
  type: 'movie',
  name: key,
  providerIds: ids,
  runtimeTicks: 6000 * T,
  userData: {
    played: false,
    playCount: 0,
    positionTicks: 0,
    favorite: false,
    lastPlayedAt: null,
    ...data,
  },
  ...extra,
})
const episode = (
  key: string,
  season: number | null,
  number: number | null,
  data: Partial<Item> = {},
  series: Item = { providerIds: { tmdb: '1399' } },
  extra: Item = {},
): Item => ({
  key,
  type: 'episode',
  name: key,
  series: { name: 'Family Show', ...series },
  season,
  episode: number,
  runtimeTicks: 1800 * T,
  userData: {
    played: false,
    playCount: 0,
    positionTicks: 0,
    favorite: false,
    lastPlayedAt: null,
    ...data,
  },
  ...extra,
})
const snapshot = (items: Item[], user = 'pedro', server = 'jf-server-1', now = NOW) => ({
  format: HISTORY_SNAPSHOT_FORMAT,
  source: { kind: 'jellyfin', server, user, exportedAt: iso(now - 60000) },
  items,
})
const preview = (store: Store, profile: Profile, items: Item[], user = 'pedro', now = NOW) =>
  createHistoryPreview(
    store,
    profile,
    { sourceUser: user, snapshot: snapshot(items, user, undefined, now) },
    now,
  )
const entry = (p: HistoryImportPreview, name: string, kind = 'progress') =>
  p.entries.find((e) => e.sourceName === name && e.kind === kind)!
const commit = (
  f: { store: Store; fresh: () => Profile },
  p: HistoryImportPreview,
  confirmBinding = true,
  now = NOW,
) => commitHistoryImport(f.store, f.fresh, p.id, { digest: p.digest, confirmBinding }, now)
const progressRow = (store: Store, profile: Profile, itemId: string) =>
  store.one('SELECT * FROM progress WHERE profile_id=? AND item_id=?', profile.id, itemId)

test('movies and known series episodes import by stable provider identity with source times kept separately', async (t) => {
  const f = await fixture(t)
  const played = NOW - 3 * 86400000
  const p = preview(f.store, f.owner, [
    movie('m-played', { tmdb: '603' }, { played: true, playCount: 3, lastPlayedAt: iso(played) }),
    movie('m-resume', { imdb: 'tt0000100' }, { positionTicks: 1200 * T }),
    episode('e1', 1, 1, {
      played: true,
      playCount: 1,
      lastPlayedAt: '2026-11-01T20:15:30.1234567Z',
    }),
    episode('e2', 1, 2, { positionTicks: 600 * T, lastPlayedAt: '2026-11-02T21:00:00+01:00' }),
    {
      key: 'series-fav',
      type: 'series',
      name: 'Family Show',
      providerIds: { tmdb: '1399' },
      userData: {
        played: true,
        playCount: 0,
        positionTicks: 0,
        favorite: true,
        lastPlayedAt: null,
      },
    },
    movie('m-unwatched', { tmdb: '603' }, { played: false, playCount: 5 }),
  ])
  assert.equal(p.binding, 'new')
  assert.equal(p.state, 'pending')
  assert.equal(p.summary.ready, 5)
  assert.equal(p.summary.ignored, 1, 'a play count without played/position is not importable')
  assert.equal(entry(p, 'e1').target?.episodeId, 's1e1')
  assert.equal(entry(p, 'e2').target?.episodeId, 's1e2')
  assert.equal(entry(p, 'Family Show', 'favorite').target?.titleId, 'show')
  assert.equal(
    p.entries.some((e) => e.sourceName === 'Family Show' && e.kind === 'progress'),
    false,
  )
  assert.throws(() => commit(f, p, false), /Confirm that this source user/)
  const result = commit(f, p)
  assert.deepEqual(result.applied, { progress: 4, favorites: 1 })
  assert.equal(result.duplicate, false)

  const matrix = progressRow(f.store, f.owner, 'matrix')!
  assert.equal(matrix.completed, 1)
  assert.equal(matrix.position, 6000)
  assert.equal(matrix.activity_order, 0, 'imports never outrank native activity')
  assert.equal(matrix.updated_at, iso(played).slice(0, 19).replace('T', ' '))
  const family = progressRow(f.store, f.owner, 'family')!
  assert.equal(family.completed, 0)
  assert.equal(family.position, 1200)
  assert.equal(progressRow(f.store, f.owner, 's1e2')!.updated_at, '2026-11-02 20:00:00')
  assert.equal(progressRow(f.store, f.owner, 's1e2')!.title_id, 'show')
  assert.ok(
    f.store.one("SELECT 1 FROM favorites WHERE profile_id=? AND title_id='show'", f.owner.id),
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n,
    0,
    'no fabricated sessions',
  )

  const record = f.store.one(
    "SELECT * FROM history_import_entries WHERE profile_id=? AND item_id='s1e1'",
    f.owner.id,
  )!
  assert.equal(record.source_last_played_at, '2026-11-01T20:15:30.123Z')
  assert.equal(record.imported_at, NOW)
  assert.equal(record.play_count, 1)
  const resume = f.store.one(
    "SELECT * FROM history_import_entries WHERE profile_id=? AND item_id='family'",
    f.owner.id,
  )!
  assert.equal(resume.source_last_played_at, null, 'unknown source time stays unknown')
  const overview = historyImportOverview(f.store, f.owner, NOW)
  assert.equal(overview.bindings.length, 1)
  assert.equal(overview.bindings[0].label, 'pedro')
  assert.equal(overview.imports[0].progress, 4)
  assert.equal(overview.records.length, 5)
  assert.equal(
    JSON.stringify(overview).includes('jf-server-1'),
    false,
    'raw source ids stay private',
  )
})

test('ambiguous, missing or name-only identities and unverifiable episode numbering are never applied', async (t) => {
  const f = await fixture(t)
  const watched = { played: true, playCount: 1 }
  const p = preview(f.store, f.owner, [
    movie('tvdb-only', { tvdb: '81189' }, watched),
    movie('no-ids', {}, watched, { name: 'The Matrix' }),
    movie('tvdb-named', { tvdb: '1' }, watched, { name: 'Family Film' }),
    movie('twin', { imdb: 'tt7777777' }, watched),
    movie('split', { tmdb: '300', imdb: 'tt0000301' }, watched),
    movie('unknown', { tmdb: '999999' }, watched),
    movie('copy-1', { tmdb: '100' }, watched),
    movie('copy-2', { imdb: 'tt0000100' }, { positionTicks: 50 * T }),
    episode('no-series', 1, 1, watched, undefined, { series: undefined }),
    episode('special', 0, 1, watched),
    episode('dvd', 1, 1, watched, { providerIds: { tmdb: '1399' }, displayOrder: 'dvd' }),
    episode('unloaded', 2, 1, watched),
    episode('missing-number', 1, null, watched),
    episode('beyond', 1, 9, watched),
    episode('double', 1, 2, watched, undefined, { episodeEnd: 3 }),
    episode('imdb-series', 1, 1, watched, { providerIds: { imdb: 'tt5555555' } }),
  ])
  const status = (name: string) => entry(p, name).status
  assert.equal(status('tvdb-only'), 'unmatched')
  assert.match(entry(p, 'tvdb-only').reason, /TVDB/)
  assert.equal(status('The Matrix'), 'unmatched', 'names are never matched')
  assert.equal(status('Family Film'), 'unmatched')
  assert.equal(status('twin'), 'ambiguous')
  assert.equal(status('split'), 'ambiguous')
  assert.equal(status('unknown'), 'unmatched')
  assert.equal(status('copy-1'), 'ambiguous', 'two source entries for one native item')
  assert.equal(status('copy-2'), 'ambiguous')
  assert.equal(status('no-series'), 'unmatched')
  for (const name of ['special', 'dvd', 'unloaded', 'missing-number', 'beyond', 'double'])
    assert.equal(status(name), 'review', name)
  assert.match(entry(p, 'unloaded').reason, /not loaded season 2/)
  assert.equal(status('imdb-series'), 'review')
  assert.equal(entry(p, 'dvd').seriesTitleId, 'show')
  assert.equal(entry(p, 'dvd').target, null)
  assert.equal(p.summary.ready, 0)
  const result = commit(f, p)
  assert.deepEqual(result.applied, { progress: 0, favorites: 0 })
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM episodes')!.n, 4, 'no episodes invented')
})

test('reviewed episode mappings are explicit, series-bound and reused on later imports', async (t) => {
  const f = await fixture(t)
  const items = [
    episode('dvd', 1, 1, { played: true }, { providerIds: { tmdb: '1399' }, displayOrder: 'dvd' }),
  ]
  let p = preview(f.store, f.owner, items)
  const ref = entry(p, 'dvd').ref
  assert.throws(
    () =>
      decideHistoryPreview(
        f.store,
        f.owner,
        p.id,
        { digest: p.digest, mappings: [{ ref, episodeId: 'i1e1' }], overrides: [] },
        NOW,
      ),
    /matched series/,
  )
  assert.throws(
    () =>
      decideHistoryPreview(
        f.store,
        f.owner,
        p.id,
        { digest: 'f'.repeat(64), mappings: [{ ref, episodeId: 's1e3' }], overrides: [] },
        NOW,
      ),
    /changed/,
  )
  const decided = decideHistoryPreview(
    f.store,
    f.owner,
    p.id,
    { digest: p.digest, mappings: [{ ref, episodeId: 's1e3' }], overrides: [] },
    NOW,
  )
  assert.notEqual(decided.digest, p.digest)
  assert.equal(entry(decided, 'dvd').status, 'ready')
  assert.equal(entry(decided, 'dvd').mapped, true)
  assert.throws(() => commit(f, p), /changed/, 'the old digest cannot commit the mapped plan')
  commit(f, decided)
  assert.equal(progressRow(f.store, f.owner, 's1e3')!.completed, 1)
  assert.equal(progressRow(f.store, f.owner, 's1e1'), undefined)
  p = preview(f.store, f.owner, items)
  assert.equal(entry(p, 'dvd').status, 'already')
  assert.equal(entry(p, 'dvd').mapped, true, 'the persisted reviewed mapping applies')
})

test('imports only into the active profile, within its content limits, without disclosing hidden titles', async (t) => {
  const f = await fixture(t)
  const watched = { played: true, playCount: 1 }
  // A normalized snapshot cannot name a target profile.
  assert.throws(
    () =>
      createHistoryPreview(
        f.store,
        f.child,
        { sourceUser: 'kid', snapshot: { ...snapshot([], 'kid'), profileId: f.owner.id } },
        NOW,
      ),
    /format/,
  )
  assert.throws(
    () =>
      preview(
        f.store,
        f.child,
        [movie('x', { tmdb: '100' }, watched, { profileId: f.owner.id })],
        'kid',
      ),
    /format/,
  )
  const p = preview(
    f.store,
    f.child,
    [
      movie('adult', { tmdb: '200' }, watched),
      movie('none', { tmdb: '424242' }, watched),
      movie('matrix', { tmdb: '603' }, { favorite: true }),
      movie('family', { tmdb: '100' }, watched),
    ],
    'kid',
  )
  assert.equal(entry(p, 'adult').status, 'unmatched')
  assert.equal(entry(p, 'adult').reason, entry(p, 'none').reason, 'hidden == missing')
  assert.equal(entry(p, 'adult').target, null)
  assert.equal(entry(p, 'matrix', 'favorite').status, 'unmatched')
  assert.equal(JSON.stringify(p).includes('Adult Film'), false)
  assert.equal(JSON.stringify(p).includes('The Matrix'), false)
  // Another profile can neither read nor commit this preview.
  assert.throws(() => historyPreview(f.store, f.owner, p.id, NOW), /not available/)
  await selectProfile(f.store, f.device, f.owner.id)
  assert.throws(() => commit(f, p), /not available/)
  await selectProfile(f.store, f.device, f.child.id)
  commit(f, p)
  assert.equal(progressRow(f.store, f.child, 'family')!.completed, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress WHERE profile_id=?', f.owner.id)!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM favorites')!.n, 0)
  const ownerOverview = historyImportOverview(f.store, f.owner, NOW)
  assert.deepEqual(ownerOverview.bindings, [])
  assert.deepEqual(ownerOverview.records, [])
  // Jellyfin's own user/profile fields cannot redirect the import either.
  const raw = createHistoryPreview(
    f.store,
    f.child,
    {
      sourceUser: 'kid',
      snapshot: {
        Items: [
          {
            Id: 'abc',
            Type: 'Movie',
            ServerId: 'jf-server-1',
            ProviderIds: { Tmdb: '100' },
            UserData: { Played: true, PlayCount: 1, Key: '100', UserId: f.owner.id },
            ProfileId: f.owner.id,
            Path: '/srv/private/media/Family Film.mkv',
          },
        ],
        TotalRecordCount: 1,
      },
    },
    NOW,
  )
  assert.equal(raw.entries[0].status, 'already')
  assert.equal(JSON.stringify(raw).includes('/srv/private'), false, 'source paths never return')
  const stored = f.store.one('SELECT snapshot FROM history_import_previews WHERE id=?', raw.id)!
  assert.equal(stored.snapshot.includes('/srv/private'), false, 'source paths are never stored')
})

test('source times, ticks and counts are validated per entry', async (t) => {
  const f = await fixture(t)
  assert.equal(
    parseSourceTime('2026-11-01T20:15:30.1234567Z')!.at,
    Date.UTC(2026, 10, 1, 20, 15, 30, 123),
  )
  assert.equal(parseSourceTime('2026-11-01T20:15:30'), null, 'zone is required')
  assert.equal(parseSourceTime('2026-02-30T00:00:00Z'), null)
  const p = preview(f.store, f.owner, [
    movie('future', { tmdb: '603' }, { played: true, lastPlayedAt: iso(NOW + 86400000) }),
    movie('naive', { tmdb: '603' }, { played: true, lastPlayedAt: '2026-11-01 20:00:00' }),
    movie('ancient', { tmdb: '603' }, { played: true, lastPlayedAt: '1970-01-01T00:00:00Z' }),
    movie('negative', { tmdb: '603' }, { positionTicks: -5 }),
    movie('fraction', { tmdb: '603' }, { positionTicks: 12.5 }),
    movie('beyond', { tmdb: '603' }, { positionTicks: 7000 * T }),
    movie('count', { tmdb: '603' }, { played: true, playCount: -1 }),
    movie(
      'minvalue',
      { tmdb: '100' },
      { played: true, lastPlayedAt: '0001-01-01T00:00:00.0000000Z' },
    ),
  ])
  for (const name of ['future', 'naive', 'ancient', 'negative', 'fraction', 'beyond', 'count'])
    assert.equal(entry(p, name).status, 'invalid', name)
  assert.match(entry(p, 'future').reason, /later than the export/)
  assert.equal(entry(p, 'minvalue').status, 'ready')
  assert.equal(entry(p, 'minvalue').source.lastPlayedAt, null)
  // Unknown runtime: a completed state is safe, a resume position is not.
  f.store.run("UPDATE titles SET duration=0 WHERE id='matrix'")
  const q = preview(f.store, f.owner, [
    movie('no-runtime', { tmdb: '603' }, { positionTicks: 30 * T }, { runtimeTicks: null }),
  ])
  assert.equal(entry(q, 'no-runtime').status, 'skipped')
  // Exports with credentials or oversize pages are rejected outright.
  assert.throws(
    () =>
      createHistoryPreview(
        f.store,
        f.owner,
        {
          sourceUser: 'pedro',
          snapshot: { User: { Name: 'x' }, AccessToken: 'secret', ServerId: 'a' },
        },
        NOW,
      ),
    /authentication data/,
  )
  assert.throws(
    () =>
      createHistoryPreview(
        f.store,
        f.owner,
        {
          sourceUser: 'pedro',
          snapshot: {
            Items: Array.from({ length: 5001 }, (_, i) => ({ Id: `${i}`, Type: 'Movie' })),
          },
        },
        NOW,
      ),
    /at most 5000/,
  )
})

test('existing native progress and manual history are preserved unless the user replaces older state', async (t) => {
  const f = await fixture(t)
  saveProgress(f.store, f.owner, 'family', 'family', 300, 6000, false)
  setWatched(f.store, f.owner, 'show', true, 's1e1')
  const sessions = f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n
  const nativeAt = Date.parse(
    `${progressRow(f.store, f.owner, 'family')!.updated_at.replace(' ', 'T')}Z`,
  )
  const p = preview(
    f.store,
    f.owner,
    [
      movie('family', { tmdb: '100' }, { played: true, lastPlayedAt: iso(nativeAt - 86400000) }),
      episode('e1', 1, 1, { positionTicks: 100 * T }),
    ],
    'pedro',
    nativeAt + 60000,
  )
  assert.equal(entry(p, 'family').status, 'conflict')
  assert.equal(entry(p, 'family').overridable, false, 'older source state cannot replace native')
  assert.equal(entry(p, 'family').native?.positionSeconds, 300)
  assert.equal(entry(p, 'e1').status, 'conflict')
  assert.throws(
    () =>
      decideHistoryPreview(
        f.store,
        f.owner,
        p.id,
        {
          digest: p.digest,
          mappings: [],
          overrides: [entry(p, 'family').ref],
        },
        nativeAt + 60000,
      ),
    /newer/,
  )
  const kept = commit(f, p, true, nativeAt + 60000)
  assert.equal(kept.applied.progress, 0)
  assert.equal(kept.kept, 2)
  assert.equal(progressRow(f.store, f.owner, 'family')!.position, 300)
  assert.equal(progressRow(f.store, f.owner, 's1e1')!.completed, 1)
  // Newer source state is offered, and applied only after an explicit override.
  const later = nativeAt + 3600000
  const q = preview(
    f.store,
    f.owner,
    [movie('family', { tmdb: '100' }, { played: true, lastPlayedAt: iso(later - 60000) })],
    'pedro',
    later,
  )
  assert.equal(entry(q, 'family').status, 'conflict')
  assert.equal(entry(q, 'family').overridable, true)
  const r = decideHistoryPreview(
    f.store,
    f.owner,
    q.id,
    { digest: q.digest, mappings: [], overrides: [entry(q, 'family').ref] },
    later,
  )
  assert.equal(entry(r, 'family').status, 'ready')
  assert.equal(entry(r, 'family').overridden, true)
  commit(f, r, true, later)
  assert.equal(progressRow(f.store, f.owner, 'family')!.completed, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n, sessions)
})

test('duplicate commits and re-imports are idempotent, and earlier imports refresh only while untouched', async (t) => {
  const f = await fixture(t)
  const items = [
    movie('family', { tmdb: '100' }, { positionTicks: 100 * T, lastPlayedAt: iso(NOW - 7200000) }),
  ]
  const p = preview(f.store, f.owner, items)
  const first = commit(f, p)
  const again = commit(f, p)
  assert.equal(again.duplicate, true)
  assert.equal(again.importId, first.importId)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM history_imports')!.n, 1)
  const repeat = preview(f.store, f.owner, items)
  assert.equal(entry(repeat, 'family').status, 'already')
  commit(f, repeat)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM history_import_entries')!.n, 1)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM progress')!.n, 1)
  // A newer export updates a still-untouched imported row.
  const newer = preview(f.store, f.owner, [
    movie('family', { tmdb: '100' }, { positionTicks: 900 * T, lastPlayedAt: iso(NOW - 3600000) }),
  ])
  assert.equal(entry(newer, 'family').status, 'ready')
  commit(f, newer)
  assert.equal(progressRow(f.store, f.owner, 'family')!.position, 900)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM history_import_entries')!.n, 1)
  // Once Lantern playback touches it, native state wins.
  saveProgress(f.store, f.owner, 'family', 'family', 1000, 6000, false)
  const after = preview(f.store, f.owner, [
    movie('family', { tmdb: '100' }, { positionTicks: 2000 * T, lastPlayedAt: iso(NOW - 60000) }),
  ])
  assert.equal(entry(after, 'family').status, 'conflict')
})

test('previews and commits survive restarts without duplicate records', async (t) => {
  const f = await fixture(t, 'persistent')
  const path = join(f.root, 'lantern.db')
  const p = preview(f.store, f.owner, [movie('matrix', { tmdb: '603' }, { played: true })])
  f.store.close()
  const reopened = new Store(path, { demo: false })
  t.after(() => reopened.close())
  const fresh = () => active(reopened, f.device)
  const result = commitHistoryImport(
    reopened,
    fresh,
    p.id,
    { digest: p.digest, confirmBinding: true },
    NOW,
  )
  assert.equal(result.applied.progress, 1)
  reopened.close()
  const third = new Store(path, { demo: false })
  t.after(() => third.close())
  const retry = commitHistoryImport(
    third,
    () => active(third, f.device),
    p.id,
    { digest: p.digest, confirmBinding: true },
    NOW,
  )
  assert.equal(retry.duplicate, true)
  assert.equal(third.one('SELECT COUNT(*) n FROM history_imports')!.n, 1)
  assert.equal(third.one('SELECT COUNT(*) n FROM progress')!.n, 1)
})

test('expired previews, changed permissions and changed native state are rechecked at commit', async (t) => {
  const f = await fixture(t)
  const items = [movie('family', { tmdb: '100' }, { played: true })]
  const expired = preview(f.store, f.owner, items)
  assert.throws(() => commit(f, expired, true, NOW + HISTORY_PREVIEW_TTL_MS + 1), /expired/)
  assert.throws(() => historyPreview(f.store, f.owner, expired.id, NOW), /expired/)
  // Newer uploads supersede older previews.
  const older = preview(f.store, f.owner, items)
  const newer = preview(f.store, f.owner, items)
  assert.throws(() => commit(f, older), /newer upload|no longer pending/)
  // Content limits are rechecked atomically at commit.
  f.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', f.owner.id)
  assert.throws(() => commit(f, newer), /changed since this preview/)
  assert.equal(progressRow(f.store, f.owner, 'family'), undefined)
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner.id)
  // Native playback between preview and commit invalidates the digest.
  const raced = preview(f.store, f.owner, items)
  saveProgress(f.store, f.owner, 'family', 'family', 50, 6000, false)
  assert.throws(() => commit(f, raced), /changed since this preview/)
  assert.equal(progressRow(f.store, f.owner, 'family')!.position, 50)
  // A disabled profile or switched device profile cannot commit.
  const last = historyPreview(f.store, f.owner, raced.id, NOW)
  f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner.id)
  assert.throws(() => commit(f, last), /not available on this device/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM history_imports')!.n, 0)
})

test('a failure while applying rolls the whole import back and the preview can be retried', async (t) => {
  const f = await fixture(t)
  const p = preview(f.store, f.owner, [
    movie('family', { tmdb: '100' }, { played: true }),
    movie('matrix', { tmdb: '603' }, { favorite: true }),
  ])
  f.store.db.exec(
    "CREATE TRIGGER fail_favourite BEFORE INSERT ON favorites BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
  )
  assert.throws(() => commit(f, p), /simulated failure/)
  assert.equal(progressRow(f.store, f.owner, 'family'), undefined)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM history_imports')!.n, 0)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM history_import_bindings')!.n, 0)
  assert.equal(
    f.store.one('SELECT state FROM history_import_previews WHERE id=?', p.id)!.state,
    'pending',
  )
  f.store.db.exec('DROP TRIGGER fail_favourite')
  assert.deepEqual(commit(f, p).applied, { progress: 1, favorites: 1 })
})

test('favourites import without fabricating watch evidence and absent source state removes nothing', async (t) => {
  const f = await fixture(t)
  f.store.run("INSERT INTO favorites VALUES (?, 'family')", f.owner.id)
  saveProgress(f.store, f.owner, 'family', 'family', 120, 6000, false)
  const p = preview(f.store, f.owner, [
    movie('matrix', { tmdb: '603' }, { favorite: true }),
    movie('family', { tmdb: '100' }, { favorite: false, played: false, playCount: 0 }),
    episode('ep-fav', 1, 1, { favorite: true }),
  ])
  assert.equal(entry(p, 'matrix', 'favorite').status, 'ready')
  assert.equal(entry(p, 'ep-fav', 'favorite').status, 'skipped')
  assert.equal(p.summary.ignored, 1)
  commit(f, p)
  assert.ok(
    f.store.one("SELECT 1 FROM favorites WHERE profile_id=? AND title_id='matrix'", f.owner.id),
  )
  assert.ok(
    f.store.one("SELECT 1 FROM favorites WHERE profile_id=? AND title_id='family'", f.owner.id),
  )
  assert.equal(progressRow(f.store, f.owner, 'matrix'), undefined)
  assert.equal(progressRow(f.store, f.owner, 's1e1'), undefined)
  assert.equal(progressRow(f.store, f.owner, 'family')!.position, 120)
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM viewing_sessions WHERE item_id<>?', 'family')!.n,
    0,
  )
})

test('a profile binds to one reviewed source user per source server', async (t) => {
  const f = await fixture(t)
  commit(
    f,
    preview(f.store, f.owner, [movie('family', { tmdb: '100' }, { played: true })], 'pedro'),
  )
  const other = preview(
    f.store,
    f.owner,
    [movie('matrix', { tmdb: '603' }, { played: true })],
    'sofia',
  )
  assert.equal(other.binding, 'blocked')
  assert.throws(() => commit(f, other), /different user/)
  assert.equal(progressRow(f.store, f.owner, 'matrix'), undefined)
  const ref = historyImportOverview(f.store, f.owner, NOW).bindings[0].ref
  assert.throws(() => unlinkHistorySource(f.store, f.child, ref), /not available/)
  unlinkHistorySource(f.store, f.owner, ref)
  assert.equal(
    progressRow(f.store, f.owner, 'family')!.completed,
    1,
    'unlinking keeps imported state',
  )
  const relinked = preview(
    f.store,
    f.owner,
    [movie('matrix', { tmdb: '603' }, { played: true })],
    'sofia',
  )
  assert.equal(relinked.binding, 'new')
})

test('the HTTP adapter bounds bodies, rechecks the active profile and hides other profiles', async (t) => {
  const f = await fixture(t)
  ensureHistoryImportSchema(f.store)
  const route = (method: string, path: string, body?: unknown, profile = f.owner) =>
    routeHistoryImport({
      store: f.store,
      current: profile,
      fresh: () => {
        const p = active(f.store, f.device)
        if (p.id !== profile.id)
          throw Object.assign(new Error('The active profile changed.'), { status: 409 })
        return p
      },
      method,
      path,
      request: new Request('http://lantern.test/api/' + path, {
        method,
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      }),
    })
  assert.equal(await route('GET', 'collections'), null)
  await assert.rejects(
    route('POST', 'history-import/previews', 'x'.repeat(4 * 1024 * 1024 + 1)),
    /too large/,
  )
  await assert.rejects(route('POST', 'history-import/previews', '{nope'), /not valid JSON/)
  await assert.rejects(
    route('POST', 'history-import/previews', {
      sourceUser: 'pedro',
      snapshot: snapshot([]),
      profileId: f.child.id,
    }),
    /Check the fields/,
  )
  // A 40 KiB upload (above the common 16 KiB helper) is accepted by the bounded reader.
  const many = Array.from({ length: 150 }, (_, i) =>
    movie(`unmatched-${i}`, { tmdb: String(500000 + i) }, { played: true }),
  )
  const created = await route('POST', 'history-import/previews', {
    sourceUser: 'pedro',
    snapshot: snapshot(many),
  })
  assert.equal(created!.status, 201)
  const body = created!.body as HistoryImportPreview
  assert.equal(body.summary.unmatched, 150)
  await assert.rejects(
    route('GET', `history-import/previews/${body.id}`, undefined, f.child),
    /not available/,
  )
  await assert.rejects(
    route(
      'POST',
      `history-import/previews/${body.id}/commit`,
      { digest: body.digest, confirmBinding: true },
      f.child,
    ),
    /active profile changed/,
  )
  const committed = await route('POST', `history-import/previews/${body.id}/commit`, {
    digest: body.digest,
    confirmBinding: true,
  })
  assert.equal(committed!.status, 200)
  const overview = (await route('GET', 'history-import'))!.body as { imports: unknown[] }
  assert.equal(overview.imports.length, 1)
  await assert.rejects(
    route('POST', 'history-import/previews/zzz/commit', {}),
    /Unknown history import endpoint/,
  )
})

test('the wired API route requires Lantern requests, the device cookie and the expected profile', async (t) => {
  const f = await fixture(t)
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    handleRequest(
      f.store,
      new Request(`http://lantern.test/api/${path}`, {
        method,
        headers: {
          Cookie: `lantern_device=${f.raw}`,
          'Content-Type': 'application/json',
          'X-Lantern-Request': '1',
          'X-Lantern-Profile': f.owner.id,
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  f.store.options.nativeHistoryImport = true
  for (const [method, path] of [
    ['GET', 'history-import'],
    ['POST', 'history-import/previews'],
    ['PATCH', 'history-import/unknown'],
  ]) {
    const reply = await call(method, path, method === 'GET' ? undefined : {})
    assert.equal(reply.status, 503)
    assert.deepEqual(await reply.json(), {
      error: 'History import is served by Lantern’s native backend.',
    })
  }
  f.store.options.nativeHistoryImport = false
  const items = Array.from({ length: 150 }, (_, i) =>
    movie(`m-${i}`, { tmdb: String(600000 + i) }, { played: true }),
  )
  items.push(movie('family', { tmdb: '100' }, { played: true }))
  const upload = { sourceUser: 'pedro', snapshot: snapshot(items, 'pedro', undefined, Date.now()) }
  assert.ok(JSON.stringify(upload).length > 16384)
  assert.equal(
    (await call('POST', 'history-import/previews', upload, { 'X-Lantern-Request': '' })).status,
    403,
  )
  assert.equal(
    (await call('POST', 'history-import/previews', upload, { 'X-Lantern-Profile': f.child.id }))
      .status,
    409,
  )
  const created = await call('POST', 'history-import/previews', upload)
  assert.equal(created.status, 201)
  const p = (await created.json()) as HistoryImportPreview
  assert.equal(p.summary.ready, 1)
  assert.equal(p.summary.unmatched, 150)
  const committed = await call('POST', `history-import/previews/${p.id}/commit`, {
    digest: p.digest,
    confirmBinding: true,
  })
  assert.equal(committed.status, 200)
  assert.equal(progressRow(f.store, f.owner, 'family')!.completed, 1)
  const overview = await call('GET', 'history-import')
  assert.equal(((await overview.json()) as { imports: unknown[] }).imports.length, 1)
  await selectProfile(f.store, f.device, f.child.id)
  const hidden = await call('GET', `history-import/previews/${p.id}`, undefined, {
    'X-Lantern-Profile': f.child.id,
  })
  assert.equal(hidden.status, 404)
})
