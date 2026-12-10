import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

test('shipped code names no personal home directory', () => {
  const found = []
  for (const root of ['clients', 'cmd', 'deploy', 'internal', 'scripts', 'src'])
    for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name)
      if (!entry.isFile() || /(?:^|\/)(?:build|testdata|\.gradle|__pycache__)\//.test(path))
        continue
      if (/(?:\/home|\/Users)\/[a-z]\w*\//.test(readFileSync(path, 'utf8'))) found.push(path)
    }
  assert.deepEqual(found, [])
})
