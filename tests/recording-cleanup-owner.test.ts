import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { lockNodeRecordingCleanup } from '../src/server/file-record-owner.ts'
import { buildMediaFilesystem } from '../scripts/build-media-fs.mts'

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

test('the production Store and database owner use the same configured filesystem helper', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lantern-recording-cleanup-helper-'))
  try {
    const helper = await buildMediaFilesystem(root)
    const result = spawnSync(
      process.execPath,
      [
        '--experimental-strip-types',
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict'
         import { getStore } from './src/server/http.ts'
         const store = await getStore()
         try {
           assert.equal(store.options.mediaFilesystemHelper, process.env.LANTERN_MEDIA_FILESYSTEM_HELPER)
         } finally {
           store.close()
         }
         process.exit(0)`,
      ],
      {
        cwd: resolve(import.meta.dirname, '..'),
        env: {
          PATH: process.env.PATH,
          TMPDIR: root,
          LANTERN_DB: join(root, 'lantern.sqlite'),
          LANTERN_DEMO: 'false',
          LANTERN_MEDIA_FILESYSTEM_HELPER: helper,
        },
        encoding: 'utf8',
        timeout: 15000,
      },
    )
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
