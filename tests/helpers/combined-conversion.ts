/**
 * Fixtures for reviewed conversion of an already catalogued whole file
 * (docs/existing-file-range-conversion.md). Everything starts from an ORDINARY
 * library scan of generated media: the file is catalogued as one whole episode
 * with its probe, immutable catalogue observation and sidecars, before any
 * conversion review exists. No registration or conversion row is ever seeded.
 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { scanLibrary } from '../../src/server/library.ts'
import { ensureConversionSchema } from '../../src/server/combined-conversion.ts'
import type { CombinedDirectoryPage } from '../../src/lib/combined-episodes.ts'
import type {
  CombinedConversionFacts,
  CombinedConversionPreview,
  CombinedConversionReceipt,
} from '../../src/lib/combined-conversion.ts'
import {
  MULTI_PARTS,
  MULTI_RANGES,
  candidate,
  combinedFixture,
  type Fixture,
} from './combined-episodes.ts'

export const FILE = 'Show.S01E01.mov'
export const BASE = 'manage/combined-episodes/conversions'

/** An ordinarily scanned `Show.S01E01.mov` with the four-part layout A–D. */
export async function conversionFixture(
  t: TestContext,
  options: { parts?: typeof MULTI_PARTS } = {},
) {
  const f = await combinedFixture(t, { name: 'Show.S01E01', parts: options.parts ?? MULTI_PARTS })
  f.store.run(
    `INSERT INTO episodes VALUES ('show-e5','show',1,5,'Fifth'),('show-e6','show',1,6,'Sixth'),
     ('show-e7','show',1,7,'Seventh'),('show-e8','show',1,8,'Eighth')`,
  )
  await scanLibrary(f.store)
  // The conversion ledger is created lazily by the first conversion request;
  // create it before tests measure table digests, so they compare rows only.
  ensureConversionSchema(f.store)
  const file = f.store.one('SELECT rowid AS file_rowid,* FROM files WHERE path=?', f.source.path)!
  assert.equal(file.episode_id, 'show-e1', 'the ordinary scan catalogued one whole episode')
  return { ...f, fileId: file.id as string, fileRowid: Number(file.file_rowid) }
}
export type ConversionFixture = Awaited<ReturnType<typeof conversionFixture>>

/** The directory entry of the catalogued file (no registration token, a conversion token). */
export async function entryOf(f: Fixture, name = FILE) {
  const page: CombinedDirectoryPage = await candidate(f)
  const entry = page.entries.find((e) => e.kind === 'video' && e.name === name)
  assert.ok(entry && entry.kind === 'video', JSON.stringify(page.entries))
  return entry
}
export async function conversionToken(f: Fixture, name = FILE) {
  const entry = await entryOf(f, name)
  assert.equal(entry.status, 'catalogued')
  assert.equal(entry.token, null)
  assert.ok(entry.conversionToken, 'a catalogued file with one record offers a conversion review')
  return entry.conversionToken
}
export async function inspect(f: Fixture, token: string) {
  return f.json<CombinedConversionFacts>('GET', `${BASE}/${token}`)
}
/** Four ranges A–D (two adjacent) on the given episodes (default e1, e2, e4, e5). */
export const fourRanges = (episodes = ['show-e1', 'show-e2', 'show-e4', 'show-e5']) =>
  (['A', 'B', 'C', 'D'] as const).map((name, i) => ({
    episodeId: episodes[i],
    ...MULTI_RANGES[name],
  }))
export async function reviewConversion(
  f: Fixture,
  extra: Record<string, unknown> = {},
  token?: string,
) {
  const candidateId = token ?? (await conversionToken(f))
  return f.json<CombinedConversionPreview>(
    'POST',
    BASE,
    {
      candidateId,
      titleId: 'show',
      ranges: fourRanges(),
      evidence: 'Checked each cut in an external player.',
      ...extra,
    },
    201,
  )
}
export const confirmBody = (preview: { digest: string }) => ({
  digest: preview.digest,
  acknowledge: true,
})
export async function convert(f: Fixture, extra: Record<string, unknown> = {}) {
  const preview = await reviewConversion(f, extra)
  const receipt = await f.json<CombinedConversionReceipt>(
    'POST',
    `${BASE}/${preview.id}/confirm`,
    confirmBody(preview),
  )
  return { preview, receipt }
}
export const segmentOf = (
  receipt: { segments: { episodeId: string; segmentId: string }[] },
  e: string,
) => receipt.segments.find((s) => s.episodeId === e)!.segmentId

/** Physical identity of the source (device, inode, size, nanosecond mtime, links). */
export async function physical(path: string) {
  const info = await stat(path, { bigint: true })
  return [info.dev, info.ino, info.size, info.mtimeNs, info.nlink].map(String)
}
