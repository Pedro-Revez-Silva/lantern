/**
 * Web permanent-removal controls (docs/library-purge.md) on the real
 * AutomationPanel, against the production handler, on-disk SQLite, generated
 * media and the actual compiled helper. Only transport delays and lost,
 * failed or unreadable replies are injected; the recovery window is passed
 * with the test-only clock offset. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/media-purge-web.test.tsx
 * happy-dom decodes no media; this is not browser or device acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { act } from 'react'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import {
  quarantineFixture,
  releaseHelper,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import { afterWindow, itemDirectory } from './helpers/library-purge.ts'
import { detachGrant } from '../src/server/sessions.ts'
import { selectProfile } from '../src/server/domain.ts'
import { keepMedia } from '../src/server/media-keep.ts'
import { setPurgeFaultHook } from '../src/server/media-purge.ts'
import { id } from '../src/server/store.ts'

type Browser = Awaited<ReturnType<typeof browser>>
async function fixture(c: ReturnType<typeof context>) {
  const f = await quarantineFixture(c.t)
  detachGrant(
    f.store,
    f.device,
    f.store.one('SELECT account_id FROM profiles WHERE id=?', f.guestId)!.account_id,
  )
  f.store.run("UPDATE profiles SET disabled=1 WHERE id IN ('deputy','limited')")
  await selectProfile(f.store, f.device, f.ownerId)
  await f.enable()
  const op = (await f.quarantine([f.files.alpha.id])).receipt.operation.id as string
  return { f, op, item: await itemDirectory(f, op) }
}
const open = async (f: QuarantineFixture, hooks?: Hooks) => {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  return browser(f as never, () => <AutomationPanel />, hooks)
}
const text = (b: Browser) => b.container.textContent ?? ''
const section = (b: Browser) => b.query<HTMLElement>('section.library-recovery')?.textContent ?? ''
const dialog = (b: Browser) => b.query<HTMLDialogElement>('dialog')
const writes = (b: Browser) =>
  b.sent.filter((s) => s.method === 'POST' && s.path.startsWith('/api/manage/media-lifecycle'))
const purgeConfirms = (b: Browser) =>
  writes(b).filter((s) => /\/purge-previews\/[a-f0-9]{32}\/confirm$/.test(s.path))
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const button = (b: Browser, label: string | RegExp) => b.buttonNamed(label)
async function acknowledge(b: Browser) {
  await b.fire(b.query<HTMLInputElement>('dialog input[type="checkbox"]')!, 'click')
}
async function enablePurgeInPage(b: Browser) {
  await b.settle(() => !!button(b, 'Review turning permanent removal on'), 'purge control')
  assert.match(section(b), /Permanent removalOff\. Nothing is ever deleted\./)
  await b.click('Review turning permanent removal on')
  await b.settle(() => !!dialog(b)?.open, 'purge policy review')
  assert.match(dialog(b)!.textContent!, /at least 7 day\(s\)/)
  assert.match(dialog(b)!.textContent!, /Nothing is removed automatically/)
  assert.equal(focused(b), 'Cancel', 'the safe choice is focused first')
  await acknowledge(b)
  await b.click('Turn on permanent removal')
  await b.settle(() => /Reviewed permanent removal is on, after a 7-day/.test(section(b)), 'on')
}
async function openPurgeReview(b: Browser) {
  await b.click('Check status again')
  await b.settle(() => !!button(b, 'Review permanent removal'), 'purge offered')
  await b.click('Review permanent removal')
  await b.settle(() => !!dialog(b)?.open, 'purge review')
}

test('reviewed permanent removal: off by default, recovery window, cancel-first, acknowledgement, truthful result', async () => {
  const c = context()
  try {
    const { f, item } = await fixture(c)
    const b = await open(f)
    c.t.after(b.cleanup)
    await b.settle(() => /Retained in recovery storage/.test(section(b)), 'operation listed')
    assert.ok(!button(b, 'Review permanent removal'), 'off by default')
    await enablePurgeInPage(b)
    // Within the recovery window nothing is offered; the window's end is shown.
    await b.click('Check status again')
    await b.settle(() => /recovery window ends/.test(section(b)), 'window shown')
    assert.ok(!button(b, 'Review permanent removal'))
    afterWindow(f)
    await openPurgeReview(b)
    const review = dialog(b)!.textContent!
    assert.match(review, /cannot be undone/)
    assert.match(review, /Alpha/)
    assert.match(review, /Deletes 2 entries: 1 media file\(s\), 0 linked name\(s\), 1 caption/)
    assert.match(review, /not evidence that nobody wants these files/)
    assert.equal(focused(b), 'Cancel')
    assert.equal(button(b, 'Permanently delete these files')!.disabled, true)
    assert.match(review, /permanently deleted and cannot be recovered/)
    await b.click('Cancel')
    await b.settle(() => !dialog(b), 'cancelled')
    assert.equal(purgeConfirms(b).length, 0)
    assert.deepEqual((await readdir(item)).sort(), ['main', 'side-0'])
    await b.click('Review permanent removal')
    await b.settle(() => !!dialog(b)?.open, 'again')
    await acknowledge(b)
    await b.click('Permanently delete these files')
    await b.settle(() => /Permanently deleted\. /.test(section(b)), 'deleted')
    assert.match(section(b), /2 entries deleted, 0 still retained/)
    await b.settle(() => /Permanent removal · Permanently deleted/.test(section(b)), 'history')
    assert.deepEqual(await readdir(item), [])
    for (const s of b.sent.filter((x) => x.path.startsWith('/api/manage/media-lifecycle')))
      assert.equal(
        /films\/|private-recovery|\.hold-/.test(s.path + JSON.stringify(s.body ?? '')),
        false,
      )
    assert.equal(text(b).includes(f.root), false)
  } finally {
    await releaseHelper()
    await c.done()
  }
})

test('a lost or unreadable purge reply keeps the exact request; double presses send once; no optimistic success', async () => {
  const c = context()
  try {
    const { f, item } = await fixture(c)
    let mode: 'lose' | 'garble' | 'pass' = 'lose'
    const b = await open(f, {
      after(path, method, response) {
        if (method === 'POST' && /purge-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          if (mode === 'lose') {
            mode = 'garble'
            throw new TypeError('Lost committed reply')
          }
          if (mode === 'garble') {
            mode = 'pass'
            // Well-formed JSON for a different action: never shown as this result.
            return new Response(
              JSON.stringify({
                operation: {
                  action: 'recover',
                  entries: { total: 1, moved: 1, original: 0, unknown: 0 },
                  message: 'Not this operation.',
                },
                replayed: false,
                currentState: 'recovered',
              }),
              {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              },
            )
          }
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await enablePurgeInPage(b)
    afterWindow(f)
    await openPurgeReview(b)
    await acknowledge(b)
    const confirm = button(b, 'Permanently delete these files')!
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    await b.settle(() => !!button(b, 'Send the same confirmation again'), 'unknown outcome')
    assert.equal(purgeConfirms(b).length, 1, 'a double press sends once')
    assert.doesNotMatch(section(b), /Permanently deleted\. /, 'no optimistic success')
    // The unresolved confirmation cannot be dismissed.
    assert.equal(b.query<HTMLButtonElement>('dialog .icon-button')!.disabled, true)
    await act(async () => {
      dialog(b)!.dispatchEvent(new b.win.Event('cancel', { cancelable: true }) as unknown as Event)
    })
    assert.equal(dialog(b)?.open, true)
    // The removal did happen exactly once on the server.
    assert.deepEqual(await readdir(item), [])
    // An unreadable answer is still unconfirmed: the exact request remains.
    await b.click('Send the same confirmation again')
    await b.settle(() => /still did not confirm/.test(dialog(b)?.textContent ?? ''), 'unreadable')
    assert.equal(dialog(b)?.open, true)
    await b.click('Send the same confirmation again')
    await b.settle(() => !dialog(b), 'resolved by the exact retry')
    const sent = purgeConfirms(b)
    assert.equal(sent.length, 3)
    assert.deepEqual(sent[2].body, sent[0].body)
    assert.equal(sent[2].path, sent[0].path)
    assert.match(section(b), /Permanently deleted\. /)
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM media_quarantine_operations WHERE action='purge'")!.n,
      1,
    )
  } finally {
    await releaseHelper()
    await c.done()
  }
})

test('a keep added after review is a definite refusal; a keep mid-effect shows the honest partial result', async () => {
  const c = context()
  try {
    const { f, item } = await fixture(c)
    const b = await open(f)
    c.t.after(b.cleanup)
    await enablePurgeInPage(b)
    afterWindow(f)
    await openPurgeReview(b)
    const keep = keepMedia(f.store, f.owner, {
      scope: { kind: 'title', id: f.files.alpha.title_id },
      expectedRevision: 0,
      requestId: id(),
    })
    void keep
    await acknowledge(b)
    await b.click('Permanently delete these files')
    await b.settle(() => !dialog(b) && /Permanent protection prevents/.test(section(b)), 'refused')
    assert.deepEqual((await readdir(item)).sort(), ['main', 'side-0'])
    assert.ok(!button(b, 'Send the same confirmation again'))
    // Release the keep through its own reviewed flow, then a keep arrives mid-effect.
    const { confirmKeepRelease, previewKeepRelease } = await import('../src/server/media-keep.ts')
    const release = previewKeepRelease(f.store, f.owner, {
      scope: { kind: 'title', id: f.files.alpha.title_id },
      expectedRevision: f.store.one("SELECT revision FROM media_keep_current WHERE scope='title'")!
        .revision,
    })
    confirmKeepRelease(f.store, f.owner, release.id, { digest: release.digest, acknowledge: true })
    setPurgeFaultHook(f.store, (phase) => {
      if (phase !== 'after-receipt') return
      setPurgeFaultHook(f.store)
      keepMedia(f.store, f.owner, {
        scope: { kind: 'title', id: f.files.alpha.title_id },
        expectedRevision: f.store.one(
          "SELECT revision FROM media_keep_current WHERE scope='title'",
        )!.revision,
        requestId: id(),
      })
    })
    await openPurgeReview(b)
    await acknowledge(b)
    await b.click('Permanently delete these files')
    await b.settle(() => /Partly moved|Only some retained entries/.test(section(b)), 'partial')
    assert.match(section(b), /1 entry deleted, 1 still retained/)
    assert.match(section(b), /nothing deleted can be restored/)
    assert.deepEqual(await readdir(item), ['side-0'])
  } finally {
    await releaseHelper()
    await c.done()
  }
})

test('a late purge reply after unmount is discarded; the durable result is found on a later visit', async () => {
  const c = context()
  try {
    const { f } = await fixture(c)
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let held = false
    const errors: unknown[] = []
    const original = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args)
      original(...args)
    }
    c.t.after(() => {
      console.error = original
    })
    const b = await open(f, {
      async after(path, method, response) {
        if (method === 'POST' && /purge-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          held = true
          await gate
        }
        return response
      },
    })
    await enablePurgeInPage(b)
    afterWindow(f)
    await openPurgeReview(b)
    await acknowledge(b)
    await b.click('Permanently delete these files')
    await b.settle(() => held, 'held reply')
    await b.cleanup()
    release()
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(errors.length, 0, 'no update after unmount')
    const later = await open(f)
    c.t.after(later.cleanup)
    await later.settle(
      () => /Permanent removal · Permanently deleted/.test(section(later)),
      'durable result',
    )
    assert.equal(writes(later).length, 0, 'a later visit sends nothing on its own')
  } finally {
    await releaseHelper()
    await c.done()
  }
})
