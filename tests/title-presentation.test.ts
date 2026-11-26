import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Store, id, digest } from '../src/server/store.ts'
import { createAccount, attachAccount, selectProfile } from '../src/server/domain.ts'
import { handleRequest } from '../src/server/http.ts'
import { ensureLibrarySchema } from '../src/server/library-sources.ts'
import { ensureMetadataSourcesSchema } from '../src/server/metadata-sources.ts'
import { ensureAttachmentSchema } from '../src/server/metadata-attachment.ts'
import type { SeasonPresentation, Title, TitlePresentation } from '../src/lib/types.ts'

type Reply = { status?: number; body: unknown; delay?: number }

const movie100 = {
  id: 100,
  title: 'Blade Signal',
  original_title: 'Blade Signal',
  original_language: 'en',
  overview: 'A replicant hunter follows a signal across a drowned city.',
  tagline: 'More human than human.',
  status: 'Released',
  release_date: '2017-10-04',
  backdrop_path: '/backdrop-100.jpg',
  runtime: 164,
  genres: [{ name: 'Science Fiction' }, { name: 'Drama' }],
  spoken_languages: [{ english_name: 'English', name: 'English' }],
  production_countries: [{ name: 'United States of America' }],
  production_companies: [{ name: 'Signal Pictures' }],
  credits: {
    cast: [
      { name: 'Ana Ray', character: 'K', profile_path: '/ana.jpg' },
      { name: 'Ben Ford', character: 'Deckard', profile_path: null },
    ],
    crew: [
      { name: 'Denis Vale', job: 'Director', profile_path: '/denis.jpg' },
      { name: 'Hamp Green', job: 'Screenplay' },
      { name: 'Grip Person', job: 'Key Grip' },
    ],
  },
  release_dates: {
    results: [{ iso_3166_1: 'PT', release_dates: [{ certification: 'M/14' }] }],
  },
  recommendations: {
    results: [
      { id: 101, media_type: 'movie', title: 'Owned Neighbour', backdrop_path: '/b101.jpg' },
      { id: 100, media_type: 'movie', title: 'Blade Signal' },
      { id: 102, media_type: 'movie', title: 'Requested Neighbour' },
      { id: 103, media_type: 'movie', title: 'Fresh Neighbour', release_date: '2024-01-01' },
      { id: 104, media_type: 'movie', title: 'Adult Neighbour' },
      { id: 101, media_type: 'tv', name: 'Kind Twin' },
      { id: 105, media_type: 'movie', title: 'Explicit', adult: true },
      { id: 101, media_type: 'movie', title: 'Owned Neighbour' },
    ],
  },
}

const series200 = {
  id: 200,
  name: 'Castle Lines',
  original_name: 'Castle Lines',
  original_language: 'en',
  overview: 'An author teams up with a detective.',
  status: 'Ended',
  first_air_date: '2009-03-09',
  last_air_date: '2016-05-16',
  episode_run_time: [43],
  number_of_seasons: 8,
  number_of_episodes: 173,
  genres: [{ name: 'Crime' }],
  created_by: [{ name: 'Andrew Marlowe', profile_path: '/am.jpg' }],
  networks: [{ name: 'Network Seven' }],
  credits: { cast: [{ name: 'Nate Fill', character: 'Rick', profile_path: '/nf.jpg' }] },
  content_ratings: { results: [{ iso_3166_1: 'PT', rating: '12' }] },
  recommendations: { results: [{ id: 201, media_type: 'tv', name: 'Other Series' }] },
}

const season = (number: number) => ({
  season_number: number,
  episodes: [1, 2, 3].map((episode) => ({
    episode_number: episode,
    name: `Provider ${number}x${episode}`,
    overview: `Provider overview ${number}x${episode}`,
    still_path: `/still-${number}-${episode}.jpg`,
    runtime: 42 + episode,
  })),
})

async function fixture(t: TestContext, options: { token?: boolean } = {}) {
  const replies = new Map<string, Reply>([
    ['movie/100', { body: movie100 }],
    ['movie/300', { body: { ...movie100, id: 300, title: 'Linked Film', recommendations: {} } }],
    ['movie/301', { body: { ...movie100, id: 301, title: 'External Film', recommendations: {} } }],
    ['tv/200', { body: series200 }],
    ['tv/210', { body: { ...series200, id: 210, name: 'Attached Series' } }],
    ['tv/210/season/1', { body: season(1) }],
    ['tv/210/season/2', { body: season(2) }],
    ['tv/200/season/1', { body: season(1) }],
  ])
  const calls: string[] = []
  let active = 0
  let peak = 0
  const provider = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x')
    const path = url.pathname.replace(/^\/3\//, '')
    calls.push(`${path}?${url.searchParams.get('append_to_response') ?? ''}`)
    active++
    peak = Math.max(peak, active)
    const reply = replies.get(path) ?? { status: 404, body: { status_message: 'missing' } }
    if (reply.delay) await new Promise((resume) => setTimeout(resume, reply.delay))
    active--
    res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(reply.body))
  })
  await new Promise<void>((resume) => provider.listen(0, '127.0.0.1', resume))
  const base = join(homedir(), '.cache', 'agent-tmp')
  mkdirSync(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lantern-presentation-test-'))
  const media = join(root, 'media')
  mkdirSync(media)
  const store = new Store(join(root, 'lantern.sqlite'), {
    libraries: [{ id: 'fixture', name: 'Fixture', kind: 'mixed', path: media }],
    playbackCacheRoot: join(root, 'vod-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
    ...(options.token === false ? {} : { metadataToken: 'fixture-token' }),
    metadataBaseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/3/`,
  })
  t.after(async () => {
    store.close()
    provider.close()
    await rm(root, { recursive: true, force: true })
  })
  ensureLibrarySchema(store)
  const account = await createAccount(store, 'presentation', 'presentation-password', 'Owner')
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
  const title = (titleId: string, kind: 'movie' | 'series', age: number | null, external = '{}') =>
    store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating,external_ids,overview) VALUES (?,?,?,2017,?,?,?)',
      titleId,
      titleId,
      kind,
      age,
      external,
      'Discovered in your media library. Metadata and age classification can be added by the administrator.',
    )
  const file = (titleId: string, episodeId: string | null = null) => {
    const path = join(media, `${titleId}-${n++}.mp4`)
    writeFileSync(path, 'fixture')
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source,library_id,present) VALUES (?,?,?,?,'video/mp4',60,'library','fixture',1)",
      `${titleId}-file-${n}`,
      titleId,
      episodeId,
      path,
    )
  }
  const link = (titleId: string, kind: 'movie' | 'series', providerId: number) =>
    store.run(
      'INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES (?,?,?,?)',
      titleId,
      providerId,
      kind,
      '{}',
    )
  const episodes = (titleId: string, count: number) => {
    for (let e = 1; e <= count; e++) {
      store.run(
        'INSERT INTO episodes VALUES (?,?,1,?,?)',
        `${titleId}-e${e}`,
        titleId,
        e,
        `Native episode ${e}`,
      )
      file(titleId, `${titleId}-e${e}`)
    }
  }
  store.transaction(() => {
    title('blade-signal', 'movie', 12)
    file('blade-signal')
    title('owned-neighbour', 'movie', 12)
    file('owned-neighbour')
    title('requested-neighbour', 'movie', 12)
    link('requested-neighbour', 'movie', 102)
    store.run(
      "INSERT INTO interests (id,profile_id,title_id) VALUES ('interest-1',?,'requested-neighbour')",
      owner,
    )
    title('adult-neighbour', 'movie', 18)
    file('adult-neighbour')
    link('adult-neighbour', 'movie', 104)
    title('mystery-film', 'movie', 12)
    file('mystery-film')
    title('twice-reviewed', 'movie', 12)
    file('twice-reviewed')
    title('linked-film', 'movie', 12)
    file('linked-film')
    link('linked-film', 'movie', 300)
    title('external-film', 'movie', 12, '{"tmdb":301}')
    file('external-film')
    title('castle-native', 'series', 12)
    episodes('castle-native', 3)
    title('attached-series', 'series', 12)
    episodes('attached-series', 3)
    link('attached-series', 'series', 210)
  })
  ensureMetadataSourcesSchema(store)
  const provenance = (item: string, titleId: string, kind: string, providerId: number) =>
    store.run(
      `INSERT INTO metadata_source_identities (source,server_id,item_id,kind,provider,provider_id,title_id,review_id,change_id,actor_id,at)
       VALUES ('jellyfin','server-1',?,?,'tmdb',?,?,'review-1','change-1',?,1)`,
      item,
      kind,
      providerId,
      titleId,
      owner,
    )
  provenance('item-blade', 'blade-signal', 'movie', 100)
  provenance('item-owned', 'owned-neighbour', 'movie', 101)
  provenance('item-castle', 'castle-native', 'series', 200)
  provenance('item-twice-a', 'twice-reviewed', 'movie', 400)
  provenance('item-twice-b', 'twice-reviewed', 'movie', 401)
  ensureAttachmentSchema(store)
  store.run(
    "INSERT INTO metadata_attachments (title_id,provider_id,change_id,actor_id,at) VALUES ('attached-series',210,'attach-1',?,1)",
    owner,
  )
  for (const [providerEpisode, episodeId] of [
    [1, 'attached-series-e2'],
    [2, null],
  ] as const)
    store.run(
      `INSERT INTO metadata_attachment_episodes (title_id,provider_season,provider_episode,provider_name,episode_id,change_id)
       VALUES ('attached-series',2,?,?,?,'attach-1')`,
      providerEpisode,
      `Provider 2x${providerEpisode}`,
      episodeId,
    )
  const request = async (path: string, profile = owner) => {
    if (profile !== owner) await selectProfile(store, device, profile)
    try {
      return await handleRequest(
        store,
        new Request(`http://lantern.local/api/${path}`, {
          headers: { Cookie: `lantern_device=${raw}`, 'X-Lantern-Profile': profile },
        }),
      )
    } finally {
      if (profile !== owner) await selectProfile(store, device, owner)
    }
  }
  const get = async <T>(path: string, profile = owner) => {
    const response = await request(path, profile)
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()) as T
  }
  const snapshot = () => {
    const hash = createHash('sha256')
    for (const { name } of store.all(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ))
      hash.update(
        `${name}\n${JSON.stringify(store.all(`SELECT * FROM "${name}"`).map((row) => ({ ...row })))}\n`,
      )
    return hash.digest('hex')
  }
  return { store, get, request, owner, device, replies, calls, snapshot, peak: () => peak }
}

test('the rich presentation reads a reviewed Jellyfin identity that the title record leaves without metadata', async (t) => {
  const f = await fixture(t)
  const native = await f.get<Title>('titles/blade-signal')
  assert.equal(native.metadata, null)
  const presentation = await f.get<TitlePresentation>('titles/blade-signal/presentation')
  assert.equal(presentation.state, 'ready')
  assert.deepEqual(presentation.identity, {
    provider: 'tmdb',
    kind: 'movie',
    providerId: 100,
    source: 'reviewed',
  })
  assert.deepEqual(presentation.facts, {
    overview: 'A replicant hunter follows a signal across a drowned city.',
    tagline: 'More human than human.',
    genres: ['Science Fiction', 'Drama'],
    released: '2017-10-04',
    lastAired: '',
    runtime: 164,
    seasons: null,
    episodes: null,
    status: 'Released',
    originalName: 'Blade Signal',
    originalLanguage: 'en',
    languages: ['English'],
    countries: ['United States of America'],
    studios: ['Signal Pictures'],
    networks: [],
    certification: 'M/14',
    certificationCountry: 'PT',
    backdrop: 'https://image.tmdb.org/t/p/w1280/backdrop-100.jpg',
  })
  assert.deepEqual(presentation.cast, [
    { name: 'Ana Ray', role: 'K', image: 'https://image.tmdb.org/t/p/w185/ana.jpg' },
    { name: 'Ben Ford', role: 'Deckard', image: '' },
  ])
  assert.deepEqual(presentation.crew, [
    { name: 'Denis Vale', role: 'Director', image: 'https://image.tmdb.org/t/p/w185/denis.jpg' },
    { name: 'Hamp Green', role: 'Writer', image: '' },
  ])
  assert.deepEqual(
    presentation.related.map((item) => [
      item.kind,
      item.providerId,
      item.titleId,
      item.library,
      item.requested,
    ]),
    [
      ['movie', 101, 'owned-neighbour', 'complete', false],
      ['movie', 102, 'requested-neighbour', 'none', true],
      ['movie', 103, null, null, false],
      ['movie', 104, 'adult-neighbour', 'complete', false],
      ['series', 101, null, 'none', false],
    ],
  )
  assert.equal(presentation.related[0].backdrop, 'https://image.tmdb.org/t/p/w780/b101.jpg')
  assert.deepEqual(f.calls, ['movie/100?credits,recommendations,release_dates'])
  const after = await f.get<Title>('titles/blade-signal')
  assert.deepEqual(
    { name: after.name, overview: after.overview, genres: after.genres, metadata: after.metadata },
    { name: native.name, overview: native.overview, genres: native.genres, metadata: null },
  )
})

test('explicit links and external ids are used; unknown or ambiguous identities never call the provider', async (t) => {
  const f = await fixture(t)
  const linked = await f.get<TitlePresentation>('titles/linked-film/presentation')
  assert.deepEqual(
    [linked.state, linked.identity?.source, linked.identity?.providerId],
    ['ready', 'linked', 300],
  )
  const external = await f.get<TitlePresentation>('titles/external-film/presentation')
  assert.deepEqual(
    [external.state, external.identity?.source, external.identity?.providerId],
    ['ready', 'linked', 301],
  )
  const before = f.calls.length
  for (const titleId of ['mystery-film', 'twice-reviewed'])
    assert.deepEqual(await f.get<TitlePresentation>(`titles/${titleId}/presentation`), {
      state: 'unidentified',
      identity: null,
      message: '',
      facts: null,
      cast: [],
      crew: [],
      related: [],
    })
  assert.equal(f.calls.length, before)
})

test('reading presentations and seasons writes nothing', async (t) => {
  const f = await fixture(t)
  await f.get<Title>('titles/blade-signal')
  const before = f.snapshot()
  await f.get<TitlePresentation>('titles/blade-signal/presentation')
  await f.get<TitlePresentation>('titles/castle-native/presentation')
  await f.get<SeasonPresentation>('titles/castle-native/presentation/seasons/1')
  await f.get<SeasonPresentation>('titles/attached-series/presentation/seasons/1')
  await f.get<TitlePresentation>('titles/blade-signal/presentation', 'young')
  assert.equal(f.snapshot(), before)
})

test('restricted profiles see only visible library matches and never external or hidden titles', async (t) => {
  const f = await fixture(t)
  const young = await f.get<TitlePresentation>('titles/blade-signal/presentation', 'young')
  assert.deepEqual(
    young.related.map((item) => [item.providerId, item.titleId, item.library, item.requested]),
    [
      [101, 'owned-neighbour', 'complete', false],
      [102, 'requested-neighbour', 'none', false],
    ],
  )
  const hidden = await f.request('titles/adult-neighbour/presentation', 'young')
  assert.equal(hidden.status, 404)
})

test('series episodes get provider stills only through a reviewed attachment of the same identity', async (t) => {
  const f = await fixture(t)
  const castle = await f.get<TitlePresentation>('titles/castle-native/presentation')
  assert.deepEqual(
    [castle.state, castle.identity?.source, castle.facts?.seasons],
    ['ready', 'reviewed', 8],
  )
  assert.deepEqual(castle.crew, [
    { name: 'Andrew Marlowe', role: 'Creator', image: 'https://image.tmdb.org/t/p/w185/am.jpg' },
  ])
  assert.deepEqual(castle.facts?.networks, ['Network Seven'])
  const before = f.calls.length
  assert.deepEqual(await f.get<SeasonPresentation>('titles/castle-native/presentation/seasons/1'), {
    state: 'unmapped',
    episodes: [],
  })
  assert.equal(f.calls.length, before)
  assert.deepEqual(
    await f.get<SeasonPresentation>('titles/attached-series/presentation/seasons/1'),
    {
      state: 'ready',
      episodes: [
        {
          episodeId: 'attached-series-e2',
          name: 'Provider 2x1',
          overview: 'Provider overview 2x1',
          still: 'https://image.tmdb.org/t/p/w500/still-2-1.jpg',
          runtime: 43,
        },
      ],
    },
  )
  assert.deepEqual(f.calls.slice(before), ['tv/210/season/2?'])
  f.store.run("UPDATE title_metadata SET provider_id=211 WHERE title_id='attached-series'")
  const mismatched = f.calls.length
  assert.deepEqual(
    await f.get<SeasonPresentation>('titles/attached-series/presentation/seasons/1'),
    { state: 'unmapped', episodes: [] },
  )
  assert.equal(f.calls.length, mismatched)
  const film = await f.request('titles/blade-signal/presentation/seasons/1')
  assert.equal(film.status, 404)
})

test('provider failures are contained, paused briefly and never block the native title', async (t) => {
  const f = await fixture(t)
  f.replies.set('movie/100', { status: 500, body: {} })
  const failed = await f.get<TitlePresentation>('titles/blade-signal/presentation')
  assert.deepEqual(
    [failed.state, failed.identity?.providerId, failed.related, failed.cast],
    ['unavailable', 100, [], []],
  )
  assert.match(failed.message, /unavailable right now/)
  const calls = f.calls.length
  f.replies.set('movie/100', { body: movie100 })
  assert.equal(
    (await f.get<TitlePresentation>('titles/blade-signal/presentation')).state,
    'unavailable',
  )
  assert.equal(f.calls.length, calls)
  assert.equal((await f.get<Title>('titles/blade-signal')).id, 'blade-signal')
})

test('without a provider token the presentation is honestly unavailable', async (t) => {
  const f = await fixture(t, { token: false })
  const result = await f.get<TitlePresentation>('titles/blade-signal/presentation')
  assert.deepEqual(
    [result.state, result.identity?.providerId, result.message],
    ['unavailable', 100, 'The metadata provider is not configured.'],
  )
  assert.deepEqual(f.calls, [])
})

test('a reply is dropped when the identity or the active profile changes while the provider answers', async (t) => {
  const f = await fixture(t)
  f.replies.set('movie/100', { body: movie100, delay: 150 })
  const pending = f.get<TitlePresentation>('titles/blade-signal/presentation')
  await new Promise((resume) => setTimeout(resume, 40))
  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('blade-signal',999,'movie','{}')",
  )
  const changed = await pending
  assert.deepEqual(
    [changed.state, changed.identity?.providerId, changed.related, changed.cast],
    ['unavailable', 999, [], []],
  )
  f.store.run("DELETE FROM title_metadata WHERE title_id='blade-signal'")
  f.replies.set('movie/300', { body: { ...movie100, id: 300 }, delay: 150 })
  const switching = f.request('titles/linked-film/presentation')
  await new Promise((resume) => setTimeout(resume, 40))
  await selectProfile(f.store, f.device, 'young')
  assert.equal((await switching).status, 409)
})

test('provider reads for presentations are limited to four at a time', async (t) => {
  const f = await fixture(t)
  const ids = [100, 300, 301, 200, 210]
  for (const providerId of ids) {
    const key = providerId >= 200 && providerId < 300 ? `tv/${providerId}` : `movie/${providerId}`
    f.replies.set(key, { ...f.replies.get(key)!, delay: 120 })
  }
  const results = await Promise.all(
    ['blade-signal', 'linked-film', 'external-film', 'castle-native', 'attached-series'].map(
      (titleId) => f.get<TitlePresentation>(`titles/${titleId}/presentation`),
    ),
  )
  assert.deepEqual(
    results.map((result) => result.state),
    ['ready', 'ready', 'ready', 'ready', 'ready'],
  )
  assert.equal(f.peak(), 4)
})

test('failed replies are rechecked too, and only a still-valid request pauses the provider', async (t) => {
  const f = await fixture(t)
  f.replies.set('movie/100', { status: 500, body: {}, delay: 150 })
  const pending = f.get<TitlePresentation>('titles/blade-signal/presentation')
  await new Promise((resume) => setTimeout(resume, 40))
  f.store.run(
    "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('blade-signal',999,'movie','{}')",
  )
  const changed = await pending
  assert.deepEqual([changed.state, changed.identity?.providerId], ['unavailable', 999])
  f.store.run("DELETE FROM title_metadata WHERE title_id='blade-signal'")
  f.replies.set('movie/100', { body: movie100 })
  assert.equal((await f.get<TitlePresentation>('titles/blade-signal/presentation')).state, 'ready')

  f.replies.set('movie/300', { status: 500, body: {}, delay: 150 })
  const switching = f.request('titles/linked-film/presentation')
  await new Promise((resume) => setTimeout(resume, 40))
  await selectProfile(f.store, f.device, 'young')
  assert.equal((await switching).status, 409)
  await selectProfile(f.store, f.device, f.owner)
  f.replies.set('movie/300', {
    body: { ...movie100, id: 300, title: 'Linked Film', recommendations: {} },
  })
  assert.equal((await f.get<TitlePresentation>('titles/linked-film/presentation')).state, 'ready')

  f.replies.set('tv/210/season/2', { status: 500, body: {}, delay: 150 })
  const season = f.request('titles/attached-series/presentation/seasons/1')
  await new Promise((resume) => setTimeout(resume, 40))
  f.store.run("UPDATE titles SET age_rating=18 WHERE id='attached-series'")
  await selectProfile(f.store, f.device, 'young')
  assert.equal((await season).status, 409)
  await selectProfile(f.store, f.device, f.owner)
})

test('requests queued behind a failing provider read honour the pause it set', async (t) => {
  const f = await fixture(t)
  f.replies.set('movie/100', { status: 500, body: {}, delay: 120 })
  const results = await Promise.all(
    Array.from({ length: 8 }, () => f.get<TitlePresentation>('titles/blade-signal/presentation')),
  )
  assert.deepEqual(
    results.map((result) => result.state),
    Array.from({ length: 8 }, () => 'unavailable'),
  )
  assert.equal(f.calls.filter((call) => call.startsWith('movie/100?')).length, 1)
})
