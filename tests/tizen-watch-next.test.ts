// Samsung/Tizen Watch next: Continue watching, Next episodes and Ready
// requests from the server feed, driven through the packaged TvApp over
// happy-dom, the production HTTP handler and real SQLite (see
// tests/helpers/tizen-watch-next.ts). Only the DOM, the fetch transport and
// remote keys are simulated. Failures compare only strings, IDs and small
// rows, never DOM nodes, windows, the app or the store.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHOOSE_ON_DETAILS,
  continueCaption,
  exactEpisode,
  nextCaption,
  readyCaption,
  savedAt,
  watchNext,
} from '../clients/tizen/watch-next.ts'
import { feed } from '../src/server/domain.ts'
import type { Title } from '../src/lib/types.ts'
import {
  deferred,
  tvHarness,
  untouched,
  watchNextFixture,
  type Fixture,
} from './helpers/tizen-watch-next.ts'

const ids = (titles: Title[]) => titles.map((title) => title.id)
const serverLists = (f: Fixture, profile: string) => {
  const data = feed(f.store, f.profile(profile))
  return { continuing: ids(data.continuing), nextUp: ids(data.nextUp), ready: ids(data.ready) }
}

const series = (overrides: Partial<Title> = {}) =>
  ({
    id: 'show',
    name: 'Show',
    kind: 'series',
    year: 2020,
    duration: 0,
    position: 0,
    playEpisodeId: 'e2',
    requestEpisodeId: 'e1',
    seasons: [{ number: 1, name: 'Season 1', episodeCount: 2, loaded: true }],
    episodes: [
      {
        id: 'e1',
        name: 'Pilot',
        season: 1,
        number: 1,
        fileId: 'f1',
        duration: 1800,
        position: 0,
        completed: true,
        subtitles: [],
      },
      {
        id: 'e2',
        name: 'Second',
        season: 1,
        number: 2,
        fileId: 'f2',
        duration: 1800,
        position: 90,
        completed: false,
        subtitles: [],
      },
    ],
    ...overrides,
  }) as Title

test('Watch next helpers keep server lists, dedup ready requests and never guess an episode', () => {
  assert.equal(watchNext(null), null)
  assert.equal(watchNext({}), null)
  assert.equal(watchNext({ continuing: [], nextUp: [] }), null, 'a missing list is unreadable')
  assert.equal(watchNext({ continuing: [], nextUp: [], ready: {} }), null)
  assert.equal(
    watchNext({ continuing: [{ id: 'x', name: 'X' }], nextUp: [], ready: [] }),
    null,
    'one unreadable entry makes the reply unreadable, never a shorter list',
  )
  const a = series({ id: 'a' }),
    b = series({ id: 'b' }),
    c = series({ id: 'c' }),
    d = series({ id: 'd' })
  const lists = watchNext({ continuing: [b, a], nextUp: [c], ready: [d, a, c] })!
  assert.deepEqual(ids(lists.continuing), ['b', 'a'], 'server order')
  assert.deepEqual(ids(lists.nextUp), ['c'])
  assert.deepEqual(ids(lists.ready), ['d'], 'ready leaves out continuing and next titles')
  assert.deepEqual(ids(watchNext({ continuing: [], nextUp: [], ready: [] })!.ready), [])

  assert.equal(exactEpisode(series(), 'e2')?.id, 'e2')
  assert.equal(exactEpisode(series(), null), undefined)
  assert.equal(exactEpisode(series(), 'missing'), undefined)
  const fileless = series()
  fileless.episodes[1] = { ...fileless.episodes[1], fileId: null }
  assert.equal(exactEpisode(fileless, 'e2'), undefined, 'an episode without a file is not offered')
  assert.equal(
    exactEpisode({ ...series(), kind: 'movie' } as Title, 'e2'),
    undefined,
    'films have no episodes',
  )

  assert.equal(savedAt(754, 3000), 'saved at 12:34 of 50:00')
  assert.equal(savedAt(3754, 0), 'saved at 1:02:34')
  assert.equal(savedAt(0, 100), 'saved position on details')
  assert.equal(savedAt(Number.NaN, 100), 'saved position on details')
  assert.equal(
    continueCaption(series()),
    'Season 1 · Episode 2 · Second · Resume · saved at 1:30 of 30:00',
  )
  assert.equal(
    continueCaption(series({ playEpisodeId: null })),
    `2020 · Series · ${CHOOSE_ON_DETAILS}`,
  )
  assert.equal(
    nextCaption(series()),
    'Next: Season 1 · Episode 2 · Second · saved at 1:30 of 30:00',
  )
  assert.equal(
    nextCaption(series({ playEpisodeId: 'gone' })),
    `2020 · Series · ${CHOOSE_ON_DETAILS}`,
  )
  assert.equal(readyCaption(series()), 'Request ready · Season 1 · Episode 1 · Pilot')
  assert.equal(
    readyCaption(series({ requestEpisodeId: null })),
    `2020 · Series · Request ready · ${CHOOSE_ON_DETAILS}`,
  )
  const film = { ...series(), kind: 'movie', year: 2019, position: 61, duration: 0 } as Title
  assert.equal(continueCaption(film), '2019 · Film · Resume · saved at 1:01')
  assert.equal(readyCaption(film), '2019 · Film · Request ready')
})

test('Samsung Watch next shows server sections, exact episodes and deduped ready requests, read-only by remote', async (t) => {
  const f = await watchNextFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)

  // Loading state, then a failed load with Retry and Back.
  const gate = deferred()
  ui.control.hold = (path) => (path === '/api/feed' ? gate.promise : undefined)
  ui.button('Watch next')
  await ui.wait(() => /Loading Watch next…/.test(ui.text()), 'loading')
  assert.equal(ui.h1(), 'Watch next.')
  assert.deepEqual(ui.headings(), [])
  gate.reject(new Error('Network unavailable.'))
  await ui.wait(() => !!ui.find('Retry'), 'load failure')
  assert.equal(ui.message(), 'Network unavailable.')
  assert.match(ui.text(), /Lantern could not load Watch next\./)
  assert.doesNotMatch(ui.text(), /Nothing to pick up/, 'a failure is not an empty list')
  assert.deepEqual(ui.headings(), [])
  assert.ok(ui.find('Back'))
  assert.equal(ui.focusedText(), 'Retry')
  ui.control.hold = null
  ui.ok()
  await ui.wait(ui.loaded, 'retried load')
  assert.equal(ui.message(), '')
  const load = ui.requests('feed').at(-1)!
  assert.equal(load.profile, 'viewer', 'the feed request names the profile that asked')
  assert.equal(load.status, 200)

  // The server's lists, order and episode choices, with ready deduplicated.
  const server = serverLists(f, 'viewer')
  assert.deepEqual(server.continuing, ['drama', 'film'])
  assert.deepEqual(server.nextUp, ['saga'])
  assert.ok(server.ready.includes('film') && server.ready.includes('saga'), 'the server lists both')
  const shownReady = server.ready.filter((id) => id !== 'film' && id !== 'saga')
  assert.deepEqual(shownReady.slice().sort(), ['harbour', 'orchard'])
  assert.deepEqual(ui.headings(), ['Continue watching', 'Next episodes', 'Ready requests'])
  assert.deepEqual(ui.gridLabels(), [
    'Continue watching for Viewer',
    'Next episodes for Viewer',
    'Ready requests for Viewer',
  ])
  assert.deepEqual(ui.section('Continue watching'), [
    'Night Shift | Season 1 · Episode 1 · Dark one · Resume · saved at 10:00 of 25:00',
    'Lighthouse | 2026 · Film · Resume · saved at 5:00 of 20:00',
  ])
  assert.deepEqual(ui.section('Next episodes'), ['Saga | Next: Season 1 · Episode 2 · Two'])
  const readyCaptions: Record<string, string> = {
    harbour: 'Harbour | 2023 · Film · Request ready',
    // The server's request episode is the first unwatched known one: Specials.
    orchard: 'Orchard | Request ready · Specials · Episode 1 · Bonus',
  }
  assert.deepEqual(
    ui.section('Ready requests'),
    shownReady.map((id) => readyCaptions[id]),
    'server order, without titles listed above',
  )
  const data = feed(f.store, f.profile('viewer'))
  assert.equal(data.continuing[0].playEpisodeId, 'd1')
  assert.equal(data.nextUp[0].playEpisodeId, 's1e2')
  assert.equal(data.ready.find((title) => title.id === 'orchard')?.requestEpisodeId, 'o0')
  assert.match(ui.text(), /Saved positions are where playback last reported, not time watched\./)
  assert.match(ui.text(), /audio and subtitle languages are not checked here\./)
  assert.match(ui.text(), /nothing plays from this page\./)

  // Remote: focus starts on the first card and moves through every section.
  assert.match(ui.focusedText(), /^Night Shift/)
  const name = () => ui.focused()?.querySelector('strong')?.textContent ?? ui.focusedText()
  const order = [name()]
  for (let i = 0; i < 5; i++) {
    ui.down()
    order.push(name())
  }
  assert.deepEqual(order, [
    'Night Shift',
    'Lighthouse',
    'Saga',
    ...shownReady.map((id) => (id === 'harbour' ? 'Harbour' : 'Orchard')),
    'Reload Watch next',
  ])
  // Up returns to Saga's card; OK opens its ordinary details without playing.
  for (let i = 0; i < 3; i++) ui.up()
  assert.match(ui.focusedText(), /^Saga/)
  ui.ok()
  await ui.wait(() => ui.h1() === 'Saga' && !!ui.find('Back to library'), 'Saga details')
  assert.ok(ui.find('Play'), 'details offer the ordinary Play action')
  assert.equal(ui.requests('titles/saga').length, 1)
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.', 'library after details')
  // Back from Watch next itself returns to the library too.
  await ui.openWatchNext()
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.', 'library after Watch next')

  assert.deepEqual(ui.writes(), [], 'browsing wrote nothing')
  assert.deepEqual(ui.playback(), [], 'browsing never started or reported playback')
  assert.equal(
    untouched(f.store),
    before,
    'progress, sessions, files, requests and lists unchanged',
  )
})

test('Samsung Watch next reloads to reflect new progress and finished requests', async (t) => {
  const f = await watchNextFixture(t)
  const ui = await tvHarness(t, f)
  await ui.openWatchNext()
  assert.equal(ui.section('Continue watching').length, 2)
  // Elsewhere: Lighthouse and Harbour finish, Saga's next episode is started.
  f.store.run(
    "UPDATE progress SET position=1200,completed=1 WHERE profile_id='viewer' AND item_id='film'",
  )
  f.store.run(
    "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed,activity_order) VALUES ('viewer','harbour','harbour',3600,3600,1,55),('viewer','s1e2','saga',200,1310,0,60)",
  )
  const loads = ui.requests('feed').length
  ui.button('Reload Watch next')
  await ui.wait(() => ui.requests('feed').length === loads + 1 && ui.loaded(), 'reloaded')
  await ui.wait(() => ui.section('Continue watching')[0]?.startsWith('Saga'), 'new progress')
  const server = serverLists(f, 'viewer')
  assert.deepEqual(server.continuing, ['saga', 'drama'])
  assert.deepEqual(server.nextUp, [])
  assert.ok(!server.ready.includes('film') && !server.ready.includes('harbour'))
  assert.deepEqual(ui.section('Continue watching'), [
    'Saga | Season 1 · Episode 2 · Two · Resume · saved at 3:20 of 21:50',
    'Night Shift | Season 1 · Episode 1 · Dark one · Resume · saved at 10:00 of 25:00',
  ])
  assert.deepEqual(ui.headings(), ['Continue watching', 'Next episodes', 'Ready requests'])
  assert.match(ui.text(), /No next episodes waiting\./)
  assert.deepEqual(ui.section('Next episodes'), [])
  assert.deepEqual(ui.section('Ready requests'), [
    'Orchard | Request ready · Specials · Episode 1 · Bonus',
  ])
  assert.deepEqual(ui.writes(), [])
})

test('Samsung Watch next keeps empty, failed, unreadable and episode-less replies distinct', async (t) => {
  const f = await watchNextFixture(t)
  const ui = await tvHarness(t, f, 'Household')
  // An empty server feed is a truthful empty state with a usable Reload.
  await ui.openWatchNext()
  assert.deepEqual(serverLists(f, f.owner.id), { continuing: [], nextUp: [], ready: [] })
  assert.match(ui.text(), /Nothing to pick up for Household right now\./)
  assert.deepEqual(ui.headings(), [])
  assert.equal(ui.focusedText(), 'Reload Watch next')
  assert.equal(ui.requests('feed').at(-1)!.profile, f.owner.id)

  // A server error: its message, Retry and Back; never the empty state.
  ui.control.replace = (path) =>
    path === '/api/feed'
      ? Response.json({ error: 'Feed unavailable.' }, { status: 500 })
      : undefined
  ui.ok()
  await ui.wait(() => !!ui.find('Retry'), 'server error')
  assert.equal(ui.message(), 'Feed unavailable.')
  assert.match(ui.text(), /Lantern could not load Watch next\./)
  assert.doesNotMatch(ui.text(), /Nothing to pick up/)

  // A body that is not JSON is a failed load too.
  ui.control.replace = (path) =>
    path === '/api/feed' ? new Response('<html>', { status: 200 }) : undefined
  ui.ok()
  await ui.wait(() => !!ui.find('Retry') && ui.message() !== 'Feed unavailable.', 'unreadable body')
  assert.match(ui.text(), /Lantern could not load Watch next\./)

  // A readable body without the expected lists is unreadable, not empty.
  for (const body of [
    { continuing: [], nextUp: [] },
    { continuing: [{ id: 'film', name: 'Lighthouse' }], nextUp: [], ready: [] },
  ]) {
    ui.control.replace = (path) => (path === '/api/feed' ? Response.json(body) : undefined)
    const loads = ui.requests('feed').length
    ui.button('Retry')
    await ui.wait(
      () =>
        ui.requests('feed').length > loads &&
        /Lantern could not read Watch next\. Nothing was changed\./.test(ui.text()),
      'malformed',
    )
    assert.deepEqual(ui.headings(), [])
    assert.equal(ui.doc.querySelectorAll('.card').length, 0)
    assert.doesNotMatch(ui.text(), /Nothing to pick up/)
    assert.equal(ui.focusedText(), 'Retry')
    assert.ok(ui.find('Back'))
  }
  // Back by remote from an unreadable reply.
  ui.back()
  await ui.wait(() => ui.h1() === 'Your library.', 'library')

  // Lists whose titles name no known episode: the card says to open details.
  const viewer = feed(f.store, f.profile('viewer'))
  viewer.continuing[0] = { ...viewer.continuing[0], playEpisodeId: null }
  viewer.nextUp[0] = { ...viewer.nextUp[0], playEpisodeId: 'not-in-this-copy' }
  viewer.ready = viewer.ready.map((title) => ({ ...title, requestEpisodeId: null }))
  ui.control.replace = (path) => (path === '/api/feed' ? Response.json(viewer) : undefined)
  await ui.openWatchNext()
  assert.equal(
    ui.section('Continue watching')[0],
    `Night Shift | 2025 · Series · ${CHOOSE_ON_DETAILS}`,
  )
  assert.deepEqual(ui.section('Next episodes'), [`Saga | 2024 · Series · ${CHOOSE_ON_DETAILS}`])
  assert.ok(
    ui
      .section('Ready requests')
      .includes(`Orchard | 2022 · Series · Request ready · ${CHOOSE_ON_DETAILS}`),
  )
  ui.control.replace = null
  ui.ok()
  await ui.wait(() => ui.h1() === 'Night Shift' && !!ui.find('Back to library'), 'details')
  assert.deepEqual(ui.writes(), [])
  assert.deepEqual(ui.playback(), [])
})

test('Samsung Watch next follows each profile’s progress and age limit', async (t) => {
  const f = await watchNextFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f, 'Child')
  await ui.openWatchNext()
  assert.equal(ui.requests('feed').at(-1)!.profile, 'child')
  assert.deepEqual(serverLists(f, 'child'), {
    continuing: ['film'],
    nextUp: ['saga'],
    ready: ['harbour'],
  })
  assert.deepEqual(ui.section('Continue watching'), [
    'Lighthouse | 2026 · Film · Resume · saved at 1:40 of 20:00',
  ])
  assert.deepEqual(ui.section('Next episodes'), ['Saga | Next: Season 1 · Episode 2 · Two'])
  assert.deepEqual(ui.section('Ready requests'), ['Harbour | 2023 · Film · Request ready'])
  assert.doesNotMatch(
    ui.text(),
    /Night Shift|Orchard/,
    'no 18+ title and no other profile’s request',
  )
  assert.deepEqual(ui.gridLabels()[0], 'Continue watching for Child')

  await ui.switchProfile('Viewer')
  await ui.openWatchNext()
  assert.equal(ui.requests('feed').at(-1)!.profile, 'viewer')
  assert.equal(
    ui.section('Continue watching')[1],
    'Lighthouse | 2026 · Film · Resume · saved at 5:00 of 20:00',
  )
  assert.match(ui.section('Continue watching')[0], /^Night Shift/)
  assert.deepEqual(ui.writes(), [])
  assert.equal(untouched(f.store), before)
})

test('Samsung Watch next discards late replies after Back or a profile switch', async (t) => {
  const f = await watchNextFixture(t)
  const before = untouched(f.store)
  const ui = await tvHarness(t, f)
  const libraryShown = () => ui.h1() === 'Your library.' && !!ui.doc.querySelector('.grid .card')

  // A success that arrives after Back is dropped.
  let gate = deferred()
  ui.control.after = (path) => (path === '/api/feed' ? gate.promise : undefined)
  ui.button('Watch next')
  await ui.wait(() => /Loading Watch next…/.test(ui.text()), 'loading')
  ui.back()
  await ui.wait(libraryShown, 'library')
  gate.release()
  await ui.settle()
  assert.equal(ui.requests('feed').at(-1)!.status, 200, 'the server did answer')
  assert.equal(ui.h1(), 'Your library.')
  assert.deepEqual(ui.headings(), [])
  assert.equal(ui.message(), '')

  // A failure that arrives after Back is dropped too.
  gate = deferred()
  ui.control.after = null
  ui.control.hold = (path) => (path === '/api/feed' ? gate.promise : undefined)
  ui.button('Watch next')
  await ui.wait(() => /Loading Watch next…/.test(ui.text()), 'loading again')
  ui.back()
  await ui.wait(libraryShown, 'library again')
  gate.reject(new Error('Late network failure.'))
  await ui.settle()
  assert.equal(ui.h1(), 'Your library.')
  assert.equal(ui.message(), '')
  assert.doesNotMatch(ui.text(), /could not load Watch next/)

  // Viewer's late success after switching to Child never reaches Child's page.
  gate = deferred()
  ui.control.hold = null
  let held = 0
  ui.control.after = (path) => (path === '/api/feed' && held++ === 0 ? gate.promise : undefined)
  ui.button('Watch next')
  await ui.wait(() => /Loading Watch next…/.test(ui.text()), 'viewer loading')
  await ui.switchProfile('Child')
  await ui.openWatchNext()
  gate.release()
  await ui.settle()
  const sent = ui.requests('feed').slice(-2)
  assert.deepEqual(
    sent.map((r) => `${r.profile}:${r.status}`),
    ['viewer:200', 'child:200'],
  )
  assert.deepEqual(ui.section('Continue watching'), [
    'Lighthouse | 2026 · Film · Resume · saved at 1:40 of 20:00',
  ])
  assert.doesNotMatch(ui.text(), /Night Shift|Orchard|5:00 of 20:00/)
  assert.equal(ui.gridLabels()[0], 'Continue watching for Child')

  // Child's late failure after switching back to Viewer leaves no error behind.
  gate = deferred()
  ui.control.after = null
  ui.control.hold = (path) => (path === '/api/feed' ? gate.promise : undefined)
  ui.button('Reload Watch next')
  await ui.wait(() => /Loading Watch next…/.test(ui.text()), 'child reloading')
  await ui.switchProfile('Viewer')
  ui.control.hold = null
  await ui.openWatchNext()
  gate.reject(new Error('Child feed failed late.'))
  await ui.settle()
  assert.equal(ui.message(), '')
  assert.doesNotMatch(ui.text(), /could not load Watch next/)
  assert.match(ui.section('Continue watching')[0], /^Night Shift/)
  assert.equal(ui.gridLabels()[0], 'Continue watching for Viewer')
  assert.equal(ui.requests('feed').at(-1)!.profile, 'viewer')

  assert.deepEqual(ui.writes(), [])
  assert.deepEqual(ui.playback(), [])
  assert.equal(untouched(f.store), before)
})
