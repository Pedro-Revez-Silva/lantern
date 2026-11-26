/**
 * Web panel for reviewed conversion of an already catalogued whole file into
 * episode ranges, against the production handler
 * (docs/existing-file-range-conversion.md). JSX needs Bun:
 *   bun test --timeout 60000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/combined-conversion-web.test.tsx
 * happy-dom does not decode media; the Node tests decode every chunk.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectProfile } from '../src/server/domain.ts'
import type { Title } from '../src/lib/types.ts'
import { CONVERSION_TEXT } from '../src/lib/combined-conversion.ts'
import { SEGMENT_MODE_REASON } from '../src/lib/combined-episodes.ts'
import { sha256 } from './helpers/combined-episodes.ts'
import { browser, context, singleProfile } from './helpers/combined-web.tsx'
import {
  confirmBody,
  convert,
  conversionFixture,
  segmentOf,
} from './helpers/combined-conversion.ts'

type Browser = Awaited<ReturnType<typeof browser>>
async function fixture(c: ReturnType<typeof context>) {
  const f = await conversionFixture(c.t)
  singleProfile(f)
  return f
}
async function toFile(b: Browser) {
  await b.settle(() => !!b.buttonNamed(/Convert a catalogued file/), 'panel')
  await b.click(/Convert a catalogued file/)
  await b.settle(() => !!b.buttonNamed(/Shows/), 'library')
  await b.click(/Shows/)
  await b.settle(() => !!b.buttonNamed(/^\s*Show$/), 'root folder')
  await b.click(/^\s*Show$/)
  await b.settle(
    () => !!b.query('button[aria-label="Review conversion of Show.S01E01.mov"]'),
    'catalogued file',
  )
}
async function toForm(b: Browser) {
  await toFile(b)
  await b.fire(b.query('button[aria-label="Review conversion of Show.S01E01.mov"]'), 'click')
  await b.settle(() => !!b.query('form[aria-label="Conversion ranges"]'), 'conversion form')
}
const rows = (b: Browser) =>
  Array.from(b.win.document.querySelectorAll('form[aria-label="Conversion ranges"] fieldset')).map(
    (fieldset) => {
      const inputs = Array.from(fieldset.querySelectorAll('input[type="text"]'))
      return {
        select: fieldset.querySelector('select') as unknown as HTMLSelectElement,
        start: inputs[0] as unknown as HTMLInputElement,
        end: inputs[1] as unknown as HTMLInputElement,
      }
    },
  )
const values = (b: Browser) => rows(b).map((r) => [r.select.value, r.start.value, r.end.value])
const RANGES = [
  ['show-e1', '1.75', '7.75'],
  ['show-e2', '0:10.000', '17.833333'],
  ['show-e4', '17.833333', '0:27.083333'],
  ['show-e5', '29.083333', '35.25'],
] as const
async function fillAll(b: Browser) {
  while (rows(b).length < RANGES.length) await b.click('Add a range')
  for (const [i, [episode, start, end]] of RANGES.entries()) {
    const row = rows(b)[i]
    await b.type(row.select, episode)
    await b.type(row.start, start)
    await b.type(row.end, end)
  }
}
const submit = (b: Browser) => b.fire(b.query('form[aria-label="Conversion ranges"]'), 'submit')

test(
  'a recovered conversion with a newly hidden former binding renders generic success without disclosing it',
  { timeout: 120000 },
  async () => {
    const c = context(),
      f = await fixture(c)
    f.store.run(
      "INSERT INTO titles(id,name,kind,year,age_rating) VALUES('private-former','Private Former Series','series',2020,18)",
    )
    f.store.run(
      "INSERT INTO episodes VALUES('private-former-episode','private-former',2,7,'Private Former Episode')",
    )
    const correction = await f.json<{ id: string; digest: string }>(
      'POST',
      'manage/file-bindings/previews',
      {
        fileId: f.fileId,
        expectedRevision: 0,
        targetTitleId: 'private-former',
        targetEpisodeId: 'private-former-episode',
        note: 'Synthetic correction',
      },
      201,
    )
    await f.json(
      'POST',
      `manage/file-bindings/previews/${correction.id}/confirm`,
      confirmBody(correction),
    )
    const title = await f.json<Title>('GET', 'titles/show')
    let lose = true
    const { CombinedEpisodes } = await import('../src/components/combined-episodes.tsx')
    const b = await browser(f, () => <CombinedEpisodes title={title} />, {
      after: (path, _method, response) => {
        if (lose && path.endsWith('/confirm')) {
          lose = false
          throw new TypeError('Synthetic lost conversion reply')
        }
        return response
      },
    })
    try {
      await toForm(b)
      await fillAll(b)
      await submit(b)
      await b.settle(() => !!b.query('dialog[open]'), 'conversion review')
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      await b.click('Convert into all 4 ranges')
      await b.settle(() => !!b.buttonNamed('Confirm this conversion again'), 'unknown outcome')
      f.store.run('UPDATE profiles SET age_limit=12 WHERE id=?', f.ownerId)
      await b.click('Confirm this conversion again')
      await b.settle(() => !b.query('dialog[open]'), 'recovered confirmation')
      await b.settle(
        () => /Converted from a catalogued whole episode/.test(b.container.textContent ?? ''),
        'masked registration summary',
      )
      const text = b.container.textContent ?? ''
      assert.match(text, /It was a catalogued whole episode/)
      assert.doesNotMatch(text, /Private Former Series|Private Former Episode|S2 E7/)
      assert.equal(f.count('combined_episode_conversions'), 1)
    } finally {
      await b.cleanup()
      await c.done()
    }
  },
)

test(
  'web conversion: old binding and provenance shown, nothing preselected, Keep first, lost reply confirms once',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await fixture(c)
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
      const text = () => b.container.textContent ?? ''
      const writes = () => b.sent.filter((r) => r.method !== 'GET').length
      const before = writes()
      assert.match(text(), /Currently catalogued as S1 E1 · Pilot of Show \(one whole episode\)/)
      assert.match(text(), /and its library scan record/)
      assert.match(text(), /2 sidecar caption files/)
      // Nothing is preselected, not even the file's current episode.
      assert.deepEqual(values(b), [
        ['', '', ''],
        ['', '', ''],
      ])
      assert.equal(b.buttonNamed('Review conversion')!.disabled, true)
      await fillAll(b)
      assert.equal(writes(), before, 'editing never writes')
      await submit(b)
      await b.settle(() => !!b.query('dialog[open]'), 'review dialog')
      const sent = b.sent.find((r) => r.method === 'POST' && r.path.endsWith('/conversions'))!
      assert.deepEqual(sent.body!.ranges, [
        { episodeId: 'show-e1', start: 1.75, end: 7.75 },
        { episodeId: 'show-e2', start: 10, end: 17.833333 },
        { episodeId: 'show-e4', start: 17.833333, end: 27.083333 },
        { episodeId: 'show-e5', start: 29.083333, end: 35.25 },
      ])
      assert.equal(typeof sent.body!.candidateId, 'string')
      assert.equal(JSON.stringify(sent.body).includes(f.root), false, 'no path is sent')
      const dialog = () => b.query<HTMLDialogElement>('dialog[open]')!
      const dialogText = () => dialog().textContent ?? ''
      assert.match(dialogText(), /NowS1 E1 · Pilot of Show: one whole episode/)
      assert.match(dialogText(), /After conversionShow: 4 reviewed ranges, never a whole episode/)
      for (const line of CONVERSION_TEXT.consequences) assert.ok(dialogText().includes(line), line)
      assert.ok(dialogText().includes(SEGMENT_MODE_REASON))
      const layout = Array.from(
        dialog().querySelectorAll('ol[aria-label="Whole file in source order"] li'),
      ).map((li) => li.textContent)
      assert.equal(layout.length, 9)
      assert.equal(layout[4], 'No gap: range 3 starts at frame 211, exactly where range 2 ends.')
      // Keep is first and focused; confirming needs the acknowledgement.
      assert.equal(
        (b.win.document.activeElement as unknown as HTMLElement)?.textContent,
        'Keep as it is',
      )
      const actions = Array.from(dialog().querySelectorAll('.inbox-actions button')).map(
        (x) => x.textContent,
      )
      assert.deepEqual(actions, ['Keep as it is', 'Convert into all 4 ranges'])
      assert.equal(b.buttonNamed('Convert into all 4 ranges')!.disabled, true)
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      lose = true
      await b.click('Convert into all 4 ranges')
      await b.settle(() => !!b.buttonNamed('Confirm this conversion again'), 'unknown outcome')
      assert.equal(f.count('combined_episode_conversions'), 1, 'applied once on the server')
      assert.equal(b.buttonNamed('Keep as it is'), undefined)
      // Escape, the backdrop and the X button cannot discard an unknown outcome.
      await b.fire(dialog(), 'cancel')
      await b.fire(dialog(), 'click', { clientX: -10, clientY: -10 })
      assert.ok(b.query('dialog[open]'), 'still open while unknown')
      assert.equal(b.query<HTMLButtonElement>('dialog[open] button[aria-label]')?.disabled, true)
      await b.click('Confirm this conversion again')
      await b.settle(() => !b.query('dialog[open]'), 'replayed')
      assert.match(
        text(),
        /Converted into 4 reviewed ranges \(already saved\)\. It was S1 E1 · Pilot of Show/,
      )
      await b.settle(
        () => /Converted from a catalogued whole episode \(S1 E1 · Pilot of Show\)/.test(text()),
        'listed',
      )
      assert.equal(f.count('combined_episode_conversions'), 1)
      assert.equal(f.count('episode_file_segments'), 4)
      assert.equal(
        f.store.one('SELECT episode_id FROM files WHERE id=?', f.fileId)!.episode_id,
        null,
      )
      assert.equal(b.query('form[aria-label="Conversion ranges"]'), null)
      assert.equal(await sha256(f.source.path), f.hashes.source)
    } finally {
      await b.cleanup()
      await c.done()
    }
  },
)

test(
  'web conversion refusals are visible and keep the draft; busy controls lock; a late reply after unmount is ignored',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await fixture(c)
    const title = await f.json<Title>('GET', 'titles/show')
    let gate: Promise<void> | null = null
    let release = () => {}
    const statuses: number[] = []
    const { CombinedEpisodes } = await import('../src/components/combined-episodes.tsx')
    const b = await browser(f, () => <CombinedEpisodes title={title} />, {
      before: async (path, method) => {
        if (
          gate &&
          method === 'POST' &&
          (path.endsWith('/conversions') || path.endsWith('/confirm'))
        )
          await gate
      },
      after: (path, _method, response) => {
        if (path.endsWith('/confirm')) statuses.push(response.status)
        return response
      },
    })
    let unmounted = false
    try {
      // An ineligible file: the former episode has a reset position in a disabled profile.
      f.store.run(
        "INSERT INTO progress (profile_id,item_id,title_id,position,duration,completed) VALUES ('dormant','show-e1','show',0,0,0)",
      )
      await toFile(b)
      await b.fire(b.query('button[aria-label="Review conversion of Show.S01E01.mov"]'), 'click')
      await b.settle(() => !!b.query('[role="alert"]'), 'eligibility refusal')
      assert.match(b.query<HTMLElement>('[role="alert"]')!.textContent ?? '', /viewing history/)
      assert.doesNotMatch(b.query<HTMLElement>('[role="alert"]')!.textContent ?? '', /Dormant/)
      assert.ok(b.query('ul[aria-label="Catalogued files"]'), 'the folder listing stays')
      f.store.run("DELETE FROM progress WHERE profile_id='dormant'")
      await b.fire(b.query('button[aria-label="Review conversion of Show.S01E01.mov"]'), 'click')
      await b.settle(() => !!b.query('form[aria-label="Conversion ranges"]'), 'form')
      await fillAll(b)
      // While the exact-frame check runs, no row, file or review control can change the draft.
      gate = new Promise<void>((r) => {
        release = r
      })
      await submit(b)
      await b.settle(() => !!b.buttonNamed('Checking exact frames…'), 'busy')
      for (const name of ['Add a range', 'Choose another file', 'Checking exact frames…'])
        assert.equal(b.buttonNamed(name)!.disabled, true, name)
      assert.ok(rows(b).every((r) => r.select.disabled && r.start.disabled))
      release()
      gate = null
      await b.settle(() => !!b.query('dialog[open]'), 'review')
      // History recorded after the review for a chosen episode: refused, visible, draft kept.
      f.store.run(
        "INSERT INTO viewing_sessions (id,profile_id,title_id,item_id,session_key,source,position,duration,completed) VALUES ('m','dormant','show','show-e5','manual-key-000000000001','manual',0,0,1)",
      )
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      await b.click('Convert into all 4 ranges')
      await b.settle(() => !b.query('dialog[open]'), 'refused review closes')
      assert.equal(statuses.at(-1), 409)
      assert.match(b.query<HTMLElement>('[role="alert"]')?.textContent ?? '', /viewing history/)
      assert.deepEqual(
        values(b),
        RANGES.map((r) => [...r]),
      )
      assert.equal(f.count('combined_episode_sets'), 0)
      f.store.run("DELETE FROM viewing_sessions WHERE id='m'")
      // A confirmation pending while the panel unmounts (profile change): the
      // late success is ignored by the unmounted panel and applied at most once.
      await submit(b)
      await b.settle(() => !!b.query('dialog[open]'), 'second review')
      await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
      gate = new Promise<void>((r) => {
        release = r
      })
      await b.click('Convert into all 4 ranges')
      await b.settle(() => !!b.buttonNamed('Converting…'), 'confirming')
      assert.equal(b.buttonNamed('Keep as it is')!.disabled, true)
      await b.fire(b.query('dialog[open]'), 'cancel')
      assert.ok(b.query('dialog[open]'), 'a pending confirmation cannot be dismissed')
      await b.cleanup()
      unmounted = true
      release()
      gate = null
      const end = Date.now() + 20000
      while (f.count('combined_episode_conversions') === 0 && Date.now() < end)
        await new Promise((r) => setTimeout(r, 25))
      assert.equal(f.count('combined_episode_conversions'), 1)
      assert.equal(f.count('episode_file_segments'), 4)
    } finally {
      release()
      if (!unmounted) await b.cleanup()
      await c.done()
    }
  },
)

test(
  'web player opens a converted range by identity, Auto only, saving on its own clock',
  { timeout: 120000 },
  async () => {
    const c = context()
    const f = await fixture(c)
    const { receipt } = await convert(f)
    const segmentId = segmentOf(receipt, 'show-e4')
    const { PlayerPage } = await import('../src/components/player.tsx')
    const b = await browser(f, () => <PlayerPage id="show" episode="show-e4" />)
    const playbacks = () => b.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
    const progress = () => b.sent.filter((r) => r.method === 'POST' && /progress$/.test(r.path))
    try {
      await b.settle(() => playbacks().length === 1, 'playback')
      const opened = playbacks()[0]
      assert.equal(opened.path, '/api/media-versions/show/playback')
      assert.deepEqual(
        [opened.body!.episodeId, opened.body!.fileId, opened.body!.segmentId],
        ['show-e4', f.fileId, segmentId],
      )
      await b.settle(
        () => b.win.document.querySelectorAll('video track').length >= 3,
        'session tracks',
      )
      const tracks = Array.from(b.win.document.querySelectorAll('video track')).map(
        (t) => t.getAttribute('src') ?? '',
      )
      assert.ok(
        tracks.every((src) => src.startsWith('/api/playback/')),
        tracks.join(' '),
      )
      assert.match(b.container.textContent ?? '', new RegExp(SEGMENT_MODE_REASON.slice(0, 40)))
      const v = b.query<HTMLVideoElement>('video')!
      await b.fire(v, 'loadedmetadata')
      v.currentTime = 2.5 + 1024 / 48000
      await b.fire(v, 'pause')
      await b.settle(() => progress().length > 0, 'save')
      const save = progress().at(-1)!.body!
      assert.deepEqual([save.segmentId, save.itemId, save.position], [segmentId, 'show-e4', 2.5])
      assert.ok(Math.abs(Number(save.duration) - 111 / 12) < 1e-6)
      await b.settle(
        () =>
          f.store.one('SELECT position FROM episode_segment_progress WHERE segment_id=?', segmentId)
            ?.position === 2.5,
        'saved',
      )
      assert.equal(f.count(`media_version_progress WHERE file_id='${f.fileId}'`), 0)
      assert.equal(f.count("progress WHERE item_id='show-e1'"), 0)
    } finally {
      await b.cleanup()
      await c.done()
    }
    void selectProfile
  },
)
