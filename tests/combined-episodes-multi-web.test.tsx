/**
 * Web registration panel for more than two reviewed episode ranges, against
 * the production handler (docs/combined-episode-segments.md). JSX needs Bun:
 *   bun test --preload ./tests/helpers/bun-vite-url.mjs ./tests/combined-episodes-multi-web.test.tsx
 * happy-dom does not decode media; the server-side tests decode the chunks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectProfile } from '../src/server/domain.ts'
import type { Title } from '../src/lib/types.ts'
import {
  SEGMENT_MODE_REASON,
  parseClock,
  type CombinedPreview,
  type CombinedReceipt,
} from '../src/lib/combined-episodes.ts'
import { MULTI_PARTS, candidate, combinedFixture } from './helpers/combined-episodes.ts'
import { browser, context, singleProfile } from './helpers/combined-web.tsx'

const FILE = /Show\.S01E01-E04\.mov/
type Browser = Awaited<ReturnType<typeof browser>>
async function multi(c: ReturnType<typeof context>) {
  const f = await combinedFixture(c.t, { parts: MULTI_PARTS, name: 'Show.S01E01-E04' })
  f.store.run(
    "INSERT INTO episodes VALUES ('show-e5','show',1,5,'Fifth'),('show-e6','show',1,6,'Sixth')",
  )
  singleProfile(f)
  return f
}
async function toForm(b: Browser) {
  await b.settle(() => !!b.buttonNamed(/Register a multi-episode file/), 'panel')
  await b.click(/Register a multi-episode file/)
  await b.settle(() => !!b.buttonNamed(/Shows/), 'library')
  await b.click(/Shows/)
  await b.settle(() => !!b.buttonNamed(/^\s*Show$/), 'root folder')
  await b.click(/^\s*Show$/)
  await b.settle(() => !!b.buttonNamed(FILE), 'candidate')
  await b.click(FILE)
  await b.settle(() => !!b.query('form[aria-label="Reviewed episode ranges"]'), 'range form')
}
const rows = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('form fieldset')).map((fieldset) => {
    const inputs = Array.from(fieldset.querySelectorAll('input[type="text"]'))
    return {
      legend: fieldset.querySelector('legend')!.textContent,
      select: fieldset.querySelector('select') as unknown as HTMLSelectElement,
      start: inputs[0] as unknown as HTMLInputElement,
      end: inputs[1] as unknown as HTMLInputElement,
    }
  })
const values = (b: Browser) =>
  rows(b).map((r) => [r.legend, r.select.value, r.start.value, r.end.value])
async function fill(b: Browser, index: number, episodeId: string, start: string, end: string) {
  const row = rows(b)[index]
  await b.type(row.select, episodeId)
  await b.type(row.start, start)
  await b.type(row.end, end)
}
const RANGES = {
  A: ['show-e1', '1.75', '7.75'],
  B: ['show-e2', '0:10.000', '17.833333'],
  C: ['show-e4', '17.833333', '0:27.083333'],
  D: ['show-e5', '29.083333', '35.25'],
} as const

test(
  'web registration of four ranges: explicit rows, add/remove keeps choices, every cut and gap reviewed, lost-reply replay',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await multi(c)
    const title = await f.json<Title>('GET', 'titles/show')
    let lose = false
    const { CombinedEpisodes } = await import('../src/components/combined-episodes.tsx')
    const b = await browser(f, () => <CombinedEpisodes title={title} />, {
      after: (path, _method, response) => {
        if (lose && path.endsWith('/confirm')) {
          lose = false
          throw new TypeError('network connection lost')
        }
        return response
      },
    })
    try {
      await toForm(b)
      const writes = () => b.sent.filter((r) => r.method !== 'GET').length
      const before = writes()
      const text = () => b.container.textContent ?? ''
      const add = () => b.click('Add a range')
      const removeRange = async (n: number) => {
        const button = b.query<HTMLButtonElement>(`button[aria-label="Remove range ${n}"]`)
        assert.ok(button, `Remove range ${n}`)
        await b.fire(button, 'click')
      }
      // Two empty rows; nothing preselected; the minimum cannot be removed.
      assert.deepEqual(values(b), [
        ['Range 1', '', '', ''],
        ['Range 2', '', '', ''],
      ])
      assert.equal(b.buttonNamed('Review ranges')!.disabled, true)
      assert.equal(
        b.query<HTMLButtonElement>('button[aria-label="Remove range 1"]')!.disabled,
        true,
      )
      assert.match(text(), /2 of 8 ranges/)
      await fill(b, 0, ...RANGES.A)
      await fill(b, 1, ...RANGES.B)
      // A new row is empty and receives focus.
      await add()
      assert.equal(rows(b).length, 3)
      assert.equal(b.win.document.activeElement, rows(b)[2].select)
      assert.deepEqual(values(b)[2], ['Range 3', '', '', ''])
      // A duplicate episode is flagged and blocks the review.
      await fill(b, 2, 'show-e1', '20', '21')
      assert.match(text(), /Each range needs a different episode/)
      assert.equal(b.buttonNamed('Review ranges')!.disabled, true)
      assert.deepEqual(
        rows(b).map((r) => r.select.getAttribute('aria-invalid')),
        ['true', 'false', 'true'],
      )
      await add()
      await fill(b, 3, ...RANGES.C)
      // Removing a middle row keeps every other row's choices, in order.
      await removeRange(3)
      assert.deepEqual(values(b), [
        ['Range 1', ...RANGES.A],
        ['Range 2', ...RANGES.B],
        ['Range 3', ...RANGES.C],
      ])
      assert.equal(b.win.document.activeElement, b.buttonNamed('Add a range'))
      assert.doesNotMatch(text(), /Each range needs a different episode/)
      await add()
      await fill(b, 3, ...RANGES.D)
      // The bound is eight rows; extra empty rows are removed again.
      for (let n = 5; n <= 8; n++) await add()
      assert.equal(rows(b).length, 8)
      assert.equal(b.buttonNamed('Add a range')!.disabled, true)
      assert.match(text(), /8 of 8 ranges/)
      assert.equal(b.buttonNamed('Review ranges')!.disabled, true, 'empty rows block review')
      for (let n = 8; n >= 5; n--) await removeRange(n)
      assert.deepEqual(values(b), [
        ['Range 1', ...RANGES.A],
        ['Range 2', ...RANGES.B],
        ['Range 3', ...RANGES.C],
        ['Range 4', ...RANGES.D],
      ])
      assert.equal(writes(), before, 'typing, adding and removing never write')
      assert.equal(b.buttonNamed('Review ranges')!.disabled, false)

      await b.fire(b.query('form[aria-label="Reviewed episode ranges"]'), 'submit')
      await b.settle(() => !!b.query('dialog[open]'), 'review dialog')
      // Exactly the explicit decisions were sent, in row order.
      const sent = b.sent.find((r) => r.method === 'POST' && r.path.endsWith('/previews'))!
      assert.deepEqual(sent.body!.ranges, [
        { episodeId: 'show-e1', start: 1.75, end: 7.75 },
        { episodeId: 'show-e2', start: 10, end: 17.833333 },
        { episodeId: 'show-e4', start: 17.833333, end: 27.083333 },
        { episodeId: 'show-e5', start: 29.083333, end: 35.25 },
      ])
      const dialog = b.query<HTMLDialogElement>('dialog[open]')!
      for (const frames of ['18–89', '117–210', '211–321', '346–419'])
        assert.match(dialog.textContent ?? '', new RegExp(`exact frames ${frames}`))
      const layout = Array.from(
        dialog.querySelectorAll('ol[aria-label="Whole file in source order"] li'),
      ).map((li) => li.textContent)
      assert.deepEqual(layout, [
        'Not played (before range 1): frames 0–17 · 0:00.250–0:01.750',
        'Range 1 · S1 E1: frames 18–89 · 0:01.750–0:07.750',
        'Not played (between ranges 1 and 2): frames 90–116 · 0:07.750–0:10.000',
        'Range 2 · S1 E2: frames 117–210 · 0:10.000–0:17.833',
        'No gap: range 3 starts at frame 211, exactly where range 2 ends.',
        'Range 3 · S1 E4: frames 211–321 · 0:17.833–0:27.083',
        'Not played (between ranges 3 and 4): frames 322–345 · 0:27.083–0:29.083',
        'Range 4 · S1 E5: frames 346–419 · 0:29.083–0:35.250',
        'Not played (after range 4): frames 420–443 · 0:35.250–0:37.250',
      ])
      assert.match(dialog.textContent ?? '', /makes all 4 episodes unavailable/)
      assert.equal(
        (b.win.document.activeElement as unknown as HTMLElement)?.textContent,
        'Keep unregistered',
      )
      assert.equal(b.buttonNamed('Register all 4 ranges')!.disabled, true, 'needs acknowledgement')
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      lose = true
      await b.click('Register all 4 ranges')
      await b.settle(() => !!b.buttonNamed('Confirm this review again'), 'unknown outcome')
      assert.equal(f.count('combined_episode_sets'), 1)
      assert.equal(b.buttonNamed('Keep unregistered'), undefined)
      await b.fire(b.query('dialog[open]'), 'cancel')
      assert.ok(b.query('dialog[open]'), 'still open while unknown')
      await b.click('Confirm this review again')
      await b.settle(() => !b.query('dialog[open]'), 'replayed')
      assert.match(text(), /Registered 4 reviewed ranges \(already saved\)/)
      await b.settle(() => /Fifth: 0:29\.083–0:35\.250/.test(text()), 'listed')
      for (const line of [
        'Pilot: 0:01.750–0:07.750',
        'Second: 0:10.000–0:17.833',
        'Fourth: 0:17.833–0:27.083',
      ])
        assert.ok(text().includes(line), line)
      assert.equal(f.count('episode_file_segments'), 4)
      // The form resets to two empty rows.
      assert.equal(b.query('form[aria-label="Reviewed episode ranges"]'), null)
    } finally {
      await b.cleanup()
      await c.done()
    }
  },
)

test(
  'web multi-range review: busy controls, stale history and a changed profile refuse visibly with no registration',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await multi(c)
    const title = await f.json<Title>('GET', 'titles/show')
    let gate: Promise<void> | null = null
    let release = () => {}
    const { CombinedEpisodes } = await import('../src/components/combined-episodes.tsx')
    const statuses: number[] = []
    const b = await browser(f, () => <CombinedEpisodes title={title} />, {
      before: async (path, method) => {
        if (gate && method === 'POST' && path.endsWith('/previews')) await gate
      },
      after: (path, _method, response) => {
        if (path.endsWith('/confirm')) statuses.push(response.status)
        return response
      },
    })
    try {
      await toForm(b)
      await fill(b, 0, ...RANGES.A)
      await fill(b, 1, ...RANGES.B)
      await b.click('Add a range')
      await fill(b, 2, ...RANGES.C)
      const submit = () => b.fire(b.query('form[aria-label="Reviewed episode ranges"]'), 'submit')
      // While the exact-frame check runs, no row or file control can change the draft.
      gate = new Promise<void>((r) => {
        release = r
      })
      await submit()
      await b.settle(() => !!b.buttonNamed('Checking exact frames…'), 'busy')
      for (const name of ['Add a range', 'Choose another file', 'Checking exact frames…'])
        assert.equal(b.buttonNamed(name)!.disabled, true, name)
      for (let n = 1; n <= 3; n++)
        assert.equal(
          b.query<HTMLButtonElement>(`button[aria-label="Remove range ${n}"]`)!.disabled,
          true,
        )
      release()
      gate = null
      await b.settle(() => !!b.query('dialog[open]'), 'review')
      assert.ok(b.buttonNamed('Register all 3 ranges'))
      // History of the third episode recorded after the review: refused, visible, nothing written.
      f.store.run(
        "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES ('dormant','show-e4','show',1,9,0)",
      )
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      await b.click('Register all 3 ranges')
      await b.settle(() => !b.query('dialog[open]'), 'refused review closes')
      assert.equal(statuses.at(-1), 409)
      assert.match(b.query<HTMLElement>('[role="alert"]')?.textContent ?? '', /viewing history/)
      assert.equal(f.count('combined_episode_sets'), 0)
      // The draft is kept for correction.
      assert.deepEqual(values(b), [
        ['Range 1', ...RANGES.A],
        ['Range 2', ...RANGES.B],
        ['Range 3', ...RANGES.C],
      ])
      f.store.run("DELETE FROM progress WHERE item_id='show-e4'")
      // A profile change on this device between review and confirmation.
      await submit()
      await b.settle(() => !!b.query('dialog[open]'), 'second review')
      f.store.run(
        "INSERT INTO profiles (id,account_id,name,avatar) SELECT 'second',account_id,'Second','blue' FROM profiles WHERE id=?",
        f.ownerId,
      )
      await selectProfile(f.store, f.device, 'second')
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      await b.click('Register all 3 ranges')
      await b.settle(() => !b.query('dialog[open]'), 'profile refusal closes')
      // The refused reply (409) makes the app re-read its profile state: the
      // stale profile's draft and review are withdrawn, never applied.
      const confirmAt = b.sent
        .map((r) => r.method === 'POST' && r.path.endsWith('/confirm'))
        .lastIndexOf(true)
      assert.equal(statuses.at(-1), 409)
      assert.ok(
        b.sent.slice(confirmAt).some((r) => r.method === 'GET' && r.path === '/api/bootstrap'),
        'profile state re-read',
      )
      assert.equal(b.query('form[aria-label="Reviewed episode ranges"]'), null)
      assert.doesNotMatch(b.container.textContent ?? '', /Registered \d+ reviewed ranges/)
      assert.equal(f.count('combined_episode_sets'), 0)
      assert.equal(f.count('episode_file_segments'), 0)
    } finally {
      release()
      await b.cleanup()
      await c.done()
    }
  },
)

test(
  'web player opens the third and fourth ranges by identity, Auto only, saving on their own clocks',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await multi(c)
    const page = await candidate(f)
    const video = page.entries.find((e) => e.kind === 'video' && FILE.test(e.name))
    assert.ok(video && video.kind === 'video' && video.token)
    const preview = await f.json<CombinedPreview>(
      'POST',
      'manage/combined-episodes/previews',
      {
        candidateId: video.token,
        titleId: 'show',
        ranges: Object.values(RANGES).map(([episodeId, start, end]) => ({
          episodeId,
          start: parseClock(start)!,
          end: parseClock(end)!,
        })),
      },
      201,
    )
    const receipt = await f.json<CombinedReceipt>(
      'POST',
      `manage/combined-episodes/previews/${preview.id}/confirm`,
      { digest: preview.digest, acknowledge: true },
    )
    const { PlayerPage } = await import('../src/components/player.tsx')
    for (const [episode, frames] of [
      ['show-e4', 111],
      ['show-e5', 74],
    ] as const) {
      const segmentId = receipt.segments.find((s) => s.episodeId === episode)!.segmentId
      const b = await browser(f, () => <PlayerPage id="show" episode={episode} />)
      const playbacks = () => b.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
      const progress = () => b.sent.filter((r) => r.method === 'POST' && /progress$/.test(r.path))
      try {
        await b.settle(() => playbacks().length === 1, `${episode} playback`)
        const opened = playbacks()[0]
        assert.equal(opened.path, '/api/media-versions/show/playback')
        assert.deepEqual(
          [opened.body!.episodeId, opened.body!.fileId, opened.body!.segmentId],
          [episode, receipt.fileId, segmentId],
        )
        await b.settle(
          () => b.win.document.querySelectorAll('video track').length >= 3,
          'session tracks',
        )
        const sources = Array.from(b.win.document.querySelectorAll('video track')).map(
          (t) => t.getAttribute('src') ?? '',
        )
        assert.ok(
          sources.every((src) => src.startsWith('/api/playback/')),
          sources.join(' '),
        )
        assert.match(b.container.textContent ?? '', new RegExp(SEGMENT_MODE_REASON.slice(0, 40)))
        const v = b.query<HTMLVideoElement>('video')!
        await b.fire(v, 'loadedmetadata')
        v.currentTime = 2.5 + 1024 / 48000
        await b.fire(v, 'pause')
        await b.settle(() => progress().length > 0, `${episode} save`)
        const save = progress().at(-1)!.body!
        assert.deepEqual([save.segmentId, save.itemId, save.position], [segmentId, episode, 2.5])
        assert.ok(Math.abs(Number(save.duration) - frames / 12) < 1e-6)
        await b.settle(
          () =>
            f.store.one(
              'SELECT position FROM episode_segment_progress WHERE segment_id=?',
              segmentId,
            )?.position === 2.5,
          `${episode} saved`,
        )
      } finally {
        await b.cleanup()
      }
    }
    assert.equal(f.count('episode_segment_progress'), 2)
    assert.equal(f.count(`media_version_progress WHERE file_id='${receipt.fileId}'`), 0)
    await c.done()
  },
)
