/**
 * Separate process for the reviewed orphan workflow tests. `confirm` runs the
 * real confirmation with a hard kill at a named workflow boundary; `hold`
 * takes the SQLite write lock, applies one contention fact and commits later.
 */
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { Store, id } from '../../src/server/store.ts'
import { active } from '../../src/server/domain.ts'
import {
  applyRecordingLifecycleAtStartup,
  recordingLifecycleCutoverState,
} from '../../src/server/recording-lifecycle.ts'
import {
  confirmRecordingOrphanRecovery,
  confirmRecordingOrphanStage,
  setRecordingOrphanTestHooks,
} from '../../src/server/recording-orphan-workflow.ts'

const [database, recordingsRoot, helper, device, offset, mode, a, b, c, d] = process.argv.slice(2)
const real = Date.now.bind(Date)
Date.now = () => real() + Number(offset)
const store = new Store(database, { demo: false, recordingsRoot, mediaFilesystemHelper: helper })
const die = () => process.kill(process.pid, 'SIGKILL')

if (mode === 'hold') {
  // a = fact, b = review id or hash, c = account id
  process.on('message', (message) => {
    if (message !== 'go') return
    store.db.exec('BEGIN IMMEDIATE')
    if (a === 'expire') store.run('UPDATE recording_orphan_reviews SET expires_at=0 WHERE id=?', b)
    else if (a === 'demote') store.run('UPDATE accounts SET is_admin=0 WHERE id=?', c)
    else if (a === 'lifecycle')
      store.run("UPDATE recording_lifecycle_policy SET state='off' WHERE id='recordings'")
    else if (a === 'reference')
      store.run(
        "INSERT INTO dvr_fragments SELECT ?,id,'run',?,?,4,0,0,NULL,NULL,NULL,0 FROM dvr_tracks LIMIT 1",
        id(),
        'child-' + id(),
        b,
      )
    process.send?.('held')
    setTimeout(() => {
      store.db.exec('COMMIT')
      store.close()
      process.send?.('committed')
      process.disconnect?.()
    }, 1500)
  })
  process.send?.('ready')
} else {
  // a = stage|recovery, b = review id, c = digest, d = kill point
  applyRecordingLifecycleAtStartup(store)
  while (recordingLifecycleCutoverState(store) !== 'complete')
    await new Promise((r) => setTimeout(r, 10))
  let moved = false
  setRecordingOrphanTestHooks(store, {
    replyWaitMs: 60000,
    point: (name) => {
      if (name === d) die()
    },
    checked: (phase) => {
      if (phase !== 'committed') return
      if (d === 'go') die()
      if (d === 'mid' && !moved) {
        const first = process.env.ORPHAN_FIRST!
        try {
          lstatSync(join(recordingsRoot, 'assets', first + '.bin'))
        } catch {
          moved = true
          die()
        }
      }
    },
  })
  const confirm = a === 'stage' ? confirmRecordingOrphanStage : confirmRecordingOrphanRecovery
  const fresh = () => active(store, device)
  try {
    const result = await confirm(store, fresh, b, { digest: c, acknowledge: true })
    process.send?.({ result })
  } catch (error) {
    process.send?.({ error: (error as Error).message })
  } finally {
    store.close()
    process.disconnect?.()
  }
}
