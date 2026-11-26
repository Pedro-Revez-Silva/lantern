import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { TitlePage } from '../src/components/pages.tsx'
import {
  followReplacedEntry,
  forgetPlaces,
  historyEntry,
  rememberPlace,
} from '../src/lib/browse.ts'
import type { SeasonPresentation, TitlePresentation } from '../src/lib/types.ts'
import { catalogueFixture } from './helpers/catalogue-browse.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'

type Browser = Awaited<ReturnType<typeof browser>>

function Pages() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  if (!pathname.startsWith('/title/')) return <p className="origin-page">Discover page</p>
  return <TitlePage key={pathname} id={pathname.slice('/title/'.length)} />
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const film: TitlePresentation = {
  state: 'ready',
  identity: { provider: 'tmdb', kind: 'movie', providerId: 100, source: 'reviewed' },
  message: '',
  facts: {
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
    backdrop: 'https://image.tmdb.org/t/p/w1280/hero.jpg',
  },
  cast: [
    { name: 'Ana Ray', role: 'K', image: 'https://image.tmdb.org/t/p/w185/unreachable.jpg' },
    { name: 'Ben Ford', role: 'Deckard', image: '' },
  ],
  crew: [{ name: 'Denis Vale', role: 'Director', image: '' }],
  related: [
    {
      providerId: 101,
      kind: 'movie',
      name: 'Owned Neighbour',
      year: 2030,
      overview: '',
      poster: '',
      titleId: 'title-001',
      library: 'complete',
      requested: false,
    },
    {
      providerId: 102,
      kind: 'movie',
      name: 'Requested Neighbour',
      year: 2021,
      overview: '',
      poster: '',
      titleId: 'title-002',
      library: 'none',
      requested: true,
    },
    {
      providerId: 900,
      kind: 'movie',
      name: 'Fresh Neighbour',
      year: 2024,
      overview: '',
      poster: '',
      titleId: null,
      library: null,
      requested: false,
    },
  ],
}

const series: TitlePresentation = {
  ...film,
  identity: { provider: 'tmdb', kind: 'series', providerId: 200, source: 'reviewed' },
  related: [],
  crew: [{ name: 'Andrew Marlowe', role: 'Creator', image: '' }],
}

async function open(initialEntry: string, hooks: Hooks = {}) {
  forgetPlaces()
  const ctx = context()
  const f = await catalogueFixture(ctx.t)
  const b = await browser(f as never, () => <Pages />, { ...hooks, initialEntry })
  return { ctx, b, f }
}

const tabs = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('[role="tab"]')).map(
    (tab) => `${tab.textContent}${tab.getAttribute('aria-selected') === 'true' ? '*' : ''}`,
  )
const writes = (b: Browser) => b.sent.filter((r) => r.method !== 'GET')
const text = (b: Browser) => b.container.textContent ?? ''
const visiblePanel = (b: Browser) =>
  b.query<HTMLElement>('[role="tabpanel"]:not([hidden])')?.textContent ?? ''

test(
  'film details show cast, provider facts and title-based suggestions without the privacy filler',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/title/title-000', {
      before: (path) => (path === '/api/titles/title-000/presentation' ? json(film) : undefined),
    })
    try {
      await b.settle(() => !!b.query('.related-card'), 'suggestions')
      assert.doesNotMatch(text(b), /Your space stays yours|Adaptive Auto and Original/)
      assert.deepEqual(tabs(b), ['Suggested*', 'Details'])
      assert.equal(
        b.query<HTMLElement>('.title-backdrop img')?.getAttribute('src'),
        'https://image.tmdb.org/t/p/w1280/hero.jpg',
      )
      assert.deepEqual(
        Array.from(b.win.document.querySelectorAll('.related-card')).map((card) =>
          card.getAttribute('aria-label'),
        ),
        [
          'Open Owned Neighbour, film, 2030, in library',
          'Open Requested Neighbour, film, 2021, requested',
          'Open Fresh Neighbour, film, 2024, unmatched',
        ],
      )
      assert.match(
        b.query<HTMLElement>('.hero-facts')!.textContent!,
        /16\+.*2030 • (1 min|\d+m) • Science Fiction, Drama/,
      )
      const tablist = b.query<HTMLElement>('[role="tablist"]')!
      await act(async () => {
        tablist.dispatchEvent(
          new b.win.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }) as never,
        )
      })
      assert.deepEqual(tabs(b), ['Suggested', 'Details*'])
      assert.equal(b.win.document.activeElement?.id, 'title-tab-details')
      const details = visiblePanel(b)
      for (const expected of [
        'Ana Ray',
        'Deckard',
        'Directed by',
        'Denis Vale',
        '4 October 2017',
        'In Lantern',
        'AvailabilityIn your library',
        'Age classification16+',
        'From TMDB',
        'RatingPT M/14',
        'Spoken languagesEnglish',
        'StudiosSignal Pictures',
        'More human than human.',
      ])
        assert.ok(details.includes(expected), `${expected} in ${details}`)
      const photo = b.query<HTMLImageElement>('.title-people li:first-child .person-photo img')!
      assert.equal(photo.getAttribute('src'), 'https://image.tmdb.org/t/p/w185/unreachable.jpg')
      await act(async () => {
        photo.dispatchEvent(new b.win.Event('error') as never)
      })
      const failedPhoto = b.query<HTMLElement>('.title-people li:first-child .person-photo')!
      assert.deepEqual([failedPhoto.textContent, failedPhoto.querySelector('img')], ['AR', null])
      assert.deepEqual(writes(b), [])
      await act(async () => b.query<HTMLButtonElement>('[role="tab"]#title-tab-suggested')!.click())
      await act(async () =>
        b.query<HTMLButtonElement>('.related-card[data-title-id="title-001"]')!.click(),
      )
      await b.settle(
        () => b.router.state.location.pathname === '/title/title-001',
        'owned suggestion opens its native title',
      )
      assert.deepEqual(writes(b), [])
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'an unmatched suggestion uses the explicit import flow only when chosen',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/title/title-000', {
      before: (path, method) => {
        if (path === '/api/titles/title-000/presentation') return json(film)
        if (path === '/api/metadata/import' && method === 'POST') return json({ id: 'title-003' })
      },
    })
    try {
      await b.settle(() => !!b.query('.related-card'), 'suggestions')
      assert.deepEqual(writes(b), [])
      await act(async () =>
        b.query<HTMLButtonElement>('.related-card[aria-label^="Open Fresh Neighbour"]')!.click(),
      )
      await b.settle(
        () => b.router.state.location.pathname === '/title/title-003',
        'imported suggestion opened',
      )
      assert.deepEqual(
        writes(b).map((r) => [r.method, r.path, r.body]),
        [['POST', '/api/metadata/import', { kind: 'movie', providerId: 900 }]],
      )
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'series open on Episodes; provider stills appear only for reviewed episodes and others fall back',
  { timeout: 60000 },
  async () => {
    const season: SeasonPresentation = {
      state: 'ready',
      episodes: [
        {
          episodeId: 'title-020-episode-1',
          name: 'Provider name is not used',
          overview: 'Reviewed provider overview.',
          still: 'https://image.tmdb.org/t/p/w500/still.jpg',
          runtime: 44,
        },
      ],
    }
    const { ctx, b } = await open('/title/title-020', {
      before: (path) => {
        if (path === '/api/titles/title-020/presentation') return json(series)
        if (path === '/api/titles/title-020/presentation/seasons/1') return json(season)
      },
    })
    try {
      await b.settle(() => !!b.query('.episode-card img'), 'reviewed still')
      assert.deepEqual(tabs(b), ['Episodes*', 'Suggested', 'Details'])
      const cards = Array.from(b.win.document.querySelectorAll('.episode-card'))
      assert.equal(cards.length, 40)
      assert.equal(b.win.document.querySelectorAll('.episode-card img').length, 1)
      assert.equal(
        cards[1].querySelector('img')?.getAttribute('src'),
        'https://image.tmdb.org/t/p/w500/still.jpg',
      )
      assert.match(cards[1].textContent!, /^2\. Episode 2Reviewed provider overview\./)
      assert.equal(cards[0].querySelector('.episode-still-fallback')?.textContent, 'E1')
      assert.doesNotMatch(cards[0].textContent!, /Reviewed provider overview/)
      assert.ok(b.query('select[aria-label="Season"]'))
      assert.match(visiblePanel(b), /40 of 40 episodes ready to play/)
      await act(async () => b.query<HTMLButtonElement>('[role="tab"]#title-tab-details')!.click())
      assert.match(visiblePanel(b), /Created byAndrew Marlowe/)
      assert.deepEqual(writes(b), [])
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'provider trouble or a missing identity keeps the native title usable and says so briefly',
  { timeout: 60000 },
  async () => {
    for (const reply of [
      () => json({ error: 'The metadata provider could not be reached.' }, 502),
      () =>
        json({
          state: 'unidentified',
          identity: null,
          message: '',
          facts: null,
          cast: [],
          crew: [],
          related: [],
        }),
    ]) {
      const { ctx, b } = await open('/title/title-000', {
        before: (path) => (path === '/api/titles/title-000/presentation' ? reply() : undefined),
      })
      try {
        await b.settle(() => tabs(b).includes('Details*'), 'details chosen when nothing to suggest')
        assert.ok(b.query('h1'))
        assert.match(text(b), /Play/)
        assert.match(
          b.query<HTMLElement>('#title-panel-suggested')!.textContent!,
          /unavailable right now|appear once this title is matched to TMDB/,
        )
        assert.deepEqual(writes(b), [])
      } finally {
        await b.cleanup()
        await ctx.done()
      }
    }
  },
)

test('management stays collapsed and mounted below the tabs', { timeout: 60000 }, async () => {
  const { ctx, b } = await open('/title/title-020', {
    before: (path) =>
      path.startsWith('/api/titles/title-020/presentation')
        ? json(path.endsWith('presentation') ? series : { state: 'unmapped', episodes: [] })
        : undefined,
  })
  try {
    await b.settle(() => !!b.query('details.manage-title'), 'manage')
    const manage = b.query<HTMLDetailsElement>('details.manage-title')!
    assert.equal(manage.open, false)
    assert.match(manage.querySelector('summary')!.textContent!, /Manage title.*Recording rules/)
    assert.ok(manage.querySelector('.manage-title-body')!.childElementCount > 0)
    assert.equal(b.win.document.querySelectorAll('.episode-card img').length, 0)
  } finally {
    await b.cleanup()
    await ctx.done()
  }
})

test(
  'Back from a suggested title returns to the exact place the original title was opened from',
  { timeout: 60000 },
  async () => {
    const { ctx, b, f } = await open('/discover?q=signal&kind=movie', {
      before: (path) => (path.endsWith('/presentation') ? json(film) : undefined),
    })
    try {
      await b.settle(() => !!b.query('.origin-page'), 'origin page')
      const origin = historyEntry(b.router.history.location.state)
      rememberPlace(f.owner, 'discover', {
        href: b.router.state.location.href,
        titleId: 'title-000',
        occurrence: 0,
        scrollY: 0,
        historyIndex: origin.index,
        historyKey: origin.key,
      })
      await act(async () =>
        b.router.navigate({
          to: '/title/$id',
          params: { id: 'title-000' },
          search: { from: 'discover' },
        }),
      )
      await b.settle(() => !!b.query('.related-card[data-title-id="title-001"]'), 'suggestions')
      await act(async () =>
        b.query<HTMLButtonElement>('.related-card[data-title-id="title-001"]')!.click(),
      )
      await b.settle(
        () => b.router.state.location.pathname === '/title/title-001' && !!b.query('a.back-link'),
        'suggested title',
      )
      const back = b.query<HTMLAnchorElement>('a.back-link')!
      assert.equal(back.getAttribute('href'), '/discover?q=signal&kind=movie')
      await act(async () => back.click())
      await b.settle(() => !!b.query('.origin-page'), 'returned')
      assert.equal(b.router.state.location.href, '/discover?q=signal&kind=movie')
      assert.deepEqual(historyEntry(b.router.history.location.state), origin)
      assert.deepEqual(writes(b), [])
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'Back returns to the exact origin entry after repeated and long suggestion chains',
  { timeout: 120000 },
  async () => {
    const owned = (titleId: string) => ({
      providerId: Number(titleId.slice(-3)) + 500,
      kind: 'movie' as const,
      name: `Owned ${titleId}`,
      year: 2030,
      overview: '',
      poster: '',
      titleId,
      library: 'complete' as const,
      requested: false,
    })
    const { ctx, b, f } = await open('/discover?q=signal&kind=movie', {
      before: (path) => {
        const current = /^\/api\/titles\/([^/]+)\/presentation$/.exec(path)?.[1]
        if (!current) return undefined
        return json({
          ...film,
          related: ['title-000', 'title-001', 'title-002']
            .filter((titleId) => titleId !== current)
            .map(owned),
        })
      },
    })
    const follow = async (titleId: string) => {
      await b.settle(() => !!b.query(`.related-card[data-title-id="${titleId}"]`), titleId)
      await act(async () =>
        b.query<HTMLButtonElement>(`.related-card[data-title-id="${titleId}"]`)!.click(),
      )
      await b.settle(
        () => b.router.state.location.pathname === `/title/${titleId}` && !!b.query('a.back-link'),
        `opened ${titleId}`,
      )
    }
    const backToOrigin = async (origin: ReturnType<typeof historyEntry>) => {
      const back = b.query<HTMLAnchorElement>('a.back-link')!
      assert.equal(back.getAttribute('href'), '/discover?q=signal&kind=movie')
      await act(async () => back.click())
      await b.settle(() => !!b.query('.origin-page'), 'returned')
      assert.equal(b.router.state.location.href, '/discover?q=signal&kind=movie')
      assert.deepEqual(historyEntry(b.router.history.location.state), origin)
    }
    try {
      await b.settle(() => !!b.query('.origin-page'), 'origin page')
      const origin = historyEntry(b.router.history.location.state)
      const openFromOrigin = async () => {
        rememberPlace(f.owner, 'discover', {
          href: b.router.state.location.href,
          titleId: 'title-000',
          occurrence: 0,
          scrollY: 0,
          historyIndex: origin.index,
          historyKey: origin.key,
        })
        await act(async () =>
          b.router.navigate({
            to: '/title/$id',
            params: { id: 'title-000' },
            search: { from: 'discover' },
          }),
        )
      }
      await openFromOrigin()
      await follow('title-001')
      await follow('title-000')
      await act(async () => b.router.history.go(-2))
      await b.settle(
        () =>
          b.router.state.location.pathname === '/title/title-000' &&
          historyEntry(b.router.history.location.state).index === origin.index! + 1,
        'first occurrence',
      )
      await backToOrigin(origin)
      await openFromOrigin()
      for (let hop = 0; hop < 24; hop++) await follow(hop % 2 ? 'title-001' : 'title-002')
      await backToOrigin(origin)
      await openFromOrigin()
      await follow('title-001')
      await follow('title-000')
      await act(async () => b.router.history.go(-3))
      await b.settle(() => !!b.query('.origin-page'), 'back at the origin')
      const replaced = historyEntry(b.router.history.location.state).key
      await act(async () => b.router.history.replace('/discover?q=signal&kind=series'))
      const replacement = historyEntry(b.router.history.location.state)
      followReplacedEntry(f.owner, 'discover', replaced, {
        href: b.router.state.location.href,
        historyKey: replacement.key,
      })
      await act(async () => b.router.history.go(3))
      await b.settle(
        () => historyEntry(b.router.history.location.state).index === origin.index! + 3,
        'forward to the repeated original title',
      )
      const back = b.query<HTMLAnchorElement>('a.back-link')!
      assert.equal(back.getAttribute('href'), '/discover?q=signal&kind=series')
      await act(async () => back.click())
      await b.settle(() => !!b.query('.origin-page'), 'returned after replacement')
      assert.equal(b.router.state.location.href, '/discover?q=signal&kind=series')
      assert.deepEqual(historyEntry(b.router.history.location.state), replacement)
      assert.deepEqual(writes(b), [])
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)
