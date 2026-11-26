import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { id } from '../src/server/store.ts'
import { purgeFixture } from './helpers/recording-purge.ts'
import { releaseHelper } from './helpers/library-quarantine.ts'
import { recordingPurgeIdle, setRecordingPurgeTestHooks } from '../src/server/recording-purge.ts'
after(releaseHelper)
test(
  'a completed batch releases its asset ownership before the next batch starts',
  { timeout: 120000 },
  async (t) => {
    const f = await purgeFixture(t)
    for (let n = 0; n < 64; n++) {
      const hash = await f.storage.put(Buffer.from('generated independent batch item ' + n))
      f.store.run(
        'INSERT INTO dvr_fragments VALUES(?,?,?,?,?,4,0,0,?,?,?,0)',
        id(),
        f.tracks.A,
        'run',
        'batch-' + n,
        hash,
        null,
        null,
        null,
      )
    }
    await f.prepare('A')
    const review = await f.review('A')
    assert.equal(review.status, 201, review.text)
    assert.equal(review.body.counts.removable, 66)
    let intents = 0,
      firstHash = '',
      heldAtSecond = -1
    setRecordingPurgeTestHooks(f.store, {
      clockOffset: 8 * 86400000,
      replyWaitMs: 120000,
      point: async (name, detail) => {
        if (name !== 'intent') return
        intents++
        if (intents === 1)
          firstHash = f.store.one(
            'SELECT hash FROM recording_purge_assets WHERE operation_id=? ORDER BY ordinal LIMIT 1',
            detail.operation,
          )!.hash
        if (intents === 2)
          heldAtSecond = Number(
            f.store.one(
              "SELECT COUNT(*) n FROM media_claim_resources r JOIN media_claims c ON c.id=r.claim_id WHERE c.kind='lifecycle' AND r.scope='asset' AND r.target_id=?",
              firstHash,
            )!.n,
          )
      },
    })
    const done = await f.confirm('purge', review.body)
    assert.equal(done.status, 200, done.text)
    await recordingPurgeIdle(f.store)
    console.log(JSON.stringify({ intents, heldAtSecond }))
    assert.equal(intents, 2)
    assert.equal(
      heldAtSecond,
      0,
      'a same-hash publisher must be able to proceed while later batches run',
    )
  },
)
