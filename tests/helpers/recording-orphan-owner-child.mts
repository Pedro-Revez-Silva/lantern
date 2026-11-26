/** Real crash/native-lock fixture for the exact durable orphan owner. */
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../../src/server/store.ts'
import { OrphanArchive } from '../../src/server/recording-orphan-filesystem.ts'
import {
  acquireRecordingOrphanOwner,
  type RecordingOrphanOwner,
} from '../../src/server/recording-orphan-ownership.ts'

const [database, root, helper, hash, point] = process.argv.slice(2)
const store = new Store(database, { demo: false, recordingsRoot: root })
let owner: RecordingOrphanOwner | undefined
const identity = String(
  store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value,
)
const archive = await OrphanArchive.open(root, identity, {
  helper,
  signal: store.lifecycle.signal,
  check: () => owner?.check(),
})
const plan = await archive.prepareStage([hash])
owner = acquireRecordingOrphanOwner(store, archive, plan, () => {})
await new Promise<void>((resolve, reject) =>
  process.send?.({ plan, reference: owner!.reference }, (error) =>
    error ? reject(error) : resolve(),
  ),
)
if (point === 'acquired') process.kill(process.pid, 'SIGKILL')
const descriptor = await open(join(root, '.owner'), 'r')
const proto = Object.getPrototypeOf(descriptor),
  original = proto.sync
await descriptor.close()
let fired = false
proto.sync = async function (...args: unknown[]) {
  const value = await original.apply(this, args)
  const text = await readFile(
    join(root, 'lifecycle', 'journal', plan.operation + '.jsonl'),
    'utf8',
  ).catch(() => '')
  const last = text.trim().split('\n').at(-1)
  if (!fired && last && JSON.parse(last).payload.kind === point) {
    fired = true
    process.kill(process.pid, 'SIGKILL')
  }
  return value
}
try {
  await archive.execute(plan, owner.reference)
} finally {
  await owner.close()
  store.close()
  process.disconnect?.()
}
