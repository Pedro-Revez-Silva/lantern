/** Pure answer-shape and provenance checks for archive browsing pages. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  RECORDING_ORPHAN_CANDIDATE_LIMITS as LIMITS,
  readRecordingOrphanCandidatePage as read,
} from '../src/lib/recording-orphan-candidates.ts'

const hash = (n: number) => n.toString(16).padStart(64, '0')
const cursor = (c: string) => c.repeat(43)
const page = (over: Record<string, unknown> = {}) => ({
  browseOnly: true,
  cursor: null,
  page: 1,
  replayed: false,
  next: cursor('N'),
  checkedAt: 1,
  expiresAt: 2,
  items: [
    { hash: hash(1), bytes: 10 },
    { hash: hash(2), bytes: 20 },
  ],
  counts: { examined: 5, ignored: 1, referenced: 1, protected: 0, unresolved: 1 },
  ...over,
})

test('a well-formed first page is read and copied without extra fields', () => {
  const value = { ...page(), path: '/srv/archive', items: [{ hash: hash(1), bytes: 10, inode: 7 }] }
  const p = read(value, { cursor: null, page: 1 })
  assert.ok(p)
  assert.deepEqual(p.items, [{ hash: hash(1), bytes: 10 }])
  assert.equal('path' in p, false)
})

test('provenance: the page must answer the exact continuation and page number', () => {
  assert.equal(read(page(), { cursor: cursor('A'), page: 2 }), null)
  assert.equal(read(page({ cursor: cursor('A'), page: 2 }), { cursor: cursor('B'), page: 2 }), null)
  assert.equal(read(page({ cursor: cursor('A'), page: 3 }), { cursor: cursor('A'), page: 2 }), null)
  assert.ok(read(page({ cursor: cursor('A'), page: 2 }), { cursor: cursor('A'), page: 2 }))
  assert.ok(
    read(page({ cursor: cursor('A'), page: 2, replayed: true }), { cursor: cursor('A'), page: 2 }),
  )
  assert.equal(
    read(page({ replayed: true }), { cursor: null, page: 1 }),
    null,
    'page 1 never replays',
  )
  assert.equal(
    read(page({ cursor: cursor('A'), page: 2, next: cursor('A') }), {
      cursor: cursor('A'),
      page: 2,
    }),
    null,
    'a continuation never points at itself',
  )
})

test('malformed answers are unreadable, never partially used', () => {
  const expected = { cursor: null, page: 1 }
  for (const bad of [
    null,
    'text',
    page({ browseOnly: false }),
    page({ next: 'short' }),
    page({ items: 'x' }),
    page({ items: [{ hash: 'nothex', bytes: 1 }] }),
    page({ items: [{ hash: hash(1), bytes: 0 }] }),
    page({ items: [{ hash: hash(1), bytes: LIMITS.assetBytes + 1 }] }),
    page({
      items: [
        { hash: hash(1), bytes: 1 },
        { hash: hash(1), bytes: 1 },
      ],
    }),
    page({
      items: Array.from({ length: LIMITS.pageItems + 1 }, (_, n) => ({
        hash: hash(n + 1),
        bytes: 1,
      })),
    }),
    page({ counts: { examined: 1, ignored: 1, referenced: 1, protected: 0, unresolved: 0 } }),
    page({
      counts: {
        examined: LIMITS.pageNames + 1,
        ignored: 0,
        referenced: 0,
        protected: 0,
        unresolved: 0,
      },
    }),
    page({ counts: undefined }),
    page({ checkedAt: 'now' }),
  ])
    assert.equal(read(bad, expected), null, JSON.stringify(bad)?.slice(0, 120))
})
