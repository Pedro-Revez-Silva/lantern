/**
 * Personal viewing-history export on real SQLite (see docs/history-export.md).
 *
 * The export adapter is exercised against real SQLite and explicit current
 * profile checks. HTTP integration tests also run unconditionally through the
 * production handler.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, seedDemo, id, digest, fail, HttpError } from '../src/server/store.ts'
import {
  active,
  attachAccount,
  createAccount,
  profiles,
  saveProgress,
  selectProfile,
  setWatched,
} from '../src/server/domain.ts'
import { viewingHistory } from '../src/server/history.ts'
import {
  commitHistoryImport,
  createHistoryPreview,
  ensureHistoryImportSchema,
} from '../src/server/history-import.ts'
import { routeHistoryExport, type HistoryExportLimits } from '../src/server/history-export.ts'
import { handleRequest } from '../src/server/http.ts'
import { HISTORY_SNAPSHOT_FORMAT } from '../src/lib/history-import.ts'
import {
  HISTORY_EXPORT_FORMAT,
  isHistoryExport,
  type HistoryExport,
} from '../src/lib/history-export.ts'
import type { Profile } from '../src/lib/types.ts'

const SAME = '2026-01-01 00:00:00'
const NOW = Date.UTC(2026, 10, 7, 12)
const T = 10_000_000

async function fixture(t: TestContext, options: { file?: boolean; importSchema?: boolean } = {}) {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'history-export-'))
  const path = options.file ? join(root, 'lantern.db') : ':memory:'
  const store = new Store(path, { demo: false })
  t.after(async () => {
    if (!store.closed) store.close()
    await rm(root, { recursive: true, force: true })
  })
  if (options.importSchema !== false) ensureHistoryImportSchema(store)
  const account = await createAccount(store, 'export-owner', 'public-export-fixture', 'Household')
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  store.run("UPDATE profiles SET name='Owner' WHERE id=?", owner)
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('child',?,'Child','blue',12),('sam',?,'Samwise','sage',NULL)",
    account,
    account,
  )
  const title = (
    titleId: string,
    name: string,
    kind: 'movie' | 'series',
    age: number | null,
    ids: Record<string, unknown>,
    year = 2001,
  ) => {
    store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating,duration,external_ids) VALUES (?,?,?,?,?,?,?)',
      titleId,
      name,
      kind,
      year,
      age,
      kind === 'movie' ? 6000 : 0,
      JSON.stringify(ids),
    )
    if (typeof ids.tmdb === 'number')
      store.run(
        'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
        titleId,
        ids.tmdb,
        kind,
        '{}',
      )
  }
  title('family', 'Family Film', 'movie', 6, { tmdb: 100, imdb: 'tt0000100' })
  title('adult', 'Adult Film', 'movie', 18, { tmdb: 200 })
  title('unrated', 'Unrated Film', 'movie', null, {}, 0)
  title('show', 'Family Show', 'series', 12, { tmdb: 1399, imdb: 'tt0944947', tvdb: 'x/../1' })
  store.run(
    "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('show',1,'Season 1',2,1)",
  )
  store.run(
    "INSERT INTO episodes (id,title_id,season,number,name) VALUES ('s1e1','show',1,1,'Pilot'),('s1e2','show',1,2,'Second')",
  )
  // A file path that must never appear in an export.
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration,present) VALUES ('file-1','family','/media/private/Family.Film.2001.mkv','video/x-matroska',6000,1)",
  )
  const devices = new Map<string, { raw: string; device: string }>()
  for (const profile of [owner, 'child', 'sam']) {
    const raw = id() + id(),
      device = digest(raw)
    store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
    attachAccount(store, device, account)
    await selectProfile(store, device, profile)
    devices.set(profile, { raw, device })
  }
  const deviceOf = (profile: string) => devices.get(profile)!.device
  const profileOf = (profile: string) => active(store, deviceOf(profile))
  /** Mirrors the parent's `checkedProfile`. */
  const freshFor = (current: Profile, device: string) => () => {
    const fresh = active(store, device)
    if (fresh.id !== current.id) fail(409, 'The active profile changed.')
    return fresh
  }
  const exportFor = (
    profile: string,
    extra: { fresh?: () => Profile; limits?: Partial<HistoryExportLimits>; method?: string } = {},
  ) => {
    const current = profileOf(profile)
    return routeHistoryExport({
      store,
      current,
      fresh: extra.fresh ?? freshFor(current, deviceOf(profile)),
      method: extra.method ?? 'GET',
      path: 'history-export',
      now: NOW,
      limits: extra.limits,
    })!
  }
  const documentFor = async (profile: string) => {
    const response = exportFor(profile)
    assert.equal(response.status, 200)
    const text = await response.text()
    const document = JSON.parse(text) as HistoryExport
    assert.ok(isHistoryExport(document))
    return { document, text, response }
  }
  return {
    store,
    root,
    path,
    account,
    owner,
    devices,
    deviceOf,
    profileOf,
    freshFor,
    exportFor,
    documentFor,
  }
}

function session(
  store: Store,
  profile: string,
  titleId: string,
  at: string,
  options: { item?: string; source?: 'playback' | 'manual'; completed?: boolean } = {},
) {
  const rowId = id()
  store.run(
    'INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed,started_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    rowId,
    profile,
    titleId,
    options.item ?? titleId,
    `secret-session-key-${rowId}`,
    options.source ?? 'playback',
    42.5,
    6000,
    options.completed ? 1 : 0,
    at,
    at,
  )
  return rowId
}
function caught(fn: () => unknown): HttpError {
  try {
    fn()
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error))
    return error
  }
  return assert.fail('Expected an HTTP error.')
}
/** Row counts of every table the export reads or could be tempted to write. */
function tableState(store: Store) {
  const tables = store
    .all("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
    .map((r) => r.name as string)
  return {
    tables,
    counts: Object.fromEntries(
      tables.map((t) => [t, store.one(`SELECT COUNT(*) n FROM "${t}"`)!.n]),
    ),
    progress: store.all('SELECT * FROM progress ORDER BY profile_id,item_id'),
    sessions: store.all('SELECT * FROM viewing_sessions ORDER BY id'),
  }
}

test('exports every own row beyond the legacy cap, with equal timestamps, in a stable order', async (t) => {
  const f = await fixture(t)
  const ownIds = new Set<string>()
  f.store.transaction(() => {
    for (let i = 0; i < 330; i++) ownIds.add(session(f.store, f.owner, 'family', SAME))
    for (let i = 0; i < 20; i++)
      ownIds.add(session(f.store, f.owner, 'adult', SAME, { source: 'manual', completed: true }))
    for (let i = 0; i < 40; i++) session(f.store, 'sam', 'family', SAME)
  })
  assert.equal(viewingHistory(f.store, f.profileOf(f.owner)).length, 100, 'legacy cap unchanged')
  const { document, text } = await f.documentFor(f.owner)
  assert.equal(document.format, HISTORY_EXPORT_FORMAT)
  assert.equal(document.schemaVersion, 1)
  assert.equal(document.complete, true)
  assert.equal(document.exportedAt, new Date(NOW).toISOString())
  assert.deepEqual(document.units, {
    positions: 'seconds',
    durations: 'seconds',
    timestamps: 'UTC ISO 8601',
  })
  assert.equal(document.events.length, 350)
  assert.deepEqual(document.counts, {
    playbackSessions: 330,
    manualChanges: 20,
    importedRecords: 0,
  })
  const exported = document.events.map((e) => e.id)
  assert.equal(new Set(exported).size, 350, 'no duplicates')
  assert.deepEqual(new Set(exported), ownIds, 'exactly the profile’s own rows')
  // updatedAt DESC, then id DESC: equal timestamps never skip or repeat.
  assert.deepEqual(exported, [...exported].sort().reverse())
  assert.ok(document.events.every((e) => e.updatedAt === '2026-01-01T00:00:00.000Z'))
  assert.equal(document.profile.name, 'Owner')
  assert.doesNotMatch(text, /Samwise|"sam"/)
  // Deterministic: the same snapshot and export time give identical bytes.
  assert.equal((await f.documentFor(f.owner)).text, text)
})

test('applies the current age limit before selection and never exports other profiles', async (t) => {
  const f = await fixture(t)
  const visible = new Set([
    session(f.store, 'child', 'family', SAME),
    session(f.store, 'child', 'show', SAME, { item: 's1e2' }),
  ])
  f.store.transaction(() => {
    for (let i = 0; i < 150; i++) session(f.store, 'child', 'adult', SAME)
    for (let i = 0; i < 150; i++) session(f.store, 'child', 'unrated', SAME)
  })
  session(f.store, f.owner, 'family', SAME)
  session(f.store, 'sam', 'family', SAME)
  const child = await f.documentFor('child')
  assert.deepEqual(new Set(child.document.events.map((e) => e.id)), visible)
  assert.equal(child.document.scope.ageLimit, 12)
  assert.match(child.document.scope.excluded.join(' '), /rated above 12/)
  assert.doesNotMatch(child.text, /Adult Film|Unrated Film|Owner|Samwise/)
  const episode = child.document.events.find((e) => e.title.lanternId === 'show')!
  assert.deepEqual(episode.episode, { lanternId: 's1e2', season: 1, number: 2, name: 'Second' })
  assert.deepEqual(episode.title, {
    lanternId: 'show',
    name: 'Family Show',
    kind: 'series',
    year: 2001,
    // An invalid stored provider ID is null, not passed through.
    providerIds: { tmdb: '1399', imdb: 'tt0944947', tvdb: null },
  })
  // The administrator owner still only gets their own row.
  const owner = await f.documentFor(f.owner)
  assert.equal(owner.document.events.length, 1)
  assert.equal(owner.document.scope.ageLimit, null)
  // Lowering the owner's limit takes effect on the next export.
  f.store.run('UPDATE profiles SET age_limit=4 WHERE id=?', f.owner)
  assert.equal((await f.documentFor(f.owner)).document.events.length, 0)
})

test('labels native playback and manual changes and keeps imported state separate', async (t) => {
  const f = await fixture(t)
  const owner = f.profileOf(f.owner)
  // Native: a playback session and two explicit played-state changes.
  saveProgress(f.store, owner, 'family', 'family', 1234.5, 6000, false, 'player-session-key-1')
  setWatched(f.store, owner, 'show', true, 's1e1')
  setWatched(f.store, owner, 'show', false, 's1e1')
  const sessionsBefore = f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n
  // Imported: a real import of a played movie and a resumed episode.
  const lastPlayed = '2024-03-04T05:06:07.000Z'
  const preview = createHistoryPreview(
    f.store,
    owner,
    {
      sourceUser: 'jellyfin-user-alice',
      snapshot: {
        format: HISTORY_SNAPSHOT_FORMAT,
        source: {
          kind: 'jellyfin',
          server: 'private-source-server',
          user: 'jellyfin-user-alice',
          exportedAt: new Date(NOW - 60000).toISOString(),
        },
        items: [
          {
            key: 'source-item-key-adult',
            type: 'movie',
            name: 'Adult Film source',
            providerIds: { tmdb: '200' },
            runtimeTicks: 6000 * T,
            userData: {
              played: true,
              playCount: 3,
              positionTicks: 0,
              favorite: true,
              lastPlayedAt: lastPlayed,
            },
          },
          {
            key: 'source-item-key-episode',
            type: 'episode',
            name: 'Second source',
            series: { name: 'Family Show', providerIds: { tmdb: '1399' } },
            season: 1,
            episode: 2,
            runtimeTicks: 1800 * T,
            userData: {
              played: false,
              playCount: 0,
              positionTicks: 600 * T,
              favorite: false,
              lastPlayedAt: null,
            },
          },
        ],
      },
    },
    NOW,
  )
  commitHistoryImport(
    f.store,
    () => active(f.store, f.deviceOf(f.owner)),
    preview.id,
    { digest: preview.digest, confirmBinding: true },
    NOW,
  )
  assert.equal(
    f.store.one('SELECT COUNT(*) n FROM viewing_sessions')!.n,
    sessionsBefore,
    'import never creates sessions',
  )
  const { document, text } = await f.documentFor(f.owner)
  assert.deepEqual(document.counts, { playbackSessions: 1, manualChanges: 2, importedRecords: 2 })
  const playback = document.events.find((e) => e.source === 'playback')!
  assert.equal(playback.action, 'played')
  assert.equal(playback.reportedPositionSeconds, 1234.5)
  assert.equal(playback.mediaDurationSeconds, 6000)
  assert.equal(playback.completed, false)
  assert.equal(playback.episode, null)
  assert.deepEqual(playback.title.providerIds, { tmdb: '100', imdb: 'tt0000100', tvdb: null })
  assert.match(playback.startedAt!, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/)
  const manual = document.events.filter((e) => e.source === 'manual')
  assert.deepEqual(manual.map((e) => e.action).sort(), ['marked-unwatched', 'marked-watched'])
  assert.ok(manual.every((e) => e.reportedPositionSeconds === null))
  assert.ok(manual.every((e) => e.episode?.lanternId === 's1e1' && e.episode.name === 'Pilot'))
  // Imported provenance: separate, never sessions, source time kept apart from import time.
  assert.ok(document.events.every((e) => e.title.lanternId !== 'adult'))
  const movie = document.importedRecords.find((r) => r.title.lanternId === 'adult')!
  assert.equal(movie.completed, true)
  assert.equal(movie.sourcePlayCount, 3)
  assert.equal(movie.sourceLastPlayedAt, lastPlayed)
  assert.equal(movie.importedAt, new Date(NOW).toISOString())
  assert.equal(movie.episode, null)
  const resumed = document.importedRecords.find((r) => r.episode?.lanternId === 's1e2')!
  assert.equal(resumed.sourcePositionSeconds, 600)
  assert.equal(resumed.sourceLastPlayedAt, null, 'a missing source date stays null')
  assert.equal(resumed.completed, false)
  // Forbidden data: source identity, keys, file paths, credentials and devices.
  for (const forbidden of [
    'jellyfin-user-alice',
    'private-source-server',
    'source-item-key',
    'player-session-key',
    'manual-',
    'legacy-',
    '/media/private',
    'Family.Film.2001.mkv',
    'scrypt',
    'export-owner',
    f.account,
    ...[...f.devices.values()].flatMap((d) => [d.raw, d.device]),
    preview.id,
    f.owner,
  ])
    assert.ok(!text.includes(forbidden), `export must not contain ${forbidden}`)
  for (const key of [
    'session_key',
    'sessionKey',
    'source_key',
    'sourceKey',
    'path',
    'label',
    'profileId',
    'accountId',
    'token',
    'password',
  ])
    assert.ok(!text.includes(`"${key}"`), `export must not contain the field ${key}`)
  // A child under 18 cannot see the imported adult record.
  const childImport = createHistoryPreview(
    f.store,
    f.profileOf('child'),
    {
      sourceUser: 'kid',
      snapshot: {
        format: HISTORY_SNAPSHOT_FORMAT,
        source: {
          kind: 'jellyfin',
          server: 's2',
          user: 'kid',
          exportedAt: new Date(NOW - 60000).toISOString(),
        },
        items: [
          {
            key: 'k1',
            type: 'movie',
            name: 'Family Film',
            providerIds: { tmdb: '100' },
            runtimeTicks: 6000 * T,
            userData: {
              played: true,
              playCount: 1,
              positionTicks: 0,
              favorite: false,
              lastPlayedAt: null,
            },
          },
        ],
      },
    },
    NOW,
  )
  commitHistoryImport(
    f.store,
    () => active(f.store, f.deviceOf('child')),
    childImport.id,
    { digest: childImport.digest, confirmBinding: true },
    NOW,
  )
  f.store.run(
    "UPDATE history_import_entries SET title_id='adult',item_id='adult' WHERE profile_id='child'",
  )
  const child = await f.documentFor('child')
  assert.equal(child.document.importedRecords.length, 0, 'age limit applies to imported records')
  assert.equal(child.document.counts.importedRecords, 0)
})

test('is read-only and does not create import tables that do not exist', async (t) => {
  const f = await fixture(t, { importSchema: false })
  session(f.store, f.owner, 'family', SAME)
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES (?,'family','family',10,6000,0)",
    f.owner,
  )
  const before = tableState(f.store)
  assert.ok(!before.tables.includes('history_import_entries'))
  const changes = () => f.store.one('SELECT total_changes() n')!.n
  const writes = changes()
  const { document } = await f.documentFor(f.owner)
  assert.equal(document.importedRecords.length, 0)
  assert.equal(changes(), writes, 'no row was written')
  assert.deepEqual(tableState(f.store), before)
  assert.equal(f.store.db.isTransaction, false, 'the read snapshot is closed')
})

test('fails without any partial file when an export limit is exceeded', async (t) => {
  const f = await fixture(t)
  for (let i = 0; i < 11; i++) session(f.store, f.owner, 'family', SAME)
  const events = caught(() => f.exportFor(f.owner, { limits: { events: 10 } }))
  assert.equal(events.status, 413)
  assert.match(events.message, /11 viewing entries, more than the 10 .*Nothing was downloaded/)
  // Exactly at the limit is complete.
  const exact = f.exportFor(f.owner, { limits: { events: 11 } })
  assert.equal((JSON.parse(await exact.text()) as HistoryExport).events.length, 11)
  const bytes = caught(() => f.exportFor(f.owner, { limits: { bytes: 2048 } }))
  assert.equal(bytes.status, 413)
  assert.match(bytes.message, /Nothing was downloaded/)
  f.store.run(
    "INSERT INTO history_imports (id,profile_id,preview_id,server_key,source_key,label,digest,source_exported_at,imported_at,progress,favorites,kept,summary) VALUES ('imp',?,'pv','srv','sk','Label','d',NULL,?,2,0,0,'{}')",
    f.owner,
    NOW,
  )
  f.store.run(
    "INSERT INTO history_import_entries (profile_id,source_key,source_item,kind,import_id,title_id,item_id,position,duration,completed,play_count,source_last_played_at,imported_at) VALUES (?,'sk','a','progress','imp','family','family',0,6000,1,1,NULL,?),(?,'sk','b','progress','imp','family','family',0,6000,1,1,NULL,?)",
    f.owner,
    NOW,
    f.owner,
    NOW,
  )
  const imported = caught(() => f.exportFor(f.owner, { limits: { imported: 1 } }))
  assert.equal(imported.status, 413)
  assert.match(imported.message, /2 imported history records/)
  assert.equal(f.store.db.isTransaction, false)
})

test('rejects demo profiles, other methods and profile or access changes during the export', async (t) => {
  const f = await fixture(t)
  session(f.store, f.owner, 'family', SAME)
  session(f.store, 'sam', 'family', SAME)
  assert.equal(caught(() => f.exportFor(f.owner, { method: 'POST' })).status, 404)
  // The device switched to another profile after the request was authorized.
  const switched = caught(() =>
    f.exportFor(f.owner, {
      fresh: () => {
        f.store.run("UPDATE devices SET active_profile_id='sam' WHERE token=?", f.deviceOf(f.owner))
        return active(f.store, f.deviceOf(f.owner))
      },
    }),
  )
  assert.equal(switched.status, 409)
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.owner, f.deviceOf(f.owner))
  // The parent's checkedProfile rejects the switch before the export reads anything.
  const current = f.profileOf(f.owner)
  const parentCheck = caught(() =>
    routeHistoryExport({
      store: f.store,
      current,
      fresh: () => {
        f.store.run("UPDATE devices SET active_profile_id='sam' WHERE token=?", f.deviceOf(f.owner))
        return f.freshFor(current, f.deviceOf(f.owner))()
      },
      method: 'GET',
      path: 'history-export',
    }),
  )
  assert.equal(parentCheck.status, 409)
  f.store.run('UPDATE devices SET active_profile_id=? WHERE token=?', f.owner, f.deviceOf(f.owner))
  // The age limit changed mid-request.
  const restricted = caught(() =>
    f.exportFor(f.owner, {
      fresh: () => {
        f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.owner)
        return active(f.store, f.deviceOf(f.owner))
      },
    }),
  )
  assert.equal(restricted.status, 409)
  f.store.run('UPDATE profiles SET age_limit=NULL WHERE id=?', f.owner)
  // The profile was disabled mid-request.
  const disabled = caught(() =>
    f.exportFor(f.owner, {
      fresh: () => {
        f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner)
        return active(f.store, f.deviceOf(f.owner))
      },
    }),
  )
  assert.equal(disabled.status, 403)
  assert.equal(f.store.db.isTransaction, false)
  // Demo household.
  const demo = new Store(':memory:', { demo: true })
  t.after(() => demo.close())
  await seedDemo(demo)
  const raw = id() + id(),
    device = digest(raw)
  demo.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(demo, device, 'demo-household')
  await selectProfile(demo, device, 'pedro')
  const demoProfile = active(demo, device)
  const denied = caught(() =>
    routeHistoryExport({
      store: demo,
      current: demoProfile,
      fresh: () => active(demo, device),
      method: 'GET',
      path: 'history-export',
    }),
  )
  assert.equal(denied.status, 403)
  assert.equal(
    routeHistoryExport({
      store: demo,
      current: demoProfile,
      fresh: () => demoProfile,
      method: 'GET',
      path: 'history',
    }),
    null,
    'other paths fall through',
  )
})

test('reads one consistent snapshot while another connection inserts rows', async (t) => {
  const f = await fixture(t, { file: true })
  f.store.transaction(() => {
    for (let i = 0; i < 120; i++) session(f.store, f.owner, 'family', SAME)
  })
  const writer = new DatabaseSync(f.path)
  t.after(() => writer.close())
  writer.exec('PRAGMA busy_timeout = 5000')
  let inserted = ''
  const response = f.exportFor(f.owner, {
    fresh: () => {
      const profile = active(f.store, f.deviceOf(f.owner))
      // The snapshot is established; a concurrent writer commits a new row.
      inserted = id()
      writer
        .prepare(
          "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed,started_at,updated_at) VALUES (?,?,'family','family',?,'playback',5,6000,0,?,?)",
        )
        .run(inserted, f.owner, `k-${inserted}`, SAME, '2026-12-01 00:00:00')
      return profile
    },
  })
  const document = JSON.parse(await response.text()) as HistoryExport
  assert.equal(document.events.length, 120)
  assert.equal(document.counts.playbackSessions, 120)
  assert.ok(!document.events.some((e) => e.id === inserted))
  // The next export includes it at the head.
  const next = (await f.documentFor(f.owner)).document
  assert.equal(next.events.length, 121)
  assert.equal(next.events[0].id, inserted)
})

test('serves a private, attachment-only JSON response', async (t) => {
  const f = await fixture(t)
  session(f.store, f.owner, 'family', SAME)
  const { response, document } = await f.documentFor(f.owner)
  assert.equal(response.headers.get('Content-Type'), 'application/json; charset=utf-8')
  assert.equal(
    response.headers.get('Content-Disposition'),
    'attachment; filename="lantern-viewing-history-2026-11-07.json"',
  )
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.equal(document.events.length, 1)
})

// ---------------------------------------------------------------------------
// Production handler: mounting and normal authentication must remain covered.

test('production handler serves the export with the standard session and profile checks', async (t) => {
  const f = await fixture(t)
  for (let i = 0; i < 120; i++) session(f.store, f.owner, 'family', SAME)
  session(f.store, 'sam', 'family', SAME)
  const call = (profile: string | null, path = 'history-export', expected?: string) =>
    handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path}`, {
        headers: {
          ...(profile ? { Cookie: `lantern_device=${f.devices.get(profile)!.raw}` } : {}),
          'X-Lantern-Request': '1',
          ...(expected ? { 'X-Lantern-Profile': expected } : {}),
        },
      }),
    )
  const response = await call(f.owner, 'history-export', f.owner)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('Content-Disposition') ?? '', /^attachment; filename="/)
  assert.match(response.headers.get('Cache-Control') ?? '', /no-store/)
  const document = (await response.json()) as HistoryExport
  assert.equal(document.events.length, 120)
  assert.equal((await call(null)).status, 401)
  // An administrator cannot name another profile.
  assert.equal((await call(f.owner, 'history-export?profile=sam')).status, 409)
  assert.equal((await call(f.owner, 'history-export', 'sam')).status, 409)
  const post = await handleRequest(
    f.store,
    new Request('http://lantern.local/api/history-export', {
      method: 'POST',
      headers: {
        Cookie: `lantern_device=${f.devices.get(f.owner)!.raw}`,
        'X-Lantern-Request': '1',
        Origin: 'http://lantern.local',
      },
      body: '{}',
    }),
  )
  assert.ok([404, 405].includes(post.status))
  assert.ok(profiles(f.store, f.deviceOf(f.owner)).length >= 1)
})

test('a trusted gateway count skips exactly one Node family', async (t) => {
  const f = await fixture(t)
  const request = (family: string | undefined, path = 'history-export') =>
    handleRequest(
      f.store,
      new Request(`http://lantern.local/api/${path}`, {
        headers: {
          Cookie: `lantern_device=${f.devices.get(f.owner)!.raw}`,
          'X-Lantern-Counted-Rate-Limit': 'history-export',
        },
      }),
      family,
    )
  for (let i = 0; i < 8; i++) assert.equal((await request('history-export')).status, 200)
  for (let i = 0; i < 6; i++) assert.equal((await request(undefined)).status, 200)
  assert.equal((await request(undefined)).status, 429)
  assert.equal((await request('manage')).status, 429)
  assert.equal((await request('history-export')).status, 200)
})
