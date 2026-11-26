/**
 * Separate process for the orphan-removal tests (docs/recording-orphan-purge.md).
 * `confirm` runs the real confirmation (real Store, real native helper) with a
 * hard kill or a pause at a named boundary; `hold` takes the SQLite write lock,
 * applies one contention fact and commits later; `publish` pins a hash through
 * the production `putHeld` publisher path.
 */
import { readFile } from 'node:fs/promises'
import { Store, id } from '../../src/server/store.ts'
import { active } from '../../src/server/domain.ts'
import { RecordingStorage, type HeldRecordingAsset } from '../../src/server/dvr-storage.ts'
import {
  applyRecordingLifecycleAtStartup,
  recordingLifecycleCutoverState,
} from '../../src/server/recording-lifecycle.ts'
import {
  confirmRecordingOrphanPurge,
  setRecordingOrphanPurgeTestHooks,
} from '../../src/server/recording-orphan-purge.ts'

const [database, recordingsRoot, helper, device, offset, mode, a, b, c, d] = process.argv.slice(2)
const real = Date.now.bind(Date)
let extra = 0
Date.now = () => real() + Number(offset) + extra
const store = new Store(database, { demo: false, recordingsRoot, mediaFilesystemHelper: helper })
const die = () => process.kill(process.pid, 'SIGKILL')

if (mode === 'hold') {
  // a = fact, b = review id or hash, c = account id, d = hold milliseconds
  process.on('message', (message) => {
    if (message !== 'go') return
    store.db.exec('BEGIN IMMEDIATE')
    if (a === 'expire')
      store.run('UPDATE recording_orphan_purge_reviews SET expires_at=0 WHERE id=?', b)
    else if (a === 'demote') store.run('UPDATE accounts SET is_admin=0 WHERE id=?', c)
    else if (a === 'staging-off')
      store.run("UPDATE recording_orphan_policy SET state='off',revision=revision+1")
    else if (a === 'reference')
      store.run(
        "INSERT INTO dvr_fragments SELECT ?,id,'run',?,?,4,0,0,NULL,NULL,NULL,0 FROM dvr_tracks LIMIT 1",
        id(),
        'child-' + id(),
        b,
      )
    // 'none': a plain write lock holder (a real SQLite write timeout for others).
    process.send?.('held')
    setTimeout(
      () => {
        store.db.exec('COMMIT')
        store.close()
        process.send?.('committed')
        process.disconnect?.()
      },
      Number(d || 1500),
    )
  })
  process.send?.('ready')
} else if (mode === 'publish') {
  // a = file holding the bytes to publish
  const storage = new RecordingStorage(store)
  let held: HeldRecordingAsset | undefined
  const close = () => {
    held?.release()
    store.close()
    process.exit(0)
  }
  process.on('disconnect', close)
  process.on('message', async (message) => {
    if (message === 'stop') close()
    if (message !== 'publish') return
    try {
      held = await storage.putHeld(await readFile(a), 'capture')
      process.send?.({ published: true })
    } catch (error) {
      process.send?.({ error: error instanceof Error ? error.message : 'fixture failure' })
    }
  })
  process.send?.({ ready: true })
} else {
  // a = review id, b = digest, c = boundary, d = 'kill' | 'pause'
  applyRecordingLifecycleAtStartup(store)
  while (recordingLifecycleCutoverState(store) !== 'complete')
    await new Promise((r) => setTimeout(r, 10))
  setRecordingOrphanPurgeTestHooks(store, {
    replyWaitMs: 60000,
    point: async (name) => {
      if (name !== c) return
      if (d === 'pause') {
        // The parent stops this process for real, moves this clock past the
        // owner lease and resumes it.
        process.send?.({ at: name })
        await new Promise<void>((resolve) =>
          process.on('message', (m: any) => {
            if (m?.advance) {
              extra += m.advance
              resolve()
            }
          }),
        )
        return
      }
      die()
    },
  })
  if (c === 'ready') process.send?.({ at: 'ready' })
  const fresh = () => active(store, device)
  try {
    const result = await confirmRecordingOrphanPurge(store, fresh, a, {
      digest: b,
      acknowledge: true,
    })
    process.send?.({ result })
  } catch (error) {
    process.send?.({ error: (error as Error).message, status: (error as any).status })
  } finally {
    store.close()
    process.disconnect?.()
  }
}
