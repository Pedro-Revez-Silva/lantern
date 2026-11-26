import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

const probe = `
const { parseLibraryDescriptors } = await import('./src/server/library-sources.ts')
const { preferredTitle } = await import('./src/server/title-identity.ts')
const { compareCodeUnits, groupDigits } = await import('./src/server/code-units.ts')
const { compareNames } = await import('./src/server/name-order.ts')
const { Store } = await import('./src/server/store.ts')
const { catalogue } = await import('./src/server/domain.ts')
const libraries = JSON.stringify([
  { id: 'a', name: 'İstanbul', path: '/srv/a', kind: 'movies' },
  { id: 'b', name: 'istanbul', path: '/srv/b', kind: 'movies' },
])
const rank = (id) => ({ row: { id, name: 'Same', year: 2000 }, owned: false, requested: false })
const store = new Store(':memory:', { demo: false })
store.run("INSERT INTO titles (id,kind,name,year,genres,age_rating) VALUES ('t1','movie','Istanbul',2020,'[]',10)")
const profile = { id: 'p', accountId: 'a', ageLimit: null, isManager: false, canRequest: false }
console.log(JSON.stringify({
  duplicate: parseLibraryDescriptors(libraries).error,
  ids: preferredTitle(rank('A'), rank('a'), compareNames),
  stamps: compareCodeUnits('2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00-00:00'),
  grouped: groupDigits(50001),
  search: catalogue(store, profile, { q: 'İstanbul' }).map((t) => t.id),
}))
`

function run(lang: string) {
  const env: Record<string, string | undefined> = { ...process.env, LANG: lang }
  delete env.LC_ALL
  delete env.LC_CTYPE
  delete env.LC_COLLATE
  return JSON.parse(
    execFileSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', probe],
      { env, encoding: 'utf8' },
    ),
  )
}

test('ported read paths answer the same under a Turkish locale as under C', () => {
  const turkish = run('tr_TR.UTF-8')
  assert.deepEqual(turkish, run('C'))
  assert.deepEqual(turkish, { duplicate: null, ids: -1, stamps: -1, grouped: '50,001', search: [] })
})
