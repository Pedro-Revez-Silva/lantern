import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Store, id, digest } from '../src/server/store.ts'
import { createAccount, attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import type { Feed, Title } from '../src/lib/types.ts'

async function fixture(t: TestContext) {
  const base = join(homedir(), '.cache', 'agent-tmp')
  mkdirSync(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lantern-taste-test-'))
  const media = join(root, 'media')
  mkdirSync(media)
  const store = new Store(join(root, 'lantern.sqlite'), {
    libraries: [{ id: 'fixture', name: 'Fixture', kind: 'mixed', path: media }],
    playbackCacheRoot: join(root, 'vod-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
  })
  t.after(async () => {
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  ensureLibrarySchema(store)
  const account = await createAccount(store, 'taste', 'taste-fixture-password', 'Owner')
  const owner = store.one('SELECT id FROM profiles WHERE account_id=?', account)!.id as string
  store.run(
    "INSERT INTO profiles (id,account_id,name,avatar,age_limit) VALUES ('young',?,'Young','amber',12)",
    account,
  )
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  await selectProfile(store, device, owner)
  let n = 0
  const title = (
    titleId: string,
    options: { age?: number | null; genres?: string[]; file?: boolean; year?: number } = {},
  ) => {
    store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating,genres,duration) VALUES (?,?,?,?,?,?,600)',
      titleId,
      titleId,
      'movie',
      options.year ?? 2020,
      options.age === undefined ? 12 : options.age,
      JSON.stringify(options.genres ?? []),
    )
    if (options.file === false) return
    const path = join(media, `${titleId}-${n++}.mp4`)
    writeFileSync(path, 'fixture')
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source,library_id,present) VALUES (?,?,NULL,?,'video/mp4',600,'library','fixture',1)",
      `${titleId}-file`,
      titleId,
      path,
    )
  }
  const request = async (path: string, init: { method?: string; body?: BodyInit | null } = {}) =>
    handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        method: init.method ?? 'GET',
        body: init.body ?? null,
        headers: {
          Cookie: `lantern_device=${raw}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
        },
        duplex: 'half',
      } as RequestInit),
    )
  const send = async <T>(path: string, method: string, value: unknown, status = 200) => {
    const response = await request(path, { method, body: JSON.stringify(value) })
    assert.equal(response.status, status, await response.clone().text())
    return (await response.json()) as T
  }
  const get = async <T>(path: string) => {
    const response = await request(path)
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()) as T
  }
  const rows = (profile = owner) => ({
    favorites: store
      .all('SELECT title_id FROM favorites WHERE profile_id=? ORDER BY title_id', profile)
      .map((row) => row.title_id),
    feedback: store
      .all(
        'SELECT title_id,signal FROM recommendation_feedback WHERE profile_id=? ORDER BY title_id',
        profile,
      )
      .map((row) => `${row.title_id}:${row.signal}`),
    watchlist: store
      .all('SELECT title_id FROM watchlist WHERE profile_id=? ORDER BY title_id', profile)
      .map((row) => row.title_id),
  })
  const snapshot = () =>
    Object.fromEntries(
      store
        .all(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .map(({ name }) => [
          name,
          createHash('sha256')
            .update(JSON.stringify(store.all(`SELECT * FROM "${name}"`).map((row) => ({ ...row }))))
            .digest('hex')
            .slice(0, 12),
        ]),
    )
  return { store, owner, device, title, request, send, get, rows, snapshot }
}

const taste = (title: Title) => [title.liked, title.favorite, title.recommendationSignal]

test('legacy favourites and likes read as one Like, and reading never rewrites them', async (t) => {
  const f = await fixture(t)
  for (const titleId of ['favourite-only', 'like-only', 'both', 'favourite-disliked', 'plain'])
    f.title(titleId)
  f.store.run(
    "INSERT INTO favorites VALUES (?,'favourite-only'),(?,'both'),(?,'favourite-disliked')",
    f.owner,
    f.owner,
    f.owner,
  )
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,'like-only','like',1),(?,'both','like',1),(?,'favourite-disliked','dislike',1)",
    f.owner,
    f.owner,
    f.owner,
  )
  await f.get<Feed>('feed')
  await f.get<Title>('titles/plain')
  const before = f.snapshot()
  assert.deepEqual(taste(await f.get<Title>('titles/favourite-only')), [true, true, null])
  assert.deepEqual(taste(await f.get<Title>('titles/like-only')), [true, false, 'like'])
  assert.deepEqual(taste(await f.get<Title>('titles/both')), [true, true, 'like'])
  assert.deepEqual(taste(await f.get<Title>('titles/favourite-disliked')), [true, true, 'dislike'])
  assert.deepEqual(taste(await f.get<Title>('titles/plain')), [false, false, null])
  assert.deepEqual(await f.get('recommendations/both/feedback'), { signal: 'like' })
  await f.get<Feed>('feed')
  await f.get('list')
  await f.get('catalogue/page?liked=true')
  assert.deepEqual(f.snapshot(), before)
  const liked = await f.get<{ items: { id: string }[] }>('catalogue/page?liked=true')
  assert.deepEqual(liked.items.map((item) => item.id).sort(), [
    'both',
    'favourite-disliked',
    'favourite-only',
    'like-only',
  ])
  const favourites = await f.get<{ items: { id: string }[] }>('catalogue/page?favorite=true')
  assert.deepEqual(favourites.items.map((item) => item.id).sort(), [
    'both',
    'favourite-disliked',
    'favourite-only',
  ])
})

test('one heart sets and clears the effective Like, and explicit choices resolve mixed signals', async (t) => {
  const f = await fixture(t)
  for (const titleId of ['both', 'disliked', 'liked']) f.title(titleId)
  f.store.run("INSERT INTO favorites VALUES (?,'both')", f.owner)
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,'both','like',1),(?,'disliked','dislike',1)",
    f.owner,
    f.owner,
  )
  assert.deepEqual(await f.send('titles/both/taste', 'POST', { taste: 'none' }), {
    liked: false,
    recommendationSignal: null,
  })
  assert.deepEqual(taste(await f.get<Title>('titles/both')), [false, false, null])
  assert.deepEqual(await f.send('titles/disliked/taste', 'POST', { taste: 'like' }), {
    liked: true,
    recommendationSignal: 'like',
  })
  assert.deepEqual(taste(await f.get<Title>('titles/disliked')), [true, true, 'like'])
  await f.send('titles/liked/taste', 'POST', { taste: 'like' })
  const stamp = f.store.one(
    "SELECT updated_at FROM recommendation_feedback WHERE title_id='liked'",
  )!.updated_at
  const repeated = f.snapshot()
  await f.send('titles/liked/taste', 'POST', { taste: 'like' })
  assert.deepEqual(f.snapshot(), repeated)
  assert.equal(
    f.store.one("SELECT updated_at FROM recommendation_feedback WHERE title_id='liked'")!
      .updated_at,
    stamp,
  )
  assert.deepEqual(await f.send('titles/liked/taste', 'POST', { taste: 'hide' }), {
    liked: false,
    recommendationSignal: 'hide',
  })
  assert.deepEqual(f.rows(), {
    favorites: ['disliked'],
    feedback: ['disliked:like', 'liked:hide'],
    watchlist: [],
  })
  await f.send('titles/liked/taste', 'POST', { taste: 'sideways' }, 400)
  await f.send('titles/liked/taste', 'POST', { taste: 'like', extra: true }, 400)
})

test('Watch later is an explicit saved state, independent of Like and of watching', async (t) => {
  const f = await fixture(t)
  f.title('saved')
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(await f.send('titles/saved/watch-later', 'POST', { saved: true }), {
      saved: true,
    })
  const title = await f.get<Title>('titles/saved')
  assert.deepEqual([title.inList, title.liked], [true, false])
  await f.send('watched/saved', 'POST', { watched: true })
  const watched = await f.get<Title>('titles/saved')
  assert.deepEqual([watched.completed, watched.inList], [true, true])
  assert.deepEqual(
    (await f.get<Title[]>('list')).map((item) => item.id),
    ['saved'],
  )
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(await f.send('titles/saved/watch-later', 'POST', { saved: false }), {
      saved: false,
    })
  assert.deepEqual(f.rows().watchlist, [])
  const toggled = await f.request('list/saved', { method: 'POST', body: '{}' })
  assert.equal(toggled.status, 200)
  assert.deepEqual(f.rows().watchlist, ['saved'])
  await f.send('favorites/saved', 'POST', { favorite: true })
  assert.deepEqual(taste(await f.get<Title>('titles/saved')), [true, true, null])
  await f.send('titles/saved/watch-later', 'POST', { saved: 'yes' }, 400)
})

test('saved titles rise in recommendations even with empty genres; one taste signal is counted once', async (t) => {
  const f = await fixture(t)
  for (const titleId of ['alpha', 'bravo', 'charlie', 'delta']) f.title(titleId)
  f.title('later-not-here', { file: false })
  f.title('earlier-not-here', { file: false })
  const order = async () =>
    (await f.get<Feed>('feed')).recommended.map((item) => [item.id, item.reason])
  const before = await order()
  assert.deepEqual(before[0], ['alpha', 'Something to discover'])
  await f.send('list/delta', 'POST', {})
  await f.send('list/later-not-here', 'POST', {})
  const after = await order()
  assert.deepEqual(after[0], ['delta', 'Saved to watch later'])
  assert.deepEqual(
    after.find(([titleId]) => titleId === 'later-not-here'),
    ['later-not-here', 'Saved to watch later'],
  )
  assert.ok(
    after.findIndex(([titleId]) => titleId === 'later-not-here') <
      after.findIndex(([titleId]) => titleId === 'earlier-not-here'),
  )
  assert.ok(
    after.findIndex(([titleId]) => titleId === 'later-not-here') >
      after.findIndex(([titleId]) => titleId === 'charlie'),
    'playable titles still come first',
  )
  const feed = await f.get<Feed>('feed')
  assert.deepEqual(
    feed.watchLater?.map((item) => item.id),
    ['later-not-here', 'delta'],
  )

  f.title('drama-both', { genres: ['Drama'] })
  f.title('comedy-favourite', { genres: ['Comedy'] })
  f.title('drama-candidate', { genres: ['Drama'] })
  f.title('comedy-candidate', { genres: ['Comedy'] })
  f.store.run(
    "INSERT INTO favorites VALUES (?,'drama-both'),(?,'comedy-favourite')",
    f.owner,
    f.owner,
  )
  f.store.run("INSERT INTO recommendation_feedback VALUES (?,'drama-both','like',1)", f.owner)
  await f.send('watched/drama-both', 'POST', { watched: true })
  await f.send('watched/comedy-favourite', 'POST', { watched: true })
  const scores = Object.fromEntries(
    (await f.get<Feed>('feed')).recommended.map((item) => [
      item.id,
      (item as { score?: number }).score,
    ]),
  )
  assert.equal(scores['drama-candidate'], scores['comedy-candidate'])
})

test('hide and dislike win over saved or liked titles in recommendations', async (t) => {
  const f = await fixture(t)
  for (const titleId of ['saved-hidden', 'liked-disliked', 'other']) f.title(titleId)
  await f.send('titles/saved-hidden/watch-later', 'POST', { saved: true })
  await f.send('titles/saved-hidden/taste', 'POST', { taste: 'hide' })
  f.store.run("INSERT INTO favorites VALUES (?,'liked-disliked')", f.owner)
  f.store.run(
    "INSERT INTO recommendation_feedback VALUES (?,'liked-disliked','dislike',1)",
    f.owner,
  )
  const feed = await f.get<Feed>('feed')
  assert.deepEqual(
    feed.recommended.map((item) => item.id),
    ['other'],
  )
  assert.deepEqual(
    feed.watchLater?.map((item) => item.id),
    ['saved-hidden'],
  )
})

test('writes are profile-scoped, age-gated and refused when the active profile changes mid-request', async (t) => {
  const f = await fixture(t)
  f.title('shared')
  f.title('adult', { age: 18 })
  await f.send('titles/shared/taste', 'POST', { taste: 'like' })
  await f.send('titles/shared/watch-later', 'POST', { saved: true })
  await selectProfile(f.store, f.device, 'young')
  const young = await f.get<Title>('titles/shared')
  assert.deepEqual([young.liked, young.inList], [false, false])
  await f.send('titles/adult/taste', 'POST', { taste: 'like' }, 404)
  await f.send('titles/adult/watch-later', 'POST', { saved: true }, 404)
  assert.deepEqual(f.rows('young'), { favorites: [], feedback: [], watchlist: [] })
  await selectProfile(f.store, f.device, f.owner)

  let release!: () => void
  const held = new Promise<void>((resume) => (release = resume))
  const late = (value: unknown) =>
    new ReadableStream({
      async start(controller) {
        await held
        controller.enqueue(new TextEncoder().encode(JSON.stringify(value)))
        controller.close()
      },
    })
  const pendingTaste = f.request('titles/shared/taste', {
    method: 'POST',
    body: late({ taste: 'none' }),
  })
  const pendingSave = f.request('titles/shared/watch-later', {
    method: 'POST',
    body: late({ saved: false }),
  })
  await new Promise((resume) => setTimeout(resume, 20))
  await selectProfile(f.store, f.device, 'young')
  release()
  assert.deepEqual([(await pendingTaste).status, (await pendingSave).status], [409, 409])
  assert.deepEqual(f.rows(), {
    favorites: ['shared'],
    feedback: ['shared:like'],
    watchlist: ['shared'],
  })
  assert.deepEqual(f.rows('young'), { favorites: [], feedback: [], watchlist: [] })
})
