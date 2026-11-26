/**
 * Web permanent protection controls (docs/media-protections-ui.md) on the real
 * title and recording pages, against the production handler and SQLite. Only
 * transport delays and lost/failed replies are injected. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/media-keep-web.test.tsx
 * happy-dom does not decode media; nothing here plays or deletes anything.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import {
  clearRestoredKeepReviews,
  confirmKeepRelease,
  keepMedia,
  previewKeepRelease,
} from '../src/server/media-keep.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { keepUiFixture, type KeepUiFixture } from './helpers/media-keep-ui.ts'
import { conversionFixture, convert } from './helpers/combined-conversion.ts'
import { act, useState, type ReactNode } from 'react'
import { QueryClient } from '@tanstack/react-query'

type Browser = Awaited<ReturnType<typeof browser>>
const HEX32 = /^[a-f0-9]{32}$/
const open = async (f: KeepUiFixture, element: () => ReactNode, hooks?: Hooks) =>
  browser(f as never, element, hooks)
const controls = (b: Browser) =>
  Array.from(
    b.win.document.querySelectorAll('[role="group"].media-keep'),
  ) as unknown as HTMLElement[]
const control = (b: Browser, label: string) =>
  controls(b).find((g) => g.querySelector('h3')?.textContent?.trim() === label)
const within = (g: HTMLElement | undefined, text: string) =>
  g
    ? (Array.from(g.querySelectorAll('button')).find((x) => x.textContent?.trim() === text) as
        HTMLButtonElement | undefined)
    : undefined
const press = async (b: Browser, label: string, text: string) => {
  const target = within(control(b, label), text)
  assert.ok(target, `Missing ${text} in ${label}: ${control(b, label)?.textContent}`)
  await activate(b, target)
}
/** A pointer or remote activation focuses the control before it acts. */
const activate = async (b: Browser, target: unknown) => {
  await act(async () => (target as HTMLElement).focus())
  await b.fire(target, 'click')
}
const lines = (b: Browser, label: string) => control(b, label)?.textContent ?? ''
const writes = (b: Browser) =>
  b.sent.filter((s) => s.method === 'POST' && s.path.startsWith('/api/manage/media-keep'))
const reads = (b: Browser) =>
  b.sent.filter((s) => s.method === 'GET' && s.path.startsWith('/api/manage/media-keep'))
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
const TITLE = 'Title · Keep show'
const EPISODE = 'Episode · S1 E1 · Chapter 1'
const FILM = 'Title · Keep film'

test('review regression: a lost episode keep retains exact recovery across the page season selector', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    f.store.run("INSERT INTO episodes VALUES ('show-s2e1','show',2,1,'Second season opener')")
    await f.only(f.ownerId)
    let lose = true
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15000 } },
    })
    c.t.after(() => client.clear())
    const b = await titlePage(f, 'show', {
      queryClient: client,
      after(path, method, response) {
        if (lose && method === 'POST' && path === '/api/manage/media-keep/keep') {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await b.settle(() => !!b.buttonNamed('S1 E1 · Chapter 1'), 'episodes')
    await b.click('S1 E1 · Chapter 1')
    await b.settle(() => /Not permanently kept/.test(lines(b, EPISODE)), 'episode state')
    await press(b, EPISODE, 'Keep permanently')
    await b.settle(() => !!within(control(b, EPISODE), 'Send the same keep again'), 'unknown')
    const exact = writes(b)[0].body
    assert.doesNotMatch(lines(b, EPISODE), /Not permanently kept/)
    await b.type(b.query('select[aria-label="Season"]')!, '2')
    assert.ok(within(control(b, EPISODE), 'Send the same keep again'))
    await press(b, EPISODE, 'Send the same keep again')
    await b.settle(
      () => /a keep is set on this episode directly/.test(lines(b, EPISODE)),
      'receipt',
    )
    assert.deepEqual(writes(b)[1].body, exact)
    assert.equal(f.keeps().length, 1)
  } finally {
    await c.done()
  }
})

test('collapsing Manage title keeps a started keep and its exact unknown outcome mounted', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    let lose = true
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15000 } },
    })
    c.t.after(() => client.clear())
    const b = await titlePage(f, 'show', {
      queryClient: client,
      after(path, method, response) {
        if (lose && method === 'POST' && path === '/api/manage/media-keep/keep') {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    const manage = () => b.query<HTMLDetailsElement>('details.manage-title')!
    await b.settle(() => !!manage(), 'manage title disclosure')
    assert.equal(manage().open, false)
    await act(async () => {
      manage().open = true
    })
    await b.settle(() => !!b.buttonNamed('S1 E1 · Chapter 1'), 'episodes')
    await b.click('S1 E1 · Chapter 1')
    await b.settle(() => /Not permanently kept/.test(lines(b, EPISODE)), 'episode state')
    assert.ok(manage().contains(control(b, EPISODE)!))
    await press(b, EPISODE, 'Keep permanently')
    await b.settle(() => !!within(control(b, EPISODE), 'Send the same keep again'), 'unknown')
    const exact = writes(b)[0].body
    await act(async () => {
      manage().open = false
    })
    assert.equal(manage().open, false)
    assert.ok(within(control(b, EPISODE), 'Send the same keep again'))
    await act(async () => {
      manage().open = true
    })
    assert.doesNotMatch(lines(b, EPISODE), /Not permanently kept/)
    await press(b, EPISODE, 'Send the same keep again')
    await b.settle(
      () => /a keep is set on this episode directly/.test(lines(b, EPISODE)),
      'receipt',
    )
    assert.deepEqual(writes(b)[1].body, exact)
    assert.equal(writes(b).length, 2)
    assert.equal(f.keeps().length, 1)
  } finally {
    await c.done()
  }
})

test('review regression: an unknown file keep cannot reuse the old cache in Version labels', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    let lose = true
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 15000 } },
    })
    c.t.after(() => client.clear())
    const b = await titlePage(f, 'film', {
      queryClient: client,
      after(path, method, response) {
        if (lose && method === 'POST' && path === '/api/manage/media-keep/keep') {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await b.settle(() => /Not permanently kept/.test(lines(b, 'File · Version 1')), 'file')
    await press(b, 'File · Version 1', 'Keep permanently')
    await b.settle(() => /did not confirm/.test(lines(b, 'File · Version 1')), 'unknown')
    assert.doesNotMatch(lines(b, 'File · Version 1'), /Not permanently kept/)
    const toggles = Array.from(b.win.document.querySelectorAll('button')).filter(
      (x) => x.textContent?.trim() === 'Permanent protection',
    )
    await b.fire(toggles[0], 'click')
    await b.settle(
      () =>
        /a keep is set on this file directly/.test(lines(b, 'Permanent protection · Version 1')),
      'fresh labels status',
    )
    assert.equal(
      within(control(b, 'Permanent protection · Version 1'), 'Keep permanently'),
      undefined,
    )
    assert.equal(writes(b).length, 1)
    assert.ok(within(control(b, 'File · Version 1'), 'Send the same keep again'))
  } finally {
    await c.done()
  }
})

test('review regression: a failed title refetch cannot discard an unresolved keep', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    let lose = true,
      failTitle = 0
    const b = await titlePage(f, 'show', {
      before(path, method) {
        if (failTitle && path === '/api/titles/show' && method === 'GET')
          return json(
            { error: failTitle === 503 ? 'Temporary title failure' : 'Restricted title' },
            failTitle,
          )
      },
      after(path, method, response) {
        if (lose && method === 'POST' && path === '/api/manage/media-keep/keep') {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await b.settle(() => /Not permanently kept/.test(lines(b, TITLE)), 'title')
    await press(b, TITLE, 'Keep permanently')
    await b.settle(() => !!within(control(b, TITLE), 'Send the same keep again'), 'unknown')
    const exact = writes(b)[0].body
    failTitle = 503
    await b.fire(b.query('button[aria-label="Mark watched: Chapter 3"]'), 'click')
    await b.settle(
      () => /Temporary title failure/.test(b.container.textContent ?? ''),
      'failed refetch',
    )
    assert.ok(within(control(b, TITLE), 'Send the same keep again'))
    await press(b, TITLE, 'Send the same keep again')
    await b.settle(() => /a keep is set on this title directly/.test(lines(b, TITLE)), 'recovered')
    assert.deepEqual(writes(b)[1].body, exact)
    // Definite access/not-found refusals must still hide the cached title.
    failTitle = 404
    await b.fire(b.query('button[aria-label="Mark watched: Chapter 3"]'), 'click')
    await b.settle(() => /Restricted title/.test(b.container.textContent ?? ''), 'access refusal')
    assert.equal(control(b, TITLE), undefined)
  } finally {
    await c.done()
  }
})

test('review regression: web and Samsung reject contradictory protection flags', async () => {
  const { readKeepStatus: web } = await import('../src/components/media-keep.tsx')
  const { readKeepStatus: tv } = await import('../clients/tizen/media-keep.ts')
  const scope = { kind: 'title' as const, id: 'show' }
  const status = {
    target: { ...scope, name: 'Show', combined: false },
    kept: false,
    effectiveKept: true,
    protectedByAnotherScope: false,
    changedByYou: false,
    revision: 0,
  }
  assert.throws(() => web(status, scope), /could not read/)
  assert.throws(() => tv(status, scope), /could not read/)
})

/** Lets a test unmount the whole page while a request is in flight. */
let hostVisible: (value: boolean) => void = () => {}
function Host({ page }: { page: ReactNode }) {
  const [visible, setVisible] = useState(true)
  hostVisible = setVisible
  return visible ? page : <p>Elsewhere</p>
}

async function titlePage(f: KeepUiFixture, titleId: string, hooks?: Hooks) {
  const { TitlePage } = await import('../src/components/pages.tsx')
  const b = await open(f, () => <TitlePage id={titleId} />, hooks)
  return b
}

test('a native administrator reaches title, known-episode and file scopes; keeps are positive single writes', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    const b = await titlePage(f, 'show')
    c.t.after(b.cleanup)
    await b.settle(() => /Not permanently kept/.test(lines(b, TITLE)), 'title status')
    // Taken once the page's own reads (other panels) have settled.
    const before = await f.guarded()
    // Every read carries the explicit captured profile and one strict scope.
    assert.deepEqual(
      reads(b).map((r) => r.path),
      ['/api/manage/media-keep?kind=title&id=show'],
    )
    await press(b, TITLE, 'Keep permanently')
    await b.settle(() => /Kept permanently: a keep is set/.test(lines(b, TITLE)), 'title kept')
    assert.equal(writes(b).length, 1)
    const body = writes(b)[0].body!
    assert.deepEqual(body.scope, { kind: 'title', id: 'show' })
    assert.equal(body.expectedRevision, 0)
    assert.match(String(body.requestId), HEX32)
    assert.equal(body.note, '')
    assert.match(lines(b, TITLE), /Only the protection record changed/)
    assert.equal(focused(b), 'Review removing this keep', 'focus moves to the surviving control')
    assert.equal(within(control(b, TITLE), 'Keep permanently'), undefined, 'never a toggle')

    // A known native episode inherits the title keep and still allows its own keep.
    await b.click('S1 E1 · Chapter 1')
    await b.settle(() => /Protected by another keep/.test(lines(b, EPISODE)), 'episode inherited')
    assert.doesNotMatch(lines(b, EPISODE), /title/i, 'inherited scope is not enumerated')
    await press(b, EPISODE, 'Keep permanently')
    await b.settle(() => /Kept permanently: a keep is set/.test(lines(b, EPISODE)), 'episode kept')
    assert.deepEqual(writes(b)[1].body!.scope, { kind: 'episode', id: 'show-e1' })
    assert.notEqual(writes(b)[1].body!.requestId, body.requestId, 'a new intent has a new ID')
    // Its file is protected through the title and the episode, and can be kept itself.
    const fileLabel = 'File · Version 1'
    await b.settle(() => /Protected by another keep/.test(lines(b, fileLabel)), 'file status')
    await press(b, fileLabel, 'Keep permanently')
    await b.settle(() => /a keep is set on this file directly/.test(lines(b, fileLabel)), 'file')
    assert.deepEqual(writes(b)[2].body!.scope, { kind: 'file', id: 'show-e1-file' })
    assert.deepEqual(
      f.keeps().map((k) => [k.scope, k.scope_id, k.kept, k.revision]),
      [
        ['episode', 'show-e1', 1, 1],
        ['file', 'show-e1-file', 1, 1],
        ['title', 'show', 1, 1],
      ],
    )
    assert.equal(writes(b).length, 3)
    for (const read of reads(b)) assert.match(read.path, /^\/api\/manage\/media-keep\?kind=\w+&id=/)
    assert.deepEqual(await f.guarded(), before, 'only keep metadata changed')
  } finally {
    await c.done()
  }
})

test('removal is reviewed: safe choice first, X/Escape cancel, acknowledgement, inherited protection stays', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    const owner = f.fresh
    keepMedia(f.store, owner, {
      scope: { kind: 'title', id: 'film' },
      expectedRevision: 0,
      requestId: id(),
    })
    const b = await titlePage(f, 'film')
    c.t.after(b.cleanup)
    await b.settle(() => /Kept permanently/.test(lines(b, FILM)), 'film kept')
    const before = await f.guarded()
    // File versions of the film inherit the title keep; none is shown as unprotected.
    await b.settle(
      () => /Protected by another keep/.test(lines(b, 'File · Version 1')),
      'film file inherited',
    )
    await press(b, FILM, 'Review removing this keep')
    await b.settle(() => !!b.query('dialog[open]'), 'review')
    assert.equal(writes(b).length, 1, 'one preview request')
    assert.equal(focused(b), 'Keep current protection', 'the safe choice is focused')
    const dialog = () => b.query<HTMLElement>('dialog[open]')
    assert.match(dialog()!.textContent!, /does not remove media or viewing history/)
    const remove = () => within(dialog()!, 'Remove this keep')!
    assert.equal(remove().disabled, true, 'acknowledgement is required')
    await b.fire(dialog(), 'cancel')
    await b.settle(() => !dialog(), 'Escape closes an unconfirmed review')
    assert.equal(focused(b), 'Review removing this keep')
    await press(b, FILM, 'Review removing this keep')
    await b.settle(() => !!dialog(), 'second review')
    await b.fire(b.query('button[aria-label="Close dialog"]'), 'click')
    await b.settle(() => !dialog(), 'X closes an unconfirmed review')
    assert.equal(writes(b).length, 2, 'cancelling sends nothing')
    assert.deepEqual(
      f.keeps().map((k) => k.kept),
      [1],
    )
    await press(b, FILM, 'Review removing this keep')
    await b.settle(() => !!dialog(), 'third review')
    await b.fire(dialog()!.querySelector('input[type="checkbox"]'), 'click')
    await activate(b, remove())
    await b.settle(() => /Not permanently kept/.test(lines(b, FILM)), 'removed')
    assert.equal(writes(b).length, 4)
    assert.match(
      writes(b)[3].path,
      /^\/api\/manage\/media-keep\/release-previews\/[a-f0-9]{32}\/confirm$/,
    )
    assert.deepEqual(writes(b)[3].body, { digest: writes(b)[3].body!.digest, acknowledge: true })
    assert.match(lines(b, FILM), /Nothing was deleted/)
    assert.equal(focused(b), 'Keep permanently', 'focus moves when Remove disappears')
    assert.deepEqual(await f.guarded(), before)
  } finally {
    await c.done()
  }
})

test('refused reviews keep the note draft: expiry, stale revision and a restore that drops reviews', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    keepMedia(f.store, f.fresh, {
      scope: { kind: 'title', id: 'film' },
      expectedRevision: 0,
      requestId: id(),
    })
    const b = await titlePage(f, 'film')
    c.t.after(b.cleanup)
    await b.settle(() => /Kept permanently/.test(lines(b, FILM)), 'film kept')
    const note = control(b, FILM)!.querySelector(
      'input[type="text"]',
    ) as unknown as HTMLInputElement
    await b.type(note, 'Archive copy')
    const dialog = () => b.query<HTMLElement>('dialog[open]')
    const attempt = async (spoil: () => void, expected: RegExp) => {
      await press(b, FILM, 'Review removing this keep')
      await b.settle(() => !!dialog(), 'review')
      assert.match(dialog()!.textContent!, /Note: Archive copy/)
      spoil()
      await b.fire(dialog()!.querySelector('input[type="checkbox"]'), 'click')
      await activate(b, within(dialog()!, 'Remove this keep'))
      await b.settle(() => !dialog() && expected.test(lines(b, FILM)), `refusal ${expected}`)
      assert.match(lines(b, FILM), /Kept permanently/, 'protection stays on')
      const input = control(b, FILM)!.querySelector(
        'input[type="text"]',
      ) as unknown as HTMLInputElement
      assert.equal(input.value, 'Archive copy', 'the draft is retained')
    }
    await attempt(
      () => f.store.run('UPDATE media_keep_previews SET expires_at=1'),
      /Review removal again/,
    )
    await attempt(() => clearRestoredKeepReviews(f.store.db), /review is unavailable/)
    // A newer removal and keep by another administrator makes this review stale.
    await attempt(() => keepRelease(f), /Review removal again/)
    assert.deepEqual(
      f.keeps().map((k) => [k.kept, k.revision]),
      [[1, 3]],
    )
  } finally {
    await c.done()
  }
})
/** Another administrator removes and re-keeps the film behind the open review. */
function keepRelease(f: KeepUiFixture) {
  f.store.run("UPDATE profiles SET disabled=0 WHERE id='deputy'")
  const deputy = () => ({ ...f.fresh(), id: 'deputy', name: 'Deputy' })
  const current = f.store.one(
    "SELECT revision FROM media_keep_current WHERE scope='title' AND scope_id='film'",
  )!.revision as number
  const review = previewKeepRelease(f.store, deputy, {
    scope: { kind: 'title', id: 'film' },
    expectedRevision: current,
  })
  confirmKeepRelease(f.store, deputy, review.id, { digest: review.digest, acknowledge: true })
  keepMedia(f.store, deputy, {
    scope: { kind: 'title', id: 'film' },
    expectedRevision: current + 1,
    requestId: id(),
  })
}

test('a lost keep reply keeps the exact request; only exact retry or reload resolves it', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    const plan: (null | 'lose' | 'refuse' | 'fail-read' | 'unreadable' | 'server-error')[] = []
    const b = await titlePage(f, 'film', {
      before: (path, method) => {
        const next = plan[0]
        if (path.startsWith('/api/manage/media-keep') && next === 'refuse' && method === 'POST') {
          plan.shift()
          return json({ error: 'Media protection changed. Reload before saving.' }, 409)
        }
        if (path === '/api/manage/media-keep' && method === 'GET' && next === 'fail-read') {
          plan.shift()
          return json({ error: 'Temporarily unavailable.' }, 503)
        }
        if (
          path.startsWith('/api/manage/media-keep') &&
          method === 'POST' &&
          next === 'server-error'
        ) {
          plan.shift()
          return json({ error: 'Internal error.' }, 500)
        }
      },
      after: (path, method, response) => {
        const next = plan[0]
        if (path.startsWith('/api/manage/media-keep') && method === 'POST' && next === 'lose') {
          plan.shift()
          throw new TypeError('Failed to fetch')
        }
        if (
          path.startsWith('/api/manage/media-keep') &&
          method === 'POST' &&
          next === 'unreadable'
        ) {
          plan.shift()
          return new Response('{"status":', { status: 201, headers: response.headers })
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await b.settle(() => /Not permanently kept/.test(lines(b, FILM)), 'film status')
    plan.push('lose')
    await press(b, FILM, 'Keep permanently')
    await b.settle(
      () => /did not confirm whether this keep was saved/.test(lines(b, FILM)),
      'unknown',
    )
    assert.equal(f.keeps().length, 1, 'the lost reply was in fact applied')
    assert.equal(focused(b), 'Send the same keep again')
    assert.equal(within(control(b, FILM), 'Keep permanently'), undefined)
    assert.equal(within(control(b, FILM), 'Review removing this keep'), undefined)
    const first = writes(b)[0].body
    // An injected 500 and an unreadable 2xx stay unknown; the body never changes.
    plan.push('server-error')
    await press(b, FILM, 'Send the same keep again')
    await b.settle(() => /still did not confirm/.test(lines(b, FILM)), 'still unknown')
    plan.push('unreadable')
    await press(b, FILM, 'Send the same keep again')
    await b.settle(() => writes(b).length === 3 && !b.buttonNamed('Sending…'), 'unreadable')
    assert.match(lines(b, FILM), /did not confirm whether this keep was saved/)
    // A definite refusal of a retry cannot prove what happened to the first attempt.
    plan.push('refuse')
    await press(b, FILM, 'Send the same keep again')
    await b.settle(() => /That retry was refused/.test(lines(b, FILM)), 'refused retry')
    assert.match(lines(b, FILM), /did not confirm whether this keep was saved/)
    assert.equal(focused(b), 'Reload protection')
    plan.push('fail-read')
    await press(b, FILM, 'Reload protection')
    await b.settle(() => /could not reload this protection/.test(lines(b, FILM)), 'failed reload')
    assert.match(lines(b, FILM), /did not confirm whether this keep was saved/)
    // The exact retry replays the stored decision once.
    await press(b, FILM, 'Send the same keep again')
    await b.settle(() => /This keep was already saved/.test(lines(b, FILM)), 'replayed')
    assert.equal(writes(b).length, 5)
    for (const write of writes(b)) assert.deepEqual(write.body, first, 'the exact body every time')
    assert.equal(f.changes(), 1, 'applied at most once')
    assert.equal(focused(b), 'Review removing this keep')
  } finally {
    await c.done()
  }
})

test('a lost confirmation keeps the review open and undismissable; a replay reports the newer keep', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    keepMedia(f.store, f.fresh, {
      scope: { kind: 'title', id: 'film' },
      expectedRevision: 0,
      requestId: id(),
    })
    let lose = 0
    const b = await titlePage(f, 'film', {
      after: (path, method, response) => {
        if (/\/confirm$/.test(path) && lose > 0) {
          lose--
          throw new TypeError('Failed to fetch')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await b.settle(() => /Kept permanently/.test(lines(b, FILM)), 'kept')
    await press(b, FILM, 'Review removing this keep')
    const dialog = () => b.query<HTMLElement>('dialog[open]')
    await b.settle(() => !!dialog(), 'review')
    await b.fire(dialog()!.querySelector('input[type="checkbox"]'), 'click')
    lose = 1
    await activate(b, within(dialog()!, 'Remove this keep'))
    await b.settle(
      () => /did not confirm whether this keep was removed/.test(dialog()?.textContent ?? ''),
      'unknown',
    )
    assert.equal(focused(b), 'Confirm this removal again')
    assert.equal(within(dialog()!, 'Keep current protection'), undefined)
    assert.equal(b.query<HTMLButtonElement>('button[aria-label="Close dialog"]')!.disabled, true)
    await b.fire(dialog(), 'cancel')
    assert.ok(dialog(), 'Escape does not discard the unknown outcome')
    // Another administrator keeps it again before the retry.
    f.store.run("UPDATE profiles SET disabled=0 WHERE id='deputy'")
    keepMedia(f.store, () => ({ ...f.fresh(), id: 'deputy' }), {
      scope: { kind: 'title', id: 'film' },
      expectedRevision: 2,
      requestId: id(),
    })
    await activate(b, within(dialog()!, 'Confirm this removal again'))
    await b.settle(() => !dialog(), 'resolved')
    assert.match(lines(b, FILM), /a later change has replaced it/)
    assert.match(
      lines(b, FILM),
      /Kept permanently: a keep is set on this title directly by an administrator/,
    )
    const confirms = writes(b).filter((w) => /\/confirm$/.test(w.path))
    assert.equal(confirms.length, 2)
    assert.deepEqual(confirms[0], confirms[1], 'exactly the same confirmation')
    assert.equal(f.changes(), 3, 'the old removal was never reapplied')
  } finally {
    await c.done()
  }
})

test('busy presses send one request and lock conflicting choices; late answers after unmount are ignored', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    let release: () => void = () => {}
    let held = false
    const gate = () => new Promise<void>((done) => (release = done))
    const { TitlePage } = await import('../src/components/pages.tsx')
    const b = await open(f, () => <Host page={<TitlePage id="show" />} />, {
      before: async (path, method) => {
        if (held && path === '/api/manage/media-keep/keep' && method === 'POST') await gate()
      },
    })
    c.t.after(b.cleanup)
    await b.settle(() => /Not permanently kept/.test(lines(b, TITLE)), 'section')
    await b.click('S1 E1 · Chapter 1')
    await b.settle(() => /Not permanently kept/.test(lines(b, EPISODE)), 'episode')
    held = true
    await press(b, EPISODE, 'Keep permanently')
    await b.settle(() => !!within(control(b, EPISODE), 'Keeping…'), 'busy')
    await press(b, EPISODE, 'Keeping…')
    await press(b, EPISODE, 'Keeping…')
    assert.equal(writes(b).length, 1, 'repeated presses are ignored')
    const activated = within(control(b, EPISODE), 'Keeping…')!
    assert.equal(activated.getAttribute('aria-disabled'), 'true')
    assert.equal(focused(b), 'Keeping…', 'focus stays on the activated control')
    assert.equal(b.buttonNamed('S1 E2 · Chapter 2')!.disabled, true, 'episode choice is locked')
    release()
    await b.settle(() => /a keep is set on this episode directly/.test(lines(b, EPISODE)), 'kept')
    assert.equal(b.buttonNamed('S1 E2 · Chapter 2')!.disabled, false)
    // A write still in flight when the page goes away may apply; its answer changes nothing shown.
    await b.click('S1 E2 · Chapter 2')
    await b.settle(() => /Not permanently kept/.test(lines(b, 'Episode · S1 E2 · Chapter 2')), 'e2')
    await press(b, 'Episode · S1 E2 · Chapter 2', 'Keep permanently')
    await b.settle(() => writes(b).length === 2, 'second write sent')
    await act(async () => hostVisible(false))
    release()
    await b.settle(() => f.keeps().length === 2, 'the original request applied')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(b.container.textContent, 'Elsewhere', 'no late update reaches another view')
    held = false
    await act(async () => hostVisible(true))
    await b.settle(() => /Not permanently kept/.test(lines(b, TITLE)), 'remounted')
    assert.equal(writes(b).length, 2, 'nothing is replayed silently')
  } finally {
    await c.done()
  }
})

test('only native administrators see controls; viewers, demo and sample titles send no keep request', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    const loaded = (b: Browser) => !!b.query('#title-tab-details')
    for (const profile of ['viewer']) {
      await f.only(profile)
      const b = await titlePage(f, 'film')
      await b.settle(() => loaded(b), `${profile} title`)
      await new Promise((r) => setTimeout(r, 50))
      assert.equal(controls(b).length, 0)
      assert.doesNotMatch(b.container.textContent!, /Permanent protection/)
      assert.equal(reads(b).length + writes(b).length, 0)
      await b.cleanup()
    }
    // A sample title is never a keep target, even for an administrator.
    f.store.run("UPDATE titles SET sample=1 WHERE id='family'")
    await f.only(f.ownerId)
    const sample = await titlePage(f, 'family')
    await sample.settle(() => loaded(sample), 'sample title')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(controls(sample).length, 0)
    assert.equal(sample.buttonNamed('Permanent protection'), undefined)
    assert.equal(reads(sample).length, 0)
    await sample.cleanup()
    f.store.run("UPDATE titles SET sample=0 WHERE id='family'")
    // An age-limited administrator sees permitted titles; a hidden target is
    // unreadable (never "not protected") and offers no keep.
    await f.only('limited')
    const limited = await titlePage(f, 'family')
    await limited.settle(
      () => /Not permanently kept/.test(lines(limited, 'Title · Family film')),
      'limited',
    )
    await limited.cleanup()
    const { MediaKeepControl } = await import('../src/components/media-keep.tsx')
    const hidden = await open(f, () => (
      <MediaKeepControl scope={{ kind: 'title', id: 'film' }} label="Title · hidden" />
    ))
    await hidden.settle(
      () => /could not read this protection/.test(lines(hidden, 'Title · hidden')),
      'hidden',
    )
    assert.doesNotMatch(lines(hidden, 'Title · hidden'), /Not permanently kept|Keep film/)
    assert.equal(within(control(hidden, 'Title · hidden'), 'Keep permanently'), undefined)
    assert.ok(within(control(hidden, 'Title · hidden'), 'Read protection again'))
    assert.equal(writes(hidden).length, 0)
    await hidden.cleanup()
    assert.equal(f.changes(), 0)
  } finally {
    await c.done()
  }
})

test('the demo household never sees keep controls', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t, { demo: true })
    await f.only('demo-owner')
    const b = await titlePage(f, 'film')
    c.t.after(b.cleanup)
    await b.settle(() => !!b.query('#title-tab-details'), 'demo title')
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(controls(b).length, 0)
    assert.equal(reads(b).length + writes(b).length, 0)
  } finally {
    await c.done()
  }
})

test('recording scope: a trimmed copy inherits its source; keeping a copy never keeps the source', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    const { RecordingPage } = await import('../src/components/recordings.tsx')
    const page = async (recordingId: string) => {
      const b = await open(f, () => <RecordingPage id={recordingId} />)
      await b.settle(
        () => !!control(b, 'This recording') && !/Checking/.test(lines(b, 'This recording')),
        'recording',
      )
      return b
    }
    const before = await f.guarded()
    let b = await page(f.recordings.copy)
    assert.match(lines(b, 'This recording'), /Not permanently kept/)
    assert.match(
      lines(b, 'This recording'),
      /Keeping a trimmed copy never keeps the recording it came from/,
    )
    await press(b, 'This recording', 'Keep permanently')
    await b.settle(
      () => /a keep is set on this recording directly/.test(lines(b, 'This recording')),
      'copy kept',
    )
    assert.deepEqual(writes(b)[0].body!.scope, { kind: 'recording', id: f.recordings.copy })
    await b.cleanup()
    b = await page(f.recordings.source)
    assert.match(
      lines(b, 'This recording'),
      /Not permanently kept/,
      'the source is not protected by its copy',
    )
    await press(b, 'This recording', 'Keep permanently')
    await b.settle(
      () => /a keep is set on this recording directly/.test(lines(b, 'This recording')),
      'source kept',
    )
    await b.cleanup()
    b = await page(f.recordings.copy)
    await press(b, 'This recording', 'Review removing this keep')
    const dialog = () => b.query<HTMLElement>('dialog[open]')
    await b.settle(() => !!dialog(), 'copy review')
    await b.fire(dialog()!.querySelector('input[type="checkbox"]'), 'click')
    await activate(b, within(dialog()!, 'Remove this keep'))
    await b.settle(() => /Protected by another keep/.test(lines(b, 'This recording')), 'inherited')
    assert.match(lines(b, 'This recording'), /Another keep still protects it/)
    assert.doesNotMatch(lines(b, 'This recording'), /Evening news/, 'the source is not named')
    assert.equal(focused(b), 'Keep permanently')
    await b.cleanup()
    const kept = Object.fromEntries(f.keeps().map((k) => [k.scope_id, [k.kept, k.revision]]))
    assert.deepEqual(kept, { [f.recordings.source]: [1, 1], [f.recordings.copy]: [0, 2] })
    assert.deepEqual(await f.guarded(), before)
  } finally {
    await c.done()
  }
})

test('version labels offer each file, including an offline one, by its catalogue file id', async () => {
  const c = context()
  try {
    const f = await keepUiFixture(c.t)
    await f.only(f.ownerId)
    f.store.run("UPDATE files SET present=0 WHERE id='film-b'")
    const b = await titlePage(f, 'film')
    c.t.after(b.cleanup)
    const labels = () => b.query<HTMLElement>('section[aria-label="Version labels"]')
    await b.settle(
      () => (labels()?.querySelectorAll('button[aria-expanded]').length ?? 0) === 2,
      'labels',
    )
    const toggles = Array.from(labels()!.querySelectorAll('button[aria-expanded]'))
    await activate(b, toggles[1])
    const label = 'Permanent protection · unavailable file'
    await b.settle(() => /Not permanently kept/.test(lines(b, label)), 'offline file')
    await press(b, label, 'Keep permanently')
    await b.settle(() => /a keep is set on this file directly/.test(lines(b, label)), 'kept')
    const write = writes(b).at(-1)!
    assert.deepEqual(write.body!.scope, { kind: 'file', id: 'film-b' })
    // A pending review keeps the control on screen.
    await press(b, label, 'Review removing this keep')
    await b.settle(() => !!b.query('dialog[open]'), 'review')
    assert.equal((toggles[1] as unknown as HTMLButtonElement).disabled, true)
  } finally {
    await c.done()
  }
})

test('a combined file is protected whole by its catalogue file id from any of its reviewed ranges', async () => {
  const c = context()
  try {
    const f = await conversionFixture(c.t)
    await convert(f)
    f.store.run("UPDATE profiles SET disabled=1 WHERE id='child'")
    f.store.run(
      'DELETE FROM device_accounts WHERE device_token=? AND account_id=(SELECT account_id FROM profiles WHERE id=?)',
      f.device,
      f.guestId,
    )
    const { TitlePage } = await import('../src/components/pages.tsx')
    const b = await browser(f, () => <TitlePage id="show" />)
    c.t.after(b.cleanup)
    await b.settle(() => !!b.buttonNamed('S1 E2 · Second'), 'episodes')
    const combined = (b2: Browser) =>
      controls(b2).find((g) => /whole combined file/.test(g.querySelector('h3')?.textContent ?? ''))
    // An episode range keep protects the entire combined source.
    await b.click('S1 E2 · Second')
    await b.settle(() => /Not permanently kept/.test(lines(b, 'Episode · S1 E2 · Second')), 'e2')
    await press(b, 'Episode · S1 E2 · Second', 'Keep permanently')
    await b.settle(
      () => /a keep is set on this episode directly/.test(lines(b, 'Episode · S1 E2 · Second')),
      'e2 kept',
    )
    await b.click('S1 E4 · Fourth')
    await b.settle(
      () => /Protected by another keep/.test(combined(b)?.textContent ?? ''),
      'combined inherited',
    )
    assert.match(
      combined(b)!.textContent!,
      /covers the whole physical file, including every reviewed episode range/,
    )
    const label = combined(b)!.querySelector('h3')!.textContent!.trim()
    await press(b, label, 'Keep permanently')
    await b.settle(() => /a keep is set on this file directly/.test(lines(b, label)), 'file kept')
    const write = writes(b).at(-1)!
    assert.deepEqual(
      write.body!.scope,
      { kind: 'file', id: f.fileId },
      'the catalogue file, never a range key',
    )
    // The same physical file seen from another range shows the same direct keep.
    await b.click('S1 E1 · Pilot')
    await b.settle(
      () => /a keep is set on this file directly/.test(combined(b)?.textContent ?? ''),
      'from e1',
    )
    assert.equal(writes(b).length, 2)
  } finally {
    await c.done()
  }
})
