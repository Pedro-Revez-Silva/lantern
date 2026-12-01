import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lockNodeRecordingCleanup } from '../src/server/file-record-owner.ts'

test('recording cleanup has one owner even if the database is opened through a symlink', () => {
  const root = mkdtempSync(join(tmpdir(), 'lantern-recording-cleanup-'))
  const database = join(root, 'lantern.sqlite')
  const alias = join(root, 'alias.sqlite')
  try {
    writeFileSync(database, '')
    symlinkSync(database, alias)
    const release = lockNodeRecordingCleanup(database)
    try {
      assert.throws(() => lockNodeRecordingCleanup(alias), /Could not lock recording cleanup/)
    } finally {
      release()
    }
    lockNodeRecordingCleanup(alias)()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
