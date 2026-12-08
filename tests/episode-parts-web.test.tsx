/**
 * Web flows of reviewed joined episodes against the production handler
 * (docs/episode-parts.md). JSX needs Bun:
 *   bun test --timeout 120000 --preload ./tests/helpers/bun-vite-url.mjs ./tests/episode-parts-web.test.tsx
 * happy-dom does not decode media; the Node tests decode every served cut.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { PARTS_MODE_REASON, PARTS_UNSUPPORTED_CLIENT } from '../src/lib/episode-parts.ts'
import { browser, context } from './helpers/combined-web.tsx'
import { partsFixture, partsVideo, type PartsFixture } from './helpers/episode-parts.ts'

function singleProfile(f: PartsFixture) {
  f.store.run("UPDATE profiles SET disabled=1 WHERE id IN ('deputy','limited')")
  f.store.run(
    'DELETE FROM device_accounts WHERE device_token=? AND account_id=(SELECT account_id FROM profiles WHERE id=?)',
    f.device,
    f.guestId,
  )
}
async function scanned(f: PartsFixture) {
  const a = await partsVideo(join(f.shows, 'a', 'Gamma S01E03.mp4'), {
    frames: 24,
    rate: '12',
    base: 0,
  })
  const b = await partsVideo(join(f.shows, 'b', 'Gamma S01E03.mp4'), {
    frames: 36,
    rate: '12',
    base: 2000,
  })
  await f.rescan()
  const rows = [a, b].map((v) => f.episodeOf(v.path))
  return { rows, titleId: rows[0].title_id, episodeId: rows[0].episode_id }
}
type B = Awaited<ReturnType<typeof browser>>
const selects = (b: B) =>
  Array.from(
    b.win.document.querySelectorAll('.episode-parts-mapping select'),
  ) as unknown as HTMLSelectElement[]

async function draftReview(b: B) {
  // Nothing is preselected: the order is built explicitly (second file first here).
  await b.settle(() => !!b.buttonNamed(/Add as part 1/), 'candidates')
  assert.equal(b.buttonNamed(/Inspect these files/)!.disabled, true)
  const adds = Array.from(b.win.document.querySelectorAll('button')).filter((x) =>
    /Add as part 1/.test(x.textContent ?? ''),
  )
  const firstDuration = adds[1]?.closest('li')?.textContent?.match(/ · (0:0[23]\.000) · /)?.[1]
  assert.ok(firstDuration, 'the selected candidate advertises its fixture duration')
  await b.fire(adds[1], 'click')
  await b.click(/Add as part 2/)
  await b.click(/Inspect these files/)
  await b.settle(() => !!b.buttonNamed(/Add an audio track/), 'inspection')
  assert.equal(
    b.buttonNamed(/Review joined episode/)!.disabled,
    false,
    'no audio is an explicit choice',
  )
  await b.click(/Add an audio track/)
  assert.equal(b.buttonNamed(/Review joined episode/)!.disabled, true, 'each part must be chosen')
  for (const s of selects(b))
    await b.type(s, s.querySelectorAll('option')[1].getAttribute('value')!)
  await b.click(/Review joined episode/)
  await b.settle(() => !!b.buttonNamed(/Keep separate files/), 'review')
  return firstDuration
}

test(
  'admin review: explicit order and tracks, Keep first and focused, acknowledgement, and an unknown outcome that survives navigation',
  { timeout: 180000 },
  async () => {
    const c = context()
    const f = await partsFixture(c.t)
    const j = await scanned(f)
    singleProfile(f)
    const { EpisodePartsManager } = await import('../src/components/episode-parts.tsx')
    let lose = true
    const b = await browser(
      f as never,
      () => <EpisodePartsManager titleId={j.titleId} episodeId={j.episodeId} />,
      {
        after: (path, method, response) => {
          if (lose && method === 'POST' && path.endsWith('/confirm'))
            throw new TypeError('Failed to fetch')
          return response
        },
      },
    )
    try {
      const joinTime = await draftReview(b)
      const keep = b.buttonNamed(/Keep separate files/)!
      assert.equal(b.win.document.activeElement, keep, 'Keep separate files has focus')
      const join_ = b.buttonNamed(/Join 2 files into one episode/)!
      assert.equal(join_.disabled, true, 'confirmation needs the acknowledgement')
      const text = b.container.textContent ?? ''
      assert.match(text, /Part 1: Catalogue file 2/)
      assert.match(text, /Part 2: Catalogue file 1/)
      assert.ok(text.includes(`Joins at ${joinTime};`), text)
      assert.ok(text.includes(PARTS_MODE_REASON))
      await b.fire(b.query('.modal input[type="checkbox"]'), 'click')
      await b.click(/Join 2 files into one episode/)
      // The reply was lost after the server applied it: unknown, not dismissible.
      await b.settle(() => !!b.buttonNamed(/Confirm this review again/), 'unknown outcome')
      assert.equal(b.buttonNamed(/Keep separate files/), undefined)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 1)
    } finally {
      await b.cleanup()
    }
    // Leaving and returning shows the same unknown outcome, never a cached
    // "not joined" list, and resolves only by an explicit check.
    lose = false
    const again = await browser(f as never, () => (
      <EpisodePartsManager titleId={j.titleId} episodeId={j.episodeId} />
    ))
    try {
      await again.settle(
        () => !!again.buttonNamed(/Check whether it was joined/),
        'remembered outcome',
      )
      assert.equal(again.buttonNamed(/Add as part/), undefined)
      await again.click(/Check whether it was joined/)
      await again.settle(
        () => /Joined 2 files into one/.test(again.container.textContent ?? ''),
        'resolved',
      )
      assert.equal(
        f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n,
        1,
        'applied at most once',
      )
    } finally {
      await again.cleanup()
      await c.done()
    }
  },
)

test('Keep separate files cancels the review and joins nothing', { timeout: 120000 }, async () => {
  const c = context()
  const f = await partsFixture(c.t)
  const j = await scanned(f)
  singleProfile(f)
  const { EpisodePartsManager } = await import('../src/components/episode-parts.tsx')
  const b = await browser(f as never, () => (
    <EpisodePartsManager titleId={j.titleId} episodeId={j.episodeId} />
  ))
  try {
    await draftReview(b)
    await b.click(/Keep separate files/)
    await b.settle(() => b.sent.some((r) => r.path.endsWith('/cancel')), 'cancel sent')
    await b.settle(
      () => !!f.store.one('SELECT 1 FROM episode_part_reviews WHERE cancelled_at IS NOT NULL'),
      'cancelled',
    )
    assert.equal(f.store.one('SELECT COUNT(*) n FROM episode_part_sets')!.n, 0)
  } finally {
    await b.cleanup()
    await c.done()
  }
})

test(
  'web player opens the ONE joined episode with its contract, checks the echo before media, saves total progress, and refuses a forged echo or a legacy server',
  { timeout: 180000 },
  async () => {
    const c = context()
    const f = await partsFixture(c.t)
    const j = await scanned(f)
    const reg = await f.register(j.titleId, j.episodeId, [j.rows[0].id, j.rows[1].id], {
      audio: [{ members: [1, 1] }],
    })
    singleProfile(f)
    const { PlayerPage } = await import('../src/components/player.tsx')
    const b = await browser(f as never, () => <PlayerPage id={j.titleId} episode={j.episodeId} />)
    const playbacks = () => b.sent.filter((r) => r.method === 'POST' && /playback$/.test(r.path))
    const progress = () => b.sent.filter((r) => r.method === 'POST' && /progress$/.test(r.path))
    try {
      await b.settle(() => playbacks().length === 1, 'start')
      const opened = playbacks()[0]
      assert.equal(opened.path, `/api/media-versions/${j.titleId}/playback`)
      assert.deepEqual(
        [opened.body!.partsId, opened.body!.partsContract, opened.body!.fileId, opened.body!.mode],
        [reg.receipt.partsId, 1, j.rows[0].id, 'auto'],
      )
      await b.settle(() => b.sent.some((r) => /\/ownership$/.test(r.path)), 'ownership')
      const mode = b.query<HTMLSelectElement>('select[aria-label="Playback mode"]')!
      const direct = Array.from(mode.querySelectorAll('option')).find(
        (o) => o.getAttribute('value') === 'direct',
      )!
      assert.equal(direct.hasAttribute('disabled'), true)
      assert.ok((b.container.textContent ?? '').includes(PARTS_MODE_REASON))
      const video = b.query<HTMLVideoElement>('video')!
      await b.settle(
        () => !!video.getAttribute('src') || !!(video as unknown as { src: string }).src,
        'media attached after checks',
      )
      await b.fire(video, 'loadedmetadata')
      ;(video as unknown as { currentTime: number }).currentTime = 4
      await b.fire(video, 'pause')
      await b.settle(() => progress().length > 0, 'save')
      const save = progress().at(-1)!.body!
      assert.deepEqual(
        [save.partsId, save.itemId, save.duration, save.position],
        [reg.receipt.partsId, j.episodeId, 5, 4],
      )
      assert.match(String(save.grant), /^[a-f0-9]{48}$/)
      await b.settle(
        () =>
          f.store.one(
            'SELECT position FROM episode_part_progress WHERE set_id=?',
            reg.receipt.partsId,
          )?.position === 4,
        'saved on the server',
      )
    } finally {
      await b.cleanup()
    }
    // A forged echo (the server "forgot" the joined source) never attaches media.
    const forged = await browser(
      f as never,
      () => <PlayerPage id={j.titleId} episode={j.episodeId} />,
      {
        after: async (path, method, response) => {
          if (method !== 'POST' || !path.endsWith('/playback')) return response
          const body = await response.json()
          return Response.json({ ...body, partsId: undefined, sourceKind: undefined })
        },
      },
    )
    try {
      await forged.settle(
        () => /did not open this exact joined episode/.test(forged.container.textContent ?? ''),
        'refused echo',
      )
      await forged.settle(() => forged.sent.some((r) => r.path.endsWith('/stop')), 'stopped')
      assert.equal(
        forged.sent.some((r) => /\/ownership$/.test(r.path)),
        false,
      )
      assert.equal(forged.query<HTMLVideoElement>('video')?.getAttribute('src') ?? null, null)
    } finally {
      await forged.cleanup()
    }
    // A server without version routes: never a member file instead.
    const legacy = await browser(
      f as never,
      () => <PlayerPage id={j.titleId} episode={j.episodeId} />,
      {
        before: (path) =>
          path.startsWith('/api/media-versions/')
            ? Response.json({ error: 'Unknown endpoint.' }, { status: 404 })
            : undefined,
      },
    )
    try {
      await legacy.settle(
        () => (legacy.container.textContent ?? '').includes(PARTS_UNSUPPORTED_CLIENT),
        'legacy refusal',
      )
      assert.equal(
        legacy.sent.some((r) => r.method === 'POST' && /playback$/.test(r.path)),
        false,
      )
    } finally {
      await legacy.cleanup()
      await c.done()
    }
  },
)
