import { spawnSync } from 'node:child_process'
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

function discoverNodeTestFiles(dir = 'tests') {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => join(dir, name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function verifyPartition(all, shardCount) {
  const seen = new Set()
  for (let i = 1; i <= shardCount; i += 1) {
    for (const item of partitionRoundRobin(all, i, shardCount)) {
      if (seen.has(item)) throw new Error(`Duplicate shard assignment: ${item}`)
      seen.add(item)
    }
  }
  if (seen.size !== all.length) {
    throw new Error(`Shard partition count mismatch: ${seen.size} != ${all.length}`)
  }
}

function main() {
  const [mode, indexRaw, totalRaw, ...rest] = process.argv.slice(2)
  const shardIndex = Number(indexRaw)
  const shardCount = Number(totalRaw)
  const execMode = rest.includes('--exec')

  if (mode !== 'node-tests') {
    throw new Error(`Unknown mode: ${mode}`)
  }

  const all = discoverNodeTestFiles()
  verifyPartition(all, shardCount)
  const files = partitionRoundRobin(all, shardIndex, shardCount)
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
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
}
