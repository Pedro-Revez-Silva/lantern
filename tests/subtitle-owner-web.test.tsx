/**
 * Web subtitle owner requests (docs/subtitle-owner.md) against the production
 * handler, on-disk SQLite and the loopback fake owner. Only transport delays
 * and lost replies are injected. JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/subtitle-owner-web.test.tsx
 * No real owner, provider, model or media decoder is involved.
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
const PATH = '/api/manage/subtitle-owner'

async function fixture(t: { after: (fn: () => unknown) => void }) {
  await mkdir(resolve('.data/test-tmp'), { recursive: true })
  const scratch = realpathSync(await mkdtemp(resolve('.data/test-tmp/subtitle-owner-web-')))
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
  const account = await createAccount(store, 'owner-web', 'public-owner-fixture', 'Household')
  const raw = id() + id(),
    device = digest(raw)
  store.run('INSERT INTO devices (token,expires_at) VALUES (?,?)', device, Date.now() + 86400000)
  attachAccount(store, device, account)
  const admin = profiles(store, device)[0]
  await selectProfile(store, device, admin.id)
  // A second, non-administrator profile of the same household, disabled until switched to.
  store.run(
    "INSERT INTO profiles(id,account_id,name,avatar,is_manager,disabled) VALUES ('viewer',?,'Viewer','blue',0,1)",
    account,
  )
  store.run(
    "INSERT INTO titles (id,name,kind,age_rating,year) VALUES ('film','Fixture film','movie',12,2026)",
  )
  const media = join(root, 'Film (2026)', 'Film.mkv')
  await writeFile(media, 'fixture-media'.repeat(64))
  store.run(
    "INSERT INTO files (id,title_id,path,mime,duration) VALUES ('film-a','film',?,'video/x-matroska',60)",
    media,
  )
  const en = join(root, 'Film (2026)', 'Film.subtitler.en.srt')
  await writeFile(en, '1\n00:00:01,000 --> 00:00:03,000\nEnglish words.\n')
  store.run(
    "INSERT INTO subtitles (id,file_id,path,language,label) VALUES ('film-a-en','film-a',?,'en','English')",
    en,
  )
  const switchTo = async (profile: string) => {
    store.run(
      'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
      profile,
      account,
    )
    await selectProfile(store, device, profile)
  }
  return { store, raw, admin, root, switchTo }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
type Browser = Awaited<ReturnType<typeof browser>>

async function page(f: Fixture, hooks: Hooks) {
  const { SubtitleOwnerSection } = await import('../src/components/subtitle-owner.tsx')
  return browser(
    { store: f.store, raw: f.raw } as never,
    () => <SubtitleOwnerSection titleId="film" episodeId={null} />,
    hooks,
  )
}
const section = (b: Browser) =>
  b.win.document.querySelector('section') as unknown as HTMLElement | null
const text = (b: Browser) => section(b)?.textContent ?? ''
const dialog = (b: Browser) =>
  b.win.document.querySelector('dialog') as unknown as HTMLElement | null
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const press = async (b: Browser, label: string | RegExp) => {
  const button = b.buttonNamed(label)
  assert.ok(button, `Missing ${label}: ${b.container.textContent}`)
  assert.equal(button.disabled, false, `${label} is disabled`)
  await b.fire(button, 'click')
}

test('review, lost confirmation across unmount and profile switch, exact settle and paging', async () => {
  const c = context()
  try {
    const f = await fixture(c.t)
    const { resetSubtitleOwnerMemory } = await import('../src/components/subtitle-owner.tsx')
    resetSubtitleOwnerMemory()
    let hold: Promise<void> | null = null,
      release = () => {},
      lose = false
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    c.t.after(() => client.clear())
    const hooks: Hooks = {
      queryClient: client,
      async before(path, method) {
        if (hold && method === 'POST' && path.endsWith('/confirm')) await hold
      },
      after(path, method, response) {
        if (lose && method === 'POST' && path.endsWith('/confirm')) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    }
    let b = await page(f, hooks)
    c.t.after(() => b.cleanup())
    await b.settle(() => /Requests are off/.test(text(b)), 'status')
    await press(b, 'Turn requests on for this owner')
    await b.settle(() => !!b.buttonNamed('Generate a missing subtitle'), 'actions')
    await press(b, 'Generate a missing subtitle')
    await b.settle(() => !!b.query('form'), 'draft')
    // English already has a subtitle: generation for it is not offered.
    assert.match(text(b), /already has a en subtitle/)
    assert.equal(b.buttonNamed('Review this request')!.disabled, true)
    const language = b.query<HTMLSelectElement>('form select')!
    await b.type(language, 'pt-PT')
    assert.match(text(b), /Regional spelling and vocabulary for pt-PT were not checked/)
    await press(b, 'Review this request')
    await b.settle(() => !!dialog(b), 'review')
    // Safe choice first and focused; confirmation needs the acknowledgement.
    assert.equal(focused(b), 'Keep things as they are')
    assert.match(dialog(b)!.textContent ?? '', /pt-PT \(new\): A new subtitle may be added/)
    assert.match(dialog(b)!.textContent ?? '', /No paid work: nothing can be charged/)
    assert.equal(b.buttonNamed('Confirm')!.disabled, true)
    const reviewBody = b.sent.find(
      (s) => s.method === 'POST' && s.path === `${PATH}/reviews`,
    )!.body!
    assert.deepEqual(Object.keys(reviewBody).sort(), [
      'action',
      'captionId',
      'episodeId',
      'fileId',
      'language',
      'methods',
      'paid',
      'reason',
      'requestId',
      'titleId',
    ])
    assert.ok(!JSON.stringify(reviewBody).includes(f.root))
    await b.fire(dialog(b)!.querySelector('input[type="checkbox"]'), 'click')
    // The confirmation is in flight when the page goes away.
    hold = new Promise((r) => (release = r))
    lose = true
    await press(b, 'Confirm')
    await b.settle(() => /Sending a confirmation/.test(text(b)), 'recorded before sending')
    await b.unmount()
    release()
    await new Promise((r) => setTimeout(r, 300))
    hold = null
    const firstConfirms = b.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/confirm'))
    await b.cleanup()
    const requestId = (b.sent
      .find((s) => s.path.endsWith('/confirm'))!
      .path.match(/requests\/([a-f0-9]{32})/) ?? [])[1]!
    await subtitleOwnerRunSettled(f.store, requestId)
    // Another profile never sees this profile's late answer.
    await f.switchTo('viewer')
    client.clear() // A profile switch reloads the app state.
    let other = await page(f, hooks)
    await act(async () => new Promise((r) => setTimeout(r, 200)))
    assert.doesNotMatch(other.container.textContent ?? '', /did not confirm/)
    await other.cleanup()
    await f.switchTo(f.admin.id)
    client.clear()
    b = await page(f, hooks)
    await b.settle(
      () => /did not confirm whether the owner received/.test(text(b)),
      'unknown kept across unmount',
    )
    // A recent-list reload shows the request but does not settle the confirmation.
    await b.settle(() => /Completed/.test(text(b)), 'list')
    await act(async () => client.invalidateQueries())
    await act(async () => new Promise((r) => setTimeout(r, 200)))
    assert.match(text(b), /did not confirm whether the owner received/)
    // The exact request's status settles it.
    await press(b, 'Check this exact request')
    await b.settle(() => !/did not confirm whether the owner received/.test(text(b)), 'settled')
    assert.match(text(b), /Sampled check/)
    // Exactly one confirmation was ever sent; nothing was resent after the remount.
    assert.equal(firstConfirms.length, 1)
    assert.equal(b.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/confirm')).length, 0)
    // Paging through older requests with real rows.
    const row = f.store.one('SELECT * FROM subtitle_owner_requests WHERE id=?', requestId)!
    for (let i = 0; i < 11; i++)
      f.store.run(
        "INSERT INTO subtitle_owner_requests SELECT ?,profile_id,account_id,title_id,episode_id,file_id,caption_id,action,language,reason,methods,paid_allowed,ceiling_microusd,input_digest,owner_request,owner_digest,binding,review,digest,'failed','no_verified_caption',NULL,0,NULL,NULL,?,expires_at,confirmed_at,updated_at FROM subtitle_owner_requests WHERE id=?",
        digest(`older-${i}`).slice(0, 32),
        Number(row.created_at) - 1000 * (i + 1),
        requestId,
      )
    await act(async () => client.invalidateQueries())
    await b.settle(() => !!b.buttonNamed('Show older requests'), 'paging')
    const items = () =>
      b.win.document.querySelectorAll('ul[aria-label="Subtitle requests for this version"] > li')
        .length
    assert.equal(items(), 10)
    await press(b, 'Show older requests')
    await b.settle(() => items() === 12, 'second page')
  } finally {
    await c.done()
  }
})
