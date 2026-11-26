import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import {
  createAccount,
  attachAccount,
  selectProfile,
  active,
  titleDto,
  titleRow,
} from '../src/server/domain.ts'
import { ensureSegmentSchema } from '../src/server/episode-segments.ts'
import { ensurePartsSchema } from '../src/server/episode-parts-store.ts'
import { handleRequest } from '../src/server/http.ts'
import type { Feed } from '../src/lib/types.ts'

async function fixture(t: TestContext) {
  const base = join(homedir(), '.cache', 'agent-tmp')
  mkdirSync(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lantern-feed-test-'))
  const media = join(root, 'media')
  mkdirSync(media)
  writeFileSync(join(media, 'seed.mp4'), 'readiness fixture')
  writeFileSync(join(media, 'subtitles.vtt'), 'WEBVTT\n\n')
  const store = new Store(join(root, 'lantern.sqlite'), {
    libraries: [{ id: 'fixture', name: 'Fixture', kind: 'mixed', path: media }],
    playbackCacheRoot: join(root, 'vod-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  ensureSegmentSchema(store)
  ensurePartsSchema(store)
  const account = await createAccount(
    store,
    'feed-fixture',
    'public-feed-fixture-password',
    'Fixture',
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  await selectProfile(store, device, owner)
  store.transaction(() => {
    for (let i = 0; i < 120; i++) {
      const titleId = `title-${String(i).padStart(3, '0')}`,
        series = i >= 20
      store.run(
        'INSERT INTO titles (id,name,kind,year,age_rating) VALUES (?,?,?,?,16)',
        titleId,
        titleId,
        series ? 'series' : 'movie',
        series ? 2010 : 2030,
      )
      for (let n = 0; n < (series ? 40 : 1); n++) {
        const fileId = `${titleId}-file-${n}`,
          episodeId = series ? `${titleId}-episode-${n}` : null
        const path = join(media, fileId + '.mp4')
        linkSync(join(media, 'seed.mp4'), path)
        if (episodeId)
          store.run(
            'INSERT INTO episodes VALUES (?,?,?,?,?)',
            episodeId,
            titleId,
            1,
            n + 1,
            `Episode ${n + 1}`,
          )
        store.run(
          "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source,library_id) VALUES (?,?,?,?,'video/mp4',100,'library','fixture')",
          fileId,
          titleId,
          episodeId,
          path,
        )
        store.run(
          "INSERT INTO subtitles VALUES (?,?,?,'en','English')",
          fileId + '-sub',
          fileId,
          join(media, 'subtitles.vtt'),
        )
      }
    }
  })
  const get = async () => {
    const response = await handleRequest(
      store,
      new Request('http://lantern.local/api/feed', {
        headers: { Cookie: `lantern_device=${raw}`, 'X-Lantern-Profile': active(store, device).id },
      }),
    )
    assert.equal(response.status, 200)
    return (await response.json()) as Feed
  }
  return { root, media, store, get, owner, account, device }
}

test('feed expands returned titles rather than every episode, preserving its complete response', async (t) => {
  const f = await fixture(t)
  let expandedEpisodeRows = 0
  const all = f.store.all.bind(f.store)
  f.store.all = ((
    sql: string,
    ...values: Parameters<Store['all']> extends [string, ...infer V] ? V : never
  ) => {
    const rows = all(sql, ...values)
    if (sql.startsWith('SELECT * FROM episodes WHERE title_id=')) expandedEpisodeRows += rows.length
    return rows
  }) as Store['all']
  const body = await f.get()
  assert.ok(
    expandedEpisodeRows <= 40,
    `A 4,000-episode catalogue expanded ${expandedEpisodeRows} unselected episode rows`,
  )
  const profile = active(f.store, f.device)
  const selected = Array.from({ length: 10 }, (_, i) =>
    titleDto(f.store, profile, titleRow(f.store, profile, `title-${String(i).padStart(3, '0')}`)),
  )
  assert.deepEqual(
    body,
    JSON.parse(
      JSON.stringify({
        featured: selected[0],
        continuing: [],
        nextUp: [],
        ready: [],
        recommended: selected.map((title) => ({
          ...title,
          reason: 'Something to discover',
          score: 3,
        })),
        watchLater: [],
        family: [],
        recent: selected,
      }),
    ),
  )
  for (const table of ['progress', 'viewing_sessions', 'playback_metrics'])
    assert.equal(f.store.one(`SELECT COUNT(*) n FROM ${table}`)!.n, 0)
})

test('feed refreshes filesystem, profile and classification changes on the next request', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.get()).featured!.id, 'title-000')
  await rm(join(f.media, 'title-000-file-0.mp4'))
  const changed = await f.get()
  assert.equal(changed.featured!.id, 'title-001')
  assert.equal(
    changed.recent.some((title) => title.id === 'title-000'),
    false,
  )
  f.store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('feed-child',?,'Child','sage',8)",
    f.account,
  )
  await selectProfile(f.store, f.device, 'feed-child')
  assert.deepEqual(await f.get(), {
    featured: null,
    continuing: [],
    nextUp: [],
    ready: [],
    recommended: [],
    watchLater: [],
    family: [],
    recent: [],
  })
  f.store.run("UPDATE titles SET age_rating=6 WHERE id='title-001'")
  const child = await f.get()
  assert.equal(child.featured!.id, 'title-001')
  assert.ok(child.recommended.every((title) => title.id === 'title-001'))
  await selectProfile(f.store, f.device, f.owner)
  await rename(f.media, f.media + '-offline')
  const offline = await f.get()
  assert.equal(offline.featured!.available, false)
  assert.deepEqual(offline.recent, [])
  assert.ok(offline.recommended.every((title) => !title.available))
})
