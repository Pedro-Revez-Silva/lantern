import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../src/server/store.ts'
import { DvrEditWorker } from '../src/server/dvr-edits.ts'

test('trim startup only cleans scratch owned by its recording archive', async (t) => {
  const base = resolve('.data/test-tmp')
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'trim-ownership-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const archive = 'c'.repeat(32)
  const ownMarker = JSON.stringify({ format: 'lantern-recording-edits-v1', archive }) + '\n'
  const cases = [
    { name: 'foreign marker', marker: 'another application owns this\n', preserve: true },
    {
      name: 'another recording archive',
      marker:
        JSON.stringify({ format: 'lantern-recording-edits-v1', archive: 'd'.repeat(32) }) + '\n',
      preserve: true,
    },
    { name: 'symlink marker', marker: ownMarker, symlink: true, preserve: true },
    { name: 'matching archive', marker: ownMarker, preserve: false },
  ]
  for (const [index, item] of cases.entries()) {
    await t.test(item.name, async () => {
      const work = join(root, String(index))
      const stale = join(work, `job-${'a'.repeat(32)}-${'b'.repeat(32)}`)
      await mkdir(stale, { recursive: true })
      await writeFile(join(stale, 'keep.txt'), 'synthetic stale work')
      await writeFile(join(work, 'notes.txt'), 'operator notes')
      if (item.symlink) {
        const target = join(root, 'external-marker')
        await writeFile(target, item.marker)
        await symlink(target, join(work, '.owner'))
      } else await writeFile(join(work, '.owner'), item.marker)
      const store = new Store(':memory:', { demo: false, recordingEditsRoot: work })
      store.run("INSERT INTO settings VALUES ('recording_storage_id',?)", archive)
      try {
        const worker = new DvrEditWorker(store)
        await worker.tick()
        worker.stop()
        if (item.preserve)
          assert.equal(await readFile(join(stale, 'keep.txt'), 'utf8'), 'synthetic stale work')
        else await assert.rejects(readFile(join(stale, 'keep.txt')), { code: 'ENOENT' })
        assert.equal(await readFile(join(work, 'notes.txt'), 'utf8'), 'operator notes')
      } finally {
        store.close()
      }
    })
  }
})
