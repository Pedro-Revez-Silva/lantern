import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  lockNodeBackgroundWork,
  requireNodeBackgroundWork,
} from '../src/server/background-work-owner.ts'

test('the production Node worker refuses native and mixed ownership selections', () => {
  assert.doesNotThrow(() => requireNodeBackgroundWork({}))
  assert.doesNotThrow(() =>
    requireNodeBackgroundWork({
      LANTERN_BACKGROUND_WORK_OWNER: 'node',
      LANTERN_NATIVE_ROUTES: 'all,operational-metrics',
    }),
  )
  assert.throws(
    () => requireNodeBackgroundWork({ LANTERN_BACKGROUND_WORK_OWNER: 'both' }),
    /must be node or lanternd/,
  )
  assert.throws(
    () => requireNodeBackgroundWork({ LANTERN_NATIVE_ROUTES: 'all,background-work' }),
    /must be selected together/,
  )
  assert.throws(
    () => requireNodeBackgroundWork({ LANTERN_BACKGROUND_WORK_OWNER: 'lanternd' }),
    /must be selected together/,
  )
  assert.throws(
    () =>
      requireNodeBackgroundWork({
        LANTERN_BACKGROUND_WORK_OWNER: 'lanternd',
        LANTERN_NATIVE_ROUTES: 'all, background-work',
      }),
    /cannot start with lanternd ownership/,
  )
})

test('a second background owner cannot take over through a database path alias', () => {
  const root = mkdtempSync(join(tmpdir(), 'lantern-background-work-'))
  const db = join(root, 'lantern.sqlite')
  const alias = join(root, 'alias.sqlite')
  try {
    writeFileSync(db, '')
    symlinkSync(db, alias)
    const release = lockNodeBackgroundWork(db)
    try {
      assert.throws(() => lockNodeBackgroundWork(alias), /Could not lock background work/)
    } finally {
      release()
    }
    lockNodeBackgroundWork(alias)()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
