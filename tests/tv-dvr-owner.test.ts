import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'

const entrypoint = fileURLToPath(new URL('../scripts/serve.mjs', import.meta.url))

test(
  'production Node rejects native TV ownership and holds an exclusive database lease',
  {
    skip: process.platform !== 'linux',
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'lantern-tv-owner-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'dist/server'), { recursive: true })
    await writeFile(
      join(root, 'dist/server/server.js'),
      'export default { fetch: () => new Response("ok") }',
    )
    const start = (owner: string) => {
      const child = spawn(process.execPath, [entrypoint], {
        cwd: root,
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: '0',
          LANTERN_DB: join(root, 'db.sqlite'),
          LANTERN_TV_TUNER_OWNER: owner,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let errors = ''
      child.stderr.on('data', (bytes) => {
        errors += bytes.toString()
      })
      const stopped = once(child, 'exit')
      t.after(async () => {
        child.kill()
        await stopped
      })
      return { child, stopped, errors: () => errors }
    }

    const native = start('lanternd')
    assert.deepEqual(await native.stopped, [1, null])
    assert.match(native.errors(), /Node requires LANTERN_TV_TUNER_OWNER=node/)

    const primary = start('node')
    const ready = await Promise.race([once(primary.child.stdout, 'data'), primary.stopped])
    assert.match(ready[0]?.toString() ?? '', /Lantern is running/)

    const duplicate = start('node')
    assert.deepEqual(await duplicate.stopped, [1, null])
    assert.match(duplicate.errors(), /Cannot acquire TV and DVR ownership/)
    primary.child.kill()
    await primary.stopped

    const replacement = start('node')
    const restarted = await Promise.race([
      once(replacement.child.stdout, 'data'),
      replacement.stopped,
    ])
    assert.match(restarted[0]?.toString() ?? '', /Lantern is running/)
  },
)
