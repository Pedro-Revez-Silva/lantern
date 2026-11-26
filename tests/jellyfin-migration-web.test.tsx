import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { useRouterState } from '@tanstack/react-router'
import { TitlePage } from '../src/components/pages.tsx'
import { forgetPlaces } from '../src/lib/browse.ts'
import type { TitlePresentation } from '../src/lib/types.ts'
import { catalogueFixture } from './helpers/catalogue-browse.ts'
import { browser, context } from './helpers/combined-web.tsx'

function Pages() {
  const pathname = useRouterState({ select: (s) => s.location.pathname })
  if (!pathname.startsWith('/title/')) return <p>Other page</p>
  return <TitlePage key={pathname} id={pathname.slice('/title/'.length)} />
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })

const migrated: TitlePresentation = {
  state: 'ready',
  source: 'jellyfin',
  identity: null,
  message: '',
  facts: {
    overview: 'Curated in Jellyfin.',
    tagline: 'A tagline kept from Jellyfin.',
    genres: ['Drama'],
    released: '2017-10-04',
    lastAired: '',
    runtime: null,
    seasons: null,
    episodes: null,
    status: '',
    originalName: '',
    originalLanguage: '',
    languages: [],
    countries: [],
    studios: ['Jellyfin Studio'],
    networks: [],
    certification: 'M/16',
    certificationCountry: '',
  },
  cast: [{ name: 'Migrated Actor', role: 'Lead', image: '' }],
  crew: [{ name: 'Migrated Director', role: 'Director', image: '' }],
  related: [],
}

async function details(presentation: TitlePresentation) {
  forgetPlaces()
  const ctx = context()
  const f = await catalogueFixture(ctx.t)
  const b = await browser(f as never, () => <Pages />, {
    initialEntry: '/title/title-000',
    before: (path) =>
      path === '/api/titles/title-000/presentation' ? json(presentation) : undefined,
  })
  try {
    await b.settle(() => !!b.query('#title-tab-details'), 'details tab')
    await act(async () => b.query<HTMLButtonElement>('#title-tab-details')!.click())
    await b.settle(
      () =>
        (b.query<HTMLElement>('[role="tabpanel"]:not([hidden])')?.textContent ?? '').includes(
          'Migrated Actor',
        ),
      'migrated cast',
    )
    return {
      text: b.query<HTMLElement>('[role="tabpanel"]:not([hidden])')!.textContent!,
      credit: !!b.query('.metadata-credit'),
      writes: b.sent.filter((r) => r.method !== 'GET'),
    }
  } finally {
    await b.cleanup()
    await ctx.done()
  }
}

test('migrated presentation names Jellyfin as its source and shows no TMDB credit', async () => {
  const page = await details(migrated)
  assert.ok(page.text.includes('From Jellyfin'), page.text)
  assert.ok(!page.text.includes('From TMDB'), page.text)
  assert.ok(page.text.includes('A tagline kept from Jellyfin.'))
  assert.ok(page.text.includes('StudiosJellyfin Studio'))
  assert.equal(page.credit, false)
  assert.deepEqual(page.writes, [])
})

test('migrated facts with TMDB suggestions keep the TMDB credit', async () => {
  const page = await details({
    ...migrated,
    identity: { provider: 'tmdb', kind: 'movie', providerId: 100, source: 'reviewed' },
    related: [
      {
        providerId: 101,
        kind: 'movie',
        name: 'Suggested Neighbour',
        year: 2021,
        overview: '',
        poster: '',
        titleId: null,
        library: null,
      },
    ],
  })
  assert.ok(page.text.includes('From Jellyfin'))
  assert.equal(page.credit, true)
})
