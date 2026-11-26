/** Synthetic handler + happy-dom regressions; no media decoding. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Title } from '../src/lib/types.ts'
import type {
  CombinedDownloadReceipt,
  CombinedDownloadReview,
} from '../src/lib/combined-downloads.ts'
import { useApp } from '../src/lib/client.tsx'
import {
  CombinedDownloadSection,
  resetCombinedDownloadMemory,
} from '../src/components/combined-downloads.tsx'
import { browser, context } from './helpers/combined-download-web.tsx'
import { previewFixture, PREVIEW_BASE as BASE } from './helpers/combined-download-previews.ts'

function Harness({ title }: { title: Title }) {
  const app = useApp()
  return app.loading ? <p>Loading</p> : <CombinedDownloadSection title={title} />
}
const damages: { name: string; change: (receipt: CombinedDownloadReceipt) => unknown }[] = [
  { name: 'valid', change: (r) => r },
  { name: 'null segments', change: (r) => ({ ...r, segments: [null, null] }) },
  { name: 'missing file id', change: (r) => ({ ...r, fileId: null }) },
  { name: 'wrong exact review', change: (r) => ({ ...r, reviewDigest: '0'.repeat(64) }) },
  { name: 'wrong title', change: (r) => ({ ...r, title: { id: 'different', name: 'Other' } }) },
  {
    name: 'different episode',
    change: (r) => ({
      ...r,
      segments: r.segments.map((s, i) => (i ? s : { ...s, episodeId: 'different' })),
    }),
  },
  {
    name: 'duplicate segment',
    change: (r) => ({
      ...r,
      segments: r.segments.map((s) => ({ ...s, segmentId: r.segments[0].segmentId })),
    }),
  },
  { name: 'invalid timestamp', change: (r) => ({ ...r, at: 1.5 }) },
]

const scenarios = [
  ...(['status', 'confirm'] as const).flatMap((via) =>
    damages.map((damage) => ({ via, damage, legacy: false })),
  ),
  ...damages
    .filter((damage) => ['valid', 'wrong exact review'].includes(damage.name))
    .map((damage) => ({ via: 'status' as const, damage, legacy: true })),
]
for (const { via, damage, legacy } of scenarios)
  test(`${legacy ? 'legacy saved summary: ' : ''}${via} receipt ${damage.name}: only a readable exact receipt settles`, async () => {
    const { t, done } = context()
    resetCombinedDownloadMemory()
    const f = await previewFixture(t)
    const candidate = await f.inspect()
    assert.equal(candidate.status, 200, candidate.text)
    const proposed = await f.propose(candidate.json.candidateId)
    assert.equal(proposed.status, 201, proposed.text)
    const review = proposed.json as CombinedDownloadReview
    const confirmed = await f.call(`${BASE}/reviews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    })
    assert.equal(confirmed.status, 200, confirmed.text)
    const title = (await f.call('titles/preview')).json as Title
    const summary = {
      id: review.id,
      digest: review.digest,
      jobId: review.jobId,
      fileIndex: review.fileIndex,
      titleId: review.title.id,
      titleName: review.title.name,
      name: review.candidate.name,
      expiresAt: review.expiresAt,
      ranges: review.ranges.map((r) => ({
        ordinal: r.ordinal,
        ...(legacy ? {} : { episodeId: r.episodeId }),
        label: r.name,
        first: r.effective.firstFrame,
        end: r.effective.endFrame,
        duration: r.duration,
      })),
    }
    const storage = 'lantern:combined-download-confirmation:' + f.ownerId
    let planted = false
    const b = await browser(f, () => <Harness title={title} />, {
      before: () => {
        if (!planted) {
          planted = true
          sessionStorage.setItem(storage, JSON.stringify({ v: 1, summary }))
        }
      },
      after: async (path, method, response) => {
        if (path === `/api/${BASE}/reviews/${review.id}` && method === 'GET') {
          if (via === 'confirm')
            return Response.json({ id: review.id, state: 'pending', receipt: null })
          const body = await response.json()
          return Response.json({ ...body, receipt: damage.change(body.receipt) })
        }
        if (via === 'confirm' && method === 'POST' && path.endsWith('/confirm'))
          return Response.json(damage.change(await response.json()))
        return response
      },
    })
    try {
      await b.settle(
        () => b.sent.some((s) => s.path === `/api/${BASE}/reviews/${review.id}`),
        'exact status check',
      )
      await b.settle(() => !/Checking…/.test(b.container.textContent ?? ''), 'status answered')
      if (via === 'confirm') {
        await b.fire(b.query('dialog[open] input[type="checkbox"]'), 'click')
        await b.click('Confirm this same review again')
        await b.settle(
          () =>
            b.sent.some((s) => s.method === 'POST' && s.path.endsWith('/confirm')) &&
            !/Importing…/.test(b.container.textContent ?? ''),
          'explicit retry answered',
        )
      }
      if (damage.name === 'valid') {
        assert.match(b.container.textContent ?? '', /Imported .* reviewed episode ranges/)
        assert.equal(sessionStorage.getItem(storage), null)
      } else {
        assert.ok(b.query('dialog[open]'), 'unreadable reply keeps the unresolved confirmation')
        assert.ok(sessionStorage.getItem(storage), 'the exact request survives for recovery')
        assert.doesNotMatch(b.container.textContent ?? '', /Imported .* reviewed episode ranges/)
      }
      assert.equal(
        b.sent.filter((s) => s.method === 'POST' && s.path.endsWith('/confirm')).length,
        via === 'confirm' ? 1 : 0,
      )
      assert.equal(f.store.one('SELECT COUNT(*) n FROM combined_download_imports')!.n, 1)
    } finally {
      await b.cleanup()
      await done()
    }
  })
