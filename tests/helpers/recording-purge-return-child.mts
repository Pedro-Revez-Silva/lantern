/**
 * A second Lantern process confirming one reviewed return of staged recording
 * media against the same on-disk database and archive. `crash` names a return
 * boundary where this process SIGKILLs or SIGSTOPs itself, or ('linger') tells
 * the parent and waits so the parent can catch its next real native helper.
 */
import { Store } from '../../src/server/store.ts'
import { active } from '../../src/server/domain.ts'
import {
  applyRecordingLifecycleAtStartup,
  recordingLifecycleCutoverState,
} from '../../src/server/recording-lifecycle.ts'
import { recordingPurgeIdle, setRecordingPurgeTestHooks } from '../../src/server/recording-purge.ts'
import { confirmRecordingPurgeReturn } from '../../src/server/recording-purge-return.ts'

const [database, root, helper, device, review, digest, crash, mode] = process.argv.slice(2)
const store = new Store(database, { demo: false })
store.options.recordingsRoot = root
store.options.mediaFilesystemHelper = helper
applyRecordingLifecycleAtStartup(store)
while (recordingLifecycleCutoverState(store) !== 'complete')
  await new Promise((r) => setTimeout(r, 20))
let first = true
setRecordingPurgeTestHooks(store, {
  clockOffset: 8 * 24 * 3600 * 1000,
  replyWaitMs: 60000,
  point: async (name) => {
    if (name !== crash || !first) return
    first = false
    process.send?.({ at: name })
    if (mode === 'linger') await new Promise((r) => setTimeout(r, 1500))
    else process.kill(process.pid, mode === 'stop' ? 'SIGSTOP' : 'SIGKILL')
  },
})
try {
  const result = await confirmRecordingPurgeReturn(store, () => active(store, device), review, {
    digest,
    acknowledge: true,
  })
  await recordingPurgeIdle(store)
  process.send?.({ done: result.return.state, replayed: result.replayed, id: result.return.id })
} catch (error) {
  process.send?.({ error: (error as { status?: number }).status ?? 500 })
}
store.close()
process.disconnect?.()
