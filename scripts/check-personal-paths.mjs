import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCAN_ROOTS = ['clients', 'cmd', 'deploy', 'internal', 'scripts', 'src']
const IGNORED_SEGMENT = /(?:^|\/)(?:build|testdata|\.gradle|__pycache__)\//
const PERSONAL_HOME = /(?:\/home|\/Users)\/[a-z]\w*\//

export function findPersonalPaths(rootDir = process.cwd()) {
  const found = []
  for (const root of SCAN_ROOTS) {
    const absRoot = join(rootDir, root)
    for (const entry of readdirSync(absRoot, { recursive: true, withFileTypes: true })) {
      const fullPath = join(entry.parentPath, entry.name)
      const relPath = fullPath.slice(rootDir.length + 1).replace(/\\/g, '/')
      if (!entry.isFile() || IGNORED_SEGMENT.test(relPath)) continue
      if (PERSONAL_HOME.test(readFileSync(fullPath, 'utf8'))) found.push(relPath)
    }
  }
  return found.sort()
}

function main() {
  const found = findPersonalPaths()
  if (found.length > 0) {
    for (const file of found) process.stderr.write(`personal home path found in ${file}\n`)
    process.exit(1)
  }
  process.stdout.write('personal paths ok\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
