/**
 * A second Lantern process for recording retention races against the same
 * on-disk database and archive.
 *   pass <db> <root> <leaseMs> <point> <kill|stop|none>
 *     runs one retention pass; at <point> it SIGKILLs or SIGSTOPs itself.
 *   lock <db> <delayMs> <sql>
 *     holds the SQLite write lock (BEGIN IMMEDIATE), waits, runs <sql>, commits.
 */
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../../src/server/store.ts'
import {
  applyRecordingLifecycleAtStartup,
  recordingLifecycleCutoverState,
} from '../../src/server/recording-lifecycle.ts'
import {
  runRecordingRetentionPass,
  setRecordingRetentionTestHooks,
} from '../../src/server/recording-retention.ts'

const [mode, ...args] = process.argv.slice(2)
if (mode === 'lock') {
  const [database, delay, sql] = args
  const db = new DatabaseSync(database)
  db.exec('PRAGMA busy_timeout=10000')
  db.exec('BEGIN IMMEDIATE')
  process.send?.({ locked: true })
  await new Promise((r) => setTimeout(r, Number(delay)))
  db.exec(sql)
  db.exec('COMMIT')
  db.close()
  process.send?.({ committed: true })
  process.disconnect?.()
} else {
  const [database, root, lease, crash, how] = args
  const store = new Store(database, { demo: false })
  store.options.recordingsRoot = root
  applyRecordingLifecycleAtStartup(store)
  while (recordingLifecycleCutoverState(store) !== 'complete')
    await new Promise((r) => setTimeout(r, 20))
  setRecordingRetentionTestHooks(store, {
    leaseMs: Number(lease),
    point: (name) => {
      if (name !== crash || how === 'none') return
      process.send?.({ at: name })
      process.kill(process.pid, how === 'stop' ? 'SIGSTOP' : 'SIGKILL')
    },
  })
  process.send?.({ ready: true })
  const result = await runRecordingRetentionPass(store)
  process.send?.({ result })
  store.close()
  process.disconnect?.()
}
