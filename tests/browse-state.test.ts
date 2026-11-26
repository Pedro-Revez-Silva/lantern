import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  armPlace,
  followReplacedEntry,
  historyEntry,
  browseSearch,
  browseState,
  catalogueRequestPath,
  discoverScope,
  forgetPlaces,
  placeFor,
  rememberPlace,
  safeOriginHref,
  secondaryFilterCount,
  takePlace,
  validateBrowseSearch,
  validateTitleSearch,
  withoutSecondaryFilters,
} from '../src/lib/browse.ts'

function previousRequestPath(
  input: {
    q?: string
    kind?: string
    available?: boolean
    genre?: string
    favorite?: boolean
    watched?: string
    sort?: string
    year?: string
    sourceLibrary?: string
    offset?: number
  },
  libraryOnly: boolean,
) {
  const params = new URLSearchParams({
    q: input.q ?? '',
    kind: input.kind ?? 'all',
    available: String(input.available ?? false),
    genre: input.genre ?? '',
    liked: String(input.favorite ?? false),
    watched: input.watched ?? 'all',
    sort: input.sort ?? 'newest',
    year: input.year ?? '',
    library: String(libraryOnly),
    sourceLibrary: input.sourceLibrary ?? '',
  })
  return `catalogue/page?${params}&offset=${input.offset ?? 0}&limit=48`
}

test('browse search keeps only valid, non-default values', () => {
  assert.deepEqual(validateBrowseSearch({}), {})
  assert.deepEqual(
    validateBrowseSearch({
      q: 'harbour',
      kind: 'series',
      genre: 'Drama',
      year: '2010',
      source: 'films',
      available: 'true',
      favorite: true,
      watched: 'progress',
      sort: 'name',
      page: '3',
    }),
    {
      q: 'harbour',
      kind: 'series',
      genre: 'Drama',
      year: 2010,
      source: 'films',
      available: true,
      favorite: true,
      watched: 'progress',
      sort: 'name',
      page: 3,
    },
  )
  assert.deepEqual(
    validateBrowseSearch({
      q: '',
      kind: 'all',
      watched: 'all',
      sort: 'newest',
      page: 1,
      available: 'yes',
      favorite: false,
    }),
    {},
  )
  assert.deepEqual(
    validateBrowseSearch({
      kind: 'person',
      watched: 'later',
      sort: 'random',
      page: '0',
      year: '20x0',
      genre: { toString: () => 'Drama' },
      source: ['films'],
      extra: 'kept?',
    }),
    {},
  )
  assert.deepEqual(validateBrowseSearch({ page: 20834, year: 0 }), { page: 20834 })
  assert.deepEqual(validateBrowseSearch({ page: 20835, year: 10000 }), {})
  assert.equal(validateBrowseSearch({ q: 'x'.repeat(500) }).q!.length, 200)
  assert.equal(validateBrowseSearch({ genre: 'g'.repeat(500) }).genre!.length, 120)
})

test('browse state round-trips through the URL form without defaults', () => {
  const state = browseState(validateBrowseSearch({ q: 'a', kind: 'movie', year: 1999, page: 2 }))
  assert.deepEqual(state, {
    q: 'a',
    kind: 'movie',
    genre: '',
    year: 1999,
    source: '',
    available: false,
    favorite: false,
    watched: 'all',
    sort: 'newest',
    page: 2,
  })
  assert.deepEqual(browseSearch(state), { q: 'a', kind: 'movie', year: 1999, page: 2 })
  assert.deepEqual(browseSearch(browseState({})), {})
})

test('catalogue requests are identical to the previous browse requests', () => {
  const cases = [
    [{}, true],
    [{}, false],
    [{ q: 'title-00', kind: 'movie' }, true],
    [{ kind: 'series', page: 3 }, true],
    [
      {
        q: 'dawn & dusk',
        kind: 'series',
        genre: 'Science fiction',
        year: 2010,
        source: 'tv',
        available: true,
        favorite: true,
        watched: 'unwatched',
        sort: 'oldest',
        page: 2,
      },
      false,
    ],
  ] as const
  for (const [search, libraryOnly] of cases) {
    const state = browseState(validateBrowseSearch(search))
    assert.equal(
      catalogueRequestPath(state, libraryOnly ? 'library' : 'search'),
      previousRequestPath(
        {
          ...state,
          year: state.year == null ? '' : String(state.year),
          sourceLibrary: state.source,
          offset: (state.page - 1) * 48,
        },
        libraryOnly,
      ).replace('library=false', 'library=any'),
    )
  }
})

test('default Discover asks only for titles missing from the library, before paging', () => {
  for (const q of [undefined, '', '   ', '\t ']) {
    const state = browseState(validateBrowseSearch({ q, kind: 'series', genre: 'Drama', page: 3 }))
    assert.equal(discoverScope(state), 'missing')
    assert.equal(
      catalogueRequestPath(state, discoverScope(state)),
      'catalogue/page?q=&kind=series&available=false&genre=Drama&liked=false&watched=all&sort=newest&year=&library=missing&sourceLibrary=&offset=96&limit=48',
    )
  }
  const searching = browseState(validateBrowseSearch({ q: ' dawn ', kind: 'movie' }))
  assert.equal(discoverScope(searching), 'search')
  assert.equal(
    catalogueRequestPath(searching, discoverScope(searching)),
    previousRequestPath(
      { ...searching, year: '', sourceLibrary: '', kind: 'movie' },
      false,
    ).replace('library=false', 'library=any'),
  )
})

test('clearing secondary filters keeps search, type and sort', () => {
  const state = browseState(
    validateBrowseSearch({
      q: 'x',
      kind: 'movie',
      sort: 'name',
      genre: 'Drama',
      year: 2001,
      source: 's',
      available: true,
      favorite: true,
      watched: 'watched',
      page: 4,
    }),
  )
  assert.equal(secondaryFilterCount(state), 6)
  const cleared = withoutSecondaryFilters(state)
  assert.equal(secondaryFilterCount(cleared), 0)
  assert.deepEqual(browseSearch(cleared), { q: 'x', kind: 'movie', sort: 'name' })
})

test('a remembered place follows only a replacement of its own history entry', () => {
  forgetPlaces()
  const place = {
    href: '/browse?kind=movie',
    titleId: 't1',
    occurrence: 0,
    scrollY: 10,
    historyIndex: 3,
    historyKey: 'origin',
  }
  rememberPlace('p', 'browse', place)
  followReplacedEntry('p', 'browse', 'other', { href: '/browse', historyKey: 'branch' })
  followReplacedEntry('p', 'browse', null, { href: '/browse', historyKey: 'branch' })
  followReplacedEntry('q', 'browse', 'origin', { href: '/browse', historyKey: 'branch' })
  assert.deepEqual(placeFor('p', 'browse'), place)
  followReplacedEntry('p', 'browse', 'origin', {
    href: 'https://evil.example/browse?x',
    historyKey: 'r1',
  })
  assert.deepEqual(placeFor('p', 'browse'), { ...place, href: '/browse', historyKey: 'r1' })
  followReplacedEntry('p', 'browse', 'r1', { href: '/browse?kind=movie', historyKey: 'r2' })
  assert.equal(takePlace('p', 'browse', '/browse?kind=movie', 'origin'), null)
  assert.equal(takePlace('p', 'browse', '/browse?kind=movie', 'r2')!.titleId, 't1')
  forgetPlaces()
})

test('title origins accept only known in-app origins', () => {
  assert.deepEqual(validateTitleSearch({ from: 'browse' }), { from: 'browse' })
  assert.deepEqual(validateTitleSearch({ from: 'list' }), { from: 'list' })
  for (const from of ['https://evil.example', '//evil.example', '/browse', 'admin', 1, null])
    assert.deepEqual(validateTitleSearch({ from }), {})
  assert.equal(safeOriginHref('browse', '/browse?kind=movie&page=2'), '/browse?kind=movie&page=2')
  for (const href of [
    'https://evil.example/browse',
    '//evil.example/browse',
    '/discover?q=x',
    '/browse/../library',
    'javascript:alert(1)',
    '',
    null,
  ])
    assert.equal(safeOriginHref('browse', href), '/browse')
  assert.equal(safeOriginHref('home', '/?x=1'), '/?x=1')
})

test('remembered places are scoped to a profile, match one href and stay bounded', () => {
  forgetPlaces()
  rememberPlace('profile-a', 'browse', {
    href: '/browse?kind=movie',
    titleId: 't1',
    occurrence: 0,
    scrollY: 300,
    historyIndex: 2,
    historyKey: 'k2',
  })
  assert.equal(placeFor('profile-b', 'browse'), null)
  assert.equal(takePlace('profile-b', 'browse', '/browse?kind=movie', 'k2'), null)
  assert.equal(takePlace('profile-a', 'browse', '/browse', 'k2'), null)
  assert.equal(takePlace('profile-a', 'browse', '/browse?kind=movie', 'other-entry'), null)
  assert.equal(takePlace('profile-a', 'browse', '/browse?kind=movie', null), null)
  assert.deepEqual(takePlace('profile-a', 'browse', '/browse?kind=movie', 'k2'), {
    href: '/browse?kind=movie',
    titleId: 't1',
    occurrence: 0,
    scrollY: 300,
    historyIndex: 2,
    historyKey: 'k2',
  })
  assert.equal(takePlace('profile-a', 'browse', '/browse?kind=movie', 'k2'), null)
  assert.equal(placeFor('profile-a', 'browse')!.titleId, 't1')
  armPlace('profile-a', 'browse', 'other-title')
  assert.equal(takePlace('profile-a', 'browse', '/browse?kind=movie', 'k2'), null)
  armPlace('profile-a', 'browse', 't1')
  assert.equal(takePlace('profile-a', 'browse', '/browse?kind=movie', 'k2')!.titleId, 't1')
  rememberPlace('profile-a', 'home', {
    href: '/',
    titleId: 'c',
    occurrence: 1,
    scrollY: 700,
    historyIndex: 1,
    historyKey: 'k1',
  })
  assert.equal(takePlace('profile-a', 'home', '/title/c?from=home', 'k1'), null)
  assert.equal(takePlace('profile-a', 'home', 'https://evil.example/', 'k1'), null)
  assert.equal(takePlace('profile-a', 'home', '/', 'k1')!.titleId, 'c')
  rememberPlace('profile-a', 'browse', {
    href: 'https://evil.example/browse',
    titleId: 't2',
    occurrence: 0,
    scrollY: 0,
    historyIndex: null,
    historyKey: null,
  })
  assert.equal(placeFor('profile-a', 'browse')!.href, '/browse')
  for (let i = 0; i < 100; i++)
    rememberPlace(`profile-${i}`, 'home', {
      href: '/',
      titleId: 't',
      occurrence: 0,
      scrollY: i,
      historyIndex: i,
      historyKey: null,
    })
  assert.equal(placeFor('profile-a', 'browse'), null)
  assert.equal(placeFor('profile-75', 'home'), null)
  assert.equal(placeFor('profile-76', 'home')!.scrollY, 76)
  assert.equal(placeFor('profile-99', 'home')!.scrollY, 99)
  forgetPlaces()
  assert.deepEqual(historyEntry({ __TSR_index: 3, __TSR_key: 'abc', key: 'old' }), {
    index: 3,
    key: 'abc',
  })
  assert.deepEqual(historyEntry({ key: 'legacy' }), { index: null, key: 'legacy' })
  for (const state of [null, undefined, {}, { __TSR_index: '3', __TSR_key: '' }])
    assert.deepEqual(historyEntry(state), { index: null, key: null })
})
