import assert from 'node:assert/strict'
import test from 'node:test'

const { validateMigrations } = (await import(
  new URL('../scripts/check-migrations.mjs', import.meta.url).href
)) as {
  validateMigrations: (files: string[], goSources: Record<string, string>) => string[]
}

const { classifyChanges } = (await import(
  new URL('../scripts/ci-changes.mjs', import.meta.url).href
)) as {
  classifyChanges: (paths: string[]) => { go: boolean; web: boolean; docker: boolean }
}

const { buildGoRunPattern, parseGoTestList, partitionRoundRobin } = (await import(
  new URL('../scripts/ci-shard.mjs', import.meta.url).href
)) as {
  buildGoRunPattern: (testNames: string[]) => string
  parseGoTestList: (stdout: string) => string[]
  partitionRoundRobin: (items: string[], shardIndex: number, shardCount: number) => string[]
}

test('classifyChanges skips heavy jobs for docs, Android, and Apple changes', () => {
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
    {
      go: false,
      web: false,
      docker: false,
    },
  )
})

test('classifyChanges isolates Go-only, Web-UI-only, and Docker-only changes', () => {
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
  assert.deepEqual(classifyChanges(['Dockerfile', 'compose.yaml', 'deploy/runtime.env.example']), {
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

test('classifyChanges triggers Go for shared server schema and fixture paths', () => {
  assert.deepEqual(classifyChanges(['src/server/store.ts']), {
    go: true,
    web: true,
    docker: true,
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

test('parseGoTestList and buildGoRunPattern filter summary lines and build exact anchor regex', () => {
  const list = parseGoTestList(`
TestAlpha
TestBeta_1
ok  	lantern/internal/routes	0.012s
ExampleSomething
TestGamma
`)
  assert.deepEqual(list, ['TestAlpha', 'TestBeta_1', 'TestGamma'])
  const pattern = buildGoRunPattern(list)
  assert.equal(pattern, '^(TestAlpha|TestBeta_1|TestGamma)$')
  const re = new RegExp(pattern)
  assert.equal(re.test('TestAlpha'), true)
  assert.equal(re.test('TestAlphaExtra'), false)
  assert.throws(() => buildGoRunPattern([]))
})

test('validateMigrations accepts legacy 001-005 and valid UTC timestamp migrations', () => {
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
      '//go:embed migrations/001-node-boot.sql',
      '//go:embed migrations/005-legacy-columns.sql',
      '//go:embed migrations/20261222091500-add-feature.sql',
    ].join('\n'),
  }
  assert.deepEqual(validateMigrations(files, goSources), [])
})

test('validateMigrations rejects sequential 006, duplicate prefixes, bad dates, and unreferenced SQL', () => {
  const goSources = {
    'migrate.go': [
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
      '20261222100000-orphan.sql',
      'notes.txt',
    ],
    goSources,
  )
  assert.ok(errs.some((e) => e.includes('006-collide.sql')))
  assert.ok(errs.some((e) => e.includes('duplicate SQL migration prefix 20261222091500')))
  assert.ok(errs.some((e) => e.includes('20260230120000-impossible-date.sql')))
  assert.ok(errs.some((e) => e.includes('unreferenced SQL migration 20261222100000-orphan.sql')))
  assert.ok(errs.some((e) => e.includes('unexpected file')))
})
