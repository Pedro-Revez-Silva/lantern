/**
 * Reviewed library purge helpers (docs/library-purge.md) on top of the
 * quarantine fixture: the production handler, on-disk SQLite, generated media
 * and the real compiled helper. The recovery window is passed with the
 * test-only clock offset for that comparison alone; nothing is seeded.
 */
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { QuarantineFixture } from './library-quarantine.ts'
import {
  confirmPurgePolicy,
  previewPurgePolicy,
  purgePolicy,
  setPurgeClockOffset,
} from '../../src/server/media-purge.ts'

export const DAY = 24 * 60 * 60 * 1000

/**
 * Reviewed enablement through the module's own preview/confirm (the same fresh
 * authority checks as HTTP), keeping each test under the per-device write limit.
 */
export function enablePurge(f: QuarantineFixture, dwellDays?: number) {
  const revision = purgePolicy(f.store).revision
  const review = previewPurgePolicy(f.store, f.owner, {
    action: 'enable',
    expectedRevision: revision,
    ...(dwellDays === undefined ? {} : { dwellDays }),
  })
  return confirmPurgePolicy(f.store, f.owner, review.id, {
    digest: review.digest,
    acknowledge: true,
  })
}
export function disablePurge(f: QuarantineFixture) {
  const review = previewPurgePolicy(f.store, f.owner, {
    action: 'disable',
    expectedRevision: purgePolicy(f.store).revision,
  })
  return confirmPurgePolicy(f.store, f.owner, review.id, {
    digest: review.digest,
    acknowledge: true,
  })
}
/** Passes the recovery window for this Store only (and only for that comparison). */
export const afterWindow = (f: QuarantineFixture, days = 8) =>
  setPurgeClockOffset(f.store, days * DAY)

export async function purge(f: QuarantineFixture, operationId: string) {
  const review = await f.ok('purge-previews', { operationId }, 201)
  const receipt = await f.ok(
    `purge-previews/${review.id}/confirm`,
    { digest: review.digest, acknowledge: true },
    200,
  )
  return { review, receipt }
}
export async function itemDirectory(f: QuarantineFixture, operationId: string) {
  const items = await readdir(join(f.q, 'items', operationId))
  assert.equal(items.length, 1)
  return join(f.q, 'items', operationId, items[0])
}
export const availability = (f: QuarantineFixture, fileId: string) => {
  const row = f.store.one(
    'SELECT state,operation_id FROM media_file_availability WHERE file_id=?',
    fileId,
  )
  return row ? { state: row.state as string, operation_id: row.operation_id as string } : null
}
