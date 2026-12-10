import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Store, seedDemo } from '../src/server/store.ts'
import { startProductionEntry } from './helpers/production-entry.ts'

test('the demo catalogue shows only shipped artwork with a credited licence', async (t) => {
  const store = new Store(':memory:', { demo: true })
  t.after(() => store.close())
  await seedDemo(store)
  const titles = store.all('SELECT id,poster FROM titles WHERE sample=1')
  assert.ok(titles.length > 0)
  for (const title of titles)
    assert.ok(existsSync(join('public', title.poster)), `${title.id} has no artwork`)
  const requested = store.all(
    'SELECT title_id FROM interests WHERE title_id NOT IN (SELECT id FROM titles)',
  )
  assert.deepEqual(requested, [])
  const credits = readFileSync('docs/attribution.md', 'utf8').split('\n')
  for (const image of readdirSync('public/art').filter((name) => name.endsWith('.jpg'))) {
    const credit = credits.find((line) => line.startsWith(`| \`${image}\``)) ?? ''
    assert.match(credit, /\]\(https:\/\/creativecommons\.org\/licenses\/by\/[34]\.0\/\)/, image)
  }
})

test('upgrading an existing demo database clears retired sample artwork without losing viewing state', async (t) => {
  const store = new Store(':memory:', { demo: true })
  t.after(() => store.close())
  await seedDemo(store)
  for (const [id, art] of [
    ['agent-327', '/art/agent-327.jpg'],
    ['tears-of-steel', '/art/tears-of-steel.jpg'],
    ['charge', '/art/charge.jpg'],
    ['wing-it', '/art/wing-it.jpg'],
  ] as const) {
    store.run(
      'INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES (?,?,?,?,?,?,1)',
      id,
      id,
      'movie',
      '[]',
      art,
      art,
    )
  }
  store.run(
    'INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES (?,?,?,?,?,?,0)',
    'custom-title',
    'Custom',
    'movie',
    '[]',
    '/art/charge.jpg',
    '/art/charge.jpg',
  )
  store.run(
    'INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES (?,?,?,?,?)',
    'pedro',
    'tears-of-steel',
    'tears-of-steel',
    42,
    100,
  )
  store.run('INSERT INTO watchlist (profile_id,title_id) VALUES (?,?)', 'pedro', 'charge')
  await seedDemo(store)
  for (const id of ['agent-327', 'tears-of-steel', 'charge', 'wing-it']) {
    const row = store.one('SELECT id,poster,backdrop FROM titles WHERE id=?', id)
    assert.ok(row, `${id} should remain in the database`)
    assert.equal(row.poster, '')
    assert.equal(row.backdrop, '')
  }
  assert.equal(
    store.one('SELECT poster FROM titles WHERE id=?', 'sintel')?.poster,
    '/art/sintel.jpg',
  )
  assert.equal(
    store.one('SELECT poster FROM titles WHERE id=?', 'custom-title')?.poster,
    '/art/charge.jpg',
  )
  assert.equal(
    store.one(
      'SELECT position FROM progress WHERE profile_id=? AND title_id=?',
      'pedro',
      'tears-of-steel',
    )?.position,
    42,
  )
  assert.ok(
    store.one('SELECT 1 FROM watchlist WHERE profile_id=? AND title_id=?', 'pedro', 'charge'),
  )
})

test(
  'production startup clears retired sample artwork even when demo mode is off',
  { timeout: 120_000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'lantern-artwork-upgrade-'))
    t.after(async () => {
      await rm(dir, { recursive: true, force: true })
    })
    const dbPath = join(dir, 'lantern.sqlite')
    const legacy = new Store(dbPath, { demo: true })
    await seedDemo(legacy)
    for (const [id, art] of [
      ['agent-327', '/art/agent-327.jpg'],
      ['tears-of-steel', '/art/tears-of-steel.jpg'],
      ['charge', '/art/charge.jpg'],
      ['wing-it', '/art/wing-it.jpg'],
    ] as const) {
      legacy.run(
        'INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES (?,?,?,?,?,?,1)',
        id,
        id,
        'movie',
        '[]',
        art,
        art,
      )
    }
    legacy.run(
      'INSERT INTO titles (id,name,kind,genres,poster,backdrop,sample) VALUES (?,?,?,?,?,?,0)',
      'custom-title',
      'Custom',
      'movie',
      '[]',
      '/art/charge.jpg',
      '/art/charge.jpg',
    )
    legacy.run(
      'INSERT INTO progress (profile_id,item_id,title_id,position,duration) VALUES (?,?,?,?,?)',
      'pedro',
      'tears-of-steel',
      'tears-of-steel',
      42,
      100,
    )
    legacy.close()

    const call = await startProductionEntry(t, { LANTERN_DB: dbPath, LANTERN_DEMO: 'false' })
    const bootstrap = await (await call('/api/bootstrap')).json()
    assert.equal(bootstrap.demo, false)

    const upgraded = new Store(dbPath, { demo: false })
    t.after(() => upgraded.close())
    for (const id of ['agent-327', 'tears-of-steel', 'charge', 'wing-it']) {
      const row = upgraded.one('SELECT id,poster,backdrop FROM titles WHERE id=?', id)
      assert.ok(row, `${id} should remain in the database`)
      assert.equal(row.poster, '')
      assert.equal(row.backdrop, '')
    }
    assert.equal(
      upgraded.one('SELECT poster FROM titles WHERE id=?', 'sintel')?.poster,
      '/art/sintel.jpg',
    )
    assert.equal(
      upgraded.one('SELECT poster FROM titles WHERE id=?', 'custom-title')?.poster,
      '/art/charge.jpg',
    )
    assert.equal(
      upgraded.one(
        'SELECT position FROM progress WHERE profile_id=? AND title_id=?',
        'pedro',
        'tears-of-steel',
      )?.position,
      42,
    )
  },
)
