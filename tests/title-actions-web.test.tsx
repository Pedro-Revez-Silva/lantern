import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { ListPage, TitlePage } from '../src/components/pages.tsx'
import { forgetPlaces } from '../src/lib/browse.ts'
import { catalogueFixture } from './helpers/catalogue-browse.ts'
import { browser, context } from './helpers/combined-web.tsx'

type Browser = Awaited<ReturnType<typeof browser>>

function Pages() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  if (pathname === '/list') return <ListPage />
  return <TitlePage key={pathname} id={pathname.slice('/title/'.length)} />
}

async function open(
  initialEntry: string,
  seed: (f: Awaited<ReturnType<typeof catalogueFixture>>) => void = () => {},
) {
  forgetPlaces()
  const ctx = context()
  const f = await catalogueFixture(ctx.t)
  seed(f)
  const b = await browser(f as never, () => <Pages />, { initialEntry })
  return { ctx, b, f }
}

const elements = (b: Browser, selector: string) =>
  Array.from(b.win.document.querySelectorAll(selector)) as unknown as HTMLElement[]
const quick = (b: Browser) =>
  elements(b, '.quick-action-button').map(
    (button) =>
      `${button.getAttribute('aria-label')}:${button.getAttribute('aria-pressed') ?? '-'}`,
  )
const button = (b: Browser, label: string) =>
  b.query<HTMLButtonElement>(`.quick-action-button[aria-label="${label}"]`)!
const writes = (b: Browser) =>
  b.sent.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.body])
const focused = (b: Browser) => b.win.document.activeElement as unknown as HTMLElement | null
const press = async (b: Browser, target: Element, key: string) => {
  await act(async () => {
    target.dispatchEvent(new b.win.KeyboardEvent('keydown', { key, bubbles: true }) as never)
  })
}
const menuItems = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('.quick-menu [role^="menuitem"]')).map(
    (item) => `${item.textContent}${item.getAttribute('aria-checked') === 'true' ? '*' : ''}`,
  )

test(
  'the hero keeps a labelled Play and offers four clear icon actions with explicit writes',
  { timeout: 60000 },
  async () => {
    const { ctx, b, f } = await open('/title/title-000')
    try {
      await b.settle(() => quick(b).length === 4, 'quick actions')
      assert.deepEqual(quick(b), [
        'Watch later:false',
        'Like:false',
        'Watched:false',
        'More actions:-',
      ])
      assert.match(b.query<HTMLElement>('.title-actions a.button.primary')!.textContent!, /^Play/)
      const hero = b.query<HTMLElement>('.title-hero')!.textContent!
      assert.doesNotMatch(
        hero,
        /My list|Add to favourites|Add to collection|Report a problem|Less like this|Hide from recommendations|Recommendations/,
      )
      assert.equal(button(b, 'More actions').getAttribute('aria-haspopup'), 'menu')
      for (const [label, tip] of [
        ['Watch later', 'Watch later'],
        ['Like', 'Like'],
        ['Watched', 'Mark watched'],
        ['More actions', 'More'],
      ])
        assert.equal(button(b, label).nextElementSibling?.textContent, tip)

      await act(async () => button(b, 'Watch later').click())
      await b.settle(() => quick(b)[0] === 'Watch later:true', 'saved')
      assert.equal(button(b, 'Watch later').nextElementSibling?.textContent, 'Saved for later')
      await act(async () => button(b, 'Like').click())
      await b.settle(() => quick(b)[1] === 'Like:true', 'liked')
      await act(async () => button(b, 'Watch later').click())
      await b.settle(() => quick(b)[0] === 'Watch later:false', 'unsaved')
      assert.deepEqual(writes(b), [
        ['POST', '/api/titles/title-000/watch-later', { saved: true }],
        ['POST', '/api/titles/title-000/taste', { taste: 'like' }],
        ['POST', '/api/titles/title-000/watch-later', { saved: false }],
      ])
      assert.deepEqual(
        f.store
          .all('SELECT title_id FROM favorites WHERE profile_id=?', f.owner)
          .map((r) => r.title_id),
        ['title-000'],
      )
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'a legacy favourite plus like shows one pressed heart, and one tap clears both',
  { timeout: 60000 },
  async () => {
    const { ctx, b, f } = await open('/title/title-000', (fixture) => {
      fixture.store.run("INSERT INTO favorites VALUES (?,'title-000')", fixture.owner)
      fixture.store.run(
        "INSERT INTO recommendation_feedback VALUES (?,'title-000','like',1)",
        fixture.owner,
      )
    })
    try {
      await b.settle(() => quick(b)[1] === 'Like:true', 'legacy like')
      await act(async () => button(b, 'Like').click())
      await b.settle(() => quick(b)[1] === 'Like:false', 'unliked')
      assert.deepEqual(writes(b), [['POST', '/api/titles/title-000/taste', { taste: 'none' }]])
      assert.deepEqual(
        [
          f.store.all('SELECT * FROM favorites WHERE profile_id=?', f.owner).length,
          f.store.all('SELECT * FROM recommendation_feedback WHERE profile_id=?', f.owner).length,
        ],
        [0, 0],
      )
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'More is keyboard-operable; its dialogs outlive the menu and Escape returns focus to More',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/title/title-000')
    try {
      await b.settle(() => quick(b).length === 4, 'quick actions')
      const more = button(b, 'More actions')
      await act(async () => more.click())
      await b.settle(() => menuItems(b).length === 4, 'menu')
      assert.equal(more.getAttribute('aria-expanded'), 'true')
      assert.deepEqual(menuItems(b), [
        'Add to collection',
        'Report a problem',
        'Less like this',
        'Hide from recommendations',
      ])
      assert.equal(focused(b)?.textContent, 'Add to collection')
      const menu = b.query<HTMLElement>('.quick-menu')!
      await press(b, menu, 'ArrowDown')
      assert.equal(focused(b)?.textContent, 'Report a problem')
      await press(b, menu, 'End')
      assert.equal(focused(b)?.textContent, 'Hide from recommendations')
      await press(b, menu, 'Escape')
      assert.equal(b.query<HTMLElement>('.quick-menu'), null)
      assert.equal(focused(b), more)
      assert.equal(more.getAttribute('aria-expanded'), 'false')

      await act(async () => more.click())
      await b.settle(() => !!b.query<HTMLElement>('.quick-menu-backdrop'), 'menu again')
      await act(async () => b.query<HTMLElement>('.quick-menu-backdrop')!.click())
      assert.equal(b.query<HTMLElement>('.quick-menu'), null)
      assert.equal(focused(b), more)

      await act(async () => more.click())
      await b.settle(() => menuItems(b).length === 4, 'menu for Tab')
      await press(b, b.query<HTMLElement>('.quick-menu')!, 'Tab')
      assert.equal(b.query<HTMLElement>('.quick-menu'), null)
      assert.equal(focused(b), more)

      for (const [item, heading] of [
        ['Report a problem', 'Report a problem with title-000'],
        ['Add to collection', 'Collections for title-000'],
      ]) {
        await act(async () => more.click())
        await b.settle(() => menuItems(b).includes(item), 'menu')
        await act(async () =>
          elements(b, '.quick-menu [role^="menuitem"]')
            .find((element) => element.textContent === item)!
            .click(),
        )
        await b.settle(() => !!b.query<HTMLElement>('dialog[open]'), `${item} dialog`)
        assert.equal(b.query<HTMLElement>('.quick-menu'), null)
        assert.match(b.query<HTMLElement>('dialog[open]')!.textContent!, new RegExp(heading))
        await act(async () => {
          b.query<HTMLElement>('dialog[open]')!.dispatchEvent(
            new b.win.Event('cancel', { cancelable: true }) as never,
          )
        })
        await b.settle(() => !b.query<HTMLElement>('dialog[open]'), `${item} closed`)
        assert.equal(focused(b), more)
      }

      await act(async () => more.click())
      await b.settle(() => menuItems(b).includes('Less like this'), 'menu')
      await act(async () =>
        elements(b, '.quick-menu [role^="menuitem"]')
          .find((element) => element.textContent === 'Less like this')!
          .click(),
      )
      await b.settle(() => writes(b).length === 1, 'dislike sent')
      assert.deepEqual(writes(b), [['POST', '/api/titles/title-000/taste', { taste: 'dislike' }]])
      await act(async () => more.click())
      await b.settle(() => menuItems(b).includes('Less like this*'), 'checked state')
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'series watched keeps its confirmation and cancel sends nothing',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/title/title-020', (fixture) => {
      fixture.store.run(
        "INSERT INTO title_seasons (title_id,number,name,episode_count,loaded) VALUES ('title-020',1,'Season 1',40,1)",
      )
    })
    try {
      await b.settle(() => quick(b).length === 4, 'quick actions')
      assert.deepEqual(quick(b), [
        'Watch later:false',
        'Like:false',
        'Mark series watched:-',
        'More actions:-',
      ])
      const watched = button(b, 'Mark series watched')
      assert.equal(watched.getAttribute('aria-haspopup'), 'dialog')
      await act(async () => watched.click())
      await b.settle(
        () =>
          /Mark this series watched\?/.test(
            b.query<HTMLElement>('dialog[open]')?.textContent ?? '',
          ),
        'confirm',
      )
      await act(async () => b.buttonNamed('Cancel')!.click())
      await b.settle(() => !b.query<HTMLElement>('dialog[open]'), 'cancelled')
      assert.deepEqual(writes(b), [])
      await act(async () => watched.click())
      await b.settle(() => !!b.query<HTMLElement>('dialog[open]'), 'confirm again')
      await act(async () =>
        (
          Array.from(
            b.query<HTMLElement>('dialog[open]')!.querySelectorAll('button'),
          ) as HTMLElement[]
        )
          .find((element) => element.textContent === 'Mark watched')!
          .click(),
      )
      await b.settle(() => writes(b).length === 1, 'confirmed')
      assert.deepEqual(writes(b), [['POST', '/api/watched/title-020', { watched: true }]])
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)

test(
  'the saved list is called Watch later and links to liked titles',
  { timeout: 60000 },
  async () => {
    const { ctx, b } = await open('/list', (fixture) => {
      fixture.store.run("INSERT INTO watchlist VALUES (?,'title-005')", fixture.owner)
    })
    try {
      await b.settle(() => !!b.query<HTMLElement>('.media-grid .title-card'), 'saved titles')
      assert.equal(b.query<HTMLElement>('h1')!.textContent, 'Watch later')
      const liked = Array.from(b.win.document.querySelectorAll('a')).find(
        (link) => link.textContent === 'Titles you liked',
      )!
      assert.equal(liked.getAttribute('href'), '/browse?favorite=true')
      assert.ok(
        Array.from(b.win.document.querySelectorAll('nav a')).some((link) =>
          /Watch later/.test(link.textContent ?? ''),
        ),
      )
      assert.doesNotMatch(b.container.textContent!, /My list/)
    } finally {
      await b.cleanup()
      await ctx.done()
    }
  },
)
