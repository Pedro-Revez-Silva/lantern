import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const { extractEmbedPatterns, validateMigrations } = (await import(
  new URL('../scripts/check-migrations.mjs', import.meta.url).href
)) as {
  extractEmbedPatterns: (goSources: Record<string, string>) => string[]
  validateMigrations: (
    files: Array<string | { name: string; isDirectory: boolean }>,
    goSources: Record<string, string>,
  ) => string[]
}

const { findPersonalPaths } = (await import(
  new URL('../scripts/check-personal-paths.mjs', import.meta.url).href
)) as {
  findPersonalPaths: (rootDir?: string) => string[]
}

const { classifyChanges } = (await import(
  new URL('../scripts/ci-changes.mjs', import.meta.url).href
)) as {
  classifyChanges: (paths: string[]) => { go: boolean; web: boolean; docker: boolean }
}

const { partitionRoundRobin } = (await import(
  new URL('../scripts/ci-shard.mjs', import.meta.url).href
)) as {
  partitionRoundRobin: (items: string[], shardIndex: number, shardCount: number) => string[]
}

test('classifyChanges skips heavy jobs for docs, Android Gradle, and Apple Swift changes', () => {
  assert.deepEqual(classifyChanges(['README.md', 'docs/deployment.md', 'CONTRIBUTING.md']), {
    go: false,
    web: false,
    docker: false,
  })
  assert.deepEqual(
    classifyChanges([
      'clients/android/app/build.gradle.kts',
      'clients/android/gradle/wrapper/gradle-wrapper.properties',
    ]),
    { go: false, web: false, docker: false },
  )
  assert.deepEqual(classifyChanges(['clients/apple/LanternCore/Package.swift']), {
    go: false,
    web: false,
    docker: false,
  })
  assert.deepEqual(
    classifyChanges(['.github/dependabot.yml', '.github/ISSUE_TEMPLATE/bug_report.yml']),
    { go: false, web: false, docker: false },
  )
})

test('classifyChanges isolates Go-only, Web-UI-only, Tizen-only, and compose-only changes', () => {
  assert.deepEqual(classifyChanges(['internal/routes/vod.go', 'go.mod', 'go.sum']), {
    go: true,
    web: false,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['package.json', 'bun.lock', 'src/components/pages.tsx']), {
    go: false,
    web: true,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['clients/tizen/main.ts']), {
    go: false,
    web: true,
    docker: false,
  })
  assert.deepEqual(classifyChanges(['compose.yaml', 'deploy/runtime.env.example']), {
    go: false,
    web: false,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['tests/container-rate-limits.mjs']), {
    go: false,
    web: true,
    docker: true,
  })
})

test('classifyChanges covers every cross-ecosystem test dependency', () => {
  assert.deepEqual(classifyChanges(['src/native/media-fs.c']), {
    go: true,
    web: true,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['scripts/serve.mjs']), {
    go: true,
    web: true,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['src/server/store.ts']), {
    go: true,
    web: true,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['Dockerfile']), {
    go: false,
    web: true,
    docker: true,
  })
  assert.deepEqual(classifyChanges(['internal/routes/testdata/pt-pt-policy.json']), {
    go: true,
    web: true,
    docker: true,
  })
  assert.deepEqual(
    classifyChanges(['clients/android/app/src/test/resources/contract/watched.json']),
    {
      go: false,
      web: true,
      docker: false,
    },
  )
  assert.deepEqual(classifyChanges(['clients/apple/scripts/check.sh']), {
    go: false,
    web: true,
    docker: false,
  })
  assert.deepEqual(classifyChanges(['docs/attribution.md']), {
    go: false,
    web: true,
    docker: false,
  })
  assert.deepEqual(classifyChanges(['tests/fixtures/policy.json']), {
    go: true,
    web: true,
    docker: false,
  })
  assert.deepEqual(classifyChanges(['.github/workflows/ci.yml']), {
    go: true,
    web: true,
    docker: true,
  })
})

test('classifyChanges fails open on empty input or unrecognized root files', () => {
  assert.deepEqual(classifyChanges([]), { go: true, web: true, docker: true })
  assert.deepEqual(classifyChanges(['.prettierrc']), { go: true, web: true, docker: true })
  assert.deepEqual(classifyChanges(['README.md', 'new-top-level/file.txt']), {
    go: true,
    web: true,
    docker: true,
  })
})

test('partitionRoundRobin partitions sorted items completely and disjointly', () => {
  const items = [
    'z.test.ts',
    'a.test.ts',
    'm.test.ts',
    'b.test.ts',
    'k.test.ts',
    'c.test.ts',
    'd.test.ts',
  ]
  const shards = [1, 2, 3, 4].map((i) => partitionRoundRobin(items, i, 4))
  assert.deepEqual(shards[0], ['a.test.ts', 'k.test.ts'])
  assert.deepEqual(shards[1], ['b.test.ts', 'm.test.ts'])
  assert.deepEqual(shards[2], ['c.test.ts', 'z.test.ts'])
  assert.deepEqual(shards[3], ['d.test.ts'])
  const flattened = shards.flat().sort()
  assert.deepEqual(flattened, [...items].sort())
  assert.deepEqual(partitionRoundRobin(items, 1, 1), [...items].sort())
  assert.throws(() => partitionRoundRobin(items, 0, 4))
  assert.throws(() => partitionRoundRobin(items, 5, 4))
  assert.throws(() => partitionRoundRobin(items, 1, 0))
  assert.throws(() => partitionRoundRobin(items, 1, 1.5))
})

test('ci-changes CLI handles --all --dry-run and rejects dangling --base', () => {
  const scriptPath = fileURLToPath(new URL('../scripts/ci-changes.mjs', import.meta.url))
  const out = execFileSync(process.execPath, [scriptPath, '--all', '--dry-run'], {
    encoding: 'utf8',
  })
  assert.equal(out, 'go=true\nweb=true\ndocker=true\n')
  assert.throws(
    () => execFileSync(process.execPath, [scriptPath, '--base'], { stdio: 'pipe' }),
    /Unknown argument: --base/,
  )
})

test('validateMigrations accepts legacy 001-005, multi-file/glob embeds, and valid UTC timestamps', () => {
  const files = [
    '001-node-boot.sql',
    '001-node-sources.sha256',
    '005-legacy-columns.sql',
    '005-node-sources.sha256',
    '20261222091500-add-feature.sql',
    '20261222091500-node-sources.sha256',
  ]
  const goSources = {
    'migrate.go': [
      '//go:embed migrations/001-node-boot.sql migrations/005-legacy-columns.sql',
      '//go:embed migrations/2026*.sql',
    ].join('\n'),
  }
  assert.deepEqual(extractEmbedPatterns(goSources), [
    'migrations/001-node-boot.sql',
    'migrations/005-legacy-columns.sql',
    'migrations/2026*.sql',
  ])
  assert.deepEqual(validateMigrations(files, goSources), [])
})

test('validateMigrations rejects commented-out embeds, string literals, sequential 006, duplicates, bad dates, and subdirs', () => {
  const goSources = {
    'migrate.go': [
      '// //go:embed migrations/20261222100000-commented.sql',
      'const fake = "//go:embed migrations/20261222100001-literal.sql"',
      '//go:embed migrations/006-collide.sql',
      '//go:embed migrations/20261222091500-first.sql',
      '//go:embed migrations/20261222091500-second.sql',
      '//go:embed migrations/20260230120000-impossible-date.sql',
    ].join('\n'),
  }
  const errs = validateMigrations(
    [
      '006-collide.sql',
      '20261222091500-first.sql',
      '20261222091500-second.sql',
      '20260230120000-impossible-date.sql',
      '20261222100000-commented.sql',
      '20261222100001-literal.sql',
      'notes.txt',
      { name: 'nested', isDirectory: true },
    ],
    goSources,
  )
  assert.ok(errs.some((e) => e.includes('006-collide.sql')))
  assert.ok(errs.some((e) => e.includes('duplicate SQL migration prefix 20261222091500')))
  assert.ok(errs.some((e) => e.includes('20260230120000-impossible-date.sql')))
  assert.ok(errs.some((e) => e.includes('unreferenced SQL migration 20261222100000-commented.sql')))
  assert.ok(errs.some((e) => e.includes('unreferenced SQL migration 20261222100001-literal.sql')))
  assert.ok(errs.some((e) => e.includes('unexpected file')))
  assert.ok(errs.some((e) => e.includes('unexpected subdirectory')))
})

test('validateMigrations enforces calendar and year boundaries across generated timestamps', () => {
  const makeEmbed = (file: string) => ({ 'migrate.go': `//go:embed migrations/${file}\n` })
  const invalidCases = [
    '20251231235959-pre-2026.sql',
    '20260015120000-month-zero.sql',
    '20261315120000-month-13.sql',
    '20260200120000-day-zero.sql',
    '20260229120000-non-leap.sql',
    '20260431120000-april-31.sql',
    '20261231240000-hour-24.sql',
    '20261231236000-minute-60.sql',
    '20261231235960-second-60.sql',
  ]
  for (const file of invalidCases) {
    const errs = validateMigrations([file], makeEmbed(file))
    assert.ok(errs.length > 0, `expected invalid timestamp error for ${file}`)
  }
  const validCases = [
    '20260101000000-epoch-start.sql',
    '20280229120000-leap-day.sql',
    '20301231235959-year-end.sql',
  ]
  for (const file of validCases) {
    assert.deepEqual(validateMigrations([file], makeEmbed(file)), [])
  }
  let state = 0x51a7e123
  const nextInt = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % max
  }
  const pad2 = (n: number) => String(n).padStart(2, '0')
  for (let i = 0; i < 200; i += 1) {
    const year = 2024 + nextInt(8)
    const month = nextInt(15)
    const day = nextInt(34)
    const hour = nextInt(26)
    const minute = nextInt(62)
    const second = nextInt(62)
    const ts = `${String(year).padStart(4, '0')}${pad2(month)}${pad2(day)}${pad2(hour)}${pad2(minute)}${pad2(second)}`
    const file = `${ts}-case-${i}.sql`
    const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
    const expectedValid =
      year >= 2026 &&
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour <= 23 &&
      minute <= 59 &&
      second <= 59 &&
      d.getUTCFullYear() === year &&
      d.getUTCMonth() === month - 1 &&
      d.getUTCDate() === day &&
      d.getUTCHours() === hour &&
      d.getUTCMinutes() === minute &&
      d.getUTCSeconds() === second
    const errs = validateMigrations([file], makeEmbed(file))
    assert.equal(errs.length === 0, expectedValid, `mismatch for ${file}: ${errs.join('; ')}`)
  }
})

test('findPersonalPaths reports zero personal paths in the repository and catches nested leaks via CLI', () => {
  assert.deepEqual(findPersonalPaths(), [])
  const scriptPath = fileURLToPath(new URL('../scripts/check-personal-paths.mjs', import.meta.url))
  const tempRoot = mkdtempSync(join(tmpdir(), 'lantern-personal-paths-'))
  try {
    for (const dir of ['clients', 'cmd', 'deploy', 'internal', 'scripts', 'src']) {
      mkdirSync(join(tempRoot, dir), { recursive: true })
    }
    mkdirSync(join(tempRoot, 'src', 'testdata'), { recursive: true })
    writeFileSync(join(tempRoot, 'src', 'testdata', 'ignored.txt'), '/home/alice/ignored\n')
    const cleanOut = execFileSync(process.execPath, [scriptPath], {
      cwd: tempRoot,
      encoding: 'utf8',
    })
    assert.equal(cleanOut, 'personal paths ok\n')
    mkdirSync(join(tempRoot, 'src', 'nested', 'deep'), { recursive: true })
    writeFileSync(join(tempRoot, 'src', 'nested', 'deep', 'leak.txt'), '/home/alice/project\n')
    assert.deepEqual(findPersonalPaths(tempRoot), ['src/nested/deep/leak.txt'])
    assert.throws(
      () => execFileSync(process.execPath, [scriptPath], { cwd: tempRoot, stdio: 'pipe' }),
      /src\/nested\/deep\/leak\.txt/,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
