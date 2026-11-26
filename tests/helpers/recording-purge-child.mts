/**
 * A second Lantern process confirming one reviewed recording purge against the
 * same on-disk database and archive. `crash` names an effect boundary where
 * this process SIGKILLs (or SIGSTOPs) itself, so the parent observes exactly
 * what survives a real process death.
 */
import { Store } from '../../src/server/store.ts'
import { active } from '../../src/server/domain.ts'
import {
  applyRecordingLifecycleAtStartup,
  recordingLifecycleCutoverState,
} from '../../src/server/recording-lifecycle.ts'
import {
  confirmRecordingPurge,
  recordingPurgeIdle,
  setRecordingPurgeTestHooks,
} from '../../src/server/recording-purge.ts'

const [database, root, helper, device, review, digest, crash, mode] = process.argv.slice(2)
const store = new Store(database, { demo: false })
store.options.recordingsRoot = root
store.options.mediaFilesystemHelper = helper
applyRecordingLifecycleAtStartup(store)
while (recordingLifecycleCutoverState(store) !== 'complete')
  await new Promise((r) => setTimeout(r, 20))
setRecordingPurgeTestHooks(store, {
  clockOffset: 8 * 24 * 3600 * 1000,
  replyWaitMs: 60000,
  point: (name) => {
    if (name !== crash) return
    process.send?.({ at: name })
    process.kill(process.pid, mode === 'stop' ? 'SIGSTOP' : 'SIGKILL')
  },
})
const result = await confirmRecordingPurge(store, () => active(store, device), 'purge', review, {
  digest,
  acknowledge: true,
})
await recordingPurgeIdle(store)
process.send?.({ done: result.operation?.state ?? null })
store.close()
process.disconnect?.()
