import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const entrypoint = fileURLToPath(new URL('../../scripts/serve.mjs', import.meta.url))
const application = new URL('../../src/server/http.ts', import.meta.url).href

export async function startProductionEntry(t: TestContext, env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lantern-production-entry-'))
  await mkdir(join(root, 'dist/server'), { recursive: true })
  await writeFile(
    join(root, 'dist/server/server.js'),
    `
import { getStore, handleRequest } from ${JSON.stringify(application)}
export default {
  fetch: async (request, options) =>
    handleRequest(await getStore(), request, options?.context?.countedRateFamily),
}
`,
  )
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', entrypoint],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        TMPDIR: root,
        HOST: '127.0.0.1',
        PORT: '0',
        LANTERN_DB: join(root, 'lantern.sqlite'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const stopped = once(child, 'close')
  t.after(async () => {
    child.kill()
    await stopped
    await rm(root, { recursive: true, force: true })
  })
  let errors = ''
  child.stderr.on('data', (bytes) => {
    errors += bytes.toString()
  })
  const [output] = await Promise.race([once(child.stdout, 'data'), stopped])
  const address = /Lantern is running at (\S+)/.exec(String(output))?.[1]
  assert.ok(address, errors)
  return (path: string, init: RequestInit = {}) =>
    fetch(new URL(path, address), {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-Lantern-Request': '1',
        ...(init.headers as Record<string, string>),
      },
    })
}
