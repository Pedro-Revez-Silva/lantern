// Isolated ownership fixture, also used by the disposable PID-namespace probe.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../../src/server/store.ts'
import { LiveCache } from '../../src/server/tv-transport.ts'

const root = process.argv[2]
if (!root?.startsWith('/')) throw new Error('An absolute isolated cache is required')
const store = new Store(':memory:', { demo: false, iptvCacheRoot: root })
try {
  const cache = new LiveCache(store)
  const allocation = cache.allocate(4096)
  writeFileSync(join(allocation.dir, 'seg0-000000001.ts'), 'synthetic retained segment')
  console.log('READY', JSON.stringify({ pid: process.pid }))
  setInterval(() => {}, 1000)
  process.once('SIGTERM', () => {
    cache.release(allocation.key)
    cache.close()
    store.close()
    process.exit(0)
  })
} catch (error) {
  console.error((error as Error).message)
  store.close()
  process.exitCode = 73
}
