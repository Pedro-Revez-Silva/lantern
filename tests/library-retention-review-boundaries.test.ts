/** Production HTTP/SQLite regressions for the independent retention review.
 * Synthetic catalogue bytes only; no native move, decoder or provider runs.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { handleRequest } from '../src/server/http.ts'
import { setLibraryRetentionTestHooks } from '../src/server/library-retention.ts'
import { libraryRetentionFixture } from './helpers/library-retention.ts'

async function ready(t: TestContext) {
  const f = await libraryRetentionFixture(t)
  await f.addFile('a')
  f.everyone('a')
  await f.enableLifecycle()
  await f.configure()
  return f
}

for (const change of ['none', 'demoted', 'disabled', 'limited'] as const)
  test(`body-time authority change stays paused: ${change}`, async (t) => {
    const f = await ready(t)
    const token = await f.device(f.owner)
    let entered!: () => void, release!: () => void
    const reading = new Promise<void>((resolve) => (entered = resolve))
    const finish = new Promise<void>((resolve) => (release = resolve))
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await finish
        controller.enqueue(
          new TextEncoder().encode(JSON.stringify({ action: 'disable', expectedRevision: 1 })),
        )
        controller.close()
      },
    })
    const request = new Request(
      'http://lantern.local/api/manage/library-retention/policy-previews',
      {
        method: 'POST',
        duplex: 'half',
        body,
        headers: {
          Cookie: `lantern_device=${token}`,
          Origin: 'http://lantern.local',
          'X-Lantern-Request': '1',
          'Content-Type': 'application/json',
          'X-Lantern-Profile': f.owner,
        },
      } as RequestInit & { duplex: 'half' },
    )
    // A stream may pull eagerly. Synchronize with the router's actual body read.
    const getReader = request.body!.getReader.bind(request.body)
    Object.defineProperty(request.body, 'getReader', {
      value: () => {
        entered()
        return getReader()
      },
    })
    const response = handleRequest(f.store, request)
    await reading
    if (change === 'demoted') f.store.run('UPDATE profiles SET is_manager=0 WHERE id=?', f.owner)
    if (change === 'disabled') f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.owner)
    if (change === 'limited') f.store.run('UPDATE profiles SET age_limit=8 WHERE id=?', f.owner)
    release()
    const result = await response
    assert.equal(result.status, change === 'none' ? 201 : 403, await result.text())
    const policy = f.store.one('SELECT state,revision FROM library_retention_policy')!
    assert.equal(policy.state, change === 'none' ? 'active' : 'paused')
    if (change === 'none') return
    assert.equal(policy.revision, 2)
    f.store.run('UPDATE profiles SET is_manager=1,disabled=0,age_limit=NULL WHERE id=?', f.owner)
    assert.equal((await f.status()).policy.state, 'paused')
    assert.equal((await f.pass()).proposed, 0)
    assert.equal(f.store.one('SELECT COUNT(*) n FROM library_retention_proposal_items')!.n, 0)
    // Restored rights alone never reactivate it; a new reviewed policy does.
    await f.configure()
    assert.equal((await f.pass()).proposed, 1)
  })

for (const expires of [false, true])
  test(`proposal publication checks lease at commit: expires=${expires}`, async (t) => {
    const f = await ready(t)
    setLibraryRetentionTestHooks(f.store, { leaseMs: 200 })
    const run = f.store.run.bind(f.store)
    let observedExpiry = false
    f.store.run = (sql, ...values) => {
      const result = run(sql, ...values)
      if (expires && sql.includes('INSERT INTO library_retention_proposal_items')) {
        // Let the real short lease expire while the actual write transaction
        // holds an inserted item. No other owner or fixture clock is needed.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300)
        observedExpiry = true
        assert.ok(
          f.store.one('SELECT lease_until FROM library_retention_worker')!.lease_until < Date.now(),
        )
      }
      return result
    }
    const result = await f.pass()
    assert.equal(result.proposed, expires ? 0 : 1)
    assert.equal(
      f.store.one('SELECT COUNT(*) n FROM library_retention_proposal_items')!.n,
      expires ? 0 : 1,
    )
    assert.equal(
      f.store.one('SELECT COUNT(*) n FROM library_retention_proposals')!.n,
      expires ? 0 : 1,
    )
    if (expires) {
      assert.ok(observedExpiry)
      assert.equal(result.outcome, 'superseded')
      assert.equal(f.store.one('SELECT COUNT(*) n FROM library_retention_decisions')!.n, 0)
    }
  })
