/** Real Automation/handler regressions for exact paged unknown-dismissal recovery. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { act } from 'react'
import { browser, context, type Hooks } from './helpers/combined-web.tsx'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

type Fixture = Awaited<ReturnType<typeof retentionFixture>>
type Browser = Awaited<ReturnType<typeof browser>>
const PATH = '/api/manage/recording-retention'
async function page(f: Fixture, hooks: Hooks) {
  const { AutomationPanel } = await import('../src/components/automation.tsx')
  return browser(
    { store: f.store, raw: f.devices.get(f.owner.id) } as never,
    () => <AutomationPanel />,
    hooks,
  )
}
const section = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('section')).find((s) =>
    /Recording retention/.test(s.querySelector('h2')?.textContent ?? ''),
  ) as unknown as HTMLElement
const text = (b: Browser) => section(b)?.textContent ?? ''
const dialog = (b: Browser) =>
  b.win.document.querySelector('dialog') as unknown as HTMLElement | null
const label = (b: Browser, title: string) =>
  Array.from(b.win.document.querySelectorAll('label'))
    .find((l) => l.textContent?.includes(title + ' ·'))
    ?.querySelector('input') as unknown as HTMLInputElement
async function press(b: Browser, name: string) {
  const button = b.buttonNamed(name)
  assert.ok(button, `Missing ${name}: ${text(b)}`)
  assert.equal(button.disabled, false)
  await act(async () => button.focus())
  await b.fire(button, 'click')
}

const cases = [
  {
    name: 'first-page pending control',
    all: false,
    later: false,
    applied: false,
    partial: false,
    failPage: false,
    settled: false,
  },
  {
    name: 'second-page pending target',
    all: false,
    later: true,
    applied: false,
    partial: false,
    failPage: false,
    settled: false,
  },
  {
    name: 'second-page applied target',
    all: false,
    later: true,
    applied: true,
    partial: false,
    failPage: false,
    settled: true,
  },
  {
    name: 'dismiss-all with only the first page decided',
    all: true,
    later: false,
    applied: false,
    partial: true,
    failPage: false,
    settled: false,
  },
  {
    name: 'dismiss-all applied across all pages',
    all: true,
    later: false,
    applied: true,
    partial: false,
    failPage: false,
    settled: true,
  },
  {
    name: 'unreadable second page preserves the exact request',
    all: false,
    later: true,
    applied: false,
    partial: false,
    failPage: true,
    settled: false,
  },
] as const
for (const scenario of cases)
  test(`unknown dismissal: ${scenario.name}`, async () => {
    const c = context()
    try {
      const f = await retentionFixture(c.t)
      await f.enable()
      f.store.run(
        'UPDATE profiles SET disabled=CASE WHEN id=? THEN 0 ELSE 1 END WHERE account_id=?',
        f.owner.id,
        f.owner.accountId,
      )
      const { resetRecordingRetentionMemory } =
        await import('../src/components/recording-retention.tsx')
      resetRecordingRetentionMemory()
      for (let n = 0; n < 25; n++) {
        const r = f.recording(f.owner.id, `Recovery target ${n}`)
        f.progress(r, f.owner.id, { at: Date.now() - 60 * DAY })
      }
      await f.configure()
      await f.pass()
      const p = (await f.proposals())[0],
        first = await f.proposal(p.id),
        second = await f.proposal(p.id, first.nextCursor)
      const target = scenario.later ? second.items[0] : first.items[0]
      if (scenario.partial)
        f.ok(
          await f.ret(`proposals/${p.id}/dismiss`, 'POST', {
            items: first.items.map((i: any) => i.recordingId),
            acknowledge: true,
          }),
        )
      const native = f.native(),
        archive = await f.archive()
      let send = false,
        checking = false,
        pageFailures = 0,
        checkedPages = 0
      const b = await page(f, {
        before(path, method) {
          if (send && method === 'POST' && path.endsWith('/dismiss') && !scenario.applied)
            throw new TypeError('fixture failure before dispatch')
          // This harness passes pathname (without the query) to hooks.
          if (checking && method === 'GET' && path === `${PATH}/proposals/${p.id}`) {
            checkedPages++
            if (scenario.failPage && checkedPages === 2) {
              pageFailures++
              return Response.json({ error: 'fixture unreadable page' }, { status: 503 })
            }
          }
        },
        after(path, method, response) {
          if (send && scenario.applied && method === 'POST' && path.endsWith('/dismiss'))
            throw new TypeError('fixture reply lost after dispatch')
          return response
        },
      })
      c.t.after(b.cleanup)
      await b.settle(() => !!section(b) && !/Checking recording retention/.test(text(b)), 'status')
      await press(b, 'Open proposal')
      await b.settle(() => !!label(b, first.items[0].title), 'first page')
      if (scenario.later) {
        await press(b, 'Show more proposed recordings')
        await b.settle(() => !!label(b, target.title), 'second page')
      }
      if (!scenario.all) await b.fire(label(b, target.title), 'click')
      await press(b, scenario.all ? 'Dismiss every waiting recording' : 'Dismiss selected')
      await b.settle(() => !!dialog(b), 'dismissal review')
      await b.fire(
        dialog(b)!.querySelector('input[type="checkbox"]') as unknown as HTMLInputElement,
        'click',
      )
      send = true
      await press(b, 'Dismiss')
      await b.settle(() => /did not confirm/.test(dialog(b)?.textContent ?? ''), 'unknown result')
      const sent = b.sent.filter((r) => r.method === 'POST' && r.path.endsWith('/dismiss'))
      checking = true
      await press(b, 'Check whether it was applied')
      await b.settle(
        () =>
          /Some recordings still wait|Those recordings are no longer|Whether it was applied is still unconfirmed/.test(
            text(b),
          ),
        'explicit check result',
      )
      assert.equal(
        !!dialog(b),
        !scenario.settled,
        'only every exact known target can settle an unknown outcome',
      )
      assert.equal(/Those recordings are no longer waiting/.test(text(b)), scenario.settled)
      if (scenario.failPage) assert.equal(pageFailures, 1, 'the failed page must actually be read')
      assert.equal(
        b.sent.filter((r) => r.method === 'POST' && r.path.endsWith('/dismiss')).length,
        sent.length,
        'a check never replays a write',
      )
      if (!scenario.applied)
        assert.equal(
          f.store.one(
            'SELECT state FROM recording_retention_proposal_items WHERE proposal_id=? AND recording_id=?',
            p.id,
            scenario.partial ? second.items[0].recordingId : target.recordingId,
          )!.state,
          'pending',
        )
      assert.equal(f.native(), native)
      assert.deepEqual(await f.archive(), archive)
    } finally {
      await c.done()
    }
  })
