// Samsung/Tizen Library search, filters and sorting, driven through the
// packaged TvApp over happy-dom, the production HTTP handler and real SQLite
// (see tests/helpers/tizen-library.ts). Only the DOM, the fetch transport and
// remote keys are simulated. Each check asserts the outgoing catalogue query
// and, independently, the IDs and order the server returned. Failures compare
// only strings, IDs and small rows, never DOM nodes, windows, the app or the
// store.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  catalogueQuery,
  criteriaSummary,
  defaultCriteria,
  isDefault,
  parseFacets,
  parseTitles,
} from '../clients/tizen/library.ts'
import { deferred, libraryFixture, tvHarness, untouched } from './helpers/tizen-library.ts'

test('Library helpers send only changed fields, describe criteria and reject unreadable replies', () => {
  assert.equal(catalogueQuery(defaultCriteria()), 'catalogue', 'the default is the plain request')
  assert.ok(isDefault(defaultCriteria()))
  const all = {
    ...defaultCriteria(),
    q: '  Café & co/?#  ',
    kind: 'series' as const,
    available: true,
    favorite: true,
    watched: 'unwatched' as const,
    genre: 'Sci-Fi & Fantasy',
    year: '2024',
    sourceLibrary: 'films',
    sourceLibraryName: 'Film shelf',
    catalogued: true,
    sort: 'oldest' as const,
  }
  const path = catalogueQuery(all)
  assert.ok(path.startsWith('catalogue?'))
  assert.deepEqual(Object.fromEntries(new URLSearchParams(path.slice('catalogue?'.length))), {
    q: 'Café & co/?#',
    kind: 'series',
    available: 'true',
    favorite: 'true',
    watched: 'unwatched',
    genre: 'Sci-Fi & Fantasy',
    year: '2024',
    sourceLibrary: 'films',
    library: 'true',
    sort: 'oldest',
  })
  assert.ok(!path.includes(' '), 'values are URL-encoded')
  assert.equal(
    criteriaSummary(all),
    'Search “Café & co/?#” · Series only · Media on this server · Favourites only · Not marked watched · Genre: Sci-Fi & Fantasy · Released in 2024 · Media library: Film shelf · Has a catalogued file · Oldest release year first',
  )
  assert.equal(criteriaSummary(defaultCriteria()), 'Films and series · Newest release year first')
  assert.equal(catalogueQuery({ ...defaultCriteria(), sort: 'name' }), 'catalogue?sort=name')

  assert.equal(parseFacets(null), null)
  assert.equal(parseFacets({ genres: [], years: [] })?.libraries.length, 0, 'libraries optional')
  assert.equal(parseFacets({ genres: ['Drama', 3], years: [] }), null)
  assert.equal(parseFacets({ genres: ['Drama'], years: ['2024'] }), null)
  assert.equal(parseFacets({ genres: [], years: [], libraries: [{ id: 'x' }] }), null)
  assert.deepEqual(
    parseFacets({
      genres: ['Drama'],
      years: [2024],
      libraries: [
        { id: 'films', name: 'Film shelf', kind: 'movies', available: false, path: '/x' },
      ],
    }),
    {
      genres: ['Drama'],
      years: [2024],
      libraries: [{ id: 'films', name: 'Film shelf', kind: 'movies', available: false }],
    },
    'only IDs, names, kinds and online state are kept',
  )
  assert.equal(parseTitles({}), null)
  assert.equal(parseTitles([{ id: 'a', name: 'A', kind: 'movie' }]), null, 'no year')
  assert.equal(parseTitles([{ id: 'a', name: 'A', kind: 'movie', year: 2020 }, null]), null)
  assert.deepEqual(parseTitles([]), [])
})

test('Samsung Library default, search and every filter send the server fields and show its IDs in order', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  // Default: the plain request, every visible title, newest release year first.
  assert.deepEqual(
    ui.requests('catalogue').map((r) => r.path),
    ['/api/catalogue'],
  )
  assert.equal(ui.requests('catalogue')[0].profile, 'viewer')
  const everything = ['fable', 'aurora', 'beacon', 'cedar', 'ion', 'delta', 'ember', 'grove']
  assert.deepEqual(f.server('viewer'), everything)
  assert.deepEqual(ui.shown(), everything)
  assert.equal(ui.showing(), 'Films and series · Newest release year first')
  assert.match(ui.text(), /8 titles/)
  assert.ok(!ui.find('Clear search') && !ui.find('Clear filters and sort'))

  // Search uses the server's q: names and descriptions, case-insensitively.
  await ui.search('  lighthouse ')
  assert.deepEqual(ui.lastQuery(), ['q=lighthouse'])
  assert.deepEqual(f.server('viewer', { q: 'lighthouse' }), ['aurora', 'cedar'])
  assert.deepEqual(ui.shown(), ['aurora', 'cedar'])
  assert.equal(ui.showing(), 'Search “lighthouse” · Films and series · Newest release year first')
  assert.equal(ui.input().value, 'lighthouse')
  assert.equal(ui.focusedText(), 'Search', 'focus stays on Search')
  await ui.search('CEDAR')
  assert.deepEqual(ui.lastQuery(), ['q=CEDAR'])
  assert.deepEqual(ui.shown(), ['cedar'])
  await ui.search('zzz-nothing')
  assert.deepEqual(ui.shown(), [])
  assert.match(ui.text(), /No titles match this search and these filters for Viewer\./)
  assert.ok(ui.find('Clear search'))
  let count = ui.requests('catalogue').length
  ui.button('Clear search')
  await ui.loadedAfter(count)
  assert.deepEqual(ui.lastQuery(), [])
  assert.deepEqual(ui.shown(), everything)
  assert.equal(ui.input().value, '')

  // Each criterion alone, through the filters page.
  const cases: [string, string, string[], Record<string, string>, string[]][] = [
    ['Type', 'Series only', ['kind=series'], { kind: 'series' }, ['fable', 'cedar']],
    [
      'Type',
      'Films only',
      ['kind=movie'],
      { kind: 'movie' },
      ['aurora', 'beacon', 'ion', 'delta', 'ember', 'grove'],
    ],
    [
      'Availability',
      'Media on this server',
      ['available=true'],
      { available: 'true' },
      ['aurora', 'beacon', 'cedar'],
    ],
    ['Favourites', 'Favourites only', ['favorite=true'], { favorite: 'true' }, ['fable', 'beacon']],
    [
      'Viewing state',
      'Marked watched',
      ['watched=watched'],
      { watched: 'watched' },
      ['cedar', 'delta'],
    ],
    [
      'Viewing state',
      'Not marked watched',
      ['watched=unwatched'],
      { watched: 'unwatched' },
      ['fable', 'aurora', 'beacon', 'ion', 'ember', 'grove'],
    ],
    ['Viewing state', 'In progress', ['watched=progress'], { watched: 'progress' }, ['aurora']],
    ['Genre', 'Drama', ['genre=Drama'], { genre: 'Drama' }, ['aurora', 'cedar', 'ember']],
    ['Release year', '2024', ['year=2024'], { year: '2024' }, ['aurora', 'beacon']],
    [
      'Media library',
      'Film shelf',
      ['sourceLibrary=films'],
      { sourceLibrary: 'films' },
      ['aurora'],
    ],
    [
      'Media library',
      'Series shelf',
      ['sourceLibrary=shows'],
      { sourceLibrary: 'shows' },
      ['cedar'],
    ],
    [
      'Media library',
      'Archive shelf · offline right now',
      ['sourceLibrary=archive'],
      { sourceLibrary: 'archive' },
      ['ion'],
    ],
    [
      'Catalogued files',
      'Has a catalogued file',
      ['library=true'],
      { library: 'true' },
      ['aurora', 'beacon', 'cedar', 'ion', 'delta'],
    ],
    [
      'Sort',
      'Title A–Z',
      ['sort=name'],
      { sort: 'name' },
      ['aurora', 'beacon', 'cedar', 'delta', 'ember', 'fable', 'grove', 'ion'],
    ],
    [
      'Sort',
      'Oldest release year first',
      ['sort=oldest'],
      { sort: 'oldest' },
      ['grove', 'ember', 'delta', 'ion', 'cedar', 'aurora', 'beacon', 'fable'],
    ],
  ]
  for (const [criterion, option, query, filters, expected] of cases) {
    await ui.openFilters()
    await ui.choose(criterion, option)
    assert.ok(
      ui.find(`${criterion} · ${option.replace(' · offline right now', '')}`),
      `${criterion} draft shown`,
    )
    await ui.apply()
    assert.deepEqual(ui.lastQuery(), query, `${criterion} query`)
    assert.deepEqual(f.server('viewer', filters), expected, `${criterion} server order`)
    assert.deepEqual(ui.shown(), expected, `${criterion} → ${option}`)
    assert.ok(ui.find('Clear filters and sort'))
    count = ui.requests('catalogue').length
    ui.button('Clear filters and sort')
    await ui.loadedAfter(count)
    assert.deepEqual(ui.lastQuery(), [])
    assert.deepEqual(ui.shown(), everything)
  }
  // Watched states read truthfully, and newest/oldest name the release year.
  await ui.openFilters()
  const hints: [string, RegExp][] = [
    ['Viewing state', /Not marked watched includes titles you started or partly watched\./],
    ['Availability', /right now\. It does not check decoding, audio or subtitle languages\./],
    [
      'Catalogued files',
      /including files it can no longer find\. It is not the same as media on this server\./,
    ],
    ['Sort', /Newest and oldest follow the release year, not when a title was added\./],
  ]
  for (const [criterion, hint] of hints) {
    ui.button(new RegExp(`^${criterion} · `))
    await ui.wait(() => ui.h1() === `${criterion}.`)
    assert.match(ui.text(), hint)
    ui.back()
    await ui.wait(() => ui.h1() === 'Filters and sort.')
  }
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())

  assert.deepEqual(ui.writes(), [])
  assert.deepEqual(ui.sideEffects(), [])
  assert.ok(
    !ui.text().includes(f.root) && !ui.text().includes('/films'),
    'no library path on screen',
  )
  assert.equal(untouched(f.store), before)
})

test('Samsung Library combines search, filters and sort; drafts wait for Apply; Cancel and Back discard', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.search('lighthouse')
  await ui.openFilters()
  assert.match(
    ui.text(),
    /Applied now: Search “lighthouse” · Films and series · Newest release year first/,
  )
  const loads = ui.requests('catalogue').length
  await ui.choose('Type', 'Films only')
  await ui.choose('Genre', 'Drama')
  await ui.choose('Availability', 'Media on this server')
  await ui.choose('Sort', 'Title A–Z')
  assert.equal(ui.requests('catalogue').length, loads, 'drafts load nothing')
  assert.match(
    ui.text(),
    /Your choices: Search “lighthouse” · Films only · Media on this server · Genre: Drama · Title A–Z/,
  )
  // Cancel discards the draft.
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  assert.deepEqual(ui.lastQuery(), ['q=lighthouse'])
  assert.deepEqual(ui.shown(), ['aurora', 'cedar'])
  // Back by remote on the filters page also discards.
  await ui.openFilters()
  await ui.choose('Type', 'Series only')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  assert.deepEqual(ui.lastQuery(), ['q=lighthouse'])
  // Back by remote on a choice page returns to the overview with the draft kept.
  await ui.openFilters()
  await ui.choose('Type', 'Series only')
  ui.button(/^Genre · /)
  await ui.wait(() => ui.h1() === 'Genre.')
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  assert.equal(ui.focusedText(), 'Genre · Any genre', 'focus returns to the criterion')
  assert.match(ui.text(), /Your choices: Search “lighthouse” · Series only ·/)
  // Remote: Down then OK on Sort, choose by remote.
  ui.get(/^Sort · /).focus()
  ui.ok()
  await ui.wait(() => ui.h1() === 'Sort.')
  assert.equal(ui.focusedText(), 'Newest release year first · Selected')
  ui.down()
  assert.equal(ui.focusedText(), 'Oldest release year first')
  ui.ok()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  assert.equal(ui.focusedText(), 'Sort · Oldest release year first')
  await ui.apply()
  assert.deepEqual(ui.lastQuery(), ['kind=series', 'q=lighthouse', 'sort=oldest'])
  assert.deepEqual(f.server('viewer', { q: 'lighthouse', kind: 'series', sort: 'oldest' }), [
    'cedar',
  ])
  assert.deepEqual(ui.shown(), ['cedar'])
  // A full combination.
  await ui.openFilters()
  await ui.choose('Type', 'Films only')
  await ui.choose('Genre', 'Drama')
  await ui.choose('Availability', 'Media on this server')
  await ui.choose('Media library', 'Film shelf')
  await ui.choose('Viewing state', 'In progress')
  await ui.choose('Release year', '2024')
  await ui.choose('Catalogued files', 'Has a catalogued file')
  await ui.choose('Sort', 'Title A–Z')
  await ui.apply()
  const combined = {
    q: 'lighthouse',
    kind: 'movie',
    available: 'true',
    watched: 'progress',
    genre: 'Drama',
    year: '2024',
    sourceLibrary: 'films',
    library: 'true',
    sort: 'name',
  }
  assert.deepEqual(
    ui.lastQuery(),
    Object.entries(combined)
      .map(([k, v]) => `${k}=${v}`)
      .sort(),
  )
  assert.deepEqual(f.server('viewer', combined), ['aurora'])
  assert.deepEqual(ui.shown(), ['aurora'])
  assert.equal(
    ui.showing(),
    'Search “lighthouse” · Films only · Media on this server · In progress · Genre: Drama · Released in 2024 · Media library: Film shelf · Has a catalogued file · Title A–Z',
  )
  // Reset on the filters page is a draft too; Apply sends it.
  await ui.openFilters()
  ui.button('Reset choices to defaults')
  await ui.wait(() =>
    /Your choices: Search “lighthouse” · Films and series · Newest release year first/.test(
      ui.text(),
    ),
  )
  await ui.apply()
  assert.deepEqual(ui.lastQuery(), ['q=lighthouse'])
  assert.deepEqual(ui.shown(), ['aurora', 'cedar'])
  // Clear filters keeps the search; Clear search keeps the filters.
  await ui.openFilters()
  await ui.choose('Type', 'Films only')
  await ui.apply()
  let count = ui.requests('catalogue').length
  ui.button('Clear search')
  await ui.loadedAfter(count)
  assert.deepEqual(ui.lastQuery(), ['kind=movie'])
  assert.deepEqual(ui.shown(), ['aurora', 'beacon', 'ion', 'delta', 'ember', 'grove'])
  await ui.search('lighthouse')
  assert.deepEqual(ui.lastQuery(), ['kind=movie', 'q=lighthouse'])
  count = ui.requests('catalogue').length
  ui.button('Clear filters and sort')
  await ui.loadedAfter(count)
  assert.deepEqual(ui.lastQuery(), ['q=lighthouse'])
  assert.deepEqual(ui.writes(), [])
  assert.deepEqual(ui.sideEffects(), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung Library keeps applied criteria across title details, and resets them for a new profile visit', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openFilters()
  await ui.choose('Type', 'Films only')
  await ui.apply()
  await ui.search('lighthouse')
  assert.deepEqual(ui.shown(), ['aurora'])
  // A card opens the normal details: nothing plays, saves or requests.
  ui.get('Aurora2024 · Resume').click()
  await ui.wait(() => ui.h1() === 'Aurora' && !!ui.find('Back to library'), 'details')
  assert.ok(ui.find('Resume'))
  ui.button('Back to library')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  assert.deepEqual(ui.lastQuery(), ['kind=movie', 'q=lighthouse'])
  assert.deepEqual(ui.shown(), ['aurora'])
  assert.equal(ui.input().value, 'lighthouse')
  // Back by remote from details keeps them as well.
  ui.get('Aurora2024 · Resume').click()
  await ui.wait(() => ui.h1() === 'Aurora')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  assert.deepEqual(ui.lastQuery(), ['kind=movie', 'q=lighthouse'])
  // The menu Library button keeps them too.
  let count = ui.requests('catalogue').length
  ui.button('Library')
  await ui.loadedAfter(count)
  assert.deepEqual(ui.lastQuery(), ['kind=movie', 'q=lighthouse'])
  // Unfiltered details still work from another page.
  ui.button('Watch next')
  await ui.wait(() => ui.h1() === 'Watch next.')
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  assert.deepEqual(ui.lastQuery(), ['kind=movie', 'q=lighthouse'])
  // Choosing a profile again, even the same one, starts from the default Library.
  await ui.switchProfile('Viewer')
  assert.deepEqual(ui.lastQuery(), [])
  assert.equal(ui.input().value, '')
  assert.equal(ui.shown().length, 8)
  await ui.search('lighthouse')
  await ui.switchProfile('Child')
  assert.deepEqual(ui.lastQuery(), [])
  assert.equal(ui.requests('catalogue').at(-1)!.profile, 'child')
  // Disconnect and pair again: still the default.
  await ui.search('cedar')
  count = ui.requests('catalogue').length
  ui.button('Disconnect TV')
  await ui.wait(() => ui.h1() === 'Connect your TV' && /expires in five minutes/.test(ui.text()))
  const { approvePairing } = await import('../src/server/tv-devices.ts')
  const { active } = await import('../src/server/domain.ts')
  await approvePairing(
    f.store,
    f.device,
    active(f.store, f.device),
    f.store.one('SELECT code FROM tv_pairing ORDER BY rowid DESC')!.code,
    'public-tv-library-fixture',
  )
  await ui.chooseProfile('Viewer')
  assert.ok(ui.requests('catalogue').length > count)
  assert.deepEqual(ui.lastQuery(), [])
  assert.equal(ui.input().value, '')
  assert.deepEqual(
    ui.writes().filter((w) => w !== 'POST /api/tv-devices/disconnect'),
    [],
  )
  assert.deepEqual(ui.sideEffects(), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung Library follows each profile’s age limit for titles, genres, years and media libraries', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f, 'Child')
  const visible = ['fable', 'aurora', 'cedar', 'ion', 'delta']
  assert.deepEqual(f.server('child'), visible)
  assert.deepEqual(ui.shown(), visible)
  await ui.openFilters()
  assert.equal(ui.requests('catalogue/facets').at(-1)!.profile, 'child')
  ui.button(/^Genre · /)
  await ui.wait(() => ui.h1() === 'Genre.')
  assert.deepEqual(ui.options(), [
    'Any genre · Selected',
    'Animation',
    'Comedy',
    'Documentary',
    'Drama',
  ])
  ui.button('Back to filters')
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  ui.button(/^Release year · /)
  await ui.wait(() => ui.h1() === 'Release year.')
  assert.deepEqual(ui.options(), ['Any year · Selected', '2026', '2024', '2022', '2021', '2020'])
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  ui.button(/^Media library · /)
  await ui.wait(() => ui.h1() === 'Media library.')
  assert.deepEqual(ui.options(), [
    'All libraries · Selected',
    'Film shelf',
    'Series shelf',
    'Archive shelf · offline right now',
  ])
  assert.doesNotMatch(ui.text(), /Late shelf|Thriller|Horror|2018|2019/)
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  await ui.choose('Favourites', 'Favourites only')
  await ui.apply()
  assert.deepEqual(ui.lastQuery(), ['favorite=true'])
  assert.deepEqual(f.server('child', { favorite: 'true' }), ['delta'])
  assert.deepEqual(ui.shown(), ['delta'], 'the child’s own favourites')
  // A hidden library and genre return nothing for the child, even when asked directly.
  assert.deepEqual(f.server('child', { sourceLibrary: 'late' }), [])
  assert.deepEqual(f.server('child', { genre: 'Thriller' }), [])
  // Viewer sees the adult library and the viewer’s own favourites.
  await ui.switchProfile('Viewer')
  await ui.openFilters()
  assert.equal(ui.requests('catalogue/facets').at(-1)!.profile, 'viewer')
  ui.button(/^Media library · /)
  await ui.wait(() => ui.h1() === 'Media library.')
  assert.deepEqual(ui.options(), [
    'All libraries · Selected',
    'Film shelf',
    'Late shelf',
    'Series shelf',
    'Archive shelf · offline right now',
  ])
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  await ui.choose('Favourites', 'Favourites only')
  await ui.apply()
  assert.deepEqual(ui.shown(), ['fable', 'beacon'])
  assert.deepEqual(ui.writes(), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung Library keeps a selection the facets no longer list, and never broadens it silently', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openFilters()
  await ui.choose('Genre', 'Thriller')
  await ui.choose('Media library', 'Late shelf')
  await ui.apply()
  assert.deepEqual(ui.lastQuery(), ['genre=Thriller', 'sourceLibrary=late'])
  assert.deepEqual(ui.shown(), ['beacon'])
  // The facets stop listing them (another client changed the server).
  const facets = { genres: ['Drama'], years: [2024], libraries: [] }
  ui.control.replace = (path) =>
    path === '/api/catalogue/facets' ? Response.json(facets) : undefined
  await ui.openFilters()
  assert.match(ui.text(), /Genre · Thriller · no longer listed/)
  assert.match(ui.text(), /Media library · Late shelf · no longer listed/)
  assert.match(
    ui.text(),
    /Some choices are no longer listed for Viewer\. They still apply until you change them\./,
  )
  ui.button(/^Genre · /)
  await ui.wait(() => ui.h1() === 'Genre.')
  assert.deepEqual(ui.options(), ['Any genre', 'Thriller · no longer listed · Selected', 'Drama'])
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  ui.button(/^Media library · /)
  await ui.wait(() => ui.h1() === 'Media library.')
  assert.deepEqual(ui.options(), ['All libraries', 'Late shelf · no longer listed · Selected'])
  assert.match(ui.text(), /No media libraries are listed for Viewer\./)
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  // Applying unchanged still sends the restriction.
  await ui.apply()
  assert.deepEqual(ui.lastQuery(), ['genre=Thriller', 'sourceLibrary=late'])
  assert.deepEqual(ui.shown(), ['beacon'])
  // Only an explicit change clears it.
  await ui.openFilters()
  await ui.choose('Genre', 'Any genre')
  await ui.choose('Media library', 'All libraries')
  await ui.apply()
  assert.deepEqual(ui.lastQuery(), [])
  ui.control.replace = null
  // A library removed from the server: its query fails and says so; criteria stay.
  await ui.openFilters()
  await ui.choose('Media library', 'Film shelf')
  await ui.apply()
  assert.deepEqual(ui.shown(), ['aurora'])
  const configured = f.store.options.libraries as { id: string; name: string; path: string }[]
  f.store.options.libraries = configured.filter((l) => l.id !== 'films')
  const count = ui.requests('catalogue').length
  ui.button('Library')
  await ui.loadedAfter(count)
  assert.equal(ui.requests('catalogue').at(-1)!.status, 404)
  assert.deepEqual(ui.lastQuery(), ['sourceLibrary=films'])
  assert.match(ui.text(), /Lantern could not load the library\. Your search and filters are kept\./)
  assert.equal(ui.message(), 'Unknown library.')
  assert.deepEqual(ui.shown(), [])
  assert.doesNotMatch(ui.text(), /No titles/)
  assert.equal(
    ui.showing(),
    'Films and series · Media library: Film shelf · Newest release year first',
  )
  await ui.openFilters()
  assert.match(ui.text(), /Media library · Film shelf · no longer listed/)
  assert.deepEqual(ui.writes(), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung Library keeps loading, failed, unreadable and empty distinct, with Retry', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  await ui.openFilters()
  await ui.choose('Type', 'Series only')
  // Loading.
  const gate = deferred()
  ui.control.hold = (path) => (path === '/api/catalogue' ? gate.promise : undefined)
  ui.button('Apply filters')
  await ui.wait(() => /Loading library…/.test(ui.text()), 'loading')
  assert.deepEqual(ui.shown(), [])
  assert.doesNotMatch(ui.text(), /No titles/)
  assert.equal(ui.showing(), 'Series only · Newest release year first')
  gate.release()
  ui.control.hold = null
  await ui.wait(() => ui.settledLibrary() && ui.shown().length === 2)
  // A network failure.
  ui.control.hold = (path) =>
    path === '/api/catalogue' ? Promise.reject(new Error('Network down')) : undefined
  let count = ui.requests('catalogue').length
  await ui.search('cedar')
  assert.equal(ui.requests('catalogue').length, count + 1)
  assert.match(ui.text(), /Lantern could not load the library\. Your search and filters are kept\./)
  assert.equal(ui.message(), 'Network down')
  assert.deepEqual(ui.shown(), [])
  assert.doesNotMatch(ui.text(), /No titles/)
  assert.equal(ui.focusedText(), 'Retry')
  ui.control.hold = null
  // Retry repeats the same criteria.
  count = ui.requests('catalogue').length
  ui.ok()
  await ui.loadedAfter(count)
  assert.deepEqual(ui.lastQuery(), ['kind=series', 'q=cedar'])
  assert.deepEqual(ui.shown(), ['cedar'])
  assert.equal(ui.message(), '')
  // A server error.
  ui.control.replace = (path) =>
    path === '/api/catalogue'
      ? Response.json({ error: 'Lantern is busy.' }, { status: 503 })
      : undefined
  count = ui.requests('catalogue').length
  ui.button('Library')
  await ui.loadedAfter(count)
  assert.equal(ui.message(), 'Lantern is busy.')
  assert.match(ui.text(), /could not load the library/)
  // Unreadable replies are never a shorter or empty list.
  for (const body of [{}, [{ id: 'cedar' }], [null], 'cedar']) {
    ui.control.replace = (path) => (path === '/api/catalogue' ? Response.json(body) : undefined)
    count = ui.requests('catalogue').length
    ui.button('Retry')
    await ui.loadedAfter(count)
    assert.match(
      ui.text(),
      /Lantern could not read the library reply\. Your search and filters are kept\./,
    )
    assert.deepEqual(ui.shown(), [])
    assert.doesNotMatch(ui.text(), /No titles/)
    assert.equal(ui.focusedText(), 'Retry')
  }
  ui.control.replace = null
  count = ui.requests('catalogue').length
  ui.button('Retry')
  await ui.loadedAfter(count)
  assert.deepEqual(ui.shown(), ['cedar'])
  // A true empty result is labelled as no matches.
  await ui.search('nothing-here')
  assert.match(ui.text(), /No titles match this search and these filters for Viewer\./)
  assert.equal(ui.focusedText(), 'Search')

  // Facets: loading, failure and unreadable keep other choices usable.
  const facetsGate = deferred()
  ui.control.hold = (path) => (path === '/api/catalogue/facets' ? facetsGate.promise : undefined)
  ui.button('Filters and sort')
  await ui.wait(() => /Loading genres, release years and media libraries…/.test(ui.text()))
  ui.button(/^Genre · /)
  await ui.wait(() => ui.h1() === 'Genre.')
  assert.deepEqual(ui.options(), ['Any genre · Selected'])
  facetsGate.release()
  ui.control.hold = null
  await ui.wait(() => ui.options().length === 7, 'facets arrive on the open choice page')
  assert.equal(ui.focusedText(), 'Any genre · Selected', 'focus kept when facets arrive')
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  ui.control.replace = (path) =>
    path === '/api/catalogue/facets'
      ? Response.json({ error: 'Facets unavailable.' }, { status: 500 })
      : undefined
  ui.button('Filters and sort')
  await ui.wait(() => /could not load genres, release years and media libraries/.test(ui.text()))
  assert.equal(ui.message(), 'Facets unavailable.')
  await ui.choose('Type', 'Films only')
  ui.control.replace = (path) =>
    path === '/api/catalogue/facets' ? Response.json({ genres: 'Drama' }) : undefined
  count = ui.requests('catalogue/facets').length
  ui.button('Retry loading choices')
  await ui.wait(
    () =>
      ui.requests('catalogue/facets').length > count &&
      /could not read genres, release years and media libraries/.test(ui.text()),
  )
  assert.match(ui.text(), /Your choices: Search “nothing-here” · Films only/, 'draft kept')
  ui.control.replace = null
  ui.button('Retry loading choices')
  await ui.wait(() => !/genres, release years and media libraries/.test(ui.text()))
  ui.button(/^Genre · /)
  await ui.wait(() => ui.h1() === 'Genre.')
  assert.equal(ui.options().length, 7)
  ui.back()
  await ui.wait(() => ui.h1() === 'Filters and sort.')
  ui.button('Cancel')
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  assert.deepEqual(ui.writes(), [])
  assert.deepEqual(ui.sideEffects(), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung Library drops late replies and rejections after Back, a newer search or a profile switch', async (t) => {
  const f = await libraryFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)

  // One Search press sends one request; pressing again while busy sends none.
  let gate = deferred()
  ui.control.after = (path) => (path === '/api/catalogue' ? gate.promise : undefined)
  let count = ui.requests('catalogue').length
  ui.type('lighthouse')
  ui.button('Search')
  await ui.wait(() => /Loading library…/.test(ui.text()))
  ui.get('Search').click()
  ui.get('Search').click()
  await ui.settle()
  assert.equal(ui.requests('catalogue').length, count + 1)
  gate.release()
  await ui.wait(() => ui.settledLibrary())
  assert.deepEqual(ui.shown(), ['aurora', 'cedar'])
  ui.control.after = null

  // A newer search wins over a slower older one.
  const slow = deferred()
  let held = 0
  ui.control.after = (path) =>
    path === '/api/catalogue' && held++ === 0 ? slow.promise : undefined
  count = ui.requests('catalogue').length
  ui.button('Clear search')
  await ui.wait(() => ui.requests('catalogue').length === count + 1)
  await ui.search('cedar')
  assert.deepEqual(ui.shown(), ['cedar'])
  slow.release()
  await ui.settle()
  assert.equal(ui.requests('catalogue')[count].status, 200, 'the older load was answered')
  assert.deepEqual(ui.shown(), ['cedar'], 'the late older reply is dropped')
  assert.equal(ui.showing(), 'Search “cedar” · Films and series · Newest release year first')
  ui.control.after = null

  // A success after Back to another page is dropped.
  gate = deferred()
  ui.control.after = (path) => (path === '/api/catalogue' ? gate.promise : undefined)
  await ui.openFilters()
  await ui.choose('Type', 'Films only')
  ui.button('Apply filters')
  await ui.wait(() => /Loading library…/.test(ui.text()))
  ui.button('Watch next')
  await ui.wait(() => ui.h1() === 'Watch next.' && !!ui.find('Reload Watch next'))
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Watch next.')
  assert.equal(ui.doc.querySelectorAll('.library-results').length, 0)
  ui.control.after = null

  // A rejection after leaving is dropped too: no message on the new page.
  gate = deferred()
  ui.control.hold = (path) => (path === '/api/catalogue' ? gate.promise : undefined)
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.' && /Loading library…/.test(ui.text()))
  ui.button('Recommendations')
  await ui.wait(() => ui.h1() === 'Recommendations.' && !!ui.find('Reload recommendations'))
  gate.reject(new Error('Late network failure'))
  await ui.settle()
  assert.equal(ui.message(), '')
  assert.doesNotMatch(ui.text(), /could not load the library/)
  ui.control.hold = null

  // Facets that arrive after Back are dropped.
  gate = deferred()
  ui.control.after = (path) => (path === '/api/catalogue/facets' ? gate.promise : undefined)
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  ui.button('Filters and sort')
  await ui.wait(() => /Loading genres/.test(ui.text()))
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.' && ui.settledLibrary())
  gate.release()
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.doesNotMatch(ui.text(), /Genre ·/)
  ui.control.after = null

  // Viewer’s late success and late rejection never reach the Child.
  gate = deferred()
  ui.control.after = (path) => (path === '/api/catalogue' ? gate.promise : undefined)
  count = ui.requests('catalogue').length
  ui.button('Library')
  await ui.wait(() => ui.requests('catalogue').length > count && /Loading library…/.test(ui.text()))
  ui.control.after = null
  await ui.switchProfile('Child')
  assert.deepEqual(ui.shown(), ['fable', 'aurora', 'cedar', 'ion', 'delta'])
  gate.release()
  await ui.settle()
  assert.deepEqual(ui.shown(), ['fable', 'aurora', 'cedar', 'ion', 'delta'])
  assert.doesNotMatch(ui.text(), /Beacon|Grove|Ember/)
  gate = deferred()
  ui.control.hold = (path) => (path === '/api/catalogue' ? gate.promise : undefined)
  ui.type('aurora')
  ui.button('Search')
  await ui.wait(() => /Loading library…/.test(ui.text()))
  ui.control.hold = null
  ui.button(/^Switch profile · /)
  await ui.wait(() => ui.h1() === 'Who’s watching?')
  gate.reject(new Error('Late child failure'))
  await ui.settle()
  assert.equal(ui.message(), '')
  await ui.chooseProfile('Viewer')
  assert.deepEqual(ui.lastQuery(), [])
  assert.equal(ui.shown().length, 8)
  assert.equal(ui.message(), '')
  assert.deepEqual(ui.writes(), [])
  assert.deepEqual(ui.sideEffects(), [])
  assert.equal(untouched(f.store), before)
})
