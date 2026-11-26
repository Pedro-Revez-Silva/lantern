/**
 * Web library recovery controls (docs/library-quarantine.md) on the real
 * AutomationPanel, against the production handler, on-disk SQLite, generated
 * media and the actual compiled helper. Only transport delays and lost/failed
 * replies are injected. JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/media-quarantine-web.test.tsx
 * happy-dom decodes no media; this is not browser acceptance.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lstat } from 'node:fs/promises'
import { act } from 'react'
import { QueryClient } from '@tanstack/react-query'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import {
  quarantineFixture,
  releaseHelper,
  sha256,
  type QuarantineFixture,
} from './helpers/library-quarantine.ts'
import { detachGrant } from '../src/server/sessions.ts'
import { selectProfile } from '../src/server/domain.ts'

type Browser = Awaited<ReturnType<typeof browser>>
async function fixture(c: ReturnType<typeof context>) {
  const f = await quarantineFixture(c.t)
  // One profile on this device, so the web app selects it without a picker.
  detachGrant(
    f.store,
    f.device,
    f.store.one('SELECT account_id FROM profiles WHERE id=?', f.guestId)!.account_id,
  )
  f.store.run("UPDATE profiles SET disabled=1 WHERE id IN ('deputy','limited')")
  await selectProfile(f.store, f.device, f.ownerId)
  return f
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
const lifecycleReads = (b: Browser) =>
  b.sent.filter((s) => s.path.startsWith('/api/manage/media-lifecycle'))
const focused = (b: Browser) =>
  (b.win.document.activeElement as unknown as HTMLElement | null)?.textContent?.trim()
const button = (b: Browser, label: string | RegExp) => b.buttonNamed(label)
async function acknowledge(b: Browser) {
  const box = b.query<HTMLInputElement>('dialog input[type="checkbox"]')!
  await b.fire(box, 'click')
}
async function enable(b: Browser) {
  await b.settle(() => !!button(b, 'Review turning library recovery actions on'), 'policy control')
  await b.click('Review turning library recovery actions on')
  await b.settle(() => !!dialog(b)?.open, 'policy review')
  assert.match(dialog(b)!.textContent!, /Older or untracked players on this server are stopped/)
  assert.equal(focused(b), 'Cancel', 'the safe choice is focused first')
  await acknowledge(b)
  await b.click('Turn on')
  await b.settle(() => /Library recovery actions are on\./.test(section(b)), 'policy on')
  await b.settle(() => /Library recovery actionsOn\./.test(section(b)), 'policy summary')
}
const check = async (b: Browser, label: RegExp) => {
  const row = Array.from(b.win.document.querySelectorAll('label.collection-choice')).find((l) =>
    label.test(l.textContent ?? ''),
  )
  assert.ok(row, `missing ${label}: ${section(b)}`)
  await b.fire(row!.querySelector('input'), 'click')
}

test('review, cancel-first, confirm and exact recovery through the real page', async () => {
  const c = context()
  try {
    const f = await fixture(c)
    const hash = await sha256(f.paths.alpha)
    const b = await open(f)
    c.t.after(b.cleanup)
    await enable(b)
    await b.settle(() => /Alpha/.test(section(b)), 'candidates')
    await check(b, /^Alpha/)
    await b.click('Review moving 1 selected file(s)')
    await b.settle(() => !!dialog(b)?.open, 'quarantine review')
    assert.match(dialog(b)!.textContent!, /1 caption file\(s\)/)
    assert.match(dialog(b)!.textContent!, /Nothing is permanently deleted/)
    assert.equal(focused(b), 'Cancel')
    // Confirm stays disabled until acknowledged; Cancel discards the review safely.
    assert.equal(button(b, 'Move these files')!.disabled, true)
    await b.click('Cancel')
    await b.settle(() => !dialog(b), 'cancelled')
    assert.equal(await sha256(f.paths.alpha), hash)
    await b.click('Review moving 1 selected file(s)')
    await b.settle(() => !!dialog(b)?.open, 'review again')
    await acknowledge(b)
    await b.click('Move these files')
    await b.settle(() => /Retained in recovery storage\./.test(section(b)), 'moved')
    assert.equal(await lstat(f.paths.alpha).catch(() => null), null)
    await b.settle(() => !!button(b, 'Review recovery'), 'recovery control')
    await b.click('Review recovery')
    await b.settle(() => !!dialog(b)?.open, 'recovery review')
    assert.match(dialog(b)!.textContent!, /exact original library locations/)
    await acknowledge(b)
    await b.click('Return these files')
    await b.settle(
      () => /^Recovered\./m.test(section(b)) || /Recovered\. /.test(section(b)),
      'recovered',
    )
    assert.equal(await sha256(f.paths.alpha), hash)
    for (const s of lifecycleReads(b)) assert.equal(/films\/|private-recovery/.test(s.path), false)
    assert.equal(text(b).includes(f.root), false)
  } finally {
    await releaseHelper()
    await c.done()
  }
})

test('a lost confirmation keeps the exact request; dialog cannot be dismissed; double presses send once', async () => {
  const c = context()
  try {
    const f = await fixture(c)
    let lose = true
    let failAutomation = false
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    })
    c.t.after(() => client.clear())
    const b = await open(f, {
      queryClient: client,
      before(path) {
        if (failAutomation && path === '/api/manage/automation')
          return new Response(JSON.stringify({ error: 'Automation is unavailable.' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          })
      },
      after(path, method, response) {
        if (lose && method === 'POST' && /quarantine-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          lose = false
          throw new TypeError('Lost committed reply')
        }
        return response
      },
    })
    c.t.after(b.cleanup)
    await enable(b)
    await b.settle(() => /Beta/.test(section(b)), 'candidates')
    await check(b, /^Beta/)
    await b.click('Review moving 1 selected file(s)')
    await b.settle(() => !!dialog(b)?.open, 'review')
    await acknowledge(b)
    const confirm = button(b, 'Move these files')!
    await act(async () => {
      confirm.click()
      confirm.click()
    })
    await b.settle(() => !!button(b, 'Send the same confirmation again'), 'unknown outcome')
    const confirms = writes(b).filter(
      (s) => s.path.endsWith('/confirm') && s.path.includes('quarantine'),
    )
    assert.equal(confirms.length, 1, 'a double press sends once')
    // X, Escape and the backdrop cannot discard an unresolved confirmation.
    assert.equal(b.query<HTMLButtonElement>('dialog .icon-button')!.disabled, true)
    await act(async () => {
      dialog(b)!.dispatchEvent(new b.win.Event('cancel', { cancelable: true }) as unknown as Event)
    })
    assert.equal(dialog(b)?.open, true)
    // An AutomationControls refresh failure never unmounts the pending review.
    failAutomation = true
    await act(async () => {
      await client.refetchQueries({ queryKey: ['automation'] }).catch(() => {})
    })
    await b.settle(() => /Automation is unavailable/.test(text(b)), 'automation error state')
    assert.equal(dialog(b)?.open, true)
    assert.ok(button(b, 'Send the same confirmation again'))
    await b.click('Send the same confirmation again')
    await b.settle(() => !dialog(b), 'resolved by the exact retry')
    const sent = writes(b).filter(
      (s) => s.path.endsWith('/confirm') && s.path.includes('quarantine'),
    )
    assert.equal(sent.length, 2)
    assert.deepEqual(sent[1].body, sent[0].body)
    assert.equal(sent[1].path, sent[0].path)
    assert.match(section(b), /Retained in recovery storage/)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM media_quarantine_operations')!.n, 1)
    assert.equal(await lstat(f.paths.beta).catch(() => null), null)
  } finally {
    await releaseHelper()
    await c.done()
  }
})

test('viewers and age-limited administrators make no library recovery requests', async () => {
  const c = context()
  try {
    const f = await fixture(c)
    f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.ownerId)
    const b = await open(f)
    c.t.after(b.cleanup)
    await b.settle(() => /Keep things moving/.test(text(b)), 'automation')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(lifecycleReads(b).length, 0)
    assert.equal(b.query('section.library-recovery'), null)
  } finally {
    await releaseHelper()
    await c.done()
  }
})

test('a late reply after unmount is discarded; the durable operation is found on a later visit', async () => {
  const c = context()
  try {
    const f = await fixture(c)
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
        if (method === 'POST' && /quarantine-previews\/[a-f0-9]{32}\/confirm$/.test(path)) {
          held = true
          await gate
        }
        return response
      },
    })
    await enable(b)
    await b.settle(() => /Beta/.test(section(b)), 'candidates')
    await check(b, /^Beta/)
    await b.click('Review moving 1 selected file(s)')
    await b.settle(() => !!dialog(b)?.open, 'review')
    await acknowledge(b)
    await b.click('Move these files')
    await b.settle(() => held, 'held reply')
    await b.cleanup()
    release()
    await new Promise((r) => setTimeout(r, 300))
    assert.equal(errors.length, 0, 'no update after unmount')
    const later = await open(f)
    c.t.after(later.cleanup)
    await later.settle(() => /Retained in recovery storage/.test(section(later)), 'durable status')
    assert.equal(writes(later).length, 0, 'a later visit sends nothing on its own')
  } finally {
    await releaseHelper()
    await c.done()
  }
})
