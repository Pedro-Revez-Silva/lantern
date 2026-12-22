import { execFileSync, spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function partitionRoundRobin(items, shardIndex, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new Error(`Invalid shardCount: ${shardCount}`)
  }
  if (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > shardCount) {
    throw new Error(`Invalid shardIndex ${shardIndex} for shardCount ${shardCount}`)
  }
  const sorted = [...items].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return sorted.filter((_, idx) => (idx % shardCount) + 1 === shardIndex)
}

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function buildGoRunPattern(testNames) {
  if (testNames.length === 0) {
    throw new Error('Cannot build Go -run pattern from an empty test list')
  }
  return `^(${testNames.map(escapeRegex).join('|')})$`
}

export function parseGoTestList(stdout) {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^Test[A-Za-z0-9_]+$/.test(line))
}

function discoverNodeTestFiles(dir = 'tests') {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => join(dir, name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function main() {
  const [mode, indexRaw, totalRaw, ...rest] = process.argv.slice(2)
  const shardIndex = Number(indexRaw)
  const shardCount = Number(totalRaw)
  const execMode = rest.includes('--exec')

  if (mode === 'node-tests') {
    const files = partitionRoundRobin(discoverNodeTestFiles(), shardIndex, shardCount)
    if (files.length === 0) {
      throw new Error(`No node test files assigned to shard ${shardIndex}/${shardCount}`)
    }
    if (execMode) {
      const res = spawnSync(process.execPath, ['--experimental-strip-types', '--test', ...files], {
        stdio: 'inherit',
      })
      process.exit(res.status ?? 1)
    }
    process.stdout.write(files.join('\n') + '\n')
    return
  }

  if (mode === 'go-routes') {
    const raw = execFileSync('go', ['test', '-list', '^Test', './internal/routes'], {
      encoding: 'utf8',
    })
    const allTests = parseGoTestList(raw)
    if (allTests.length === 0) {
      throw new Error('go test -list returned no tests for ./internal/routes')
    }
    const assigned = partitionRoundRobin(allTests, shardIndex, shardCount)
    const pattern = buildGoRunPattern(assigned)
    if (execMode) {
      const res = spawnSync(
        'go',
        ['test', '-race', '-timeout', '25m', '-run', pattern, './internal/routes'],
        {
          stdio: 'inherit',
        },
      )
      process.exit(res.status ?? 1)
    }
    process.stdout.write(pattern + '\n')
    return
  }

  throw new Error(`Unknown mode: ${mode}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
