/** Independent DVB review P2: account for live temporary CLUT structures. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { indexDvbTrack } from '../src/server/dvb-captions.ts'
import { readDvbExtraction } from '../src/server/dvb-caption-stream.ts'
import { chunkCaptions, PgsIndexCache } from '../src/server/pgs-captions.ts'
import { transport, pcs, rcs, cds, eds } from './helpers/dvb-writer.ts'

const maximum = 200000
const entry = { index: 1, depth: 2 as const, y: 120, cr: 128, cb: 128, t: 0 }
function input(count: number, skipped = false, invalidTail = false) {
  const palette = cds({ id: 1, version: 0, entries: Array.from({ length: count }, () => entry) })
  if (invalidTail) palette[6 + 2 + (count - 1) * 6] = 4 // outside a 2-bit table
  const visible = {
    ticks: 90000,
    segments: [
      pcs({ version: 0, state: 'mode', regions: [{ id: 1, x: 0, y: 0 }] }),
      rcs({
        id: 1,
        version: 0,
        width: 2,
        height: 2,
        depth: 2,
        clut: 1,
        fill: true,
        background: 1,
        objects: [],
      }),
      skipped ? cds({ id: 1, version: 0, entries: [entry] }) : palette,
      eds(),
    ],
  }
  return transport(
    skipped
      ? [
          {
            ticks: 45000,
            segments: [pcs({ version: 0, state: 'normal', regions: [] }), palette, eds()],
          },
          visible,
        ]
      : [visible],
  )
}

/**
 * Observe a conservative four-byte-slot floor, not RSS or VM object sizes.
 * Objects with two nested arrays were the uncharged CLUT records. At their
 * insertion the parent references and all child slots are still live. Ignoring
 * every header/property makes this a lower bound, even on a compressed heap.
 * The observer never changes a production guard and is restored synchronously.
 */
function bounded(data: Buffer, budget: number) {
  const stream = readDvbExtraction(data, 0, budget),
    original = Array.prototype.push
  let peakSlots = 0
  Array.prototype.push = function (...values: unknown[]) {
    const result = original.apply(this, values)
    if (values.length === 1 && values[0] && typeof values[0] === 'object') {
      const arrays = Object.values(values[0]).filter(Array.isArray)
      if (arrays.length >= 2)
        peakSlots = Math.max(
          peakSlots,
          this.length * (1 + arrays.reduce((n, a) => n + a.length, 0)) * 4,
        )
    }
    return result
  }
  let track
  try {
    track = indexDvbTrack(data, 0, budget)
  } finally {
    Array.prototype.push = original
  }
  assert.ok(
    stream.bytes + peakSlots <= budget,
    `charged transport ${stream.bytes} + minimum live nested-array slots ${peakSlots} exceeds ${budget}`,
  )
  return track
}

for (const skipped of [false, true])
  test(`repeated ${skipped ? 'pre-acquisition' : 'visible'} CLUT updates cannot allocate outside the index budget`, () => {
    const many = bounded(input(10000, skipped), maximum),
      one = bounded(input(1, skipped), maximum)
    assert.deepEqual(chunkCaptions(many, 1, 0.01)?.atlas, chunkCaptions(one, 1, 0.01)?.atlas)
    assert.equal(many.bytes, one.bytes, 'identical output has no retained update list')
  })

test('the production index cache admits bounded CLUTs and still validates skipped malformed tails', async () => {
  const cache = new PgsIndexCache({ bytes: maximum, tracks: 1, perTrackBytes: maximum })
  try {
    const track = await cache.get(
      'dvb|many-updates|0',
      async () => input(10000),
      (data, budget) => bounded(data, budget),
    )
    assert.deepEqual(
      chunkCaptions(track, 1, 0.01)?.atlas,
      chunkCaptions(indexDvbTrack(input(1), 0, maximum), 1, 0.01)?.atlas,
    )
    assert.ok(cache.bytes <= maximum)
  } finally {
    cache.close()
  }
  const invalid = input(10000, true, true),
    bad = new PgsIndexCache({ bytes: maximum, tracks: 1, perTrackBytes: maximum })
  try {
    await assert.rejects(
      bad.get(
        'dvb|malformed-skipped|0',
        async () => invalid,
        (data, budget) => indexDvbTrack(data, 0, budget),
      ),
      /palette entry is outside its table/,
    )
    assert.equal(bad.bytes, 0, 'a malformed invisible update publishes no index')
  } finally {
    bad.close()
  }
})
