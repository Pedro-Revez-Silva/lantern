import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareNames, nameKey } from '../src/server/name-order.ts'
import { Store } from '../src/server/store.ts'
import { catalogue } from '../src/server/domain.ts'
import type { Profile } from '../src/lib/types.ts'

test('the name key drops marks, folds compatibility forms and lowercases', () => {
  assert.equal(nameKey('Ação'), 'acao')
  assert.equal(nameKey('Coração Selvagem'), 'coracao selvagem')
  assert.equal(nameKey('Éclair'), 'eclair')
  assert.equal(nameKey('Ångström'), 'angstrom')
  assert.equal(nameKey('Øresund'), 'øresund')
  assert.equal(nameKey('Æon Flux'), 'æon flux')
  assert.equal(nameKey('Straße'), 'straße')
  assert.equal(nameKey('Ǆungla'), 'dzungla')
  assert.equal(nameKey('ﬁlm'), 'film')
  assert.equal(nameKey('Ⅻ Monkeys'), 'xii monkeys')
  assert.equal(nameKey('한국'), '한국'.normalize('NFKD'))
  assert.equal(nameKey('𝐁old'), 'bold')
  assert.equal(nameKey('İstanbul'), 'istanbul')
})

test('names order by key in UTF-16 code units, then by the name itself', () => {
  const names = [
    'zebra',
    'Zebra',
    'Éclair',
    'eclair',
    'Eclair',
    '9 Lives',
    '10 Things',
    'The Matrix',
    'the matrix',
    'A Bug’s Life',
    "A Bug's Life",
    '(Paren)',
    '-dash',
    '_under',
    'Ação',
    'Acao',
    'Æon',
    'Aeon',
    'Ǆungla',
    'Dzungla',
    '😀 Smile',
    '� Replacement',
    '한국',
    '東京',
  ]
  assert.deepEqual([...names].sort(compareNames), [
    '(Paren)',
    '-dash',
    '10 Things',
    '9 Lives',
    '_under',
    "A Bug's Life",
    'A Bug’s Life',
    'Acao',
    'Ação',
    'Aeon',
    'Dzungla',
    'Ǆungla',
    'Eclair',
    'eclair',
    'Éclair',
    'The Matrix',
    'the matrix',
    'Zebra',
    'zebra',
    'Æon',
    '한국',
    '東京',
    '😀 Smile',
    '\uFFFD Replacement',
  ])
})

test('identical names compare equal so a stable sort keeps their order', () => {
  assert.equal(compareNames('Same', 'Same'), 0)
  assert.equal(compareNames('é', 'é'), 'é' < 'é' ? -1 : 1)
  assert.equal(Math.sign(compareNames('a', 'b')), -1)
  assert.equal(Math.sign(compareNames('b', 'a')), 1)
})

function titled(rows: [string, string, number, string][]) {
  const store = new Store(':memory:')
  for (const [id, name, year, external] of rows)
    store.run(
      "INSERT INTO titles (id,name,kind,year,external_ids) VALUES (?,?,'movie',?,?)",
      id,
      name,
      year,
      external,
    )
  return store
}
const viewer = { id: 'viewer', ageLimit: null } as unknown as Profile
const names = (store: Store, filters: Record<string, string>) =>
  catalogue(store, viewer, filters).map((title) => title.name)

test('the catalogue sorts and breaks year ties by the name key', () => {
  const store = titled([
    ['t1', 'Zebra', 2020, '{}'],
    ['t2', 'Øresund', 2020, '{}'],
    ['t3', 'a quiet place', 2020, '{}'],
    ['t4', 'A Quiet Place', 2020, '{}'],
    ['t5', 'Ångström', 2019, '{}'],
  ])
  assert.deepEqual(names(store, { sort: 'name' }), [
    'A Quiet Place',
    'a quiet place',
    'Ångström',
    'Zebra',
    'Øresund',
  ])
  assert.deepEqual(names(store, {}), [
    'A Quiet Place',
    'a quiet place',
    'Zebra',
    'Øresund',
    'Ångström',
  ])
})

test('one card per identity keeps the title whose name comes first by the key', () => {
  const store = titled([
    ['t1', 'Øre', 2020, '{"tmdb":7}'],
    ['t2', 'Zed', 2020, '{"tmdb":7}'],
  ])
  assert.deepEqual(names(store, { library: 'any' }), ['Zed'])
})
