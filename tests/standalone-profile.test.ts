import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('Node refuses the standalone profile before opening the application', () => {
  const entry = fileURLToPath(new URL('../scripts/serve.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [entry], {
    env: { ...process.env, LANTERN_NATIVE_ROUTES: 'standalone' },
    encoding: 'utf8',
    timeout: 10000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /LANTERN_NATIVE_ROUTES=standalone requires Node to be stopped/)
})
