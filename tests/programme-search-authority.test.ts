// Real SQLite contention: authority may change while BEGIN IMMEDIATE waits.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Worker } from 'node:worker_threads'
import { handleRequest } from '../src/server/http.ts'
import { searchFixture } from './helpers/programme-search.ts'

test('reviewed recording resolves authority after a competing writer commits', async (t) => {
  for (const change of ['recording', 'profile', 'age'] as const) {
    await t.test(change, async (t) => {
      const f = await searchFixture(t)
      const programmeId = f.programme(f.ids.Alpha, 'Quiz Night')
      const path = `recordings/${f.ids.Alpha}/schedule`
      const review = (await f.call(`tv/programmes/${f.ids.Alpha}/${programmeId}`)).body.review
      const input = {
        programmeId,
        review,
        paddingBeforeSeconds: 0,
        paddingAfterSeconds: 0,
        priority: 50,
      }
      // Initialize the lazy receipt table before contention, without a recording.
      assert.equal(
        (await f.call(path, 'POST', { ...input, review: '0'.repeat(32) + '.' + '0'.repeat(64) }))
          .status,
        409,
      )
      let body!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller
        },
      })
      const base = f.request(path, 'POST', {})
      const pending = handleRequest(
        f.store,
        new Request(base.url, {
          method: 'POST',
          headers: base.headers,
          body: stream,
          duplex: 'half',
        } as RequestInit & { duplex: 'half' }),
      )
      // Authentication/touchGrant finishes; the handler is now reading our body.
      await new Promise<void>((done) => setImmediate(done))
      const worker = new Worker(
        `
        const { parentPort, workerData: w } = require('node:worker_threads')
        const { DatabaseSync } = require('node:sqlite')
        const db = new DatabaseSync(w.path)
        db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
        if(w.change==='recording') db.prepare('UPDATE accounts SET can_record=0 WHERE id=?').run(w.account)
        if(w.change==='profile') db.prepare('UPDATE devices SET active_profile_id=? WHERE token=?').run(w.child,w.device)
        if(w.change==='age') db.prepare('UPDATE accounts SET age_limit=0 WHERE id=?').run(w.account)
        parentPort.postMessage('locked')
        setTimeout(()=>{db.exec('COMMIT');db.close()},500)
      `,
        {
          eval: true,
          workerData: {
            path: f.path,
            account: f.owner.accountId,
            child: f.child.id,
            device: f.device,
            change,
          },
        },
      )
      t.after(async () => {
        await worker.terminate()
      })
      await new Promise<void>((done, reject) => {
        worker.once('message', () => done())
        worker.once('error', reject)
      })
      body.enqueue(new TextEncoder().encode(JSON.stringify(input)))
      body.close()
      const response = await pending
      assert.equal(response.status, change === 'profile' ? 409 : 403)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM dvr_recordings')!.n, 0)
      assert.equal(f.store.one('SELECT COUNT(*) n FROM tv_programme_review_receipts')!.n, 0)
      assert.equal(
        f.state.requests.some((path) => /master|media|segment/.test(path)),
        false,
      )
    })
  }
})
