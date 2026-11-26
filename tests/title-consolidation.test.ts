import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FRAGMENTED_EPISODES, migrationFixture } from './helpers/jellyfin-migration.ts'
import { Store, id } from '../src/server/store.ts'
import { scanLibrary } from '../src/server/library.ts'
import { createBackup, restoreBackup } from '../src/server/operations.ts'
import { ensurePlaylistsSchema } from '../src/server/playlists.ts'
import { titleRow } from '../src/server/domain.ts'
import type { Profile } from '../src/lib/types.ts'
import { ensureMediaKeepSchema, filePermanentlyKept } from '../src/server/media-keep.ts'
import { ensureMetadataSourcesSchema } from '../src/server/metadata-sources.ts'
import { bindExternalIdentity, lookupExternalIdentity } from '../src/server/external-identities.ts'

type Fixture = Awaited<ReturnType<typeof migrationFixture>>

const titleOf = (f: Fixture, file: string) =>
  f.store.one('SELECT title_id FROM files WHERE path LIKE ?', `%${file}`)!.title_id as string
const episodeOf = (f: Fixture, file: string) =>
  f.store.one('SELECT episode_id FROM files WHERE path LIKE ?', `%${file}`)!.episode_id as string

function fragments(f: Fixture) {
  return {
    first: titleOf(f, 'Fragmented.S01E01.mkv'),
    dated: titleOf(f, 'Fragmented.2019.S02E01.mkv'),
    dashed: titleOf(f, 'Fragmented - S03E01.mkv'),
  }
}

async function migrate(f: Fixture) {
  const started = await f.call(`${f.base}/migrations`, 'POST', { libraries: ['films', 'series'] })
  assert.equal(started.status, 201, JSON.stringify(started.body))
  return f.drive(started.body.id)
}
const seriesItems = async (f: Fixture, migrationId: string) =>
  (await f.call(`${f.base}/migrations/${migrationId}/items?kind=series`)).body.items
const preview = (f: Fixture, survivorId: string, absorbedIds: string[]) =>
  f.call('manage/title-consolidations/preview', 'POST', { survivorId, absorbedIds })
const confirm = (f: Fixture, plan: any, extra: Record<string, unknown> = {}) =>
  f.call('manage/title-consolidations', 'POST', {
    survivorId: plan.survivor.id,
    absorbedIds: plan.absorbed.map((t: any) => t.id),
    digest: plan.digest,
    ...extra,
  })

function protectedState(store: Store, titles: string[]) {
  const marks = titles.map(() => '?').join(',')
  return JSON.stringify({
    titles: store.all(`SELECT * FROM titles WHERE id NOT IN (${marks}) ORDER BY id`, ...titles),
    files: store.all(
      `SELECT id,title_id,episode_id,path,present,library_id FROM files WHERE title_id NOT IN (${marks}) ORDER BY id`,
      ...titles,
    ),
    progress: store.all(
      `SELECT * FROM progress WHERE title_id NOT IN (${marks}) ORDER BY profile_id,item_id`,
      ...titles,
    ),
  })
}

function seedNativeState(f: Fixture, ids: ReturnType<typeof fragments>) {
  const resumeEpisode = episodeOf(f, 'Fragmented.2019.S02E01.mkv')
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,?,?,0)',
    f.owner,
    resumeEpisode,
    ids.dated,
    600,
    1500,
  )
  f.store.run(
    "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES (?,?,?,?,?,'playback',600,1500,0)",
    id(),
    f.owner,
    ids.dated,
    resumeEpisode,
    'fragment-session',
  )
  f.store.run('INSERT INTO favorites (profile_id,title_id) VALUES (?,?)', f.owner, ids.dashed)
  f.store.run('INSERT INTO watchlist (profile_id,title_id) VALUES (?,?)', f.owner, ids.first)
  f.store.run('INSERT INTO watchlist (profile_id,title_id) VALUES (?,?)', f.owner, ids.dated)
  const collection = id()
  f.store.run(
    'INSERT INTO collections (id,profile_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
    collection,
    f.owner,
    'Favourite shows',
    1,
    1,
  )
  f.store.run(
    'INSERT INTO collection_titles (collection_id,title_id,position) VALUES (?,?,0)',
    collection,
    ids.dated,
  )
  ensurePlaylistsSchema(f.store)
  const playlist = id()
  f.store.run(
    'INSERT INTO playlists (id,profile_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
    playlist,
    f.owner,
    'Weekend',
    1,
    1,
  )
  f.store.run(
    'INSERT INTO playlist_entries (id,playlist_id,position,title_id,episode_id,added_at) VALUES (?,?,0,?,?,1)',
    id(),
    playlist,
    ids.dashed,
    episodeOf(f, 'Fragmented - S03E01.mkv'),
  )
  return { resumeEpisode, collection, playlist }
}

test('a Jellyfin series split by file naming is reviewed, consolidated and then migrates as one series', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const ids = fragments(f)
  assert.equal(new Set(Object.values(ids)).size, 3)
  const seeded = seedNativeState(f, ids)
  const unrelated = protectedState(f.store, Object.values(ids))
  const bytesBefore = await Promise.all(
    FRAGMENTED_EPISODES.map((e) => readFile(join(f.series, 'Fragmented', e.folder, e.file))),
  )
  const filesBefore = f.store.all(
    "SELECT id,episode_id,path FROM files WHERE path LIKE '%Fragmented%' ORDER BY id",
  )
  const episodesBefore = f.store.all(
    "SELECT e.id,e.season,e.number FROM episodes e JOIN titles t ON t.id=e.title_id WHERE t.name LIKE 'Fragmented%' ORDER BY e.id",
  )

  const first = await migrate(f)
  assert.deepEqual(
    f.store.all(
      "SELECT name FROM sqlite_master WHERE name IN ('title_consolidations','title_redirects')",
    ),
    [],
  )
  const series = (await seriesItems(f, first.id)).find((i: any) => i.name === 'Fragmented')
  assert.equal(series.match, 'conflict')
  assert.deepEqual(
    series.spans.map((s: any) => [
      s.titleId,
      s.episodes.map((e: any) => [
        e.sourceSeason,
        e.sourceEpisode,
        e.nativeSeason,
        e.nativeEpisode,
      ]),
    ]),
    [
      [
        ids.first,
        [
          [1, 1, 1, 1],
          [1, 2, 1, 2],
        ],
      ],
      [
        ids.dated,
        [
          [2, 1, 2, 1],
          [2, 2, 2, 2],
        ],
      ],
      [ids.dashed, [[3, 1, 3, 1]]],
    ],
  )

  const plan = (await preview(f, ids.first, [ids.dated, ids.dashed])).body
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(plan.warnings, [])
  assert.equal(plan.canConfirm, true)
  assert.deepEqual(
    plan.episodes.map((e: any) => [e.fromTitleId, e.season, e.number, e.files]),
    [
      [ids.dated, 2, 1, 1],
      [ids.dated, 2, 2, 1],
      [ids.dashed, 3, 1, 1],
    ],
  )
  assert.deepEqual(plan.moves, [
    { label: 'episodes', rows: 3 },
    { label: 'media files', rows: 3 },
    { label: 'progress entries', rows: 1 },
    { label: 'viewing history sessions', rows: 1 },
    { label: 'playlist entries', rows: 1 },
    { label: 'favourites', rows: 1 },
    { label: 'collection memberships', rows: 1 },
  ])
  assert.deepEqual(plan.merged, [{ label: 'watchlist entries', rows: 1 }])

  const applied = await confirm(f, plan)
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.equal(applied.body.alreadyApplied, false)
  const again = await confirm(f, plan)
  assert.equal(again.status, 200)
  assert.deepEqual({ ...again.body, alreadyApplied: false }, applied.body)
  assert.equal(again.body.alreadyApplied, true)

  assert.equal(protectedState(f.store, Object.values(ids)), unrelated)
  const journal = JSON.parse(
    f.store.one('SELECT snapshot FROM title_consolidations WHERE id=?', applied.body.id)!.snapshot,
  )
  assert.deepEqual(
    journal.titles.map((t: any) => t.id),
    [ids.dated, ids.dashed],
  )
  assert.deepEqual(
    journal.moved.progress.map((r: any) => [r.profile_id, r.item_id, r.original]),
    [[f.owner, seeded.resumeEpisode, ids.dated]],
  )
  assert.deepEqual(
    journal.moved.files.map((r: any) => r.original).sort(),
    [ids.dated, ids.dated, ids.dashed].sort(),
  )
  assert.deepEqual(
    journal.removed.watchlist.map((r: any) => [r.profile_id, r.title_id]),
    [[f.owner, ids.dated]],
  )
  assert.deepEqual(
    f.store.all("SELECT id,episode_id,path FROM files WHERE path LIKE '%Fragmented%' ORDER BY id"),
    filesBefore,
  )
  assert.deepEqual(
    f.store.all(
      'SELECT e.id,e.season,e.number FROM episodes e WHERE e.title_id=? ORDER BY e.id',
      ids.first,
    ),
    episodesBefore,
  )
  assert.deepEqual(
    await Promise.all(
      FRAGMENTED_EPISODES.map((e) => readFile(join(f.series, 'Fragmented', e.folder, e.file))),
    ),
    bytesBefore,
  )
  assert.deepEqual(
    f.store
      .all('SELECT old_id,title_id FROM title_redirects ORDER BY old_id')
      .map((r) => [r.old_id, r.title_id]),
    [ids.dated, ids.dashed].sort().map((old) => [old, ids.first]),
  )
  assert.equal(
    f.store.one(
      'SELECT title_id FROM progress WHERE profile_id=? AND item_id=?',
      f.owner,
      seeded.resumeEpisode,
    )!.title_id,
    ids.first,
  )
  assert.deepEqual(
    [
      f.store
        .all('SELECT title_id FROM favorites WHERE profile_id=?', f.owner)
        .map((r) => r.title_id),
      f.store
        .all('SELECT title_id FROM watchlist WHERE profile_id=?', f.owner)
        .map((r) => r.title_id),
      f.store
        .all('SELECT title_id FROM collection_titles WHERE collection_id=?', seeded.collection)
        .map((r) => r.title_id),
      f.store
        .all('SELECT title_id FROM playlist_entries WHERE playlist_id=?', seeded.playlist)
        .map((r) => r.title_id),
    ],
    [[ids.first], [ids.first], [ids.first], [ids.first]],
  )

  const names = ((await f.call('catalogue/page?limit=60')).body.items as any[])
    .map((i) => i.name)
    .filter((n) => n.startsWith('Fragmented'))
  assert.deepEqual(names, ['Fragmented'])
  for (const old of [ids.dated, ids.dashed])
    assert.equal((await f.call(`titles/${old}`)).status, 404)
  const survivor = (await f.call(`titles/${ids.first}`)).body
  assert.deepEqual(
    survivor.episodes.map((e: any) => [e.season, e.number]),
    FRAGMENTED_EPISODES.map((e) => [e.season, e.number]),
  )
  assert.throws(() => titleRow(f.store, { id: f.owner, ageLimit: null } as Profile, ids.dated), {
    status: 404,
  })

  const cancelled = await f.call(`${f.base}/migrations/${first.id}/cancel`, 'POST', {})
  assert.equal(cancelled.status, 200)
  const second = await migrate(f)
  const fragmented = (await seriesItems(f, second.id)).find((i: any) => i.name === 'Fragmented')
  assert.deepEqual([fragmented.match, fragmented.native.titleId], ['exact', ids.first])
})

test('a review opened before a consolidation cannot be confirmed afterwards', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const ids = fragments(f)
  const review = await migrate(f)
  assert.equal(review.canConfirm, true, JSON.stringify(review.blockers))
  const plan = (await preview(f, ids.first, [ids.dated, ids.dashed])).body
  assert.equal((await confirm(f, plan)).status, 200)
  const stale = (await f.call(`${f.base}/migrations/${review.id}`)).body
  assert.equal(stale.canConfirm, false)
  assert.match(stale.blockers.join(' '), /consolidated after this review/)
  const refused = await f.call(`${f.base}/migrations/${review.id}/confirm`, 'POST', {
    digest: stale.digest,
    acknowledge: true,
  })
  assert.equal(refused.status, 409)
})

test('a consolidation is refused precisely instead of guessing', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const ids = fragments(f)
  const splitA = titleOf(f, 'Split.A.S01E01.mkv'),
    splitB = titleOf(f, 'Split.B.S01E01.mkv')
  const codes = async (survivor: string, absorbed: string[]) =>
    (await preview(f, survivor, absorbed)).body.conflicts.map((c: any) => c.code)

  assert.deepEqual(await codes(splitA, [splitB]), ['coordinate-collision'])
  assert.deepEqual(await codes(ids.first, [f.titles.blade]), ['not-series', 'mixed-libraries'])
  f.store.run("UPDATE files SET library_id='films' WHERE path LIKE '%Fragmented - S03E01.mkv'")
  assert.deepEqual(await codes(ids.first, [ids.dashed]), ['mixed-libraries'])
  f.store.run("UPDATE files SET library_id='series' WHERE path LIKE '%Fragmented - S03E01.mkv'")
  assert.deepEqual(await codes(ids.first, [ids.first]), ['same-title'])

  f.store.run('UPDATE titles SET age_rating=12 WHERE id=?', ids.first)
  f.store.run('UPDATE titles SET age_rating=16 WHERE id=?', ids.dated)
  assert.deepEqual(await codes(ids.first, [ids.dated]), ['stricter-classification'])
  f.store.run('UPDATE titles SET age_rating=NULL WHERE id=?', ids.dated)
  const warned = (await preview(f, ids.first, [ids.dated])).body
  assert.deepEqual(
    warned.warnings.map((w: any) => w.code),
    ['classification-applies'],
  )
  const unacknowledged = await confirm(f, warned)
  assert.equal(unacknowledged.status, 409)
  assert.match(unacknowledged.body.error, /accept the classification/)
  f.store.run('UPDATE titles SET age_rating=NULL WHERE id=?', ids.first)

  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,4242,'series','{}')",
    ids.dashed,
  )
  assert.deepEqual(await codes(ids.first, [ids.dashed]), ['provider-identity'])
  f.store.run('DELETE FROM title_metadata WHERE title_id=?', ids.dashed)

  f.store.run(
    "INSERT INTO background_jobs (id,kind,target,title_id,state) VALUES (?,'metadata',?,?,'queued')",
    id(),
    ids.dashed,
    ids.dashed,
  )
  assert.deepEqual(await codes(ids.first, [ids.dashed]), ['live-binding'])
  f.store.run("UPDATE background_jobs SET state='succeeded' WHERE title_id=?", ids.dashed)
  assert.deepEqual(await codes(ids.first, [ids.dashed]), [])

  f.store.db.exec('CREATE TABLE future_feature (note TEXT, subject TEXT)')
  f.store.run("INSERT INTO future_feature VALUES ('pinned', ?)", ids.dashed)
  const unknown = (await preview(f, ids.first, [ids.dashed])).body.conflicts
  assert.deepEqual(
    unknown.map((c: any) => [c.code, c.titleId]),
    [['unknown-reference', ids.dashed]],
  )
  assert.match(unknown[0].message, /future_feature/)
  f.store.run('DELETE FROM future_feature')

  f.store.run(
    'INSERT INTO interests (id,profile_id,title_id) VALUES (?,?,?),(?,?,?)',
    id(),
    f.owner,
    ids.first,
    id(),
    f.owner,
    ids.dashed,
  )
  assert.deepEqual(await codes(ids.first, [ids.dashed]), ['duplicate-request'])
  f.store.run('DELETE FROM interests')

  const plan = (await preview(f, ids.first, [ids.dashed])).body
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,1,10,0)',
    f.member,
    episodeOf(f, 'Fragmented - S03E01.mkv'),
    ids.dashed,
  )
  const changed = await confirm(f, plan)
  assert.equal(changed.status, 409)
  assert.match(changed.body.error, /changed since you reviewed/)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM title_redirects')!.n, 0)

  const member = await f.session(f.accountId, f.member)
  const fresh = (await preview(f, ids.first, [ids.dashed])).body
  const forbidden = await f.callAs(member, f.member, 'manage/title-consolidations', 'POST', {
    survivorId: ids.first,
    absorbedIds: [ids.dashed],
    digest: fresh.digest,
  })
  assert.equal(forbidden.status, 403)
  assert.equal(f.store.one('SELECT COUNT(*) n FROM title_redirects')!.n, 0)
})

test('consolidated titles stay consolidated across rescans, new files, a follow-up, a restart and a backup restore', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const ids = fragments(f)
  f.store.run("UPDATE titles SET name='Fragmented' WHERE id=?", ids.dated)
  await scanLibrary(f.store)
  const sameName = join(f.series, 'Fragmented', 'Season 1', 'Fragmented.S01E05.mkv')
  await writeFile(sameName, 'same name')
  await assert.rejects(scanLibrary(f.store), { status: 409 })
  assert.equal(
    f.store.one("SELECT 1 FROM files WHERE path LIKE '%Fragmented.S01E05.mkv'"),
    undefined,
  )
  const plan = (await preview(f, ids.first, [ids.dated, ids.dashed])).body
  assert.equal((await confirm(f, plan)).status, 200)

  await scanLibrary(f.store)
  assert.equal(
    f.store.one("SELECT title_id FROM files WHERE path LIKE '%Fragmented.S01E05.mkv'")!.title_id,
    ids.first,
  )
  await writeFile(join(f.series, 'Fragmented', 'Season 2', 'Fragmented.2019.S02E03.mkv'), 'new')
  await writeFile(join(f.series, 'Fragmented', 'Season 3', 'Fragmented - S03E02.mkv'), 'new')
  await scanLibrary(f.store)
  assert.deepEqual(
    f.store
      .all("SELECT DISTINCT title_id FROM files WHERE path LIKE '%Fragmented%'")
      .map((r) => r.title_id),
    [ids.first],
  )
  assert.deepEqual(
    f.store
      .all('SELECT season,number FROM episodes WHERE title_id=? ORDER BY season,number', ids.first)
      .map((r) => [r.season, r.number]),
    [
      [1, 1],
      [1, 2],
      [1, 5],
      [2, 1],
      [2, 2],
      [2, 3],
      [3, 1],
      [3, 2],
    ],
  )
  assert.deepEqual(
    f.store.all('SELECT COUNT(*) n FROM episodes WHERE title_id IN (?,?)', ids.dated, ids.dashed)[0]
      .n,
    0,
  )

  const strayEpisode = `${ids.dated}-s2e9`
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES (?,?,2,9,'Episode 9')",
    strayEpisode,
    ids.dated,
  )
  await writeFile(join(f.series, 'Fragmented', 'Season 2', 'Fragmented.2019.S02E09.mkv'), 'stray')
  f.store.run(
    "INSERT INTO files (id,title_id,episode_id,path,mime,present,source,library_id) VALUES ('file-stray',?,?,?,'video/x-matroska',1,'library','series')",
    ids.dated,
    strayEpisode,
    join(f.series, 'Fragmented', 'Season 2', 'Fragmented.2019.S02E09.mkv'),
  )
  assert.deepEqual(
    (await preview(f, ids.dashed, [ids.dated])).body.conflicts.map((c: any) => c.code),
    ['already-consolidated', 'already-consolidated'],
  )
  const followUp = (await preview(f, ids.first, [ids.dated])).body
  assert.deepEqual(followUp.conflicts, [])
  assert.deepEqual(
    followUp.episodes.map((e: any) => [e.id, e.season, e.number]),
    [[strayEpisode, 2, 9]],
  )
  assert.equal((await confirm(f, followUp)).status, 200)
  assert.equal(f.store.one("SELECT title_id FROM files WHERE id='file-stray'")!.title_id, ids.first)
  assert.deepEqual(
    f.store
      .all('SELECT old_id,title_id FROM title_redirects ORDER BY old_id')
      .map((r) => [r.old_id, r.title_id]),
    [ids.dated, ids.dashed].sort().map((old) => [old, ids.first]),
  )

  f.store.db.exec('PRAGMA wal_checkpoint(FULL)')
  const reopened = new Store(join(f.root, 'lantern.sqlite'), f.store.options)
  t.after(() => reopened.close())
  assert.throws(() => titleRow(reopened, { id: f.owner, ageLimit: null } as Profile, ids.dashed), {
    status: 404,
  })
  const backup = join(f.root, 'backup'),
    restored = join(f.root, 'restored')
  await createBackup({ database: join(f.root, 'lantern.sqlite'), destination: backup })
  const result = await restoreBackup({ source: backup, destination: restored })
  const db = new DatabaseSync(result.database)
  try {
    assert.deepEqual(
      db
        .prepare('SELECT old_id,title_id FROM title_redirects ORDER BY old_id')
        .all()
        .map((r: any) => [r.old_id, r.title_id]),
      [ids.dated, ids.dashed].sort().map((old) => [old, ids.first]),
    )
    assert.equal((db.prepare('SELECT COUNT(*) n FROM title_consolidations').get() as any).n, 2)
  } finally {
    db.close()
  }
})

test('live references Lantern cannot move are refused, season links follow, and the reviewed evidence is pinned', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const ids = fragments(f)
  const dashedFile = f.store.one("SELECT id FROM files WHERE path LIKE '%Fragmented - S03E01.mkv'")!
    .id as string
  const codes = async () =>
    (await preview(f, ids.first, [ids.dashed])).body.conflicts.map((c: any) => c.code)

  ensureMediaKeepSchema(f.store)
  f.store.run(
    "INSERT INTO media_keep_current (scope,scope_id,kept,revision,change_id,updated_at) VALUES ('title',?,1,1,'keep',1)",
    ids.dashed,
  )
  assert.equal(filePermanentlyKept(f.store, dashedFile), true)
  assert.deepEqual(await codes(), ['live-binding'])
  f.store.run('UPDATE media_keep_current SET kept=0 WHERE scope_id=?', ids.dashed)
  assert.deepEqual(await codes(), [])

  ensureMetadataSourcesSchema(f.store)
  f.store.run(
    "INSERT INTO metadata_source_links (source,server_id,item_id,kind,title_id,library_id,change_id,at) VALUES ('jellyfin','server','item','series',?,'series','change',1)",
    ids.dashed,
  )
  assert.deepEqual(await codes(), ['provider-identity'])
  f.store.db.exec('DROP TRIGGER IF EXISTS metadata_source_links_no_delete')
  f.store.run('DELETE FROM metadata_source_links')

  f.store.db.exec('CREATE TABLE future_season_feature (scope TEXT)')
  f.store.run('INSERT INTO future_season_feature VALUES (?)', `${ids.dashed}:3`)
  assert.deepEqual(await codes(), ['unknown-reference'])
  f.store.run('DELETE FROM future_season_feature')

  const season = '5eaf0000000000000000000000000003'
  bindExternalIdentity(f.store, {
    source: 'jellyfin',
    serverId: 'server',
    kind: 'season',
    externalId: season,
    nativeId: `${ids.dashed}:3`,
  })
  const plan = (await preview(f, ids.first, [ids.dashed])).body
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(
    plan.moves.find((m: any) => m.label === 'Jellyfin season links'),
    { label: 'Jellyfin season links', rows: 1 },
  )

  f.store.run('UPDATE files SET present=0 WHERE id=?', dashedFile)
  const stale = await confirm(f, plan)
  assert.equal(stale.status, 409)
  assert.match(stale.body.error, /changed since you reviewed/)
  f.store.run('UPDATE files SET present=1 WHERE id=?', dashedFile)

  const fresh = (await preview(f, ids.first, [ids.dashed])).body
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,5,10,0)',
    f.member,
    episodeOf(f, 'Fragmented - S03E01.mkv'),
    ids.dashed,
  )
  const before = (await preview(f, ids.first, [ids.dashed])).body
  f.store.run('DELETE FROM progress WHERE profile_id=? AND title_id=?', f.member, ids.dashed)
  f.store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,?,?,5,10,0)',
    f.owner,
    episodeOf(f, 'Fragmented - S03E01.mkv'),
    ids.dashed,
  )
  const substituted = (await preview(f, ids.first, [ids.dashed])).body
  assert.deepEqual(substituted.moves, before.moves)
  assert.notEqual(substituted.digest, before.digest)
  assert.equal((await confirm(f, before)).status, 409)
  assert.notEqual(fresh.digest, before.digest)

  const applied = await confirm(f, substituted)
  assert.equal(applied.status, 200, JSON.stringify(applied.body))
  assert.equal(
    lookupExternalIdentity(f.store, {
      source: 'jellyfin',
      serverId: 'server',
      kind: 'season',
      externalId: season,
    })!.nativeId,
    `${ids.first}:3`,
  )
  assert.deepEqual(
    JSON.parse(
      f.store.one('SELECT snapshot FROM title_consolidations WHERE id=?', applied.body.id)!
        .snapshot,
    ).moved.seasonLinks.map((r: any) => [r.external_id, r.original]),
    [[season, `${ids.dashed}:3`]],
  )
})

test('season links of a colon-bearing series move by the native season format, and only that series’ seasons move', async (t) => {
  const f = await migrationFixture(t, { fragmented: true })
  const ids = fragments(f)
  const absorbed = 'ext:alpha',
    unrelated = 'ext:alpha:7'
  for (const titleId of [absorbed, unrelated])
    f.store.run("INSERT INTO titles (id,name,kind) VALUES (?,?,'series')", titleId, titleId)
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('ext-alpha-s5e1',?,5,1,'Episode 1')",
    absorbed,
  )
  f.store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('ext-alpha-7-s2e1',?,2,1,'Episode 1')",
    unrelated,
  )
  const link = (externalId: string, nativeId: string) =>
    bindExternalIdentity(f.store, {
      source: 'jellyfin',
      serverId: 'server',
      kind: 'season',
      externalId,
      nativeId,
    })
  const own = '5eaf0000000000000000000000000005',
    other = '5eaf0000000000000000000000000072'
  link(own, `${absorbed}:5`)
  link(other, `${unrelated}:2`)
  const plan = (await preview(f, ids.first, [absorbed])).body
  assert.deepEqual(plan.conflicts, [])
  assert.deepEqual(
    plan.moves.find((m: any) => m.label === 'Jellyfin season links'),
    { label: 'Jellyfin season links', rows: 1 },
  )
  assert.equal((await confirm(f, plan)).status, 200)
  const native = (externalId: string) =>
    lookupExternalIdentity(f.store, {
      source: 'jellyfin',
      serverId: 'server',
      kind: 'season',
      externalId,
    })!.nativeId
  assert.deepEqual([native(own), native(other)], [`${ids.first}:5`, `${unrelated}:2`])
})
