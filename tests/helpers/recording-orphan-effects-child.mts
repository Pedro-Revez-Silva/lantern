/** Separate process for the orphan filesystem primitive, never an HTTP producer. */
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../../src/server/store.ts'
import { acquireMediaClaim, type MediaClaimReference } from '../../src/server/media-claims.ts'
import { archiveAssetScope } from '../../src/server/archive-claims.ts'
import { OrphanArchive } from '../../src/server/recording-orphan-filesystem.ts'

const [database, root, helper, hash, point] = process.argv.slice(2)
const store = new Store(database, { demo: false, recordingsRoot: root })
let reference!: MediaClaimReference
const claim = acquireMediaClaim(store, 'lifecycle', [archiveAssetScope(hash)], 120000, {
  acquired: (value) => {
    reference = value
  },
})
const identity = String(
  store.one("SELECT value FROM settings WHERE key='recording_storage_id'")!.value,
)
const archive = await OrphanArchive.open(root, identity, {
  helper,
  signal: claim.signal,
  check: claim.check,
})
const plan = await archive.prepareStage([hash])
process.send?.({ plan, reference })
const descriptor = await open(join(root, '.owner'), 'r')
const proto = Object.getPrototypeOf(descriptor),
  original = proto.sync
await descriptor.close()
let fired = false
proto.sync = async function (...args: unknown[]) {
  const value = await original.apply(this, args)
  const path = join(root, 'lifecycle', 'journal', plan.operation + '.jsonl')
  const text = await readFile(path, 'utf8').catch(() => '')
  const last = text.trim().split('\n').at(-1)
  if (!fired && last && JSON.parse(last).payload.kind === point) {
    fired = true
    process.kill(process.pid, 'SIGKILL')
  }
  return value
}
try {
  await archive.execute(plan, reference)
} finally {
  await archive.close()
  claim.release()
  store.close()
  process.disconnect?.()
}
