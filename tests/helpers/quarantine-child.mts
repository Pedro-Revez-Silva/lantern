/**
 * A separate Lantern server process for crash tests (docs/library-quarantine.md):
 * opens the shared on-disk database, applies the persisted lifecycle policy at
 * startup, then confirms one review through the production handler. An
 * optional test-only fault phase SIGKILLs this process at that boundary.
 * Arguments: <config.json>. Generated fixtures only.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { Store } from '../../src/server/store.ts'
import { handleRequest } from '../../src/server/http.ts'
import {
  applyLifecyclePolicyAtStartup,
  lifecycleCutoverState,
} from '../../src/server/media-lifecycle-policy.ts'
import {
  setQuarantineFaultHook,
  type QuarantineFaultPhase,
} from '../../src/server/media-quarantine.ts'

const config = JSON.parse(readFileSync(process.argv[2], 'utf8')) as {
  database: string
  options: ConstructorParameters<typeof Store>[1]
  raw: string
  profile: string
  path: string
  body: unknown
  phase: QuarantineFaultPhase | null
  marker: string
}
const store = new Store(config.database, config.options)
applyLifecyclePolicyAtStartup(store)
const end = Date.now() + 10000
while (lifecycleCutoverState(store) !== 'complete') {
  if (Date.now() > end) throw new Error('cutover did not settle')
  await new Promise((r) => setTimeout(r, 5))
}
if (config.phase)
  setQuarantineFaultHook(store, (phase) => {
    if (phase !== config.phase) return
    writeFileSync(config.marker, phase)
    process.kill(process.pid, 'SIGKILL')
  })
writeFileSync(`${config.marker}.started`, '1')
const response = await handleRequest(
  store,
  new Request(`http://lantern.local/api/${config.path}`, {
    method: 'POST',
    headers: {
      Cookie: `lantern_device=${config.raw}`,
      Origin: 'http://lantern.local',
      'X-Lantern-Request': '1',
      'X-Lantern-Profile': config.profile,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(config.body),
  }),
)
writeFileSync(`${config.marker}.response`, `${response.status} ${await response.text()}`)
store.close()
