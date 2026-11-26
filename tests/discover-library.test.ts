import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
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
import type { CataloguePage, Discovery, Title } from '../src/lib/types.ts'

type ProviderRow = { id: number; media_type: 'movie' | 'tv'; title?: string; name?: string }

const providerRows: ProviderRow[] = [
  { id: 101, media_type: 'movie', title: 'Linked Film' },
  { id: 102, media_type: 'movie', title: 'External Film' },
  { id: 103, media_type: 'movie', title: 'Offline Film' },
  { id: 201, media_type: 'tv', name: 'Partial Series' },
  { id: 104, media_type: 'movie', title: 'Catalogue Only' },
  { id: 105, media_type: 'movie', title: 'Requested Film' },
  { id: 106, media_type: 'movie', title: 'Remake' },
  { id: 107, media_type: 'movie', title: 'Remake' },
  { id: 101, media_type: 'tv', name: 'Linked Film' },
  { id: 108, media_type: 'movie', title: 'Adult Film' },
  { id: 109, media_type: 'movie', title: 'Doubly Linked' },
  { id: 110, media_type: 'movie', title: 'Brand New' },
  { id: 102, media_type: 'tv', name: 'External Film' },
  { id: 111, media_type: 'movie', title: 'Matched Through Jellyfin' },
  { id: 111, media_type: 'tv', name: 'Matched Through Jellyfin' },
  { id: 112, media_type: 'movie', title: 'Contradicted Provenance' },
  { id: 114, media_type: 'movie', title: 'Hidden Matched' },
]

async function fixture(t: TestContext) {
  const provider = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x')
    const path = url.pathname.replace(/^\/3\//, '')
    const q = (url.searchParams.get('query') ?? '').toLowerCase()
    const media = /^(?:trending|search)\/(all|multi|movie|tv)/.exec(path)?.[1]
    const rows = providerRows
      .filter((r) => !media || media === 'all' || media === 'multi' || r.media_type === media)
      .filter((r) => !path.startsWith('search/') || (r.title ?? r.name)!.toLowerCase().includes(q))
      .map((r) => ({
        ...r,
        release_date: '2020-01-01',
        first_air_date: '2020-01-01',
        overview: '',
        poster_path: null,
        adult: false,
      }))
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ page: 1, total_pages: 1, results: rows }))
  })
  await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r))
  const base = join(homedir(), '.cache', 'agent-tmp')
  mkdirSync(base, { recursive: true })
  const root = await mkdtemp(join(base, 'lantern-discover-test-'))
  const media = join(root, 'media')
  mkdirSync(media)
  const store = new Store(join(root, 'lantern.sqlite'), {
    libraries: [{ id: 'fixture', name: 'Fixture', kind: 'mixed', path: media }],
    playbackCacheRoot: join(root, 'vod-cache'),
    iptvCacheRoot: join(root, 'live-cache'),
    metadataToken: 'fixture-token',
    metadataBaseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/3/`,
  })
  t.after(async () => {
    store.close()
    provider.close()
    await rm(root, { recursive: true, force: true })
  })
  ensureLibrarySchema(store)
  const account = await createAccount(
    store,
    'discover-fixture',
    'discover-fixture-password',
    'Owner',
  )
  const owner = store.one('SELECT id,avatar FROM profiles WHERE account_id=?', account)!
    .id as string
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
    kind: 'movie' | 'series',
    age: number | null,
    extra: { external?: string } = {},
  ) =>
    store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,?,2020,?,?)',
      titleId,
      titleId,
      kind,
      age,
      extra.external ?? '{}',
    )
  const file = (titleId: string, episodeId: string | null = null, present = 1) => {
    const path = join(media, `${titleId}-${n++}.mp4`)
    writeFileSync(path, 'fixture')
    store.run(
      "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source,library_id,present) VALUES (?,?,?,?,'video/mp4',60,'library','fixture',?)",
      `${titleId}-file-${n}`,
      titleId,
      episodeId,
      path,
      present,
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
  store.transaction(() => {
    title('linked-film', 'movie', 12)
    file('linked-film')
    link('linked-film', 'movie', 101)
    title('external-film', 'movie', 12, { external: '{"tmdb":102}' })
    file('external-film')
    title('offline-film', 'movie', 12)
    file('offline-film', null, 0)
    link('offline-film', 'movie', 103)
    title('partial-series', 'series', 12)
    link('partial-series', 'series', 201)
    store.run(
      "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('partial-series',1,'Season 1',3,1)",
    )
    for (const e of [1, 2, 3])
      store.run(
        "INSERT INTO episodes VALUES (?,'partial-series',1,?,?)",
        `partial-series-e${e}`,
        e,
        `Episode ${e}`,
      )
    file('partial-series', 'partial-series-e1')
    title('catalogue-only', 'movie', 12)
    link('catalogue-only', 'movie', 104)
    title('requested-film', 'movie', 12)
    link('requested-film', 'movie', 105)
    store.run(
      "INSERT INTO interests (id,profile_id,title_id) VALUES ('interest-1',?,'requested-film')",
      owner,
    )
    title('remake-old', 'movie', 12)
    file('remake-old')
    link('remake-old', 'movie', 106)
    title('adult-film', 'movie', 18)
    file('adult-film')
    link('adult-film', 'movie', 108)
    title('doubly-catalogue', 'movie', 12)
    link('doubly-catalogue', 'movie', 109)
    title('doubly-library', 'movie', 12, { external: '{"tmdb":"109"}' })
    file('doubly-library')
    title('unlinked-library', 'movie', 12)
    file('unlinked-library')
    title('hidden-unlinked', 'movie', 18)
    file('hidden-unlinked')
    for (let i = 0; i < 60; i++) title(`missing-${String(i).padStart(2, '0')}`, 'movie', 12)
    title('jellyfin-matched', 'movie', 12)
    file('jellyfin-matched')
    title('explicit-wins', 'movie', 12)
    file('explicit-wins')
    link('explicit-wins', 'movie', 113)
    title('hidden-matched', 'movie', 18)
    file('hidden-matched')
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
  provenance('item-a', 'jellyfin-matched', 'movie', 111)
  provenance('item-b', 'explicit-wins', 'movie', 112)
  provenance('item-c', 'hidden-matched', 'movie', 114)
  const get = async <T>(path: string, profile = owner): Promise<T> => {
    if (profile !== owner) await selectProfile(store, device, profile)
    const response = await handleRequest(
      store,
      new Request(`http://lantern.local/api/${path}`, {
        headers: { Cookie: `lantern_device=${raw}`, 'X-Lantern-Profile': profile },
      }),
    )
    if (profile !== owner) await selectProfile(store, device, owner)
    assert.equal(response.status, 200, await response.clone().text())
    return (await response.json()) as T
  }
  return { store, get, owner }
}

const page = (library: string, offset = 0, extra = '') =>
  `catalogue/page?q=${extra}&kind=all&available=false&genre=&favorite=false&watched=all&sort=name&year=&library=${library}&sourceLibrary=&offset=${offset}&limit=48`

test('library=missing filters before paging and totals; other library values keep their meaning', async (t) => {
  const f = await fixture(t)
  const missing = await f.get<CataloguePage>(page('missing'))
  assert.equal(missing.total, 62)
  assert.equal(missing.items.length, 48)
  const second = await f.get<CataloguePage>(page('missing', 48))
  assert.equal(second.items.length, 14)
  const ids = [...missing.items, ...second.items].map((item) => item.id)
  assert.deepEqual(ids.filter((id) => !id.startsWith('missing-')).sort(), [
    'catalogue-only',
    'requested-film',
  ])
  for (const item of [...missing.items, ...second.items]) assert.equal(item.library, 'none')
  const library = await f.get<CataloguePage>(page('true'))
  assert.deepEqual(
    library.items.map((item) => item.id).sort(),
    [
      'adult-film',
      'doubly-library',
      'explicit-wins',
      'external-film',
      'hidden-matched',
      'hidden-unlinked',
      'jellyfin-matched',
      'linked-film',
      'offline-film',
      'partial-series',
      'remake-old',
      'unlinked-library',
    ].sort(),
  )
  const all = await f.get<CataloguePage>(page('false'))
  assert.equal(all.total, 75)
  const discovering = await f.get<CataloguePage>(page('any', 0, 'doubly'))
  assert.deepEqual(
    discovering.items.map((item) => [item.id, item.library]),
    [['doubly-library', 'complete']],
  )
  assert.equal((await f.get<CataloguePage>(page('any'))).total, 74)
  assert.deepEqual(
    (await f.get<CataloguePage>(page('false', 0, 'doubly'))).items.map((item) => item.id).sort(),
    ['doubly-catalogue', 'doubly-library'],
  )
  const legacy = await f.get<CataloguePage>('catalogue/page')
  assert.equal(legacy.total, 75)
  const state = Object.fromEntries(library.items.map((item) => [item.id, item.library]))
  assert.equal(state['offline-film'], 'complete')
  assert.equal(state['partial-series'], 'partial')
  assert.equal(state['linked-film'], 'complete')
  const searched = await f.get<CataloguePage>(page('missing', 0, 'film'))
  assert.deepEqual(searched.items.map((item) => item.id).sort(), ['requested-film'])
  assert.equal(searched.items[0].requested, true)
})

test('restricted profiles never see or count hidden library titles', async (t) => {
  const f = await fixture(t)
  const young = await f.get<CataloguePage>(page('missing'), 'young')
  assert.equal(young.total, 62)
  const library = await f.get<CataloguePage>(page('true'), 'young')
  assert.equal(
    library.items.some((item) => item.id === 'adult-film' || item.id === 'hidden-unlinked'),
    false,
  )
  const owner = await f.get<Discovery>('discovery?q=&kind=all&page=1&scope=missing')
  assert.equal(owner.unlinkedLibrary, 2)
  const restricted = await f.get<Discovery>('discovery?q=&kind=all&page=1&scope=missing', 'young')
  assert.equal(restricted.unlinkedLibrary, 1)
  const search = await f.get<Discovery>('discovery?q=adult&kind=all&page=1', 'young')
  assert.deepEqual(search.results, [])
  assert.deepEqual(
    (await f.get<Discovery>('discovery?q=hidden&kind=all&page=1', 'young')).results,
    [],
  )
  assert.deepEqual(
    (await f.get<Discovery>('discovery?q=hidden&kind=all&page=1')).results.map((r) => [
      r.titleId,
      r.library,
    ]),
    [['hidden-matched', 'complete']],
  )
  const ownerSearch = await f.get<Discovery>('discovery?q=adult&kind=all&page=1')
  assert.deepEqual(
    ownerSearch.results.map((r) => [r.titleId, r.library]),
    [['adult-film', 'complete']],
  )
})

test('discovery proves library presence only by exact TMDB identity of the same kind', async (t) => {
  const f = await fixture(t)
  const key = (r: Discovery['results'][number]) => `${r.kind}:${r.providerId}`
  const legacy = await f.get<Discovery>('discovery?q=&kind=all&page=1')
  assert.equal(legacy.configured, true)
  assert.equal(legacy.results.length, providerRows.length)
  const byKey = Object.fromEntries(legacy.results.map((r) => [key(r), r]))
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(byKey).map(([k, r]) => [k, [r.titleId, r.library, r.requested]]),
    ),
    {
      'movie:101': ['linked-film', 'complete', false],
      'movie:102': ['external-film', 'complete', false],
      'movie:103': ['offline-film', 'complete', false],
      'series:201': ['partial-series', 'partial', false],
      'movie:104': ['catalogue-only', 'none', false],
      'movie:105': ['requested-film', 'none', true],
      'movie:106': ['remake-old', 'complete', false],
      'movie:107': [null, null, false],
      'series:101': [null, 'none', false],
      'movie:108': ['adult-film', 'complete', false],
      'movie:109': ['doubly-library', 'complete', false],
      'movie:110': [null, null, false],
      'series:102': [null, 'none', false],
      'movie:111': ['jellyfin-matched', 'complete', false],
      'series:111': [null, 'none', false],
      'movie:112': [null, null, false],
      'movie:114': ['hidden-matched', 'complete', false],
    },
  )
  const missing = await f.get<Discovery>('discovery?q=&kind=all&page=1&scope=missing')
  assert.deepEqual(missing.results.map(key), [
    'movie:104',
    'movie:105',
    'movie:107',
    'series:101',
    'movie:110',
    'series:102',
    'series:111',
    'movie:112',
  ])
  assert.equal(missing.unlinkedLibrary, 2)
  const films = await f.get<Discovery>('discovery?q=&kind=movie&page=1&scope=missing')
  assert.deepEqual(films.results.map(key), [
    'movie:104',
    'movie:105',
    'movie:107',
    'movie:110',
    'movie:112',
  ])
  assert.equal(films.unlinkedLibrary, 2)
  const series = await f.get<Discovery>('discovery?q=&kind=series&page=1&scope=missing')
  assert.deepEqual(series.results.map(key), ['series:101', 'series:102', 'series:111'])
  assert.equal(series.unlinkedLibrary, 0)
  const title = await f.get<Title>('titles/partial-series')
  assert.equal(title.library, 'partial')
  assert.equal((await f.get<Title>('titles/offline-film')).library, 'complete')
  assert.equal((await f.get<Title>('titles/catalogue-only')).library, 'none')
})

test('one Discover card per exact identity prefers the owned, then the requested title', async (t) => {
  const f = await fixture(t)
  for (const twin of ['twin-a', 'twin-b'])
    f.store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating,external_ids) VALUES (?,?,'movie',2020,12,'{\"tmdb\":120}')",
      twin,
      twin,
    )
  const twins = async (library: string) =>
    (await f.get<CataloguePage>(page(library, 0, 'twin'))).items.map((item) => item.id)
  assert.deepEqual(await twins('any'), ['twin-a'])
  f.store.run(
    "INSERT INTO interests (id,profile_id,title_id) VALUES ('interest-twin',?,'twin-b')",
    f.owner,
  )
  assert.deepEqual(await twins('any'), ['twin-b'])
  assert.deepEqual(await twins('missing'), ['twin-b'])
  assert.deepEqual((await twins('false')).sort(), ['twin-a', 'twin-b'])
  providerRows.push({ id: 120, media_type: 'movie', title: 'Twin' })
  try {
    const found = await f.get<Discovery>('discovery?q=twin&kind=movie&page=1')
    assert.deepEqual(
      found.results.map((r) => [r.titleId, r.library, r.requested]),
      [['twin-b', 'none', true]],
    )
  } finally {
    providerRows.pop()
  }
})

test('a series is complete only when every catalogued episode and every announced season is present', async (t) => {
  const f = await fixture(t)
  const series = (titleId: string, seasons: [number, number][], episodes: number) => {
    f.store.run(
      "INSERT INTO titles (id,name,kind,year,age_rating) VALUES (?,?,'series',2020,12)",
      titleId,
      titleId,
    )
    for (const [number, count] of seasons)
      f.store.run(
        "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES (?,?,'Season',?,1)",
        titleId,
        number,
        count,
      )
    for (let e = 1; e <= episodes; e++) {
      f.store.run(
        'INSERT INTO episodes VALUES (?,?,1,?,?)',
        `${titleId}-e${e}`,
        titleId,
        e,
        `Episode ${e}`,
      )
      f.store.run(
        "INSERT INTO files (id,title_id,episode_id,path,mime,duration,source,library_id,present) VALUES (?,?,?,?,'video/mp4',60,'library','fixture',1)",
        `${titleId}-file-${e}`,
        titleId,
        `${titleId}-e${e}`,
        `/nowhere/${titleId}-${e}.mp4`,
      )
    }
  }
  series(
    'season-two-missing',
    [
      [1, 10],
      [2, 2],
    ],
    12,
  )
  series('every-season', [[1, 12]], 12)
  assert.equal((await f.get<Title>('titles/season-two-missing')).library, 'partial')
  assert.equal((await f.get<Title>('titles/every-season')).library, 'complete')
})
