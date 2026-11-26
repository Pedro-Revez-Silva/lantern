/** Regression coverage for dependency observations surviving refused transactions. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { setRecordingRetentionTestHooks } from '../src/server/recording-retention.ts'
import { retentionFixture, DAY } from './helpers/recording-retention.ts'

for (const duringAttempt of [false, true])
  test(`a selected-owner revocation stays paused after re-enabling: ${duringAttempt ? 'mid-attempt' : 'before-pass control'}`, async (t) => {
    const f = await retentionFixture(t)
    await f.enable()
    const recording = f.recording(f.viewer, 'Selected owner recording')
    f.progress(recording, f.viewer, { at: Date.now() - 60 * DAY })
    await f.configure({ owners: [f.viewer], mode: 'hide' })
    const native = f.native(),
      archive = await f.archive()
    const revoke = () => {
      const child = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          "import {DatabaseSync} from 'node:sqlite';const db=new DatabaseSync(process.argv[1]);db.prepare('UPDATE profiles SET disabled=1 WHERE id=?').run(process.argv[2]);db.close()",
          f.path,
          f.viewer,
        ],
        { encoding: 'utf8', timeout: 10000 },
      )
      assert.equal(child.status, 0, child.stderr)
    }
    if (duringAttempt)
      setRecordingRetentionTestHooks(f.store, {
        point(name) {
          if (name === 'intent') revoke()
        },
      })
    else revoke()
    const first = await f.pass()
    const observed = f.store.one('SELECT state,revision,reason FROM recording_retention_policy')!
    f.store.run('UPDATE profiles SET disabled=0 WHERE id=?', f.viewer)
    setRecordingRetentionTestHooks(f.store, {})
    const second = await f.pass()
    assert.equal(observed.state, 'paused', JSON.stringify({ first, observed, second }))
    assert.equal(observed.revision, 2)
    assert.equal(observed.reason, 'owners-changed')
    assert.equal(second.outcome, 'paused')
    assert.equal(f.hideState(recording).state, 'available')
    assert.equal(f.operations(), 0)
    assert.equal(f.native(), native)
    assert.deepEqual(await f.archive(), archive)
  })

async function manual(t: Parameters<typeof retentionFixture>[0]) {
  const f = await retentionFixture(t)
  await f.enable()
  const recording = f.recording(f.viewer, 'Selected owner recording')
  f.progress(recording, f.viewer, { at: Date.now() - 60 * DAY })
  await f.configure({ owners: [f.viewer] })
  await f.pass()
  const proposal = (await f.proposals())[0]
  return { ...f, recording, proposal }
}

for (const atClaim of [true, false])
  test(`an observed dependency change survives rollback of a manual ${atClaim ? 'claim' : 'commit'} transaction`, async (t) => {
    const f = await manual(t),
      review = f.ok(await f.review(f.proposal.id, [f.recording]), 201)
    let transactions = 0
    setRecordingRetentionTestHooks(f.store, {
      fresh({ kind, inTransaction }) {
        if (kind === 'manual' && inTransaction && ++transactions === (atClaim ? 1 : 2))
          f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.viewer)
      },
    })
    const result = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    })
    assert.equal(result.status, 409, result.text)
    assert.match(result.body.error, /paused/)
    assert.equal(
      f.store.one('SELECT disabled FROM profiles WHERE id=?', f.viewer)!.disabled,
      0,
      'the failed transaction rolled back its fixture change',
    )
    const policy = f.store.one('SELECT state,revision,reason FROM recording_retention_policy')!
    assert.deepEqual(
      { ...policy },
      { state: 'paused', revision: 2, reason: 'owners-changed' },
      'the observed reason is latched after rollback even though the dependency is now restored',
    )
    setRecordingRetentionTestHooks(f.store, {})
    assert.equal((await f.pass()).outcome, 'paused')
    const retry = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    })
    assert.equal(retry.status, 409)
    assert.equal(f.hideState(f.recording).state, 'available')
    assert.equal(f.operations(), 0)
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM recording_retention_policy_events WHERE action='paused'")!
        .n,
      1,
    )
  })

test('a dependency observation while preparing a manual hide persists after its preview transaction rolls back', async (t) => {
  const f = await manual(t)
  let injected = false
  setRecordingRetentionTestHooks(f.store, {
    fresh({ kind, inTransaction }) {
      if (!injected && kind === 'manual' && inTransaction) {
        injected = true
        f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.viewer)
      }
    },
  })
  const result = await f.review(f.proposal.id, [f.recording])
  assert.equal(result.status, 409, result.text)
  assert.equal(injected, true)
  assert.equal(f.store.one('SELECT disabled FROM profiles WHERE id=?', f.viewer)!.disabled, 0)
  assert.equal(f.store.one('SELECT state FROM recording_retention_policy')!.state, 'paused')
  assert.equal(f.operations(), 0)
})

test('an old dependency refusal cannot pause a newer explicitly confirmed policy', async (t) => {
  const f = await manual(t),
    review = f.ok(await f.review(f.proposal.id, [f.recording]), 201)
  let transactions = 0,
    replaced = false
  setRecordingRetentionTestHooks(f.store, {
    fresh({ kind, inTransaction }) {
      if (kind === 'manual' && inTransaction && ++transactions === 2)
        f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.viewer)
    },
  })
  const original = f.store.transaction
  const mock = t.mock.method(f.store, 'transaction', function <
    T,
  >(this: typeof f.store, fn: () => T): T {
    try {
      return original.call(this, fn) as T
    } catch (error) {
      if (
        !replaced &&
        !this.db.isTransaction &&
        error instanceof Error &&
        /retention is paused/.test(error.message)
      ) {
        replaced = true
        setRecordingRetentionTestHooks(f.store, {})
        // A separate coordinator has no in-memory observation from the old
        // transaction. It explicitly reviews and confirms the newer revision.
        const child = spawnSync(
          process.execPath,
          [
            '--experimental-strip-types',
            '--input-type=module',
            '-e',
            `
          import {Store} from ${JSON.stringify(new URL('../src/server/store.ts', import.meta.url).href)};
          import {active} from ${JSON.stringify(new URL('../src/server/domain.ts', import.meta.url).href)};
          import {applyRecordingLifecycleAtStartup,recordingLifecycleCutoverState} from ${JSON.stringify(new URL('../src/server/recording-lifecycle.ts', import.meta.url).href)};
          import {previewRecordingRetentionPolicy,confirmRecordingRetentionPolicy} from ${JSON.stringify(new URL('../src/server/recording-retention.ts', import.meta.url).href)};
          const [database,root,device,owner]=process.argv.slice(1);
          const store=new Store(database,{demo:false,recordingsRoot:root});
          applyRecordingLifecycleAtStartup(store);
          while(recordingLifecycleCutoverState(store)!=='complete')await new Promise(r=>setTimeout(r,5));
          const fresh=()=>active(store,device);
          const preview=previewRecordingRetentionPolicy(store,fresh,{action:'configure',expectedRevision:1,basis:'completion',days:30,mode:'propose',owners:[owner]});
          confirmRecordingRetentionPolicy(store,fresh,preview.id,{digest:preview.digest,acknowledge:true});
          store.close();
        `,
            f.path,
            f.recordingsRoot,
            f.device,
            f.viewer,
          ],
          {
            encoding: 'utf8',
            timeout: 20000,
            env: { PATH: process.env.PATH, NODE_OPTIONS: '--max-old-space-size=256' },
          },
        )
        assert.equal(child.status, 0, child.stderr)
      }
      throw error
    }
  })
  try {
    const result = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
      digest: review.digest,
      acknowledge: true,
    })
    assert.equal(result.status, 409, result.text)
    assert.equal(replaced, true)
    assert.deepEqual(
      { ...f.store.one('SELECT state,revision,reason FROM recording_retention_policy')! },
      { state: 'active', revision: 2, reason: 'configured' },
    )
    assert.equal(f.operations(), 0)
    assert.equal(
      f.store.one("SELECT COUNT(*) n FROM recording_retention_policy_events WHERE action='paused'")!
        .n,
      0,
    )
  } finally {
    mock.mock.restore()
  }
})

test('a failed pause write retains its observed reason until a later independent write succeeds', async (t) => {
  const f = await manual(t),
    review = f.ok(await f.review(f.proposal.id, [f.recording]), 201)
  let transactions = 0
  setRecordingRetentionTestHooks(f.store, {
    fresh({ kind, inTransaction }) {
      if (kind === 'manual' && inTransaction && ++transactions === 2)
        f.store.run('UPDATE profiles SET disabled=1 WHERE id=?', f.viewer)
    },
  })
  f.store.db.exec(
    "CREATE TRIGGER fixture_pause_write BEFORE UPDATE ON recording_retention_policy WHEN NEW.state='paused' BEGIN SELECT RAISE(ABORT,'fixture pause write fault'); END",
  )
  const result = await f.ret(`review-previews/${review.id}/confirm`, 'POST', {
    digest: review.digest,
    acknowledge: true,
  })
  assert.equal(result.status, 500, result.text)
  assert.equal(f.store.one('SELECT state FROM recording_retention_policy')!.state, 'active')
  assert.equal(f.store.one('SELECT disabled FROM profiles WHERE id=?', f.viewer)!.disabled, 0)
  f.store.db.exec('DROP TRIGGER fixture_pause_write')
  setRecordingRetentionTestHooks(f.store, {})
  const current = await f.retentionStatus()
  assert.equal(current.policy.state, 'paused')
  assert.equal(current.policy.reason, 'owners-changed')
  assert.equal(current.policy.revision, 2)
  assert.equal((await f.pass()).outcome, 'paused')
  assert.equal(f.operations(), 0)
})
