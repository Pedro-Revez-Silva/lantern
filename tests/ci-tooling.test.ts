import assert from 'node:assert/strict'
import test from 'node:test'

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
  assert.throws(() => partitionRoundRobin(items, 0, 4))
  assert.throws(() => partitionRoundRobin(items, 5, 4))
  assert.throws(() => partitionRoundRobin(items, 1, 0))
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

test('findPersonalPaths reports zero personal paths in the repository', () => {
  assert.deepEqual(findPersonalPaths(), [])
})
