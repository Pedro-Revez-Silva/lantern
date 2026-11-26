import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { QueryClient } from '@tanstack/react-query'
import { DiscoverPage, TitlePage } from '../src/components/pages.tsx'
import { forgetPlaces } from '../src/lib/browse.ts'
import { catalogueFixture } from './helpers/catalogue-browse.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'

type Browser = Awaited<ReturnType<typeof browser>>

function Pages() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  if (pathname.startsWith('/title/')) return <TitlePage id={pathname.slice('/title/'.length)} />
  return <DiscoverPage />
}

const cards = (b: Browser) =>
  Array.from(
    b.win.document.querySelectorAll('.browse-results .title-card'),
  ) as unknown as HTMLElement[]
const ids = (b: Browser) => cards(b).map((card) => card.dataset.titleId)
const badges = (b: Browser) =>
  cards(b).map((card) => card.querySelector('.card-availability')?.textContent ?? '')
const catalogueRequests = (b: Browser) =>
  b.sent.filter((r) => r.path.startsWith('/api/catalogue/page?')).map((r) => r.path)
const searchInput = (b: Browser) =>
  b.query<HTMLInputElement>('input[aria-label="Search films and shows"]')!

async function open(
  initialEntry: string,
  hooks: Hooks = {},
  ready: (store: Awaited<ReturnType<typeof catalogueFixture>>['store']) => void = () => {},
) {
  forgetPlaces()
  const ctx = context()
  const f = await catalogueFixture(ctx.t)
  for (const [id, kind] of [
    ['missing-film', 'movie'],
    ['missing-series', 'series'],
    ['requested-film', 'movie'],
  ])
    f.store.run(
      'INSERT INTO titles (id,name,kind,year,age_rating) VALUES (?,?,?,2031,16)',
      id,
      id,
      kind,
    )
  f.store.run(
    "INSERT INTO interests (id,profile_id,title_id) VALUES ('interest-discover',?,'requested-film')",
    f.owner,
  )
  ready(f.store)
  const b = await browser(f as never, () => <Pages />, { ...hooks, initialEntry })
  return { ctx, b }
}

test(
  'default Discover lists only titles missing from the library; a real search shows both with status',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/discover')
    try {
      await b.settle(() => cards(b).length === 3, 'missing titles')
      assert.deepEqual(ids(b).sort(), ['missing-film', 'missing-series', 'requested-film'])
      assert.deepEqual(badges(b).sort(), ['Request', 'Request', 'Requested'])
      assert.equal(
        catalogueRequests(b).at(-1),
        '/api/catalogue/page?q=&kind=all&available=false&genre=&liked=false&watched=all&sort=newest&year=&library=missing&sourceLibrary=&offset=0&limit=48',
      )
      assert.match(b.container.textContent!, /Connect movie and series discovery/)
      await b.type(searchInput(b), 'title-00')
      await b.settle(() => cards(b).length === 10, 'library search results')
      assert.equal(
        badges(b).every((badge) => badge === 'In library'),
        true,
      )
      assert.match(catalogueRequests(b).at(-1)!, /q=title-00&.*&library=any&/)
      await b.type(searchInput(b), 'title-00 requested')
      await b.type(searchInput(b), 'requested')
      await b.settle(
        () => cards(b).length === 1 && ids(b)[0] === 'requested-film',
        'missing in search',
      )
      assert.deepEqual(badges(b), ['Requested'])
      const before = catalogueRequests(b).length
      await b.type(searchInput(b), '   ')
      await b.settle(() => cards(b).length === 3, 'whitespace is not a search')
      assert.equal(
        catalogueRequests(b)
          .slice(before)
          .some((path) => !path.includes('library=missing')),
        false,
      )
      await act(async () => b.router.history.push('/discover?kind=series'))
      await b.settle(() => cards(b).length === 1 && ids(b)[0] === 'missing-series', 'series filter')
      assert.match(catalogueRequests(b).at(-1)!, /q=&kind=series&.*&library=missing&/)
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'clearing a search never leaves library results on screen while the default page loads',
  { timeout: 60000 },
  async () => {
    let hold = false
    const waiting: (() => void)[] = []
    const release = () => {
      hold = false
      for (const resume of waiting.splice(0)) resume()
    }
    const { ctx, b } = await open('/discover?q=title-00', {
      after: async (path, _method, response) => {
        if (path === '/api/catalogue/page' && hold) await new Promise<void>((r) => waiting.push(r))
        return response
      },
    })
    try {
      await b.settle(() => cards(b).length === 10, 'search results')
      hold = true
      await b.click('Clear')
      await b.settle(() => waiting.length > 0, 'default page requested')
      assert.equal(searchInput(b).value, '')
      assert.equal(b.router.state.location.href, '/discover')
      assert.equal(cards(b).length, 0)
      assert.doesNotMatch(b.container.textContent!, /Showing 1–10 of 10/)
      release()
      await b.settle(() => cards(b).length === 3, 'missing titles')
      assert.equal(
        ids(b).some((id) => id?.startsWith('title-')),
        false,
      )
    } finally {
      release()
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'returning from a provider title imported on open puts focus back on its Discover card',
  { timeout: 60000 },
  async () => {
    let store: Awaited<ReturnType<typeof catalogueFixture>>['store'] | undefined
    let imported = false
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 15000 } },
    })
    const { ctx, b } = await open(
      '/discover',
      {
        queryClient,
        before: (path, method) => {
          if (path === '/api/discovery')
            return json({
              configured: true,
              page: 1,
              pages: 1,
              restricted: false,
              unlinkedLibrary: 0,
              results: [
                {
                  providerId: 555,
                  kind: 'movie',
                  name: 'Fresh Find',
                  year: 2032,
                  overview: '',
                  poster: null,
                  titleId: imported ? 'fresh-find' : null,
                  library: 'none',
                  requested: false,
                },
              ],
            })
          if (path === '/api/metadata/import' && method === 'POST') {
            store!.run(
              "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('fresh-find','Fresh Find','movie',2032,12)",
            )
            store!.run(
              "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('fresh-find',555,'movie','{}')",
            )
            imported = true
            return json({ id: 'fresh-find' })
          }
        },
      },
      (s) => (store = s),
    )
    const focused = () =>
      (b.win.document.activeElement as unknown as HTMLElement | null)?.dataset?.titleId ?? null
    try {
      await b.settle(
        () => !!b.query('.discovery-card[aria-label^="Open Fresh Find"]') && cards(b).length > 0,
        'provider card',
      )
      await act(async () =>
        b.query<HTMLButtonElement>('.discovery-card[aria-label^="Open Fresh Find"]')!.click(),
      )
      await b.settle(
        () => b.router.state.location.pathname === '/title/fresh-find',
        'imported title opened',
      )
      await b.settle(() => !!b.query('h1'), 'title page')
      await act(async () => b.router.history.back())
      await b.settle(() => focused() === 'fresh-find', 'focus back on the imported card')
      assert.equal(b.router.state.location.pathname, '/discover')
      assert.equal(
        b.win.document.querySelectorAll('[data-title-id="fresh-find"]').length,
        1,
        'the imported title is shown once',
      )
    } finally {
      await b.cleanup()
      queryClient.clear()
      await ctx.done()
    }
  },
)

test(
  'a title imported from a later provider page is restored on that page, and a missed return never steals focus later',
  { timeout: 90000 },
  async () => {
    let store: Awaited<ReturnType<typeof catalogueFixture>>['store'] | undefined
    let sent: { path: string }[] = []
    let imported = false
    let hideId = false
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
    const result = (providerId: number, name: string, titleId: string | null) => ({
      providerId,
      kind: 'movie',
      name,
      year: 2001,
      overview: '',
      poster: null,
      titleId,
      library: 'none',
      requested: false,
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: 15000 } },
    })
    const { ctx, b } = await open(
      '/discover',
      {
        queryClient,
        before: (path, method) => {
          if (path === '/api/discovery') {
            const params = new URL(sent.at(-1)?.path ?? '/', 'http://x').searchParams
            const page = params.get('page')
            return json({
              configured: true,
              page: Number(page ?? 1),
              pages: params.get('q') === 'needle' ? 1 : 3,
              restricted: false,
              unlinkedLibrary: 0,
              results:
                page === '2'
                  ? [
                      result(
                        702,
                        'Second Page Find',
                        imported && !hideId ? 'second-page-find' : null,
                      ),
                    ]
                  : page === '3'
                    ? [result(703, 'Third Page Find', null)]
                    : [result(701, 'First Page Find', null)],
            })
          }
          if (path === '/api/metadata/import' && method === 'POST') {
            store!.run(
              "INSERT INTO titles (id,name,kind,year,age_rating) VALUES ('second-page-find','Second Page Find','movie',2001,12)",
            )
            store!.run(
              "INSERT INTO title_metadata (title_id,provider_id,kind,details) VALUES ('second-page-find',702,'movie','{}')",
            )
            imported = true
            return json({ id: 'second-page-find' })
          }
        },
      },
      (s) => {
        store = s
        for (let i = 0; i < 60; i++)
          s.run(
            "INSERT INTO titles (id,name,kind,year,age_rating) VALUES (?,?,'movie',2040,12)",
            `newer-${i}`,
            `newer-${i}`,
          )
      },
    )
    sent = b.sent
    const focused = () =>
      (b.win.document.activeElement as unknown as HTMLElement | null)?.dataset?.titleId ?? null
    const providerCard = (name: string) =>
      b.query<HTMLButtonElement>(`.discovery-card[aria-label^="Open ${name}"]`)
    try {
      await b.settle(() => !!providerCard('First Page Find'), 'provider page 1')
      await b.click('Next')
      await b.settle(() => !!providerCard('Second Page Find'), 'provider page 2')
      await act(async () => providerCard('Second Page Find')!.click())
      await b.settle(
        () => b.router.state.location.pathname === '/title/second-page-find',
        'imported title opened',
      )
      await b.settle(() => !!b.query('h1'), 'title page')
      await act(async () => b.router.history.back())
      await b.settle(
        () => focused() === 'second-page-find',
        'focus back on the imported card on provider page 2',
      )
      assert.equal(
        b
          .query<HTMLElement>('[data-title-id="second-page-find"]')
          ?.classList.contains('discovery-card'),
        true,
      )

      await act(async () => b.router.history.forward())
      await b.settle(() => !!b.query('h1'), 'title page again')
      hideId = true
      await queryClient.invalidateQueries({ refetchType: 'none' })
      await act(async () => b.router.history.back())
      await b.settle(
        () =>
          b.router.state.location.pathname === '/discover' &&
          !!providerCard('Second Page Find') &&
          !b.query('[data-title-id="second-page-find"]') &&
          cards(b).length > 0,
        'a return that cannot find its card',
      )
      await act(async () => {
        await new Promise((r) => setTimeout(r, 300))
      })
      await act(async () => (b.win.document.activeElement as unknown as HTMLElement)?.blur())
      hideId = false
      await queryClient.invalidateQueries({ refetchType: 'none' })
      await b.click('Next')
      await b.settle(() => !!providerCard('Third Page Find'), 'provider page 3')
      await b.click('Previous')
      await b.settle(
        () => !!b.query('[data-title-id="second-page-find"]'),
        'the card reappears with its title later',
      )
      await act(async () => {
        await new Promise((r) => setTimeout(r, 300))
      })
      assert.notEqual(focused(), 'second-page-find')

      await b.type(searchInput(b), 'needle')
      await b.settle(() => b.router.state.location.href.includes('q=needle'), 'new search')
      await act(async () => b.router.history.forward())
      await b.settle(
        () => !!b.query('h1') && b.router.state.location.pathname.startsWith('/title/'),
        'title page after the new search',
      )
      await act(async () => b.router.history.back())
      await b.settle(
        () =>
          b.router.state.location.pathname === '/discover' &&
          b.sent.some((r) => r.path.startsWith('/api/discovery?q=needle')) &&
          !!providerCard('First Page Find'),
        'the new search returns on its own first provider page',
      )
      assert.deepEqual(
        b.sent
          .filter((r) => r.path.startsWith('/api/discovery?q=needle'))
          .map((r) => new URL(r.path, 'http://x').searchParams.get('page')),
        b.sent.filter((r) => r.path.startsWith('/api/discovery?q=needle')).map(() => '1'),
      )
      assert.doesNotMatch(b.container.textContent!, /Page 2 of/)
    } finally {
      await b.cleanup()
      queryClient.clear()
      await ctx.done()
    }
  },
)
