import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lockNodeBackgroundWork } from '../src/server/background-work-owner.ts'
import { lockNodeFileRecords, lockNodeSubtitleOwner } from '../src/server/file-record-owner.ts'
import { configureTVTunerOwner } from '../src/server/tv-tuner-owner.ts'

for (const [suffix, acquire] of [
  ['.file-records-lock', lockNodeFileRecords],
  ['.subtitle-owner-lock', lockNodeSubtitleOwner],
  ['.background-work-lock', lockNodeBackgroundWork],
  [
    '.tv-tuners',
    (database: string) => {
      const locks = configureTVTunerOwner(database, { tuner: 'node', guide: false })
      locks.guide!.close()
      return () => locks.tuner!.close()
    },
  ],
  [
    '.tv-guide-writer',
    (database: string) => {
      const locks = configureTVTunerOwner(database, { tuner: 'lanternd', guide: false })
      return () => locks.guide!.close()
    },
  ],
] as const) {
  test(`Node retains ${suffix} ownership after removing the sidecar`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'lantern-database-owner-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const path = join(root, 'lantern.sqlite')
    const release = acquire(path)
    try {
      unlinkSync(path + suffix)
      assert.throws(() => acquire(path)(), /lock/)
    } finally {
      release()
    }
    acquire(path)()
  })
}
