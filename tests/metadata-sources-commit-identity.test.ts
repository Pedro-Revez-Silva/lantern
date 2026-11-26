import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { sourcesFixture } from './helpers/metadata-sources.ts'

for (const replace of [false, true])
  test(
    `metadata confirmation rechecks file identity after its write-lock wait: ${replace ? 'replacement' : 'control'}`,
    { timeout: 30000 },
    async (t) => {
      const fx = await sourcesFixture(t)
      const path = fx.store.one(
        'SELECT path FROM files WHERE title_id=?',
        fx.titleOf('Blade Runner').id,
      )!.path as string
      const before = await stat(path, { bigint: true })
      const created = await fx.call('manage/metadata-sources/reviews', 'POST', {
        library: 'films',
        kind: 'movie',
        start: 0,
        fields: { artwork: true, details: true },
      })
      assert.equal(created.status, 201, created.text)
      const review = created.body
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import { DatabaseSync } from 'node:sqlite';
      import { renameSync, writeFileSync } from 'node:fs';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
      const deadline = setTimeout(() => process.exit(2), 10000);
      process.on('message', () => {
        if (process.argv[3] === 'replace') {
          renameSync(process.argv[2], process.argv[2] + '.review-original');
          writeFileSync(process.argv[2], 'blade');
        }
        db.exec('COMMIT'); db.close(); clearTimeout(deadline); process.disconnect();
      });
      process.send('locked');
    `,
          join(fx.root, 'lantern.sqlite'),
          path,
          replace ? 'replace' : 'control',
        ],
        { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      )
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
      t.after(() => {
        if (child.exitCode === null) child.kill('SIGKILL')
      })
      await new Promise<void>((resolve) => child.once('message', () => resolve()))
      const transaction = fx.store.transaction.bind(fx.store)
      let waited = false
      fx.store.transaction = (fn) => {
        waited = true
        child.send('release')
        return transaction(fn)
      }
      let result
      try {
        result = await fx.call(`manage/metadata-sources/reviews/${review.id}/confirm`, 'POST', {
          digest: review.digest,
          acknowledge: true,
        })
      } finally {
        fx.store.transaction = transaction
      }
      assert.equal(await exited, 0)
      assert.equal(waited, true, 'the separate writer holds the confirmation transaction boundary')
      const after = await stat(path, { bigint: true })
      assert.equal(after.ino === before.ino, !replace)
      assert.equal(result.status, replace ? 409 : 200, result.text)
      const state = fx.store.one(
        'SELECT state FROM metadata_source_reviews WHERE id=?',
        review.id,
      )!.state
      assert.equal(state, replace ? 'pending' : 'confirmed')
      if (replace) {
        assert.equal(fx.titleOf('Blade Runner').poster, '')
        assert.equal(fx.store.one('SELECT COUNT(*) n FROM metadata_source_changes')!.n, 0)
      }
    },
  )
