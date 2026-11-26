import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { selectProfile } from '../src/server/domain.ts'
import { useRouterState } from '@tanstack/react-router'
import { LibraryBrowsePage, DiscoverPage, TitlePage } from '../src/components/pages.tsx'
import { forgetPlaces } from '../src/lib/browse.ts'
import { catalogueFixture } from './helpers/catalogue-browse.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'

type Browser = Awaited<ReturnType<typeof browser>>

function Pages() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  if (pathname.startsWith('/title/')) return <TitlePage id={pathname.slice('/title/'.length)} />
  if (pathname === '/discover') return <DiscoverPage />
  return <LibraryBrowsePage />
}

const cards = (b: Browser) => Array.from(b.win.document.querySelectorAll('.media-grid .title-card'))
const heading = (b: Browser) => b.win.document.querySelector('.results-heading')?.textContent ?? ''
const href = (b: Browser) => b.router.state.location.href
const discoverReady = (b: Browser) =>
  /Not in your library yet/.test(b.container.textContent ?? '') &&
  /Connect movie and series discovery/.test(b.container.textContent ?? '')
const focusedTitle = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.dataset?.titleId ?? null
const searchInput = (b: Browser) =>
  b.query<HTMLInputElement>('input[aria-label="Search films and shows"]')!
const checkedKind = (b: Browser) =>
  b.win.document.querySelector('[aria-label="Content type"] [data-checked]')?.textContent
const backLink = (b: Browser) => b.query<HTMLAnchorElement>('a.back-link')!
const key = async (b: Browser, name: string) =>
  act(async () => {
    const target = b.win.document.activeElement ?? b.win.document.body
    target.dispatchEvent(
      new b.win.KeyboardEvent('keydown', {
        key: name,
        bubbles: true,
        cancelable: true,
      }) as never,
    )
  })

type Fixture = Awaited<ReturnType<typeof catalogueFixture>>
async function open(
  initialEntry: string,
  hooks: Hooks = {},
  prepare: (f: Fixture) => void = () => {},
) {
  forgetPlaces()
  const ctx = context()
  const f = await catalogueFixture(ctx.t)
  prepare(f)
  const b = await browser(f as never, () => <Pages />, { ...hooks, initialEntry })
  return { ctx, f, b }
}

test(
  'library context survives a title visit through the visible Back link and browser Back',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/browse?kind=series&page=2')
    try {
      await b.settle(() => /Showing 49–96 of 100/.test(heading(b)), 'direct link to page 2')
      assert.ok(
        b.sent.some(
          (r) =>
            r.path ===
            '/api/catalogue/page?q=&kind=series&available=false&genre=&liked=false&watched=all&sort=newest&year=&library=true&sourceLibrary=&offset=48&limit=48',
        ),
      )
      assert.equal(checkedKind(b), 'Series')
      await b.type(searchInput(b), 'title-1')
      await b.settle(() => /Showing 1–20 of 20/.test(heading(b)), 'search results')
      await b.settle(
        () => href(b) === '/browse?q=title-1&kind=series',
        `search in the URL ${href(b)}`,
      )
      const target = cards(b)[7] as unknown as HTMLElement
      const targetId = target.dataset.titleId!
      const restored: number[] = []
      const scrollTo = b.win.scrollTo.bind(b.win)
      ;(b.win as unknown as { scrollTo: (x: number, y: number) => void }).scrollTo = (x, y) => {
        restored.push(y)
        scrollTo(x, y)
      }
      Object.defineProperty(b.win, 'scrollY', { configurable: true, value: 640 })
      await b.fire(target, 'click')
      await b.settle(() => href(b) === `/title/${targetId}?from=browse`, 'title page')
      await b.settle(() => backLink(b)?.textContent === 'Back to Library', 'origin-aware back')
      assert.equal(backLink(b).getAttribute('href'), '/browse?q=title-1&kind=series')
      await b.fire(backLink(b), 'click', { button: 0 })
      await b.settle(
        () => href(b) === '/browse?q=title-1&kind=series' && cards(b).length === 20,
        'library restored',
      )
      await b.settle(() => focusedTitle(b) === targetId, 'focus returned to the opened card')
      assert.deepEqual(restored, [640])
      assert.equal(searchInput(b).value, 'title-1')
      assert.equal(checkedKind(b), 'Series')

      const second = cards(b)[3] as unknown as HTMLElement
      const secondId = second.dataset.titleId!
      await b.fire(second, 'click')
      await b.settle(() => href(b) === `/title/${secondId}?from=browse`, 'second title page')
      await act(async () => b.router.history.back())
      await b.settle(() => href(b) === '/browse?q=title-1&kind=series', 'browser back')
      await b.settle(
        () => focusedTitle(b) === secondId,
        `browser back restores focus ${focusedTitle(b)} ${secondId} ${(b.win.document.activeElement as unknown as HTMLElement)?.outerHTML?.slice(0, 120)}`,
      )
      assert.equal(searchInput(b).value, 'title-1')
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'an unfiltered Library or Home return restores focus, and Forward then Back keeps the remembered address',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/browse')
    try {
      await b.settle(() => cards(b).length === 48, 'plain library')
      const first = cards(b)[5] as unknown as HTMLElement
      const firstId = first.dataset.titleId!
      await b.fire(first, 'click')
      await b.settle(() => href(b) === `/title/${firstId}?from=browse`, 'title from plain library')
      await b.settle(() => backLink(b)?.getAttribute('href') === '/browse', 'back target')
      await b.fire(backLink(b), 'click', { button: 0 })
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'plain library again')
      await b.settle(() => focusedTitle(b) === firstId, 'focus restored on plain library')

      await b.click('Films')
      await b.settle(() => href(b) === '/browse?kind=movie' && cards(b).length === 20, 'films')
      const film = cards(b)[4] as unknown as HTMLElement
      const filmId = film.dataset.titleId!
      await b.fire(film, 'click')
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'film title')
      await act(async () => b.router.history.back())
      await b.settle(() => focusedTitle(b) === filmId, 'first return restores focus')
      await act(async () => b.router.history.forward())
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'forward to title')
      await b.settle(
        () => backLink(b)?.getAttribute('href') === '/browse?kind=movie',
        'remembered address kept after the first return',
      )
      await b.fire(backLink(b), 'click', { button: 0 })
      await b.settle(
        () => href(b) === '/browse?kind=movie' && cards(b).length === 20,
        'films again',
      )
      await b.settle(() => focusedTitle(b) === filmId, 'second return restores focus')
      assert.equal(checkedKind(b), 'Films')
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'a quick filter change keeps the pending search, and a later ordinary visit never steals focus',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/browse')
    try {
      await b.settle(() => cards(b).length === 48, 'library')
      await b.type(searchInput(b), 'title-01')
      await b.click('Films')
      await b.settle(() => href(b) === '/browse?q=title-01&kind=movie', 'search kept with films')
      await act(async () => new Promise((r) => setTimeout(r, 400)))
      assert.equal(href(b), '/browse?q=title-01&kind=movie')
      assert.equal(searchInput(b).value, 'title-01')
      await b.settle(() => cards(b).length === 10, 'ten matching films')

      const film = cards(b)[2] as unknown as HTMLElement
      const filmId = film.dataset.titleId!
      await b.fire(film, 'click')
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'film title')
      await act(async () => b.router.history.back())
      await b.settle(() => focusedTitle(b) === filmId, 'legitimate return restores focus')
      await act(async () => b.router.history.forward())
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'forward to the title')
      await b.settle(() => backLink(b)?.textContent === 'Back to Library', 'title rendered')
      await act(async () => b.router.history.push('/discover'))
      await b.settle(() => href(b) === '/discover' && discoverReady(b), 'ordinary navigation')
      await act(async () => b.router.history.push('/browse?q=title-01&kind=movie'))
      await b.settle(
        () => href(b) === '/browse?q=title-01&kind=movie' && cards(b).length === 10,
        'same library address on a new history entry',
      )
      await act(async () => new Promise((r) => setTimeout(r, 300)))
      assert.notEqual(focusedTitle(b), filmId)
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'a new history branch at the same position never restores the abandoned place',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/discover')
    try {
      await b.settle(() => discoverReady(b), 'discover')
      await act(async () => b.router.history.push('/browse'))
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'library')
      await b.click('Films')
      await b.settle(() => href(b) === '/browse?kind=movie' && cards(b).length === 20, 'films')
      const film = cards(b)[6] as unknown as HTMLElement
      const filmId = film.dataset.titleId!
      await b.fire(film, 'click')
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'film title')
      await b.settle(() => backLink(b)?.textContent === 'Back to Library', 'title rendered')
      await act(async () => b.router.history.go(-2))
      await b.settle(() => href(b) === '/discover', 'jumped back past the library')
      await act(async () => b.router.history.push('/browse'))
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'new library entry')
      await b.click('Films')
      await b.settle(
        () => href(b) === '/browse?kind=movie' && cards(b).length === 20,
        'same address on a new branch',
      )
      await act(async () => new Promise((r) => setTimeout(r, 300)))
      assert.notEqual(focusedTitle(b), filmId)
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'filter changes on the returned entry keep the place for a later Forward and Back',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/browse?kind=movie')
    try {
      await b.settle(() => cards(b).length === 20, 'films')
      const film = cards(b)[3] as unknown as HTMLElement
      const filmId = film.dataset.titleId!
      await b.fire(film, 'click')
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'film title')
      await act(async () => b.router.history.back())
      await b.settle(() => focusedTitle(b) === filmId, 'first return')
      await b.click('All')
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'all titles')
      await b.click('Films')
      await b.settle(
        () => href(b) === '/browse?kind=movie' && cards(b).length === 20,
        'films again',
      )
      await act(async () => (b.win.document.activeElement as unknown as HTMLElement)?.blur())
      await act(async () => b.router.history.forward())
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'forward to title')
      await b.settle(
        () => backLink(b)?.getAttribute('href') === '/browse?kind=movie',
        'back link follows the replaced entry',
      )
      await b.fire(backLink(b), 'click', { button: 0 })
      await b.settle(() => href(b) === '/browse?kind=movie' && cards(b).length === 20, 'returned')
      await b.settle(() => focusedTitle(b) === filmId, 'focus restored after replaced filters')
      await b.click('All')
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'all titles again')
      await act(async () => b.router.history.forward())
      await b.settle(() => href(b) === `/title/${filmId}?from=browse`, 'forward again')
      await b.settle(() => backLink(b)?.getAttribute('href') === '/browse', 'back link follows')
      await act(async () => b.router.history.back())
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'browser back')
      await b.settle(() => focusedTitle(b) === filmId, 'browser back restores after replace')
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'deep links fall back to safe in-app origins and never follow external return targets',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/title/title-005?from=https%3A%2F%2Fevil.example%2Fbrowse')
    try {
      await b.settle(() => backLink(b)?.textContent === 'Back to Library', 'default origin')
      assert.equal(backLink(b).getAttribute('href'), '/browse')
      await b.fire(backLink(b), 'click', { button: 0 })
      await b.settle(() => href(b) === '/browse', 'plain library')
      await act(async () => b.router.history.push('/title/title-006?from=discover'))
      await b.settle(() => backLink(b)?.textContent === 'Back to Discover', 'discover origin')
      assert.equal(backLink(b).getAttribute('href'), '/discover')
      await b.fire(backLink(b), 'click', { button: 0 })
      await b.settle(() => href(b) === '/discover', 'discover without remembered place')
      await b.settle(() => discoverReady(b), 'discover results')
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'the filters dialog keeps keyboard focus, closes on Escape without navigating and is cleared by chips',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/browse', {}, (f) =>
      f.store.run(
        'INSERT INTO favorites (profile_id,title_id) VALUES (?,?),(?,?)',
        f.owner,
        'title-003',
        f.owner,
        'title-050',
      ),
    )
    try {
      await b.settle(() => cards(b).length === 48, 'library')
      const index = () => (b.router.history.location.state as { __TSR_index?: number }).__TSR_index
      const before = index()
      const trigger = b.buttonNamed('Filters')!
      await act(async () => trigger.focus())
      await act(async () => trigger.click())
      await b.settle(() => !!b.query('[data-slot="dialog-content"]'), 'dialog open')
      const dialog = b.query<HTMLElement>('[data-slot="dialog-content"]')!
      assert.equal(dialog.getAttribute('role'), 'dialog')
      assert.ok(dialog.contains(b.win.document.activeElement as never))
      await b.click('Liked')
      await b.settle(() => href(b) === '/browse?favorite=true', 'favourite filter in URL')
      await b.settle(() => cards(b).length === 2, 'favourite results')
      assert.ok(b.sent.some((r) => r.path.includes('liked=true') && r.path.includes('offset=0')))
      await act(async () => (b.win.document.activeElement as unknown as HTMLElement).focus())
      await key(b, 'Escape')
      await b.settle(() => !b.query('[data-slot="dialog-content"]'), 'dialog closed')
      assert.equal(href(b), '/browse?favorite=true')
      assert.equal(index(), before)
      assert.match(trigger.textContent!, /Filters1/)
      const chip = b.query<HTMLButtonElement>('button[aria-label="Remove filter: Liked"]')!
      await b.fire(chip, 'click')
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'chip cleared')
      await b.type(searchInput(b), 'no-such-story')
      await b.settle(() => /No stories match those filters/.test(b.container.textContent!), 'empty')
      await b.click('Clear search')
      await b.settle(() => href(b) === '/browse' && cards(b).length === 48, 'search cleared')
      await act(async () => new Promise((r) => setTimeout(r, 400)))
      assert.equal(href(b), '/browse')
      assert.equal(searchInput(b).value, '')
      assert.equal(cards(b).length, 48)
      assert.equal(
        b.sent.some((r) => r.path.startsWith('/api/catalogue?')),
        false,
      )
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'previous results stay visible while the next page loads but never cross a profile switch',
  { timeout: 60000 },
  async () => {
    let hold = false,
      held = 0
    const waiting: (() => void)[] = []
    const release = () => {
      hold = false
      for (const resume of waiting.splice(0)) resume()
    }
    const { ctx, f, b } = await open('/browse', {
      after: async (path, _method, response) => {
        if (path === '/api/catalogue/page' && hold) {
          held++
          await new Promise<void>((r) => waiting.push(r))
        }
        return response
      },
    })
    try {
      await b.settle(() => cards(b).length === 48, 'first page')
      const firstPage = cards(b).map((c) => (c as unknown as HTMLElement).dataset.titleId)
      hold = true
      await b.click('Next page')
      await b.settle(() => held === 1, 'second page requested')
      assert.equal(heading(b).startsWith('Updating…'), true)
      assert.equal(b.query<HTMLElement>('.browse-results')!.getAttribute('aria-busy'), 'true')
      assert.deepEqual(
        cards(b).map((c) => (c as unknown as HTMLElement).dataset.titleId),
        firstPage,
      )
      assert.equal(b.buttonNamed('Next page')!.disabled, true)
      release()
      await b.settle(() => /Showing 49–96 of 120/.test(heading(b)), 'second page')
      const opened = cards(b)[2] as unknown as HTMLElement
      await b.fire(opened, 'click')
      await b.settle(() => href(b).startsWith('/title/'), 'title opened')
      f.store.run(
        "INSERT INTO profiles (id,account_id,name,avatar,age_limit) SELECT 'young',account_id,'Young',avatar,6 FROM profiles WHERE id=?",
        f.owner,
      )
      const switcher = b.query<HTMLButtonElement>('button.profile-switch')!
      await b.fire(switcher, 'click')
      await b.settle(
        () =>
          Array.from(b.win.document.querySelectorAll('.profile-tile')).some((t) =>
            t.textContent?.includes('Young'),
          ),
        'profile picker',
      )
      const young = Array.from(b.win.document.querySelectorAll('.profile-tile')).find((t) =>
        t.textContent?.includes('Young'),
      )!
      hold = true
      await b.fire(young, 'click')
      await act(async () => b.router.history.push('/browse?page=2'))
      await b.settle(() => held >= 2, 'young profile page requested')
      assert.equal(cards(b).length, 0)
      assert.equal(b.container.textContent!.includes('Showing 49–96 of 120'), false)
      release()
      await b.settle(
        () => /No stories match those filters/.test(b.container.textContent!),
        'young profile has no adult titles',
      )
      assert.equal(focusedTitle(b), null)
    } finally {
      release()
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'an in-place profile change never shows the previous profile’s results while the next page loads',
  { timeout: 60000 },
  async () => {
    let hold = false
    const waiting: (() => void)[] = []
    const release = () => {
      hold = false
      for (const resume of waiting.splice(0)) resume()
    }
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    const { ctx, f, b } = await open('/browse', {
      queryClient,
      after: async (path, _method, response) => {
        if (path === '/api/catalogue/page' && hold) await new Promise<void>((r) => waiting.push(r))
        return response
      },
    })
    try {
      await b.settle(() => cards(b).length === 48, 'owner library')
      f.store.run(
        "INSERT INTO profiles (id,account_id,name,avatar,age_limit) SELECT 'young',account_id,'Young',avatar,6 FROM profiles WHERE id=?",
        f.owner,
      )
      await selectProfile(f.store, f.device, 'young')
      f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner)
      const next = await (await f.request('bootstrap')).json()
      assert.equal(next.activeProfile.id, 'young')
      assert.equal(next.profiles.length, 1)
      hold = true
      await act(async () => {
        queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' })
        queryClient.setQueryData(['bootstrap'], next)
      })
      await b.settle(() => waiting.length > 0, 'young page requested')
      assert.equal(cards(b).length, 0)
      assert.equal(/Showing 1–48 of 120/.test(b.container.textContent!), false)
      release()
      await b.settle(
        () => /No stories match those filters/.test(b.container.textContent!),
        'young library',
      )
    } finally {
      release()
      queryClient.clear()
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'titles without artwork, with only one kind of artwork or with failing images show a labelled fallback',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/browse?sort=name&q=title-00', {}, (f) => {
      f.store.run("UPDATE titles SET poster='/art/missing-poster.jpg' WHERE id='title-001'")
      f.store.run("UPDATE titles SET backdrop='/art/only-backdrop.jpg' WHERE id='title-002'")
    })
    try {
      await b.settle(() => cards(b).length === 10, 'ten titles')
      const card = (id: string) =>
        cards(b).find((c) => (c as unknown as HTMLElement).dataset.titleId === id)!
      assert.equal(
        card('title-000').querySelector('.artwork-fallback strong')?.textContent,
        'title-000',
      )
      assert.equal(card('title-000').querySelector('.card-availability'), null)
      const failing = card('title-001').querySelector('img')!
      assert.equal(failing.getAttribute('src'), '/art/missing-poster.jpg')
      await b.fire(failing, 'error')
      await b.settle(
        () => !!card('title-001').querySelector('.artwork-fallback strong'),
        'failed image fallback',
      )
      const composed = card('title-002').querySelector('.artwork-composed.backdrop-above')!
      assert.equal(composed.querySelector('img')!.getAttribute('src'), '/art/only-backdrop.jpg')
      assert.equal(composed.querySelector('strong')!.textContent, 'title-002')
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)
