/**
 * Independent-review repair P2: an unresolved confirmation survives a cold
 * document reload (a fresh instance of the production component module with
 * this tab's sessionStorage carried over), is never replayed or settled by a
 * list, is never evicted, and a failed storage write is reported truthfully.
 * Production handler, on-disk SQLite, loopback fake owner; happy-dom, not a
 * browser. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/subtitle-owner-reload-web.test.tsx
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { QueryClient } from '@tanstack/react-query'
import { Store, id, digest } from '../src/server/store.ts'
import { attachAccount, createAccount, profiles, selectProfile } from '../src/server/domain.ts'
import { subtitleOwnerRunSettled } from '../src/server/subtitle-owner.ts'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'

const FAKE = resolve('tests/helpers/fake-subtitle-owner.mjs')
const KEY = 'lantern.subtitleOwner.pending'
const UNKNOWN = /did not confirm whether the owner received/

async function fixture(t: { after: (fn: () => unknown) => void }) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const scratch = realpathSync(await mkdtemp(resolve('.data/test-tmp/subtitle-owner-reload-')))
  t.after(() => rm(scratch, { recursive: true, force: true }))
  const root = join(scratch, 'media')
  await mkdir(join(root, 'Film (2026)'), { recursive: true })
  const config = join(scratch, 'owner.json')
  await writeFile(
    config,
    JSON.stringify({
      state: join(scratch, 'owner-state.json'),
      log: join(scratch, 'owner.log'),
      revision: 'a'.repeat(64),
    }),
  )
  const store = new Store(join(scratch, 'lantern.sqlite'), {
    mediaRoot: root,
    playbackCacheRoot: join(scratch, 'cache'),
    subtitleOwner: { command: FAKE, config, state: join(scratch, 'locks') },
  })
  t.after(() => store.close())
  const account = await createAccount(store, 'owner-reload', 'public-owner-fixture', 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const admin = profiles(store, device)[0]
  await selectProfile(store, device, admin.id)
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Fixture film','movie',12,2026)",
  )
  const media = join(root, 'Film (2026)', 'Film.mkv')
  await writeFile(media, 'fixture-media'.repeat(64))
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration) VALUES ('film-a','film',?,'video/x-matroska',60)",
    media,
  )
  return { store, raw, admin, root }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
type Browser = Awaited<ReturnType<typeof browser>>

let modules = 0
let restoreStorage = () => {}
/** A fresh module instance (as after a document load), with `stored` as this tab's record. */
async function page(f: Fixture, hooks: Hooks, stored: string | null = null, breakStorage = false) {
  const module = await import(`../src/components/subtitle-owner.tsx?load=${++modules}`)
  let seeded = false
  return browser(
    { store: f.store, raw: f.raw } as never,
    () => {
      if (!seeded) {
        // The tab's storage survives the reload; seed it before the panel's first render.
        seeded = true
        if (stored !== null) sessionStorage.setItem(KEY, stored)
        if (breakStorage) {
          // Storage refuses writes (quota/privacy mode). Restored after the test.
          const prototype = Object.getPrototypeOf(sessionStorage) as Storage
          const original = prototype.setItem
          prototype.setItem = () => {
            throw new Error('QuotaExceededError')
          }
          restoreStorage = () => {
            prototype.setItem = original
          }
        }
      }
      return <module.SubtitleOwnerSection titleId="film" episodeId={null} />
    },
    hooks,
  )
}
const text = (b: Browser) =>
  (b.win.document.querySelector('section') as unknown as HTMLElement | null)?.textContent ?? ''
const dialog = (b: Browser) =>
  b.win.document.querySelector('dialog') as unknown as HTMLElement | null
const press = async (b: Browser, label: string | RegExp) => {
  const button = b.buttonNamed(label)
  assert.ok(button, `Missing ${label}: ${b.container.textContent}`)
  assert.equal(button.disabled, false, `${label} is disabled`)
  await b.fire(button, 'click')
}
async function reviewAndLoseConfirmation(b: Browser, hooks: { lose: boolean }) {
  await b.settle(() => /Requests are (off|on)/.test(text(b)), 'status')
  if (b.buttonNamed('Turn requests on for this owner'))
    await press(b, 'Turn requests on for this owner')
  await b.settle(() => !!b.buttonNamed('Generate a missing subtitle'), 'actions')
  await press(b, 'Generate a missing subtitle')
  await b.settle(() => !!b.query('form'), 'draft')
  await b.type(b.query<HTMLSelectElement>('form select')!, 'pt-PT')
  await press(b, 'Review this request')
  await b.settle(() => !!dialog(b), 'review')
  await b.fire(dialog(b)!.querySelector('input[type="checkbox"]'), 'click')
  hooks.lose = true
  await press(b, 'Confirm')
  await b.settle(() => UNKNOWN.test(text(b)), 'unknown outcome')
}
const confirms = (b: Browser) =>
  b.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/confirm')).length
const client = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })

test('a cold reload keeps an unknown confirmation until this exact request settles it', async () => {
  const c = context()
  try {
    const f = await fixture(c.t)
    const flags = { lose: false }
    let failStatus: 'none' | 'error' | 'malformed' = 'none'
    let wrongDigestOn: 'GET' | 'POST' | null = null
    const hooks: Hooks = {
      queryClient: client(),
      before(path, method) {
        if (method === 'GET' && /\/requests\/[a-f0-9]{32}$/.test(path) && failStatus !== 'none') {
          const kind = failStatus
          failStatus = 'none'
          return kind === 'error'
            ? Response.json({ error: 'Lantern could not complete this request.' }, { status: 500 })
            : Response.json({ id: 'not-a-request' })
        }
      },
      async after(path, method, response) {
        if (wrongDigestOn === method && /\/requests\/[a-f0-9]{32}(?:\/confirm)?$/.test(path)) {
          wrongDigestOn = null
          const receipt = await response.clone().json()
          return Response.json({
            ...receipt,
            digest: receipt.digest === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64),
          })
        }
        if (flags.lose && method === 'POST' && path.endsWith('/confirm')) {
          flags.lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    const first = await page(f, hooks)
    await reviewAndLoseConfirmation(first, flags)
    const stored = first.win.sessionStorage.getItem(KEY)!
    const record = JSON.parse(stored)
    assert.equal(record.version, 1)
    assert.equal(record.entries.length, 1)
    assert.deepEqual(Object.keys(record.entries[0]).sort(), [
      'digest',
      'paidAcknowledge',
      'profileId',
      'requestId',
    ])
    assert.ok(!stored.includes(f.root))
    const requestId = record.entries[0].requestId
    await subtitleOwnerRunSettled(f.store, requestId)
    await first.cleanup()
    // A fresh document: new module instance, same tab storage, same server state.
    const b = await page(f, { ...hooks, queryClient: client() }, stored)
    c.t.after(() => b.cleanup())
    await b.settle(() => UNKNOWN.test(text(b)), 'unknown restored after reload')
    await b.settle(() => /Completed/.test(text(b)), 'recent list')
    await act(async () => new Promise((r) => setTimeout(r, 200)))
    assert.match(text(b), UNKNOWN, 'a recent-list answer never settles it')
    assert.equal(confirms(b), 0, 'nothing is replayed after a reload')
    // A failed or unreadable status keeps the original uncertainty.
    for (const kind of ['error', 'malformed'] as const) {
      failStatus = kind
      await press(b, 'Check this exact request')
      await act(async () => new Promise((r) => setTimeout(r, 100)))
      assert.match(text(b), UNKNOWN, `${kind} status keeps the outcome unknown`)
    }
    // A well-formed receipt for this id with another review digest cannot
    // settle either an explicit status check or the identical POST retry.
    for (const method of ['GET', 'POST'] as const) {
      wrongDigestOn = method
      const label = method === 'GET' ? 'Check this exact request' : 'Confirm this same review again'
      await press(b, label)
      await b.settle(
        () => wrongDigestOn === null && !b.buttonNamed(label)?.disabled,
        'crossed reply handled',
      )
      assert.match(text(b), UNKNOWN, `${method} crossed digest remains unknown`)
      assert.equal(JSON.parse(b.win.sessionStorage.getItem(KEY)!).entries.length, 1)
    }
    // Only this exact request's status settles it, in memory and in tab storage.
    await press(b, 'Check this exact request')
    await b.settle(() => !UNKNOWN.test(text(b)), 'settled by exact status')
    assert.deepEqual(JSON.parse(b.win.sessionStorage.getItem(KEY)!).entries, [])
    assert.equal(confirms(b), 1, 'only the explicitly requested retry was sent')
  } finally {
    await c.done()
  }
})

test('a failed storage write is reported instead of promising reload recovery', async () => {
  const c = context()
  try {
    const f = await fixture(c.t)
    const flags = { lose: false }
    const hooks: Hooks = {
      queryClient: client(),
      after(path, method, response) {
        if (flags.lose && method === 'POST' && path.endsWith('/confirm')) {
          flags.lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    const b = await page(f, hooks, null, true)
    c.t.after(() => b.cleanup())
    await reviewAndLoseConfirmation(b, flags)
    assert.match(text(b), /could not save the confirmation for a page reload/)
    assert.equal(b.win.sessionStorage.getItem(KEY), null)
  } finally {
    restoreStorage()
    restoreStorage = () => {}
    await c.done()
  }
})

test('unresolved confirmations are never evicted; new confirmations wait instead', async () => {
  const c = context()
  try {
    const f = await fixture(c.t)
    const hex = (n: number, width: number) => n.toString(16).padStart(width, '0')
    const entries = Array.from({ length: 32 }, (_, i) => ({
      profileId: f.admin.id,
      requestId: hex(i + 1, 32),
      digest: hex(i + 1, 64),
      paidAcknowledge: false,
    }))
    const hooks: Hooks = { queryClient: client() }
    const b = await page(f, hooks, JSON.stringify({ version: 1, entries }))
    c.t.after(() => b.cleanup())
    await b.settle(
      () =>
        b.win.document.querySelectorAll('[aria-label="Unconfirmed subtitle requests"] > div')
          .length === 32,
      'every restored entry',
    )
    await b.settle(() => /Requests are (off|on)/.test(text(b)), 'status')
    if (b.buttonNamed('Turn requests on for this owner'))
      await press(b, 'Turn requests on for this owner')
    await b.settle(() => !!b.buttonNamed('Generate a missing subtitle'), 'actions')
    await press(b, 'Generate a missing subtitle')
    await b.type(b.query<HTMLSelectElement>('form select')!, 'pt-PT')
    await press(b, 'Review this request')
    await b.settle(() => !!dialog(b), 'review')
    await b.fire(dialog(b)!.querySelector('input[type="checkbox"]'), 'click')
    await press(b, 'Confirm')
    await b.settle(
      () => /Too many confirmations have an unknown outcome/.test(b.container.textContent ?? ''),
      'cap',
    )
    assert.equal(confirms(b), 0)
    assert.equal(JSON.parse(b.win.sessionStorage.getItem(KEY)!).entries.length, 32)
    assert.equal(
      b.win.document.querySelectorAll('[aria-label="Unconfirmed subtitle requests"] > div').length,
      32,
    )
  } finally {
    await c.done()
  }
})
