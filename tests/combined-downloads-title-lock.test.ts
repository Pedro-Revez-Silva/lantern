import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { previewFixture, PREVIEW_BASE as BASE } from './helpers/combined-download-previews.ts'
for (const change of ['control', 'episode', 'title'])
  test(`independent final commit lock: ${change}`, async (t) => {
    const f = await previewFixture(t)
    const c = await f.inspect()
    assert.equal(c.status, 200, c.text)
    const r = await f.propose(c.json.candidateId)
    assert.equal(r.status, 201, r.text)
    const transaction = f.store.transaction.bind(f.store)
    let child: ChildProcess | undefined,
      done: Promise<void> | undefined,
      entered = 0,
      started = 0
    const ready = join(f.root, 'sol-ready'),
      outcome = join(f.root, 'sol-outcome')
    f.store.transaction = <T>(fn: () => T): T => {
      if (!child && String(fn).includes('requireClaimed')) {
        const sql =
          change === 'control'
            ? 'SELECT 1'
            : change === 'episode'
              ? "UPDATE episodes SET name='Concurrent episode edit' WHERE id='preview-e1'"
              : "UPDATE titles SET name='Concurrent title edit' WHERE id='preview'"
        child = spawn(
          process.execPath,
          [
            '--experimental-strip-types',
            fileURLToPath(
              new URL('./helpers/combined-download-preview-writer.mts', import.meta.url),
            ),
            f.database,
            ready,
            outcome,
            '1100',
            JSON.stringify([sql]),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        )
        let error = ''
        child.stderr!.on('data', (x) => (error += x))
        done = new Promise<void>((res, rej) => {
          child!.on('close', (code) => (code === 0 ? res() : rej(Error(error))))
          child!.on('error', rej)
        })
        done.catch(() => {})
        const deadline = Date.now() + 5000
        while (!existsSync(ready) && Date.now() < deadline)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
        assert.ok(existsSync(ready))
        started = Date.now()
        return transaction(() => {
          entered = Date.now()
          return fn()
        })
      }
      return transaction(fn)
    }
    try {
      const result = await f.call(`${BASE}/reviews/${r.json.id}/confirm`, 'POST', {
        digest: r.json.digest,
        acknowledge: true,
      })
      assert.ok(child, 'aligned on actual feature final commit')
      await done
      const stamp = JSON.parse(readFileSync(outcome, 'utf8'))
      assert.ok(entered - started >= 900)
      assert.ok(entered >= stamp.committingAt)
      assert.equal(result.status, change === 'control' ? 200 : 409)
      assert.equal(
        f.store.one('SELECT COUNT(*) n FROM combined_download_imports')!.n,
        change === 'control' ? 1 : 0,
      )
    } finally {
      f.store.transaction = transaction
      if (child?.exitCode === null) child.kill('SIGKILL')
      if (done) await done.catch(() => {})
    }
  })
