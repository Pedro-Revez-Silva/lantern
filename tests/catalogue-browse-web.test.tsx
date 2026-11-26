import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CataloguePage } from '../src/lib/types.ts'
import { LibraryBrowsePage } from '../src/components/pages.tsx'
import { catalogueFixture } from './helpers/catalogue-browse.ts'
import { browser, context } from './helpers/combined-web.tsx'

const cards = (b: Awaited<ReturnType<typeof browser>>) =>
  b.win.document.querySelectorAll('.title-card')
const heading = (b: Awaited<ReturnType<typeof browser>>) =>
  b.win.document.querySelector('.results-heading')?.textContent ?? ''
const search = (b: Awaited<ReturnType<typeof browser>>) =>
  b.query<HTMLInputElement>('input[aria-label="Search films and shows"]')!

test(
  'library loads bounded pages and resets to the first page after search and filter changes',
  { timeout: 60000 },
  async () => {
    const ctx = context()
    let b: Awaited<ReturnType<typeof browser>> | undefined
    try {
      const f = await catalogueFixture(ctx.t)
      b = await browser(f as never, () => <LibraryBrowsePage />)
      const app = b
      await app.settle(() => cards(app).length === 48, 'first catalogue page')
      assert.match(heading(app), /Showing 1–48 of 120/)
      assert.equal(app.buttonNamed('Previous page')!.disabled, true)
      await app.click('Next page')
      await app.settle(() => /Showing 49–96/.test(heading(app)), 'second catalogue page')
      assert.equal(cards(app)[0].querySelector('h3')!.textContent, 'title-048')
      await app.type(search(app), 'title-00')
      await app.settle(() => /Showing 1–10 of 10/.test(heading(app)), 'search resets offset')
      assert.equal(cards(app).length, 10)
      assert.equal(app.buttonNamed('Next page')!.disabled, true)
      await app.click('Clear')
      await app.settle(() => /Showing 1–48 of 120/.test(heading(app)), 'cleared search')
      await app.click('Next page')
      await app.settle(() => /Showing 49–96/.test(heading(app)), 'second page again')
      await app.click('Films')
      await app.settle(() => /Showing 1–20 of 20/.test(heading(app)), 'movie filter resets offset')
      await app.click('Series')
      await app.settle(() => /Showing 1–48 of 100/.test(heading(app)), 'series filter')
      await app.click('Next page')
      await app.settle(() => /Showing 49–96 of 100/.test(heading(app)), 'series second page')
      await app.click('Next page')
      await app.settle(() => /Showing 97–100 of 100/.test(heading(app)), 'series last page')
      assert.equal(cards(app).length, 4)
      assert.equal(app.buttonNamed('Next page')!.disabled, true)
      await app.click('Previous page')
      await app.settle(() => /Showing 49–96 of 100/.test(heading(app)), 'previous page')
      await app.type(search(app), 'no-such-story')
      await app.settle(
        () => app.container.textContent!.includes('No stories match those filters.'),
        'empty search',
      )
      assert.equal(cards(app).length, 0)
      assert.equal(
        app.sent.some((r) => r.path.startsWith('/api/catalogue?')),
        false,
      )
      assert.ok(app.sent.some((r) => r.path.includes('/api/catalogue/page?')))
    } finally {
      await b?.cleanup()
      await ctx.done()
    }
  },
)

test(
  'a late old page cannot replace a newer search and a failed page can be retried',
  { timeout: 60000 },
  async () => {
    const ctx = context()
    let b: Awaited<ReturnType<typeof browser>> | undefined
    let shrink = false
    let hold = true,
      release!: () => void,
      registered = false,
      fail = false
    const gate = new Promise<void>((r) => (release = r))
    try {
      const f = await catalogueFixture(ctx.t)
      b = await browser(f as never, () => <LibraryBrowsePage />, {
        after: async (path, _method, response) => {
          if (path !== '/api/catalogue/page') return response
          const page = (await response.clone().json()) as CataloguePage
          if (shrink && page.offset === 48)
            return Response.json({ items: [], offset: 48, limit: 48, total: 20 })
          if (shrink && page.offset === 0)
            return Response.json({ ...page, items: page.items.slice(0, 20), total: 20 })
          if (page.offset === 48 && hold) {
            registered = true
            await gate
          }
          if (fail) {
            fail = false
            return Response.json({ error: 'Page unavailable in fixture' }, { status: 503 })
          }
          return response
        },
      })
      const app = b
      await app.settle(() => cards(app).length === 48, 'first page')
      await app.click('Next page')
      await app.settle(() => registered, 'held second page')
      await app.type(search(app), 'title-00')
      await app.settle(() => cards(app).length === 10, 'newer search')
      hold = false
      release()
      await app.settle(
        () => !app.container.textContent!.includes('Finding your next good watch'),
        'old request finished',
      )
      assert.equal(cards(app).length, 10)
      assert.match(heading(app), /Showing 1–10 of 10/)
      fail = true
      await app.type(search(app), 'title-001')
      await app.settle(
        () => app.container.textContent!.includes('Page unavailable in fixture'),
        'failed filtered page',
      )
      await app.click('Try again')
      await app.settle(() => cards(app).length === 1, 'retried filtered page')
      assert.equal(cards(app)[0].querySelector('h3')!.textContent, 'title-001')
      await app.click('Clear')
      await app.settle(() => cards(app).length === 48, 'all stories restored')
      shrink = true
      await app.click('Next page')
      await app.settle(
        () => app.container.textContent!.includes('The library changed.'),
        'outdated page',
      )
      await app.click('First page')
      await app.settle(() => cards(app).length === 20, 'first page after library change')
    } finally {
      release()
      await b?.cleanup()
      await ctx.done()
    }
  },
)
